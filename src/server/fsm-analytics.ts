import { get, query, run } from "./db.js";
import { ensurePartUnitsSchema } from "./fsm-part-units.js";
import { ensureCommsSchema } from "./fsm-comms.js";
import { getActiveCustomFieldDefinitions } from "./fsm-customization.js";
import { computeOperationalSignalsMap } from "./fsm-templates-sla.js";
import { parseCustomFieldsJson } from "../shared/field-rules.js";
import { ensureTicketPaymentsSchema } from "./lib/ticket-payments-ledger.js";

export interface KpiTargets {
  first_time_fix_rate: number;
  gross_margin_percent: number;
  wrench_ratio: number;
  average_ticket_value: number;
  quote_approval_rate: number;
  max_parts_turnaround_days: number;
  max_repair_turnaround_days: number;
}

export const DEFAULT_KPI_TARGETS: KpiTargets = {
  first_time_fix_rate: 85,
  gross_margin_percent: 55,
  wrench_ratio: 65,
  average_ticket_value: 350,
  quote_approval_rate: 60,
  max_parts_turnaround_days: 3,
  max_repair_turnaround_days: 3,
};

const KPI_TARGETS_KEY = "kpi_targets_json";

const DONUT_PALETTE = [
  "#2563eb",
  "#0d9488",
  "#7c3aed",
  "#d97706",
  "#0891b2",
  "#dc2626",
  "#4f46e5",
  "#65a30d",
  "#db2777",
  "#64748b",
];

const STATUS_META: Record<string, { label: string; color: string }> = {
  completed: { label: "Completed", color: "#16a34a" },
  scheduled: { label: "Scheduled", color: "#2563eb" },
  confirmed: { label: "Confirmed", color: "#0891b2" },
  en_route: { label: "En Route", color: "#7c3aed" },
  in_progress: { label: "In Progress", color: "#4f46e5" },
  parts_pending: { label: "Parts Hold", color: "#d97706" },
  cancelled: { label: "Cancelled", color: "#94a3b8" },
};

export async function getKpiTargets(): Promise<KpiTargets> {
  const row = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", [KPI_TARGETS_KEY]);
  if (!row?.value) return { ...DEFAULT_KPI_TARGETS };
  try {
    const parsed = JSON.parse(row.value) as Partial<KpiTargets>;
    return {
      first_time_fix_rate: clampNum(parsed.first_time_fix_rate, 0, 100, DEFAULT_KPI_TARGETS.first_time_fix_rate),
      gross_margin_percent: clampNum(parsed.gross_margin_percent, 0, 100, DEFAULT_KPI_TARGETS.gross_margin_percent),
      wrench_ratio: clampNum(parsed.wrench_ratio, 0, 100, DEFAULT_KPI_TARGETS.wrench_ratio),
      average_ticket_value: clampNum(parsed.average_ticket_value, 0, 100000, DEFAULT_KPI_TARGETS.average_ticket_value),
      quote_approval_rate: clampNum(parsed.quote_approval_rate, 0, 100, DEFAULT_KPI_TARGETS.quote_approval_rate),
      max_parts_turnaround_days: clampNum(
        parsed.max_parts_turnaround_days,
        0.5,
        60,
        DEFAULT_KPI_TARGETS.max_parts_turnaround_days,
      ),
      max_repair_turnaround_days: clampNum(
        parsed.max_repair_turnaround_days,
        0.25,
        60,
        DEFAULT_KPI_TARGETS.max_repair_turnaround_days,
      ),
    };
  } catch {
    return { ...DEFAULT_KPI_TARGETS };
  }
}

export async function saveKpiTargets(input: Partial<KpiTargets>): Promise<KpiTargets> {
  const current = await getKpiTargets();
  const next: KpiTargets = {
    first_time_fix_rate: clampNum(input.first_time_fix_rate, 0, 100, current.first_time_fix_rate),
    gross_margin_percent: clampNum(input.gross_margin_percent, 0, 100, current.gross_margin_percent),
    wrench_ratio: clampNum(input.wrench_ratio, 0, 100, current.wrench_ratio),
    average_ticket_value: clampNum(input.average_ticket_value, 0, 100000, current.average_ticket_value),
    quote_approval_rate: clampNum(input.quote_approval_rate, 0, 100, current.quote_approval_rate),
    max_parts_turnaround_days: clampNum(
      input.max_parts_turnaround_days,
      0.5,
      60,
      current.max_parts_turnaround_days,
    ),
    max_repair_turnaround_days: clampNum(
      input.max_repair_turnaround_days,
      0.25,
      60,
      current.max_repair_turnaround_days,
    ),
  };
  await run(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [KPI_TARGETS_KEY, JSON.stringify(next)],
  );
  return next;
}

function clampNum(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)) * 100) / 100;
}

function parseFlexibleIsoMs(raw?: string | null): number | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const normalized = s.includes("T") ? s : s.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(normalized) ? normalized : `${normalized}Z`;
  const ms = Date.parse(withTz);
  return Number.isNaN(ms) ? null : ms;
}

function diffMinutesIso(startIso?: string | null, endIso?: string | null): number | null {
  const a = parseFlexibleIsoMs(startIso);
  const b = parseFlexibleIsoMs(endIso);
  if (a === null || b === null || b < a) return null;
  return Math.round((b - a) / 60000);
}

function diffHoursIso(startIso?: string | null, endIso?: string | null): number | null {
  const a = parseFlexibleIsoMs(startIso);
  const b = parseFlexibleIsoMs(endIso);
  if (a === null || b === null || b < a) return null;
  return (b - a) / 3600000;
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return round1(sorted[mid]);
  return round1((sorted[mid - 1] + sorted[mid]) / 2);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function pctChange(curr: number, prev: number): number | null {
  if (prev === 0 && curr === 0) return 0;
  if (prev === 0) return curr > 0 ? 100 : -100;
  return round1(((curr - prev) / Math.abs(prev)) * 100);
}

function computePriorRange(start: string, end: string): { prevStart: string; prevEnd: string; days: number } {
  const sMs = Date.parse(`${start}T00:00:00Z`);
  const eMs = Date.parse(`${end}T00:00:00Z`);
  const days = Number.isNaN(sMs) || Number.isNaN(eMs) || eMs < sMs ? 30 : Math.max(1, Math.round((eMs - sMs) / 86400000) + 1);
  const prevEndMs = (Number.isNaN(sMs) ? Date.now() : sMs) - 86400000;
  const prevStartMs = prevEndMs - (days - 1) * 86400000;
  return {
    prevStart: new Date(prevStartMs).toISOString().slice(0, 10),
    prevEnd: new Date(prevEndMs).toISOString().slice(0, 10),
    days,
  };
}

function getMondayKey(dateStr: string): string {
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(ms)) return dateStr.slice(0, 10);
  const d = new Date(ms);
  const day = d.getUTCDay();
  const diffToMon = (day + 6) % 7;
  d.setUTCDate(d.getUTCDate() - diffToMon);
  return d.toISOString().slice(0, 10);
}

function formatPeriodLabel(periodKey: string, granularity: "month" | "week"): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  if (granularity === "month") {
    const [y, m] = periodKey.split("-");
    const idx = Number(m) - 1;
    if (idx >= 0 && idx < 12) return `${months[idx]} ${y.slice(2)}`;
    return periodKey;
  }
  const parts = periodKey.split("-");
  if (parts.length === 3) {
    const idx = Number(parts[1]) - 1;
    if (idx >= 0 && idx < 12) return `${months[idx]} ${Number(parts[2])}`;
  }
  return periodKey;
}

function enumeratePeriodKeys(start: string, end: string, granularity: "month" | "week"): string[] {
  const sMs = Date.parse(`${start}T00:00:00Z`);
  const eMs = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(sMs) || Number.isNaN(eMs) || eMs < sMs) return [];

  const keys: string[] = [];
  if (granularity === "month") {
    const cur = new Date(sMs);
    cur.setUTCDate(1);
    const endDate = new Date(eMs);
    let guard = 0;
    while (
      (cur.getUTCFullYear() < endDate.getUTCFullYear() ||
        (cur.getUTCFullYear() === endDate.getUTCFullYear() && cur.getUTCMonth() <= endDate.getUTCMonth())) &&
      guard < 24
    ) {
      const ym = `${cur.getUTCFullYear()}-${String(cur.getUTCMonth() + 1).padStart(2, "0")}`;
      keys.push(ym);
      cur.setUTCMonth(cur.getUTCMonth() + 1);
      guard++;
    }
    return keys;
  }

  let curKey = getMondayKey(start);
  const endKey = getMondayKey(end);
  let guard = 0;
  while (curKey <= endKey && guard < 26) {
    keys.push(curKey);
    const nextMs = Date.parse(`${curKey}T00:00:00Z`) + 7 * 86400000;
    curKey = new Date(nextMs).toISOString().slice(0, 10);
    guard++;
  }
  return keys;
}

export interface AnalyticsFilterParams {
  start: string;
  end: string;
  technicianId?: string;
  tagId?: string;
  status?: string;
  brand?: string;
  applianceType?: string;
  dispatchSource?: string;
  cfKey?: string;
  cfValue?: string;
  granularity?: "month" | "week";
}

