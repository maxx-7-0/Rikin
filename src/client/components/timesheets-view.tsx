import { useCallback, useEffect, useState } from "preact/hooks";
import { Clock, DollarSign, Truck, Wrench } from "lucide-preact";
import { api } from "../api";
import { calendarDate, weekRange } from "../calendar";
import { useApp } from "../context";
import type { TimesheetEntry, TimesheetTechSummary } from "../types";
import { StatusBadge } from "./status-badge";

function fmtMins(mins: number): string {
  const safe = Math.max(0, Math.round(mins));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function fmtTime(iso?: string): string {
  if (!iso) return "—";
  const norm = iso.includes("T") ? iso : iso.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ms = Date.parse(withTz);
  if (Number.isNaN(ms)) return "—";
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function TimesheetsView() {
  const { navigate, technicianLookup, setError } = useApp();
  const [defaultStart, defaultEnd] = weekRange();
  const [start, setStart] = useState(defaultStart);
  const [end, setEnd] = useState(defaultEnd);
  const [techId, setTechId] = useState("");
  const [entries, setEntries] = useState<TimesheetEntry[]>([]);
  const [summary, setSummary] = useState<TimesheetTechSummary[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ start, end });
      if (techId) params.set("technician_id", techId);
      const data = await api<{ entries: TimesheetEntry[]; summary: TimesheetTechSummary[] }>(
        "GET",
        `/api/timesheets?${params}`,
      );
      setEntries(data.entries || []);
      setSummary(data.summary || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [start, end, techId, setError]);

  useEffect(() => {
    void load();
  }, [load]);

  const totalDrive = summary.reduce((s, r) => s + r.drive_minutes, 0);
  const totalWrench = summary.reduce((s, r) => s + r.wrench_minutes, 0);
  const totalParts = summary.reduce((s, r) => s + r.parts_cost, 0);
  const totalRevenue = summary.reduce((s, r) => s + r.revenue, 0);
  const totalMargin = totalRevenue - totalParts;
  const wrenchPct =
    totalDrive + totalWrench > 0 ? Math.round((totalWrench / (totalDrive + totalWrench)) * 100) : 0;

  return (
    <div class="page">
      <div class="page-header">
        <div>
          <h1>Timesheets & Job Costing</h1>
          <p class="text-muted">Automatic drive vs. wrench time captured from field status transitions.</p>
        </div>
        <div class="page-header-right">
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              const today = calendarDate(new Date());
              setStart(today);
              setEnd(today);
            }}
          >
            Today
          </button>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              const [m, s] = weekRange();
              setStart(m);
              setEnd(s);
            }}
          >
            This Week
          </button>
        </div>
      </div>

      <div class="toolbar">
        <input type="date" value={start} onChange={(e) => setStart((e.target as HTMLInputElement).value)} />
        <span class="text-muted">to</span>
        <input type="date" value={end} onChange={(e) => setEnd((e.target as HTMLInputElement).value)} />
        <select
          class="filter-select"
          value={techId}
          onChange={(e) => setTechId((e.target as HTMLSelectElement).value)}
        >
          <option value="">All Technicians</option>
          {technicianLookup.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </div>

      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-label"><Truck size={14} /> Drive Time</div>
          <div class="stat-value tabular-nums">{fmtMins(totalDrive)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label"><Wrench size={14} /> Wrench Time</div>
          <div class="stat-value tabular-nums">{fmtMins(totalWrench)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label"><Clock size={14} /> Wrench Efficiency</div>
          <div class="stat-value tabular-nums">{wrenchPct}%</div>
        </div>
        <div class="stat-card">
          <div class="stat-label"><DollarSign size={14} /> Net Margin</div>
          <div class="stat-value tabular-nums">${totalMargin.toFixed(2)}</div>
        </div>
      </div>

      {loading ? (
        <div class="empty-state">Loading timesheets...</div>
      ) : (
        <>
          <div class="detail-section">
            <h3>Technician Rollup</h3>
            {summary.length === 0 ? (
              <div class="empty-state">No jobs logged in this date range.</div>
            ) : (
              <div class="table-scroll">
                <table class="table">
                  <thead>
                    <tr>
                      <th>Technician</th>
                      <th>Jobs</th>
                      <th>Drive</th>
                      <th>Wrench</th>
                      <th>Wrench %</th>
                      <th>Parts Cost</th>
                      <th>Revenue</th>
                      <th>Gross Margin</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.map((row) => (
                      <tr key={row.technician_id || "unassigned"} class="table-row">
                        <td>
                          <span class="tech-pill" style={{ borderColor: row.technician_color }}>
                            <span class="tech-dot" style={{ background: row.technician_color }} />
                            {row.technician_name}
                          </span>
                        </td>
                        <td class="tabular-nums">{row.completed_count}/{row.jobs_count}</td>
                        <td class="tabular-nums">{fmtMins(row.drive_minutes)}</td>
                        <td class="tabular-nums">{fmtMins(row.wrench_minutes)}</td>
                        <td class="tabular-nums">{row.wrench_ratio}%</td>
                        <td class="tabular-nums">${row.parts_cost.toFixed(2)}</td>
                        <td class="tabular-nums">${row.revenue.toFixed(2)}</td>
                        <td class="text-bold tabular-nums">${row.gross_margin.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div class="detail-section">
            <h3>Job Time & Cost Ledger ({entries.length})</h3>
            {entries.length === 0 ? (
              <div class="empty-state">No jobs found for this range.</div>
            ) : (
              <div class="table-scroll">
                <table class="table">
                  <thead>
                    <tr>
                      <th>Job</th>
                      <th>Date</th>
                      <th>Technician</th>
                      <th>Status</th>
                      <th>En Route</th>
                      <th>Started</th>
                      <th>Completed</th>
                      <th>Drive / Wrench</th>
                      <th>Parts</th>
                      <th>Margin</th>
                    </tr>
                  </thead>
                  <tbody>
                    {entries.map((entry) => (
                      <tr
                        key={entry.id}
                        class="table-row clickable"
                        onClick={() => navigate(`/jobs/${entry.id}`)}
                      >
                        <td class="text-bold">{entry.identifier}</td>
                        <td class="tabular-nums">{entry.scheduled_date}</td>
                        <td>{entry.technician_name || "Unassigned"}</td>
                        <td><StatusBadge status={entry.status} unassigned={!entry.technician_id} /></td>
                        <td class="tabular-nums">{fmtTime(entry.en_route_at)}</td>
                        <td class="tabular-nums">{fmtTime(entry.started_at)}</td>
                        <td class="tabular-nums">{fmtTime(entry.completed_at)}</td>
                        <td class="tabular-nums">
                          {fmtMins(entry.tracked_drive_minutes)} / {fmtMins(entry.tracked_wrench_minutes)}
                        </td>
                        <td class="tabular-nums">${entry.parts_cost.toFixed(2)}</td>
                        <td class="text-bold tabular-nums">${entry.gross_margin.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
