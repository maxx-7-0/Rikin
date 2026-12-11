import { GoogleGenAI, Type } from "@google/genai";
import { OpenAPIHono, createRoute, z } from "@clawnify/app";
import type { Context } from "hono";
import { get, query, run } from "./db.js";
import { enforceRole, resolveAuthSession } from "./fsm-auth-webhooks.js";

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
  const session = await resolveAuthSession(c);
  if (session) {
    return {
      actorName: session.name || "Staff",
      actorRole: session.role || "staff",
    };
  }
  return { actorName: "Dispatcher", actorRole: "staff" };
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

export async function buildJobFieldDiffs(
  existing: Record<string, unknown>,
  next: Record<string, unknown>,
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
      label: "Technician",
      before: await resolveTechnicianName(existing.technician_id),
      after: await resolveTechnicianName(next.technician_id),
    });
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

  let action = "updated";
  let summary = "Ticket details updated";
  if (changes.length === 1) {
    const only = changes[0];
    if (only.field === "status") {
      action = "status_changed";
      summary = `Status changed to ${only.after}`;
    } else if (only.field === "technician_id") {
      action = "reassigned";
      summary = `Technician set to ${only.after}`;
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

// ── Automated Dispatch Document / Screenshot Autofill (Gemini) ───────

const ExtractDocumentRequestSchema = z.object({
  file_name: z.string().max(255).optional(),
  mime_type: z.enum(["application/pdf", "image/png", "image/jpeg", "image/webp"]),
  data_base64: z.string().min(8).max(15000000),
});

const ExtractedDocumentSchema = {
  type: Type.OBJECT,
  properties: {
    customer: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING },
        phone: { type: Type.STRING },
        email: { type: Type.STRING },
        address: { type: Type.STRING },
        city: { type: Type.STRING },
        state: { type: Type.STRING },
        zip: { type: Type.STRING },
      },
      required: ["name", "phone", "email", "address", "city", "state", "zip"],
    },
    unit: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING },
        manufacturer: { type: Type.STRING },
        model: { type: Type.STRING },
        serial_number: { type: Type.STRING },
        site_name: { type: Type.STRING },
        access_instructions: { type: Type.STRING },
        warranty_end: { type: Type.STRING },
      },
      required: ["name", "manufacturer", "model", "serial_number", "site_name", "access_instructions", "warranty_end"],
    },
    dispatch: {
      type: Type.OBJECT,
      properties: {
        complaint_or_notes: { type: Type.STRING },
        service_type_hint: { type: Type.STRING },
        priority: { type: Type.STRING },
        preferred_date: { type: Type.STRING },
        preferred_time: { type: Type.STRING },
      },
      required: ["complaint_or_notes", "service_type_hint", "priority", "preferred_date", "preferred_time"],
    },
  },
  required: ["customer", "unit", "dispatch"],
};

async function findBestCustomerMatch(extracted: {
  name: string;
  phone: string;
  email: string;
  address: string;
}): Promise<Record<string, unknown> | null> {
  const digits = (extracted.phone || "").replace(/\D/g, "");
  let matched: Record<string, unknown> | undefined;

  if (digits.length >= 7) {
    matched = await get<Record<string, unknown>>(
      `SELECT * FROM customers
       WHERE replace(replace(replace(replace(replace(phone, '-', ''), ' ', ''), '(', ''), ')', ''), '+', '') LIKE ?
       ORDER BY updated_at DESC LIMIT 1`,
      [`%${digits.slice(-10)}%`],
    );
  }
  if (!matched && extracted.email?.trim()) {
    matched = await get<Record<string, unknown>>(
      "SELECT * FROM customers WHERE lower(email) = lower(?) LIMIT 1",
      [extracted.email.trim()],
    );
  }
  if (!matched && extracted.name?.trim().length >= 3) {
    matched = await get<Record<string, unknown>>(
      "SELECT * FROM customers WHERE lower(name) = lower(?) OR name LIKE ? ORDER BY updated_at DESC LIMIT 1",
      [extracted.name.trim(), `%${extracted.name.trim()}%`],
    );
  }

  if (!matched) return null;

  const assets = await query<Record<string, unknown>>(
    `SELECT a.id, a.name, a.serial_number, a.manufacturer, a.model, a.status, s.name AS site_name, s.address AS site_address
     FROM assets a LEFT JOIN sites s ON s.id = a.site_id
     WHERE a.customer_id = ? AND a.status != 'retired' ORDER BY a.name ASC LIMIT 8`,
    [matched.id],
  );
  const recentJobs = await query<Record<string, unknown>>(
    `SELECT id, identifier, status, scheduled_date, price, notes
     FROM jobs WHERE customer_id = ? ORDER BY scheduled_date DESC LIMIT 3`,
    [matched.id],
  );
  return { ...matched, assets, recent_jobs: recentJobs };
}

