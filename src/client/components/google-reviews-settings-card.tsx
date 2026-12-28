import { useCallback, useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  History,
  Save,
  Star,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";

export type ReviewTriggerEvent =
  | "work_order_completed"
  | "invoice_paid"
  | "invoice_sent"
  | "manual_only";

export interface ReviewSettingsPayload {
  enabled: boolean;
  google_review_url: string;
  trigger_event: ReviewTriggerEvent;
  send_delay_minutes: number;
  channel: "email" | "sms";
  gating_enabled: boolean;
  email_subject: string;
  email_body: string;
  updated_at?: string;
}

export interface ReviewAuditEntry {
  id: number;
  user_id: string | null;
  action: string;
  created_at: string;
  username?: string | null;
  display_name?: string | null;
}

interface ReviewSettingsResponse {
  settings: ReviewSettingsPayload;
  sms_configured: boolean;
  email_configured: boolean;
  audit_logs: ReviewAuditEntry[];
}

const AUDIT_LABELS: Record<string, string> = {
  enabled_reviews: "Enabled Automated Reviews",
  disabled_reviews: "Disabled Automated Reviews",
  enabled_review_gating: "Enabled 1-3 Star Review Gating",
  disabled_review_gating: "Disabled 1-3 Star Review Gating",
  updated_review_url: "Updated Google Review URL",
  updated_trigger_event: "Updated Trigger Event",
};

function isValidHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === "https:" && Boolean(u.hostname) && u.hostname.includes(".");
  } catch {
    return false;
  }
}

