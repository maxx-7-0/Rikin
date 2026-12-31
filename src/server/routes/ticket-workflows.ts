import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenAPIHono } from "../app-factory.js";
import { get, getRawDatabase, query, run, runInTransactionSync } from "../db.js";
import {
  canViewPartCost,
  checkPermission,
  findUnauthorizedCostWriteFields,
  getActorAttribution,
  isAgentBypassRequest,
  redactWholesaleFields,
} from "../middleware/permissions.js";
import { buildJobFieldDiffs, recordJobAudit, resolveActorFromContext } from "../fsm-intake-audit.js";
import { emitWebhookEvent, ensureSuiteMigrations, getWorkspaceSettings } from "../fsm-auth-webhooks.js";
import { syncUsedPartToDraftInvoice } from "../lib/billing-pipeline.js";
import { ensureFsmMigrations } from "../fsm-extensions.js";
import { dispatchLifecycleNotification } from "../lib/notifications.js";
import { resolveRequestPublicOrigin, scheduleReviewRequestForWorkOrder } from "./reviews.js";
import { emitRealtimeEvent } from "../lib/realtime-bus.js";
import { isTimestampNewer, mergeStaleOfflineNote } from "../lib/offline-conflict.js";
import {
  getLiveStockAvailabilityByMpn,
  getReadyUnscheduledJobIds,
  isOverdueInTransitOrder,
  normalizeMpn,
} from "../lib/parts-automation.js";
import {
  applyDispatchNotesVisibility,
  canAccessDispatchNotes,
  ensureDispatchNotesSchema,
} from "../lib/dispatch-notes.js";

const rootDir = fileURLToPath(new URL("../../..", import.meta.url));
const uploadsDir = (process.env.UPLOADS_DIR || "").trim()
  ? resolve(rootDir, (process.env.UPLOADS_DIR || "").trim())
  : resolve(rootDir, ".data", "uploads");

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const ALLOWED_PHOTO_MIMES: Record<string, string> = {
  "image/webp": ".webp",
  "image/jpeg": ".jpg",
  "image/png": ".png",
};

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export type SystemEffect =
  | "open"
  | "in_progress"
  | "waiting_parts"
  | "rescheduled"
  | "completed"
  | "cancelled";

export const VALID_SYSTEM_EFFECTS = new Set<SystemEffect>([
  "open",
  "in_progress",
  "waiting_parts",
  "rescheduled",
  "completed",
  "cancelled",
]);

export interface TicketStatusRow {
  id: string;
  key: string;
  label: string;
  color_hex: string;
  sort_order: number;
  is_active: number;
  system_effect: SystemEffect;
  triggers_review: number;
  requires_note: number;
  prompts_invoice: number;
  tech_selectable: number;
  created_at: string;
  updated_at: string;
}

const DEFAULT_TICKET_STATUSES: ReadonlyArray<{
  key: string;
  label: string;
  color_hex: string;
  sort_order: number;
  system_effect: SystemEffect;
  triggers_review: number;
  requires_note: number;
  prompts_invoice: number;
  tech_selectable: number;
}> = [
  {
    key: "open",
    label: "Open",
    color_hex: "#2563eb",
    sort_order: 10,
    system_effect: "open",
    triggers_review: 0,
    requires_note: 0,
    prompts_invoice: 0,
    tech_selectable: 1,
  },
  {
    key: "confirmed",
    label: "Confirmed",
    color_hex: "#4f46e5",
    sort_order: 15,
    system_effect: "open",
    triggers_review: 0,
    requires_note: 0,
    prompts_invoice: 0,
    tech_selectable: 1,
  },
  {
    key: "en_route",
    label: "En Route",
    color_hex: "#0284c7",
    sort_order: 18,
    system_effect: "open",
    triggers_review: 0,
    requires_note: 0,
    prompts_invoice: 0,
    tech_selectable: 1,
  },
  {
    key: "in_progress",
    label: "In Progress",
    color_hex: "#0891b2",
    sort_order: 20,
    system_effect: "in_progress",
    triggers_review: 0,
    requires_note: 0,
    prompts_invoice: 0,
    tech_selectable: 1,
  },
  {
    key: "parts_ordered",
    label: "Parts Ordered",
    color_hex: "#d97706",
    sort_order: 30,
    system_effect: "waiting_parts",
    triggers_review: 0,
    requires_note: 0,
    prompts_invoice: 0,
    tech_selectable: 1,
  },
  {
    key: "parts_received",
    label: "Parts Received",
    color_hex: "#059669",
    sort_order: 35,
    system_effect: "open",
    triggers_review: 0,
    requires_note: 0,
    prompts_invoice: 0,
    tech_selectable: 1,
  },
  {
    key: "reschedule",
    label: "Reschedule",
    color_hex: "#7c3aed",
    sort_order: 40,
    system_effect: "rescheduled",
    triggers_review: 0,
    requires_note: 1,
    prompts_invoice: 0,
    tech_selectable: 1,
  },
  {
    key: "complete",
    label: "Complete",
    color_hex: "#16a34a",
    sort_order: 50,
    system_effect: "completed",
    triggers_review: 1,
    requires_note: 0,
    prompts_invoice: 1,
    tech_selectable: 1,
  },
  {
    key: "cancel",
    label: "Cancel",
    color_hex: "#dc2626",
    sort_order: 60,
    system_effect: "cancelled",
    triggers_review: 0,
    requires_note: 1,
    prompts_invoice: 0,
    tech_selectable: 1,
  },
];

let workflowSchemaDbRef: unknown = null;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (cols.length === 0) return;
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function mapSystemEffectToLegacyStatus(effect: SystemEffect): string {
  switch (effect) {
    case "open":
      return "scheduled";
    case "in_progress":
      return "in_progress";
    case "waiting_parts":
      return "parts_pending";
    case "rescheduled":
      return "scheduled";
    case "completed":
      return "completed";
    case "cancelled":
      return "cancelled";
    default:
      return "scheduled";
  }
}

export function mapTicketStatusToLegacyJobStatus(statusKey: string, effect: SystemEffect): string {
  const key = (statusKey || "").trim().toLowerCase();
  if (key === "confirmed" || key === "booking_confirmed") return "confirmed";
  if (key === "en_route" || key === "tech_en_route" || key === "on_my_way") return "en_route";
  if (key === "parts_received") return "parts_received";
  return mapSystemEffectToLegacyStatus(effect);
}

export function mapLegacyStatusToDefaultKey(legacyStatus: string): string {
  const s = (legacyStatus || "").trim().toLowerCase();
  if (s === "confirmed" || s === "booking_confirmed") return "confirmed";
  if (s === "en_route" || s === "tech_en_route" || s === "on_my_way") return "en_route";
  if (s === "parts_received") return "parts_received";
  if (s === "completed" || s === "complete") return "complete";
  if (s === "cancelled" || s === "canceled" || s === "cancel") return "cancel";
  if (s === "parts_pending" || s === "parts_ordered" || s === "waiting_parts") return "parts_ordered";
  if (s === "in_progress") return "in_progress";
  if (s === "rescheduled" || s === "reschedule") return "reschedule";
  return "open";
}

