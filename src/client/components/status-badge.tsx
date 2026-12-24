import type { JobStatus, Priority, InvoiceStatus } from "../types";

const STATUS_TONES: Record<JobStatus | InvoiceStatus, string> = {
  scheduled: "info",
  confirmed: "info",
  en_route: "enroute",
  in_progress: "warning",
  parts_pending: "parts",
  completed: "success",
  cancelled: "muted",
  draft: "muted",
  sent: "info",
  partial: "warning",
  paid: "success",
  overdue: "danger",
};

const PRIORITY_TONES: Record<Priority, string> = {
  low: "muted",
  normal: "muted",
  high: "warning",
  urgent: "danger",
};

const CUSTOM_LABELS: Partial<Record<JobStatus | InvoiceStatus, string>> = {
  en_route: "En Route",
  in_progress: "In Progress",
  parts_pending: "Parts Pending",
};

const label = (value: string) =>
  CUSTOM_LABELS[value as JobStatus | InvoiceStatus] ||
  value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");

export function StatusBadge({
  status,
  unassigned,
  customLabel,
  customColor,
}: {
  status: JobStatus | InvoiceStatus;
  unassigned?: boolean;
  customLabel?: string | null;
  customColor?: string | null;
}) {
  if (customLabel && customColor && /^#[0-9a-fA-F]{6}$/.test(customColor)) {
    return (
      <span
        class="status-badge"
        style={{
          backgroundColor: `${customColor}1f`,
          color: customColor,
          borderColor: `${customColor}4d`,
        }}
      >
        <span class="status-dot" style={{ backgroundColor: customColor }} />
        {customLabel}
      </span>
    );
  }
  if (unassigned && (status === "scheduled" || status === "confirmed")) {
    return (
      <span class="status-badge badge-unassigned">
        <span class="status-dot" />
        Unassigned
      </span>
    );
  }
  return (
    <span class={`status-badge badge-${STATUS_TONES[status] || "muted"}`}>
      <span class="status-dot" />
      {customLabel || label(status)}
    </span>
  );
}

export function PriorityBadge({ priority }: { priority: Priority }) {
  return <span class={`priority-badge badge-${PRIORITY_TONES[priority] || "muted"}`}>{label(priority)}</span>;
}

export function getDispatchStatusColor(status: JobStatus, technicianId: string | null): string {
  if (!technicianId && (status === "scheduled" || status === "confirmed")) return "#64748b";
  switch (status) {
    case "scheduled":
    case "confirmed":
      return "#2563eb";
    case "en_route":
      return "#7c3aed";
    case "in_progress":
      return "#d97706";
    case "parts_pending":
      return "#dc2626";
    case "completed":
      return "#16a34a";
    case "cancelled":
    default:
      return "#78716c";
  }
}

export function getDispatchStatusLabel(status: JobStatus, technicianId: string | null): string {
  if (!technicianId && (status === "scheduled" || status === "confirmed")) return "Unassigned";
  return label(status);
}
