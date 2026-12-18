import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import type { Context } from "hono";
import { get, query, run } from "./db.js";
import { parseAndAttachDispatchDocument } from "./fsm-ai-ingestion.js";
import { checkPermission, getActorAttribution } from "./middleware/permissions.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export interface JobAuditChange {
  field: string;
  label: string;
  before: string;
  after: string;
}

export interface JobAuditEntry {
  id: string;
  job_id: string;
  actor_name: string;
  actor_role: string;
  action: string;
  summary: string;
  changes: JobAuditChange[];
  created_at: string;
}

let auditSchemaReady = false;

export async function ensureIntakeAuditSchema(): Promise<void> {
  if (auditSchemaReady) return;
  auditSchemaReady = true;
  try {
    await run(`
      CREATE TABLE IF NOT EXISTS job_audit_log (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        actor_name TEXT NOT NULL DEFAULT 'Dispatcher',
        actor_role TEXT NOT NULL DEFAULT 'staff',
        action TEXT NOT NULL,
        summary TEXT NOT NULL,
        changes_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run(
      "CREATE INDEX IF NOT EXISTS idx_job_audit_log_job ON job_audit_log(job_id, created_at DESC)",
    );
  } catch {
    auditSchemaReady = false;
  }
}

export async function resolveActorFromContext(c: Context): Promise<{ actorName: string; actorRole: string }> {
  const actor = await getActorAttribution(c);
  return {
    actorName: actor.username,
    actorRole: actor.actorRole,
  };
}

export async function recordJobAudit(params: {
  jobId: string;
  actorName?: string;
  actorRole?: string;
  action: string;
  summary: string;
  changes?: JobAuditChange[];
}): Promise<void> {
  await ensureIntakeAuditSchema();
  await run(
    `INSERT INTO job_audit_log (job_id, actor_name, actor_role, action, summary, changes_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      params.jobId,
      params.actorName || "Dispatcher",
      params.actorRole || "staff",
      params.action,
      params.summary,
      JSON.stringify(params.changes || []),
    ],
  );
}

export async function listJobEditHistory(jobId: string): Promise<JobAuditEntry[]> {
  await ensureIntakeAuditSchema();
  const rows = await query<{
    id: string;
    job_id: string;
    actor_name: string;
    actor_role: string;
    action: string;
    summary: string;
    changes_json: string;
    created_at: string;
  }>(
    `SELECT id, job_id, actor_name, actor_role, action, summary, changes_json, created_at
     FROM job_audit_log
     WHERE job_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT 100`,
    [jobId],
  );
  return rows.map((row) => {
    let changes: JobAuditChange[] = [];
    try {
      const parsed = JSON.parse(row.changes_json || "[]");
      if (Array.isArray(parsed)) changes = parsed;
    } catch {
      changes = [];
    }
    return {
      id: row.id,
      job_id: row.job_id,
      actor_name: row.actor_name,
      actor_role: row.actor_role,
      action: row.action,
      summary: row.summary,
      changes,
      created_at: row.created_at,
    };
  });
}

function fmtStatusLabel(status: unknown): string {
  const raw = String(status || "").trim();
  if (!raw) return "None";
  return raw.replaceAll("_", " ").replace(/\b\w/g, (m) => m.toUpperCase());
}

function fmtPriorityLabel(priority: unknown): string {
  const raw = String(priority || "").trim();
  if (!raw) return "Normal";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function fmtMoney(val: unknown): string {
  const num = Number(val ?? 0);
  return `$${(Number.isFinite(num) ? num : 0).toFixed(2)}`;
}

function truncateText(val: unknown, max = 140): string {
  const str = String(val ?? "").trim();
  if (!str) return "Empty";
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

async function resolveCustomerName(id: unknown): Promise<string> {
  if (!id) return "None";
  const row = await get<{ name: string }>("SELECT name FROM customers WHERE id = ?", [String(id)]);
  return row?.name || String(id);
}

async function resolveTechnicianName(id: unknown): Promise<string> {
  if (!id) return "Unassigned";
  const row = await get<{ name: string }>("SELECT name FROM technicians WHERE id = ?", [String(id)]);
  return row?.name || String(id);
}

async function resolveServiceTypeName(id: unknown): Promise<string> {
  if (!id) return "None";
  const row = await get<{ name: string }>("SELECT name FROM service_types WHERE id = ?", [String(id)]);
  return row?.name || String(id);
}

async function resolveAssetLabel(id: unknown): Promise<string> {
  if (!id) return "None";
  const row = await get<{ name: string; serial_number: string }>(
    "SELECT name, serial_number FROM assets WHERE id = ?",
    [String(id)],
  );
  if (!row) return String(id);
  return row.serial_number ? `${row.name} (${row.serial_number})` : row.name;
}

function parseCustomFieldsObj(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "{}") return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function fmtCustomFieldAuditValue(val: unknown): string {
  if (val === null || val === undefined) return "Empty";
  if (typeof val === "boolean") return val ? "Yes" : "No";
  if (Array.isArray(val)) {
    const clean = val.map((v) => String(v || "").trim()).filter(Boolean);
    return clean.length > 0 ? clean.join(", ") : "Empty";
  }
  const s = String(val).trim();
  if (!s) return "Empty";
  return s.length > 140 ? `${s.slice(0, 139)}…` : s;
}

export async function buildJobFieldDiffs(
  existing: Record<string, unknown>,
  next: Record<string, unknown>,
  opts?: {
    helperNamesBefore?: string[];
    helperNamesAfter?: string[];
  },
): Promise<{ changes: JobAuditChange[]; summary: string; action: string }> {
  const changes: JobAuditChange[] = [];

  const normId = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));

  if (next.customer_id !== undefined && normId(next.customer_id) !== normId(existing.customer_id)) {
    changes.push({
      field: "customer_id",
      label: "Customer",
      before: await resolveCustomerName(existing.customer_id),
      after: await resolveCustomerName(next.customer_id),
    });
  }

  if (next.technician_id !== undefined && normId(next.technician_id) !== normId(existing.technician_id)) {
    changes.push({
      field: "technician_id",
      label: "Lead Technician",
      before: await resolveTechnicianName(existing.technician_id),
      after: await resolveTechnicianName(next.technician_id),
    });
  }

  if (opts?.helperNamesBefore !== undefined && opts?.helperNamesAfter !== undefined) {
    const normList = (arr: string[]) =>
      Array.from(new Set(arr.map((s) => s.trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b));
    const beforeList = normList(opts.helperNamesBefore);
    const afterList = normList(opts.helperNamesAfter);
    if (JSON.stringify(beforeList) !== JSON.stringify(afterList)) {
      changes.push({
        field: "helper_technician_ids",
        label: "Assisting Technicians",
        before: beforeList.length > 0 ? beforeList.join(", ") : "None",
        after: afterList.length > 0 ? afterList.join(", ") : "None",
      });
    }
  }

  if (next.service_type_id !== undefined && normId(next.service_type_id) !== normId(existing.service_type_id)) {
    changes.push({
      field: "service_type_id",
      label: "Service Type",
      before: await resolveServiceTypeName(existing.service_type_id),
      after: await resolveServiceTypeName(next.service_type_id),
    });
  }

  if (next.asset_id !== undefined && normId(next.asset_id) !== normId(existing.asset_id)) {
    changes.push({
      field: "asset_id",
      label: "Equipment / Unit",
      before: await resolveAssetLabel(existing.asset_id),
      after: await resolveAssetLabel(next.asset_id),
    });
  }

  if (next.status !== undefined && String(next.status) !== String(existing.status || "")) {
    changes.push({
      field: "status",
      label: "Status",
      before: fmtStatusLabel(existing.status),
      after: fmtStatusLabel(next.status),
    });
  }

  if (next.priority !== undefined && String(next.priority) !== String(existing.priority || "normal")) {
    changes.push({
      field: "priority",
      label: "Priority",
      before: fmtPriorityLabel(existing.priority),
      after: fmtPriorityLabel(next.priority),
    });
  }

  if (next.scheduled_date !== undefined && String(next.scheduled_date) !== String(existing.scheduled_date || "")) {
    changes.push({
      field: "scheduled_date",
      label: "Scheduled Date",
      before: String(existing.scheduled_date || "Unset"),
      after: String(next.scheduled_date || "Unset"),
    });
  }

  if (next.scheduled_time !== undefined && String(next.scheduled_time) !== String(existing.scheduled_time || "")) {
    changes.push({
      field: "scheduled_time",
      label: "Arrival Time",
      before: String(existing.scheduled_time || "Unset"),
      after: String(next.scheduled_time || "Unset"),
    });
  }

  if (next.duration !== undefined && Number(next.duration) !== Number(existing.duration ?? 60)) {
    changes.push({
      field: "duration",
      label: "Duration",
      before: `${Number(existing.duration ?? 60)} min`,
      after: `${Number(next.duration)} min`,
    });
  }

  if (next.price !== undefined && Number(next.price) !== Number(existing.price ?? 0)) {
    changes.push({
      field: "price",
      label: "Service Price",
      before: fmtMoney(existing.price),
      after: fmtMoney(next.price),
    });
  }

  if (next.address !== undefined && String(next.address).trim() !== String(existing.address || "").trim()) {
    changes.push({
      field: "address",
      label: "Service Address",
      before: truncateText(existing.address),
      after: truncateText(next.address),
    });
  }

  if (next.notes !== undefined && String(next.notes).trim() !== String(existing.notes || "").trim()) {
    changes.push({
      field: "notes",
      label: "Dispatch Notes",
      before: truncateText(existing.notes),
      after: truncateText(next.notes),
    });
  }

  if (
    next.completion_notes !== undefined &&
    String(next.completion_notes).trim() !== String(existing.completion_notes || "").trim()
  ) {
    changes.push({
      field: "completion_notes",
      label: "Completion Summary",
      before: truncateText(existing.completion_notes),
      after: truncateText(next.completion_notes),
    });
  }

  if (next.is_recurring !== undefined && Number(next.is_recurring) !== Number(existing.is_recurring ?? 0)) {
    changes.push({
      field: "is_recurring",
      label: "Recurring",
      before: Number(existing.is_recurring) === 1 ? "Enabled" : "One-time",
      after: Number(next.is_recurring) === 1 ? "Enabled" : "One-time",
    });
  }

  if (
    next.recurrence_interval !== undefined &&
    String(next.recurrence_interval).trim() !== String(existing.recurrence_interval || "").trim()
  ) {
    changes.push({
      field: "recurrence_interval",
      label: "Recurrence Interval",
      before: String(existing.recurrence_interval || "None"),
      after: String(next.recurrence_interval || "None"),
    });
  }

  if (next.custom_fields !== undefined) {
    const beforeCf = parseCustomFieldsObj(existing.custom_fields);
    const afterCf = parseCustomFieldsObj(next.custom_fields);
    const allKeys = Array.from(new Set([...Object.keys(beforeCf), ...Object.keys(afterCf)])).sort();
    if (allKeys.length > 0) {
      const cfDefs = await query<{ field_key: string; display_label: string }>(
        "SELECT field_key, display_label FROM custom_field_definitions WHERE entity_type = 'job'",
      ).catch(() => [] as Array<{ field_key: string; display_label: string }>);
      const cfLabelMap = new Map(cfDefs.map((d) => [d.field_key, d.display_label]));
      for (const cfKey of allKeys) {
        const beforeStr = fmtCustomFieldAuditValue(beforeCf[cfKey]);
        const afterStr = fmtCustomFieldAuditValue(afterCf[cfKey]);
        if (beforeStr !== afterStr) {
          changes.push({
            field: `custom:${cfKey}`,
            label: cfLabelMap.get(cfKey) || cfKey,
            before: beforeStr,
            after: afterStr,
          });
        }
      }
    }
  }

  let action = "updated";
  let summary = "Ticket details updated";
  if (changes.length === 1) {
    const only = changes[0];
    if (only.field === "status") {
      action = "status_changed";
      summary = `Status changed to ${only.after}`;
    } else if (only.field === "technician_id" || only.field === "helper_technician_ids") {
      action = "reassigned";
      summary = `${only.label} set to ${only.after}`;
    } else if (only.field === "scheduled_date" || only.field === "scheduled_time" || only.field === "duration") {
      action = "rescheduled";
      summary = `${only.label} updated to ${only.after}`;
    } else {
      summary = `${only.label} updated`;
    }
  } else if (changes.length > 1) {
    const hasScheduleChange = changes.some(
      (c) => c.field === "scheduled_date" || c.field === "scheduled_time" || c.field === "duration",
    );
    const hasStatusChange = changes.some((c) => c.field === "status");
    if (hasStatusChange && !hasScheduleChange) {
      action = "status_changed";
      summary = `Updated status and ${changes.length - 1} other field${changes.length > 2 ? "s" : ""}`;
    } else if (hasScheduleChange) {
      action = "rescheduled";
      summary = `Updated schedule & ${changes.length} field${changes.length === 1 ? "" : "s"}`;
    } else {
      summary = `Updated ${changes.length} ticket fields`;
    }
  }

  return { changes, summary, action };
}

export const fsmIntakeAuditApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

const ErrorSchema = z.object({ error: z.string() });
const IdParam = z.object({ id: z.string().uuid() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const JobAuditChangeSchema = z.object({
  field: z.string(),
  label: z.string(),
  before: z.string(),
  after: z.string(),
});

const JobAuditEntrySchema = z.object({
  id: z.string(),
  job_id: z.string(),
  actor_name: z.string(),
  actor_role: z.string(),
  action: z.string(),
  summary: z.string(),
  changes: z.array(JobAuditChangeSchema),
  created_at: z.string(),
});

// ── Ticket Edit History Endpoint ─────────────────────────────────────

fsmIntakeAuditApp.openapi(
  createRoute({
    method: "get",
    path: "/api/jobs/{id}/history",
    request: { params: IdParam },
    responses: {
      200: { description: "Ticket edit audit history", content: json(z.object({ history: z.array(JobAuditEntrySchema) })) },
      404: { description: "Job not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const job = await get<{ id: string }>("SELECT id FROM jobs WHERE id = ?", [id]);
    if (!job) return c.json({ error: "Job not found" }, 404);
    const history = await listJobEditHistory(id);
    return c.json({ history }, 200);
  },
);

// ── Automated Dispatch Document / Screenshot Autofill (Universal AI Adapter) ──

const ExtractDocumentRequestSchema = z.object({
  file_name: z.string().max(255).optional(),
  mime_type: z.enum(["application/pdf", "image/png", "image/jpeg", "image/webp"]),
  data_base64: z.string().min(8).max(22000000),
});

fsmIntakeAuditApp.openapi(
  createRoute({
    method: "post",
    path: "/api/intake/extract-document",
    request: {
      body: { content: json(ExtractDocumentRequestSchema) },
    },
    responses: {
      200: { description: "Extracted dispatch fields, matched customer, and saved attachment", content: json(z.any()) },
      400: { description: "Invalid file payload", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
      403: { description: "Forbidden for role", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["tab.ai_import", "action.jobs.create_edit"]);
    if (errorResponse) return errorResponse as never;

    const body = c.req.valid("json");
    const actor = await resolveActorFromContext(c);

    try {
      const result = await parseAndAttachDispatchDocument({
        fileName: body.file_name,
        mimeType: body.mime_type,
        dataBase64: body.data_base64,
        actorName: actor.actorName,
      });

      return c.json(
        {
          ...result,
          // Keep `extracted` guaranteed nested and `structured` flat for all consumers
          extracted: result.extracted ?? result.legacy_extracted,
          structured: result.structured ?? null,
        },
        200,
      );
    } catch (err) {
      return c.json({ error: (err as Error).message || "Invalid uploaded document." }, 400);
    }
  },
);
