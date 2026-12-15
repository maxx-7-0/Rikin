import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  ArrowUpDown,
  Download,
  ExternalLink,
  Printer,
  RotateCcw,
  Send,
  Target,
  X,
} from "lucide-preact";
import { api, getAuthToken } from "../api";
import { useApp } from "../context";
import { BrandLogo } from "./brand-logo";
import {
  CustomFieldAnalyzerCard,
  DonutBreakdownCard,
  fmtTurnaroundDuration,
  KpiTargetsModal,
  QuoteFunnelChart,
  RevenueProfitChart,
  type CustomFieldAnalyticsData,
  type DonutBreakdownsData,
  type KpiTargets,
  type QuoteFunnelData,
  type RevenuePeriodRow,
} from "./analytics-charts";

type DatePreset = "7d" | "30d" | "mtd" | "qtd" | "6m" | "ytd" | "custom";
type TechSortKey =
  | "revenue"
  | "completed_jobs"
  | "first_time_fix_rate"
  | "average_ticket"
  | "gross_margin_percent"
  | "wrench_ratio";

interface TechnicianScoreRow {
  technician_id: string;
  technician_name: string;
  color: string;
  total_jobs: number;
  completed_jobs: number;
  first_time_fix_rate: number;
  revenue: number;
  average_ticket: number;
  parts_cogs: number;
  gross_margin_dollars: number;
  gross_margin_percent: number;
  wrench_minutes: number;
  drive_minutes: number;
  wrench_ratio: number;
  avg_turnaround_hours: number | null;
}

interface TagBreakdownRow {
  tag_id: string;
  name: string;
  color: string;
  job_count: number;
  completed_jobs: number;
  revenue: number;
  average_ticket: number;
  parts_cogs: number;
  gross_margin_percent: number;
  revenue_share: number;
}

interface SourceBreakdownRow {
  source: string;
  job_count: number;
  completed_jobs: number;
  revenue: number;
  average_ticket: number;
  parts_cogs: number;
  gross_margin_percent: number;
  revenue_share: number;
}

interface PartsEconomicsData {
  parts_billed_revenue: number;
  billed_source: "quoted" | "pricebook" | "none";
  total_parts_cogs: number;
  p_unit_parts_cogs: number;
  fallback_parts_cogs: number;
  parts_margin_dollars: number;
  parts_margin_percent: number;
  parts_pct_of_revenue: number;
  avg_turnaround_days: number | null;
  open_orders_count: number;
  received_orders_count: number;
  avg_open_age_days: number | null;
  parts_pending_jobs: number;
  top_parts: Array<{
    name: string;
    part_number: string;
    qty_used: number;
    total_cogs: number;
    jobs_count: number;
  }>;
}

interface UnpaidInvoiceRow {
  id: string;
  identifier: string;
  job_id: string | null;
  customer_id: string;
  status: string;
  total: number;
  amount_paid: number;
  balance_due: number;
  due_date: string;
  customer_name: string | null;
  days_past_due: number;
  bucket_key: string;
  bucket: string;
  last_reminded_at: string | null;
}

interface AnalyticsResponse {
  start: string;
  end: string;
  granularity: "month" | "week";
  filters: {
    technician_id: string | null;
    tag_id: string | null;
    status: string | null;
    brand: string | null;
    appliance_type: string | null;
    dispatch_source: string | null;
    cf_key: string | null;
    cf_value: string | null;
  };
  kpis: {
    first_time_fix_rate: number;
    average_ticket_value: number;
    total_revenue: number;
    total_jobs: number;
    completed_jobs: number;
    parts_pending_jobs: number;
    open_parts_orders: number;
    total_wrench_minutes: number;
    total_drive_minutes: number;
    wrench_ratio: number;
    unpaid_total: number;
    total_parts_cogs: number;
    p_unit_parts_cogs: number;
    fallback_parts_cogs: number;
    gross_margin_dollars: number;
    gross_margin_percent: number;
    avg_repair_turnaround_hours: number | null;
    median_repair_turnaround_hours: number | null;
    avg_wrench_duration_minutes: number | null;
    status_counts: {
      scheduled: number;
      confirmed: number;
      en_route: number;
      in_progress: number;
      parts_pending: number;
      completed: number;
      cancelled: number;
    };
    sla_breached_count: number;
    sla_attention_count: number;
    sla_on_time_rate: number;
    warranty_jobs_count: number;
    repeat_callback_count: number;
    repeat_callback_rate: number;
  };
  deltas: {
    previous_start: string;
    previous_end: string;
    total_revenue_pct: number | null;
    average_ticket_pct: number | null;
    total_jobs_pct: number | null;
    completed_jobs_pct: number | null;
    first_time_fix_pts: number;
    gross_margin_pts: number;
    wrench_ratio_pts: number;
    repair_turnaround_hours_delta: number | null;
  };
  targets: KpiTargets;
  revenue_by_period: RevenuePeriodRow[];
  donut_breakdowns: DonutBreakdownsData;
  custom_field_analytics: CustomFieldAnalyticsData;
  technician_scorecard: TechnicianScoreRow[];
  quote_funnel: QuoteFunnelData;
  tag_breakdown: TagBreakdownRow[];
  source_breakdown: SourceBreakdownRow[];
  parts_economics: PartsEconomicsData;
  aging_buckets: Array<{
    key: string;
    label: string;
    count: number;
    total: number;
  }>;
  unpaid_invoices: UnpaidInvoiceRow[];
  filter_options: {
    technicians: Array<{ id: string; name: string; color: string }>;
    tags: Array<{ id: string; name: string; color: string }>;
  };
}

function isoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function computePresetDates(preset: Exclude<DatePreset, "custom">): { start: string; end: string; granularity: "month" | "week" } {
  const now = new Date();
  const end = isoDate(now);
  if (preset === "7d") {
    const s = new Date(now);
    s.setDate(s.getDate() - 6);
    return { start: isoDate(s), end, granularity: "week" };
  }
  if (preset === "30d") {
    const s = new Date(now);
    s.setDate(s.getDate() - 29);
    return { start: isoDate(s), end, granularity: "week" };
  }
  if (preset === "mtd") {
    const s = new Date(now.getFullYear(), now.getMonth(), 1);
    return { start: isoDate(s), end, granularity: "week" };
  }
  if (preset === "qtd") {
    const qStartMonth = Math.floor(now.getMonth() / 3) * 3;
    const s = new Date(now.getFullYear(), qStartMonth, 1);
    return { start: isoDate(s), end, granularity: "month" };
  }
  if (preset === "ytd") {
    const s = new Date(now.getFullYear(), 0, 1);
    return { start: isoDate(s), end, granularity: "month" };
  }
  const s = new Date(now.getFullYear(), now.getMonth() - 5, 1);
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  return { start: isoDate(s), end: isoDate(endOfMonth), granularity: "month" };
}

