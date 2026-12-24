import { useCallback, useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  FileText,
  Mail,
  Printer,
  Send,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";

export interface ServiceReportStatusState {
  ticket_id: string;
  job_identifier: string;
  customer_name: string;
  customer_email: string;
  company_name: string;
  service_report_published: boolean;
  service_report_published_at: string | null;
  service_report_published_by_name: string | null;
  service_report_sent_at: string | null;
  service_report_sent_by_name: string | null;
  service_report_updated_since_publish: boolean;
  can_publish?: boolean;
  can_send?: boolean;
}

function fmtMetaTime(iso?: string | null): string {
  if (!iso) return "";
  const norm = iso.includes("T") ? iso : iso.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ms = Date.parse(withTz);
  if (Number.isNaN(ms)) return "";
  return new Date(ms).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function ServiceReportCard({
  ticketId,
  jobIdentifier,
  customerEmail,
  compact = false,
  disabled = false,
  onPreview,
  onUpdated,
}: {
  ticketId: string;
  jobIdentifier: string;
  customerEmail?: string | null;
  compact?: boolean;
  disabled?: boolean;
  onPreview?: () => void;
  onUpdated?: () => void;
}) {
  const { hasPermission } = useApp();
  const clientCanPublish = hasPermission("action.report.publish");
  const clientCanSend = hasPermission("action.report.send");

  const [status, setStatus] = useState<ServiceReportStatusState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyPublish, setBusyPublish] = useState(false);
  const [showSendModal, setShowSendModal] = useState(false);
  const [sendSubject, setSendSubject] = useState("");
  const [sendNote, setSendNote] = useState("");
  const [includePortalLink, setIncludePortalLink] = useState(true);
  const [busySend, setBusySend] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  useBackLayer({
    open: showSendModal,
    id: `send-service-report-${ticketId}`,
    onClose: () => {
      if (!busySend) setShowSendModal(false);
    },
  });

  const loadStatus = useCallback(async () => {
    if (!ticketId) return;
    setLoading(true);
    try {
      const res = await api<ServiceReportStatusState>("GET", `/api/tickets/${ticketId}/service-report/status`);
      setStatus(res);
    } catch {
      // Offline or unavailable: fall back cleanly
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }, [ticketId]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const canPublish = status?.can_publish ?? clientCanPublish;
  const canSend = status?.can_send ?? clientCanSend;

  // Hide card completely for staff lacking both permissions
  if (!canPublish && !canSend) return null;

  const effectiveEmail = (status?.customer_email || customerEmail || "").trim();
  const hasValidEmail = Boolean(effectiveEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(effectiveEmail));
  const isPublished = Boolean(status?.service_report_published);
  const isUpdatedSince = Boolean(status?.service_report_updated_since_publish);
  const sentAt = status?.service_report_sent_at || null;
  const publishedAt = status?.service_report_published_at || null;

  let badgeLabel = "Draft (Hidden)";
  let badgeClass = "sr-status-draft";
  if (isPublished && isUpdatedSince) {
    badgeLabel = "Updated Since Last Send";
    badgeClass = "sr-status-updated";
  } else if (isPublished && sentAt) {
    badgeLabel = "Sent to Customer";
    badgeClass = "sr-status-sent";
  } else if (isPublished) {
    badgeLabel = "Published in Portal";
    badgeClass = "sr-status-published";
  }

  const handleTogglePublish = async () => {
    if (disabled || busyPublish) return;
    setBusyPublish(true);
    setFeedback(null);
    try {
      const next = !isPublished;
      const res = await api<ServiceReportStatusState & { ok: boolean }>(
        "POST",
        `/api/tickets/${ticketId}/service-report/publish`,
        { published: next },
      );
      setStatus((prev) => ({ ...(prev || res), ...res }));
      setFeedback({
        kind: "ok",
        text: next
          ? "Service Report is now visible in the Customer Portal (no email sent)."
          : "Service Report hidden from the Customer Portal.",
      });
      onUpdated?.();
    } catch (err) {
      setFeedback({ kind: "err", text: (err as Error).message });
    } finally {
      setBusyPublish(false);
    }
  };

  const openSendModal = () => {
    const company = status?.company_name || "Rikin";
    setSendSubject(`Service Report Ready: ${jobIdentifier} — ${company}`);
    setSendNote("");
    setIncludePortalLink(true);
    setFeedback(null);
    setShowSendModal(true);
  };

  const handleConfirmSend = async (e: Event) => {
    e.preventDefault();
    if (disabled || busySend) return;
    setBusySend(true);
    setFeedback(null);
    try {
      const res = await api<ServiceReportStatusState & { ok: boolean; message?: string }>(
        "POST",
        `/api/tickets/${ticketId}/service-report/send`,
        {
          subject: sendSubject.trim(),
          note: sendNote.trim(),
          include_portal_link: includePortalLink,
        },
      );
      setStatus((prev) => ({ ...(prev || res), ...res }));
      setShowSendModal(false);
      setFeedback({
        kind: "ok",
        text: res.message || `Service Report PDF sent to ${effectiveEmail}.`,
      });
      onUpdated?.();
    } catch (err) {
      setFeedback({ kind: "err", text: (err as Error).message });
    } finally {
      setBusySend(false);
    }
  };

  const metaParts: string[] = [];
  if (sentAt) {
    metaParts.push(
      `Last sent ${fmtMetaTime(sentAt)}${status?.service_report_sent_by_name ? ` by ${status.service_report_sent_by_name}` : ""}`,
    );
  } else if (isPublished && publishedAt) {
    metaParts.push(
      `Published ${fmtMetaTime(publishedAt)}${status?.service_report_published_by_name ? ` by ${status.service_report_published_by_name}` : ""}`,
    );
  } else {
    metaParts.push("Hidden from Customer Portal until published or emailed");
  }

  return (
    <div class={`sr-control-card${compact ? " is-compact" : ""}`}>
      <div class="sr-control-head">
        <div class="sr-control-title-wrap">
          <div class="sr-control-title">
            <FileText size={15} />
            <span>Service Report</span>
          </div>
          <span class={`sr-status-indicator ${badgeClass}`}>
            {isPublished && isUpdatedSince && <AlertTriangle size={12} />}
            {isPublished && !isUpdatedSince && <CheckCircle2 size={12} />}
            {!isPublished && <EyeOff size={12} />}
            <span>{loading ? "Checking..." : badgeLabel}</span>
          </span>
        </div>
        {onPreview && (
          <button type="button" class="btn btn-sm" onClick={onPreview}>
            <Printer size={13} /> Preview
          </button>
        )}
      </div>

      <div class="sr-control-meta tabular-nums">{metaParts.join(" · ")}</div>

      {feedback && (
        <div class={`sr-control-feedback ${feedback.kind === "err" ? "is-error" : "is-ok"}`} role="status">
          {feedback.text}
        </div>
      )}

      <div class="sr-control-actions">
        {canPublish && (
          <button
            type="button"
            class={`btn btn-sm${isPublished ? "" : " btn-secondary"}`}
            disabled={disabled || loading || busyPublish}
            onClick={() => void handleTogglePublish()}
          >
            {isPublished ? <EyeOff size={14} /> : <Eye size={14} />}
            <span>
              {busyPublish
                ? "Updating..."
                : isPublished
                  ? "Hide from Portal"
                  : "Publish to Portal"}
            </span>
          </button>
        )}

        {canSend && (
          <button
            type="button"
            class="btn btn-sm btn-primary"
            disabled={disabled || loading || !hasValidEmail}
            title={!hasValidEmail ? "Add a customer email address on file to send the PDF" : undefined}
            onClick={openSendModal}
          >
            <Mail size={14} />
            <span>{sentAt ? "Resend Report PDF" : "Send Report PDF"}</span>
          </button>
        )}
      </div>

      {canSend && !loading && !hasValidEmail && (
        <div class="sr-no-email-hint">
          No customer email on file — add an email to send the PDF, or use <strong>Publish to Portal</strong>.
        </div>
      )}

      {showSendModal && (
        <div class="modal-overlay" onClick={() => { if (!busySend) setShowSendModal(false); }}>
          <div class="modal modal-compact" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Send Service Report PDF</h2>
              <button
                type="button"
                class="btn-icon"
                aria-label="Close"
                disabled={busySend}
                onClick={() => setShowSendModal(false)}
              >
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleConfirmSend}>
              <div class="modal-body" style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                <div class="sr-send-recipient">
                  <span class="text-muted">Recipient</span>
                  <strong>{effectiveEmail}</strong>
                </div>
                <div class="form-group" style={{ margin: 0 }}>
                  <label>Email Subject</label>
                  <input
                    type="text"
                    value={sendSubject}
                    maxLength={180}
                    required
                    disabled={busySend}
                    onInput={(e) => setSendSubject((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group" style={{ margin: 0 }}>
                  <label>Optional Note to Customer</label>
                  <textarea
                    rows={3}
                    placeholder="Add a brief summary or follow-up note (optional)..."
                    value={sendNote}
                    maxLength={1500}
                    disabled={busySend}
                    onInput={(e) => setSendNote((e.target as HTMLTextAreaElement).value)}
                  />
                </div>
                <label class="sr-checkbox-row">
                  <input
                    type="checkbox"
                    checked={includePortalLink}
                    disabled={busySend}
                    onChange={(e) => setIncludePortalLink((e.target as HTMLInputElement).checked)}
                  />
                  <span>Include Customer Portal link in email</span>
                </label>
                <p class="text-muted" style={{ margin: 0, fontSize: "12px" }}>
                  Sending emails the latest Service Report PDF and automatically publishes it in the Customer Portal.
                </p>
              </div>
              <div class="modal-footer">
                <button
                  type="button"
                  class="btn"
                  disabled={busySend}
                  onClick={() => setShowSendModal(false)}
                >
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={busySend || !sendSubject.trim()}>
                  <Send size={14} /> {busySend ? "Sending PDF..." : "Send Report PDF"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
