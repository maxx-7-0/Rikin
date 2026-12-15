import { useApp } from "../context";
import { StatusBadge } from "./status-badge";
import { EntityTagBadges } from "./entity-tags-picker";
import { Trash2 } from "lucide-preact";
import type { Job } from "../types";

export function JobRow({
  job,
  selected = false,
  onToggleSelect,
}: {
  job: Job;
  selected?: boolean;
  onToggleSelect?: (jobId: string) => void;
}) {
  const { navigate, deleteJob, isAgent } = useApp();
  const helpers = job.helper_technicians || [];

  return (
    <tr class={`table-row clickable${selected ? " is-selected-row" : ""}`} onClick={() => navigate(`/jobs/${job.id}`)}>
      {onToggleSelect && (
        <td class="col-checkbox" onClick={(e) => e.stopPropagation()}>
          <input
            type="checkbox"
            checked={selected}
            aria-label={`Select ${job.identifier}`}
            onChange={() => onToggleSelect(job.id)}
          />
        </td>
      )}
      <td><span class="identifier">{job.identifier}</span></td>
      <td>{job.scheduled_date}</td>
      <td class="text-muted">{job.scheduled_time}</td>
      <td>
        <div class="table-cell-with-tags">
          <span>{job.customer_name || "—"}</span>
          <EntityTagBadges tags={job.tags} maxVisible={2} />
          {job.sla_warning?.level === "overdue" && (
            <span class="op-inline-cue is-overdue" title={job.sla_warning.reason}>SLA Overdue</span>
          )}
          {job.repeat_repair_job && (
            <span class="op-inline-cue is-repeat" title={`Prior job ${job.repeat_repair_job.identifier} (${job.repeat_repair_job.scheduled_date})`}>
              Repeat 30d
            </span>
          )}
          {(job.warranty_status === "active" || job.warranty_status === "expiring_soon") && (
            <span class="op-inline-cue is-warranty" title={job.warranty_end ? `Warranty thru ${job.warranty_end}` : "Active warranty"}>
              {job.warranty_status === "expiring_soon" ? "Warranty Expiring" : "Warranty"}
            </span>
          )}
        </div>
      </td>
      <td>
        {job.service_type_name ? (
          <span class="service-pill" style={{ borderColor: job.service_type_color || "var(--text-muted)" }}>
            <span class="service-dot" style={{ background: job.service_type_color || "var(--text-muted)" }} />
            {job.service_type_name}
          </span>
        ) : (
          <span class="text-muted">—</span>
        )}
      </td>
      <td>
        <div class="job-tech-cell">
          {job.technician_name ? (
            <span class="tech-pill" style={{ borderColor: job.technician_color || "var(--text-muted)" }}>
              <span class="tech-dot" style={{ background: job.technician_color || "var(--text-muted)" }} />
              {job.technician_name}
            </span>
          ) : (
            <span class="text-muted">Unassigned</span>
          )}
          {helpers.length > 0 && (
            <span
              class="job-helper-count tabular-nums"
              title={`Assisting: ${helpers.map((h) => h.name).join(", ")}`}
            >
              +{helpers.length} helper{helpers.length === 1 ? "" : "s"}
            </span>
          )}
        </div>
      </td>
      <td><StatusBadge status={job.status} /></td>
      <td class="text-right tabular-nums">${job.price.toFixed(2)}</td>
      {isAgent && (
        <td>
          <button
            class="btn-icon danger"
            onClick={(e) => { e.stopPropagation(); deleteJob(job.id); }}
          >
            <Trash2 size={14} />
          </button>
        </td>
      )}
    </tr>
  );
}
