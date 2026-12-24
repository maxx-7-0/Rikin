import { useCallback, useEffect, useState } from "preact/hooks";
import { Bell, Mail, RefreshCw, Send, Smartphone } from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import type { NotificationLogRecord } from "../types";

interface JobNotificationLogsResponse {
  job_id: string;
  job_identifier: string;
  customer: {
    id: string;
    email: string;
    phone: string;
    email_opt_in: boolean;
    sms_opt_in: boolean;
  };
  logs: NotificationLogRecord[];
}

const EVENT_LABELS: Record<string, string> = {
  booking_confirmed: "Booking Confirmed",
  tech_en_route: "Tech En Route",
  job_completed: "Job Completed & Invoice",
  service_report_sent: "Service Report PDF",
};

function formatLogTime(ts: string): string {
  if (!ts) return "";
  const norm = ts.includes("T") ? ts : ts.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ms = Date.parse(withTz);
  if (Number.isNaN(ms)) return ts;
  return new Date(ms).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function JobNotificationHistory({
  jobId,
  jobStatus,
  readOnly = false,
}: {
  jobId: string;
  jobStatus?: string;
  readOnly?: boolean;
}) {
  const { setError, hasPermission } = useApp();
  const [logs, setLogs] = useState<NotificationLogRecord[]>([]);
  const [customerInfo, setCustomerInfo] = useState<JobNotificationLogsResponse["customer"] | null>(null);
  const [loading, setLoading] = useState(true);
  const [resendChannel, setResendChannel] = useState<"both" | "email" | "sms">("both");
  const [resending, setResending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const canResend =
    !readOnly && (hasPermission("action.comms.send_customer") || hasPermission("action.jobs.create_edit"));

  const loadLogs = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<JobNotificationLogsResponse>("GET", `/api/jobs/${jobId}/notification-logs`);
      setLogs(res.logs || []);
      setCustomerInfo(res.customer || null);
    } catch {
      // keep silent if offline or inaccessible
    } finally {
      setLoading(false);
    }
  }, [jobId]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs, jobStatus]);

  const handleResend = async () => {
    if (!canResend || resending) return;
    setResending(true);
    setNotice(null);
    try {
      const res = await api<{ ok: boolean; logs: NotificationLogRecord[]; portal_url: string }>(
        "POST",
        `/api/jobs/${jobId}/resend-receipt`,
        { channel: resendChannel },
      );
      const sentCount = (res.logs || []).filter((l) => l.status === "sent").length;
      const failedCount = (res.logs || []).filter((l) => l.status === "failed").length;
      const skippedCount = (res.logs || []).filter((l) => l.status === "skipped").length;
      if (sentCount > 0) {
        setNotice(`Receipt & portal link sent (${sentCount} delivered${skippedCount ? `, ${skippedCount} skipped` : ""}).`);
      } else if (failedCount > 0) {
        setNotice("Delivery failed — see log details below.");
      } else {
        setNotice("Skipped — check customer opt-in preferences or Admin SMTP/SMS configuration.");
      }
      await loadLogs();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setResending(false);
    }
  };

  return (
    <div class="notif-history-card">
      <div class="notif-history-head">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <h3 style={{ margin: 0 }}>
            <Bell size={15} style={{ verticalAlign: "text-bottom" }} /> Notification History ({logs.length})
          </h3>
          {customerInfo && (
            <span class="text-muted" style={{ fontSize: 12 }}>
              Email: {customerInfo.email_opt_in ? "Opted in" : "Opted out"} · SMS:{" "}
              {customerInfo.sms_opt_in ? "Opted in" : "Opted out"}
            </span>
          )}
        </div>
        <div class="notif-resend-controls">
          {canResend && (
            <>
              <select
                class="notif-resend-select"
                aria-label="Resend channel"
                value={resendChannel}
                onChange={(e) => setResendChannel((e.target as HTMLSelectElement).value as "both" | "email" | "sms")}
                disabled={resending}
              >
                <option value="both">Email + SMS</option>
                <option value="email">Email Only</option>
                <option value="sms">SMS Only</option>
              </select>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                disabled={resending}
                onClick={() => void handleResend()}
              >
                <Send size={12} /> {resending ? "Sending..." : "Resend Receipt / Link"}
              </button>
            </>
          )}
          <button
            type="button"
            class="btn btn-sm"
            disabled={loading}
            onClick={() => void loadLogs()}
            title="Refresh notification history"
            aria-label="Refresh notification history"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {notice && (
        <div class="text-muted" style={{ fontSize: 12.5 }} role="status">
          {notice}
        </div>
      )}

      {loading && logs.length === 0 ? (
        <p class="text-muted" style={{ fontSize: 12.5, margin: 0 }}>
          Loading delivery history...
        </p>
      ) : logs.length === 0 ? (
        <p class="text-muted" style={{ fontSize: 12.5, margin: 0 }}>
          No Email or SMS delivery attempts logged for this job yet.
        </p>
      ) : (
        <div class="notif-history-list">
          {logs.map((entry) => (
            <div key={entry.id} class="notif-history-row">
              <div class="notif-history-main">
                <div class="notif-history-top">
                  <span class="notif-channel-label">
                    {entry.channel === "email" ? (
                      <Mail size={12} style={{ verticalAlign: "text-bottom", marginRight: 4 }} />
                    ) : (
                      <Smartphone size={12} style={{ verticalAlign: "text-bottom", marginRight: 4 }} />
                    )}
                    {entry.channel.toUpperCase()}
                  </span>
                  <strong>{EVENT_LABELS[entry.event_type] || entry.event_type}</strong>
                  <span class={`notif-status-text is-${entry.status}`}>{entry.status}</span>
                </div>
                <div class="text-muted" style={{ fontSize: 12 }}>
                  {entry.recipient || "No recipient on file"}
                  {entry.provider_message_id ? ` · ${entry.provider_message_id}` : ""}
                </div>
                {entry.error_message && <div class="notif-history-error">{entry.error_message}</div>}
              </div>
              <span class="notif-history-time">{formatLogTime(entry.created_at)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
