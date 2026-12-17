import { useState } from "preact/hooks";
import { CheckCircle2, ExternalLink, MessageSquareWarning, RotateCcw, Star, X } from "lucide-preact";
import { useBackLayer } from "../hooks/use-back-layer";

export interface LowRatingFeedbackItem {
  id: number;
  work_order_id: string;
  job_identifier: string | null;
  customer_id: string;
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  rating: number;
  private_feedback: string | null;
  google_link_shown: number;
  responded_at: string | null;
  resolved_at: string | null;
  resolved_by_name: string | null;
}

function formatWhen(iso?: string | null): string {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function CustomerFeedbackDrawer({
  open,
  items,
  openCount,
  resolvedCount,
  loading,
  onClose,
  onResolve,
  onOpenJob,
}: {
  open: boolean;
  items: LowRatingFeedbackItem[];
  openCount: number;
  resolvedCount: number;
  loading: boolean;
  onClose: () => void;
  onResolve: (id: number, resolved: boolean) => Promise<void>;
  onOpenJob: (jobId: string) => void;
}) {
  const [filter, setFilter] = useState<"open" | "resolved">("open");
  const [busyId, setBusyId] = useState<number | null>(null);

  useBackLayer({
    open,
    id: "customer-feedback-drawer",
    disabled: busyId !== null,
    onClose,
  });

  if (!open) return null;

  const filtered = items.filter((item) =>
    filter === "open" ? !item.resolved_at : Boolean(item.resolved_at),
  );

  const handleToggleResolve = async (item: LowRatingFeedbackItem, nextResolved: boolean) => {
    setBusyId(item.id);
    try {
      await onResolve(item.id, nextResolved);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div class="feedback-drawer-backdrop" role="dialog" aria-modal="true" aria-label="Customer Feedback">
      <div class="feedback-drawer-scrim" onClick={onClose} />
      <aside class="feedback-drawer-panel">
        <div class="feedback-drawer-header">
          <div class="feedback-drawer-title-group">
            <MessageSquareWarning size={18} />
            <div>
              <h2>Customer Feedback</h2>
              <p class="text-muted" style={{ fontSize: 12.5, margin: 0 }}>
                1–3 star private responses needing manager follow-up
              </p>
            </div>
          </div>
          <button type="button" class="btn btn-sm" onClick={onClose} aria-label="Close Customer Feedback drawer">
            <X size={15} />
          </button>
        </div>

        <div class="feedback-drawer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={filter === "open"}
            class={`feedback-tab-btn${filter === "open" ? " is-active" : ""}`}
            onClick={() => setFilter("open")}
          >
            Open <span class="tabular-nums">({openCount})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "resolved"}
            class={`feedback-tab-btn${filter === "resolved" ? " is-active" : ""}`}
            onClick={() => setFilter("resolved")}
          >
            Resolved <span class="tabular-nums">({resolvedCount})</span>
          </button>
        </div>

        <div class="feedback-drawer-body">
          {loading ? (
            <div class="empty-state">Loading customer feedback...</div>
          ) : filtered.length === 0 ? (
            <div class="empty-state">
              {filter === "open"
                ? "No open 1–3 star feedback items. Everything is caught up."
                : "No resolved feedback items yet."}
            </div>
          ) : (
            <div class="feedback-list">
              {filtered.map((item) => {
                const isResolved = Boolean(item.resolved_at);
                const isUrgent = item.rating === 1;
                return (
                  <article key={item.id} class="feedback-item-card">
                    <div class="feedback-item-top">
                      <div class="feedback-item-identity">
                        <strong>{item.customer_name || "Customer"}</strong>
                        <span class="text-muted" style={{ fontSize: 12 }}>
                          {item.job_identifier ? ` · ${item.job_identifier}` : ""} ·{" "}
                          <span class="tabular-nums">{formatWhen(item.responded_at)}</span>
                        </span>
                      </div>
                      <span
                        class={`feedback-rating-label tabular-nums${isUrgent ? " is-urgent" : ""}`}
                        aria-label={`Rated ${item.rating} out of 5 stars`}
                      >
                        <Star size={13} fill="currentColor" /> {item.rating}/5
                      </span>
                    </div>

                    {(item.customer_phone || item.customer_email) && (
                      <div class="feedback-item-contact text-muted">
                        {[item.customer_phone, item.customer_email].filter(Boolean).join(" · ")}
                      </div>
                    )}

                    <p class="feedback-item-message">
                      {item.private_feedback?.trim() || "No written comment submitted."}
                    </p>

                    <div class="feedback-item-footer">
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => {
                          onClose();
                          onOpenJob(item.work_order_id);
                        }}
                      >
                        <ExternalLink size={13} /> Open Ticket
                      </button>

                      {isResolved ? (
                        <div class="feedback-resolved-meta">
                          <span class="text-muted" style={{ fontSize: 12 }}>
                            Resolved {item.resolved_by_name ? `by ${item.resolved_by_name}` : ""} ·{" "}
                            <span class="tabular-nums">{formatWhen(item.resolved_at)}</span>
                          </span>
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={busyId === item.id}
                            onClick={() => void handleToggleResolve(item, false)}
                          >
                            <RotateCcw size={13} /> Reopen
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          class="btn btn-primary btn-sm"
                          disabled={busyId === item.id}
                          onClick={() => void handleToggleResolve(item, true)}
                        >
                          <CheckCircle2 size={13} /> {busyId === item.id ? "Saving..." : "Mark Resolved"}
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