export async function ensureTicketWorkflowSchema(): Promise<void> {
  const db = getRawDatabase();
  if (workflowSchemaDbRef === db) return;

  await ensureFsmMigrations();
  await ensureSuiteMigrations();

  // 1. Configurable ticket_statuses table
  await run(`
    CREATE TABLE IF NOT EXISTS ticket_statuses (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      key TEXT NOT NULL UNIQUE COLLATE NOCASE,
      label TEXT NOT NULL,
      color_hex TEXT NOT NULL DEFAULT '#2563eb',
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      system_effect TEXT NOT NULL DEFAULT 'open'
        CHECK(system_effect IN ('open','in_progress','waiting_parts','rescheduled','completed','cancelled')),
      triggers_review INTEGER NOT NULL DEFAULT 0,
      requires_note INTEGER NOT NULL DEFAULT 0,
      prompts_invoice INTEGER NOT NULL DEFAULT 0,
      tech_selectable INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_statuses_sort ON ticket_statuses(is_active, sort_order, label)");

  // Seed defaults idempotently (only insert if missing by key)
  for (const st of DEFAULT_TICKET_STATUSES) {
    await run(
      `INSERT OR IGNORE INTO ticket_statuses
        (key, label, color_hex, sort_order, is_active, system_effect, triggers_review, requires_note, prompts_invoice, tech_selectable)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      [
        st.key,
        st.label,
        st.color_hex,
        st.sort_order,
        st.system_effect,
        st.triggers_review,
        st.requires_note,
        st.prompts_invoice,
        st.tech_selectable,
      ],
    );
  }

  // 2. ticket_status_history (append-only with UNIQUE client_mutation_id + conflict resolution fields)
  await run(`
    CREATE TABLE IF NOT EXISTS ticket_status_history (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      ticket_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      status_id TEXT NOT NULL REFERENCES ticket_statuses(id),
      from_status_id TEXT REFERENCES ticket_statuses(id),
      note TEXT NOT NULL DEFAULT '',
      reschedule_date TEXT NOT NULL DEFAULT '',
      changed_by TEXT NOT NULL DEFAULT 'system',
      client_mutation_id TEXT UNIQUE,
      occurred_at TEXT NOT NULL DEFAULT (datetime('now')),
      synced_at TEXT NOT NULL DEFAULT (datetime('now')),
      sync_conflict INTEGER NOT NULL DEFAULT 0,
      resolved_at TEXT,
      resolved_by TEXT
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_status_history_ticket ON ticket_status_history(ticket_id, occurred_at DESC)");
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_status_history_conflict ON ticket_status_history(sync_conflict, ticket_id)");
  await run(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_status_history_mutation ON ticket_status_history(client_mutation_id) WHERE client_mutation_id IS NOT NULL AND client_mutation_id != ''",
  );

  // 3. ticket_timer_logs (append-only with UNIQUE client_mutation_id)
  await run(`
    CREATE TABLE IF NOT EXISTS ticket_timer_logs (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      ticket_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      technician_id TEXT REFERENCES technicians(id) ON DELETE SET NULL,
      action TEXT NOT NULL DEFAULT 'log' CHECK(action IN ('start','stop','pause','log')),
      started_at TEXT NOT NULL DEFAULT '',
      ended_at TEXT NOT NULL DEFAULT '',
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT 'system',
      client_mutation_id TEXT UNIQUE,
      occurred_at TEXT NOT NULL DEFAULT (datetime('now')),
      synced_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_timer_logs_ticket ON ticket_timer_logs(ticket_id, occurred_at DESC)");
  await run(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_timer_logs_mutation ON ticket_timer_logs(client_mutation_id) WHERE client_mutation_id IS NOT NULL AND client_mutation_id != ''",
  );

  // 4. Additive columns on jobs + live DB migration backfill (Refinement #2)
  await ensureColumn("jobs", "version", "INTEGER NOT NULL DEFAULT 1");
  await ensureColumn("jobs", "status_id", "TEXT REFERENCES ticket_statuses(id)");
  await ensureColumn("jobs", "has_sync_conflict", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("jobs", "model_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("jobs", "serial_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("jobs", "reschedule_date", "TEXT NOT NULL DEFAULT ''");

  // Backfill version, has_sync_conflict, and status_id on existing live DB rows
  await run("UPDATE jobs SET version = 1 WHERE version IS NULL OR version < 1");
  await run("UPDATE jobs SET has_sync_conflict = 0 WHERE has_sync_conflict IS NULL");

  const statusRows = await query<{ id: string; key: string }>("SELECT id, key FROM ticket_statuses");
  const statusIdByKey = new Map(statusRows.map((r) => [r.key.toLowerCase(), r.id]));
  const unmappedJobs = await query<{ id: string; status: string }>(
    "SELECT id, status FROM jobs WHERE status_id IS NULL OR status_id = ''",
  );
  for (const job of unmappedJobs) {
    const key = mapLegacyStatusToDefaultKey(job.status);
    const targetStatusId = statusIdByKey.get(key) || statusIdByKey.get("open") || null;
    if (targetStatusId) {
      await run("UPDATE jobs SET status_id = ? WHERE id = ?", [targetStatusId, job.id]);
    }
  }

  // 5. Additive columns on materials (retail_price + optional markup_pct)
  await ensureColumn("materials", "retail_price", "REAL NOT NULL DEFAULT 0");
  await ensureColumn("materials", "markup_pct", "REAL");
  const retailBackfilled = await get<{ value: string }>(
    "SELECT value FROM _meta WHERE key = 'materials_retail_backfilled_v2'",
  );
  if (!retailBackfilled) {
    await run(
      "UPDATE materials SET retail_price = ROUND(unit_cost * 1.5, 2), markup_pct = COALESCE(markup_pct, 50) WHERE (retail_price IS NULL OR retail_price <= 0) AND unit_cost > 0",
    );
    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('materials_retail_backfilled', '1')");
    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('materials_retail_backfilled_v2', '1')");
  }

  // 6. Additive columns on job_materials (cost/retail snapshots + stock_discrepancy + idempotency)
  await ensureColumn("job_materials", "unit_cost_snapshot", "REAL NOT NULL DEFAULT 0");
  await ensureColumn("job_materials", "retail_price_snapshot", "REAL NOT NULL DEFAULT 0");
  await ensureColumn("job_materials", "stock_discrepancy", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("job_materials", "client_mutation_id", "TEXT");
  await ensureColumn("job_materials", "occurred_at", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("job_materials", "synced_at", "TEXT NOT NULL DEFAULT ''");
  await run(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_job_materials_mutation ON job_materials(client_mutation_id) WHERE client_mutation_id IS NOT NULL AND client_mutation_id != ''",
  );
  // Backfill snapshots on existing job_materials rows
  await run(
    `UPDATE job_materials
     SET unit_cost_snapshot = unit_cost
     WHERE (unit_cost_snapshot IS NULL OR unit_cost_snapshot <= 0) AND unit_cost > 0`,
  );
  await run(
    `UPDATE job_materials
     SET retail_price_snapshot = COALESCE(
       (SELECT CASE WHEN COALESCE(m.retail_price, 0) > 0 THEN m.retail_price ELSE m.unit_cost END FROM materials m WHERE m.id = job_materials.material_id),
       unit_cost
     )
     WHERE retail_price_snapshot IS NULL OR retail_price_snapshot <= 0`,
  );

  // 7. Additive idempotency + timestamps on append-only child tables (job_notes, job_photos, job_signatures)
  for (const tbl of ["job_notes", "job_photos", "job_signatures"]) {
    await ensureColumn(tbl, "client_mutation_id", "TEXT");
    await ensureColumn(tbl, "occurred_at", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn(tbl, "synced_at", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn(tbl, "created_by", "TEXT NOT NULL DEFAULT ''");
    await run(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_${tbl}_mutation ON ${tbl}(client_mutation_id) WHERE client_mutation_id IS NOT NULL AND client_mutation_id != ''`,
    );
  }

  // 5b. Additive catalog alternate MPNs
  await ensureColumn("materials", "alternate_mpns", "TEXT NOT NULL DEFAULT ''");

  // 8. Canonical parts_orders procurement/receiving columns (Refinement #1: single canonical table)
  // Safeguard 2: Rebuild legacy parts_orders table if CHECK constraint lacks 'partially_received' or 'fulfilled_from_stock'.
  const partsOrdersDdl = await get<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'parts_orders'",
  );
  if (
    partsOrdersDdl?.sql &&
    (!partsOrdersDdl.sql.includes("'partially_received'") || !partsOrdersDdl.sql.includes("'fulfilled_from_stock'"))
  ) {
    const existingCols = (
      await query<{ name: string }>("PRAGMA table_info(parts_orders)")
    ).map((col) => col.name);

    db.exec("PRAGMA foreign_keys = OFF");
    try {
      runInTransactionSync((tx) => {
        tx.exec("DROP TABLE IF EXISTS parts_orders__rebuild");
        tx.exec(`
          CREATE TABLE parts_orders__rebuild (
            id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
            job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            material_id TEXT REFERENCES materials(id) ON DELETE SET NULL,
            part_name TEXT NOT NULL,
            part_number TEXT NOT NULL DEFAULT '',
            superseded_part_number TEXT NOT NULL DEFAULT '',
            quantity REAL NOT NULL DEFAULT 1,
            requested_by_technician_id TEXT REFERENCES technicians(id) ON DELETE SET NULL,
            destination_location_id TEXT REFERENCES locations(id) ON DELETE SET NULL,
            status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','ordered','partially_received','received','fulfilled_from_stock','cancelled')),
            supplier TEXT NOT NULL DEFAULT '',
            notes TEXT NOT NULL DEFAULT '',
            dispatch_notified INTEGER NOT NULL DEFAULT 0,
            requested_at TEXT NOT NULL DEFAULT (datetime('now')),
            ordered_at TEXT NOT NULL DEFAULT '',
            received_at TEXT NOT NULL DEFAULT '',
            urgency TEXT NOT NULL DEFAULT 'normal',
            equipment_model TEXT NOT NULL DEFAULT '',
            equipment_serial TEXT NOT NULL DEFAULT '',
            invoice_pending INTEGER NOT NULL DEFAULT 0,
            vendor_name TEXT NOT NULL DEFAULT '',
            po_invoice_number TEXT NOT NULL DEFAULT '',
            order_confirmation_number TEXT NOT NULL DEFAULT '',
            carrier TEXT NOT NULL DEFAULT '',
            tracking_number TEXT NOT NULL DEFAULT '',
            eta_date TEXT NOT NULL DEFAULT '',
            unit_cost REAL NOT NULL DEFAULT 0,
            retail_price_override REAL,
            received_qty REAL NOT NULL DEFAULT 0,
            destination_type TEXT NOT NULL DEFAULT '',
            external_accounting_id TEXT NOT NULL DEFAULT '',
            attachment_id TEXT,
            client_mutation_id TEXT,
            occurred_at TEXT NOT NULL DEFAULT '',
            synced_at TEXT NOT NULL DEFAULT '',
            parent_order_id TEXT
          )
        `);
        const targetColInfo = tx.prepare("PRAGMA table_info(parts_orders__rebuild)").all() as Array<{
          name: string;
          notnull: number;
          dflt_value: string | null;
        }>;
        const sharedCols = targetColInfo.filter((col) => existingCols.includes(col.name));
        if (sharedCols.length > 0) {
          const insertCols = sharedCols.map((c) => `"${c.name}"`).join(", ");
          const selectExprs = sharedCols
            .map((c) => (c.notnull && c.dflt_value !== null ? `COALESCE("${c.name}", ${c.dflt_value})` : `"${c.name}"`))
            .join(", ");
          tx.exec(`INSERT INTO parts_orders__rebuild (${insertCols}) SELECT ${selectExprs} FROM parts_orders`);
        }
        tx.exec("DROP TABLE parts_orders");
        tx.exec("ALTER TABLE parts_orders__rebuild RENAME TO parts_orders");
        tx.exec("CREATE INDEX IF NOT EXISTS idx_parts_orders_status_job ON parts_orders(status, job_id, requested_at DESC)");
      });
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }

  await ensureColumn("parts_orders", "superseded_part_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "urgency", "TEXT NOT NULL DEFAULT 'normal'");
  await ensureColumn("parts_orders", "equipment_model", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "equipment_serial", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "invoice_pending", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("parts_orders", "vendor_name", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "po_invoice_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "order_confirmation_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "carrier", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "tracking_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "eta_date", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "unit_cost", "REAL NOT NULL DEFAULT 0");
  await ensureColumn("parts_orders", "retail_price_override", "REAL");
  await ensureColumn("parts_orders", "received_qty", "REAL NOT NULL DEFAULT 0");
  await ensureColumn("parts_orders", "destination_type", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "external_accounting_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "attachment_id", "TEXT");
  await ensureColumn("parts_orders", "client_mutation_id", "TEXT");
  await ensureColumn("parts_orders", "occurred_at", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "synced_at", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("parts_orders", "parent_order_id", "TEXT");
  await run("CREATE INDEX IF NOT EXISTS idx_parts_orders_status_job ON parts_orders(status, job_id, requested_at DESC)");
  await run(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_parts_orders_mutation ON parts_orders(client_mutation_id) WHERE client_mutation_id IS NOT NULL AND client_mutation_id != ''",
  );

  // Native Warranty # and Approval # core columns on jobs
  await ensureColumn("jobs", "warranty_claim_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("jobs", "approval_number", "TEXT NOT NULL DEFAULT ''");
  await run("CREATE INDEX IF NOT EXISTS idx_jobs_warranty_claim ON jobs(warranty_claim_number)");

  // 9. One-time / idempotent repair of legacy paired start+stop timers and orphaned open timers on completed jobs
  repairAllOrphanedTicketTimersSync(db);

  workflowSchemaDbRef = db;
}

export function parseTimerIsoMs(raw?: string | null): number | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const norm = trimmed.includes("T") ? trimmed : trimmed.replace(/\s+/, "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ts = Date.parse(withTz);
  return Number.isNaN(ts) ? null : ts;
}

export function normalizeToUtcIso(raw?: string | null): string {
  const ms = parseTimerIsoMs(raw);
  return ms != null ? new Date(ms).toISOString() : new Date().toISOString();
}

export interface NormalizedTicketTimerLog {
  id: string;
  ticket_id: string;
  technician_id: string | null;
  action: "start" | "stop" | "pause" | "log";
  started_at: string;
  ended_at: string;
  stopped_at: string | null;
  duration_seconds: number;
  duration_minutes: number;
  is_active: boolean;
  note: string;
  created_by: string;
  client_mutation_id: string | null;
  occurred_at: string;
  synced_at: string;
}

export function normalizeTimerLogRow(row: Record<string, unknown>): NormalizedTicketTimerLog {
  const actionRaw = String(row.action || "log").toLowerCase();
  const action: NormalizedTicketTimerLog["action"] =
    actionRaw === "start" || actionRaw === "stop" || actionRaw === "pause" ? actionRaw : "log";
  const endedAt = String(row.ended_at || "").trim();
  const durationSeconds = Math.max(0, Math.round(Number(row.duration_seconds || 0) || 0));
  return {
    id: String(row.id || ""),
    ticket_id: String(row.ticket_id || ""),
    technician_id: row.technician_id ? String(row.technician_id) : null,
    action,
    started_at: String(row.started_at || ""),
    ended_at: endedAt,
    stopped_at: endedAt || null,
    duration_seconds: durationSeconds,
    duration_minutes: Math.round((durationSeconds / 60) * 100) / 100,
    is_active: action === "start" && !endedAt,
    note: String(row.note || ""),
    created_by: String(row.created_by || ""),
    client_mutation_id: row.client_mutation_id ? String(row.client_mutation_id) : null,
    occurred_at: String(row.occurred_at || ""),
    synced_at: String(row.synced_at || ""),
  };
}

/**
 * Closes all open `'start'` timer rows for a ticket inside a SQLite transaction,
 * recording exact `ended_at` and `duration_seconds` solely on the `'start'` row
 * so legacy `'stop'` rows are never double-counted.
 */
export function closeOpenTicketTimersSync(
  db: ReturnType<typeof getRawDatabase>,
  ticketId: string,
  stopIso: string,
  noteAppend?: string,
): number {
  const openRows = db
    .prepare(
      `SELECT id, started_at, occurred_at, note
       FROM ticket_timer_logs
       WHERE ticket_id = ?
         AND action = 'start'
         AND (ended_at IS NULL OR TRIM(ended_at) = '')
       ORDER BY occurred_at ASC, rowid ASC`,
    )
    .all(ticketId) as unknown as Array<{
    id: string;
    started_at: string;
    occurred_at: string;
    note: string;
  }>;

  if (openRows.length === 0) return 0;

  const endMs = parseTimerIsoMs(stopIso) ?? Date.now();
  const updateStmt = db.prepare(
    `UPDATE ticket_timer_logs
     SET ended_at = ?, duration_seconds = ?, note = ?
     WHERE id = ?`,
  );

  for (const r of openRows) {
    const startMs = parseTimerIsoMs(r.started_at || r.occurred_at);
    const durSec = startMs != null ? Math.max(0, Math.round((endMs - startMs) / 1000)) : 0;
    const nextNote = noteAppend
      ? r.note && !r.note.includes(noteAppend)
        ? `${r.note} · ${noteAppend}`.slice(0, 300)
        : r.note || noteAppend
      : r.note || "";
    updateStmt.run(stopIso, durSec, nextNote, r.id);
  }
  return openRows.length;
}

/**
 * Repairs legacy unpaired `'start'` + `'stop'`/`'pause'` rows AND orphaned open `'start'`
 * rows on already-completed jobs for a single ticket.
 * Safeguard #1: ensures paired legacy `'stop'`/`'pause'` rows have `duration_seconds = 0`
 * once their `'start'` row holds the canonical duration so nothing is double-counted.
 */
export function repairTicketTimersSync(
  db: ReturnType<typeof getRawDatabase>,
  ticketId: string,
): number {
  let repaired = 0;
  const rows = db
    .prepare(
      `SELECT id, action, started_at, ended_at, duration_seconds, occurred_at, rowid
       FROM ticket_timer_logs
       WHERE ticket_id = ?
       ORDER BY occurred_at ASC, rowid ASC`,
    )
    .all(ticketId) as unknown as Array<{
    id: string;
    action: string;
    started_at: string;
    ended_at: string;
    duration_seconds: number;
    occurred_at: string;
    rowid: number;
  }>;

  if (rows.length === 0) return 0;

  // 1. Pair any legacy open 'start' row with the earliest subsequent 'stop'/'pause' row
  const openStarts: typeof rows = [];
  for (const row of rows) {
    const act = String(row.action || "").toLowerCase();
    if (act === "start") {
      if (!String(row.ended_at || "").trim()) {
        openStarts.push(row);
      }
    } else if (act === "stop" || act === "pause") {
      if (openStarts.length > 0) {
        const stopTs = String(row.ended_at || row.occurred_at || new Date().toISOString()).trim();
        const stopMs = parseTimerIsoMs(stopTs);
        while (openStarts.length > 0) {
          const st = openStarts.shift()!;
          const startMs = parseTimerIsoMs(st.started_at || st.occurred_at);
          const durSec =
            startMs != null && stopMs != null ? Math.max(0, Math.round((stopMs - startMs) / 1000)) : 0;
          db.prepare("UPDATE ticket_timer_logs SET ended_at = ?, duration_seconds = ? WHERE id = ?").run(
            stopTs,
            durSec,
            st.id,
          );
          repaired += 1;
        }
      }
      // Clear duration_seconds on stop/pause marker rows so legacy stop rows can never be double-counted
      if (Number(row.duration_seconds || 0) > 0) {
        db.prepare("UPDATE ticket_timer_logs SET duration_seconds = 0 WHERE id = ?").run(row.id);
      }
    }
  }

  // 2. If the job is currently completed (strictly status = 'completed'), auto-close any still-open 'start' rows
  if (openStarts.length > 0) {
    const job = db
      .prepare("SELECT status, completed_at FROM jobs WHERE id = ?")
      .get(ticketId) as { status?: string; completed_at?: string | null } | undefined;
    if (job?.status === "completed") {
      const stopTs =
        job?.completed_at && String(job.completed_at).trim()
          ? normalizeToUtcIso(String(job.completed_at).trim())
          : new Date().toISOString();
      repaired += closeOpenTicketTimersSync(db, ticketId, stopTs, "Auto-stopped on job completion");
    }
  }

  return repaired;
}

function repairAllOrphanedTicketTimersSync(db: ReturnType<typeof getRawDatabase>): void {
  // Clear stale completed_at timestamps left behind on reopened non-completed jobs (e.g. JOB-10)
  db.prepare(
    `UPDATE jobs
     SET completed_at = NULL
     WHERE status != 'completed'
       AND completed_at IS NOT NULL
       AND TRIM(completed_at) != ''`,
  ).run();

  const candidates = db
    .prepare(
      `SELECT DISTINCT t.ticket_id
       FROM ticket_timer_logs t
       JOIN jobs j ON j.id = t.ticket_id
       WHERE (t.action = 'start' AND (t.ended_at IS NULL OR TRIM(t.ended_at) = ''))
          OR (t.action IN ('stop', 'pause') AND COALESCE(t.duration_seconds, 0) > 0)`,
    )
    .all() as unknown as Array<{ ticket_id: string }>;

  for (const row of candidates) {
    if (row.ticket_id) {
      repairTicketTimersSync(db, row.ticket_id);
    }
  }
}

export function ensureOpenTicketTimerStartSync(
  db: ReturnType<typeof getRawDatabase>,
  ticketId: string,
  startedAtRaw: string,
  technicianId: string | null,
  createdBy: string,
  note = "",
): Record<string, unknown> {
  const existingOpen = db
    .prepare(
      `SELECT * FROM ticket_timer_logs
       WHERE ticket_id = ? AND action = 'start' AND (ended_at IS NULL OR TRIM(ended_at) = '')
       ORDER BY occurred_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ticketId) as Record<string, unknown> | undefined;
  if (existingOpen) return existingOpen;

  const startedAtUtc = normalizeToUtcIso(startedAtRaw);
  const syncedAtUtc = new Date().toISOString();
  return db
    .prepare(
      `INSERT INTO ticket_timer_logs (ticket_id, technician_id, action, started_at, ended_at, duration_seconds, note, created_by, client_mutation_id, occurred_at, synced_at)
       VALUES (?, ?, 'start', ?, '', 0, ?, ?, NULL, ?, ?) RETURNING *`,
    )
    .get(
      ticketId,
      technicianId,
      startedAtUtc,
      note,
      createdBy,
      startedAtUtc,
      syncedAtUtc,
    ) as Record<string, unknown>;
}

export async function ensureOpenTicketTimerStart(
  ticketId: string,
  startedAtRaw: string,
  technicianId: string | null,
  createdBy: string,
  note = "",
): Promise<Record<string, unknown>> {
  await ensureTicketWorkflowSchema();
  return runInTransactionSync((db) =>
    ensureOpenTicketTimerStartSync(db, ticketId, startedAtRaw, technicianId, createdBy, note),
  );
}

export async function closeOpenTicketTimers(
  ticketId: string,
  stopIso?: string | null,
  noteAppend?: string,
): Promise<number> {
  await ensureTicketWorkflowSchema();
  const effectiveStop = stopIso && String(stopIso).trim() ? normalizeToUtcIso(String(stopIso).trim()) : new Date().toISOString();
  return runInTransactionSync((db) => closeOpenTicketTimersSync(db, ticketId, effectiveStop, noteAppend));
}

export async function loadNormalizedTicketTimerLogs(
  ticketId: string,
): Promise<NormalizedTicketTimerLog[]> {
  await ensureTicketWorkflowSchema();
  runInTransactionSync((db) => {
    repairTicketTimersSync(db, ticketId);
  });
  const rows = await query<Record<string, unknown>>(
    "SELECT * FROM ticket_timer_logs WHERE ticket_id = ? ORDER BY occurred_at DESC, rowid DESC",
    [ticketId],
  );
  return rows.map(normalizeTimerLogRow);
}

export async function resolveStatusByIdOrKey(
  idOrKey: string | null | undefined,
): Promise<TicketStatusRow | undefined> {
  await ensureTicketWorkflowSchema();
  const clean = (idOrKey || "").trim();
  if (!clean) return undefined;
  return get<TicketStatusRow>(
    "SELECT * FROM ticket_statuses WHERE id = ? OR lower(key) = lower(?) LIMIT 1",
    [clean, clean],
  );
}

async function hydrateTicketPayload(
  ticketId: string,
  allowCosts: boolean,
  allowDispatchNotes = false,
): Promise<Record<string, unknown> | null> {
  await Promise.all([ensureTicketWorkflowSchema(), ensureDispatchNotesSchema()]);
  const job = await get<Record<string, unknown>>(
    `SELECT j.*,
       c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
       t.name AS technician_name, t.color AS technician_color,
       st.name AS service_type_name, st.color AS service_type_color,
       a.name AS asset_name, a.serial_number AS asset_serial_number,
       a.manufacturer AS asset_manufacturer, a.model AS asset_model,
       ts.key AS status_key, ts.label AS status_label, ts.color_hex AS status_color_hex,
       ts.system_effect AS status_system_effect, ts.triggers_review AS status_triggers_review,
       ts.requires_note AS status_requires_note, ts.prompts_invoice AS status_prompts_invoice
     FROM jobs j
     LEFT JOIN customers c ON j.customer_id = c.id
     LEFT JOIN technicians t ON j.technician_id = t.id
     LEFT JOIN service_types st ON j.service_type_id = st.id
     LEFT JOIN assets a ON j.asset_id = a.id
     LEFT JOIN ticket_statuses ts ON j.status_id = ts.id
     WHERE j.id = ?`,
    [ticketId],
  );
  if (!job) return null;

  const [notes, jobMaterials, rawPhotos, signature, statusHistory, timerLogs, partRequests] = await Promise.all([
    query<Record<string, unknown>>("SELECT * FROM job_notes WHERE job_id = ? ORDER BY created_at DESC", [ticketId]),
    query<Record<string, unknown>>(
      `SELECT jm.*, m.name AS material_name, m.unit AS material_unit, COALESCE(m.sku, '') AS material_sku,
         COALESCE(m.part_number, '') AS material_part_number, COALESCE(m.retail_price, 0) AS material_retail_price
       FROM job_materials jm
       LEFT JOIN materials m ON m.id = jm.material_id
       WHERE jm.job_id = ?
       ORDER BY jm.rowid ASC`,
      [ticketId],
    ),
    query<Record<string, unknown>>(
      "SELECT id, job_id, asset_id, category, caption, mime_type, width, height, size_bytes, client_mutation_id, occurred_at, synced_at, created_at FROM job_photos WHERE job_id = ? ORDER BY created_at DESC",
      [ticketId],
    ),
    get<Record<string, unknown>>(
      "SELECT id, job_id, signer_name, signature_data, mime_type, signed_at, client_mutation_id, occurred_at, synced_at FROM job_signatures WHERE job_id = ?",
      [ticketId],
    ),
    query<Record<string, unknown>>(
      `SELECT h.*, ts.key AS status_key, ts.label AS status_label, ts.color_hex AS status_color_hex, ts.system_effect AS status_system_effect,
         fs.label AS from_status_label
       FROM ticket_status_history h
       LEFT JOIN ticket_statuses ts ON ts.id = h.status_id
       LEFT JOIN ticket_statuses fs ON fs.id = h.from_status_id
       WHERE h.ticket_id = ?
       ORDER BY h.occurred_at DESC, h.rowid DESC`,
      [ticketId],
    ),
    loadNormalizedTicketTimerLogs(ticketId),
    query<Record<string, unknown>>(
      "SELECT * FROM parts_orders WHERE job_id = ? ORDER BY requested_at DESC",
      [ticketId],
    ),
  ]);

  const hydrated = {
    ...job,
    version: Number(job.version || 1),
    has_sync_conflict: Number(job.has_sync_conflict || 0),
    equipment_model: String(job.model_number || job.asset_model || ""),
    equipment_serial: String(job.serial_number || job.asset_serial_number || ""),
    job_notes: notes,
    job_materials: jobMaterials,
    photos: rawPhotos.map((p) => ({ ...p, url: `/api/photos/${p.id}/file` })),
    signature: signature || null,
    status_history: statusHistory,
    timer_logs: timerLogs,
    part_requests: partRequests,
  };

  return applyDispatchNotesVisibility(redactWholesaleFields(hydrated, allowCosts), allowDispatchNotes);
}

async function fireStatusSideEffects(params: {
  ticketId: string;
  targetStatus: TicketStatusRow;
  existingJob: Record<string, unknown>;
  note: string;
  actorName: string;
  origin: string;
}): Promise<{ reviewScheduled: boolean }> {
  let reviewScheduled = false;
  const nowIso = new Date().toISOString();

  if (params.targetStatus.triggers_review === 1) {
    try {
      await scheduleReviewRequestForWorkOrder({
        workOrderId: params.ticketId,
        triggerEvent: "work_order_completed",
        origin: params.origin,
      });
      reviewScheduled = true;
    } catch {
      // non-fatal
    }
  }

  const targetKeyLower = (params.targetStatus.key || "").trim().toLowerCase();
  const prevLegacyStatus = String(params.existingJob.status || "").trim().toLowerCase();

  if (
    (targetKeyLower === "confirmed" || targetKeyLower === "booking_confirmed") &&
    prevLegacyStatus !== "confirmed"
  ) {
    const ws = await getWorkspaceSettings();
    void dispatchLifecycleNotification({
      jobId: params.ticketId,
      eventType: "booking_confirmed",
      origin: params.origin,
      triggeredBy: params.actorName,
      triggeredByName: ws.company_name,
      triggeredByRole: "Automated Alert",
      postToPortalThread: true,
    });
  } else if (
    (targetKeyLower === "en_route" || targetKeyLower === "tech_en_route" || targetKeyLower === "on_my_way") &&
    prevLegacyStatus !== "en_route"
  ) {
    const ws = await getWorkspaceSettings();
    void dispatchLifecycleNotification({
      jobId: params.ticketId,
      eventType: "tech_en_route",
      origin: params.origin,
      triggeredBy: params.actorName,
      triggeredByName: ws.company_name,
      triggeredByRole: "Automated Alert",
      postToPortalThread: true,
    });
  }

  if (params.targetStatus.system_effect === "completed") {
    const ws = await getWorkspaceSettings();
    void emitWebhookEvent("job.completed", {
      job_id: params.ticketId,
      identifier: params.existingJob.identifier,
      customer_id: params.existingJob.customer_id,
      technician_id: params.existingJob.technician_id,
      completed_at: nowIso,
      completion_notes: params.note || params.existingJob.completion_notes || "",
    });
    void dispatchLifecycleNotification({
      jobId: params.ticketId,
      eventType: "job_completed",
      origin: params.origin,
      triggeredBy: params.actorName,
      triggeredByName: ws.company_name,
      triggeredByRole: "Automated Alert",
      postToPortalThread: true,
    });
  }

  return { reviewScheduled };
}

const MUTABLE_TICKET_FIELDS = new Set<string>([
  "customer_id",
  "asset_id",
  "technician_id",
  "service_type_id",
  "priority",
  "scheduled_date",
  "scheduled_time",
  "duration",
  "price",
  "address",
  "lat",
  "lng",
  "place_id",
  "notes",
  "dispatch_notes",
  "completion_notes",
  "model_number",
  "serial_number",
  "reschedule_date",
  "en_route_at",
  "started_at",
  "completed_at",
  "drive_minutes",
  "route_order",
]);

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === null || a === undefined || a === "") && (b === null || b === undefined || b === "")) return true;
  return String(a) === String(b);
}

export const ticketWorkflowsApp = new OpenAPIHono();

// ════════════════════════════════════════════════════════════════════
// 1. ADMIN-CONFIGURABLE TICKET STATUSES CRUD
// ════════════════════════════════════════════════════════════════════

ticketWorkflowsApp.get("/api/ticket-statuses", async (c) => {
  await ensureTicketWorkflowSchema();
  const activeOnly = c.req.query("active_only") === "1" || c.req.query("active_only") === "true";
  const techOnly = c.req.query("tech_only") === "1" || c.req.query("tech_only") === "true";

  let where = "WHERE 1=1";
  if (activeOnly) where += " AND is_active = 1";
  if (techOnly) where += " AND tech_selectable = 1 AND is_active = 1";

  const statuses = await query<TicketStatusRow>(
    `SELECT * FROM ticket_statuses ${where} ORDER BY sort_order ASC, label ASC`,
  );
  return c.json({ statuses }, 200);
});

ticketWorkflowsApp.post("/api/ticket-statuses", async (c) => {
  const { errorResponse } = await checkPermission(c, ["tab.settings", "action.users.manage"], {
    requireAdminRole: true,
  });
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload" }, 400);

  const label = String(body.label || "").trim();
  if (!label || label.length > 60) {
    return c.json({ error: "Status label is required (1–60 characters)." }, 400);
  }

  const rawKey = String(body.key || label)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  if (!rawKey) return c.json({ error: "Valid status key is required." }, 400);

  const systemEffect = String(body.system_effect || "open").trim() as SystemEffect;
  if (!VALID_SYSTEM_EFFECTS.has(systemEffect)) {
    return c.json({ error: "Invalid system_effect value." }, 400);
  }

  const colorHex = /^#[0-9a-fA-F]{6}$/.test(String(body.color_hex || "").trim())
    ? String(body.color_hex).trim()
    : "#2563eb";

  const existing = await get<{ id: string }>("SELECT id FROM ticket_statuses WHERE lower(key) = lower(?)", [rawKey]);
  if (existing) {
    return c.json({ error: `Status key "${rawKey}" already exists.` }, 409);
  }

  const maxSort = await get<{ m: number }>("SELECT COALESCE(MAX(sort_order), 0) AS m FROM ticket_statuses");
  const sortOrder = body.sort_order != null ? Number(body.sort_order) : Number(maxSort?.m || 0) + 10;

  const created = await get<TicketStatusRow>(
    `INSERT INTO ticket_statuses
      (key, label, color_hex, sort_order, is_active, system_effect, triggers_review, requires_note, prompts_invoice, tech_selectable)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
     RETURNING *`,
    [
      rawKey,
      label,
      colorHex,
      Number.isFinite(sortOrder) ? sortOrder : 100,
      systemEffect,
      body.triggers_review ? 1 : 0,
      body.requires_note ? 1 : 0,
      body.prompts_invoice ? 1 : 0,
      body.tech_selectable === false || body.tech_selectable === 0 ? 0 : 1,
    ],
  );

  await emitRealtimeEvent({ type: "ticket_statuses.updated", id: created!.id });
  return c.json({ ok: true, status: created }, 201);
});

ticketWorkflowsApp.put("/api/ticket-statuses/reorder", async (c) => {
  const { errorResponse } = await checkPermission(c, ["tab.settings", "action.users.manage"], {
    requireAdminRole: true,
  });
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const body = (await c.req.json().catch(() => null)) as { ordered_ids?: string[] } | null;
  const ids = Array.isArray(body?.ordered_ids) ? body.ordered_ids.filter((x) => typeof x === "string") : [];
  if (ids.length === 0) return c.json({ error: "ordered_ids array is required." }, 400);

  runInTransactionSync((db) => {
    const stmt = db.prepare("UPDATE ticket_statuses SET sort_order = ?, updated_at = datetime('now') WHERE id = ?");
    for (let i = 0; i < ids.length; i++) {
      stmt.run((i + 1) * 10, ids[i]);
    }
  });

  await emitRealtimeEvent({ type: "ticket_statuses.updated", id: "reorder" });
  const statuses = await query<TicketStatusRow>("SELECT * FROM ticket_statuses ORDER BY sort_order ASC, label ASC");
  return c.json({ ok: true, statuses }, 200);
});

async function checkCanDisableStatus(target: TicketStatusRow, nextIsActive: number, nextEffect: SystemEffect): Promise<string | null> {
  const losingOpen = target.system_effect === "open" && (nextIsActive === 0 || nextEffect !== "open");
  const losingCompleted = target.system_effect === "completed" && (nextIsActive === 0 || nextEffect !== "completed");
  if (losingOpen) {
    const row = await get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ticket_statuses WHERE is_active = 1 AND system_effect = 'open' AND id != ?",
      [target.id],
    );
    if (Number(row?.n ?? 0) === 0) {
      return "Cannot disable or change the last active 'open' status.";
    }
  }
  if (losingCompleted) {
    const row = await get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ticket_statuses WHERE is_active = 1 AND system_effect = 'completed' AND id != ?",
      [target.id],
    );
    if (Number(row?.n ?? 0) === 0) {
      return "Cannot disable or change the last active 'completed' status.";
    }
  }
  return null;
}

ticketWorkflowsApp.patch("/api/ticket-statuses/:id", async (c) => {
  const { errorResponse } = await checkPermission(c, ["tab.settings", "action.users.manage"], {
    requireAdminRole: true,
  });
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const id = c.req.param("id");
  const existing = await get<TicketStatusRow>("SELECT * FROM ticket_statuses WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Ticket status not found." }, 404);

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload." }, 400);

  const nextLabel = body.label !== undefined ? String(body.label).trim() : existing.label;
  if (!nextLabel || nextLabel.length > 60) {
    return c.json({ error: "Status label must be 1–60 characters." }, 400);
  }
  const nextColor =
    body.color_hex !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(body.color_hex).trim())
      ? String(body.color_hex).trim()
      : existing.color_hex;
  const nextSort = body.sort_order !== undefined ? Number(body.sort_order) : existing.sort_order;
  const nextActive =
    body.is_active !== undefined ? (body.is_active === false || body.is_active === 0 ? 0 : 1) : existing.is_active;
  const nextEffect =
    body.system_effect !== undefined ? (String(body.system_effect).trim() as SystemEffect) : existing.system_effect;

  if (!VALID_SYSTEM_EFFECTS.has(nextEffect)) {
    return c.json({ error: "Invalid system_effect value." }, 400);
  }

  const guardErr = await checkCanDisableStatus(existing, nextActive, nextEffect);
  if (guardErr) return c.json({ error: guardErr }, 400);

  const nextTriggersReview =
    body.triggers_review !== undefined ? (body.triggers_review ? 1 : 0) : existing.triggers_review;
  const nextRequiresNote =
    body.requires_note !== undefined ? (body.requires_note ? 1 : 0) : existing.requires_note;
  const nextPromptsInvoice =
    body.prompts_invoice !== undefined ? (body.prompts_invoice ? 1 : 0) : existing.prompts_invoice;
  const nextTechSelectable =
    body.tech_selectable !== undefined ? (body.tech_selectable ? 1 : 0) : existing.tech_selectable;

  const updated = await get<TicketStatusRow>(
    `UPDATE ticket_statuses
     SET label = ?, color_hex = ?, sort_order = ?, is_active = ?, system_effect = ?,
         triggers_review = ?, requires_note = ?, prompts_invoice = ?, tech_selectable = ?,
         updated_at = datetime('now')
     WHERE id = ?
     RETURNING *`,
    [
      nextLabel,
      nextColor,
      Number.isFinite(nextSort) ? nextSort : existing.sort_order,
      nextActive,
      nextEffect,
      nextTriggersReview,
      nextRequiresNote,
      nextPromptsInvoice,
      nextTechSelectable,
      id,
    ],
  );

  await emitRealtimeEvent({ type: "ticket_statuses.updated", id });
  return c.json({ ok: true, status: updated }, 200);
});

ticketWorkflowsApp.delete("/api/ticket-statuses/:id", async (c) => {
  const { errorResponse } = await checkPermission(c, ["tab.settings", "action.users.manage"], {
    requireAdminRole: true,
  });
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const id = c.req.param("id");
  const existing = await get<TicketStatusRow>("SELECT * FROM ticket_statuses WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Ticket status not found." }, 404);

  const guardErr = await checkCanDisableStatus(existing, 0, existing.system_effect);
  if (guardErr) return c.json({ error: guardErr }, 400);

  // Soft-delete only so queued offline transitions still resolve by id/key
  const updated = await get<TicketStatusRow>(
    "UPDATE ticket_statuses SET is_active = 0, updated_at = datetime('now') WHERE id = ? RETURNING *",
    [id],
  );
  await emitRealtimeEvent({ type: "ticket_statuses.updated", id });
  return c.json({ ok: true, status: updated }, 200);
});

