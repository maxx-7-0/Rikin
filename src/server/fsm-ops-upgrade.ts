import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { get, query, run } from "./db.js";
import { checkPermission, getActorAttribution, getSessionFromContext } from "./middleware/permissions.js";
import { buildJobFieldDiffs, recordJobAudit, resolveActorFromContext } from "./fsm-intake-audit.js";
import {
  assertFieldEditPermissions,
  assignTagIdsToEntity,
  getEntityTags,
} from "./fsm-customization.js";
import { resolveRequestPublicOrigin, scheduleReviewRequestForWorkOrder } from "./routes/reviews.js";
import { closeOpenTicketTimers } from "./routes/ticket-workflows.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

const ErrorSchema = z.object({ error: z.string(), fieldKey: z.string().optional() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

let opsUpgradeSchemaPromise: Promise<void> | null = null;

export async function ensureOpsUpgradeSchema(): Promise<void> {
  if (opsUpgradeSchemaPromise) return opsUpgradeSchemaPromise;
  opsUpgradeSchemaPromise = (async () => {
    await run(`
      CREATE TABLE IF NOT EXISTS job_technicians (
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        technician_id TEXT NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'helper' CHECK(role IN ('lead','helper')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (job_id, technician_id)
      )
    `);
    await run(
      "CREATE INDEX IF NOT EXISTS idx_job_technicians_tech ON job_technicians(technician_id, job_id)",
    );

    await run(`
      CREATE TABLE IF NOT EXISTS saved_filter_views (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        user_id TEXT NOT NULL,
        entity_type TEXT NOT NULL DEFAULT 'job',
        name TEXT NOT NULL,
        filters_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run(
      "CREATE INDEX IF NOT EXISTS idx_saved_filter_views_user ON saved_filter_views(user_id, entity_type)",
    );
  })().catch((err) => {
    opsUpgradeSchemaPromise = null;
    throw err;
  });
  return opsUpgradeSchemaPromise;
}

export interface JobHelperSummary {
  id: string;
  name: string;
  color: string;
}

export async function setJobHelperTechnicians(
  jobId: string,
  helperIds: ReadonlyArray<string> | undefined | null,
  leadTechId: string | null | undefined,
): Promise<JobHelperSummary[]> {
  await ensureOpsUpgradeSchema();
  const cleanIds = Array.from(
    new Set(
      (helperIds || [])
        .map((id) => String(id || "").trim())
        .filter((id) => Boolean(id) && id !== (leadTechId || "")),
    ),
  );
  await run("DELETE FROM job_technicians WHERE job_id = ? AND role = 'helper'", [jobId]);
  if (cleanIds.length > 0) {
    const placeholders = cleanIds.map(() => "?").join(", ");
    const validTechs = await query<{ id: string }>(
      `SELECT id FROM technicians WHERE id IN (${placeholders}) AND active = 1`,
      cleanIds,
    );
    for (const t of validTechs) {
      await run(
        "INSERT OR IGNORE INTO job_technicians (job_id, technician_id, role) VALUES (?, ?, 'helper')",
        [jobId, t.id],
      );
    }
  }
  const map = await getJobHelpersMap([jobId]);
  return map.get(jobId)?.techs || [];
}

export async function getJobHelpersMap(
  jobIds: ReadonlyArray<string>,
): Promise<Map<string, { ids: string[]; techs: JobHelperSummary[] }>> {
  const result = new Map<string, { ids: string[]; techs: JobHelperSummary[] }>();
  const clean = Array.from(new Set(jobIds.filter(Boolean)));
  if (clean.length === 0) return result;
  await ensureOpsUpgradeSchema();
  const placeholders = clean.map(() => "?").join(", ");
  const rows = await query<{
    job_id: string;
    technician_id: string;
    name: string;
    color: string;
  }>(
    `SELECT jt.job_id, jt.technician_id, t.name, t.color
     FROM job_technicians jt
     JOIN technicians t ON t.id = jt.technician_id
     WHERE jt.job_id IN (${placeholders}) AND jt.role = 'helper'
     ORDER BY lower(t.name) ASC`,
    clean,
  );
  for (const r of rows) {
    const entry = result.get(r.job_id) || { ids: [], techs: [] };
    entry.ids.push(r.technician_id);
    entry.techs.push({ id: r.technician_id, name: r.name, color: r.color });
    result.set(r.job_id, entry);
  }
  return result;
}

export async function attachHelpersToJobs<T extends Record<string, unknown>>(
  jobs: T[],
): Promise<Array<T & { helper_technician_ids: string[]; helper_technicians: JobHelperSummary[] }>> {
  if (jobs.length === 0) return [];
  const helpersMap = await getJobHelpersMap(jobs.map((j) => String(j.id || "")));
  return jobs.map((job) => {
    const h = helpersMap.get(String(job.id || ""));
    return {
      ...job,
      helper_technician_ids: h?.ids || [],
      helper_technicians: h?.techs || [],
    };
  });
}

function parseTimeToMinutes(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  if (!match) return 8 * 60;
  const h = Math.min(23, Math.max(0, Number(match[1])));
  const m = Math.min(59, Math.max(0, Number(match[2])));
  return h * 60 + m;
}

function formatMinutesToHHMM(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function estimateDriveMinutes(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const km = haversineKm(a, b);
  return Math.max(4, Math.min(120, Math.round((km * 1.32) / 0.72)));
}

export const fsmOpsUpgradeApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

// ════════════════════════════════════════════════════════════════════
// 1. SAVED JOB FILTER VIEWS
// ════════════════════════════════════════════════════════════════════

const FilterPayloadSchema = z.object({
  search: z.string().max(120).optional(),
  status: z.string().max(40).optional(),
  sla: z.string().max(40).optional(),
  tag_ids: z.array(z.string().uuid()).max(30).optional(),
  tag_match: z.enum(["any", "all"]).optional(),
});

fsmOpsUpgradeApp.openapi(
  createRoute({
    method: "get",
    path: "/api/saved-views",
    responses: {
      200: { description: "Saved filter views for signed-in user", content: json(z.any()) },
    },
  }),
  async (c) => {
    await ensureOpsUpgradeSchema();
    const session = await getSessionFromContext(c);
    const userId = session?.userId || "agent";
    const rows = await query<{
      id: string;
      user_id: string;
      entity_type: string;
      name: string;
      filters_json: string;
      created_at: string;
    }>(
      "SELECT id, user_id, entity_type, name, filters_json, created_at FROM saved_filter_views WHERE user_id = ? AND entity_type = 'job' ORDER BY created_at DESC LIMIT 40",
      [userId],
    );
    const views = rows.map((r) => {
      let filters: Record<string, unknown> = {};
      try {
        filters = JSON.parse(r.filters_json || "{}") || {};
      } catch {
        filters = {};
      }
      return {
        id: r.id,
        user_id: r.user_id,
        entity_type: "job" as const,
        name: r.name,
        filters,
        created_at: r.created_at,
      };
    });
    return c.json({ views }, 200);
  },
);

fsmOpsUpgradeApp.openapi(
  createRoute({
    method: "post",
    path: "/api/saved-views",
    request: {
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(1, "View name is required").max(60),
            filters: FilterPayloadSchema,
          }),
        ),
      },
    },
    responses: {
      201: { description: "Saved filter view created", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureOpsUpgradeSchema();
    const session = await getSessionFromContext(c);
    const userId = session?.userId || "agent";
    const { name, filters } = c.req.valid("json");
    const row = await get<{
      id: string;
      user_id: string;
      entity_type: string;
      name: string;
      filters_json: string;
      created_at: string;
    }>(
      `INSERT INTO saved_filter_views (user_id, entity_type, name, filters_json)
       VALUES (?, 'job', ?, ?) RETURNING *`,
      [userId, name.trim(), JSON.stringify(filters || {})],
    );
    return c.json(
      {
        view: {
          id: row!.id,
          user_id: row!.user_id,
          entity_type: "job" as const,
          name: row!.name,
          filters: filters || {},
          created_at: row!.created_at,
        },
      },
      201,
    );
  },
);

fsmOpsUpgradeApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/saved-views/{id}",
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: {
      200: { description: "Saved filter view deleted", content: json(z.object({ ok: z.boolean() })) },
      403: { description: "Not authorized", content: json(ErrorSchema) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureOpsUpgradeSchema();
    const session = await getSessionFromContext(c);
    const userId = session?.userId || "agent";
    const { id } = c.req.valid("param");
    const existing = await get<{ id: string; user_id: string }>(
      "SELECT id, user_id FROM saved_filter_views WHERE id = ?",
      [id],
    );
    if (!existing) return c.json({ error: "Saved view not found" }, 404);
    if (existing.user_id !== userId && !session?.isSystemAdmin) {
      return c.json({ error: "Not authorized to delete this view" }, 403);
    }
    await run("DELETE FROM saved_filter_views WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 2. BULK JOB ACTIONS
// ════════════════════════════════════════════════════════════════════

const BulkJobsSchema = z.object({
  job_ids: z.array(z.string().uuid()).min(1).max(100),
  action: z.enum(["assign_technician", "set_status", "set_priority", "add_tag", "remove_tag"]),
  technician_id: z.string().uuid().nullable().optional(),
  status: z.enum(["scheduled", "confirmed", "en_route", "in_progress", "parts_pending", "completed", "cancelled"]).optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
  tag_id: z.string().uuid().optional(),
});

fsmOpsUpgradeApp.openapi(
  createRoute({
    method: "post",
    path: "/api/jobs/bulk",
    request: { body: { content: json(BulkJobsSchema) } },
    responses: {
      200: { description: "Bulk action completed", content: json(z.any()) },
      400: { description: "Invalid payload", content: json(ErrorSchema) },
      403: { description: "Forbidden for role", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureOpsUpgradeSchema();
    const body = c.req.valid("json");
    const uniqueIds = Array.from(new Set(body.job_ids));

    if (body.action === "assign_technician") {
      const { errorResponse } = await checkPermission(c, "action.jobs.assign_dispatch");
      if (errorResponse) return errorResponse as never;
    } else if (body.action === "add_tag" || body.action === "remove_tag") {
      const { errorResponse } = await checkPermission(c, "action.tags.assign");
      if (errorResponse) return errorResponse as never;
      if (!body.tag_id) return c.json({ error: "Select a tag for bulk tag actions." }, 400);
    } else {
      const { errorResponse } = await checkPermission(c, "action.jobs.create_edit");
      if (errorResponse) return errorResponse as never;
    }

    if (body.action === "set_status" && !body.status) {
      return c.json({ error: "Status is required." }, 400);
    }
    if (body.action === "set_priority" && !body.priority) {
      return c.json({ error: "Priority is required." }, 400);
    }

    const actor = await resolveActorFromContext(c);
    const actorAttr = await getActorAttribution(c);
    let updatedCount = 0;
    let skippedCount = 0;

    for (const jobId of uniqueIds) {
      const existing = await get<Record<string, unknown>>("SELECT * FROM jobs WHERE id = ?", [jobId]);
      if (!existing) {
        skippedCount++;
        continue;
      }

      if (body.action === "assign_technician") {
        const nextTechId = body.technician_id ?? null;
        if (nextTechId && String(existing.technician_id || "") === nextTechId) {
          skippedCount++;
          continue;
        }
        const payload = { technician_id: nextTechId };
        const diff = await buildJobFieldDiffs(existing, payload);
        await run("UPDATE jobs SET technician_id = ?, updated_at = datetime('now') WHERE id = ?", [nextTechId, jobId]);
        if (nextTechId) {
          await run("DELETE FROM job_technicians WHERE job_id = ? AND technician_id = ? AND role = 'helper'", [
            jobId,
            nextTechId,
          ]);
        }
        if (diff.changes.length > 0) {
          await recordJobAudit({
            jobId,
            actorName: actor.actorName,
            actorRole: actor.actorRole,
            action: "bulk_reassigned",
            summary: `Bulk update: ${diff.summary}`,
            changes: diff.changes,
          });
        }
        updatedCount++;
      } else if (body.action === "set_status") {
        if (String(existing.status || "") === body.status) {
          skippedCount++;
          continue;
        }
        const nowIso = new Date().toISOString();
        const payload: Record<string, unknown> = { status: body.status };
        if (body.status === "en_route" && !existing.en_route_at) payload.en_route_at = nowIso;
        if (body.status === "in_progress" && !existing.started_at) payload.started_at = nowIso;
        if (body.status === "completed") {
          if (!existing.completed_at) payload.completed_at = nowIso;
        } else if (existing.completed_at) {
          payload.completed_at = null;
        }

        const diff = await buildJobFieldDiffs(existing, payload);
        const cols = Object.keys(payload).map((k) => `${k} = ?`);
        await run(`UPDATE jobs SET ${cols.join(", ")}, updated_at = datetime('now') WHERE id = ?`, [
          ...Object.values(payload),
          jobId,
        ]);
        if (diff.changes.length > 0) {
          await recordJobAudit({
            jobId,
            actorName: actor.actorName,
            actorRole: actor.actorRole,
            action: "bulk_status",
            summary: `Bulk update: ${diff.summary}`,
            changes: diff.changes,
          });
        }
        if (body.status === "completed") {
          await closeOpenTicketTimers(
            jobId,
            String(payload.completed_at || existing.completed_at || nowIso),
            "Auto-stopped on job completion",
          );
          await scheduleReviewRequestForWorkOrder({
            workOrderId: jobId,
            triggerEvent: "work_order_completed",
            origin: resolveRequestPublicOrigin(c),
          });
        }
        updatedCount++;
      } else if (body.action === "set_priority") {
        const permCheck = await assertFieldEditPermissions({
          entityType: "job",
          c,
          existingCore: existing,
          incomingCore: { priority: body.priority },
        });
        if (!permCheck.ok) {
          return c.json({ error: permCheck.error, fieldKey: permCheck.fieldKey }, 403);
        }
        if (String(existing.priority || "normal") === body.priority) {
          skippedCount++;
          continue;
        }
        const diff = await buildJobFieldDiffs(existing, { priority: body.priority });
        await run("UPDATE jobs SET priority = ?, updated_at = datetime('now') WHERE id = ?", [
          body.priority,
          jobId,
        ]);
        if (diff.changes.length > 0) {
          await recordJobAudit({
            jobId,
            actorName: actor.actorName,
            actorRole: actor.actorRole,
            action: "bulk_priority",
            summary: `Bulk update: ${diff.summary}`,
            changes: diff.changes,
          });
        }
        updatedCount++;
      } else if (body.action === "add_tag") {
        const beforeTags = await getEntityTags("job", jobId);
        const beforeSet = new Set(beforeTags.map((t) => t.id));
        const res = await assignTagIdsToEntity("job", jobId, [body.tag_id!], actorAttr.username);
        if (!res.ok) return c.json({ error: res.error || "Unable to assign tag." }, 400);
        const added = res.tags.filter((t) => !beforeSet.has(t.id));
        if (added.length > 0) {
          await recordJobAudit({
            jobId,
            actorName: actor.actorName,
            actorRole: actor.actorRole,
            action: "tag_added",
            summary: `Bulk tagged: ${added.map((t) => t.name).join(", ")}`,
            changes: [
              {
                field: "tags",
                label: "Tags",
                before: beforeTags.map((t) => t.name).join(", ") || "None",
                after: res.tags.map((t) => t.name).join(", ") || "None",
              },
            ],
          });
          updatedCount++;
        } else {
          skippedCount++;
        }
      } else if (body.action === "remove_tag") {
        const beforeTags = await getEntityTags("job", jobId);
        const removed = beforeTags.find((t) => t.id === body.tag_id);
        if (!removed) {
          skippedCount++;
          continue;
        }
        await run("DELETE FROM entity_tags WHERE entity_type = 'job' AND entity_id = ? AND tag_id = ?", [
          jobId,
          body.tag_id!,
        ]);
        const afterTags = await getEntityTags("job", jobId);
        await recordJobAudit({
          jobId,
          actorName: actor.actorName,
          actorRole: actor.actorRole,
          action: "tag_removed",
          summary: `Bulk removed tag "${removed.name}"`,
          changes: [
            {
              field: "tags",
              label: "Tags",
              before: beforeTags.map((t) => t.name).join(", ") || "None",
              after: afterTags.map((t) => t.name).join(", ") || "None",
            },
          ],
        });
        updatedCount++;
      }
    }

    return c.json({ ok: true, updated_count: updatedCount, skipped_count: skippedCount }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 3. DAILY DISPATCH STOP SEQUENCING
// ════════════════════════════════════════════════════════════════════

fsmOpsUpgradeApp.openapi(
  createRoute({
    method: "post",
    path: "/api/dispatch/sequence",
    request: {
      body: {
        content: json(
          z.object({
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            technician_id: z.string().uuid(),
            ordered_job_ids: z.array(z.string().uuid()).min(1).max(60),
            start_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
            recalculate_times: z.boolean().optional().default(true),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Stops re-sequenced", content: json(z.any()) },
      400: { description: "Invalid stop list", content: json(ErrorSchema) },
      403: { description: "Dispatch permission required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureOpsUpgradeSchema();
    const { errorResponse } = await checkPermission(c, "action.jobs.assign_dispatch");
    if (errorResponse) return errorResponse as never;

    const { date, technician_id, ordered_job_ids, start_time, recalculate_times } = c.req.valid("json");
    const dayRows = await query<{
      id: string;
      identifier: string;
      scheduled_time: string;
      duration: number;
      route_order: number | null;
      drive_minutes: number | null;
      lat: number | null;
      lng: number | null;
    }>(
      `SELECT j.id, j.identifier, j.scheduled_time, j.duration, j.route_order, j.drive_minutes,
              COALESCE(j.lat, s.lat, c.lat) AS lat,
              COALESCE(j.lng, s.lng, c.lng) AS lng
       FROM jobs j
       LEFT JOIN customers c ON j.customer_id = c.id
       LEFT JOIN assets a ON j.asset_id = a.id
       LEFT JOIN sites s ON a.site_id = s.id
       WHERE j.scheduled_date = ? AND j.technician_id = ? AND j.status != 'cancelled'`,
      [date, technician_id],
    );

    const rowMap = new Map(dayRows.map((r) => [r.id, r]));
    const cleanOrdered = Array.from(new Set(ordered_job_ids)).filter((id) => rowMap.has(id));
    if (cleanOrdered.length === 0) {
      return c.json({ error: "No matching active stops found for this technician and date." }, 400);
    }

    // Append any stops on that day omitted from payload so no job loses a route_order cleanly
    const missing = dayRows
      .filter((r) => !cleanOrdered.includes(r.id))
      .sort((a, b) => (a.route_order ?? 999) - (b.route_order ?? 999) || String(a.scheduled_time).localeCompare(String(b.scheduled_time)));
    const finalIds = [...cleanOrdered, ...missing.map((m) => m.id)];

    const earliestExisting = Math.min(...finalIds.map((id) => parseTimeToMinutes(rowMap.get(id)!.scheduled_time || "08:00")));
    let cursorMins = start_time ? parseTimeToMinutes(start_time) : earliestExisting;

    const actor = await resolveActorFromContext(c);
    const legs: Array<{ job_id: string; identifier: string; route_order: number; scheduled_time: string; drive_minutes: number }> = [];

    for (let i = 0; i < finalIds.length; i++) {
      const stop = rowMap.get(finalIds[i])!;
      const prev = i > 0 ? rowMap.get(finalIds[i - 1])! : null;
      const orderNum = i + 1;

      let driveMin = i === 0 ? 0 : Number(stop.drive_minutes || 0);
      if (i > 0 && prev && prev.lat != null && prev.lng != null && stop.lat != null && stop.lng != null) {
        driveMin = estimateDriveMinutes({ lat: prev.lat, lng: prev.lng }, { lat: stop.lat, lng: stop.lng });
      } else if (i > 0 && driveMin <= 0) {
        driveMin = 15;
      }

      let nextTime = stop.scheduled_time || "08:00";
      if (recalculate_times) {
        if (i > 0) cursorMins += driveMin;
        nextTime = formatMinutesToHHMM(cursorMins);
        cursorMins += Number(stop.duration || 60);
      }

      const prevOrder = Number(stop.route_order || 0);
      const orderChanged = prevOrder !== orderNum;
      const timeChanged = recalculate_times && nextTime !== String(stop.scheduled_time || "");

      await run(
        "UPDATE jobs SET route_order = ?, drive_minutes = ?, scheduled_time = ?, updated_at = datetime('now') WHERE id = ?",
        [orderNum, driveMin, nextTime, stop.id],
      );

      if (orderChanged || timeChanged) {
        const changes: Array<{ field: string; label: string; before: string; after: string }> = [];
        if (orderChanged) {
          changes.push({
            field: "route_order",
            label: "Stop Order",
            before: prevOrder > 0 ? `#${prevOrder}` : "Unordered",
            after: `#${orderNum}`,
          });
        }
        if (timeChanged) {
          changes.push({
            field: "scheduled_time",
            label: "Arrival Time",
            before: stop.scheduled_time || "Unset",
            after: nextTime,
          });
        }
        await recordJobAudit({
          jobId: stop.id,
          actorName: actor.actorName,
          actorRole: actor.actorRole,
          action: "route_sequenced",
          summary: `Dispatch stop sequenced to #${orderNum}${timeChanged ? ` (${nextTime})` : ""}`,
          changes,
        });
      }

      legs.push({
        job_id: stop.id,
        identifier: stop.identifier,
        route_order: orderNum,
        scheduled_time: nextTime,
        drive_minutes: driveMin,
      });
    }

    return c.json({ ok: true, ordered_job_ids: finalIds, legs }, 200);
  },
);
