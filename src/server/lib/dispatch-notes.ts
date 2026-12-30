import type { Context } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { getRawDatabase, query } from "../db.js";
import { getSessionFromContext, isAgentBypassRequest } from "../middleware/permissions.js";

const migratedDbs = new WeakSet<DatabaseSync>();

export interface PartsReadinessSummary {
  state: "box_packed" | "with_tech" | "received" | "ordered" | "requested";
  label: string;
  box_code?: string;
  count?: number;
}

/**
 * Memoized once-per-DB additive migration for `jobs.dispatch_notes`.
 */
export async function ensureDispatchNotesSchema(): Promise<void> {
  const db = getRawDatabase();
  if (migratedDbs.has(db)) return;

  const cols = db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>;
  const hasCol = cols.some((c) => c.name === "dispatch_notes");
  if (!hasCol) {
    db.exec("ALTER TABLE jobs ADD COLUMN dispatch_notes TEXT");
  }
  migratedDbs.add(db);
}

/**
 * Server-side permission check for reading/writing `jobs.dispatch_notes`.
 */
export async function canAccessDispatchNotes(c: Context): Promise<boolean> {
  if (isAgentBypassRequest(c)) return true;
  const session = await getSessionFromContext(c);
  if (!session) return false;
  if (session.isSystemAdmin) return true;
  return session.effectivePermissions["action.jobs.dispatch_notes"] === true;
}

/**
 * Strips `dispatch_notes` from a job payload whenever the caller lacks permission.
 * Also normalizes null -> "" for authorized callers.
 */
export function applyDispatchNotesVisibility<T extends Record<string, unknown>>(
  row: T,
  allowed: boolean,
): T {
  const copy: Record<string, unknown> = { ...row };
  if (!allowed) {
    delete copy.dispatch_notes;
  } else {
    copy.dispatch_notes = copy.dispatch_notes == null ? "" : String(copy.dispatch_notes);
  }
  return copy as T;
}

export function applyDispatchNotesVisibilityList<T extends Record<string, unknown>>(
  rows: T[],
  allowed: boolean,
): T[] {
  return rows.map((row) => applyDispatchNotesVisibility(row, allowed));
}

/**
 * Filters out any audit history entries referencing `dispatch_notes` for callers without permission.
 */
export function filterEditHistoryForDispatchNotes<T extends Record<string, unknown>>(
  history: T[],
  allowed: boolean,
): T[] {
  if (allowed) return history;
  return history.filter((entry) => {
    const changes = Array.isArray(entry.changes) ? entry.changes : [];
    const hasDispatchNoteChange = changes.some(
      (ch) => ch && typeof ch === "object" && (ch as Record<string, unknown>).field === "dispatch_notes",
    );
    return !hasDispatchNoteChange;
  });
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  return Boolean(row?.name);
}

/**
 * Batch-loads concise parts readiness status for a set of job IDs.
 * Priority:
 *   1. Packed BO-xxxx Parts Box ready for pickup ("Box BO-xxxx Packed")
 *   2. Units currently with tech / checked-out box ("N units with tech" or "Box BO-xxxx With Tech")
 *   3. Received parts orders ("Parts Received")
 *   4. Ordered parts orders ("Parts Ordered")
 *   5. Requested parts orders ("Parts Requested")
 */
export async function getPartsReadinessByJobIds(
  jobIds: string[],
): Promise<Map<string, PartsReadinessSummary | null>> {
  const result = new Map<string, PartsReadinessSummary | null>();
  const uniqueIds = Array.from(new Set(jobIds.filter(Boolean)));
  if (uniqueIds.length === 0) return result;

  for (const id of uniqueIds) result.set(id, null);

  const db = getRawDatabase();
  const placeholders = uniqueIds.map(() => "?").join(", ");

  const boxesByJob = new Map<string, Array<{ identifier: string; status: string }>>();
  if (tableExists(db, "parts_boxes")) {
    const boxRows = await query<{ job_id: string; identifier: string; status: string }>(
      `SELECT job_id, identifier, status
       FROM parts_boxes
       WHERE job_id IN (${placeholders})
         AND status IN ('packed', 'checked_out', 'tech_confirmed')
       ORDER BY created_at DESC`,
      uniqueIds,
    );
    for (const row of boxRows) {
      const list = boxesByJob.get(row.job_id) || [];
      list.push({ identifier: row.identifier, status: row.status });
      boxesByJob.set(row.job_id, list);
    }
  }

  const withTechCountByJob = new Map<string, number>();
  if (tableExists(db, "part_units")) {
    const unitRows = await query<{ job_id: string; cnt: number }>(
      `SELECT job_id, COUNT(*) AS cnt
       FROM part_units
       WHERE job_id IN (${placeholders})
         AND status = 'with_tech'
       GROUP BY job_id`,
      uniqueIds,
    );
    for (const row of unitRows) {
      withTechCountByJob.set(row.job_id, Number(row.cnt || 0));
    }
  }

  const ordersByJob = new Map<string, Map<string, number>>();
  if (tableExists(db, "parts_orders")) {
    const orderRows = await query<{ job_id: string; status: string; cnt: number }>(
      `SELECT job_id, status, COUNT(*) AS cnt
       FROM parts_orders
       WHERE job_id IN (${placeholders})
         AND status IN ('requested', 'ordered', 'partially_received', 'received', 'fulfilled_from_stock')
       GROUP BY job_id, status`,
      uniqueIds,
    );
    for (const row of orderRows) {
      let map = ordersByJob.get(row.job_id);
      if (!map) {
        map = new Map<string, number>();
        ordersByJob.set(row.job_id, map);
      }
      map.set(row.status, Number(row.cnt || 0));
    }
  }

  for (const jobId of uniqueIds) {
    const boxes = boxesByJob.get(jobId) || [];
    const packedBox = boxes.find((b) => b.status === "packed");
    if (packedBox) {
      result.set(jobId, {
        state: "box_packed",
        label: `Box ${packedBox.identifier} Packed`,
        box_code: packedBox.identifier,
      });
      continue;
    }

    const withTechCount = withTechCountByJob.get(jobId) || 0;
    if (withTechCount > 0) {
      result.set(jobId, {
        state: "with_tech",
        label: `${withTechCount} ${withTechCount === 1 ? "unit" : "units"} with tech`,
        count: withTechCount,
      });
      continue;
    }

    const activeBox = boxes.find((b) => b.status === "checked_out" || b.status === "tech_confirmed");
    if (activeBox) {
      result.set(jobId, {
        state: "with_tech",
        label: `Box ${activeBox.identifier} With Tech`,
        box_code: activeBox.identifier,
      });
      continue;
    }

    const orderMap = ordersByJob.get(jobId);
    if (orderMap) {
      const receivedCount =
        (orderMap.get("received") || 0) +
        (orderMap.get("partially_received") || 0) +
        (orderMap.get("fulfilled_from_stock") || 0);
      if (receivedCount > 0) {
        result.set(jobId, {
          state: "received",
          label: "Parts Received",
          count: receivedCount,
        });
        continue;
      }
      const orderedCount = orderMap.get("ordered") || 0;
      if (orderedCount > 0) {
        result.set(jobId, {
          state: "ordered",
          label: "Parts Ordered",
          count: orderedCount,
        });
        continue;
      }
      const requestedCount = orderMap.get("requested") || 0;
      if (requestedCount > 0) {
        result.set(jobId, {
          state: "requested",
          label: "Parts Requested",
          count: requestedCount,
        });
        continue;
      }
    }
  }

  return result;
}