// ════════════════════════════════════════════════════════════════════
// 2. TICKETS ALIASES & FIELD-LEVEL DIFF MERGING PATCH
// ════════════════════════════════════════════════════════════════════

ticketWorkflowsApp.get("/api/tickets/:id", async (c) => {
  const id = c.req.param("id");
  const [allowCosts, allowDispatchNotes] = await Promise.all([
    canViewPartCost(c),
    canAccessDispatchNotes(c),
  ]);
  const ticket = await hydrateTicketPayload(id, allowCosts, allowDispatchNotes);
  if (!ticket) return c.json({ error: "Ticket not found" }, 404);
  return c.json({ ticket, job: ticket }, 200);
});

async function handlePatchTicket(c: import("hono").Context) {
  await Promise.all([ensureTicketWorkflowSchema(), ensureDispatchNotesSchema()]);
  const id = c.req.param("id") || "";
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload" }, 400);

  const [allowCosts, allowDispatchNotes] = await Promise.all([
    canViewPartCost(c),
    canAccessDispatchNotes(c),
  ]);
  const rawChanges =
    body.changes && typeof body.changes === "object" && !Array.isArray(body.changes)
      ? (body.changes as Record<string, unknown>)
      : body.fields && typeof body.fields === "object" && !Array.isArray(body.fields)
        ? (body.fields as Record<string, unknown>)
        : body;
  const baseValues =
    body.base_values && typeof body.base_values === "object" && !Array.isArray(body.base_values)
      ? (body.base_values as Record<string, unknown>)
      : body.base_snapshot && typeof body.base_snapshot === "object" && !Array.isArray(body.base_snapshot)
        ? (body.base_snapshot as Record<string, unknown>)
        : null;
  const clientMutationId = String(
    body.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();

  const badCostFields = findUnauthorizedCostWriteFields(rawChanges, allowCosts);
  if (badCostFields.length > 0) {
    return c.json(
      { error: `Permission denied: cannot modify restricted cost field(s): ${badCostFields.join(", ")}`, code: "FORBIDDEN" },
      403,
    );
  }

  if (
    Object.prototype.hasOwnProperty.call(rawChanges, "dispatch_notes") &&
    rawChanges.dispatch_notes !== undefined &&
    !allowDispatchNotes
  ) {
    return c.json(
      { error: "Permission denied: Internal Dispatch Notes access is restricted for your role.", code: "FORBIDDEN" },
      403,
    );
  }

  const changingAssignment = rawChanges.technician_id !== undefined;
  const { errorResponse } = await checkPermission(
    c,
    changingAssignment ? "action.jobs.assign_dispatch" : ["action.jobs.create_edit", "tab.jobs", "action.jobs.dispatch_notes"],
  );
  if (errorResponse) return errorResponse;

  const existing = await get<Record<string, unknown>>("SELECT * FROM jobs WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Ticket not found" }, 404);

  const sanitizedChanges: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawChanges)) {
    if (MUTABLE_TICKET_FIELDS.has(k) && v !== undefined) {
      sanitizedChanges[k] = v;
    }
  }

  if (Object.keys(sanitizedChanges).length === 0) {
    const ticket = await hydrateTicketPayload(id, allowCosts, allowDispatchNotes);
    return c.json({ ok: true, ticket, merged_fields: [] }, 200);
  }

  const baseUpdatedAt = typeof body.base_updated_at === "string" ? body.base_updated_at : null;
  const offlineEditedAt = typeof body.offline_edited_at === "string" ? body.offline_edited_at : null;
  const actorInfo = await resolveActorFromContext(c);

  // Atomic field-level diff merge inside one SQLite transaction
  const txResult = runInTransactionSync((db) => {
    const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!fresh) return { status: "not_found" as const };

    const isStaleByTimestamp = isTimestampNewer(
      typeof fresh.updated_at === "string" ? fresh.updated_at : null,
      baseUpdatedAt,
    );

    const conflictingFields: Array<{
      field: string;
      base_value: unknown;
      client_value: unknown;
      server_value: unknown;
      base: unknown;
      client: unknown;
      server: unknown;
    }> = [];
    const statusConflicts: Array<{
      field: string;
      reason: string;
      base_updated_at: string | null;
      server_updated_at: string | null;
      server_value: unknown;
      client_value: unknown;
    }> = [];
    const mergedNoteFields: string[] = [];
    const fieldsToUpdate: Record<string, unknown> = {};

    for (const [field, clientVal] of Object.entries(sanitizedChanges)) {
      const serverVal = fresh[field];

      // Auto-merge stale notes / completion_notes on base_updated_at offline replays
      // while preserving existing base_version / base_snapshot 409 conflict contract.
      if (
        (field === "notes" || field === "completion_notes") &&
        typeof clientVal === "string" &&
        !valuesEqual(serverVal, clientVal) &&
        isStaleByTimestamp
      ) {
        const merged = mergeStaleOfflineNote({
          serverNote: typeof serverVal === "string" ? serverVal : "",
          clientNote: clientVal,
          baseNote:
            baseValues && typeof baseValues[field] === "string"
              ? (baseValues[field] as string)
              : null,
          authorName: actorInfo.actorName || "Offline user",
          timestampIso: offlineEditedAt || new Date().toISOString(),
          mutationId: clientMutationId || null,
        });
        if (merged.appended) {
          fieldsToUpdate[field] = merged.merged;
          mergedNoteFields.push(field);
        }
        continue;
      }

      // Non-destructive status conflict record when base_updated_at is older than live server row
      if (
        field === "status" &&
        isStaleByTimestamp &&
        !valuesEqual(serverVal, clientVal)
      ) {
        statusConflicts.push({
          field: "status",
          reason: "Offline status change conflicted with a newer online update; server status preserved.",
          base_updated_at: baseUpdatedAt,
          server_updated_at: typeof fresh.updated_at === "string" ? fresh.updated_at : null,
          server_value: serverVal ?? null,
          client_value: clientVal ?? null,
        });
        fieldsToUpdate.has_sync_conflict = 1;
        continue;
      }

      if (baseValues && Object.prototype.hasOwnProperty.call(baseValues, field)) {
        const baseVal = baseValues[field];
        // Conflict ONLY when both server and client changed the exact same field to different values
        if (!valuesEqual(serverVal, baseVal) && !valuesEqual(serverVal, clientVal)) {
          conflictingFields.push({
            field,
            base_value: baseVal ?? null,
            client_value: clientVal ?? null,
            server_value: serverVal ?? null,
            base: baseVal ?? null,
            client: clientVal ?? null,
            server: serverVal ?? null,
          });
          continue;
        }
      }
      if (!valuesEqual(serverVal, clientVal)) {
        fieldsToUpdate[field] = clientVal;
      }
    }

    if (conflictingFields.length > 0) {
      return {
        status: "conflict" as const,
        conflictingFields,
      };
    }

    const keys = Object.keys(fieldsToUpdate);
    if (keys.length === 0) {
      return {
        status: "noop" as const,
        version: Number(fresh.version || 1),
        mergedFields: [] as string[],
        mergedNoteFields,
        statusConflicts,
      };
    }

    const setClauses = keys.map((k) => `${k} = ?`);
    setClauses.push("version = COALESCE(version, 1) + 1");
    setClauses.push("updated_at = datetime('now')");
    const vals = keys.map((k) => {
      const v = fieldsToUpdate[k];
      if (v === undefined || v === null) return null;
      if (typeof v === "boolean") return v ? 1 : 0;
      return v as string | number;
    });
    db.prepare(`UPDATE jobs SET ${setClauses.join(", ")} WHERE id = ?`).run(...vals, id);
    const updatedRow = db.prepare("SELECT version FROM jobs WHERE id = ?").get(id) as { version: number };

    return {
      status: "updated" as const,
      version: Number(updatedRow?.version || Number(fresh.version || 1) + 1),
      mergedFields: keys,
      mergedNoteFields,
      statusConflicts,
      applied: fieldsToUpdate,
    };
  });

  if (txResult.status === "not_found") {
    return c.json({ error: "Ticket not found" }, 404);
  }

  if (txResult.status === "conflict") {
    const latestTicket = await hydrateTicketPayload(id, allowCosts, allowDispatchNotes);
    return c.json(
      {
        error: "Conflict: one or more fields were updated by another user.",
        code: "VERSION_CONFLICT",
        conflicting_fields: redactWholesaleFields(txResult.conflictingFields, allowCosts),
        latest_ticket: latestTicket,
      },
      409,
    );
  }

  if (txResult.status === "updated" && txResult.applied) {
    const diff = await buildJobFieldDiffs(existing, txResult.applied);
    if (diff.changes.length > 0) {
      const actor = await resolveActorFromContext(c);
      await recordJobAudit({
        jobId: id,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: diff.action,
        summary: diff.summary,
        changes: diff.changes,
      });
    }
    await emitRealtimeEvent({
      type: "ticket.updated",
      id,
      version: txResult.version,
      actor_mutation_id: clientMutationId || null,
    });
  }

  const ticket = await hydrateTicketPayload(id, allowCosts, allowDispatchNotes);
  const statusConflicts = "statusConflicts" in txResult ? txResult.statusConflicts || [] : [];
  const mergedNoteFields = "mergedNoteFields" in txResult ? txResult.mergedNoteFields || [] : [];
  return c.json(
    {
      ok: true,
      version: txResult.version,
      merged_fields: txResult.mergedFields,
      merged_note_fields: mergedNoteFields,
      sync_conflict: statusConflicts.length > 0,
      conflicts: statusConflicts,
      ticket,
    },
    200,
  );
}

