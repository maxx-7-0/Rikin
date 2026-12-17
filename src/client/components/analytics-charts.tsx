import { useState } from "preact/hooks";
import { Lock, Target, X } from "lucide-preact";
import { useBackLayer } from "../hooks/use-back-layer";

export interface RevenuePeriodRow {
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

export interface QuoteFunnelStage {
  key: string;
  label: string;
  count: number;
  value: number;
  conversion_pct: number;
}

export interface QuoteFunnelData {
  stages: QuoteFunnelStage[];
  total_quotes: number;
  declined_count: number;
  approval_rate: number;
  conversion_rate: number;
  pipeline_value: number;
  avg_approval_hours: number | null;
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

export interface DonutBreakdownsData {
  brands: DonutSegment[];
  appliance_types: DonutSegment[];
  dispatch_sources: DonutSegment[];
  statuses: DonutSegment[];
}

export interface CustomFieldOptionMeta {
  field_key: string;
  display_label: string;
  field_type: string;
  options: string[];
}

export interface CustomFieldAnalyticsData {
  available_fields: CustomFieldOptionMeta[];
  selected_field_key: string | null;
  selected_field_label: string | null;
  selected_field_type: string | null;
  total_jobs: number;
  segments: DonutSegment[];
}

export interface KpiTargets {
  first_time_fix_rate: number;
  gross_margin_percent: number;
  wrench_ratio: number;
  average_ticket_value: number;
  quote_approval_rate: number;
  max_parts_turnaround_days: number;
  max_repair_turnaround_days: number;
}

function fmtMoney(n: number, cur: string, compact = false): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (compact) {
    if (abs >= 1_000_000) return `${sign}${cur}${(abs / 1_000_000).toFixed(1)}M`;
    if (abs >= 1_000) return `${sign}${cur}${(abs / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
    return `${sign}${cur}${Math.round(abs)}`;
  }
  return `${sign}${cur}${abs.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtTurnaroundDuration(hours: number | null | undefined): string {
  if (hours == null || Number.isNaN(hours)) return "—";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 24) return `${hours.toFixed(1)}h`;
  const days = hours / 24;
  return `${days.toFixed(1)}d`;
}

export function DonutBreakdownCard({
  title,
  subtitle,
  segments,
  totalJobs,
  currency,
  selectedKey,
  onSelectKey,
}: {
  title: string;
  subtitle: string;
  segments: DonutSegment[];
  totalJobs: number;
  currency: string;
  selectedKey: string;
  onSelectKey: (key: string) => void;
}) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  const totalCount = segments.reduce((sum, s) => sum + s.count, 0);
  const radius = 48;
  const strokeWidth = 17;
  const circumference = 2 * Math.PI * radius;

  const activeSegment =
    (hoveredKey && segments.find((s) => s.key === hoveredKey)) ||
    (selectedKey && segments.find((s) => s.key === selectedKey)) ||
    null;

  let cumulativeLen = 0;
  const arcs = segments.map((seg) => {
    const fraction = totalCount > 0 ? seg.count / totalCount : 0;
    const rawLen = fraction * circumference;
    const gap = segments.length > 1 && rawLen > 3 ? 1.5 : 0;
    const len = Math.max(0, rawLen - gap);
    const offset = cumulativeLen;
    cumulativeLen += rawLen;
    return { seg, len, offset };
  });

  return (
    <section class="analytics-card kpi-donut-card">
      <div class="analytics-card-head kpi-donut-head">
        <div>
          <h3>{title}</h3>
          <p class="kpi-card-hint">{subtitle}</p>
        </div>
        {selectedKey && (
          <button
            type="button"
            class="kpi-clear-filter kpi-no-print"
            onClick={() => onSelectKey("")}
          >
            Clear <X size={11} />
          </button>
        )}
      </div>

      {totalCount === 0 || segments.length === 0 ? (
        <div class="kpi-donut-empty">
          <svg viewBox="0 0 140 140" class="kpi-donut-svg" aria-hidden="true">
            <circle
              cx="70"
              cy="70"
              r={radius}
              fill="none"
              stroke="var(--border)"
              strokeWidth={strokeWidth}
            />
            <text x="70" y="68" text-anchor="middle" class="kpi-donut-center-val">
              0
            </text>
            <text x="70" y="84" text-anchor="middle" class="kpi-donut-center-sub">
              Jobs
            </text>
          </svg>
          <span class="text-muted" style={{ fontSize: "12.5px" }}>
            No jobs in selected period.
          </span>
        </div>
      ) : (
        <div class="kpi-donut-body" onMouseLeave={() => setHoveredKey(null)}>
          <div class="kpi-donut-ring-wrap">
            <svg
              viewBox="0 0 140 140"
              class="kpi-donut-svg"
              role="img"
              aria-label={`${title} breakdown chart`}
            >
              <circle
                cx="70"
                cy="70"
                r={radius}
                fill="none"
                stroke="var(--surface-sunken)"
                strokeWidth={strokeWidth}
              />
              <g transform="rotate(-90 70 70)">
                {arcs.map(({ seg, len, offset }) => {
                  const isSelected = selectedKey === seg.key;
                  const isHovered = hoveredKey === seg.key;
                  const dimmed = Boolean((hoveredKey && !isHovered) || (selectedKey && !isSelected && !isHovered));
                  return (
                    <circle
                      key={seg.key}
                      cx="70"
                      cy="70"
                      r={radius}
                      fill="none"
                      stroke={seg.color}
                      strokeWidth={isHovered || isSelected ? strokeWidth + 3 : strokeWidth}
                      strokeDasharray={`${len.toFixed(2)} ${(circumference - len).toFixed(2)}`}
                      strokeDashoffset={(-offset).toFixed(2)}
                      opacity={dimmed ? 0.38 : 1}
                      class={`kpi-donut-arc${seg.filterable ? " is-clickable" : ""}`}
                      tabIndex={seg.filterable ? 0 : -1}
                      role={seg.filterable ? "button" : undefined}
                      aria-label={`${seg.label}: ${seg.count} jobs (${seg.share_pct}%)`}
                      onMouseEnter={() => setHoveredKey(seg.key)}
                      onFocus={() => setHoveredKey(seg.key)}
                      onBlur={() => setHoveredKey(null)}
                      onClick={() => {
                        if (!seg.filterable) return;
                        onSelectKey(isSelected ? "" : seg.key);
                      }}
                      onKeyDown={(e) => {
                        if (!seg.filterable) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectKey(isSelected ? "" : seg.key);
                        }
                      }}
                    />
                  );
                })}
              </g>
              <text x="70" y="67" text-anchor="middle" class="kpi-donut-center-val tabular-nums">
                {activeSegment ? activeSegment.count : totalJobs}
              </text>
              <text x="70" y="83" text-anchor="middle" class="kpi-donut-center-sub tabular-nums">
                {activeSegment ? `${activeSegment.share_pct.toFixed(0)}% share` : "Total Jobs"}
              </text>
            </svg>

            {activeSegment && (
              <div class="kpi-donut-tooltip" role="status">
                <div class="kpi-donut-tooltip-title">
                  <span class="kpi-color-mark" style={{ backgroundColor: activeSegment.color }} />
                  <strong>{activeSegment.label}</strong>
                </div>
                <div class="kpi-donut-tooltip-meta tabular-nums">
                  <span>{activeSegment.count} jobs ({activeSegment.share_pct.toFixed(1)}%)</span>
                  <span>{fmtMoney(activeSegment.revenue, currency)} rev</span>
                  {activeSegment.avg_turnaround_hours !== null && (
                    <span>{fmtTurnaroundDuration(activeSegment.avg_turnaround_hours)} avg turn</span>
                  )}
                </div>
              </div>
            )}
          </div>

          <ul class="kpi-donut-legend">
            {segments.slice(0, 6).map((seg) => {
              const isSelected = selectedKey === seg.key;
              const isHovered = hoveredKey === seg.key;
              return (
                <li key={seg.key}>
                  <button
                    type="button"
                    disabled={!seg.filterable}
                    class={`kpi-donut-legend-btn${isSelected ? " active" : ""}${isHovered ? " hovered" : ""}`}
                    onMouseEnter={() => setHoveredKey(seg.key)}
                    onMouseLeave={() => setHoveredKey(null)}
                    onClick={() => {
                      if (!seg.filterable) return;
                      onSelectKey(isSelected ? "" : seg.key);
                    }}
                  >
                    <span class="kpi-donut-legend-left">
                      <span class="kpi-color-mark" style={{ backgroundColor: seg.color }} />
                      <span class="kpi-donut-legend-label">{seg.label}</span>
                    </span>
                    <span class="kpi-donut-legend-nums tabular-nums">
                      <strong>{seg.count}</strong>
                      <span class="text-muted">({seg.share_pct.toFixed(0)}%)</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

export function CustomFieldAnalyzerCard({
  analyzer,
  currency,
  selectedFieldKey,
  selectedValue,
  onFieldChange,
  onSelectValue,
}: {
  analyzer: CustomFieldAnalyticsData | undefined;
  currency: string;
  selectedFieldKey: string;
  selectedValue: string;
  onFieldChange: (fieldKey: string) => void;
  onSelectValue: (val: string) => void;
}) {
  const fields = analyzer?.available_fields || [];
  const activeFieldKey = selectedFieldKey || analyzer?.selected_field_key || fields[0]?.field_key || "";
  const segments = analyzer?.segments || [];
  const maxCount = Math.max(1, ...segments.map((s) => s.count));

  return (
    <section class="analytics-card kpi-print-break">
      <div class="analytics-card-head">
        <div>
          <h2>Custom Field Performance Analyzer</h2>
          <p class="kpi-card-hint">
            Analyze job volume, revenue, gross margin, and repair turnaround by any Admin dropdown or tag. Click any row to filter.
          </p>
        </div>
        <div class="kpi-analyzer-controls kpi-no-print">
          {fields.length > 0 && (
            <select
              aria-label="Analyze custom field"
              class="form-input kpi-compact-input"
              value={activeFieldKey}
              onChange={(e) => onFieldChange((e.target as HTMLSelectElement).value)}
            >
              {fields.map((f) => (
                <option key={f.field_key} value={f.field_key}>
                  {f.display_label}
                </option>
              ))}
            </select>
          )}
          {selectedValue && (
            <button type="button" class="kpi-clear-filter" onClick={() => onSelectValue("")}>
              {selectedValue} <X size={11} />
            </button>
          )}
        </div>
      </div>

      {fields.length === 0 ? (
        <div class="kpi-chart-empty">
          No active Admin dropdown, multi-select, or checkbox custom fields configured for Jobs yet.
        </div>
      ) : segments.length === 0 ? (
        <div class="kpi-chart-empty">No jobs matched the active filters for this field.</div>
      ) : (
        <div class="table-scroll">
          <table class="table kpi-analyzer-table">
            <thead>
              <tr>
                <th>{analyzer?.selected_field_label || "Value"}</th>
                <th style={{ minWidth: "160px" }}>Volume Share</th>
                <th class="text-right">Jobs</th>
                <th class="text-right">Revenue</th>
                <th class="text-right">Avg Ticket</th>
                <th class="text-right">Margin</th>
                <th class="text-right">Avg Turnaround</th>
              </tr>
            </thead>
            <tbody>
              {segments.map((seg) => {
                const isSelected = selectedValue === seg.key;
                const barWidth = Math.max(4, Math.round((seg.count / maxCount) * 100));
                return (
                  <tr
                    key={seg.key}
                    class={`table-row clickable${isSelected ? " kpi-row-selected" : ""}`}
                    onClick={() => onSelectValue(isSelected ? "" : seg.key)}
                  >
                    <td>
                      <div class="kpi-tech-cell">
                        <span class="kpi-color-mark" style={{ backgroundColor: seg.color }} />
                        <strong>{seg.label}</strong>
                        {isSelected && <span class="kpi-filter-marker">Filtered</span>}
                      </div>
                    </td>
                    <td>
                      <div class="kpi-mini-ratio">
                        <div class="kpi-mini-ratio-track">
                          <div
                            class="kpi-mini-ratio-fill"
                            style={{ width: `${barWidth}%`, backgroundColor: seg.color }}
                          />
                        </div>
                        <span class="tabular-nums text-muted" style={{ fontSize: "11.5px", minWidth: "38px" }}>
                          {seg.share_pct.toFixed(0)}%
                        </span>
                      </div>
                    </td>
                    <td class="text-right tabular-nums">
                      <strong>{seg.count}</strong>{" "}
                      <span class="text-muted">({seg.completed_jobs} done)</span>
                    </td>
                    <td class="text-right tabular-nums text-bold">{fmtMoney(seg.revenue, currency)}</td>
                    <td class="text-right tabular-nums">{fmtMoney(seg.avg_ticket, currency)}</td>
                    <td class="text-right tabular-nums">{seg.gross_margin_percent.toFixed(1)}%</td>
                    <td class="text-right tabular-nums">{fmtTurnaroundDuration(seg.avg_turnaround_hours)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function RevenueProfitChart({
  periods,
  currency,
  granularity,
  onGranularityChange,
}: {
  periods: RevenuePeriodRow[];
  currency: string;
  granularity: "month" | "week";
  onGranularityChange: (g: "month" | "week") => void;
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const hasData = periods.some((p) => p.revenue > 0 || p.invoiced > 0 || p.parts_cogs > 0);
  const maxVal = Math.max(
    100,
    ...periods.map((p) => Math.max(p.revenue, p.invoiced, p.gross_profit)),
  );
  const magnitude = Math.pow(10, Math.floor(Math.log10(maxVal)));
  const niceMax = Math.ceil(maxVal / magnitude) * magnitude;

  const svgW = 640;
  const svgH = 248;
  const padL = 54;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const count = Math.max(1, periods.length);
  const slotW = plotW / count;
  const barW = Math.max(6, Math.min(20, slotW * 0.28));

  const yFor = (val: number) => {
    const clamped = Math.max(0, val);
    return padT + plotH - (clamped / niceMax) * plotH;
  };

  const profitPoints = periods
    .map((p, idx) => {
      const cx = padL + idx * slotW + slotW / 2;
      const cy = yFor(p.gross_profit);
      return `${cx.toFixed(1)},${cy.toFixed(1)}`;
    })
    .join(" ");

  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const hovered = hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < periods.length ? periods[hoveredIdx] : null;
  const tooltipLeftPct =
    hoveredIdx !== null && periods.length > 0 ? Math.min(80, Math.max(20, ((hoveredIdx + 0.5) / periods.length) * 100)) : 50;

  return (
    <section class="analytics-card kpi-chart-card">
      <div class="analytics-card-head">
        <div>
          <h2>Revenue, Invoiced &amp; Gross Profit</h2>
          <p class="kpi-card-hint">Hover any period for landed COGS, margin, and job volume.</p>
        </div>
        <div class="kpi-seg-group kpi-no-print" role="group" aria-label="Chart granularity">
          <button
            type="button"
            class={`kpi-seg-btn${granularity === "month" ? " active" : ""}`}
            onClick={() => onGranularityChange("month")}
          >
            Monthly
          </button>
          <button
            type="button"
            class={`kpi-seg-btn${granularity === "week" ? " active" : ""}`}
            onClick={() => onGranularityChange("week")}
          >
            Weekly
          </button>
        </div>
      </div>

      <div class="kpi-chart-legend">
        <span><i class="kpi-swatch rev" /> Revenue</span>
        <span><i class="kpi-swatch inv" /> Invoiced</span>
        <span><i class="kpi-swatch profit" /> Gross Profit</span>
      </div>

      {!hasData || periods.length === 0 ? (
        <div class="kpi-chart-empty">
          No completed jobs or invoices recorded in this period.
        </div>
      ) : (
        <div class="kpi-svg-wrap" onMouseLeave={() => setHoveredIdx(null)}>
          <svg
            viewBox={`0 0 ${svgW} ${svgH}`}
            class="kpi-svg-chart"
            role="img"
            aria-label="Revenue, invoiced total, and gross profit by period"
          >
            {ticks.map((t) => {
              const val = niceMax * t;
              const y = padT + plotH - t * plotH;
              return (
                <g key={t}>
                  <line x1={padL} y1={y} x2={svgW - padR} y2={y} class="kpi-grid-line" />
                  <text x={padL - 8} y={y + 3.5} text-anchor="end" class="kpi-axis-label">
                    {fmtMoney(val, currency, true)}
                  </text>
                </g>
              );
            })}

            {periods.map((p, idx) => {
              const x0 = padL + idx * slotW;
              const cx = x0 + slotW / 2;
              const revY = yFor(p.revenue);
              const invY = yFor(p.invoiced);
              const revH = Math.max(0, padT + plotH - revY);
              const invH = Math.max(0, padT + plotH - invY);
              const isHover = hoveredIdx === idx;
              const showLabel =
                periods.length <= 10 || idx === 0 || idx === periods.length - 1 || idx % Math.ceil(periods.length / 8) === 0;

              return (
                <g
                  key={p.period}
                  class="kpi-bar-group"
                  tabIndex={0}
                  role="button"
                  aria-label={`${p.label}: Revenue ${fmtMoney(p.revenue, currency)}, Invoiced ${fmtMoney(p.invoiced, currency)}, Gross Profit ${fmtMoney(p.gross_profit, currency)}`}
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onFocus={() => setHoveredIdx(idx)}
                  onBlur={() => setHoveredIdx(null)}
                >
                  <rect
                    x={x0 + 2}
                    y={padT}
                    width={Math.max(4, slotW - 4)}
                    height={plotH}
                    rx={4}
                    class={`kpi-slot-bg${isHover ? " active" : ""}`}
                  />
                  <rect
                    x={cx - barW - 1.5}
                    y={revY}
                    width={barW}
                    height={revH}
                    rx={2}
                    class="kpi-bar-rev"
                  />
                  <rect
                    x={cx + 1.5}
                    y={invY}
                    width={barW}
                    height={invH}
                    rx={2}
                    class="kpi-bar-inv"
                  />
                  {showLabel && (
                    <text x={cx} y={svgH - 10} text-anchor="middle" class={`kpi-axis-label${isHover ? " active" : ""}`}>
                      {p.label}
                    </text>
                  )}
                </g>
              );
            })}

            {periods.length > 1 && (
              <polyline fill="none" points={profitPoints} class="kpi-profit-line" />
            )}
            {periods.map((p, idx) => {
              const cx = padL + idx * slotW + slotW / 2;
              const cy = yFor(p.gross_profit);
              const isHover = hoveredIdx === idx;
              return (
                <circle
                  key={`pt-${p.period}`}
                  cx={cx}
                  cy={cy}
                  r={isHover ? 4.8 : 3.2}
                  class={`kpi-profit-dot${isHover ? " active" : ""}`}
                  pointer-events="none"
                />
              );
            })}
          </svg>

          {hovered && (
            <div class="kpi-tooltip" style={{ left: `${tooltipLeftPct}%` }}>
              <div class="kpi-tooltip-head">
                <strong>{hovered.label}</strong>
                <span class="tabular-nums">{hovered.jobs_completed} completed job{hovered.jobs_completed === 1 ? "" : "s"}</span>
              </div>
              <div class="kpi-tooltip-grid">
                <span>Revenue</span>
                <strong class="tabular-nums">{fmtMoney(hovered.revenue, currency)}</strong>
                <span>Invoiced</span>
                <strong class="tabular-nums">{fmtMoney(hovered.invoiced, currency)}</strong>
                <span>Parts COGS</span>
                <strong class="tabular-nums">{fmtMoney(hovered.parts_cogs, currency)}</strong>
                <span>Gross Profit</span>
                <strong class="tabular-nums kpi-tone-pos">
                  {fmtMoney(hovered.gross_profit, currency)} ({hovered.margin_percent.toFixed(1)}%)
                </strong>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function QuoteFunnelChart({
  funnel,
  currency,
  approvalTarget,
  onOpenQuotes,
}: {
  funnel: QuoteFunnelData;
  currency: string;
  approvalTarget: number;
  onOpenQuotes: () => void;
}) {
  const maxCount = Math.max(1, funnel.stages[0]?.count || 0);
  const approvalTone =
    funnel.total_quotes === 0
      ? "neutral"
      : funnel.approval_rate >= approvalTarget
        ? "pos"
        : funnel.approval_rate >= approvalTarget - 10
          ? "warn"
          : "neg";

  const fmtApprovalTime = (hours: number | null) => {
    if (hours === null) return "—";
    if (hours < 24) return `${hours.toFixed(1)}h`;
    return `${(hours / 24).toFixed(1)}d`;
  };

  return (
    <section class="analytics-card">
      <div class="analytics-card-head">
        <div>
          <h2>Quote-to-Job Conversion Funnel</h2>
          <p class="kpi-card-hint">
            Approval {funnel.approval_rate.toFixed(1)}% (target {approvalTarget}%) ·{" "}
            <span class={`kpi-tone-${approvalTone}`}>
              {funnel.total_quotes === 0
                ? "No quotes in range"
                : approvalTone === "pos"
                  ? "On track"
                  : approvalTone === "warn"
                    ? "Watch"
                    : "Below target"}
            </span>
          </p>
        </div>
        <button type="button" class="btn btn-sm kpi-no-print" onClick={onOpenQuotes}>
          View Quotes
        </button>
      </div>

      <div class="kpi-funnel-metrics">
        <div>
          <span class="kpi-mini-label">Open Pipeline</span>
          <strong class="tabular-nums">{fmtMoney(funnel.pipeline_value, currency)}</strong>
        </div>
        <div>
          <span class="kpi-mini-label">Conversion Rate</span>
          <strong class="tabular-nums">{funnel.conversion_rate.toFixed(1)}%</strong>
        </div>
        <div>
          <span class="kpi-mini-label">Avg Approval Time</span>
          <strong class="tabular-nums">{fmtApprovalTime(funnel.avg_approval_hours)}</strong>
        </div>
        <div>
          <span class="kpi-mini-label">Declined</span>
          <strong class="tabular-nums">{funnel.declined_count}</strong>
        </div>
      </div>

      {funnel.total_quotes === 0 ? (
        <div class="kpi-chart-empty">
          No quotes created in this date range. Send estimates from Jobs or Quotes to track conversion.
        </div>
      ) : (
        <div class="kpi-funnel-list">
          {funnel.stages.map((st, idx) => {
            const widthPct = st.count === 0 ? 0 : Math.max(8, Math.round((st.count / maxCount) * 100));
            return (
              <div key={st.key} class="kpi-funnel-row">
                <div class="kpi-funnel-meta">
                  <span class="kpi-funnel-stage">{st.label}</span>
                  <span class="kpi-funnel-nums tabular-nums">
                    <strong>{st.count}</strong> · {fmtMoney(st.value, currency, true)}
                    {idx > 0 && <span class="text-muted"> · {st.conversion_pct.toFixed(0)}% step</span>}
                  </span>
                </div>
                <div class="kpi-funnel-track">
                  <div
                    class={`kpi-funnel-fill stage-${idx}`}
                    style={{ width: `${widthPct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function KpiTargetsModal({
  targets,
  currency,
  adminUnlocked,
  onUnlockAdminPin,
  onSave,
  onClose,
}: {
  targets: KpiTargets;
  currency: string;
  adminUnlocked: boolean;
  onUnlockAdminPin: () => void;
  onSave: (next: KpiTargets) => Promise<void>;
  onClose: () => void;
}) {
  const [form, setForm] = useState<KpiTargets>({ ...targets });
  const [saving, setSaving] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useBackLayer({
    open: true,
    id: "kpi-targets-modal",
    onClose,
    disabled: saving,
  });

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    setLocalError(null);
    setSaving(true);
    try {
      await onSave(form);
      onClose();
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal kpi-targets-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <div class="kpi-modal-title">
            <Target size={16} />
            <h2>KPI Target Goals</h2>
          </div>
          <button type="button" class="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div class="modal-body">
            <p class="text-muted" style={{ fontSize: "13px", marginBottom: "12px" }}>
              Set company benchmarks to surface on-track, watch, and below-target indicators across the Executive KPIs view.
            </p>

            {!adminUnlocked && (
              <div class="kpi-pin-banner">
                <span><Lock size={14} /> Admin PIN confirmation is required to save KPI target changes.</span>
                <button type="button" class="btn btn-sm btn-primary" onClick={onUnlockAdminPin}>
                  Unlock with PIN
                </button>
              </div>
            )}

            {localError && <div class="alert alert-danger">{localError}</div>}

            <div class="kpi-targets-grid">
              <label class="form-group">
                <span>First-Time Fix Target (%)</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  class="form-input tabular-nums"
                  value={form.first_time_fix_rate}
                  onInput={(e) => setForm({ ...form, first_time_fix_rate: Number((e.target as HTMLInputElement).value) })}
                />
              </label>

              <label class="form-group">
                <span>Gross Margin Target (%)</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  class="form-input tabular-nums"
                  value={form.gross_margin_percent}
                  onInput={(e) => setForm({ ...form, gross_margin_percent: Number((e.target as HTMLInputElement).value) })}
                />
              </label>

              <label class="form-group">
                <span>Wrench Ratio Target (%)</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  class="form-input tabular-nums"
                  value={form.wrench_ratio}
                  onInput={(e) => setForm({ ...form, wrench_ratio: Number((e.target as HTMLInputElement).value) })}
                />
              </label>

              <label class="form-group">
                <span>Average Ticket Target ({currency})</span>
                <input
                  type="number"
                  min={0}
                  max={100000}
                  step={10}
                  class="form-input tabular-nums"
                  value={form.average_ticket_value}
                  onInput={(e) => setForm({ ...form, average_ticket_value: Number((e.target as HTMLInputElement).value) })}
                />
              </label>

              <label class="form-group">
                <span>Quote Approval Target (%)</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  class="form-input tabular-nums"
                  value={form.quote_approval_rate}
                  onInput={(e) => setForm({ ...form, quote_approval_rate: Number((e.target as HTMLInputElement).value) })}
                />
              </label>

              <label class="form-group">
                <span>Max Parts Turnaround (Days)</span>
                <input
                  type="number"
                  min={0.5}
                  max={60}
                  step={0.5}
                  class="form-input tabular-nums"
                  value={form.max_parts_turnaround_days}
                  onInput={(e) =>
                    setForm({ ...form, max_parts_turnaround_days: Number((e.target as HTMLInputElement).value) })
                  }
                />
              </label>

              <label class="form-group">
                <span>Max Repair Turnaround (Days)</span>
                <input
                  type="number"
                  min={0.25}
                  max={60}
                  step={0.25}
                  class="form-input tabular-nums"
                  value={form.max_repair_turnaround_days}
                  onInput={(e) =>
                    setForm({ ...form, max_repair_turnaround_days: Number((e.target as HTMLInputElement).value) })
                  }
                />
              </label>
            </div>
          </div>

          <div class="modal-footer">
            <button type="button" class="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={saving || !adminUnlocked}>
              {saving ? "Saving..." : "Save Targets"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
