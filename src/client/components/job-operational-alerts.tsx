import { AlertTriangle, Clock, RefreshCw, ShieldCheck } from "lucide-preact";
import { useApp } from "../context";
import type { Job } from "../types";

export function JobOperationalAlerts({
  job,
  compact = false,
}: {
  job: Job;
  compact?: boolean;
}) {
  const { navigate } = useApp();

  const sla = job.sla_warning;
  const showSla = sla && (sla.level === "overdue" || sla.level === "due_soon");
  const repeat = job.repeat_repair_job;
  const warrantyStatus = job.warranty_status || "none";
  const showWarranty = warrantyStatus !== "none";

  if (!showSla && !repeat && !showWarranty) return null;

  return (
    <div class={`op-alerts-stack${compact ? " is-compact" : ""}`} role="status" aria-label="Operational alerts">
      {showSla && (
        <div class={`op-alert-strip is-${sla.level}`}>
          <Clock size={14} />
          <div class="op-alert-text">
            <strong>{sla.level === "overdue" ? "SLA Overdue" : "SLA Due Soon"}</strong>
            <span>{sla.reason}</span>
          </div>
        </div>
      )}

      {repeat && (
        <div class="op-alert-strip is-repeat">
          <RefreshCw size={14} />
          <div class="op-alert-text">
            <strong>Repeat Callback (30d)</strong>
            <span>
              Same equipment serviced on{" "}
              <button
                type="button"
                class="op-alert-link mono-num"
                onClick={() => navigate(`/jobs/${repeat.id}`)}
              >
                {repeat.identifier}
              </button>{" "}
              ({repeat.scheduled_date})
            </span>
          </div>
        </div>
      )}

      {showWarranty && (
        <div class={`op-alert-strip is-warranty-${warrantyStatus}`}>
          {warrantyStatus === "expired" ? <AlertTriangle size={14} /> : <ShieldCheck size={14} />}
          <div class="op-alert-text">
            <strong>
              {warrantyStatus === "active"
                ? "Under Warranty"
                : warrantyStatus === "expiring_soon"
                  ? "Warranty Expiring Soon"
                  : "Warranty Expired"}
            </strong>
            <span class="tabular-nums">
              {job.warranty_end ? `Thru ${job.warranty_end}` : "Coverage recorded"}
              {job.warranty_provider ? ` · ${job.warranty_provider}` : ""}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