ticketWorkflowsApp.patch("/api/tickets/:id", handlePatchTicket);
ticketWorkflowsApp.patch("/api/jobs/:id", handlePatchTicket);

// ════════════════════════════════════════════════════════════════════
// 3. TICKET STATUS TRANSITIONS & OFFLINE CONFLICT RESOLUTION
// ════════════════════════════════════════════════════════════════════

async function handleStatusTransition(c: import("hono").Context) {
  const { errorResponse } = await checkPermission(c, ["action.jobs.create_edit", "tab.jobs"]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const ticketId = c.req.param("id") || "";
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload" }, 400);

  const clientMutationId = String(
    body.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();
  const [allowCosts, allowDispatchNotes] = await Promise.all([
    canViewPartCost(c),
    canAccessDispatchNotes(c),
  ]);

  // Idempotency replay by client_mutation_id (returns 200 OK with existing history record)
  if (clientMutationId) {
    const dup = await get<Record<string, unknown>>(
      "SELECT * FROM ticket_status_history WHERE client_mutation_id = ?",
      [clientMutationId],
    );
    if (dup) {
      const ticket = await hydrateTicketPayload(ticketId, allowCosts, allowDispatchNotes);
      return c.json(
        {
          ok: true,
          idempotent_replay: true,
          sync_conflict: Number(dup.sync_conflict || 0) === 1,
          history_entry: dup,
          ticket,
        },
        200,
      );
    }
  }

  const existingJob = await get<Record<string, unknown>>("SELECT * FROM jobs WHERE id = ?", [ticketId]);
  if (!existingJob) return c.json({ error: "Ticket not found" }, 404);

  const statusLookup = String(body.status_id || body.status_key || body.status || "").trim();
  const targetStatus = await resolveStatusByIdOrKey(statusLookup);
  if (!targetStatus) {
    return c.json({ error: "Ticket status not found." }, 400);
  }

  const note = String(body.note || "").trim();
  const rescheduleDate = String(body.reschedule_date || "").trim();
  const occurredAt = String(body.occurred_at || new Date().toISOString()).trim();
  const expectedStatusIdRaw = body.expected_status_id ? String(body.expected_status_id).trim() : "";
  const force = body.force === true;

  if (targetStatus.requires_note === 1 && !note) {
    return c.json({ error: `A note is required when changing status to "${targetStatus.label}".` }, 400);
  }

  if (targetStatus.system_effect === "rescheduled" && rescheduleDate && !/^\d{4}-\d{2}-\d{2}$/.test(rescheduleDate)) {
    return c.json({ error: "Reschedule date must be YYYY-MM-DD." }, 400);
  }

  // Resolve expected_status_id (supports either status UUID or key)
  let expectedStatusId = "";
  if (expectedStatusIdRaw) {
    const expRow = await resolveStatusByIdOrKey(expectedStatusIdRaw);
    expectedStatusId = expRow?.id || expectedStatusIdRaw;
  }

  const actorAttr = await getActorAttribution(c);
  const currentStatusId = String(existingJob.status_id || "");

  const isConflict =
    !force &&
    Boolean(expectedStatusId) &&
    Boolean(currentStatusId) &&
    currentStatusId !== expectedStatusId &&
    currentStatusId !== targetStatus.id;

  const historyId = randomUUID();
  const nowIso = new Date().toISOString();

  const txOut = runInTransactionSync((db) => {
    if (clientMutationId) {
      const existingDup = db
        .prepare("SELECT * FROM ticket_status_history WHERE client_mutation_id = ?")
        .get(clientMutationId) as Record<string, unknown> | undefined;
      if (existingDup) {
        return {
          idempotentReplay: true as const,
          dup: existingDup,
          syncConflict: Number(existingDup.sync_conflict || 0) === 1,
          version: Number(existingJob.version || 1),
        };
      }
    }

    const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(ticketId) as Record<string, unknown>;
    const freshStatusId = String(fresh.status_id || "");

    const conflictFlag =
      !force &&
      Boolean(expectedStatusId) &&
      Boolean(freshStatusId) &&
      freshStatusId !== expectedStatusId &&
      freshStatusId !== targetStatus.id
        ? 1
        : 0;

    db.prepare(
      `INSERT INTO ticket_status_history
        (id, ticket_id, status_id, from_status_id, note, reschedule_date, changed_by, client_mutation_id, occurred_at, synced_at, sync_conflict)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      historyId,
      ticketId,
      targetStatus.id,
      freshStatusId || null,
      note,
      rescheduleDate,
      actorAttr.username,
      clientMutationId || null,
      occurredAt,
      nowIso,
      conflictFlag,
    );

    if (conflictFlag === 1) {
      db.prepare("UPDATE jobs SET has_sync_conflict = 1, updated_at = datetime('now') WHERE id = ?").run(ticketId);
      return {
        idempotentReplay: false as const,
        syncConflict: true,
        version: Number(fresh.version || 1),
      };
    }

    const legacyStatus = mapTicketStatusToLegacyJobStatus(targetStatus.key, targetStatus.system_effect);
    const updates: string[] = [
      "status_id = ?",
      "status = ?",
      "version = COALESCE(version, 1) + 1",
      "updated_at = datetime('now')",
    ];
    const params: Array<string | number | null> = [targetStatus.id, legacyStatus];

    if (targetStatus.system_effect === "in_progress") {
      if (!fresh.started_at) {
        updates.push("started_at = ?");
        params.push(normalizeToUtcIso(occurredAt));
      }
      ensureOpenTicketTimerStartSync(
        db,
        ticketId,
        occurredAt,
        fresh.technician_id ? String(fresh.technician_id) : null,
        actorAttr.username,
      );
    }
    if (targetStatus.system_effect === "completed") {
      const effectiveCompletedAt =
        fresh.completed_at && String(fresh.completed_at).trim()
          ? normalizeToUtcIso(String(fresh.completed_at).trim())
          : normalizeToUtcIso(occurredAt);
      if (!fresh.completed_at) {
        updates.push("completed_at = ?");
        params.push(effectiveCompletedAt);
      }
      if (note) {
        updates.push("completion_notes = ?");
        params.push(note);
      }
      closeOpenTicketTimersSync(db, ticketId, effectiveCompletedAt, "Auto-stopped on job completion");
    } else if (fresh.completed_at && String(fresh.completed_at).trim()) {
      updates.push("completed_at = NULL");
    }
    if (targetStatus.system_effect === "rescheduled" && rescheduleDate) {
      updates.push("scheduled_date = ?");
      updates.push("reschedule_date = ?");
      params.push(rescheduleDate, rescheduleDate);
    }

    db.prepare(`UPDATE jobs SET ${updates.join(", ")} WHERE id = ?`).run(...params, ticketId);

    if (note) {
      db.prepare(
        "INSERT INTO job_notes (job_id, content, created_by, occurred_at, synced_at) VALUES (?, ?, ?, ?, ?)",
      ).run(
        ticketId,
        `Status → ${targetStatus.label}${rescheduleDate ? ` (${rescheduleDate})` : ""}: ${note}`,
        actorAttr.username,
        occurredAt,
        nowIso,
      );
    }

    const vRow = db.prepare("SELECT version FROM jobs WHERE id = ?").get(ticketId) as { version: number };
    return {
      idempotentReplay: false as const,
      syncConflict: false,
      version: Number(vRow?.version || Number(fresh.version || 1) + 1),
    };
  });

  if (txOut.idempotentReplay) {
    const ticket = await hydrateTicketPayload(ticketId, allowCosts, allowDispatchNotes);
    return c.json(
      {
        ok: true,
        idempotent_replay: true,
        sync_conflict: txOut.syncConflict,
        history_entry: txOut.dup,
        ticket,
      },
      200,
    );
  }

  const historyEntry = await get<Record<string, unknown>>("SELECT * FROM ticket_status_history WHERE id = ?", [
    historyId,
  ]);

  // Gate automated side effects strictly on sync_conflict = 0
  let reviewScheduled = false;
  if (!txOut.syncConflict && !isConflict) {
    const actor = await resolveActorFromContext(c);
    await recordJobAudit({
      jobId: ticketId,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      action: "status_changed",
      summary: `Status changed to ${targetStatus.label}${note ? ` — ${note}` : ""}`,
      changes: [
        {
          field: "status",
          label: "Status",
          before: String(existingJob.status || ""),
          after: targetStatus.label,
        },
      ],
    });

    const sideEffects = await fireStatusSideEffects({
      ticketId,
      targetStatus,
      existingJob,
      note,
      actorName: actor.actorName,
      origin: resolveRequestPublicOrigin(c),
    });
    reviewScheduled = sideEffects.reviewScheduled;

    await emitRealtimeEvent({
      type: "ticket.status_changed",
      id: ticketId,
      version: txOut.version,
      actor_mutation_id: clientMutationId || null,
    });
  } else {
    await emitRealtimeEvent({
      type: "ticket.conflict",
      id: ticketId,
      version: txOut.version,
      actor_mutation_id: clientMutationId || null,
    });
  }

  const ticket = await hydrateTicketPayload(ticketId, allowCosts, allowDispatchNotes);
  return c.json(
    {
      ok: true,
      sync_conflict: txOut.syncConflict,
      review_scheduled: reviewScheduled,
      prompts_invoice: !txOut.syncConflict && targetStatus.prompts_invoice === 1,
      triggers_review: !txOut.syncConflict && targetStatus.triggers_review === 1,
      status: targetStatus,
      history_entry: historyEntry,
      ticket,
    },
    200,
  );
}

ticketWorkflowsApp.post("/api/tickets/:id/status", handleStatusTransition);
ticketWorkflowsApp.post("/api/jobs/:id/status", handleStatusTransition);

async function handleResolveStatusConflict(c: import("hono").Context) {
  const { errorResponse } = await checkPermission(c, ["action.jobs.create_edit", "action.jobs.assign_dispatch"]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const ticketId = c.req.param("id") || "";
  const historyId = c.req.param("historyId") || "";
  const body = (await c.req.json().catch(() => null)) as { resolution?: string; action?: string } | null;
  const rawChoice = body?.resolution || body?.action;
  const resolution = rawChoice === "apply_offline" ? "apply_offline" : "keep_server";

  const historyRow = await get<{
    id: string;
    ticket_id: string;
    status_id: string;
    note: string;
    reschedule_date: string;
    occurred_at: string;
    sync_conflict: number;
  }>("SELECT * FROM ticket_status_history WHERE id = ? AND ticket_id = ?", [historyId, ticketId]);

  if (!historyRow) return c.json({ error: "Conflict history record not found." }, 404);

  const existingJob = await get<Record<string, unknown>>("SELECT * FROM jobs WHERE id = ?", [ticketId]);
  if (!existingJob) return c.json({ error: "Ticket not found." }, 404);

  const targetStatus = await get<TicketStatusRow>("SELECT * FROM ticket_statuses WHERE id = ?", [historyRow.status_id]);
  if (!targetStatus) return c.json({ error: "Target status not found." }, 404);

  const actorAttr = await getActorAttribution(c);
  const nowIso = new Date().toISOString();

  const txOut = runInTransactionSync((db) => {
    db.prepare(
      "UPDATE ticket_status_history SET sync_conflict = 0, resolved_at = ?, resolved_by = ? WHERE id = ?",
    ).run(nowIso, actorAttr.username, historyId);

    const remaining = db
      .prepare("SELECT COUNT(*) AS n FROM ticket_status_history WHERE ticket_id = ? AND sync_conflict = 1")
      .get(ticketId) as { n: number };
    const hasMoreConflicts = Number(remaining?.n ?? 0) > 0 ? 1 : 0;

    if (resolution === "apply_offline") {
      const legacyStatus = mapTicketStatusToLegacyJobStatus(targetStatus.key, targetStatus.system_effect);
      const updates = [
        "status_id = ?",
        "status = ?",
        "has_sync_conflict = ?",
        "version = COALESCE(version, 1) + 1",
        "updated_at = datetime('now')",
      ];
      const vals: Array<string | number | null> = [targetStatus.id, legacyStatus, hasMoreConflicts];
      if (targetStatus.system_effect === "completed") {
        const effDone = existingJob.completed_at
          ? normalizeToUtcIso(String(existingJob.completed_at))
          : normalizeToUtcIso(historyRow.occurred_at || nowIso);
        if (!existingJob.completed_at) {
          updates.push("completed_at = ?");
          vals.push(effDone);
        }
        closeOpenTicketTimersSync(db, ticketId, effDone, "Auto-stopped on job completion");
      } else if (existingJob.completed_at) {
        updates.push("completed_at = NULL");
      }
      if (targetStatus.system_effect === "rescheduled" && historyRow.reschedule_date) {
        updates.push("scheduled_date = ?", "reschedule_date = ?");
        vals.push(historyRow.reschedule_date, historyRow.reschedule_date);
      }
      db.prepare(`UPDATE jobs SET ${updates.join(", ")} WHERE id = ?`).run(...vals, ticketId);
    } else {
      db.prepare("UPDATE jobs SET has_sync_conflict = ?, updated_at = datetime('now') WHERE id = ?").run(
        hasMoreConflicts,
        ticketId,
      );
    }

    const vRow = db.prepare("SELECT version FROM jobs WHERE id = ?").get(ticketId) as { version: number };
    return { version: Number(vRow?.version || 1), hasMoreConflicts };
  });

  let reviewScheduled = false;
  if (resolution === "apply_offline") {
    const actor = await resolveActorFromContext(c);
    const sideEffects = await fireStatusSideEffects({
      ticketId,
      targetStatus,
      existingJob,
      note: historyRow.note || "",
      actorName: actor.actorName,
      origin: resolveRequestPublicOrigin(c),
    });
    reviewScheduled = sideEffects.reviewScheduled;
  }

  await emitRealtimeEvent({
    type: "ticket.status_changed",
    id: ticketId,
    version: txOut.version,
  });

  const [allowCosts, allowDispatchNotes] = await Promise.all([
    canViewPartCost(c),
    canAccessDispatchNotes(c),
  ]);
  const ticket = await hydrateTicketPayload(ticketId, allowCosts, allowDispatchNotes);
  return c.json(
    {
      ok: true,
      resolution,
      review_scheduled: reviewScheduled,
      prompts_invoice: resolution === "apply_offline" && targetStatus.prompts_invoice === 1,
      ticket,
    },
    200,
  );
}

ticketWorkflowsApp.post("/api/tickets/:id/conflicts/:historyId/resolve", handleResolveStatusConflict);
ticketWorkflowsApp.post("/api/jobs/:id/conflicts/:historyId/resolve", handleResolveStatusConflict);

// ════════════════════════════════════════════════════════════════════
// 4. APPEND-ONLY IDEMPOTENT CHILD RECORD ENDPOINTS (NO VERSION CHECK)
// ════════════════════════════════════════════════════════════════════

// 4a. Append-only Notes: POST /api/tickets/:id/notes
ticketWorkflowsApp.post("/api/tickets/:id/notes", async (c) => {
  const { errorResponse } = await checkPermission(c, ["action.jobs.create_edit", "tab.jobs"]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const ticketId = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const content = String(body?.content || "").trim();
  if (!content) return c.json({ error: "Note content is required." }, 400);

  const clientMutationId = String(
    body?.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();

  if (clientMutationId) {
    const existing = await get<Record<string, unknown>>(
      "SELECT * FROM job_notes WHERE client_mutation_id = ?",
      [clientMutationId],
    );
    if (existing) return c.json({ ok: true, idempotent_replay: true, note: existing }, 200);
  }

  const job = await get<{ id: string }>("SELECT id FROM jobs WHERE id = ?", [ticketId]);
  if (!job) return c.json({ error: "Ticket not found." }, 404);

  const actor = await getActorAttribution(c);
  const occurredAt = String(body?.occurred_at || new Date().toISOString());
  const syncedAt = new Date().toISOString();

  const note = await get<Record<string, unknown>>(
    `INSERT INTO job_notes (job_id, content, created_by, client_mutation_id, occurred_at, synced_at)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
    [ticketId, content, actor.username, clientMutationId || null, occurredAt, syncedAt],
  );

  await emitRealtimeEvent({
    type: "ticket.note_added",
    id: ticketId,
    actor_mutation_id: clientMutationId || null,
  });
  return c.json({ ok: true, note }, 201);
});

// 4b. Append-only Photos (supports BOTH binary multipart FormData and JSON data_url): POST /api/tickets/:id/photos
ticketWorkflowsApp.post("/api/tickets/:id/photos", async (c) => {
  const { errorResponse } = await checkPermission(c, ["action.jobs.create_edit", "tab.jobs"]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const ticketId = c.req.param("id");
  const contentType = (c.req.header("content-type") || "").toLowerCase();
  let clientMutationId = String(c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "").trim();
  let category = "before";
  let caption = "";
  let occurredAt = new Date().toISOString();
  let mimeType = "image/jpeg";
  let width = 0;
  let height = 0;
  let bytes: Buffer | null = null;

  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.formData().catch(() => null);
    if (!form) return c.json({ error: "Invalid multipart form data." }, 400);
    const file = form.get("file") || form.get("photo");
    if (!(file instanceof File)) {
      return c.json({ error: "Photo file is required." }, 400);
    }
    const rawMime = (file.type || "image/jpeg").toLowerCase();
    mimeType = ALLOWED_PHOTO_MIMES[rawMime] ? rawMime : "image/jpeg";
    const ab = await file.arrayBuffer();
    bytes = Buffer.from(ab);
    category = String(form.get("category") || "before").trim();
    caption = String(form.get("caption") || "").trim().slice(0, 300);
    if (form.get("client_mutation_id")) clientMutationId = String(form.get("client_mutation_id")).trim();
    if (form.get("occurred_at")) occurredAt = String(form.get("occurred_at")).trim();
    width = Number(form.get("width") || 0) || 0;
    height = Number(form.get("height") || 0) || 0;
  } else {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: "Invalid photo payload." }, 400);
    if (body.client_mutation_id) clientMutationId = String(body.client_mutation_id).trim();
    category = String(body.category || "before").trim();
    caption = String(body.caption || "").trim().slice(0, 300);
    if (body.occurred_at) occurredAt = String(body.occurred_at).trim();
    width = Number(body.width || 0) || 0;
    height = Number(body.height || 0) || 0;
    const dataUrl = String(body.data_url || "");
    const match = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!match) return c.json({ error: "Invalid photo data URL." }, 400);
    mimeType = match[1];
    bytes = Buffer.from(match[2], "base64");
  }

  if (clientMutationId) {
    const existing = await get<Record<string, unknown>>(
      "SELECT * FROM job_photos WHERE client_mutation_id = ?",
      [clientMutationId],
    );
    if (existing) {
      return c.json({ ok: true, idempotent_replay: true, photo: { ...existing, url: `/api/photos/${existing.id}/file` } }, 200);
    }
  }

  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_PHOTO_BYTES) {
    return c.json({ error: "Photo must be between 1 byte and 5 MB." }, 400);
  }
  const safeCategory = ["before", "after", "data_plate", "damage"].includes(category) ? category : "before";
  const job = await get<{ id: string; asset_id: string | null }>("SELECT id, asset_id FROM jobs WHERE id = ?", [
    ticketId,
  ]);
  if (!job) return c.json({ error: "Ticket not found." }, 404);

  const ext = ALLOWED_PHOTO_MIMES[mimeType] || ".jpg";
  if (!existsSync(uploadsDir)) mkdirSync(uploadsDir, { recursive: true });
  const photoId = randomUUID();
  const filename = `${photoId}${ext}`;
  writeFileSync(join(uploadsDir, filename), bytes);

  const actor = await getActorAttribution(c);
  const syncedAt = new Date().toISOString();

  const row = await get<Record<string, unknown>>(
    `INSERT INTO job_photos (id, job_id, asset_id, category, caption, file_path, mime_type, width, height, size_bytes, created_by, client_mutation_id, occurred_at, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    [
      photoId,
      ticketId,
      job.asset_id ?? null,
      safeCategory,
      caption,
      filename,
      mimeType,
      width,
      height,
      bytes.byteLength,
      actor.username,
      clientMutationId || null,
      occurredAt,
      syncedAt,
    ],
  );

  await emitRealtimeEvent({
    type: "ticket.photo_added",
    id: ticketId,
    actor_mutation_id: clientMutationId || null,
  });

  return c.json({ ok: true, photo: { ...row!, url: `/api/photos/${photoId}/file` } }, 201);
});

// 4c. Append-only Signatures: POST /api/tickets/:id/signatures
ticketWorkflowsApp.post("/api/tickets/:id/signatures", async (c) => {
  const { errorResponse } = await checkPermission(c, ["action.jobs.create_edit", "tab.jobs"]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const ticketId = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const signerName = String(body?.signer_name || "").trim();
  const signatureData = String(body?.signature_data || "").trim();
  if (!signerName || !signatureData) {
    return c.json({ error: "signer_name and signature_data are required." }, 400);
  }

  const clientMutationId = String(
    body?.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();
  if (clientMutationId) {
    const existing = await get<Record<string, unknown>>(
      "SELECT * FROM job_signatures WHERE client_mutation_id = ?",
      [clientMutationId],
    );
    if (existing) return c.json({ ok: true, idempotent_replay: true, signature: existing }, 200);
  }

  const job = await get<{ id: string }>("SELECT id FROM jobs WHERE id = ?", [ticketId]);
  if (!job) return c.json({ error: "Ticket not found." }, 404);

  const actor = await getActorAttribution(c);
  const occurredAt = String(body?.occurred_at || new Date().toISOString());
  const syncedAt = new Date().toISOString();
  const mimeType = String(body?.mime_type || "image/png");

  const sig = await get<Record<string, unknown>>(
    `INSERT INTO job_signatures (job_id, signer_name, signature_data, mime_type, signed_at, created_by, client_mutation_id, occurred_at, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(job_id) DO UPDATE SET
       signer_name = excluded.signer_name,
       signature_data = excluded.signature_data,
       mime_type = excluded.mime_type,
       signed_at = excluded.signed_at,
       created_by = excluded.created_by,
       client_mutation_id = COALESCE(excluded.client_mutation_id, job_signatures.client_mutation_id),
       occurred_at = excluded.occurred_at,
       synced_at = excluded.synced_at
     RETURNING *`,
    [ticketId, signerName, signatureData, mimeType, occurredAt, actor.username, clientMutationId || null, occurredAt, syncedAt],
  );

  await emitRealtimeEvent({
    type: "ticket.signature_added",
    id: ticketId,
    actor_mutation_id: clientMutationId || null,
  });
  return c.json({ ok: true, signature: sig }, 201);
});

// 4d. Append-only Timer Logs: GET & POST /api/tickets/:id/timer
ticketWorkflowsApp.get("/api/tickets/:id/timer", async (c) => {
  await ensureTicketWorkflowSchema();
  const ticketId = c.req.param("id");
  const logs = await loadNormalizedTicketTimerLogs(ticketId);
  return c.json({ logs }, 200);
});

ticketWorkflowsApp.post("/api/tickets/:id/timer", async (c) => {
  const { session, errorResponse } = await checkPermission(c, ["action.jobs.create_edit", "tab.jobs"]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const ticketId = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload." }, 400);

  const clientMutationId = String(
    body.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();
  if (clientMutationId) {
    const existing = await get<Record<string, unknown>>(
      "SELECT * FROM ticket_timer_logs WHERE client_mutation_id = ?",
      [clientMutationId],
    );
    if (existing) {
      const timerLogs = await loadNormalizedTicketTimerLogs(ticketId);
      return c.json(
        {
          ok: true,
          idempotent_replay: true,
          log: normalizeTimerLogRow(existing),
          timer_logs: timerLogs,
        },
        200,
      );
    }
  }

  const job = await get<{
    id: string;
    technician_id: string | null;
    status: string;
    started_at: string | null;
    completed_at: string | null;
  }>(
    "SELECT id, technician_id, status, started_at, completed_at FROM jobs WHERE id = ?",
    [ticketId],
  );
  if (!job) return c.json({ error: "Ticket not found." }, 404);

  const rawAction = String(body.action || "log").trim().toLowerCase();
  const action = ["start", "stop", "pause", "log"].includes(rawAction) ? rawAction : "log";
  const occurredAt = normalizeToUtcIso(String(body.occurred_at || new Date().toISOString()).trim());
  const syncedAt = new Date().toISOString();
  const note = String(body.note || "").trim().slice(0, 300);
  const techId = (body.technician_id ? String(body.technician_id) : null) || session?.technicianId || job.technician_id || null;
  const actor = await getActorAttribution(c);

  const isCompletedJob = job.status === "completed";
  if (action === "start" && isCompletedJob) {
    return c.json({ error: "Cannot start Wrench Time on a completed job." }, 400);
  }

  const txResult = runInTransactionSync((db) => {
    // First repair any legacy unpaired rows on this ticket so open state is canonical
    repairTicketTimersSync(db, ticketId);

    if (action === "start") {
      // Idempotently return any already-active timer session instead of stacking duplicates
      const existingOpen = db
        .prepare(
          `SELECT * FROM ticket_timer_logs
           WHERE ticket_id = ? AND action = 'start' AND (ended_at IS NULL OR TRIM(ended_at) = '')
           ORDER BY occurred_at DESC, rowid DESC LIMIT 1`,
        )
        .get(ticketId) as Record<string, unknown> | undefined;
      if (existingOpen) {
        return { log: existingOpen, closedCount: 0, alreadyRunning: true };
      }

      const startedAt = normalizeToUtcIso(String(body.started_at || occurredAt).trim());
      const inserted = db
        .prepare(
          `INSERT INTO ticket_timer_logs (ticket_id, technician_id, action, started_at, ended_at, duration_seconds, note, created_by, client_mutation_id, occurred_at, synced_at)
           VALUES (?, ?, 'start', ?, '', 0, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(
          ticketId,
          techId,
          startedAt,
          note,
          actor.username,
          clientMutationId || null,
          occurredAt,
          syncedAt,
        ) as Record<string, unknown>;

      if (!job.started_at) {
        db.prepare("UPDATE jobs SET started_at = ?, updated_at = datetime('now') WHERE id = ?").run(
          startedAt,
          ticketId,
        );
      }
      return { log: inserted, closedCount: 0, alreadyRunning: false };
    }

    if (action === "stop" || action === "pause") {
      const stopAt = normalizeToUtcIso(String(body.ended_at || occurredAt).trim());
      // Atomically close every open 'start' session row with ended_at & exact duration_seconds
      const closedCount = closeOpenTicketTimersSync(db, ticketId, stopAt);
      // Record an audit marker row with duration_seconds = 0 (Safeguard #1: duration lives ONLY on the closed 'start' row)
      const inserted = db
        .prepare(
          `INSERT INTO ticket_timer_logs (ticket_id, technician_id, action, started_at, ended_at, duration_seconds, note, created_by, client_mutation_id, occurred_at, synced_at)
           VALUES (?, ?, ?, '', ?, 0, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(
          ticketId,
          techId,
          action,
          stopAt,
          note,
          actor.username,
          clientMutationId || null,
          occurredAt,
          syncedAt,
        ) as Record<string, unknown>;
      return { log: inserted, closedCount, alreadyRunning: false };
    }

    // Standalone manual 'log' entry
    const startedAt = String(body.started_at || "").trim();
    const endedAt = String(body.ended_at || occurredAt).trim();
    const durationSeconds = Math.max(0, Math.round(Number(body.duration_seconds || 0) || 0));
    const inserted = db
      .prepare(
        `INSERT INTO ticket_timer_logs (ticket_id, technician_id, action, started_at, ended_at, duration_seconds, note, created_by, client_mutation_id, occurred_at, synced_at)
         VALUES (?, ?, 'log', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        ticketId,
        techId,
        startedAt,
        endedAt,
        durationSeconds,
        note,
        actor.username,
        clientMutationId || null,
        occurredAt,
        syncedAt,
      ) as Record<string, unknown>;
    return { log: inserted, closedCount: 0, alreadyRunning: false };
  });

  const timerLogs = await loadNormalizedTicketTimerLogs(ticketId);

  await emitRealtimeEvent({
    type: "ticket.timer_logged",
    id: ticketId,
    actor_mutation_id: clientMutationId || null,
  });
  return c.json(
    {
      ok: true,
      log: normalizeTimerLogRow(txResult.log),
      closed_count: txResult.closedCount,
      already_running: txResult.alreadyRunning,
      timer_logs: timerLogs,
    },
    txResult.alreadyRunning ? 200 : 201,
  );
});

// Admin / Dispatcher Wrench Time duration editor (caps/corrects saved total without double-counting)
ticketWorkflowsApp.put("/api/tickets/:id/timer/duration", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.jobs.create_edit");
  if (errorResponse) return errorResponse;
  const agentBypass = isAgentBypassRequest(c);
  const canEditDuration =
    agentBypass ||
    Boolean(session?.isSystemAdmin) ||
    session?.role === "admin" ||
    session?.role === "dispatcher";
  if (!canEditDuration) {
    return c.json(
      { error: "Only Admins and Dispatchers can edit saved Wrench Time duration." },
      403,
    );
  }

  await ensureTicketWorkflowSchema();
  const ticketId = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as {
    duration_minutes?: number;
    note?: string;
  } | null;
  if (!body || body.duration_minutes === undefined || body.duration_minutes === null) {
    return c.json({ error: "duration_minutes is required." }, 400);
  }
  const durationMinutes = Number(body.duration_minutes);
  if (!Number.isFinite(durationMinutes) || durationMinutes < 0 || durationMinutes > 14400) {
    return c.json({ error: "duration_minutes must be between 0 and 14400 (240 hours)." }, 400);
  }

  const job = await get<{
    id: string;
    technician_id: string | null;
    started_at: string | null;
    completed_at: string | null;
  }>(
    "SELECT id, technician_id, started_at, completed_at FROM jobs WHERE id = ?",
    [ticketId],
  );
  if (!job) return c.json({ error: "Ticket not found." }, 404);

  const actor = await getActorAttribution(c);
  const nowIso = new Date().toISOString();
  const effectiveEnd =
    job.completed_at && String(job.completed_at).trim() ? String(job.completed_at).trim() : nowIso;
  const durationSeconds = Math.max(0, Math.round(durationMinutes * 60));
  const reasonNote = String(body.note || "").trim().slice(0, 220);
  const fullNote = reasonNote
    ? `Admin adjusted Wrench Time (${Math.round(durationMinutes)}m): ${reasonNote}`
    : `Admin adjusted Wrench Time to ${Math.round(durationMinutes)}m`;

  runInTransactionSync((db) => {
    closeOpenTicketTimersSync(db, ticketId, effectiveEnd, "Closed during Admin duration edit");
    // Zero out previous rows' duration_seconds while keeping start/end timestamps intact for audit trail
    db.prepare("UPDATE ticket_timer_logs SET duration_seconds = 0 WHERE ticket_id = ?").run(ticketId);
    db.prepare(
      `INSERT INTO ticket_timer_logs (ticket_id, technician_id, action, started_at, ended_at, duration_seconds, note, created_by, occurred_at, synced_at)
       VALUES (?, ?, 'log', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      ticketId,
      job.technician_id || null,
      String(job.started_at || ""),
      effectiveEnd,
      durationSeconds,
      fullNote,
      actor.username,
      nowIso,
      nowIso,
    );
  });

  const timerLogs = await loadNormalizedTicketTimerLogs(ticketId);
  await emitRealtimeEvent({ type: "ticket.timer_logged", id: ticketId });
  await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });

  return c.json(
    {
      ok: true,
      duration_minutes: Math.round(durationMinutes),
      duration_seconds: durationSeconds,
      timer_logs: timerLogs,
    },
    200,
  );
});

// 4e. Atomic Add Part (van stock decrement + offline stock_discrepancy safety): POST /api/tickets/:id/parts
ticketWorkflowsApp.post("/api/tickets/:id/parts", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.inventory.scan_use");
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const ticketId = c.req.param("id");
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload." }, 400);

  const allowCosts = await canViewPartCost(c);
  const badCostFields = findUnauthorizedCostWriteFields(body, allowCosts);
  if (badCostFields.length > 0) {
    return c.json(
      { error: `Permission denied: cannot supply restricted cost field(s): ${badCostFields.join(", ")}`, code: "FORBIDDEN" },
      403,
    );
  }

  const clientMutationId = String(
    body.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();

  if (clientMutationId) {
    const existing = await get<Record<string, unknown>>(
      `SELECT jm.*, m.name AS material_name, m.unit AS material_unit
       FROM job_materials jm
       LEFT JOIN materials m ON m.id = jm.material_id
       WHERE jm.client_mutation_id = ?`,
      [clientMutationId],
    );
    if (existing) {
      return c.json(
        {
          ok: true,
          idempotent_replay: true,
          part: redactWholesaleFields(existing, allowCosts),
          stock_discrepancy: Number(existing.stock_discrepancy || 0) === 1,
        },
        200,
      );
    }
  }

  const materialId = String(body.material_id || "").trim();
  const quantity = Number(body.quantity || 0);
  if (!materialId || !Number.isFinite(quantity) || quantity <= 0) {
    return c.json({ error: "Valid material_id and positive quantity are required." }, 400);
  }

  const explicitLocationId = body.location_id ? String(body.location_id).trim() : null;
  const occurredAt = String(body.occurred_at || new Date().toISOString());
  const syncedAt = new Date().toISOString();
  const retailOverride =
    body.retail_price !== undefined && body.retail_price !== null && Number.isFinite(Number(body.retail_price))
      ? Math.max(0, Number(body.retail_price))
      : null;

  const actor = await getActorAttribution(c);

  const txResult = runInTransactionSync((db) => {
    if (clientMutationId) {
      const existingInTx = db
        .prepare(
          `SELECT jm.*, m.name AS material_name, m.unit AS material_unit, COALESCE(m.sku, '') AS material_sku,
             COALESCE(m.part_number, '') AS material_part_number
           FROM job_materials jm
           LEFT JOIN materials m ON m.id = jm.material_id
           WHERE jm.client_mutation_id = ?`,
        )
        .get(clientMutationId) as Record<string, unknown> | undefined;
      if (existingInTx) {
        return {
          status: 200 as const,
          idempotentReplay: true as const,
          part: existingInTx,
          stockDiscrepancy: Number(existingInTx.stock_discrepancy || 0) === 1,
        };
      }
    }

    const job = db
      .prepare("SELECT id, identifier, technician_id FROM jobs WHERE id = ?")
      .get(ticketId) as { id: string; identifier: string; technician_id: string | null } | undefined;
    if (!job) return { error: "Ticket not found", status: 404 as const };

    const mat = db
      .prepare("SELECT id, name, unit, unit_cost, COALESCE(retail_price, 0) AS retail_price, in_stock FROM materials WHERE id = ?")
      .get(materialId) as
      | { id: string; name: string; unit: string; unit_cost: number; retail_price: number; in_stock: number }
      | undefined;
    if (!mat) return { error: "Material not found", status: 404 as const };

    // Resolve technician's assigned van stock location (or explicit location_id, fallback to Main Warehouse)
    let targetLocId = explicitLocationId;
    if (!targetLocId) {
      const techId = session?.technicianId || job.technician_id;
      if (techId) {
        const van = db
          .prepare("SELECT id FROM locations WHERE technician_id = ? AND type = 'van' AND active = 1 LIMIT 1")
          .get(techId) as { id: string } | undefined;
        if (van?.id) targetLocId = van.id;
      }
    }
    if (!targetLocId) {
      const wh = db
        .prepare("SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1")
        .get() as { id: string } | undefined;
      if (wh?.id) targetLocId = wh.id;
    }

    let stockDiscrepancy = 0;
    let remainingQty = 0;

    if (targetLocId) {
      const stockRow = db
        .prepare("SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?")
        .get(targetLocId, materialId) as { quantity: number } | undefined;
      const currentQty = Number(stockRow?.quantity ?? 0);
      if (currentQty < quantity) {
        stockDiscrepancy = 1;
      }
      remainingQty = Math.max(0, currentQty - quantity);
      db.prepare(
        `INSERT INTO location_stock (location_id, material_id, quantity, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')`,
      ).run(targetLocId, materialId, remainingQty);

      const sumRow = db
        .prepare("SELECT COALESCE(SUM(quantity), 0) AS total FROM location_stock WHERE material_id = ?")
        .get(materialId) as { total: number };
      db.prepare("UPDATE materials SET in_stock = ? WHERE id = ?").run(Number(sumRow?.total ?? 0), materialId);
    } else {
      const currentTotal = Number(mat.in_stock ?? 0);
      if (currentTotal < quantity) stockDiscrepancy = 1;
      remainingQty = Math.max(0, currentTotal - quantity);
      db.prepare("UPDATE materials SET in_stock = ? WHERE id = ?").run(remainingQty, materialId);
    }

    const unitCostSnapshot = allowCosts && body.unit_cost !== undefined ? Number(body.unit_cost) : Number(mat.unit_cost || 0);
    const baseRetail = Number(mat.retail_price || 0) > 0 ? Number(mat.retail_price) : Number(mat.unit_cost || 0);
    const retailPriceSnapshot =
      retailOverride !== null && (retailOverride > 0 || (allowCosts && body.retail_price === 0))
        ? retailOverride
        : baseRetail;

    const lineId = randomUUID();
    db.prepare(
      `INSERT INTO job_materials
        (id, job_id, material_id, quantity, unit_cost, unit_cost_snapshot, retail_price_snapshot, stock_discrepancy, client_mutation_id, occurred_at, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      lineId,
      ticketId,
      materialId,
      quantity,
      unitCostSnapshot,
      unitCostSnapshot,
      retailPriceSnapshot,
      stockDiscrepancy,
      clientMutationId || null,
      occurredAt,
      syncedAt,
    );

    if (stockDiscrepancy === 1) {
      db.prepare(
        "INSERT INTO job_notes (job_id, content, created_by, occurred_at, synced_at) VALUES (?, ?, ?, ?, ?)",
      ).run(
        ticketId,
        `Stock Discrepancy Alert: ${quantity} ${mat.unit} of ${mat.name} logged on ticket, exceeding available van stock. Dispatch/Admin review needed.`,
        actor.username,
        occurredAt,
        syncedAt,
      );
    }

    const inserted = db
      .prepare(
        `SELECT jm.*, m.name AS material_name, m.unit AS material_unit, COALESCE(m.sku, '') AS material_sku,
           COALESCE(m.part_number, '') AS material_part_number
         FROM job_materials jm
         LEFT JOIN materials m ON m.id = jm.material_id
         WHERE jm.id = ?`,
      )
      .get(lineId) as Record<string, unknown>;

    return {
      status: 201 as const,
      idempotentReplay: false as const,
      part: inserted,
      stockDiscrepancy: stockDiscrepancy === 1,
      remainingQty,
      matName: mat.name,
      matUnit: mat.unit,
    };
  });

  if ("error" in txResult) {
    return c.json({ error: txResult.error }, txResult.status);
  }

  if (txResult.idempotentReplay) {
    return c.json(
      {
        ok: true,
        idempotent_replay: true,
        part: redactWholesaleFields(txResult.part, allowCosts),
        stock_discrepancy: txResult.stockDiscrepancy,
      },
      200,
    );
  }

  await syncUsedPartToDraftInvoice({
    jobId: ticketId,
    materialId,
    description: txResult.matName || "Used Part",
    quantity,
    unitPrice: Number(txResult.part?.retail_price_snapshot || txResult.part?.unit_cost_snapshot || 0),
    sourcePartLogId: txResult.part?.id ? String(txResult.part.id) : null,
  });

  const auditActor = await resolveActorFromContext(c);
  await recordJobAudit({
    jobId: ticketId,
    actorName: auditActor.actorName,
    actorRole: auditActor.actorRole,
    action: txResult.stockDiscrepancy ? "material_added_stock_discrepancy" : "material_added",
    summary: `Added ${quantity} ${txResult.matUnit} of ${txResult.matName}${txResult.stockDiscrepancy ? " (stock discrepancy flagged)" : ""}`,
    changes: [
      {
        field: "materials",
        label: "Part Added",
        before: "—",
        after: `${quantity} ${txResult.matUnit} × ${txResult.matName}`,
      },
    ],
  });

  await Promise.all([
    emitRealtimeEvent({ type: "ticket.part_added", id: ticketId, actor_mutation_id: clientMutationId || null }),
    emitRealtimeEvent({ type: "inventory.updated", id: materialId, actor_mutation_id: clientMutationId || null }),
  ]);

  return c.json(
    {
      ok: true,
      part: redactWholesaleFields(txResult.part, allowCosts),
      stock_discrepancy: txResult.stockDiscrepancy,
      remaining_van_qty: txResult.remainingQty,
    },
    201,
  );
});

// 4f. Append-only Part Request (writes to canonical `parts_orders` without decrementing stock):
// POST /api/tickets/:id/part-requests & /api/part-requests
async function handleCreatePartRequest(c: import("hono").Context, explicitTicketId?: string) {
  const { session, errorResponse } = await checkPermission(c, ["action.jobs.create_edit", "action.inventory.scan_use", "tab.jobs"]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload." }, 400);

  const allowCosts = await canViewPartCost(c);
  const badCostFields = findUnauthorizedCostWriteFields(body, allowCosts);
  if (badCostFields.length > 0) {
    return c.json(
      { error: `Permission denied: cannot supply restricted cost field(s): ${badCostFields.join(", ")}`, code: "FORBIDDEN" },
      403,
    );
  }

  const clientMutationId = String(
    body.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();
  if (clientMutationId) {
    const existing = await get<Record<string, unknown>>(
      "SELECT * FROM parts_orders WHERE client_mutation_id = ?",
      [clientMutationId],
    );
    if (existing) {
      return c.json(
        { ok: true, idempotent_replay: true, order: redactWholesaleFields(existing, allowCosts), part_request: redactWholesaleFields(existing, allowCosts) },
        200,
      );
    }
  }

  const jobId = String(explicitTicketId || body.ticket_id || body.job_id || "").trim();
  const partName = String(body.part_name || "").trim();
  const quantity = Number(body.quantity ?? 1);
  if (!jobId) return c.json({ error: "ticket_id / job_id is required." }, 400);
  if (!partName) return c.json({ error: "Part name or description is required." }, 400);
  if (!Number.isFinite(quantity) || quantity <= 0) return c.json({ error: "Quantity must be positive." }, 400);

  const job = await get<{
    id: string;
    identifier: string;
    technician_id: string | null;
    model_number: string;
    serial_number: string;
    asset_model: string | null;
    asset_serial: string | null;
  }>(
    `SELECT j.id, j.identifier, j.technician_id, j.model_number, j.serial_number,
       a.model AS asset_model, a.serial_number AS asset_serial
     FROM jobs j
     LEFT JOIN assets a ON a.id = j.asset_id
     WHERE j.id = ?`,
    [jobId],
  );
  if (!job) return c.json({ error: "Ticket not found." }, 404);

  const materialId = body.material_id ? String(body.material_id).trim() : null;
  let partNumber = String(body.part_number || "").trim();
  if (materialId && !partNumber) {
    const mat = await get<{ part_number: string; sku: string }>(
      "SELECT COALESCE(part_number, '') AS part_number, COALESCE(sku, '') AS sku FROM materials WHERE id = ?",
      [materialId],
    );
    partNumber = mat?.part_number || mat?.sku || "";
  }

  const urgencyRaw = String(body.urgency || "normal").trim().toLowerCase();
  const urgency = ["low", "normal", "high", "urgent", "emergency"].includes(urgencyRaw) ? urgencyRaw : "normal";
  const equipmentModel = String(body.equipment_model || job.model_number || job.asset_model || "").trim();
  const equipmentSerial = String(body.equipment_serial || job.serial_number || job.asset_serial || "").trim();
  const supplier = String(body.supplier || "").trim();
  const notes = String(body.notes || "").trim().slice(0, 500);
  const occurredAt = String(body.occurred_at || new Date().toISOString());
  const syncedAt = new Date().toISOString();
  const setStatusPartsOrdered = body.set_status_parts_ordered === true;

  let destLocId: string | null = null;
  const reqTechId = session?.technicianId || job.technician_id;
  if (reqTechId) {
    const van = await get<{ id: string }>(
      "SELECT id FROM locations WHERE technician_id = ? AND type = 'van' AND active = 1 LIMIT 1",
      [reqTechId],
    );
    destLocId = van?.id || null;
  }

  const orderId = randomUUID();
  const order = await get<Record<string, unknown>>(
    `INSERT INTO parts_orders
      (id, job_id, material_id, part_name, part_number, quantity, requested_by_technician_id, destination_location_id,
       status, supplier, notes, urgency, equipment_model, equipment_serial, client_mutation_id, occurred_at, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
    [
      orderId,
      jobId,
      materialId,
      partName,
      partNumber,
      quantity,
      reqTechId,
      destLocId,
      supplier,
      notes,
      urgency,
      equipmentModel,
      equipmentSerial,
      clientMutationId || null,
      occurredAt,
      syncedAt,
    ],
  );

  // Optionally set ticket status to Parts Ordered without decrementing any stock
  if (setStatusPartsOrdered) {
    const partsStatus = await get<TicketStatusRow>(
      "SELECT * FROM ticket_statuses WHERE system_effect = 'waiting_parts' AND is_active = 1 ORDER BY sort_order ASC LIMIT 1",
    );
    if (partsStatus) {
      await run(
        "UPDATE jobs SET status_id = ?, status = 'parts_pending', version = COALESCE(version, 1) + 1, updated_at = datetime('now') WHERE id = ?",
        [partsStatus.id, jobId],
      );
      await emitRealtimeEvent({ type: "ticket.status_changed", id: jobId, actor_mutation_id: clientMutationId || null });
    } else {
      await run(
        "UPDATE jobs SET status = 'parts_pending', version = COALESCE(version, 1) + 1, updated_at = datetime('now') WHERE id = ?",
        [jobId],
      );
    }
  }

  await run(
    "INSERT INTO job_notes (job_id, content, occurred_at, synced_at) VALUES (?, ?, ?, ?)",
    [
      jobId,
      `Part Requested (${urgency}): ${quantity}x ${partName}${partNumber ? ` (${partNumber})` : ""}${equipmentModel ? ` · Model ${equipmentModel}` : ""}.`,
      occurredAt,
      syncedAt,
    ],
  );

  await emitRealtimeEvent({ type: "parts_queue.updated", id: orderId, actor_mutation_id: clientMutationId || null });

  const redacted = redactWholesaleFields(order!, allowCosts);
  return c.json({ ok: true, order: redacted, part_request: redacted }, 201);
}

ticketWorkflowsApp.post("/api/tickets/:id/part-requests", (c) => handleCreatePartRequest(c, c.req.param("id")));
ticketWorkflowsApp.post("/api/part-requests", (c) => handleCreatePartRequest(c));
ticketWorkflowsApp.get("/api/part-requests", async (c) => {
  await ensureTicketWorkflowSchema();
  const status = c.req.query("status");
  const watchdog = c.req.query("watchdog");
  const overdueParam = c.req.query("overdue_in_transit");
  const readyParam = c.req.query("ready_unscheduled");
  const allowCosts = await canViewPartCost(c);
  let where = "WHERE 1=1";
  const params: unknown[] = [];
  if (status && status !== "all" && status !== "overdue_in_transit" && status !== "ready_unscheduled") {
    where += " AND po.status = ?";
    params.push(status);
  }
  const [orders, liveStockMaps, readyUnscheduledJobs] = await Promise.all([
    query<Record<string, unknown>>(
      `SELECT po.*, j.identifier AS job_identifier, j.status AS job_status, j.scheduled_date AS job_date,
         j.technician_id AS job_technician_id,
         COALESCE(ts.system_effect, 'open') AS job_system_effect,
         c.name AS customer_name, t.name AS technician_name, l.name AS destination_location_name,
         m.sku AS material_sku, m.retail_price AS material_retail_price
       FROM parts_orders po
       JOIN jobs j ON j.id = po.job_id
       LEFT JOIN ticket_statuses ts ON ts.id = j.status_id
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN technicians t ON t.id = COALESCE(po.requested_by_technician_id, j.technician_id)
       LEFT JOIN locations l ON l.id = po.destination_location_id
       LEFT JOIN materials m ON m.id = po.material_id
       ${where}
       ORDER BY CASE po.status WHEN 'requested' THEN 0 WHEN 'partially_received' THEN 1 WHEN 'ordered' THEN 2 WHEN 'received' THEN 3 WHEN 'fulfilled_from_stock' THEN 4 ELSE 5 END, po.requested_at DESC`,
      params,
    ),
    getLiveStockAvailabilityByMpn(),
    getReadyUnscheduledJobIds(),
  ]);

  const now = new Date();
  const enriched = orders.map((o) => {
    const isOverdue = isOverdueInTransitOrder(
      {
        status: String(o.status || ""),
        job_status: String(o.job_status || ""),
        job_system_effect: String(o.job_system_effect || ""),
        eta_date: String(o.eta_date || ""),
        ordered_at: String(o.ordered_at || ""),
        requested_at: String(o.requested_at || ""),
      },
      now,
    );
    const isReadyUnscheduled = readyUnscheduledJobs.has(String(o.job_id));
    let liveStock = null;
    if (o.status === "requested") {
      const normMpn = normalizeMpn(String(o.part_number || ""));
      const normSuperseded = normalizeMpn(String(o.superseded_part_number || ""));
      const matched =
        (normMpn ? liveStockMaps.byNormMpn.get(normMpn) : undefined) ||
        (normSuperseded ? liveStockMaps.byNormMpn.get(normSuperseded) : undefined) ||
        (o.material_id ? liveStockMaps.byMaterialId.get(String(o.material_id)) : undefined);
      liveStock = matched || {
        main_warehouse_qty: 0,
        vans_qty: 0,
        total_available_qty: 0,
        by_location: [],
        matched_material_ids: [],
        available_units: [],
      };
    }
    return {
      ...o,
      overdue_in_transit: isOverdue,
      ready_unscheduled: isReadyUnscheduled,
      live_stock: liveStock,
    };
  });

  const filterOverdue =
    watchdog === "overdue_in_transit" ||
    status === "overdue_in_transit" ||
    overdueParam === "1" ||
    overdueParam === "true";
  const filterReady =
    watchdog === "ready_unscheduled" ||
    status === "ready_unscheduled" ||
    readyParam === "1" ||
    readyParam === "true";

  const filtered = filterOverdue
    ? enriched.filter((o) => o.overdue_in_transit)
    : filterReady
      ? enriched.filter((o) => o.ready_unscheduled && String((o as Record<string, unknown>).status || "") !== "cancelled")
      : enriched;

  const redacted = redactWholesaleFields(filtered, allowCosts);
  return c.json(
    {
      orders: redacted,
      part_requests: redacted,
      watchdogs: {
        overdue_in_transit_count: enriched.filter((o) => o.overdue_in_transit).length,
        ready_unscheduled_count: readyUnscheduledJobs.size,
        ready_unscheduled_job_ids: Array.from(readyUnscheduledJobs),
      },
    },
    200,
  );
});