function formatAuditTime(iso: string): string {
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

export function GoogleReviewsSettingsCard({
  adminUnlocked,
  showAuditLog = false,
}: {
  adminUnlocked: boolean;
  showAuditLog?: boolean;
}) {
  const { setError } = useApp();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [googleReviewUrl, setGoogleReviewUrl] = useState("");
  const [triggerEvent, setTriggerEvent] = useState<ReviewTriggerEvent>("work_order_completed");
  const [sendDelayMinutes, setSendDelayMinutes] = useState<number>(30);
  const [channel, setChannel] = useState<"email" | "sms">("email");
  const [gatingEnabled, setGatingEnabled] = useState(false);
  const [emailSubject, setEmailSubject] = useState("How was your recent service with {{company_name}}?");
  const [emailBody, setEmailBody] = useState("");
  const [smsConfigured, setSmsConfigured] = useState(false);
  const [emailConfigured, setEmailConfigured] = useState(false);
  const [auditLogs, setAuditLogs] = useState<ReviewAuditEntry[]>([]);

  const applyResponse = useCallback((res: ReviewSettingsResponse) => {
    setEnabled(Boolean(res.settings.enabled));
    setGoogleReviewUrl(res.settings.google_review_url || "");
    setTriggerEvent(res.settings.trigger_event || "work_order_completed");
    setSendDelayMinutes(Number(res.settings.send_delay_minutes ?? 30));
    setChannel(res.settings.channel === "sms" ? "sms" : "email");
    setGatingEnabled(Boolean(res.settings.gating_enabled));
    setEmailSubject(res.settings.email_subject || "How was your recent service with {{company_name}}?");
    setEmailBody(res.settings.email_body || "");
    setSmsConfigured(Boolean(res.sms_configured));
    setEmailConfigured(Boolean(res.email_configured));
    setAuditLogs(res.audit_logs || []);
  }, []);

  const loadSettings = useCallback(async () => {
    if (!adminUnlocked) return;
    setLoading(true);
    try {
      const res = await api<ReviewSettingsResponse>("GET", "/api/settings/reviews");
      applyResponse(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [adminUnlocked, applyResponse, setError]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const urlValid = isValidHttpsUrl(googleReviewUrl);

  const handleToggleMaster = (nextChecked: boolean) => {
    setValidationError(null);
    if (nextChecked && !isValidHttpsUrl(googleReviewUrl)) {
      setValidationError(
        "Enter a valid https:// Google Business Profile Review URL before enabling automated review requests.",
      );
      return;
    }
    setEnabled(nextChecked);
  };

  const handleSave = async (e: Event) => {
    e.preventDefault();
    setValidationError(null);
    setBanner(null);

    if (googleReviewUrl.trim() && !isValidHttpsUrl(googleReviewUrl)) {
      setValidationError("Google Business Profile Review URL must start with https:// and include a valid domain.");
      return;
    }
    if (enabled && !isValidHttpsUrl(googleReviewUrl)) {
      setValidationError(
        "Enter a valid https:// Google Business Profile Review URL before enabling automated review requests.",
      );
      return;
    }

    setSaving(true);
    try {
      const res = await api<ReviewSettingsResponse>("PUT", "/api/settings/reviews", {
        enabled,
        google_review_url: googleReviewUrl.trim(),
        trigger_event: triggerEvent,
        send_delay_minutes: sendDelayMinutes,
        channel,
        gating_enabled: gatingEnabled,
        email_subject: emailSubject.trim(),
        email_body: emailBody.trim(),
      });
      applyResponse(res);
      setBanner("Google Reviews & Feedback settings saved.");
    } catch (err) {
      const msg = (err as Error).message || "Failed to save Google Reviews settings.";
      setValidationError(msg);
      setError(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="settings-card">
      <div class="settings-card-header">
        <Star size={18} />
        <div>
          <h3>Google Reviews &amp; Feedback</h3>
          <p class="text-muted">
            Automated post-service review invitations, persistent queue scheduling, and low-rating service recovery.
          </p>
        </div>
      </div>

      {banner && (
        <div class="settings-saved-banner" style={{ marginBottom: "14px" }}>
          <CheckCircle2 size={15} /> {banner}
        </div>
      )}

      {validationError && (
        <div class="review-warning-banner review-warning-danger" role="alert" style={{ marginBottom: "14px" }}>
          <AlertTriangle size={16} />
          <span>{validationError}</span>
        </div>
      )}

      {loading ? (
        <div class="text-muted" style={{ padding: "12px 0" }}>
          Loading Google Reviews configuration...
        </div>
      ) : (
        <form onSubmit={handleSave} class="review-settings-form">
          {/* Master Kill-Switch */}
          <div class="review-toggle-row">
            <label class="review-toggle-label">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => handleToggleMaster((e.target as HTMLInputElement).checked)}
              />
              <div>
                <strong>Enable Automated Post-Job Review Requests</strong>
                <div class="text-muted" style={{ fontSize: 12.5 }}>
                  Master kill-switch. When OFF, all triggers stop, Work Order buttons hide, and pending scheduled
                  requests are marked skipped without sending email.
                </div>
              </div>
            </label>
            <span class={`review-state-text ${enabled ? "is-on" : "is-off"}`}>
              {enabled ? "Active" : "Disabled"}
            </span>
          </div>

          {!emailConfigured && (
            <p class="text-muted" style={{ fontSize: 12.5, margin: "8px 0 0" }}>
              Note: Configure and enable SMTP Email in Channels (Email &amp; SMS) so queued review invitations can be delivered.
            </p>
          )}

          {/* Google Business Profile Review URL + Test Link */}
          <div class="form-group" style={{ marginTop: "16px" }}>
            <label for="google-review-url-input">Google Business Profile Review URL</label>
            <div class="review-url-row">
              <input
                id="google-review-url-input"
                type="url"
                placeholder="https://g.page/r/.../review"
                value={googleReviewUrl}
                onInput={(e) => {
                  const val = (e.target as HTMLInputElement).value;
                  setGoogleReviewUrl(val);
                  if (validationError) setValidationError(null);
                  if (!isValidHttpsUrl(val) && enabled) {
                    setEnabled(false);
                  }
                }}
              />
              {urlValid ? (
                <a
                  href={googleReviewUrl.trim()}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="btn btn-sm"
                  style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                >
                  <ExternalLink size={14} /> Test Link
                </a>
              ) : (
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled
                  style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                >
                  <ExternalLink size={14} /> Test Link
                </button>
              )}
            </div>
            <span class="text-muted" style={{ fontSize: 12 }}>
              Required (valid https:// link) before enabling review automation.
            </span>
          </div>

          {/* Trigger Event, Send Delay, and Delivery Channel */}
          <div class="review-grid-3">
            <div class="form-group">
              <label for="review-trigger-select">Trigger Event</label>
              <select
                id="review-trigger-select"
                value={triggerEvent}
                onChange={(e) =>
                  setTriggerEvent((e.target as HTMLSelectElement).value as ReviewTriggerEvent)
                }
              >
                <option value="work_order_completed">Work Order Completed</option>
                <option value="invoice_paid">Invoice Paid</option>
                <option value="invoice_sent">Invoice Sent</option>
                <option value="manual_only">Manual Button Only</option>
              </select>
            </div>

            <div class="form-group">
              <label for="review-delay-select">Send Delay</label>
              <select
                id="review-delay-select"
                value={String(sendDelayMinutes)}
                onChange={(e) => setSendDelayMinutes(Number((e.target as HTMLSelectElement).value))}
              >
                <option value="0">Immediately</option>
                <option value="30">30 minutes</option>
                <option value="120">2 hours</option>
                <option value="1440">24 hours</option>
              </select>
            </div>

            <div class="form-group">
              <label for="review-channel-select">Delivery Channel</label>
              <select
                id="review-channel-select"
                value={channel}
                onChange={(e) =>
                  setChannel((e.target as HTMLSelectElement).value as "email" | "sms")
                }
              >
                <option value="email">Email (SMTP)</option>
                <option value="sms" disabled={!smsConfigured}>
                  SMS {!smsConfigured ? "(Configure SMS provider first)" : ""}
                </option>
              </select>
            </div>
          </div>

          {/* Neutral Email Subject & Body Template */}
          <div class="form-group">
            <label for="review-email-subject">Email Subject</label>
            <input
              id="review-email-subject"
              type="text"
              value={emailSubject}
              onInput={(e) => setEmailSubject((e.target as HTMLInputElement).value)}
            />
          </div>

          <div class="form-group">
            <label for="review-email-body">Email Body</label>
            <textarea
              id="review-email-body"
              rows={4}
              value={emailBody}
              onInput={(e) => setEmailBody((e.target as HTMLTextAreaElement).value)}
            />
            <span class="text-muted" style={{ fontSize: 12 }}>
              Supported placeholders: <code>{"{{company_name}}"}</code> and <code>{"{{customer_name}}"}</code>. Keep
              wording neutral without technician names or incentives.
            </span>
          </div>

          {/* Review Gating Toggle & Compliance Warning */}
          <div class="review-gating-section">
            <label class="review-toggle-label">
              <input
                type="checkbox"
                checked={gatingEnabled}
                onChange={(e) => setGatingEnabled((e.target as HTMLInputElement).checked)}
              />
              <div>
                <strong>Suppress Google Review Link on 1-3 Star Ratings</strong>
                <div class="text-muted" style={{ fontSize: 12.5 }}>
                  OFF by default. When OFF, 1–3 star responses show both the private issue-resolution form and a
                  standard Post Review on Google button of equal prominence.
                </div>
              </div>
            </label>

            <div
              class={`review-warning-banner${gatingEnabled ? " is-active-warning" : ""}`}
              role="note"
              style={{ marginTop: "12px" }}
            >
              <AlertTriangle size={18} style={{ flexShrink: 0, marginTop: "1px" }} />
              <div>
                <strong>Google Business Profile &amp; FTC Policy Notice:</strong> Selectively suppressing or gating
                public review links based on star ratings violates Google Business Profile policies and FTC review
                guidance, and may result in review removal or profile suspension. Keep this toggle{" "}
                <strong>OFF</strong> to show every customer an equal-prominence Google review option alongside private
                issue resolution. Any toggle change is recorded in the admin audit log.
              </div>
            </div>
          </div>

          <div class="review-save-row">
            <button type="submit" class="btn btn-primary" disabled={saving}>
              <Save size={14} /> {saving ? "Saving..." : "Save Review Settings"}
            </button>
          </div>
        </form>
      )}

      {/* Optional Admin Audit Log (moved to Integrations & System > Audit Log & Data by default) */}
      {showAuditLog && (
        <div class="review-audit-section">
          <div class="review-audit-head">
            <History size={15} />
            <strong>Compliance &amp; Settings Audit Log</strong>
            <span class="text-muted tabular-nums" style={{ fontSize: 12 }}>
              {auditLogs.length} recent {auditLogs.length === 1 ? "entry" : "entries"}
            </span>
          </div>

          {auditLogs.length === 0 ? (
            <p class="text-muted" style={{ fontSize: 12.5, margin: "8px 0 0" }}>
              No review configuration changes recorded yet.
            </p>
          ) : (
            <div class="review-audit-table-wrap">
              <table class="review-audit-table">
                <thead>
                  <tr>
                    <th>Action</th>
                    <th>Admin</th>
                    <th>Timestamp</th>
                  </tr>
                </thead>
                <tbody>
                  {auditLogs.map((entry) => (
                    <tr key={entry.id}>
                      <td>{AUDIT_LABELS[entry.action] || entry.action}</td>
                      <td>{entry.display_name || entry.username || entry.user_id || "System"}</td>
                      <td class="tabular-nums text-muted">{formatAuditTime(entry.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