interface RawJobRow {
  id: string;
  identifier: string;
  customer_id: string;
  asset_id: string | null;
  technician_id: string | null;
  status: string;
  priority: string;
  scheduled_date: string;
  scheduled_time: string;
  duration: number;
  price: number;
  en_route_at: string;
  started_at: string;
  completed_at: string;
  drive_minutes: number;
  custom_fields: string;
  created_at: string;
  updated_at: string;
  technician_name: string | null;
  technician_color: string | null;
  customer_name: string | null;
  service_type_name: string | null;
  asset_name: string | null;
  asset_manufacturer: string | null;
}

interface RawInvoiceRow {
  id: string;
  identifier: string;
  customer_id: string;
  job_id: string | null;
  status: string;
  total: number;
  subtotal: number;
  tax_amount: number;
  due_date: string;
  paid_date: string;
  created_at: string;
  customer_name: string | null;
  customer_email: string | null;
  customer_phone: string | null;
  job_technician_id: string | null;
}

function extractJobBrand(cf: Record<string, unknown>, assetManufacturer: string | null): string {
  const v = cf.cf_brand ?? cf.brand ?? cf.manufacturer ?? assetManufacturer;
  if (typeof v === "string" && v.trim()) return v.trim();
  return "Unspecified";
}

function extractJobApplianceType(cf: Record<string, unknown>, assetName: string | null): string {
  const v = cf.cf_appliance_type ?? cf.appliance_type ?? cf.equipment_type ?? assetName;
  if (typeof v === "string" && v.trim()) return v.trim();
  return "Unspecified";
}

function extractDispatchSource(cf: Record<string, unknown>, serviceTypeName: string | null): string {
  const src = cf.cf_dispatch_source ?? cf.dispatch_source ?? cf.source ?? cf.lead_source;
  if (typeof src === "string" && src.trim()) return src.trim();
  if (serviceTypeName && serviceTypeName.trim()) return serviceTypeName.trim();
  return "Direct / Standard";
}

function computeRepairTurnaroundHours(job: { created_at: string; completed_at: string; scheduled_date: string; status: string }): number | null {
  if (job.status !== "completed" || !job.completed_at) return null;
  const direct = diffHoursIso(job.created_at, job.completed_at);
  if (direct !== null) return round1(direct);
  const schedFallback = diffHoursIso(`${job.scheduled_date}T08:00:00Z`, job.completed_at);
  return schedFallback !== null ? round1(schedFallback) : null;
}

async function fetchFilteredJobs(filters: {
  start: string;
  end: string;
  technicianId?: string;
  tagId?: string;
  status?: string;
  brand?: string;
  applianceType?: string;
  dispatchSource?: string;
  cfKey?: string;
  cfValue?: string;
}): Promise<{ jobs: RawJobRow[]; tagNamesByJob: Map<string, string[]> }> {
  await ensureTicketPaymentsSchema();
  const where: string[] = ["j.scheduled_date >= ?", "j.scheduled_date <= ?", "COALESCE(j.is_demo, 0) = 0"];
  const params: unknown[] = [filters.start, filters.end];

  if (filters.technicianId) {
    if (filters.technicianId === "__unassigned__") {
      where.push("j.technician_id IS NULL");
    } else {
      where.push("j.technician_id = ?");
      params.push(filters.technicianId);
    }
  }

  if (filters.status) {
    where.push("j.status = ?");
    params.push(filters.status);
  }

  if (filters.tagId) {
    where.push(
      "EXISTS (SELECT 1 FROM entity_tags et WHERE et.entity_type = 'job' AND et.entity_id = j.id AND et.tag_id = ?)",
    );
    params.push(filters.tagId);
  }

  const rows = await query<RawJobRow>(
    `SELECT j.id, j.identifier, j.customer_id, j.asset_id, j.technician_id, j.status,
       COALESCE(j.priority, 'normal') AS priority,
       j.scheduled_date, COALESCE(j.scheduled_time, '09:00') AS scheduled_time,
       j.duration, j.price,
       COALESCE(j.en_route_at, '') AS en_route_at,
       COALESCE(j.started_at, '') AS started_at,
       COALESCE(j.completed_at, '') AS completed_at,
       COALESCE(j.drive_minutes, 0) AS drive_minutes,
       COALESCE(j.custom_fields, '{}') AS custom_fields,
       COALESCE(j.created_at, '') AS created_at,
       COALESCE(j.updated_at, '') AS updated_at,
       t.name AS technician_name,
       t.color AS technician_color,
       c.name AS customer_name,
       st.name AS service_type_name,
       a.name AS asset_name,
       a.manufacturer AS asset_manufacturer
     FROM jobs j
     LEFT JOIN technicians t ON t.id = j.technician_id
     LEFT JOIN customers c ON c.id = j.customer_id
     LEFT JOIN service_types st ON st.id = j.service_type_id
     LEFT JOIN assets a ON a.id = j.asset_id
     WHERE ${where.join(" AND ")}
     ORDER BY j.scheduled_date ASC`,
    params,
  );

  // Batch fetch job tag names so custom analyzer & cf_key=__tags filter work identically
  const tagNamesByJob = new Map<string, string[]>();
  if (rows.length > 0) {
    const jph = rows.map(() => "?").join(",");
    const linkRows = await query<{ entity_id: string; tag_name: string }>(
      `SELECT et.entity_id, t.name AS tag_name
       FROM entity_tags et
       JOIN tags t ON t.id = et.tag_id
       WHERE et.entity_type = 'job' AND et.entity_id IN (${jph}) AND t.is_active = 1`,
      rows.map((r) => r.id),
    );
    for (const lr of linkRows) {
      const list = tagNamesByJob.get(lr.entity_id) || [];
      list.push(lr.tag_name);
      tagNamesByJob.set(lr.entity_id, list);
    }
  }

  const brandFilter = filters.brand?.trim();
  const typeFilter = filters.applianceType?.trim();
  const sourceFilter = filters.dispatchSource?.trim();
  const cfKey = filters.cfKey?.trim();
  const cfValue = filters.cfValue?.trim();

  if (!brandFilter && !typeFilter && !sourceFilter && !(cfKey && cfValue)) {
    return { jobs: rows, tagNamesByJob };
  }

  const filtered = rows.filter((j) => {
    const cf = parseCustomFieldsJson(j.custom_fields);
    if (brandFilter && extractJobBrand(cf, j.asset_manufacturer) !== brandFilter) return false;
    if (typeFilter && extractJobApplianceType(cf, j.asset_name) !== typeFilter) return false;
    if (sourceFilter && extractDispatchSource(cf, j.service_type_name) !== sourceFilter) return false;
    if (cfKey && cfValue) {
      if (cfKey === "__tags") {
        const names = tagNamesByJob.get(j.id) || [];
        if (cfValue === "Untagged") {
          if (names.length > 0) return false;
        } else if (!names.includes(cfValue)) {
          return false;
        }
      } else {
        const rawVal = cf[cfKey];
        if (Array.isArray(rawVal)) {
          const vals = rawVal.map((x) => String(x).trim()).filter(Boolean);
          if (cfValue === "Unspecified") {
            if (vals.length > 0) return false;
          } else if (!vals.includes(cfValue)) {
            return false;
          }
        } else if (typeof rawVal === "boolean") {
          const label = rawVal ? "Yes" : "No";
          if (label !== cfValue) return false;
        } else {
          const label = rawVal != null && String(rawVal).trim() ? String(rawVal).trim() : "Unspecified";
          if (label !== cfValue) return false;
        }
      }
    }
    return true;
  });

  return { jobs: filtered, tagNamesByJob };
}

async function computeJobCogsMap(jobIds: string[]): Promise<{
  cogsByJob: Map<string, number>;
  totalPartsCogs: number;
  pUnitPartsCogs: number;
  fallbackPartsCogs: number;
  materialRows: Array<{
    job_id: string;
    material_id: string | null;
    part_name: string;
    part_number: string;
    quantity: number;
    line_cost: number;
    has_p_unit: boolean;
  }>;
}> {
  const cogsByJob = new Map<string, number>();
  let totalPartsCogs = 0;
  let pUnitPartsCogs = 0;
  let fallbackPartsCogs = 0;
  const materialRows: Array<{
    job_id: string;
    material_id: string | null;
    part_name: string;
    part_number: string;
    quantity: number;
    line_cost: number;
    has_p_unit: boolean;
  }> = [];

  if (jobIds.length === 0) {
    return { cogsByJob, totalPartsCogs: 0, pUnitPartsCogs: 0, fallbackPartsCogs: 0, materialRows };
  }

  const ph = jobIds.map(() => "?").join(",");
  const matUsage = await query<{
    job_id: string;
    material_id: string | null;
    quantity: number;
    jm_unit_cost: number;
    part_unit_id: string | null;
    pu_unit_cost: number | null;
    pu_part_number: string | null;
    m_unit_cost: number | null;
    m_name: string | null;
    m_part_number: string | null;
    m_sku: string | null;
  }>(
    `SELECT jm.job_id, jm.material_id, jm.quantity, COALESCE(jm.unit_cost, 0) AS jm_unit_cost,
       jm.part_unit_id, pu.unit_cost AS pu_unit_cost, pu.part_number AS pu_part_number,
       m.unit_cost AS m_unit_cost, m.name AS m_name, m.part_number AS m_part_number, m.sku AS m_sku
     FROM job_materials jm
     LEFT JOIN part_units pu ON pu.id = jm.part_unit_id
     LEFT JOIN materials m ON m.id = jm.material_id
     WHERE jm.job_id IN (${ph})`,
    jobIds,
  );

  for (const row of matUsage) {
    const hasPUnit = Boolean(row.part_unit_id && row.pu_unit_cost != null);
    const unitCost = hasPUnit
      ? Number(row.pu_unit_cost || 0)
      : Number(row.jm_unit_cost || row.m_unit_cost || 0);
    const qty = Number(row.quantity || 1);
    const lineCost = round2(unitCost * qty);
    totalPartsCogs += lineCost;
    if (hasPUnit) pUnitPartsCogs += lineCost;
    else fallbackPartsCogs += lineCost;
    cogsByJob.set(row.job_id, round2((cogsByJob.get(row.job_id) || 0) + lineCost));
    materialRows.push({
      job_id: row.job_id,
      material_id: row.material_id,
      part_name: row.m_name || row.pu_part_number || "Part",
      part_number: row.pu_part_number || row.m_part_number || row.m_sku || "—",
      quantity: qty,
      line_cost: lineCost,
      has_p_unit: hasPUnit,
    });
  }

  return {
    cogsByJob,
    totalPartsCogs: round2(totalPartsCogs),
    pUnitPartsCogs: round2(pUnitPartsCogs),
    fallbackPartsCogs: round2(fallbackPartsCogs),
    materialRows,
  };
}