function fmtHours(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function fmtCurrency(n: number, cur: string): string {
  return `${cur}${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDelta(val: number | null | undefined, unit: "%" | " pts"): { text: string; tone: "pos" | "neg" | "neutral" } {
  if (val == null || Number.isNaN(val)) return { text: "No prior data", tone: "neutral" };
  if (val === 0) return { text: `0.0${unit} vs prior`, tone: "neutral" };
  const sign = val > 0 ? "+" : "";
  return {
    text: `${sign}${val.toFixed(1)}${unit} vs prior`,
    tone: val > 0 ? "pos" : "neg",
  };
}

function fmtTurnaroundDelta(deltaHours: number | null | undefined): { text: string; tone: "pos" | "neg" | "neutral" } {
  if (deltaHours == null || Number.isNaN(deltaHours)) return { text: "No prior data", tone: "neutral" };
  if (Math.abs(deltaHours) < 0.05) return { text: "Same as prior", tone: "neutral" };
  const sign = deltaHours > 0 ? "+" : "-";
  return {
    text: `${sign}${fmtTurnaroundDuration(Math.abs(deltaHours))} vs prior`,
    tone: deltaHours < 0 ? "pos" : "neg",
  };
}

function evalTargetHigher(actual: number, target: number, watchBand: number): { label: string; tone: "pos" | "warn" | "neg" } {
  if (actual >= target) return { label: "On track", tone: "pos" };
  if (actual >= target - watchBand) return { label: "Watch", tone: "warn" };
  return { label: "Below target", tone: "neg" };
}

function evalTargetLower(actual: number | null, maxTarget: number): { label: string; tone: "pos" | "warn" | "neg" | "neutral" } {
  if (actual === null) return { label: "No data", tone: "neutral" };
  if (actual <= maxTarget) return { label: "On track", tone: "pos" };
  if (actual <= maxTarget * 1.35) return { label: "Watch", tone: "warn" };
  return { label: "Over target", tone: "neg" };
}

function fmtShortDateTime(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso.includes("T") ? iso : iso.replace(" ", "T") + "Z");
  if (Number.isNaN(ms)) return iso.slice(0, 10);
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

const PRESETS: Array<{ key: Exclude<DatePreset, "custom">; label: string }> = [
  { key: "7d", label: "7D" },
  { key: "30d", label: "30D" },
  { key: "mtd", label: "MTD" },
  { key: "qtd", label: "QTD" },
  { key: "6m", label: "6M" },
  { key: "ytd", label: "YTD" },
];

export function AnalyticsView() {
  const {
    navigate,
    hasPermission,
    setError,
    workspace,
    authStatus,
    openAdminPinModal,
    setJobsTagFilter,
  } = useApp();

  const cur = workspace?.currency_symbol || "$";
  const initialRange = useMemo(() => computePresetDates("6m"), []);

  const [preset, setPreset] = useState<DatePreset>("6m");
  const [start, setStart] = useState(initialRange.start);
  const [end, setEnd] = useState(initialRange.end);
  const [granularity, setGranularity] = useState<"month" | "week">(initialRange.granularity);
  const [technicianId, setTechnicianId] = useState<string>("");
  const [tagId, setTagId] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [brandFilter, setBrandFilter] = useState<string>("");
  const [applianceTypeFilter, setApplianceTypeFilter] = useState<string>("");
  const [dispatchSourceFilter, setDispatchSourceFilter] = useState<string>("");
  const [cfKey, setCfKey] = useState<string>("");
  const [cfValue, setCfValue] = useState<string>("");
  const [selectedAgingBucket, setSelectedAgingBucket] = useState<string>("");
  const [breakdownMode, setBreakdownMode] = useState<"tags" | "sources">("tags");
  const [techSortKey, setTechSortKey] = useState<TechSortKey>("revenue");
  const [techSortDir, setTechSortDir] = useState<"desc" | "asc">("desc");

  const [data, setData] = useState<AnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [targetsModalOpen, setTargetsModalOpen] = useState(false);
  const [remindingId, setRemindingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reqSeqRef = useRef(0);

  const buildFilterQueryParams = (includeGranularity = true) => {
    const params = new URLSearchParams({ start, end });
    if (includeGranularity) params.set("granularity", granularity);
    if (technicianId) params.set("technician_id", technicianId);
    if (tagId) params.set("tag_id", tagId);
    if (statusFilter) params.set("status", statusFilter);
    if (brandFilter) params.set("brand", brandFilter);
    if (applianceTypeFilter) params.set("appliance_type", applianceTypeFilter);
    if (dispatchSourceFilter) params.set("dispatch_source", dispatchSourceFilter);
    if (cfKey) params.set("cf_key", cfKey);
    if (cfValue) params.set("cf_value", cfValue);
    return params;
  };

  const loadAnalytics = async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const params = buildFilterQueryParams(true);
      const res = await api<AnalyticsResponse>("GET", `/api/analytics?${params.toString()}`);
      if (seq === reqSeqRef.current) {
        setData(res);
      }
    } catch (err) {
      if (seq === reqSeqRef.current) {
        setError((err as Error).message);
        setData(null);
      }
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    void loadAnalytics();
  }, [
    start,
    end,
    granularity,
    technicianId,
    tagId,
    statusFilter,
    brandFilter,
    applianceTypeFilter,
    dispatchSourceFilter,
    cfKey,
    cfValue,
  ]);

  const applyPreset = (key: Exclude<DatePreset, "custom">) => {
    const next = computePresetDates(key);
    setPreset(key);
    setStart(next.start);
    setEnd(next.end);
    setGranularity(next.granularity);
  };

  const resetAllFilters = () => {
    const next = computePresetDates("6m");
    setPreset("6m");
    setStart(next.start);
    setEnd(next.end);
    setGranularity(next.granularity);
    setTechnicianId("");
    setTagId("");
    setStatusFilter("");
    setBrandFilter("");
    setApplianceTypeFilter("");
    setDispatchSourceFilter("");
    setCfValue("");
    setSelectedAgingBucket("");
  };

  const handleExportCsv = async () => {
    setExporting(true);
    try {
      const token = getAuthToken();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const params = buildFilterQueryParams(false);
      const res = await fetch(`/api/analytics/export.csv?${params.toString()}`, {
        headers,
        credentials: "include",
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `openfieldservice-kpi-${start}-to-${end}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setExporting(false);
    }
  };

  const handleSaveTargets = async (next: KpiTargets) => {
    const res = await api<{ ok: boolean; targets: KpiTargets }>("PUT", "/api/analytics/targets", next);
    setData((prev) => (prev ? { ...prev, targets: res.targets } : prev));
    setNotice("KPI targets updated.");
  };

  const handleSendReminder = async (inv: UnpaidInvoiceRow) => {
    setRemindingId(inv.id);
    setNotice(null);
    try {
      const res = await api<{ ok: boolean; reminded_at: string }>("POST", `/api/invoices/${inv.id}/remind`, {});
      setData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          unpaid_invoices: prev.unpaid_invoices.map((row) =>
            row.id === inv.id ? { ...row, last_reminded_at: res.reminded_at } : row,
          ),
        };
      });
      setNotice(`Payment reminder sent for ${inv.identifier} (${inv.customer_name || "Customer"}).`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRemindingId(null);
    }
  };

  const handleTechSort = (key: TechSortKey) => {
    if (techSortKey === key) {
      setTechSortDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setTechSortKey(key);
      setTechSortDir("desc");
    }
  };

  const sortedTechnicians = useMemo(() => {
    const list = [...(data?.technician_scorecard || [])];
    const dir = techSortDir === "desc" ? -1 : 1;
    list.sort((a, b) => (a[techSortKey] - b[techSortKey]) * dir);
    return list;
  }, [data?.technician_scorecard, techSortKey, techSortDir]);

  const filteredUnpaidInvoices = useMemo(() => {
    const list = data?.unpaid_invoices || [];
    if (!selectedAgingBucket) return list;
    return list.filter((inv) => inv.bucket_key === selectedAgingBucket);
  }, [data?.unpaid_invoices, selectedAgingBucket]);

  const k = data?.kpis;
  const d = data?.deltas;
  const t = data?.targets;
  const pe = data?.parts_economics;

  const isAdmin = Boolean(authStatus?.user?.isSystemAdmin || hasPermission("tab.settings"));
  const adminUnlocked = Boolean(authStatus?.adminUnlocked);
  const canRemind = hasPermission("action.comms.send_customer");
  const hasActiveFilters = Boolean(
    technicianId ||
      tagId ||
      statusFilter ||
      brandFilter ||
      applianceTypeFilter ||
      dispatchSourceFilter ||
      cfValue ||
      selectedAgingBucket,
  );

  const selectedTechName = useMemo(() => {
    if (!technicianId) return "";
    if (technicianId === "__unassigned__") return "Unassigned";
    return data?.filter_options.technicians.find((x) => x.id === technicianId)?.name || "Selected Tech";
  }, [technicianId, data?.filter_options.technicians]);

  const selectedTagName = useMemo(() => {
    if (!tagId) return "";
    return data?.filter_options.tags.find((x) => x.id === tagId)?.name || "Selected Tag";
  }, [tagId, data?.filter_options.tags]);

  const selectedBucketLabel = useMemo(() => {
    if (!selectedAgingBucket) return "";
    return data?.aging_buckets.find((b) => b.key === selectedAgingBucket)?.label || "";
  }, [selectedAgingBucket, data?.aging_buckets]);

  const overdueTotal = useMemo(() => {
    if (!data) return 0;
    return data.aging_buckets
      .filter((b) => b.key !== "current")
      .reduce((acc, b) => acc + Number(b.total || 0), 0);
  }, [data]);

  const totalFieldMins = (k?.total_wrench_minutes || 0) + (k?.total_drive_minutes || 0);
  const wrenchPct = totalFieldMins > 0 ? Math.round(((k?.total_wrench_minutes || 0) / totalFieldMins) * 100) : 0;
  const drivePct = totalFieldMins > 0 ? 100 - wrenchPct : 0;

  const activeJobsCount = k
    ? k.status_counts.scheduled + k.status_counts.confirmed + k.status_counts.en_route + k.status_counts.in_progress
    : 0;

  return (
    <div class="page kpi-page">
      {/* Print-only executive header */}
      <div class="kpi-print-header">
        <div class="doc-brand-row">
          <BrandLogo branding={workspace} variant="document" forceLightSurface />
          <div>
            <h1>{workspace?.company_name || "OpenFieldService"} — Executive KPI Report</h1>
            <p>
              Period: {start} to {end}
              {selectedTechName ? ` · Technician: ${selectedTechName}` : ""}
              {selectedTagName ? ` · Tag: ${selectedTagName}` : ""}
              {brandFilter ? ` · Brand: ${brandFilter}` : ""}
              {applianceTypeFilter ? ` · Appliance: ${applianceTypeFilter}` : ""}
              {dispatchSourceFilter ? ` · Source: ${dispatchSourceFilter}` : ""}
              {statusFilter ? ` · Status: ${statusFilter}` : ""}
            </p>
          </div>
        </div>
        <div class="tabular-nums">Generated {new Date().toLocaleDateString()}</div>
      </div>

      {/* Screen Header */}
      <div class="page-header kpi-no-print">
        <div>
          <h1>Operations &amp; Financial KPIs</h1>
          <p class="text-muted">
            Job mix donuts, repair turnaround speed, technician scorecards, custom field breakdowns, and receivables.
          </p>
        </div>
        <div class="page-header-right">
          {isAdmin && (
            <button type="button" class="btn" onClick={() => setTargetsModalOpen(true)}>
              <Target size={15} /> Edit Targets
            </button>
          )}
          <button type="button" class="btn" disabled={!data} onClick={() => window.print()}>
            <Printer size={15} /> Print Report
          </button>
          {hasPermission("action.data.export") && (
            <button
              type="button"
              class="btn btn-primary"
              disabled={exporting || !data}
              onClick={() => void handleExportCsv()}
            >
              <Download size={15} /> {exporting ? "Exporting..." : "Export CSV"}
            </button>
          )}
        </div>
      </div>

      {/* Filter & Date Preset Toolbar */}
      <div class="kpi-toolbar kpi-no-print">
        <div class="kpi-seg-group" role="group" aria-label="Date range presets">
          {PRESETS.map((p) => (
            <button
              key={p.key}
              type="button"
              class={`kpi-seg-btn${preset === p.key ? " active" : ""}`}
              onClick={() => applyPreset(p.key)}
            >
              {p.label}
            </button>
          ))}
        </div>

        <div class="kpi-date-inputs">
          <input
            type="date"
            aria-label="Start date"
            class="form-input kpi-compact-input tabular-nums"
            value={start}
            onChange={(e) => {
              setPreset("custom");
              setStart((e.target as HTMLInputElement).value);
            }}
          />
          <span class="text-muted">to</span>
          <input
            type="date"
            aria-label="End date"
            class="form-input kpi-compact-input tabular-nums"
            value={end}
            onChange={(e) => {
              setPreset("custom");
              setEnd((e.target as HTMLInputElement).value);
            }}
          />
        </div>

        <div class="kpi-select-filters">
          <select
            aria-label="Filter by technician"
            class="form-input kpi-compact-input"
            value={technicianId}
            onChange={(e) => setTechnicianId((e.target as HTMLSelectElement).value)}
          >
            <option value="">All Technicians</option>
            {(data?.filter_options.technicians || []).map((tech) => (
              <option key={tech.id} value={tech.id}>
                {tech.name}
              </option>
            ))}
            <option value="__unassigned__">Unassigned</option>
          </select>

          <select
            aria-label="Filter by tag"
            class="form-input kpi-compact-input"
            value={tagId}
            onChange={(e) => setTagId((e.target as HTMLSelectElement).value)}
          >
            <option value="">All Tags</option>
            {(data?.filter_options.tags || []).map((tag) => (
              <option key={tag.id} value={tag.id}>
                {tag.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Active Drill-Down Filter Summary */}
      {hasActiveFilters && (
        <div class="kpi-active-bar kpi-no-print">
          <span class="text-muted">Active filters:</span>
          {selectedTechName && (
            <button type="button" class="kpi-clear-filter" onClick={() => setTechnicianId("")}>
              Technician: {selectedTechName} <X size={12} />
            </button>
          )}
          {selectedTagName && (
            <button type="button" class="kpi-clear-filter" onClick={() => setTagId("")}>
              Tag: {selectedTagName} <X size={12} />
            </button>
          )}
          {brandFilter && (
            <button type="button" class="kpi-clear-filter" onClick={() => setBrandFilter("")}>
              Brand: {brandFilter} <X size={12} />
            </button>
          )}
          {applianceTypeFilter && (
            <button type="button" class="kpi-clear-filter" onClick={() => setApplianceTypeFilter("")}>
              Appliance: {applianceTypeFilter} <X size={12} />
            </button>
          )}
          {dispatchSourceFilter && (
            <button type="button" class="kpi-clear-filter" onClick={() => setDispatchSourceFilter("")}>
              Source: {dispatchSourceFilter} <X size={12} />
            </button>
          )}
          {statusFilter && (
            <button type="button" class="kpi-clear-filter" onClick={() => setStatusFilter("")}>
              Status: {statusFilter} <X size={12} />
            </button>
          )}
          {cfValue && (
            <button type="button" class="kpi-clear-filter" onClick={() => setCfValue("")}>
              {data?.custom_field_analytics.selected_field_label || "Custom"}: {cfValue} <X size={12} />
            </button>
          )}
          {selectedBucketLabel && (
            <button type="button" class="kpi-clear-filter" onClick={() => setSelectedAgingBucket("")}>
              Aging: {selectedBucketLabel} <X size={12} />
            </button>
          )}
          {tagId && (
            <button
              type="button"
              class="kpi-link-btn"
              onClick={() => {
                setJobsTagFilter([tagId]);
                navigate("/jobs");
              }}
            >
              Open matching jobs <ExternalLink size={12} />
            </button>
          )}
          <button type="button" class="kpi-link-btn" onClick={resetAllFilters}>
            <RotateCcw size={12} /> Reset all
          </button>
        </div>
      )}

      {notice && (
        <div class="comms-notice-strip kpi-no-print" role="status">
          <span>{notice}</span>
          <button type="button" class="btn-icon" aria-label="Dismiss" onClick={() => setNotice(null)}>
            <X size={14} />
          </button>
        </div>
      )}

      {loading && !data ? (
        <div class="kpi-skeleton-wrap" aria-busy="true">
          <div class="kpi-grid kpi-grid-4">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} class="kpi-card kpi-skeleton-card" />
            ))}
          </div>
          <div class="analytics-two-col">
            <div class="analytics-card kpi-skeleton-panel" />
            <div class="analytics-card kpi-skeleton-panel" />
          </div>
        </div>
      ) : !data || !k || !d || !t || !pe ? (
        <div class="empty-state">
          <p>Executive analytics require analytics access or an active date range.</p>
          <button type="button" class="btn btn-primary" onClick={resetAllFilters}>
            Reset Date Range
          </button>
        </div>
      ) : (
        <>
          {/* 8-Card Executive KPI Summary Grid (4 columns × 2 balanced rows) */}
          <div class={`kpi-grid kpi-grid-4${loading ? " is-refreshing" : ""}`}>
            {/* 1. Total Jobs & Status Mix */}
            {(() => {
              const jobsDelta = fmtDelta(d.total_jobs_pct, "%");
              return (
                <div class="kpi-card">
                  <div class="kpi-card-label">Total Jobs</div>
                  <div class="kpi-card-val tabular-nums">{k.total_jobs}</div>
                  <div class={`kpi-delta-line tabular-nums kpi-tone-${jobsDelta.tone}`}>{jobsDelta.text}</div>
                  <div class="kpi-card-sub tabular-nums">
                    {k.completed_jobs} completed · {activeJobsCount} active · {k.parts_pending_jobs} parts · {k.status_counts.cancelled} cancelled
                  </div>
                </div>
              );
            })()}

            {/* 2. Repair Turnaround Time */}
            {(() => {
              const turnDelta = fmtTurnaroundDelta(d.repair_turnaround_hours_delta);
              const targetHours = t.max_repair_turnaround_days * 24;
              const turnTarget = evalTargetLower(k.avg_repair_turnaround_hours, targetHours);
              return (
                <div class="kpi-card">
                  <div class="kpi-card-label">Repair Turnaround Time</div>
                  <div class="kpi-card-val tabular-nums">
                    {fmtTurnaroundDuration(k.avg_repair_turnaround_hours)}
                  </div>
                  <div class="kpi-delta-line tabular-nums">
                    <span class={`kpi-tone-${turnDelta.tone}`}>{turnDelta.text}</span>
                    <span class="kpi-sep">·</span>
                    <span class={`kpi-tone-${turnTarget.tone}`}>
                      Goal ≤ {t.max_repair_turnaround_days}d ({turnTarget.label})
                    </span>
                  </div>
                  <div class="kpi-card-sub tabular-nums">
                    Median {fmtTurnaroundDuration(k.median_repair_turnaround_hours)} · SLA On-Time {k.sla_on_time_rate.toFixed(0)}%
                    {k.sla_breached_count > 0 ? ` (${k.sla_breached_count} overdue)` : ""}
                  </div>
                </div>
              );
            })()}

            {/* 3. Period Revenue */}
            {(() => {
              const revDelta = fmtDelta(d.total_revenue_pct, "%");
              return (
                <div class="kpi-card">
                  <div class="kpi-card-label">Period Revenue</div>
                  <div class="kpi-card-val tabular-nums">{fmtCurrency(k.total_revenue, cur)}</div>
                  <div class={`kpi-delta-line tabular-nums kpi-tone-${revDelta.tone}`}>{revDelta.text}</div>
                  <div class="kpi-card-sub tabular-nums">
                    {k.completed_jobs} completed · Prior {d.previous_start}..{d.previous_end}
                  </div>
                </div>
              );
            })()}

            {/* 4. Gross Margin */}
            {(() => {
              const gmDelta = fmtDelta(d.gross_margin_pts, " pts");
              const gmTarget = evalTargetHigher(k.gross_margin_percent, t.gross_margin_percent, 8);
              return (
                <div class="kpi-card">
                  <div class="kpi-card-label">Gross Margin (Actual COGS)</div>
                  <div class="kpi-card-val tabular-nums">{k.gross_margin_percent.toFixed(1)}%</div>
                  <div class="kpi-delta-line tabular-nums">
                    <span class={`kpi-tone-${gmDelta.tone}`}>{gmDelta.text}</span>
                    <span class="kpi-sep">·</span>
                    <span class={`kpi-tone-${gmTarget.tone}`}>
                      Target {t.gross_margin_percent}% ({gmTarget.label})
                    </span>
                  </div>
                  <div class="kpi-card-sub tabular-nums">
                    {fmtCurrency(k.gross_margin_dollars, cur)} profit · P-xxxx COGS {fmtCurrency(k.p_unit_parts_cogs, cur)}
                  </div>
                </div>
              );
            })()}

            {/* 5. First-Time Fix Rate */}
            {(() => {
              const ftfDelta = fmtDelta(d.first_time_fix_pts, " pts");
              const ftfTarget = evalTargetHigher(k.first_time_fix_rate, t.first_time_fix_rate, 7);
              return (
                <div class="kpi-card">
                  <div class="kpi-card-label">First-Time Fix Rate</div>
                  <div class="kpi-card-val tabular-nums">{k.first_time_fix_rate.toFixed(1)}%</div>
                  <div class="kpi-delta-line tabular-nums">
                    <span class={`kpi-tone-${ftfDelta.tone}`}>{ftfDelta.text}</span>
                    <span class="kpi-sep">·</span>
                    <span class={`kpi-tone-${ftfTarget.tone}`}>
                      Target {t.first_time_fix_rate}% ({ftfTarget.label})
                    </span>
                  </div>
                  <div class="kpi-card-sub tabular-nums">
                    {k.repeat_callback_rate.toFixed(1)}% callback rate · {k.warranty_jobs_count} under warranty
                  </div>
                </div>
              );
            })()}

            {/* 6. Average Ticket Value */}
            {(() => {
              const avgDelta = fmtDelta(d.average_ticket_pct, "%");
              const avgTarget = evalTargetHigher(k.average_ticket_value, t.average_ticket_value, t.average_ticket_value * 0.15);
              return (
                <div class="kpi-card">
                  <div class="kpi-card-label">Average Ticket Value</div>
                  <div class="kpi-card-val tabular-nums">{fmtCurrency(k.average_ticket_value, cur)}</div>
                  <div class="kpi-delta-line tabular-nums">
                    <span class={`kpi-tone-${avgDelta.tone}`}>{avgDelta.text}</span>
                    <span class="kpi-sep">·</span>
                    <span class={`kpi-tone-${avgTarget.tone}`}>
                      Target {cur}{t.average_ticket_value} ({avgTarget.label})
                    </span>
                  </div>
                  <div class="kpi-card-sub tabular-nums">
                    Quote approval {data.quote_funnel.approval_rate.toFixed(1)}% · {data.quote_funnel.total_quotes} quotes
                  </div>
                </div>
              );
            })()}

            {/* 7. Wrench vs Drive Ratio */}
            {(() => {
              const wDelta = fmtDelta(d.wrench_ratio_pts, " pts");
              const wTarget = evalTargetHigher(k.wrench_ratio, t.wrench_ratio, 8);
              return (
                <div class="kpi-card">
                  <div class="kpi-card-label">Wrench vs. Drive Ratio</div>
                  <div class="kpi-card-val tabular-nums">{k.wrench_ratio.toFixed(1)}%</div>
                  <div class="kpi-delta-line tabular-nums">
                    <span class={`kpi-tone-${wDelta.tone}`}>{wDelta.text}</span>
                    <span class="kpi-sep">·</span>
                    <span class={`kpi-tone-${wTarget.tone}`}>
                      Target {t.wrench_ratio}% ({wTarget.label})
                    </span>
                  </div>
                  <div class="kpi-card-sub tabular-nums">
                    {fmtHours(k.total_wrench_minutes)} wrench · {fmtHours(k.total_drive_minutes)} drive
                  </div>
                </div>
              );
            })()}

            {/* 8. Unpaid Receivables */}
            <div class="kpi-card">
              <div class="kpi-card-label">Unpaid Receivables</div>
              <div class="kpi-card-val tabular-nums">{fmtCurrency(k.unpaid_total, cur)}</div>
              <div class="kpi-delta-line tabular-nums">
                <span class={overdueTotal > 0 ? "kpi-tone-neg" : "kpi-tone-pos"}>
                  {overdueTotal > 0 ? `${fmtCurrency(overdueTotal, cur)} overdue` : "All current"}
                </span>
                <span class="kpi-sep">·</span>
                <span class="text-muted">{data.unpaid_invoices.length} open</span>
              </div>
              <div class="kpi-card-sub tabular-nums">
                {k.parts_pending_jobs} parts-hold job{k.parts_pending_jobs === 1 ? "" : "s"} · {k.open_parts_orders} open orders
              </div>
            </div>
          </div>

          {/* 4-Panel Interactive Donut Charts Grid */}
          <div class="kpi-donuts-grid">
            <DonutBreakdownCard
              title="Jobs by Brand"
              subtitle="Click any brand slice to filter KPIs"
              segments={data.donut_breakdowns.brands}
              totalJobs={k.total_jobs}
              currency={cur}
              selectedKey={brandFilter}
              onSelectKey={setBrandFilter}
            />
            <DonutBreakdownCard
              title="Jobs by Appliance Type"
              subtitle="Click any appliance slice to filter KPIs"
              segments={data.donut_breakdowns.appliance_types}
              totalJobs={k.total_jobs}
              currency={cur}
              selectedKey={applianceTypeFilter}
              onSelectKey={setApplianceTypeFilter}
            />
            <DonutBreakdownCard
              title="Jobs by Dispatch Source"
              subtitle="Origin channel or service type mix"
              segments={data.donut_breakdowns.dispatch_sources}
              totalJobs={k.total_jobs}
              currency={cur}
              selectedKey={dispatchSourceFilter}
              onSelectKey={setDispatchSourceFilter}
            />
            <DonutBreakdownCard
              title="Jobs by Status"
              subtitle="Completion, active, and parts-hold share"
              segments={data.donut_breakdowns.statuses}
              totalJobs={k.total_jobs}
              currency={cur}
              selectedKey={statusFilter}
              onSelectKey={setStatusFilter}
            />
          </div>

          {/* Primary Charts Split: Revenue/Profit SVG + Quote-to-Job Funnel */}
          <div class="analytics-two-col">
            <RevenueProfitChart
              periods={data.revenue_by_period}
              currency={cur}
              granularity={granularity}
              onGranularityChange={setGranularity}
            />
            <QuoteFunnelChart
              funnel={data.quote_funnel}
              currency={cur}
              approvalTarget={t.quote_approval_rate}
              onOpenQuotes={() => navigate("/quotes")}
            />
          </div>

          {/* Dynamic Custom Field Performance Analyzer */}
          <CustomFieldAnalyzerCard
            analyzer={data.custom_field_analytics}
            currency={cur}
            selectedFieldKey={cfKey}
            selectedValue={cfValue}
            onFieldChange={(nextKey) => {
              setCfKey(nextKey);
              setCfValue("");
            }}
            onSelectValue={setCfValue}
          />

          {/* Technician Performance Scorecard */}
          <section class="analytics-card kpi-print-break">
            <div class="analytics-card-head">
              <div>
                <h2>Technician Performance Scorecard</h2>
                <p class="kpi-card-hint">
                  Click any technician row to filter the entire dashboard · Click headers to sort.
                </p>
              </div>
              <span class="text-muted tabular-nums" style={{ fontSize: "12.5px" }}>
                Total field time: {fmtHours(totalFieldMins)} ({wrenchPct}% wrench / {drivePct}% drive)
              </span>
            </div>

            {sortedTechnicians.length === 0 ? (
              <div class="kpi-chart-empty">
                No jobs matched this date range and filter selection.{" "}
                {hasActiveFilters && (
                  <button type="button" class="kpi-link-btn" onClick={resetAllFilters}>
                    Reset filters
                  </button>
                )}
              </div>
            ) : (
              <div class="table-scroll">
                <table class="table kpi-scorecard-table">
                  <thead>
                    <tr>
                      <th>Technician</th>
                      <th class="text-right">
                        <button type="button" class="kpi-sort-btn" onClick={() => handleTechSort("completed_jobs")}>
                          Jobs <ArrowUpDown size={12} />
                        </button>
                      </th>
                      <th class="text-right">
                        <button type="button" class="kpi-sort-btn" onClick={() => handleTechSort("first_time_fix_rate")}>
                          FTF % <ArrowUpDown size={12} />
                        </button>
                      </th>
                      <th class="text-right">Avg Turnaround</th>
                      <th class="text-right">
                        <button type="button" class="kpi-sort-btn" onClick={() => handleTechSort("revenue")}>
                          Revenue <ArrowUpDown size={12} />
                        </button>
                      </th>
                      <th class="text-right">
                        <button type="button" class="kpi-sort-btn" onClick={() => handleTechSort("average_ticket")}>
                          Avg Ticket <ArrowUpDown size={12} />
                        </button>
                      </th>
                      <th class="text-right">
                        <button type="button" class="kpi-sort-btn" onClick={() => handleTechSort("gross_margin_percent")}>
                          Gross Margin <ArrowUpDown size={12} />
                        </button>
                      </th>
                      <th style={{ minWidth: "180px" }}>
                        <button type="button" class="kpi-sort-btn" onClick={() => handleTechSort("wrench_ratio")}>
                          Wrench / Drive <ArrowUpDown size={12} />
                        </button>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedTechnicians.map((row) => {
                      const active = technicianId === row.technician_id;
                      const ftfEval = evalTargetHigher(row.first_time_fix_rate, t.first_time_fix_rate, 7);
                      const gmEval = evalTargetHigher(row.gross_margin_percent, t.gross_margin_percent, 8);
                      const techTotalM = row.wrench_minutes + row.drive_minutes;
                      const techWrenchPct = techTotalM > 0 ? Math.round((row.wrench_minutes / techTotalM) * 100) : 0;

                      return (
                        <tr
                          key={row.technician_id}
                          class={`table-row clickable${active ? " kpi-row-selected" : ""}`}
                          onClick={() => setTechnicianId(active ? "" : row.technician_id)}
                        >
                          <td>
                            <div class="kpi-tech-cell">
                              <span class="kpi-color-mark" style={{ backgroundColor: row.color }} />
                              <strong>{row.technician_name}</strong>
                              {active && <span class="kpi-filter-marker">Filtered</span>}
                            </div>
                          </td>
                          <td class="text-right tabular-nums">
                            {row.completed_jobs} <span class="text-muted">/ {row.total_jobs}</span>
                          </td>
                          <td class={`text-right tabular-nums kpi-tone-${ftfEval.tone}`}>
                            {row.first_time_fix_rate.toFixed(1)}%
                          </td>
                          <td class="text-right tabular-nums">
                            {fmtTurnaroundDuration(row.avg_turnaround_hours)}
                          </td>
                          <td class="text-right tabular-nums text-bold">{fmtCurrency(row.revenue, cur)}</td>
                          <td class="text-right tabular-nums">{fmtCurrency(row.average_ticket, cur)}</td>
                          <td class={`text-right tabular-nums kpi-tone-${gmEval.tone}`}>
                            {row.gross_margin_percent.toFixed(1)}%
                          </td>
                          <td>
                            <div class="kpi-mini-ratio">
                              <div class="kpi-mini-ratio-track">
                                <div class="kpi-mini-ratio-wrench" style={{ width: `${techWrenchPct}%` }} />
                              </div>
                              <span class="tabular-nums text-muted" style={{ fontSize: "11.5px" }}>
                                {row.wrench_ratio.toFixed(0)}% · {fmtHours(row.wrench_minutes)} / {fmtHours(row.drive_minutes)}
                              </span>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Secondary Insights Split: Tags/Dispatch Source Breakdown + Parts Margin & Turnaround */}
          <div class="analytics-two-col kpi-print-break">
            <section class="analytics-card">
              <div class="analytics-card-head">
                <div>
                  <h2>Revenue &amp; Margin by Segment</h2>
                  <p class="kpi-card-hint">
                    {breakdownMode === "tags"
                      ? "Click any Admin tag to filter the KPI workspace."
                      : "Click any Dispatch Source row to filter KPIs."}
                  </p>
                </div>
                <div class="kpi-seg-group kpi-no-print" role="group" aria-label="Breakdown mode">
                  <button
                    type="button"
                    class={`kpi-seg-btn${breakdownMode === "tags" ? " active" : ""}`}
                    onClick={() => setBreakdownMode("tags")}
                  >
                    Custom Tags
                  </button>
                  <button
                    type="button"
                    class={`kpi-seg-btn${breakdownMode === "sources" ? " active" : ""}`}
                    onClick={() => setBreakdownMode("sources")}
                  >
                    Dispatch Sources
                  </button>
                </div>
              </div>

              {breakdownMode === "tags" ? (
                data.tag_breakdown.length === 0 ? (
                  <div class="kpi-chart-empty">
                    No tagged jobs in this date range. Assign tags like VIP, Warranty, or Commercial on jobs to segment revenue here.
                  </div>
                ) : (
                  <div class="table-scroll">
                    <table class="table">
                      <thead>
                        <tr>
                          <th>Tag</th>
                          <th class="text-right">Jobs</th>
                          <th class="text-right">Revenue</th>
                          <th class="text-right">Avg Ticket</th>
                          <th class="text-right">Margin</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.tag_breakdown.map((row) => {
                          const active = tagId === row.tag_id;
                          return (
                            <tr
                              key={row.tag_id}
                              class={`table-row clickable${active ? " kpi-row-selected" : ""}`}
                              onClick={() => setTagId(active ? "" : row.tag_id)}
                            >
                              <td>
                                <div class="kpi-tech-cell">
                                  <span class="kpi-color-mark" style={{ backgroundColor: row.color }} />
                                  <strong>{row.name}</strong>
                                  {active && <span class="kpi-filter-marker">Filtered</span>}
                                </div>
                              </td>
                              <td class="text-right tabular-nums">
                                {row.completed_jobs} <span class="text-muted">/ {row.job_count}</span>
                              </td>
                              <td class="text-right tabular-nums text-bold">
                                {fmtCurrency(row.revenue, cur)}{" "}
                                <span class="text-muted" style={{ fontWeight: 400 }}>({row.revenue_share.toFixed(0)}%)</span>
                              </td>
                              <td class="text-right tabular-nums">{fmtCurrency(row.average_ticket, cur)}</td>
                              <td class="text-right tabular-nums">{row.gross_margin_percent.toFixed(1)}%</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )
              ) : data.source_breakdown.length === 0 ? (
                <div class="kpi-chart-empty">No jobs found in this date range.</div>
              ) : (
                <div class="table-scroll">
                  <table class="table">
                    <thead>
                      <tr>
                        <th>Source / Service</th>
                        <th class="text-right">Jobs</th>
                        <th class="text-right">Revenue</th>
                        <th class="text-right">Avg Ticket</th>
                        <th class="text-right">Margin</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.source_breakdown.map((row) => {
                        const active = dispatchSourceFilter === row.source;
                        return (
                          <tr
                            key={row.source}
                            class={`table-row clickable${active ? " kpi-row-selected" : ""}`}
                            onClick={() => setDispatchSourceFilter(active ? "" : row.source)}
                          >
                            <td>
                              <strong>{row.source}</strong>
                              {active && <span class="kpi-filter-marker" style={{ marginLeft: "6px" }}>Filtered</span>}
                            </td>
                            <td class="text-right tabular-nums">
                              {row.completed_jobs} <span class="text-muted">/ {row.job_count}</span>
                            </td>
                            <td class="text-right tabular-nums text-bold">
                              {fmtCurrency(row.revenue, cur)}{" "}
                              <span class="text-muted" style={{ fontWeight: 400 }}>({row.revenue_share.toFixed(0)}%)</span>
                            </td>
                            <td class="text-right tabular-nums">{fmtCurrency(row.average_ticket, cur)}</td>
                            <td class="text-right tabular-nums">{row.gross_margin_percent.toFixed(1)}%</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Parts Margin & Parts-Hold Turnaround */}
            <section class="analytics-card">
              <div class="analytics-card-head">
                <div>
                  <h2>Parts Margin &amp; Hold Turnaround</h2>
                  <p class="kpi-card-hint">
                    Serialized P-xxxx landed cost vs. billed parts &amp; BO-xxxx order cycle speed.
                  </p>
                </div>
                <button type="button" class="btn btn-sm kpi-no-print" onClick={() => navigate("/parts-orders")}>
                  Parts Orders
                </button>
              </div>

              {(() => {
                const turnEval = evalTargetLower(pe.avg_turnaround_days, t.max_parts_turnaround_days);
                return (
                  <div class="kpi-parts-summary">
                    <div>
                      <span class="kpi-mini-label">Parts Margin</span>
                      <strong class="tabular-nums">
                        {pe.parts_margin_percent.toFixed(1)}% ({fmtCurrency(pe.parts_margin_dollars, cur)})
                      </strong>
                      <span class="kpi-mini-sub tabular-nums">
                        {pe.billed_source === "quoted"
                          ? "From approved quotes"
                          : pe.billed_source === "pricebook"
                            ? "Estimated via pricebook"
                            : "No parts billed"}
                      </span>
                    </div>
                    <div>
                      <span class="kpi-mini-label">Landed Parts COGS</span>
                      <strong class="tabular-nums">{fmtCurrency(pe.total_parts_cogs, cur)}</strong>
                      <span class="kpi-mini-sub tabular-nums">
                        {pe.parts_pct_of_revenue.toFixed(1)}% of revenue · P-xxxx {fmtCurrency(pe.p_unit_parts_cogs, cur)}
                      </span>
                    </div>
                    <div>
                      <span class="kpi-mini-label">Avg Hold Turnaround</span>
                      <strong class={`tabular-nums kpi-tone-${turnEval.tone}`}>
                        {pe.avg_turnaround_days !== null ? `${pe.avg_turnaround_days.toFixed(1)} days` : "—"}
                      </strong>
                      <span class="kpi-mini-sub tabular-nums">
                        Target ≤ {t.max_parts_turnaround_days}d · {pe.received_orders_count} received
                      </span>
                    </div>
                    <div>
                      <span class="kpi-mini-label">Open Parts Orders</span>
                      <strong class="tabular-nums">{pe.open_orders_count}</strong>
                      <span class="kpi-mini-sub tabular-nums">
                        {pe.avg_open_age_days !== null ? `Avg open ${pe.avg_open_age_days.toFixed(1)}d` : "Queue clear"} ·{" "}
                        {pe.parts_pending_jobs} hold job{pe.parts_pending_jobs === 1 ? "" : "s"}
                      </span>
                    </div>
                  </div>
                );
              })()}

              {pe.top_parts.length === 0 ? (
                <div class="kpi-chart-empty">No parts consumed on jobs in this date range.</div>
              ) : (
                <div class="table-scroll">
                  <table class="table">
                    <thead>
                      <tr>
                        <th>Top Consumed Parts</th>
                        <th>MPN</th>
                        <th class="text-right">Qty</th>
                        <th class="text-right">Jobs</th>
                        <th class="text-right">Landed COGS</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pe.top_parts.map((pt) => (
                        <tr key={`${pt.part_number}-${pt.name}`} class="table-row">
                          <td><strong>{pt.name}</strong></td>
                          <td class="tabular-nums text-muted">{pt.part_number}</td>
                          <td class="text-right tabular-nums">{pt.qty_used}</td>
                          <td class="text-right tabular-nums">{pt.jobs_count}</td>
                          <td class="text-right tabular-nums text-bold">{fmtCurrency(pt.total_cogs, cur)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          {/* Aging Unpaid Invoices + Actionable Receivables Table */}
          <section class="analytics-card kpi-print-break">
            <div class="analytics-card-head">
              <div>
                <h2>Accounts Receivable Aging &amp; Follow-Up</h2>
                <p class="kpi-card-hint">
                  Click any aging bucket to filter the invoice list · Send one-click payment reminders via Customer Portal &amp; hooks.
                </p>
              </div>
              <button type="button" class="btn btn-sm kpi-no-print" onClick={() => navigate("/invoices")}>
                View All Invoices
              </button>
            </div>

            <div class="kpi-aging-strip">
              {data.aging_buckets.map((b) => {
                const isSelected = selectedAgingBucket === b.key;
                const isOverdue = b.key !== "current" && b.count > 0;
                return (
                  <button
                    key={b.key}
                    type="button"
                    class={`kpi-aging-btn${isOverdue ? " is-overdue" : ""}${isSelected ? " active" : ""}`}
                    onClick={() => setSelectedAgingBucket(isSelected ? "" : b.key)}
                  >
                    <span class="kpi-aging-label">{b.label}</span>
                    <strong class="kpi-aging-val tabular-nums">{fmtCurrency(b.total, cur)}</strong>
                    <span class="kpi-aging-count tabular-nums">
                      {b.count} invoice{b.count === 1 ? "" : "s"}
                    </span>
                  </button>
                );
              })}
            </div>

            {filteredUnpaidInvoices.length === 0 ? (
              <div class="kpi-chart-empty">
                {selectedAgingBucket
                  ? "No unpaid invoices in the selected aging bucket."
                  : "All invoices are paid — zero open receivables."}
              </div>
            ) : (
              <div class="table-scroll">
                <table class="table">
                  <thead>
                    <tr>
                      <th>Invoice</th>
                      <th>Customer</th>
                      <th>Due Date</th>
                      <th>Aging</th>
                      <th>Status</th>
                      <th class="text-right">Balance Due</th>
                      <th class="text-right kpi-no-print">Follow-Up</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredUnpaidInvoices.map((inv) => {
                      const isReminding = remindingId === inv.id;
                      return (
                        <tr key={inv.id} class="table-row">
                          <td>
                            <button
                              type="button"
                              class="kpi-id-link"
                              onClick={() => navigate(`/invoices/${inv.id}`)}
                            >
                              {inv.identifier}
                            </button>
                          </td>
                          <td>{inv.customer_name || "—"}</td>
                          <td class="tabular-nums">{inv.due_date || "—"}</td>
                          <td class="tabular-nums">
                            {inv.bucket}
                            {inv.days_past_due > 0 ? ` (${inv.days_past_due}d)` : ""}
                          </td>
                          <td class={`kpi-status-plain ${inv.status === "overdue" ? "kpi-tone-neg" : "text-muted"}`}>
                            {inv.status}
                          </td>
                          <td class="text-right tabular-nums text-bold">
                            {fmtCurrency(inv.balance_due ?? inv.total, cur)}
                          </td>
                          <td class="text-right kpi-no-print">
                            <div class="kpi-remind-cell">
                              {inv.last_reminded_at && (
                                <span class="text-muted tabular-nums" style={{ fontSize: "11.5px" }}>
                                  Reminded {fmtShortDateTime(inv.last_reminded_at)}
                                </span>
                              )}
                              {canRemind ? (
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  disabled={isReminding}
                                  onClick={() => void handleSendReminder(inv)}
                                >
                                  <Send size={12} /> {isReminding ? "Sending..." : "Send Reminder"}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  onClick={() => navigate(`/invoices/${inv.id}`)}
                                >
                                  Open
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {targetsModalOpen && data?.targets && (
        <KpiTargetsModal
          targets={data.targets}
          currency={cur}
          adminUnlocked={adminUnlocked}
          onUnlockAdminPin={openAdminPinModal}
          onSave={handleSaveTargets}
          onClose={() => setTargetsModalOpen(false)}
        />
      )}
    </div>
  );
}