fsmIntakeAuditApp.openapi(
  createRoute({
    method: "post",
    path: "/api/intake/extract-document",
    request: {
      body: { content: json(ExtractDocumentRequestSchema) },
    },
    responses: {
      200: { description: "Extracted dispatch fields and matched customer", content: json(z.any()) },
      400: { description: "Invalid file payload", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
      403: { description: "Forbidden for role", content: json(ErrorSchema) },
      502: { description: "Gemini extraction error", content: json(ErrorSchema) },
      503: { description: "Gemini API key not configured", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
    if (errorResponse) return errorResponse as never;

    const body = c.req.valid("json");
    const apiKey = (process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return c.json(
        { error: "Document autofill requires GEMINI_API_KEY to be configured in Settings > Secrets." },
        503,
      );
    }

    const stripped = body.data_base64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/=]+$/.test(stripped)) {
      return c.json({ error: "Uploaded file payload is not valid base64 data." }, 400);
    }
    const decodedBytes = Buffer.from(stripped, "base64");
    if (decodedBytes.length === 0 || decodedBytes.length > 10 * 1024 * 1024) {
      return c.json({ error: "Uploaded document must be non-empty and under 10 MB." }, 400);
    }

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { "User-Agent": "aistudio-build" } },
      });

      const response = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: body.mime_type,
                data: stripped,
              },
            },
            {
              text:
                "Extract customer contact info, service address, equipment/unit details (brand, model, serial number, site name, access notes, warranty end YYYY-MM-DD), and dispatch details (complaint summary, service type hint, priority low/normal/high/urgent, preferred date YYYY-MM-DD, preferred time HH:MM 24-hour) from this dispatch document or screenshot. Return empty string \"\" for any unknown field; default priority to \"normal\".",
            },
          ],
        },
        config: {
          systemInstruction:
            "You are a field service dispatch intake parser. Extract only facts explicitly present in the attached PDF or image. Never invent phone numbers, serial numbers, or addresses. Format dates as YYYY-MM-DD and 24-hour times as HH:MM when clearly stated, otherwise \"\".",
          responseMimeType: "application/json",
          responseSchema: ExtractedDocumentSchema,
        },
      });

      const rawText = (response.text || "").trim();
      if (!rawText) {
        return c.json({ error: "Gemini returned an empty response for this document." }, 502);
      }

      const parsed = JSON.parse(rawText) as {
        customer: {
          name: string;
          phone: string;
          email: string;
          address: string;
          city: string;
          state: string;
          zip: string;
        };
        unit: {
          name: string;
          manufacturer: string;
          model: string;
          serial_number: string;
          site_name: string;
          access_instructions: string;
          warranty_end: string;
        };
        dispatch: {
          complaint_or_notes: string;
          service_type_hint: string;
          priority: string;
          preferred_date: string;
          preferred_time: string;
        };
      };

      const validPriorities = new Set(["low", "normal", "high", "urgent"]);
      const rawPriority = (parsed.dispatch?.priority || "normal").toLowerCase().trim();
      const normalizedPriority = validPriorities.has(rawPriority) ? rawPriority : "normal";

      const extracted = {
        customer: {
          name: String(parsed.customer?.name || "").trim(),
          phone: String(parsed.customer?.phone || "").trim(),
          email: String(parsed.customer?.email || "").trim(),
          address: String(parsed.customer?.address || "").trim(),
          city: String(parsed.customer?.city || "").trim(),
          state: String(parsed.customer?.state || "").trim(),
          zip: String(parsed.customer?.zip || "").trim(),
        },
        unit: {
          name: String(parsed.unit?.name || "").trim(),
          manufacturer: String(parsed.unit?.manufacturer || "").trim(),
          model: String(parsed.unit?.model || "").trim(),
          serial_number: String(parsed.unit?.serial_number || "").trim(),
          site_name: String(parsed.unit?.site_name || "").trim(),
          access_instructions: String(parsed.unit?.access_instructions || "").trim(),
          warranty_end: /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.unit?.warranty_end || "").trim())
            ? String(parsed.unit.warranty_end).trim()
            : "",
        },
        dispatch: {
          complaint_or_notes: String(parsed.dispatch?.complaint_or_notes || "").trim(),
          service_type_hint: String(parsed.dispatch?.service_type_hint || "").trim(),
          priority: normalizedPriority,
          preferred_date: /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.dispatch?.preferred_date || "").trim())
            ? String(parsed.dispatch.preferred_date).trim()
            : "",
          preferred_time: /^\d{2}:\d{2}$/.test(String(parsed.dispatch?.preferred_time || "").trim())
            ? String(parsed.dispatch.preferred_time).trim()
            : "",
        },
      };

      const matchedCustomer = await findBestCustomerMatch(extracted.customer);

      // Suggest matching service type ID from hint
      let matchedServiceTypeId: string | null = null;
      if (extracted.dispatch.service_type_hint) {
        const hint = extracted.dispatch.service_type_hint.toLowerCase();
        const serviceTypes = await query<{ id: string; name: string }>("SELECT id, name FROM service_types");
        const direct = serviceTypes.find((st) => st.name.toLowerCase() === hint);
        const partial = serviceTypes.find(
          (st) => st.name.toLowerCase().includes(hint) || hint.includes(st.name.toLowerCase()),
        );
        matchedServiceTypeId = (direct || partial)?.id ?? null;
      }

      return c.json(
        {
          extracted,
          matched_customer: matchedCustomer,
          matched_service_type_id: matchedServiceTypeId,
        },
        200,
      );
    } catch (err) {
      return c.json(
        {
          error: `Document extraction failed: ${(err as Error).message || "Unable to parse document with Gemini"}`,
        },
        502,
      );
    }
  },
);