function evaluateFirstTimeFix(jobs: RawJobRow[]): { completedCount: number; ftfCount: number; ftfRate: number; ftfByJob: Map<string, boolean> } {
  const completedJobs = jobs.filter((j) => j.status === "completed");
  const ftfByJob = new Map<string, boolean>();
  let ftfCount = 0;

  for (const cj of completedJobs) {
    const startMs = Date.parse(`${cj.scheduled_date}T00:00:00Z`);
    const hasCallback = jobs.some((other) => {
      if (other.id === cj.id || other.status === "cancelled") return false;
      if (cj.asset_id && other.asset_id ? other.asset_id !== cj.asset_id : other.customer_id !== cj.customer_id) {
        return false;
      }
      const otherMs = Date.parse(`${other.scheduled_date}T00:00:00Z`);
      const diffDays = (otherMs - startMs) / 86400000;
      return diffDays > 0 && diffDays <= 30;
    });
    const isFtf = !hasCallback;
    ftfByJob.set(cj.id, isFtf);
    if (isFtf) ftfCount++;
  }

  const ftfRate = completedJobs.length > 0 ? round1((ftfCount / completedJobs.length) * 100) : 100;
  return { completedCount: completedJobs.length, ftfCount, ftfRate, ftfByJob };
}

export interface DonutSegment {
  key: string;
  label: string;
  count: number;
  completed_jobs: number;
  share_pct: number;
  revenue: number;
  parts_cogs: number;
  avg_ticket: number;
  gross_margin_percent: number;
  avg_turnaround_hours: number | null;
  color: string;
  filterable: boolean;
}

function buildDonutSegments(
  jobs: RawJobRow[],
  cogsByJob: Map<string, number>,
  getGroup: (job: RawJobRow, cf: Record<string, unknown>) => { key: string; label: string; preferredColor?: string },
  maxSlices = 7,
): DonutSegment[] {
  const totalJobs = jobs.length;
  const map = new Map<
    string,
    {
      key: string;
      label: string;
      preferredColor?: string;
      count: number;
      completed_jobs: number;
      revenue: number;
      parts_cogs: number;
      turnaroundList: number[];
    }
  >();

  for (const j of jobs) {
    const cf = parseCustomFieldsJson(j.custom_fields);
    const grp = getGroup(j, cf);
    const entry = map.get(grp.key) || {
      key: grp.key,
      label: grp.label,
      preferredColor: grp.preferredColor,
      count: 0,
      completed_jobs: 0,
      revenue: 0,
      parts_cogs: 0,
      turnaroundList: [],
    };
    entry.count += 1;
    if (j.status === "completed") {
      entry.completed_jobs += 1;
      entry.revenue = round2(entry.revenue + Number(j.price || 0));
      const th = computeRepairTurnaroundHours(j);
      if (th !== null) entry.turnaroundList.push(th);
    }
    if (j.status !== "cancelled") {
      entry.parts_cogs = round2(entry.parts_cogs + (cogsByJob.get(j.id) || 0));
    }
    map.set(grp.key, entry);
  }

  const sorted = Array.from(map.values()).sort(
    (a, b) => b.count - a.count || b.revenue - a.revenue || a.label.localeCompare(b.label),
  );

  const finalize = (items: typeof sorted): DonutSegment[] =>
    items.map((item, idx) => {
      const avgTurn =
        item.turnaroundList.length > 0
          ? round1(item.turnaroundList.reduce((a, b) => a + b, 0) / item.turnaroundList.length)
          : null;
      return {
        key: item.key,
        label: item.label,
        count: item.count,
        completed_jobs: item.completed_jobs,
        share_pct: totalJobs > 0 ? round1((item.count / totalJobs) * 100) : 0,
        revenue: item.revenue,
        parts_cogs: item.parts_cogs,
        avg_ticket: item.completed_jobs > 0 ? round2(item.revenue / item.completed_jobs) : 0,
        gross_margin_percent: item.revenue > 0 ? round1(((item.revenue - item.parts_cogs) / item.revenue) * 100) : 0,
        avg_turnaround_hours: avgTurn,
        color:
          item.preferredColor ||
          (item.key === "Unspecified" || item.key === "__other__" ? "#94a3b8" : DONUT_PALETTE[idx % DONUT_PALETTE.length]),
        filterable: item.key !== "__other__",
      };
    });

  if (sorted.length <= maxSlices + 1) {
    return finalize(sorted);
  }

  const head = sorted.slice(0, maxSlices);
  const tail = sorted.slice(maxSlices);
  const combined = {
    key: "__other__",
    label: `Other (${tail.length})`,
    preferredColor: "#94a3b8",
    count: tail.reduce((s, r) => s + r.count, 0),
    completed_jobs: tail.reduce((s, r) => s + r.completed_jobs, 0),
    revenue: round2(tail.reduce((s, r) => s + r.revenue, 0)),
    parts_cogs: round2(tail.reduce((s, r) => s + r.parts_cogs, 0)),
    turnaroundList: tail.flatMap((r) => r.turnaroundList),
  };
  return finalize([...head, combined]);
}

async function computeSummarySnapshot(
  start: string,
  end: string,
  allInvoices: RawInvoiceRow[],
  filterArgs: Omit<AnalyticsFilterParams, "start" | "end" | "granularity">,
) {
  const { jobs } = await fetchFilteredJobs({
    start,
    end,
    ...filterArgs,
  });
  const completedJobs = jobs.filter((j) => j.status === "completed");
  const { ftfRate } = evaluateFirstTimeFix(jobs);

  let totalWrenchMins = 0;
  let totalDriveMins = 0;
  const turnaroundHoursList: number[] = [];
  for (const j of jobs) {
    const actualDrive = diffMinutesIso(j.en_route_at, j.started_at);
    const actualWrench = diffMinutesIso(j.started_at, j.completed_at);
    totalDriveMins += actualDrive ?? Number(j.drive_minutes || 0);
    totalWrenchMins += actualWrench ?? (j.status === "completed" ? Number(j.duration || 0) : 0);
    const th = computeRepairTurnaroundHours(j);
    if (th !== null) turnaroundHoursList.push(th);
  }
  const wrenchRatio =
    totalWrenchMins + totalDriveMins > 0
      ? round1((totalWrenchMins / (totalWrenchMins + totalDriveMins)) * 100)
      : 0;
  const avgRepairTurnaroundHours =
    turnaroundHoursList.length > 0
      ? round1(turnaroundHoursList.reduce((a, b) => a + b, 0) / turnaroundHoursList.length)
      : null;

  const jobIdSet = new Set(jobs.map((j) => j.id));
  const hasFilter = Boolean(
    filterArgs.technicianId ||
      filterArgs.tagId ||
      filterArgs.status ||
      filterArgs.brand ||
      filterArgs.applianceType ||
      filterArgs.dispatchSource ||
      (filterArgs.cfKey && filterArgs.cfValue),
  );
  const scopedInvoices = hasFilter ? allInvoices.filter((inv) => inv.job_id && jobIdSet.has(inv.job_id)) : allInvoices;

  const paidInvoicesInRange = scopedInvoices.filter((i) => {
    if (i.status !== "paid") return false;
    const d = (i.paid_date || i.created_at || "").slice(0, 10);
    return d >= start && d <= end;
  });

  const ticketSource =
    paidInvoicesInRange.length > 0 ? paidInvoicesInRange.map((i) => Number(i.total || 0)) : completedJobs.map((j) => Number(j.price || 0));
  const averageTicketValue =
    ticketSource.length > 0 ? round2(ticketSource.reduce((a, b) => a + b, 0) / ticketSource.length) : 0;
  const totalRevenue = round2(
    paidInvoicesInRange.length > 0
      ? paidInvoicesInRange.reduce((a, b) => a + Number(b.total || 0), 0)
      : completedJobs.reduce((a, b) => a + Number(b.price || 0), 0),
  );

  const activeJobIds = jobs.filter((j) => j.status !== "cancelled").map((j) => j.id);
  const cogs = await computeJobCogsMap(activeJobIds);
  const grossMarginDollars = round2(totalRevenue - cogs.totalPartsCogs);
  const grossMarginPercent = totalRevenue > 0 ? round1((grossMarginDollars / totalRevenue) * 100) : 0;

  return {
    first_time_fix_rate: ftfRate,
    average_ticket_value: averageTicketValue,
    total_revenue: totalRevenue,
    total_parts_cogs: cogs.totalPartsCogs,
    gross_margin_dollars: grossMarginDollars,
    gross_margin_percent: grossMarginPercent,
    total_jobs: jobs.length,
    completed_jobs: completedJobs.length,
    wrench_ratio: wrenchRatio,
    total_wrench_minutes: totalWrenchMins,
    total_drive_minutes: totalDriveMins,
    avg_repair_turnaround_hours: avgRepairTurnaroundHours,
  };
}

