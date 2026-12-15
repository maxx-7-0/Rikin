import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { get, query, run } from "./db.js";
import { checkPermission } from "./middleware/permissions.js";
import { parseCustomFieldsJson } from "../shared/field-rules.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

const ErrorSchema = z.object({ error: z.string() });
const OkSchema = z.object({ ok: z.boolean() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

export interface JobTemplateRecord {
  id: string;
  name: string;
  description: string;
  service_type_id: string | null;
  service_type_name?: string | null;
  service_type_color?: string | null;
  default_priority: "low" | "normal" | "high" | "urgent";
  default_duration: number;
  default_price: number;
  default_notes: string;
  custom_fields: Record<string, unknown>;
  tag_ids: string[];
  checklist_items: string[];
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export type WarrantyStatus = "active" | "expiring_soon" | "expired" | "none";

export interface RepeatRepairRef {
  id: string;
  identifier: string;
  scheduled_date: string;
  status: string;
  completed_at: string;
}

export interface SlaWarningInfo {
  level: "on_track" | "due_soon" | "overdue";
  reason: string;
}

export interface JobOperationalSignals {
  warranty_status: WarrantyStatus;
  warranty_end: string | null;
  warranty_provider: string | null;
  repeat_repair_job: RepeatRepairRef | null;
  sla_warning: SlaWarningInfo;
}

const STARTER_TEMPLATES: ReadonlyArray<{
  name: string;
  description: string;
  service_type_match: string;
  default_priority: "low" | "normal" | "high" | "urgent";
  default_duration: number;
  default_price: number;
  default_notes: string;
  custom_fields: Record<string, unknown>;
  checklist_items: string[];
}> = [
  {
    name: "LG Refrigerator Compressor Replacement",
    description: "Sealed system compressor swap, vacuum pull-down, and R600a recharge.",
    service_type_match: "Standard Service",
    default_priority: "high",
    default_duration: 120,
    default_price: 485,
    default_notes: "Confirm compressor serial & sealed-system coverage before brazing.",
    custom_fields: {
      cf_appliance_type: "Refrigerator",
      cf_brand: "LG",
    },
    checklist_items: [
      "Verify sealed system pressure & check for refrigerant leaks",
      "Recover refrigerant & braze replacement compressor",
      "Pull deep vacuum below 500 microns & recharge per data plate",
      "Verify evaporator frost pattern & compartment temperatures",
    ],
  },
  {
    name: "Washer Drain & Spin Service",
    description: "Drain pump blockage diagnosis, boot seal check, and spin calibration.",
    service_type_match: "Standard Service",
    default_priority: "normal",
    default_duration: 60,
    default_price: 195,
    default_notes: "Ask customer if unit holds standing water or shakes on spin.",
    custom_fields: {
      cf_appliance_type: "Washer",
    },
    checklist_items: [
      "Inspect drain pump impeller & clean coin trap",
      "Check pressure switch hose & door boot gasket",
      "Run diagnostic high-speed spin & check for leaks",
    ],
  },
  {
    name: "Dryer Heating Element Repair",
    description: "No-heat diagnostic, thermal fuse / heating coil swap, and vent airflow check.",
    service_type_match: "Standard Service",
    default_priority: "normal",
    default_duration: 75,
    default_price: 235,
    default_notes: "Check breaker voltage (240V) and rear exhaust airflow before replacing coil.",
    custom_fields: {
      cf_appliance_type: "Dryer",
    },
    checklist_items: [
      "Verify 240V supply at terminal block",
      "Test thermal fuse, high-limit thermostat, and heating element",
      "Clean internal lint trap housing & verify exhaust airflow",
    ],
  },
  {
    name: "HVAC Seasonal Tune-Up",
    description: "21-point condenser/evaporator check, electrical test, and delta-T verification.",
    service_type_match: "Maintenance",
    default_priority: "normal",
    default_duration: 60,
    default_price: 165,
    default_notes: "Confirm filter size on arrival and clear outdoor condenser coil.",
    custom_fields: {
      cf_appliance_type: "HVAC / Heat Pump",
    },
    checklist_items: [
      "Inspect & rinse outdoor condenser coil",
      "Test run capacitor microfarads & contactor wear",
      "Measure supply/return delta-T & flush condensate drain line",
    ],
  },
];

let templatesSchemaPromise: Promise<void> | null = null;

export async function ensureJobTemplatesSchema(): Promise<void> {
  if (templatesSchemaPromise) return templatesSchemaPromise;
  templatesSchemaPromise = (async () => {
    await run(`
      CREATE TABLE IF NOT EXISTS job_templates (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description TEXT NOT NULL DEFAULT '',
        service_type_id TEXT REFERENCES service_types(id) ON DELETE SET NULL,
        default_priority TEXT NOT NULL DEFAULT 'normal' CHECK(default_priority IN ('low','normal','high','urgent')),
        default_duration INTEGER NOT NULL DEFAULT 60,
        default_price REAL NOT NULL DEFAULT 0,
        default_notes TEXT NOT NULL DEFAULT '',
        custom_fields_json TEXT NOT NULL DEFAULT '{}',
        tag_ids_json TEXT NOT NULL DEFAULT '[]',
        checklist_json TEXT NOT NULL DEFAULT '[]',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_job_templates_active ON job_templates(is_active, name)");

    const seededFlag = await get<{ value: string }>(
      "SELECT value FROM _meta WHERE key = 'starter_job_templates_seeded'",
    );
    if (!seededFlag) {
      const existingCount = await get<{ n: number }>("SELECT COUNT(*) AS n FROM job_templates");
      if ((existingCount?.n ?? 0) === 0) {
        const stRows = await query<{ id: string; name: string }>("SELECT id, name FROM service_types");
        const stByName = new Map(stRows.map((s) => [s.name.toLowerCase(), s.id]));
        for (const tpl of STARTER_TEMPLATES) {
          const stId = stByName.get(tpl.service_type_match.toLowerCase()) || null;
          await run(
            `INSERT OR IGNORE INTO job_templates (
              name, description, service_type_id, default_priority, default_duration,
              default_price, default_notes, custom_fields_json, tag_ids_json, checklist_json, is_active
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 1)`,
            [
              tpl.name,
              tpl.description,
              stId,
              tpl.default_priority,
              tpl.default_duration,
              tpl.default_price,
              tpl.default_notes,
              JSON.stringify(tpl.custom_fields),
              JSON.stringify(tpl.checklist_items),
            ],
          );
        }
      }
      await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('starter_job_templates_seeded', '1')");
    }
  })().catch((err) => {
    templatesSchemaPromise = null;
    throw err;
  });
  return templatesSchemaPromise;
}

function mapTemplateRow(row: {
  id: string;
  name: string;
  description: string;
  service_type_id: string | null;
  service_type_name?: string | null;
  service_type_color?: string | null;
  default_priority: string;
  default_duration: number;
  default_price: number;
  default_notes: string;
  custom_fields_json: string;
  tag_ids_json: string;
  checklist_json: string;
  is_active: number;
  created_at: string;
  updated_at: string;
}): JobTemplateRecord {
  let tagIds: string[] = [];
  let checklist: string[] = [];
  try {
    const parsedTags = JSON.parse(row.tag_ids_json || "[]");
    if (Array.isArray(parsedTags)) tagIds = parsedTags.map((x) => String(x)).filter(Boolean);
  } catch {
    tagIds = [];
  }
  try {
    const parsedCl = JSON.parse(row.checklist_json || "[]");
    if (Array.isArray(parsedCl)) checklist = parsedCl.map((x) => String(x).trim()).filter(Boolean);
  } catch {
    checklist = [];
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description || "",
    service_type_id: row.service_type_id || null,
    service_type_name: row.service_type_name ?? null,
    service_type_color: row.service_type_color ?? null,
    default_priority: (["low", "normal", "high", "urgent"].includes(row.default_priority)
      ? row.default_priority
      : "normal") as JobTemplateRecord["default_priority"],
    default_duration: Number(row.default_duration || 60),
    default_price: Number(row.default_price || 0),
    default_notes: row.default_notes || "",
    custom_fields: parseCustomFieldsJson(row.custom_fields_json),
    tag_ids: tagIds,
    checklist_items: checklist,
    is_active: Number(row.is_active) === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function seedJobChecklistFromTemplate(jobId: string, templateId?: string | null): Promise<void> {
  if (!templateId) return;
  await ensureJobTemplatesSchema();
  const tpl = await get<{ checklist_json: string }>(
    "SELECT checklist_json FROM job_templates WHERE id = ? AND is_active = 1",
    [templateId],
  );
  if (!tpl) return;
  let items: string[] = [];
  try {
    const parsed = JSON.parse(tpl.checklist_json || "[]");
    if (Array.isArray(parsed)) items = parsed.map((x) => String(x).trim()).filter(Boolean);
  } catch {
    items = [];
  }
  if (items.length === 0) return;

  const existing = await query<{ label: string; sort_order: number }>(
    "SELECT label, sort_order FROM job_checklist WHERE job_id = ?",
    [jobId],
  );
  const existingLabels = new Set(existing.map((e) => e.label.trim().toLowerCase()));
  let nextSort = existing.reduce((m, e) => Math.max(m, Number(e.sort_order || 0)), 0);

  for (const label of items) {
    if (existingLabels.has(label.toLowerCase())) continue;
    existingLabels.add(label.toLowerCase());
    nextSort += 1;
    await run(
      "INSERT INTO job_checklist (job_id, label, checked, sort_order) VALUES (?, ?, 0, ?)",
      [jobId, label, nextSort],
    );
  }
}

// ── Live Operational Signal Helpers (Warranty, Repeat-Repair, SLA) ────────────

function parseIsoTimestampMs(raw?: string | null): number | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const normalized = s.includes("T") ? s : s.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(normalized) ? normalized : `${normalized}Z`;
  const ms = Date.parse(withTz);
  return Number.isNaN(ms) ? null : ms;
}

function parseScheduledLocalMs(dateStr?: string | null, timeStr?: string | null): number | null {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const hhmm = timeStr && /^\d{2}:\d{2}/.test(timeStr) ? timeStr.slice(0, 5) : "09:00";
  const ms = Date.parse(`${dateStr}T${hhmm}:00`);
  return Number.isNaN(ms) ? null : ms;
}

function formatAgeLabel(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins < 60) return `${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs}h`;
  const days = Math.round(hrs / 24);
  return `${days}d`;
}

export function evaluateWarrantyStatus(warrantyEnd?: string | null, todayIso?: string): WarrantyStatus {
  const end = String(warrantyEnd || "").trim().slice(0, 10);
  if (!end || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return "none";
  const today = todayIso || new Date().toISOString().slice(0, 10);
  if (end < today) return "expired";
  const endMs = Date.parse(`${end}T00:00:00Z`);
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isNaN(endMs) && !Number.isNaN(todayMs)) {
    const daysLeft = Math.round((endMs - todayMs) / 86400000);
    if (daysLeft <= 30) return "expiring_soon";
  }
  return "active";
}

export function evaluateSingleJobSla(
  job: {
    status?: string;
    priority?: string;
    technician_id?: string | null;
    scheduled_date?: string;
    scheduled_time?: string;
    duration?: number;
    created_at?: string;
    updated_at?: string;
  },
  options: {
    nowMs?: number;
    maxPartsTurnaroundDays?: number;
    oldestOpenPartReqMs?: number | null;
  } = {},
): SlaWarningInfo {
  const status = String(job.status || "scheduled");
  if (status === "completed" || status === "cancelled") {
    return { level: "on_track", reason: "" };
  }

  const nowMs = options.nowMs ?? Date.now();
  const maxPartsDays = options.maxPartsTurnaroundDays ?? 3;
  const todayStr = new Date(nowMs).toISOString().slice(0, 10);

  // 1. Parts-hold exceeding SLA threshold
  if (status === "parts_pending") {
    const refMs =
      options.oldestOpenPartReqMs ??
      parseIsoTimestampMs(job.updated_at) ??
      parseIsoTimestampMs(job.created_at);
    if (refMs != null) {
      const ageDays = (nowMs - refMs) / 86400000;
      if (ageDays > maxPartsDays) {
        return {
          level: "overdue",
          reason: `Parts hold ${Math.floor(ageDays)}d (> ${maxPartsDays}d target)`,
        };
      }
      if (ageDays >= Math.max(0.5, maxPartsDays - 1)) {
        return {
          level: "due_soon",
          reason: `Parts hold ${Math.round(ageDays * 10) / 10}d`,
        };
      }
    }
  }

  // 2. Past-due scheduled appointment window
  const schedStartMs = parseScheduledLocalMs(job.scheduled_date, job.scheduled_time);
  if (schedStartMs != null) {
    const durationMins = Math.max(15, Number(job.duration || 60));
    const schedEndMs = schedStartMs + durationMins * 60000;
    if (nowMs > schedEndMs) {
      return {
        level: "overdue",
        reason: `Past due by ${formatAgeLabel(nowMs - schedEndMs)}`,
      };
    }
    if (!job.technician_id && schedStartMs - nowMs <= 2 * 3600000 && schedStartMs >= nowMs - 300000) {
      return {
        level: "due_soon",
        reason: "Unassigned · starts < 2h",
      };
    }
  }

  // 3. Urgent unassigned > 2 hours from creation
  if (job.priority === "urgent" && !job.technician_id) {
    const createdMs = parseIsoTimestampMs(job.created_at);
    if (createdMs != null) {
      const ageMs = nowMs - createdMs;
      if (ageMs > 2 * 3600000) {
        return {
          level: "overdue",
          reason: `Urgent unassigned (${formatAgeLabel(ageMs)})`,
        };
      }
      return {
        level: "due_soon",
        reason: "Urgent · needs dispatch",
      };
    }
  }

  // 4. Today unassigned
  if (job.scheduled_date === todayStr && !job.technician_id) {
    return {
      level: "due_soon",
      reason: "Scheduled today · unassigned",
    };
  }

  return { level: "on_track", reason: "" };
}

export interface SignalJobInput {
  id: string;
  customer_id: string;
  asset_id?: string | null;
  technician_id?: string | null;
  status?: string;
  priority?: string;
  scheduled_date?: string;
  scheduled_time?: string;
  duration?: number;
  created_at?: string;
  updated_at?: string;
  completed_at?: string | null;
}

export async function computeOperationalSignalsMap(
  jobs: ReadonlyArray<SignalJobInput>,
  options: { maxPartsTurnaroundDays?: number } = {},
): Promise<Map<string, JobOperationalSignals>> {
  const result = new Map<string, JobOperationalSignals>();
  if (jobs.length === 0) return result;

  let maxPartsDays = options.maxPartsTurnaroundDays;
  if (maxPartsDays === undefined) {
    const row = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = 'kpi_targets_json'");
    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value) as { max_parts_turnaround_days?: number };
        if (typeof parsed.max_parts_turnaround_days === "number" && parsed.max_parts_turnaround_days > 0) {
          maxPartsDays = parsed.max_parts_turnaround_days;
        }
      } catch {
        // ignore malformed setting
      }
    }
  }
  maxPartsDays = maxPartsDays ?? 3;

  const assetIds = Array.from(new Set(jobs.map((j) => j.asset_id).filter((x): x is string => Boolean(x))));
  const customerIds = Array.from(new Set(jobs.map((j) => j.customer_id).filter(Boolean)));
  const jobIds = Array.from(new Set(jobs.map((j) => j.id).filter(Boolean)));

  const assetsMap = new Map<string, { warranty_end: string; warranty_provider: string }>();
  if (assetIds.length > 0) {
    const aph = assetIds.map(() => "?").join(",");
    const aRows = await query<{ id: string; warranty_end: string; manufacturer: string }>(
      `SELECT id, COALESCE(warranty_end, '') AS warranty_end, COALESCE(manufacturer, '') AS manufacturer
       FROM assets WHERE id IN (${aph})`,
      assetIds,
    );
    for (const r of aRows) {
      assetsMap.set(r.id, { warranty_end: r.warranty_end, warranty_provider: r.manufacturer });
    }
  }

  // Batch fetch completed jobs for the involved customers for 30-day repeat-repair detection
  const priorCompletedByCustomer = new Map<
    string,
    Array<{ id: string; identifier: string; asset_id: string | null; scheduled_date: string; status: string; completed_at: string }>
  >();
  if (customerIds.length > 0) {
    const cph = customerIds.map(() => "?").join(",");
    const completedRows = await query<{
      id: string;
      identifier: string;
      customer_id: string;
      asset_id: string | null;
      scheduled_date: string;
      status: string;
      completed_at: string;
    }>(
      `SELECT id, identifier, customer_id, asset_id, scheduled_date, status, COALESCE(completed_at, '') AS completed_at
       FROM jobs
       WHERE customer_id IN (${cph}) AND status = 'completed'
       ORDER BY scheduled_date DESC, created_at DESC`,
      customerIds,
    );
    for (const r of completedRows) {
      const list = priorCompletedByCustomer.get(r.customer_id) || [];
      list.push(r);
      priorCompletedByCustomer.set(r.customer_id, list);
    }
  }

  // Batch fetch oldest open parts order timestamp per parts_pending job
  const openPartsByJob = new Map<string, number>();
  const partsHoldIds = jobs.filter((j) => j.status === "parts_pending").map((j) => j.id);
  if (partsHoldIds.length > 0 && jobIds.length > 0) {
    const pph = partsHoldIds.map(() => "?").join(",");
    const ordRows = await query<{ job_id: string; requested_at: string }>(
      `SELECT job_id, MIN(requested_at) AS requested_at
       FROM parts_orders
       WHERE job_id IN (${pph}) AND status IN ('requested', 'ordered')
       GROUP BY job_id`,
      partsHoldIds,
    );
    for (const r of ordRows) {
      const ms = parseIsoTimestampMs(r.requested_at);
      if (ms != null) openPartsByJob.set(r.job_id, ms);
    }
  }

  const nowMs = Date.now();
  const todayIso = new Date(nowMs).toISOString().slice(0, 10);

  for (const job of jobs) {
    const asset = job.asset_id ? assetsMap.get(job.asset_id) : undefined;
    const warrantyStatus = evaluateWarrantyStatus(asset?.warranty_end, todayIso);

    // Repeat-repair check: was there another completed job on this equipment (or customer when equipment is unspecified) in the 30 days prior?
    let repeatRepair: RepeatRepairRef | null = null;
    const refDateStr = (job.scheduled_date || job.created_at || todayIso).slice(0, 10);
    const refMs = Date.parse(`${refDateStr}T00:00:00Z`);
    if (!Number.isNaN(refMs)) {
      const candidates = priorCompletedByCustomer.get(job.customer_id) || [];
      for (const prev of candidates) {
        if (prev.id === job.id) continue;
        if (job.asset_id && prev.asset_id && prev.asset_id !== job.asset_id) continue;
        if (job.asset_id && !prev.asset_id) continue;
        const prevDateStr = (prev.completed_at || prev.scheduled_date).slice(0, 10);
        const prevMs = Date.parse(`${prevDateStr}T00:00:00Z`);
        if (Number.isNaN(prevMs)) continue;
        const diffDays = (refMs - prevMs) / 86400000;
        if (diffDays >= 0 && diffDays <= 30) {
          repeatRepair = {
            id: prev.id,
            identifier: prev.identifier,
            scheduled_date: prev.scheduled_date,
            status: prev.status,
            completed_at: prev.completed_at,
          };
          break;
        }
      }
    }

    const slaWarning = evaluateSingleJobSla(job, {
      nowMs,
      maxPartsTurnaroundDays: maxPartsDays,
      oldestOpenPartReqMs: openPartsByJob.get(job.id) ?? null,
    });

    result.set(job.id, {
      warranty_status: warrantyStatus,
      warranty_end: asset?.warranty_end ? asset.warranty_end : null,
      warranty_provider: asset?.warranty_provider ? asset.warranty_provider : null,
      repeat_repair_job: repeatRepair,
      sla_warning: slaWarning,
    });
  }

  return result;
}

export async function enrichJobsWithOperationalSignals<T extends SignalJobInput>(
  jobs: ReadonlyArray<T>,
  options: { maxPartsTurnaroundDays?: number } = {},
): Promise<Array<T & JobOperationalSignals>> {
  const signalMap = await computeOperationalSignalsMap(jobs, options);
  return jobs.map((j) => {
    const sig = signalMap.get(j.id) || {
      warranty_status: "none" as WarrantyStatus,
      warranty_end: null,
      warranty_provider: null,
      repeat_repair_job: null,
      sla_warning: { level: "on_track" as const, reason: "" },
    };
    return { ...j, ...sig };
  });
}

// ── Hono Routes (`/api/job-templates`) ────────────────────────────────────────

export const fsmTemplatesApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

const TemplateBodySchema = z.object({
  name: z.string().trim().min(1, "Template name is required").max(120),
  description: z.string().trim().max(400).optional().default(""),
  service_type_id: z.string().uuid().nullable().optional(),
  default_priority: z.enum(["low", "normal", "high", "urgent"]).optional().default("normal"),
  default_duration: z.number().int().min(15).max(1440).optional().default(60),
  default_price: z.number().min(0).max(100000).optional().default(0),
  default_notes: z.string().max(2000).optional().default(""),
  custom_fields: z.record(z.string(), z.any()).optional().default({}),
  tag_ids: z.array(z.string().uuid()).max(30).optional().default([]),
  checklist_items: z.array(z.string().trim().min(1).max(200)).max(40).optional().default([]),
  is_active: z.boolean().optional().default(true),
});

fsmTemplatesApp.openapi(
  createRoute({
    method: "get",
    path: "/api/job-templates",
    request: {
      query: z.object({
        include_inactive: z.string().optional(),
      }),
    },
    responses: {
      200: { description: "Reusable job templates", content: json(z.any()) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, ["action.jobs.create_edit", "tab.jobs", "tab.settings"]);
    if (errorResponse) return errorResponse as never;
    await ensureJobTemplatesSchema();
    const includeInactive =
      c.req.valid("query").include_inactive === "1" && session?.role === "admin";
    const rows = await query<{
      id: string;
      name: string;
      description: string;
      service_type_id: string | null;
      service_type_name: string | null;
      service_type_color: string | null;
      default_priority: string;
      default_duration: number;
      default_price: number;
      default_notes: string;
      custom_fields_json: string;
      tag_ids_json: string;
      checklist_json: string;
      is_active: number;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT jt.*, st.name AS service_type_name, st.color AS service_type_color
       FROM job_templates jt
       LEFT JOIN service_types st ON st.id = jt.service_type_id
       ${includeInactive ? "" : "WHERE jt.is_active = 1"}
       ORDER BY lower(jt.name) ASC`,
    );
    return c.json({ templates: rows.map(mapTemplateRow) }, 200);
  },
);

fsmTemplatesApp.openapi(
  createRoute({
    method: "post",
    path: "/api/job-templates",
    request: {
      body: { content: json(TemplateBodySchema) },
    },
    responses: {
      201: { description: "Job template created", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
      409: { description: "Duplicate template name", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    await ensureJobTemplatesSchema();
    const b = c.req.valid("json");
    const dup = await get<{ id: string }>(
      "SELECT id FROM job_templates WHERE lower(name) = lower(?)",
      [b.name.trim()],
    );
    if (dup) return c.json({ error: `A template named "${b.name.trim()}" already exists.` }, 409);

    if (b.service_type_id) {
      const st = await get<{ id: string }>("SELECT id FROM service_types WHERE id = ?", [b.service_type_id]);
      if (!st) return c.json({ error: "Selected service type does not exist." }, 400);
    }

    const row = await get<{
      id: string;
      name: string;
      description: string;
      service_type_id: string | null;
      default_priority: string;
      default_duration: number;
      default_price: number;
      default_notes: string;
      custom_fields_json: string;
      tag_ids_json: string;
      checklist_json: string;
      is_active: number;
      created_at: string;
      updated_at: string;
    }>(
      `INSERT INTO job_templates (
        name, description, service_type_id, default_priority, default_duration,
        default_price, default_notes, custom_fields_json, tag_ids_json, checklist_json, is_active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [
        b.name.trim(),
        b.description,
        b.service_type_id ?? null,
        b.default_priority,
        b.default_duration,
        b.default_price,
        b.default_notes,
        JSON.stringify(b.custom_fields || {}),
        JSON.stringify(Array.from(new Set(b.tag_ids || []))),
        JSON.stringify((b.checklist_items || []).map((x) => x.trim()).filter(Boolean)),
        b.is_active ? 1 : 0,
      ],
    );
    return c.json({ template: mapTemplateRow(row!) }, 201);
  },
);

fsmTemplatesApp.openapi(
  createRoute({
    method: "put",
    path: "/api/job-templates/{id}",
    request: {
      params: z.object({ id: z.string().uuid() }),
      body: { content: json(TemplateBodySchema.partial()) },
    },
    responses: {
      200: { description: "Job template updated", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
      404: { description: "Template not found", content: json(ErrorSchema) },
      409: { description: "Duplicate template name", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    await ensureJobTemplatesSchema();
    const { id } = c.req.valid("param");
    const existing = await get<{
      id: string;
      name: string;
      description: string;
      service_type_id: string | null;
      default_priority: string;
      default_duration: number;
      default_price: number;
      default_notes: string;
      custom_fields_json: string;
      tag_ids_json: string;
      checklist_json: string;
      is_active: number;
      created_at: string;
      updated_at: string;
    }>("SELECT * FROM job_templates WHERE id = ?", [id]);
    if (!existing) return c.json({ error: "Job template not found." }, 404);

    const b = c.req.valid("json");
    if (b.name && b.name.trim().toLowerCase() !== existing.name.toLowerCase()) {
      const dup = await get<{ id: string }>(
        "SELECT id FROM job_templates WHERE lower(name) = lower(?) AND id != ?",
        [b.name.trim(), id],
      );
      if (dup) return c.json({ error: `A template named "${b.name.trim()}" already exists.` }, 409);
    }
    if (b.service_type_id) {
      const st = await get<{ id: string }>("SELECT id FROM service_types WHERE id = ?", [b.service_type_id]);
      if (!st) return c.json({ error: "Selected service type does not exist." }, 400);
    }

    const updated = await get<typeof existing>(
      `UPDATE job_templates
       SET name = ?, description = ?, service_type_id = ?, default_priority = ?,
           default_duration = ?, default_price = ?, default_notes = ?,
           custom_fields_json = ?, tag_ids_json = ?, checklist_json = ?, is_active = ?,
           updated_at = datetime('now')
       WHERE id = ? RETURNING *`,
      [
        b.name !== undefined ? b.name.trim() : existing.name,
        b.description !== undefined ? b.description : existing.description,
        b.service_type_id !== undefined ? b.service_type_id : existing.service_type_id,
        b.default_priority !== undefined ? b.default_priority : existing.default_priority,
        b.default_duration !== undefined ? b.default_duration : existing.default_duration,
        b.default_price !== undefined ? b.default_price : existing.default_price,
        b.default_notes !== undefined ? b.default_notes : existing.default_notes,
        b.custom_fields !== undefined ? JSON.stringify(b.custom_fields) : existing.custom_fields_json,
        b.tag_ids !== undefined ? JSON.stringify(Array.from(new Set(b.tag_ids))) : existing.tag_ids_json,
        b.checklist_items !== undefined
          ? JSON.stringify(b.checklist_items.map((x) => x.trim()).filter(Boolean))
          : existing.checklist_json,
        b.is_active !== undefined ? (b.is_active ? 1 : 0) : existing.is_active,
        id,
      ],
    );
    return c.json({ template: mapTemplateRow(updated!) }, 200);
  },
);

fsmTemplatesApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/job-templates/{id}",
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: {
      200: { description: "Job template deleted", content: json(OkSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    await ensureJobTemplatesSchema();
    const { id } = c.req.valid("param");
    await run("DELETE FROM job_templates WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);
