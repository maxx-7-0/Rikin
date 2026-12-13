import { useEffect, useState } from "preact/hooks";
import {
  AlertCircle,
  BarChart3,
  CheckCircle2,
  Clock,
  DollarSign,
  Download,
  TrendingUp,
  Wrench,
} from "lucide-preact";
import { api, getAuthToken } from "../api";
import { useApp } from "../context";

interface AnalyticsResponse {
  start: string;
  end: string;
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
    total_parts_cogs?: number;
    p_unit_parts_cogs?: number;
    fallback_parts_cogs?: number;
    gross_margin_dollars?: number;
    gross_margin_percent?: number;
  };
  revenue_by_period: Array<{
    period: string;
    revenue: number;
    jobs_completed: number;
    invoiced: number;
  }>;
  aging_buckets: Array<{
    key: string;
    label: string;
    count: number;
    total: number;
  }>;
  unpaid_invoices: Array<{
    id: string;
    identifier: string;
    status: string;
    total: number;
    due_date: string;
    customer_name: string | null;
    days_past_due: number;
    bucket: string;
  }>;
}

function fmtHours(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function AnalyticsView() {
  const { navigate, hasPermission, setError } = useApp();
  const today = new Date();
  const [start, setStart] = useState(() =>
    new Date(today.getFullYear(), today.getMonth() - 5, 1).toISOString().split("T")[0],
  );
  const [end, setEnd] = useState(() =>
    new Date(today.getFullYear(), today.getMonth() + 1, 0).toISOString().split("T")[0],
  );
  const [data, setData] = useState<AnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);

  const loadAnalytics = async (s = start, e = end) => {
    setLoading(true);
    try {
      const res = await api<AnalyticsResponse>(
        "GET",
        `/api/analytics?start=${encodeURIComponent(s)}&end=${encodeURIComponent(e)}`,
      );
      setData(res);
    } catch (err) {
      setError((err as Error).message);
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAnalytics(start, end);
  }, [start, end]);

  const handleExportCsv = async () => {
    setExporting(true);
    try {
      const token = getAuthToken();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(
        `/api/analytics/export.csv?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
        { headers, credentials: "include" },
      );
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `openfieldservice-accounting-${start}-to-${end}.csv`;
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

  const maxPeriodVal = Math.max(
    1,
    ...(data?.revenue_by_period || []).map((p) => Math.max(p.revenue, p.invoiced)),
  );
  const k = data?.kpis;
  const totalFieldMins = (k?.total_wrench_minutes || 0) + (k?.total_drive_minutes || 0);
  const wrenchPct = totalFieldMins > 0 ? Math.round(((k?.total_wrench_minutes || 0) / totalFieldMins) * 100) : 0;
  const drivePct = totalFieldMins > 0 ? 100 - wrenchPct : 0;

  return (
    <div class="page">
      <div class="page-header">
        <div>
          <h1>Operations &amp; Financial KPIs</h1>
          <p class="text-muted">Executive performance metrics, wrench-vs-drive efficiency, and accounts receivable aging.</p>
        </div>
        <div class="page-header-right">
          <input
            type="date"
            aria-label="Start date"
            value={start}
            onChange={(e) => setStart((e.target as HTMLInputElement).value)}
          />
          <input
            type="date"
            aria-label="End date"
            value={end}
            onChange={(e) => setEnd((e.target as HTMLInputElement).value)}
          />
          {hasPermission("action.data.export") && (
            <button type="button" class="btn btn-primary" disabled={exporting || !data} onClick={() => void handleExportCsv()}>
              <Download size={15} /> {exporting ? "Exporting..." : "Export CSV"}
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div class="loading-text">Calculating executive KPIs...</div>
      ) : !data || !k ? (
        <div class="empty-state">
          <p>Executive analytics require Admin access or an active data range.</p>
        </div>
      ) : (
        <>
          {/* KPI Summary Strip */}
          <div class="kpi-grid">
            <div class="kpi-card">
              <div class="kpi-card-label"><CheckCircle2 size={14} /> First-Time Fix Rate</div>
              <div class="kpi-card-val tabular-nums">{k.first_time_fix_rate.toFixed(1)}%</div>
              <div class="kpi-card-sub">{k.completed_jobs} completed of {k.total_jobs} jobs</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-card-label"><TrendingUp size={14} /> Average Ticket Value</div>
              <div class="kpi-card-val tabular-nums">${k.average_ticket_value.toFixed(2)}</div>
              <div class="kpi-card-sub">Mean completed job / paid invoice</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-card-label"><DollarSign size={14} /> Period Revenue</div>
              <div class="kpi-card-val tabular-nums">${k.total_revenue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
              <div class="kpi-card-sub">{start} to {end}</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-card-label"><TrendingUp size={14} /> Gross Margin (Actual COGS)</div>
              <div class="kpi-card-val tabular-nums">{(k.gross_margin_percent ?? 0).toFixed(1)}%</div>
              <div class="kpi-card-sub">
                ${(k.gross_margin_dollars ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} profit · P-xxxx COGS ${(k.p_unit_parts_cogs ?? 0).toFixed(2)}
                {(k.fallback_parts_cogs ?? 0) > 0 ? ` (+$${(k.fallback_parts_cogs ?? 0).toFixed(2)} est.)` : ""}
              </div>
            </div>
            <div class="kpi-card">
              <div class="kpi-card-label"><Wrench size={14} /> Wrench vs. Drive Ratio</div>
              <div class="kpi-card-val tabular-nums">{k.wrench_ratio.toFixed(1)}%</div>
              <div class="kpi-card-sub">{fmtHours(k.total_wrench_minutes)} wrench · {fmtHours(k.total_drive_minutes)} drive</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-card-label"><AlertCircle size={14} /> Unpaid Receivables</div>
              <div class="kpi-card-val tabular-nums">${k.unpaid_total.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
              <div class="kpi-card-sub">{data.unpaid_invoices.length} open invoices</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-card-label"><Clock size={14} /> Parts Pending Queue</div>
              <div class="kpi-card-val tabular-nums">{k.parts_pending_jobs}</div>
              <div class="kpi-card-sub">{k.open_parts_orders} active parts orders</div>
            </div>
          </div>

          {/* Wrench vs Drive Ratio Bar */}
          <section class="analytics-card">
            <div class="analytics-card-head">
              <h2>Field Time Utilization (Wrench vs. Drive Time)</h2>
              <span class="text-muted tabular-nums">
                Total logged: {fmtHours(totalFieldMins)}
              </span>
            </div>
            <div class="ratio-bar-track" role="img" aria-label={`Wrench time ${wrenchPct} percent, drive time ${drivePct} percent`}>
              <div class="ratio-bar-wrench" style={{ width: `${wrenchPct}%` }}>
                {wrenchPct >= 15 && `Wrench ${wrenchPct}%`}
              </div>
              <div class="ratio-bar-drive" style={{ width: `${drivePct}%` }}>
                {drivePct >= 15 && `Drive ${drivePct}%`}
              </div>
            </div>
            <div class="ratio-legend">
              <span><i class="ratio-dot wrench" /> Wrench Time: <strong>{fmtHours(k.total_wrench_minutes)}</strong></span>
              <span><i class="ratio-dot drive" /> Drive Time: <strong>{fmtHours(k.total_drive_minutes)}</strong></span>
            </div>
          </section>

          <div class="analytics-two-col">
            {/* Revenue by Period */}
            <section class="analytics-card">
              <div class="analytics-card-head">
                <h2><BarChart3 size={16} /> Revenue by Period</h2>
              </div>
              {data.revenue_by_period.length === 0 ? (
                <p class="text-muted">No completed jobs or invoices in this date range.</p>
              ) : (
                <div class="period-bars">
                  {data.revenue_by_period.map((row) => (
                    <div key={row.period} class="period-bar-row">
                      <div class="period-bar-meta">
                        <strong class="tabular-nums">{row.period}</strong>
                        <span class="text-muted tabular-nums">
                          {row.jobs_completed} job{row.jobs_completed === 1 ? "" : "s"} · Rev ${row.revenue.toFixed(0)} · Inv ${row.invoiced.toFixed(0)}
                        </span>
                      </div>
                      <div class="period-bar-track">
                        <div
                          class="period-bar-fill"
                          style={{ width: `${Math.max(4, Math.round((Math.max(row.revenue, row.invoiced) / maxPeriodVal) * 100))}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Aging Unpaid Invoices Buckets */}
            <section class="analytics-card">
              <div class="analytics-card-head">
                <h2>Aging Unpaid Invoices</h2>
                <button type="button" class="btn btn-sm" onClick={() => navigate("/invoices")}>
                  View All Invoices
                </button>
              </div>
              <div class="aging-bucket-list">
                {data.aging_buckets.map((b) => (
                  <div key={b.key} class={`aging-bucket-row${b.key !== "current" && b.count > 0 ? " is-overdue" : ""}`}>
                    <div>
                      <strong>{b.label}</strong>
                      <div class="text-muted" style={{ fontSize: "12px" }}>{b.count} invoice{b.count === 1 ? "" : "s"}</div>
                    </div>
                    <strong class="tabular-nums">${b.total.toFixed(2)}</strong>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {/* Open Unpaid Invoices Detail Table */}
          {data.unpaid_invoices.length > 0 && (
            <section class="analytics-card">
              <div class="analytics-card-head">
                <h2>Outstanding Invoices Detail</h2>
              </div>
              <div class="table-scroll">
                <table class="table">
                  <thead>
                    <tr>
                      <th>Invoice</th>
                      <th>Customer</th>
                      <th>Due Date</th>
                      <th>Aging Bucket</th>
                      <th>Status</th>
                      <th class="text-right">Balance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.unpaid_invoices.map((inv) => (
                      <tr key={inv.id} class="table-row clickable" onClick={() => navigate(`/invoices/${inv.id}`)}>
                        <td><span class="identifier">{inv.identifier}</span></td>
                        <td>{inv.customer_name || "—"}</td>
                        <td class="tabular-nums">{inv.due_date || "—"}</td>
                        <td>{inv.bucket}{inv.days_past_due > 0 ? ` (${inv.days_past_due}d)` : ""}</td>
                        <td><span class={`parts-status-tag tone-${inv.status === "overdue" ? "requested" : "ordered"}`}>{inv.status}</span></td>
                        <td class="text-right tabular-nums text-bold">${Number(inv.total || 0).toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