export async function computeEnhancedAnalytics(opts: AnalyticsFilterParams) {
  await ensurePartUnitsSchema();
  await ensureCommsSchema();

  const start = opts.start;
  const end = opts.end;
  const technicianId = opts.technicianId?.trim() || undefined;
  const tagId = opts.tagId?.trim() || undefined;
  const statusFilter = opts.status?.trim() || undefined;
  const brandFilter = opts.brand?.trim() || undefined;
  const applianceTypeFilter = opts.applianceType?.trim() || undefined;
  const dispatchSourceFilter = opts.dispatchSource?.trim() || undefined;
  const cfKeyFilter = opts.cfKey?.trim() || undefined;
  const cfValueFilter = opts.cfValue?.trim() || undefined;
  const granularity: "month" | "week" = opts.granularity === "week" ? "week" : "month";

  const hasJobScopedFilter = Boolean(
    technicianId ||
      tagId ||
      statusFilter ||
      brandFilter ||
      applianceTypeFilter ||
      dispatchSourceFilter ||
      (cfKeyFilter && cfValueFilter),
  );

  const [
    { jobs, tagNamesByJob },
    allInvoices,
    targets,
    filterTechnicians,
    filterTags,
    activeJobCustomFields,
  ] = await Promise.all([
    fetchFilteredJobs({
      start,
      end,
      technicianId,
      tagId,
      status: statusFilter,
      brand: brandFilter,
      applianceType: applianceTypeFilter,
      dispatchSource: dispatchSourceFilter,
      cfKey: cfKeyFilter,
      cfValue: cfValueFilter,
    }),
    query<RawInvoiceRow>(
      `SELECT i.id, i.identifier, i.customer_id, i.job_id, i.status, i.total, i.subtotal, i.tax_amount,
         i.due_date, i.paid_date, i.created_at,
         c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone,
         j.technician_id AS job_technician_id
       FROM invoices i
       LEFT JOIN customers c ON c.id = i.customer_id
       LEFT JOIN jobs j ON j.id = i.job_id
       WHERE i.status != 'cancelled' AND COALESCE(j.is_demo, 0) = 0
       ORDER BY i.created_at DESC`,
    ),
    getKpiTargets(),
    query<{ id: string; name: string; color: string }>(
      "SELECT id, name, color FROM technicians WHERE active = 1 ORDER BY name ASC",
    ),
    query<{ id: string; name: string; color: string; allowed_entities_json: string }>(
      "SELECT id, name, color, allowed_entities_json FROM tags WHERE is_active = 1 ORDER BY sort_order ASC, name ASC",
    ),
    getActiveCustomFieldDefinitions("job"),
  ]);

  const activeJobTags = filterTags
    .filter((t) => {
      try {
        const arr = JSON.parse(t.allowed_entities_json || "[]");
        return !Array.isArray(arr) || arr.length === 0 || arr.includes("job");
      } catch {
        return true;
      }
    })
    .map(({ id, name, color }) => ({ id, name, color }));

  const completedJobs = jobs.filter((j) => j.status === "completed");
  const { ftfRate, ftfByJob } = evaluateFirstTimeFix(jobs);

  // Operational SLA / Warranty / Repeat signals across filtered jobs
  const signalMap = await computeOperationalSignalsMap(jobs, {
    maxPartsTurnaroundDays: targets.max_parts_turnaround_days,
  });

  const statusCounts = {
    scheduled: 0,
    confirmed: 0,
    en_route: 0,
    in_progress: 0,
    parts_pending: 0,
    completed: 0,
    cancelled: 0,
  };

  let totalWrenchMins = 0;
  let totalDriveMins = 0;
  let completedWrenchMins = 0;
  const turnaroundHoursList: number[] = [];
  const jobTimeMap = new Map<string, { drive: number; wrench: number }>();

  let slaBreachedCount = 0;
  let slaAttentionCount = 0;
  let warrantyJobsCount = 0;
  let repeatCallbackCount = 0;

  for (const j of jobs) {
    if (j.status in statusCounts) {
      statusCounts[j.status as keyof typeof statusCounts] += 1;
    }
    const actualDrive = diffMinutesIso(j.en_route_at, j.started_at);
    const actualWrench = diffMinutesIso(j.started_at, j.completed_at);
    const d = actualDrive ?? Number(j.drive_minutes || 0);
    const w = actualWrench ?? (j.status === "completed" ? Number(j.duration || 0) : 0);
    totalDriveMins += d;
    totalWrenchMins += w;
    if (j.status === "completed") completedWrenchMins += w;
    jobTimeMap.set(j.id, { drive: d, wrench: w });

    const th = computeRepairTurnaroundHours(j);
    if (th !== null) turnaroundHoursList.push(th);

    const sig = signalMap.get(j.id);
    if (sig) {
      if (sig.sla_warning.level === "overdue") slaBreachedCount += 1;
      if (sig.sla_warning.level !== "on_track") slaAttentionCount += 1;
      if (sig.warranty_status === "active" || sig.warranty_status === "expiring_soon") warrantyJobsCount += 1;
      if (sig.repeat_repair_job) repeatCallbackCount += 1;
    }
  }

  const wrenchRatio =
    totalWrenchMins + totalDriveMins > 0
      ? round1((totalWrenchMins / (totalWrenchMins + totalDriveMins)) * 100)
      : 0;
  const avgRepairTurnaroundHours =
    turnaroundHoursList.length > 0
      ? round1(turnaroundHoursList.reduce((a, b) => a + b, 0) / turnaroundHoursList.length)
      : null;
  const medianRepairTurnaroundHours = computeMedian(turnaroundHoursList);
  const avgWrenchDurationMinutes =
    completedJobs.length > 0 ? Math.round(completedWrenchMins / completedJobs.length) : null;

  const nonCancelledCount = jobs.length - statusCounts.cancelled;
  const slaOnTimeRate =
    nonCancelledCount > 0 ? round1(((nonCancelledCount - slaBreachedCount) / nonCancelledCount) * 100) : 100;
  const repeatCallbackRate = completedJobs.length > 0 ? round1(100 - ftfRate) : 0;

  // COGS across active jobs in range
  const activeJobIds = jobs.filter((j) => j.status !== "cancelled").map((j) => j.id);
  const cogs = await computeJobCogsMap(activeJobIds);
  const jobIdSet = new Set(jobs.map((j) => j.id));

  // Filter invoices to active scoped job set whenever job-level filters are applied
  const scopedInvoices = hasJobScopedFilter
    ? allInvoices.filter((inv) => Boolean(inv.job_id && jobIdSet.has(inv.job_id)))
    : allInvoices;

  const paidInvoicesInRange = scopedInvoices.filter((i) => {
    if (i.status !== "paid") return false;
    const d = (i.paid_date || i.created_at || "").slice(0, 10);
    return d >= start && d <= end;
  });

  const ticketSource =
    paidInvoicesInRange.length > 0
      ? paidInvoicesInRange.map((i) => Number(i.total || 0))
      : completedJobs.map((j) => Number(j.price || 0));
  const averageTicketValue =
    ticketSource.length > 0 ? round2(ticketSource.reduce((a, b) => a + b, 0) / ticketSource.length) : 0;
  const totalRevenue = round2(
    paidInvoicesInRange.length > 0
      ? paidInvoicesInRange.reduce((a, b) => a + Number(b.total || 0), 0)
      : completedJobs.reduce((a, b) => a + Number(b.price || 0), 0),
  );
  const grossMarginDollars = round2(totalRevenue - cogs.totalPartsCogs);
  const grossMarginPercent = totalRevenue > 0 ? round1((grossMarginDollars / totalRevenue) * 100) : 0;

  // Revenue, Invoiced, Parts COGS & Gross Profit by Period
  const periodKeys = enumeratePeriodKeys(start, end, granularity);
  const periodBuckets = new Map<
    string,
    {
      period: string;
      label: string;
      revenue: number;
      invoiced: number;
      parts_cogs: number;
      gross_profit: number;
      margin_percent: number;
      jobs_completed: number;
      avg_ticket: number;
    }
  >();
  for (const key of periodKeys) {
    periodBuckets.set(key, {
      period: key,
      label: formatPeriodLabel(key, granularity),
      revenue: 0,
      invoiced: 0,
      parts_cogs: 0,
      gross_profit: 0,
      margin_percent: 0,
      jobs_completed: 0,
      avg_ticket: 0,
    });
  }

  for (const j of jobs) {
    if (j.status === "cancelled") continue;
    const key = granularity === "month" ? j.scheduled_date.slice(0, 7) : getMondayKey(j.scheduled_date);
    const b = periodBuckets.get(key) || {
      period: key,
      label: formatPeriodLabel(key, granularity),
      revenue: 0,
      invoiced: 0,
      parts_cogs: 0,
      gross_profit: 0,
      margin_percent: 0,
      jobs_completed: 0,
      avg_ticket: 0,
    };
    b.parts_cogs = round2(b.parts_cogs + (cogs.cogsByJob.get(j.id) || 0));
    if (j.status === "completed") {
      b.revenue = round2(b.revenue + Number(j.price || 0));
      b.jobs_completed += 1;
    }
    periodBuckets.set(key, b);
  }

  for (const inv of scopedInvoices) {
    const dateRef = (inv.paid_date || inv.created_at || "").slice(0, 10);
    if (dateRef >= start && dateRef <= end) {
      const key = granularity === "month" ? dateRef.slice(0, 7) : getMondayKey(dateRef);
      const b = periodBuckets.get(key) || {
        period: key,
        label: formatPeriodLabel(key, granularity),
        revenue: 0,
        invoiced: 0,
        parts_cogs: 0,
        gross_profit: 0,
        margin_percent: 0,
        jobs_completed: 0,
        avg_ticket: 0,
      };
      b.invoiced = round2(b.invoiced + Number(inv.total || 0));
      periodBuckets.set(key, b);
    }
  }

  const revenueByPeriod = Array.from(periodBuckets.values())
    .sort((a, b) => a.period.localeCompare(b.period))
    .map((b) => {
      const basis = b.revenue > 0 ? b.revenue : b.invoiced;
      const gp = round2(basis - b.parts_cogs);
      return {
        ...b,
        gross_profit: gp,
        margin_percent: basis > 0 ? round1((gp / basis) * 100) : 0,
        avg_ticket: b.jobs_completed > 0 ? round2(b.revenue / b.jobs_completed) : 0,
      };
    });

  // Prior period snapshot & deltas
  const { prevStart, prevEnd } = computePriorRange(start, end);
  const previousKpis = await computeSummarySnapshot(prevStart, prevEnd, allInvoices, {
    technicianId,
    tagId,
    status: statusFilter,
    brand: brandFilter,
    applianceType: applianceTypeFilter,
    dispatchSource: dispatchSourceFilter,
    cfKey: cfKeyFilter,
    cfValue: cfValueFilter,
  });
  const deltas = {
    previous_start: prevStart,
    previous_end: prevEnd,
    total_revenue_pct: pctChange(totalRevenue, previousKpis.total_revenue),
    average_ticket_pct: pctChange(averageTicketValue, previousKpis.average_ticket_value),
    total_jobs_pct: pctChange(jobs.length, previousKpis.total_jobs),
    completed_jobs_pct: pctChange(completedJobs.length, previousKpis.completed_jobs),
    first_time_fix_pts: round1(ftfRate - previousKpis.first_time_fix_rate),
    gross_margin_pts: round1(grossMarginPercent - previousKpis.gross_margin_percent),
    wrench_ratio_pts: round1(wrenchRatio - previousKpis.wrench_ratio),
    repair_turnaround_hours_delta:
      avgRepairTurnaroundHours !== null && previousKpis.avg_repair_turnaround_hours !== null
        ? round1(avgRepairTurnaroundHours - previousKpis.avg_repair_turnaround_hours)
        : null,
  };

  // 4-Panel Interactive Donut Breakdowns
  const donutBreakdowns = {
    brands: buildDonutSegments(jobs, cogs.cogsByJob, (j, cf) => {
      const b = extractJobBrand(cf, j.asset_manufacturer);
      return { key: b, label: b };
    }),
    appliance_types: buildDonutSegments(jobs, cogs.cogsByJob, (j, cf) => {
      const t = extractJobApplianceType(cf, j.asset_name);
      return { key: t, label: t };
    }),
    dispatch_sources: buildDonutSegments(jobs, cogs.cogsByJob, (j, cf) => {
      const s = extractDispatchSource(cf, j.service_type_name);
      return { key: s, label: s };
    }),
    statuses: buildDonutSegments(
      jobs,
      cogs.cogsByJob,
      (j) => {
        const meta = STATUS_META[j.status] || { label: j.status, color: "#64748b" };
        return { key: j.status, label: meta.label, preferredColor: meta.color };
      },
      10,
    ),
  };

  // Dynamic Custom Field Analyzer
  const analyzableFields = [
    ...activeJobCustomFields
      .filter((f) => f.field_type === "select" || f.field_type === "multiselect" || f.field_type === "checkbox")
      .map((f) => ({
        field_key: f.field_key,
        display_label: f.display_label,
        field_type: f.field_type,
        options: f.options,
      })),
    {
      field_key: "__tags",
      display_label: "Assigned Job Tags",
      field_type: "multiselect" as const,
      options: activeJobTags.map((t) => t.name),
    },
  ];
  const selectedFieldMeta =
    (cfKeyFilter && analyzableFields.find((f) => f.field_key === cfKeyFilter)) || analyzableFields[0] || null;

  let customFieldSegments: DonutSegment[] = [];
  if (selectedFieldMeta) {
    if (selectedFieldMeta.field_key === "__tags") {
      // Multi-tag attribution (each assigned tag increments once per job; share based on total jobs)
      const tagSegMap = new Map<
        string,
        { key: string; label: string; count: number; completed_jobs: number; revenue: number; parts_cogs: number; turnaroundList: number[] }
      >();
      for (const j of jobs) {
        const tNames = tagNamesByJob.get(j.id) || [];
        const keys = tNames.length > 0 ? tNames : ["Untagged"];
        for (const k of keys) {
          const entry = tagSegMap.get(k) || {
            key: k,
            label: k,
            count: 0,
            completed_jobs: 0,
            revenue: 0,
            parts_cogs: 0,
            turnaroundList: [],
          };
          entry.count += 1;
          if (j.status === "completed") {
            entry.completed_jobs += 1;
            entry.revenue = round2(entry.revenue + Number(j.price || 0));
            const th = computeRepairTurnaroundHours(j);
            if (th !== null) entry.turnaroundList.push(th);
          }
          if (j.status !== "cancelled") {
            entry.parts_cogs = round2(entry.parts_cogs + (cogs.cogsByJob.get(j.id) || 0));
          }
          tagSegMap.set(k, entry);
        }
      }
      customFieldSegments = Array.from(tagSegMap.values())
        .sort((a, b) => b.count - a.count || b.revenue - a.revenue)
        .map((e, idx) => ({
          key: e.key,
          label: e.label,
          count: e.count,
          completed_jobs: e.completed_jobs,
          share_pct: jobs.length > 0 ? round1((e.count / jobs.length) * 100) : 0,
          revenue: e.revenue,
          parts_cogs: e.parts_cogs,
          avg_ticket: e.completed_jobs > 0 ? round2(e.revenue / e.completed_jobs) : 0,
          gross_margin_percent: e.revenue > 0 ? round1(((e.revenue - e.parts_cogs) / e.revenue) * 100) : 0,
          avg_turnaround_hours:
            e.turnaroundList.length > 0
              ? round1(e.turnaroundList.reduce((a, b) => a + b, 0) / e.turnaroundList.length)
              : null,
          color: e.key === "Untagged" ? "#94a3b8" : DONUT_PALETTE[idx % DONUT_PALETTE.length],
          filterable: true,
        }));
    } else if (selectedFieldMeta.field_type === "multiselect") {
      const msMap = new Map<
        string,
        { key: string; label: string; count: number; completed_jobs: number; revenue: number; parts_cogs: number; turnaroundList: number[] }
      >();
      for (const j of jobs) {
        const cf = parseCustomFieldsJson(j.custom_fields);
        const raw = cf[selectedFieldMeta.field_key];
        const vals = Array.isArray(raw) ? raw.map((x) => String(x).trim()).filter(Boolean) : [];
        const keys = vals.length > 0 ? vals : ["Unspecified"];
        for (const k of keys) {
          const entry = msMap.get(k) || {
            key: k,
            label: k,
            count: 0,
            completed_jobs: 0,
            revenue: 0,
            parts_cogs: 0,
            turnaroundList: [],
          };
          entry.count += 1;
          if (j.status === "completed") {
            entry.completed_jobs += 1;
            entry.revenue = round2(entry.revenue + Number(j.price || 0));
            const th = computeRepairTurnaroundHours(j);
            if (th !== null) entry.turnaroundList.push(th);
          }
          if (j.status !== "cancelled") {
            entry.parts_cogs = round2(entry.parts_cogs + (cogs.cogsByJob.get(j.id) || 0));
          }
          msMap.set(k, entry);
        }
      }
      customFieldSegments = Array.from(msMap.values())
        .sort((a, b) => b.count - a.count || b.revenue - a.revenue)
        .map((e, idx) => ({
          key: e.key,
          label: e.label,
          count: e.count,
          completed_jobs: e.completed_jobs,
          share_pct: jobs.length > 0 ? round1((e.count / jobs.length) * 100) : 0,
          revenue: e.revenue,
          parts_cogs: e.parts_cogs,
          avg_ticket: e.completed_jobs > 0 ? round2(e.revenue / e.completed_jobs) : 0,
          gross_margin_percent: e.revenue > 0 ? round1(((e.revenue - e.parts_cogs) / e.revenue) * 100) : 0,
          avg_turnaround_hours:
            e.turnaroundList.length > 0
              ? round1(e.turnaroundList.reduce((a, b) => a + b, 0) / e.turnaroundList.length)
              : null,
          color: e.key === "Unspecified" ? "#94a3b8" : DONUT_PALETTE[idx % DONUT_PALETTE.length],
          filterable: true,
        }));
    } else {
      customFieldSegments = buildDonutSegments(
        jobs,
        cogs.cogsByJob,
        (_j, cf) => {
          const raw = cf[selectedFieldMeta.field_key];
          if (selectedFieldMeta.field_type === "checkbox") {
            const label = raw ? "Yes" : "No";
            return { key: label, label, preferredColor: raw ? "#16a34a" : "#94a3b8" };
          }
          const str = raw != null && String(raw).trim() ? String(raw).trim() : "Unspecified";
          return { key: str, label: str };
        },
        12,
      );
    }
  }

  // Technician Performance Scorecard
  const techMap = new Map<
    string,
    {
      technician_id: string;
      technician_name: string;
      color: string;
      total_jobs: number;
      completed_jobs: number;
      ftf_count: number;
      revenue: number;
      parts_cogs: number;
      wrench_minutes: number;
      drive_minutes: number;
      turnaroundList: number[];
    }
  >();

  for (const j of jobs) {
    const tid = j.technician_id || "__unassigned__";
    const entry = techMap.get(tid) || {
      technician_id: tid,
      technician_name: j.technician_name || "Unassigned",
      color: j.technician_color || "#64748b",
      total_jobs: 0,
      completed_jobs: 0,
      ftf_count: 0,
      revenue: 0,
      parts_cogs: 0,
      wrench_minutes: 0,
      drive_minutes: 0,
      turnaroundList: [],
    };
    entry.total_jobs += 1;
    if (j.status === "completed") {
      entry.completed_jobs += 1;
      entry.revenue = round2(entry.revenue + Number(j.price || 0));
      if (ftfByJob.get(j.id)) entry.ftf_count += 1;
      const th = computeRepairTurnaroundHours(j);
      if (th !== null) entry.turnaroundList.push(th);
    }
    if (j.status !== "cancelled") {
      entry.parts_cogs = round2(entry.parts_cogs + (cogs.cogsByJob.get(j.id) || 0));
    }
    const t = jobTimeMap.get(j.id);
    if (t) {
      entry.wrench_minutes += t.wrench;
      entry.drive_minutes += t.drive;
    }
    techMap.set(tid, entry);
  }

  const technicianScorecard = Array.from(techMap.values())
    .map((e) => {
      const gmDollars = round2(e.revenue - e.parts_cogs);
      const gmPct = e.revenue > 0 ? round1((gmDollars / e.revenue) * 100) : 0;
      const totalMins = e.wrench_minutes + e.drive_minutes;
      const avgTurn =
        e.turnaroundList.length > 0
          ? round1(e.turnaroundList.reduce((a, b) => a + b, 0) / e.turnaroundList.length)
          : null;
      return {
        technician_id: e.technician_id,
        technician_name: e.technician_name,
        color: e.color,
        total_jobs: e.total_jobs,
        completed_jobs: e.completed_jobs,
        first_time_fix_rate: e.completed_jobs > 0 ? round1((e.ftf_count / e.completed_jobs) * 100) : 100,
        revenue: e.revenue,
        average_ticket: e.completed_jobs > 0 ? round2(e.revenue / e.completed_jobs) : 0,
        parts_cogs: e.parts_cogs,
        gross_margin_dollars: gmDollars,
        gross_margin_percent: gmPct,
        wrench_minutes: e.wrench_minutes,
        drive_minutes: e.drive_minutes,
        wrench_ratio: totalMins > 0 ? round1((e.wrench_minutes / totalMins) * 100) : 0,
        avg_turnaround_hours: avgTurn,
      };
    })
    .sort((a, b) => b.revenue - a.revenue || b.completed_jobs - a.completed_jobs);

  // Quote-to-Job Conversion Funnel
  const rawQuotes = await query<{
    id: string;
    status: string;
    job_id: string | null;
    approved_option_id: string | null;
    converted_job_id: string | null;
    converted_invoice_id: string | null;
    sent_at: string;
    approved_at: string;
    created_at: string;
  }>(
    `SELECT q.id, q.status, q.job_id, q.approved_option_id, q.converted_job_id, q.converted_invoice_id,
       COALESCE(q.sent_at, '') AS sent_at, COALESCE(q.approved_at, '') AS approved_at, q.created_at
     FROM quotes q
     LEFT JOIN customers c ON c.id = q.customer_id
     LEFT JOIN jobs j ON j.id = COALESCE(q.converted_job_id, q.job_id)
     WHERE substr(q.created_at, 1, 10) >= ? AND substr(q.created_at, 1, 10) <= ?
     ORDER BY q.created_at DESC`,
    [start, end],
  );

  const scopedQuotes = hasJobScopedFilter
    ? rawQuotes.filter((q) => {
        const linkedJobId = q.converted_job_id || q.job_id;
        return Boolean(linkedJobId && jobIdSet.has(linkedJobId));
      })
    : rawQuotes;

  const quoteValueMap = new Map<string, number>();
  if (scopedQuotes.length > 0) {
    const qph = scopedQuotes.map(() => "?").join(",");
    const qOpts = await query<{ id: string; quote_id: string; recommended: number; total: number }>(
      `SELECT id, quote_id, recommended, total FROM quote_options WHERE quote_id IN (${qph})`,
      scopedQuotes.map((q) => q.id),
    );
    const optsByQuote = new Map<string, Array<{ id: string; recommended: number; total: number }>>();
    for (const o of qOpts) {
      const list = optsByQuote.get(o.quote_id) || [];
      list.push(o);
      optsByQuote.set(o.quote_id, list);
    }
    for (const q of scopedQuotes) {
      const list = optsByQuote.get(q.id) || [];
      const approved = q.approved_option_id ? list.find((o) => o.id === q.approved_option_id) : undefined;
      const rec = list.find((o) => Number(o.recommended) === 1);
      const maxOpt = list.reduce((best, o) => (Number(o.total || 0) > Number(best?.total || 0) ? o : best), list[0]);
      quoteValueMap.set(q.id, round2(Number((approved || rec || maxOpt)?.total || 0)));
    }
  }

  const paidInvoiceIdSet = new Set(allInvoices.filter((i) => i.status === "paid").map((i) => i.id));
  let qCreated = 0, qCreatedVal = 0;
  let qSent = 0, qSentVal = 0;
  let qApproved = 0, qApprovedVal = 0;
  let qConverted = 0, qConvertedVal = 0;
  let qPaid = 0, qPaidVal = 0;
  let qDeclined = 0;
  let openPipelineValue = 0;
  const approvalHoursList: number[] = [];

  for (const q of scopedQuotes) {
    const val = quoteValueMap.get(q.id) || 0;
    qCreated++;
    qCreatedVal += val;
    if (q.status === "draft" || q.status === "sent") openPipelineValue += val;
    if (q.status === "declined") qDeclined++;

    const isSent = q.status !== "draft" || Boolean(q.sent_at);
    const isApproved = q.status === "approved" || q.status === "converted" || Boolean(q.approved_at);
    const isConverted = q.status === "converted" || Boolean(q.converted_job_id);
    const isPaid = Boolean(q.converted_invoice_id && paidInvoiceIdSet.has(q.converted_invoice_id));

    if (isSent) { qSent++; qSentVal += val; }
    if (isApproved) { qApproved++; qApprovedVal += val; }
    if (isConverted) { qConverted++; qConvertedVal += val; }
    if (isPaid) { qPaid++; qPaidVal += val; }

    const hrs = diffHoursIso(q.sent_at || q.created_at, q.approved_at);
    if (hrs !== null) approvalHoursList.push(hrs);
  }

  const quoteApprovalRate = qSent > 0 ? round1((qApproved / qSent) * 100) : 0;
  const quoteConversionRate = qCreated > 0 ? round1((qConverted / qCreated) * 100) : 0;
  const avgApprovalHours =
    approvalHoursList.length > 0
      ? round1(approvalHoursList.reduce((a, b) => a + b, 0) / approvalHoursList.length)
      : null;

  const quoteFunnel = {
    stages: [
      { key: "created", label: "Created", count: qCreated, value: round2(qCreatedVal), conversion_pct: qCreated > 0 ? 100 : 0 },
      { key: "sent", label: "Sent to Customer", count: qSent, value: round2(qSentVal), conversion_pct: qCreated > 0 ? round1((qSent / qCreated) * 100) : 0 },
      { key: "approved", label: "Approved", count: qApproved, value: round2(qApprovedVal), conversion_pct: qSent > 0 ? round1((qApproved / qSent) * 100) : 0 },
      { key: "converted", label: "Converted to Job", count: qConverted, value: round2(qConvertedVal), conversion_pct: qApproved > 0 ? round1((qConverted / qApproved) * 100) : 0 },
      { key: "paid", label: "Invoiced & Paid", count: qPaid, value: round2(qPaidVal), conversion_pct: qConverted > 0 ? round1((qPaid / qConverted) * 100) : 0 },
    ],
    total_quotes: qCreated,
    declined_count: qDeclined,
    approval_rate: quoteApprovalRate,
    conversion_rate: quoteConversionRate,
    pipeline_value: round2(openPipelineValue),
    avg_approval_hours: avgApprovalHours,
  };

  // Tag Breakdown & Dispatch Source Breakdown
  const tagMap = new Map<
    string,
    {
      tag_id: string;
      name: string;
      color: string;
      job_count: number;
      completed_jobs: number;
      revenue: number;
      parts_cogs: number;
    }
  >();

  if (jobs.length > 0) {
    const jph = jobs.map(() => "?").join(",");
    const jobTagLinks = await query<{
      entity_id: string;
      tag_id: string;
      tag_name: string;
      tag_color: string;
    }>(
      `SELECT et.entity_id, t.id AS tag_id, t.name AS tag_name, t.color AS tag_color
       FROM entity_tags et
       JOIN tags t ON t.id = et.tag_id
       WHERE et.entity_type = 'job' AND et.entity_id IN (${jph})`,
      jobs.map((j) => j.id),
    );
    const jobLookup = new Map(jobs.map((j) => [j.id, j]));
    for (const link of jobTagLinks) {
      const j = jobLookup.get(link.entity_id);
      if (!j) continue;
      const entry = tagMap.get(link.tag_id) || {
        tag_id: link.tag_id,
        name: link.tag_name,
        color: link.tag_color || "#2563eb",
        job_count: 0,
        completed_jobs: 0,
        revenue: 0,
        parts_cogs: 0,
      };
      entry.job_count += 1;
      if (j.status === "completed") {
        entry.completed_jobs += 1;
        entry.revenue = round2(entry.revenue + Number(j.price || 0));
      }
      if (j.status !== "cancelled") {
        entry.parts_cogs = round2(entry.parts_cogs + (cogs.cogsByJob.get(j.id) || 0));
      }
      tagMap.set(link.tag_id, entry);
    }
  }

  const totalCompletedJobRev = completedJobs.reduce((a, j) => a + Number(j.price || 0), 0);
  const tagBreakdown = Array.from(tagMap.values())
    .map((e) => ({
      ...e,
      average_ticket: e.completed_jobs > 0 ? round2(e.revenue / e.completed_jobs) : 0,
      gross_margin_percent: e.revenue > 0 ? round1(((e.revenue - e.parts_cogs) / e.revenue) * 100) : 0,
      revenue_share: totalCompletedJobRev > 0 ? round1((e.revenue / totalCompletedJobRev) * 100) : 0,
    }))
    .sort((a, b) => b.revenue - a.revenue || b.job_count - a.job_count);

  const sourceMap = new Map<
    string,
    {
      source: string;
      job_count: number;
      completed_jobs: number;
      revenue: number;
      parts_cogs: number;
    }
  >();
  for (const j of jobs) {
    const cf = parseCustomFieldsJson(j.custom_fields);
    const src = extractDispatchSource(cf, j.service_type_name);
    const entry = sourceMap.get(src) || {
      source: src,
      job_count: 0,
      completed_jobs: 0,
      revenue: 0,
      parts_cogs: 0,
    };
    entry.job_count += 1;
    if (j.status === "completed") {
      entry.completed_jobs += 1;
      entry.revenue = round2(entry.revenue + Number(j.price || 0));
    }
    if (j.status !== "cancelled") {
      entry.parts_cogs = round2(entry.parts_cogs + (cogs.cogsByJob.get(j.id) || 0));
    }
    sourceMap.set(src, entry);
  }

  const sourceBreakdown = Array.from(sourceMap.values())
    .map((e) => ({
      ...e,
      average_ticket: e.completed_jobs > 0 ? round2(e.revenue / e.completed_jobs) : 0,
      gross_margin_percent: e.revenue > 0 ? round1(((e.revenue - e.parts_cogs) / e.revenue) * 100) : 0,
      revenue_share: totalCompletedJobRev > 0 ? round1((e.revenue / totalCompletedJobRev) * 100) : 0,
    }))
    .sort((a, b) => b.revenue - a.revenue || b.job_count - a.job_count);

  // Parts Margin & Parts-Hold Turnaround Economics
  let quotedPartsBilled = 0;
  if (activeJobIds.length > 0) {
    const ph = activeJobIds.map(() => "?").join(",");
    const qPartsRow = await get<{ billed: number }>(
      `SELECT COALESCE(SUM(qoi.total), 0) AS billed
       FROM quotes q
       JOIN quote_option_items qoi ON qoi.option_id = q.approved_option_id
       WHERE (q.converted_job_id IN (${ph}) OR q.job_id IN (${ph}))
         AND q.status IN ('approved', 'converted')
         AND (qoi.material_id IS NOT NULL OR qoi.part_unit_id IS NOT NULL)`,
      [...activeJobIds, ...activeJobIds],
    );
    quotedPartsBilled = round2(Number(qPartsRow?.billed || 0));
  }

  let partsBilledRevenue = quotedPartsBilled;
  let billedSource: "quoted" | "pricebook" | "none" = quotedPartsBilled > 0 ? "quoted" : "none";
  if (partsBilledRevenue === 0 && cogs.materialRows.length > 0) {
    const matIds = Array.from(new Set(cogs.materialRows.map((r) => r.material_id).filter(Boolean) as string[]));
    if (matIds.length > 0) {
      const mph = matIds.map(() => "?").join(",");
      const pbRows = await query<{ material_id: string; retail_price: number }>(
        `SELECT pip.material_id, MAX(pi.retail_price) AS retail_price
         FROM pricebook_item_parts pip
         JOIN pricebook_items pi ON pi.id = pip.pricebook_item_id
         WHERE pip.material_id IN (${mph}) AND pi.active = 1
         GROUP BY pip.material_id`,
        matIds,
      );
      const retailMap = new Map(pbRows.map((r) => [r.material_id, Number(r.retail_price || 0)]));
      let est = 0;
      for (const mr of cogs.materialRows) {
        const retail = mr.material_id ? retailMap.get(mr.material_id) : undefined;
        est += retail && retail > 0 ? retail * mr.quantity : mr.line_cost * 1.45;
      }
      partsBilledRevenue = round2(est);
      billedSource = "pricebook";
    }
  }

  const partsMarginDollars = round2(partsBilledRevenue - cogs.totalPartsCogs);
  const partsMarginPercent = partsBilledRevenue > 0 ? round1((partsMarginDollars / partsBilledRevenue) * 100) : 0;
  const partsPctOfRevenue = totalRevenue > 0 ? round1((cogs.totalPartsCogs / totalRevenue) * 100) : 0;

  // Parts Orders Turnaround & Open Aging
  const rawPartsOrders = await query<{
    id: string;
    job_id: string;
    status: string;
    part_name: string;
    part_number: string;
    quantity: number;
    requested_at: string;
    ordered_at: string;
    received_at: string;
  }>(
    `SELECT id, job_id, status, part_name, part_number, quantity,
       COALESCE(requested_at, '') AS requested_at,
       COALESCE(ordered_at, '') AS ordered_at,
       COALESCE(received_at, '') AS received_at
     FROM parts_orders
     WHERE status != 'cancelled'
     ORDER BY requested_at DESC`,
  );

  const scopedOrders = hasJobScopedFilter ? rawPartsOrders.filter((o) => jobIdSet.has(o.job_id)) : rawPartsOrders;
  const nowMs = Date.now();
  const turnaroundDaysList: number[] = [];
  const openAgeDaysList: number[] = [];
  let openOrdersCount = 0;
  let receivedOrdersCount = 0;

  for (const ord of scopedOrders) {
    const reqDate = ord.requested_at.slice(0, 10);
    if (ord.status === "requested" || ord.status === "ordered") {
      openOrdersCount++;
      const reqMs = parseFlexibleIsoMs(ord.requested_at);
      if (reqMs !== null) openAgeDaysList.push(Math.max(0, (nowMs - reqMs) / 86400000));
    } else if (ord.status === "received" && (!reqDate || (reqDate >= start && reqDate <= end))) {
      receivedOrdersCount++;
      const hrs = diffHoursIso(ord.requested_at, ord.received_at);
      if (hrs !== null) turnaroundDaysList.push(hrs / 24);
    }
  }

  const avgTurnaroundDays =
    turnaroundDaysList.length > 0
      ? round1(turnaroundDaysList.reduce((a, b) => a + b, 0) / turnaroundDaysList.length)
      : null;
  const avgOpenAgeDays =
    openAgeDaysList.length > 0
      ? round1(openAgeDaysList.reduce((a, b) => a + b, 0) / openAgeDaysList.length)
      : null;

  // Top parts used
  const topPartsMap = new Map<
    string,
    { key: string; name: string; part_number: string; qty_used: number; total_cogs: number; job_ids: Set<string> }
  >();
  for (const mr of cogs.materialRows) {
    const k = mr.part_number !== "—" ? mr.part_number : mr.part_name;
    const entry = topPartsMap.get(k) || {
      key: k,
      name: mr.part_name,
      part_number: mr.part_number,
      qty_used: 0,
      total_cogs: 0,
      job_ids: new Set<string>(),
    };
    entry.qty_used = round2(entry.qty_used + mr.quantity);
    entry.total_cogs = round2(entry.total_cogs + mr.line_cost);
    entry.job_ids.add(mr.job_id);
    topPartsMap.set(k, entry);
  }
  const topParts = Array.from(topPartsMap.values())
    .map((p) => ({
      name: p.name,
      part_number: p.part_number,
      qty_used: p.qty_used,
      total_cogs: p.total_cogs,
      jobs_count: p.job_ids.size,
    }))
    .sort((a, b) => b.total_cogs - a.total_cogs || b.qty_used - a.qty_used)
    .slice(0, 6);

  const partsPendingCount = statusCounts.parts_pending;

  // Aging Unpaid Invoices + Last Reminder Timestamp
  const agingBuckets = [
    { key: "current", label: "Current / Not Yet Due", count: 0, total: 0 },
    { key: "1_30", label: "1–30 Days Overdue", count: 0, total: 0 },
    { key: "31_60", label: "31–60 Days Overdue", count: 0, total: 0 },
    { key: "61_90", label: "61–90 Days Overdue", count: 0, total: 0 },
    { key: "90_plus", label: "90+ Days Overdue", count: 0, total: 0 },
  ];

  const unpaidInvoices = scopedInvoices.filter(
    (i) => i.status === "sent" || i.status === "partial" || i.status === "overdue" || i.status === "draft",
  );

  const paidByInv = new Map<string, number>();
  if (unpaidInvoices.length > 0) {
    const iph = unpaidInvoices.map(() => "?").join(",");
    const payRows = await query<{ invoice_id: string; paid_cents: number }>(
      `SELECT invoice_id, COALESCE(SUM(amount_cents), 0) AS paid_cents
       FROM ticket_payments
       WHERE invoice_id IN (${iph}) AND status = 'succeeded' AND COALESCE(is_demo, 0) = 0
       GROUP BY invoice_id`,
      unpaidInvoices.map((i) => i.id),
    );
    for (const r of payRows) paidByInv.set(r.invoice_id, round2(Number(r.paid_cents || 0) / 100));
  }

  const reminderRows = await query<{
    customer_id: string;
    job_id: string | null;
    subject: string;
    created_at: string;
  }>(
    `SELECT customer_id, job_id, subject, created_at
     FROM outbound_messages
     WHERE template_key = 'payment_reminder'
     ORDER BY created_at DESC
     LIMIT 200`,
  );

  const unpaidDetails = [];
  let totalUnpaidBalance = 0;

  for (const inv of unpaidInvoices) {
    const dueRef = inv.due_date || inv.created_at.slice(0, 10);
    const dueMs = Date.parse(`${dueRef}T00:00:00Z`);
    const daysPastDue = Number.isNaN(dueMs) ? 0 : Math.floor((nowMs - dueMs) / 86400000);
    const amountPaid = paidByInv.get(inv.id) || 0;
    const balanceDue = Math.max(0, round2(Number(inv.total || 0) - amountPaid));
    totalUnpaidBalance += balanceDue;

    const bucketIdx =
      daysPastDue <= 0 ? 0 : daysPastDue <= 30 ? 1 : daysPastDue <= 60 ? 2 : daysPastDue <= 90 ? 3 : 4;
    agingBuckets[bucketIdx].count += 1;
    agingBuckets[bucketIdx].total = round2(agingBuckets[bucketIdx].total + balanceDue);

    const lastReminder = reminderRows.find(
      (r) =>
        (r.subject && r.subject.includes(inv.identifier)) ||
        (inv.job_id && r.job_id === inv.job_id) ||
        (!inv.job_id && r.customer_id === inv.customer_id),
    );

    unpaidDetails.push({
      id: inv.id,
      identifier: inv.identifier,
      job_id: inv.job_id,
      customer_id: inv.customer_id,
      status: inv.status,
      total: round2(Number(inv.total || 0)),
      amount_paid: amountPaid,
      balance_due: balanceDue,
      due_date: inv.due_date || inv.created_at.slice(0, 10),
      created_at: inv.created_at,
      customer_name: inv.customer_name,
      customer_email: inv.customer_email,
      customer_phone: inv.customer_phone,
      days_past_due: Math.max(0, daysPastDue),
      bucket_key: agingBuckets[bucketIdx].key,
      bucket: agingBuckets[bucketIdx].label,
      last_reminded_at: lastReminder?.created_at || null,
    });
  }

  return {
    start,
    end,
    granularity,
    filters: {
      technician_id: technicianId || null,
      tag_id: tagId || null,
      status: statusFilter || null,
      brand: brandFilter || null,
      appliance_type: applianceTypeFilter || null,
      dispatch_source: dispatchSourceFilter || null,
      cf_key: cfKeyFilter || null,
      cf_value: cfValueFilter || null,
    },
    kpis: {
      first_time_fix_rate: ftfRate,
      average_ticket_value: averageTicketValue,
      total_revenue: totalRevenue,
      total_parts_cogs: cogs.totalPartsCogs,
      p_unit_parts_cogs: cogs.pUnitPartsCogs,
      fallback_parts_cogs: cogs.fallbackPartsCogs,
      gross_margin_dollars: grossMarginDollars,
      gross_margin_percent: grossMarginPercent,
      total_jobs: jobs.length,
      completed_jobs: completedJobs.length,
      parts_pending_jobs: partsPendingCount,
      open_parts_orders: openOrdersCount,
      total_wrench_minutes: totalWrenchMins,
      total_drive_minutes: totalDriveMins,
      wrench_ratio: wrenchRatio,
      unpaid_total: round2(totalUnpaidBalance),
      avg_repair_turnaround_hours: avgRepairTurnaroundHours,
      median_repair_turnaround_hours: medianRepairTurnaroundHours,
      avg_wrench_duration_minutes: avgWrenchDurationMinutes,
      status_counts: statusCounts,
      sla_breached_count: slaBreachedCount,
      sla_attention_count: slaAttentionCount,
      sla_on_time_rate: slaOnTimeRate,
      warranty_jobs_count: warrantyJobsCount,
      repeat_callback_count: repeatCallbackCount,
      repeat_callback_rate: repeatCallbackRate,
    },
    previous_kpis: previousKpis,
    deltas,
    targets,
    revenue_by_period: revenueByPeriod,
    donut_breakdowns: donutBreakdowns,
    custom_field_analytics: {
      available_fields: analyzableFields,
      selected_field_key: selectedFieldMeta?.field_key || null,
      selected_field_label: selectedFieldMeta?.display_label || null,
      selected_field_type: selectedFieldMeta?.field_type || null,
      total_jobs: jobs.length,
      segments: customFieldSegments,
    },
    technician_scorecard: technicianScorecard,
    quote_funnel: quoteFunnel,
    tag_breakdown: tagBreakdown,
    source_breakdown: sourceBreakdown,
    parts_economics: {
      parts_billed_revenue: partsBilledRevenue,
      billed_source: billedSource,
      total_parts_cogs: cogs.totalPartsCogs,
      p_unit_parts_cogs: cogs.pUnitPartsCogs,
      fallback_parts_cogs: cogs.fallbackPartsCogs,
      parts_margin_dollars: partsMarginDollars,
      parts_margin_percent: partsMarginPercent,
      parts_pct_of_revenue: partsPctOfRevenue,
      avg_turnaround_days: avgTurnaroundDays,
      open_orders_count: openOrdersCount,
      received_orders_count: receivedOrdersCount,
      avg_open_age_days: avgOpenAgeDays,
      parts_pending_jobs: partsPendingCount,
      top_parts: topParts,
    },
    aging_buckets: agingBuckets,
    unpaid_invoices: unpaidDetails.slice(0, 50),
    filter_options: {
      technicians: filterTechnicians,
      tags: activeJobTags,
    },
    jobs: jobs.map((j) => {
      const c = cogs.cogsByJob.get(j.id) || 0;
      const t = jobTimeMap.get(j.id) || { drive: 0, wrench: 0 };
      const cf = parseCustomFieldsJson(j.custom_fields);
      return {
        ...j,
        brand: extractJobBrand(cf, j.asset_manufacturer),
        appliance_type: extractJobApplianceType(cf, j.asset_name),
        dispatch_source: extractDispatchSource(cf, j.service_type_name),
        repair_turnaround_hours: computeRepairTurnaroundHours(j),
        parts_cogs: c,
        gross_margin: round2(Number(j.price || 0) - c),
        computed_drive_minutes: t.drive,
        computed_wrench_minutes: t.wrench,
      };
    }),
  };
}
