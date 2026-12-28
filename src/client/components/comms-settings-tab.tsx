import { useCallback, useEffect, useState } from "preact/hooks";
import {
  Bell,
  CheckCircle2,
  Lock,
  Mail,
  Save,
  Send,
  Smartphone,
  Trash2,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import type { NotificationEventToggles, NotificationTemplate, SafeSmtpSettings } from "../types";
import { GoogleReviewsSettingsCard } from "./google-reviews-settings-card";

interface CommsHookSettings {
  sms: {
    configured: boolean;
    hasSavedUrl: boolean;
    hasSavedToken: boolean;
    hasEnvUrl: boolean;
    fromNumber: string;
  };
  email: {
    configured: boolean;
    hasSavedUrl: boolean;
    hasSavedToken: boolean;
    hasEnvUrl: boolean;
    fromAddress: string;
  };
  smtp?: SafeSmtpSettings;
}

const DEFAULT_EVENT_TOGGLES: NotificationEventToggles = {
  booking_confirmed: { email: true, sms: true },
  tech_en_route: { email: true, sms: true },
  job_completed: { email: true, sms: true },
};

const TEMPLATE_LIFECYCLE_MAP: Record<
  string,
  {
    eventKey: keyof NotificationEventToggles;
    statusSlug: string;
    triggerHint: string;
  }
> = {
  appointment_confirmed: {
    eventKey: "booking_confirmed",
    statusSlug: "confirmed",
    triggerHint: "Fires automatically when ticket status moves to Confirmed (slug: confirmed).",
  },
  tech_en_route: {
    eventKey: "tech_en_route",
    statusSlug: "en_route",
    triggerHint: "Fires automatically when ticket status moves to En Route (slug: en_route).",
  },
  job_completed: {
    eventKey: "job_completed",
    statusSlug: "complete / completed",
    triggerHint: "Fires automatically when ticket reaches a Completed status (slug: complete / completed).",
  },
};

const TOKEN_HINTS = [
  "{{customer_name}}",
  "{{job_identifier}}",
  "{{scheduled_date}}",
  "{{scheduled_time}}",
  "{{technician_name}}",
  "{{eta_minutes}}",
  "{{portal_url}}",
  "{{company_name}}",
  "{{amount_due}}",
];

export function CommsSettingsTab({
  adminUnlocked,
  onRequestAdminPin,
  section = "all",
}: {
  adminUnlocked: boolean;
  onRequestAdminPin: () => void;
  section?: "channels" | "templates" | "all";
}) {
  const { setError } = useApp();
  const [hooks, setHooks] = useState<CommsHookSettings | null>(null);
  const [templates, setTemplates] = useState<NotificationTemplate[]>([]);
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  // Hook form inputs (write-only URL/token fields)
  const [smsUrl, setSmsUrl] = useState("");
  const [smsToken, setSmsToken] = useState("");
  const [smsFrom, setSmsFrom] = useState("");
  const [emailUrl, setEmailUrl] = useState("");
  const [emailToken, setEmailToken] = useState("");
  const [emailFrom, setEmailFrom] = useState("");
  const [savingHooks, setSavingHooks] = useState(false);
  const [testingChannel, setTestingChannel] = useState<"sms" | "email" | null>(null);

  // SMTP Email & per-event toggle state (Titan Email defaults)
  const [emailEnabled, setEmailEnabled] = useState(false);
  const [smtpHost, setSmtpHost] = useState("smtp.titan.email");
  const [smtpPort, setSmtpPort] = useState("465");
  const [smtpSecure, setSmtpSecure] = useState(true);
  const [smtpUser, setSmtpUser] = useState("");
  const [smtpPass, setSmtpPass] = useState("");
  const [hasSmtpPass, setHasSmtpPass] = useState(false);
  const [smtpPassMasked, setSmtpPassMasked] = useState("");
  const [smtpFromName, setSmtpFromName] = useState("Service Elite");
  const [eventToggles, setEventToggles] = useState<NotificationEventToggles>(DEFAULT_EVENT_TOGGLES);
  const [savingSmtp, setSavingSmtp] = useState(false);
  const [testEmailTo, setTestEmailTo] = useState("");
  const [testingSmtp, setTestingSmtp] = useState(false);
  const [testSmtpResult, setTestSmtpResult] = useState<{ ok: boolean; text: string } | null>(null);

  // Template editing & inline toggle state
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [tplDraft, setTplDraft] = useState<{
    channel: "sms" | "email" | "both";
    subject: string;
    body: string;
    auto_send: boolean;
    is_active: boolean;
  } | null>(null);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [savingToggleKey, setSavingToggleKey] = useState<string | null>(null);

  const showChannels = section === "all" || section === "channels";
  const showTemplates = section === "all" || section === "templates";
  const showReviewsInline = section === "all";

  const loadData = useCallback(async () => {
    if (!adminUnlocked) return;
    setLoading(true);
    try {
      const [hRes, tRes] = await Promise.all([
        api<CommsHookSettings>("GET", "/api/settings/comms"),
        api<{ templates: NotificationTemplate[] }>("GET", "/api/comms/templates"),
      ]);
      setHooks(hRes);
      setSmsFrom(hRes.sms.fromNumber || "");
      setEmailFrom(hRes.email.fromAddress || "");
      if (hRes.smtp) {
        setEmailEnabled(Boolean(hRes.smtp.email_enabled));
        setSmtpHost(hRes.smtp.smtp_host || "smtp.titan.email");
        setSmtpPort(String(hRes.smtp.smtp_port || 465));
        setSmtpSecure(Boolean(hRes.smtp.smtp_secure));
        setSmtpUser(hRes.smtp.smtp_user || "");
        setHasSmtpPass(Boolean(hRes.smtp.has_smtp_pass));
        setSmtpPassMasked(hRes.smtp.smtp_pass_masked || "");
        setSmtpFromName(hRes.smtp.smtp_from_name || "Service Elite");
        setEventToggles(hRes.smtp.event_toggles || DEFAULT_EVENT_TOGGLES);
      }
      setTemplates(tRes.templates || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [adminUnlocked, setError]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  if (!adminUnlocked) {
    return (
      <div class="settings-section-card">
        <div class="empty-state" style={{ padding: "32px 16px" }}>
          <Lock size={24} style={{ color: "var(--accent)", marginBottom: 8 }} />
          <h3>Admin PIN Required</h3>
          <p class="text-muted" style={{ maxWidth: 460, margin: "6px auto 16px" }}>
            Unlock Admin PIN to configure SMS/Email delivery hooks, SMTP credentials, and automated customer notification templates.
          </p>
          <button type="button" class="btn btn-primary" onClick={onRequestAdminPin}>
            <Lock size={14} /> Unlock Admin Settings
          </button>
        </div>
      </div>
    );
  }

  const handleSaveHooks = async (e: Event) => {
    e.preventDefault();
    setSavingHooks(true);
    setBanner(null);
    try {
      await api("PUT", "/api/settings/comms", {
        sms_webhook_url: smsUrl.trim() || undefined,
        sms_webhook_token: smsToken.trim() || undefined,
        sms_from_number: smsFrom.trim(),
        email_webhook_url: emailUrl.trim() || undefined,
        email_webhook_token: emailToken.trim() || undefined,
        email_from_address: emailFrom.trim(),
      });
      setSmsUrl("");
      setSmsToken("");
      setEmailUrl("");
      setEmailToken("");
      setBanner("Delivery hook settings saved securely in the encrypted server vault.");
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingHooks(false);
    }
  };

  const handleClearHook = async (channel: "sms" | "email") => {
    setSavingHooks(true);
    setBanner(null);
    try {
      await api("PUT", "/api/settings/comms", {
        clear_sms_hook: channel === "sms",
        clear_email_hook: channel === "email",
      });
      setBanner(`Cleared saved ${channel.toUpperCase()} delivery hook.`);
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingHooks(false);
    }
  };

  const handleTestHook = async (channel: "sms" | "email") => {
    setTestingChannel(channel);
    setBanner(null);
    try {
      const res = await api<{ ok: boolean; status: string; provider: string; responseText: string }>(
        "POST",
        "/api/settings/comms/test",
        { channel },
      );
      setBanner(`${channel.toUpperCase()} test result: ${res.status.toUpperCase()} — ${res.responseText}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setTestingChannel(null);
    }
  };

  const handleSaveSmtp = async (e: Event) => {
    e.preventDefault();
    setSavingSmtp(true);
    setBanner(null);
    setTestSmtpResult(null);
    try {
      const parsedPort = parseInt(smtpPort, 10);
      const res = await api<{ ok: boolean; smtp: SafeSmtpSettings }>("PUT", "/api/settings/comms/smtp", {
        email_enabled: emailEnabled,
        smtp_host: smtpHost.trim() || "smtp.titan.email",
        smtp_port: Number.isFinite(parsedPort) ? parsedPort : 465,
        smtp_secure: smtpSecure,
        smtp_user: smtpUser.trim(),
        smtp_pass: smtpPass.trim() ? smtpPass.trim() : undefined,
        smtp_from_name: smtpFromName.trim() || "Service Elite",
      });
      setSmtpPass("");
      if (res.smtp) {
        setHasSmtpPass(res.smtp.has_smtp_pass);
        setSmtpPassMasked(res.smtp.smtp_pass_masked);
        setEventToggles(res.smtp.event_toggles);
      }
      setBanner("Direct SMTP email settings saved — live immediately without restarting.");
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingSmtp(false);
    }
  };

  const handleClearSmtpPassword = async () => {
    setSavingSmtp(true);
    setBanner(null);
    try {
      await api("PUT", "/api/settings/comms/smtp", { clear_smtp_pass: true });
      setSmtpPass("");
      setHasSmtpPass(false);
      setSmtpPassMasked("");
      setBanner("Cleared saved SMTP password from the encrypted vault.");
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingSmtp(false);
    }
  };

  const handleSendTestEmail = async () => {
    const recipient = testEmailTo.trim() || smtpUser.trim();
    if (!recipient) {
      setError("Enter a recipient email address to send a test email.");
      return;
    }
    setTestingSmtp(true);
    setTestSmtpResult(null);
    setBanner(null);
    try {
      const res = await api<{
        ok: boolean;
        status: string;
        provider: string;
        providerMessageId: string;
        errorMessage: string;
      }>("POST", "/api/settings/comms/test-email", { to: recipient });
      setTestSmtpResult({
        ok: true,
        text: `Test email sent to ${recipient}${res.providerMessageId ? ` (ID: ${res.providerMessageId})` : ""}.`,
      });
    } catch (err) {
      const msg = (err as Error).message || "Failed to send test email";
      setTestSmtpResult({ ok: false, text: msg });
    } finally {
      setTestingSmtp(false);
    }
  };

  const getTemplateAutoChannels = (tpl: NotificationTemplate): { email: boolean; sms: boolean } => {
    const lifecycle = TEMPLATE_LIFECYCLE_MAP[tpl.template_key];
    if (lifecycle) {
      const row = eventToggles[lifecycle.eventKey];
      return { email: Boolean(row?.email), sms: Boolean(row?.sms) };
    }
    const autoOn = Number(tpl.auto_send) === 1;
    return {
      email: autoOn && (tpl.channel === "email" || tpl.channel === "both"),
      sms: autoOn && (tpl.channel === "sms" || tpl.channel === "both"),
    };
  };

  const handleToggleTemplateAutoChannel = async (
    tpl: NotificationTemplate,
    channelKind: "email" | "sms",
  ) => {
    if (savingToggleKey) return;
    const keyId = `${tpl.template_key}:${channelKind}`;
    setSavingToggleKey(keyId);
    setBanner(null);

    const current = getTemplateAutoChannels(tpl);
    const nextEmail = channelKind === "email" ? !current.email : current.email;
    const nextSms = channelKind === "sms" ? !current.sms : current.sms;
    const nextAutoSend = nextEmail || nextSms;
    const nextChannel: "sms" | "email" | "both" =
      nextEmail && nextSms
        ? "both"
        : nextEmail
          ? "email"
          : nextSms
            ? "sms"
            : tpl.channel;

    try {
      const lifecycle = TEMPLATE_LIFECYCLE_MAP[tpl.template_key];
      if (lifecycle) {
        const nextToggles: NotificationEventToggles = {
          ...eventToggles,
          [lifecycle.eventKey]: { email: nextEmail, sms: nextSms },
        };
        const smtpRes = await api<{ ok: boolean; smtp: SafeSmtpSettings }>(
          "PUT",
          "/api/settings/comms/smtp",
          {
            event_toggles: {
              [lifecycle.eventKey]: { email: nextEmail, sms: nextSms },
            },
          },
        );
        if (smtpRes.smtp?.event_toggles) {
          setEventToggles(smtpRes.smtp.event_toggles);
        } else {
          setEventToggles(nextToggles);
        }
      }

      await api("PUT", `/api/comms/templates/${encodeURIComponent(tpl.template_key)}`, {
        channel: nextChannel,
        auto_send: nextAutoSend,
      });

      setTemplates((prev) =>
        prev.map((item) =>
          item.template_key === tpl.template_key
            ? { ...item, channel: nextChannel, auto_send: nextAutoSend ? 1 : 0 }
            : item,
        ),
      );
      setBanner(
        `${tpl.name}: ${channelKind.toUpperCase()} auto-send ${
          (channelKind === "email" ? nextEmail : nextSms) ? "enabled" : "disabled"
        }.`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingToggleKey(null);
    }
  };

  const startEditTemplate = (tpl: NotificationTemplate) => {
    setEditingKey(tpl.template_key);
    setTplDraft({
      channel: tpl.channel,
      subject: tpl.subject,
      body: tpl.body,
      auto_send: Number(tpl.auto_send) === 1,
      is_active: Number(tpl.is_active) === 1,
    });
  };

  const handleSaveTemplate = async (e: Event) => {
    e.preventDefault();
    if (!editingKey || !tplDraft) return;
    setSavingTemplate(true);
    setBanner(null);
    try {
      await api("PUT", `/api/comms/templates/${encodeURIComponent(editingKey)}`, tplDraft);
      const lifecycle = TEMPLATE_LIFECYCLE_MAP[editingKey];
      if (lifecycle) {
        const nextEmail = tplDraft.auto_send && (tplDraft.channel === "email" || tplDraft.channel === "both");
        const nextSms = tplDraft.auto_send && (tplDraft.channel === "sms" || tplDraft.channel === "both");
        const smtpRes = await api<{ ok: boolean; smtp: SafeSmtpSettings }>(
          "PUT",
          "/api/settings/comms/smtp",
          {
            event_toggles: {
              [lifecycle.eventKey]: { email: nextEmail, sms: nextSms },
            },
          },
        );
        if (smtpRes.smtp?.event_toggles) {
          setEventToggles(smtpRes.smtp.event_toggles);
        }
      }
      setBanner("Notification template updated.");
      setEditingKey(null);
      setTplDraft(null);
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingTemplate(false);
    }
  };

  return (
    <div class="comms-settings-stack">
      {banner && (
        <div class="settings-saved-banner" role="status">
          <CheckCircle2 size={15} />
          <span>{banner}</span>
        </div>
      )}

      {showChannels && (
        <>
          {/* Delivery Hooks Card */}
          <form class="settings-section-card" onSubmit={handleSaveHooks}>
            <div class="settings-section-head">
              <div>
                <h2>SMS &amp; Email Delivery Hooks</h2>
                <p class="text-muted">
                  Optional server-side webhook relays for external SMS (Twilio, Zapier, Make) and Email/SMTP (Resend,
                  Postmark, Mailgun). Even without external hooks, all alerts are saved in the Outbound Log and shown in the
                  Customer Portal.
                </p>
              </div>
            </div>

            {loading && !hooks ? (
              <div class="text-muted">Loading delivery configuration...</div>
            ) : (
              <div class="comms-hooks-grid">
                {/* SMS Hook */}
                <div class="comms-hook-block">
                  <div class="comms-hook-title">
                    <Smartphone size={15} />
                    <strong>SMS Delivery Hook</strong>
                    <span class="text-muted">
                      · {hooks?.sms.configured ? (hooks.sms.hasSavedUrl ? "Saved in Vault" : "Configured via ENV") : "Portal Log Only"}
                    </span>
                  </div>
                  <div class="form-group">
                    <label>SMS Webhook Endpoint (HTTPS)</label>
                    <input
                      type="url"
                      placeholder={hooks?.sms.hasSavedUrl ? "Saved (leave blank to keep current URL)" : "https://hooks.example.com/sms"}
                      value={smsUrl}
                      onInput={(e) => setSmsUrl((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="form-group">
                    <label>Bearer Auth Token (Optional, write-only)</label>
                    <input
                      type="password"
                      autoComplete="new-password"
                      placeholder={hooks?.sms.hasSavedToken ? "Saved (enter new token to rotate)" : "Optional secret token"}
                      value={smsToken}
                      onInput={(e) => setSmsToken((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="form-group">
                    <label>Sender Phone / Number</label>
                    <input
                      type="text"
                      placeholder="+1 (512) 555-0199"
                      value={smsFrom}
                      onInput={(e) => setSmsFrom((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="action-btns">
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={testingChannel === "sms"}
                      onClick={() => void handleTestHook("sms")}
                    >
                      <Send size={12} /> {testingChannel === "sms" ? "Testing..." : "Test SMS"}
                    </button>
                    {hooks?.sms.hasSavedUrl && (
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        disabled={savingHooks}
                        onClick={() => void handleClearHook("sms")}
                      >
                        <Trash2 size={12} /> Clear
                      </button>
                    )}
                  </div>
                </div>

                {/* Email / SMTP Hook */}
                <div class="comms-hook-block">
                  <div class="comms-hook-title">
                    <Mail size={15} />
                    <strong>Email / SMTP Delivery Hook</strong>
                    <span class="text-muted">
                      · {hooks?.email.configured ? (hooks.email.hasSavedUrl ? "Saved in Vault" : "Configured via ENV") : "Portal Log Only"}
                    </span>
                  </div>
                  <div class="form-group">
                    <label>Email Relay / Webhook Endpoint (HTTPS)</label>
                    <input
                      type="url"
                      placeholder={hooks?.email.hasSavedUrl ? "Saved (leave blank to keep current URL)" : "https://api.resend.com/emails or relay URL"}
                      value={emailUrl}
                      onInput={(e) => setEmailUrl((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="form-group">
                    <label>API Key / Bearer Token (Optional, write-only)</label>
                    <input
                      type="password"
                      autoComplete="new-password"
                      placeholder={hooks?.email.hasSavedToken ? "Saved (enter new key to rotate)" : "Optional API key"}
                      value={emailToken}
                      onInput={(e) => setEmailToken((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="form-group">
                    <label>From Email Address</label>
                    <input
                      type="email"
                      placeholder="dispatch@yourcompany.com"
                      value={emailFrom}
                      onInput={(e) => setEmailFrom((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="action-btns">
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={testingChannel === "email"}
                      onClick={() => void handleTestHook("email")}
                    >
                      <Send size={12} /> {testingChannel === "email" ? "Testing..." : "Test Email"}
                    </button>
                    {hooks?.email.hasSavedUrl && (
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        disabled={savingHooks}
                        onClick={() => void handleClearHook("email")}
                      >
                        <Trash2 size={12} /> Clear
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div style={{ marginTop: 14, display: "flex", justifyContent: "flex-end" }}>
              <button type="submit" class="btn btn-primary btn-sm" disabled={savingHooks}>
                <Save size={13} /> {savingHooks ? "Saving..." : "Save Delivery Hooks"}
              </button>
            </div>
          </form>

          {/* Direct SMTP Email Notifications Card (lifecycle toggles moved onto Templates & Automations cards) */}
          <form class="settings-section-card" onSubmit={handleSaveSmtp}>
            <div class="settings-section-head">
              <div>
                <h2>Direct SMTP Email Notifications</h2>
                <p class="text-muted">
                  Direct SMTP email delivery (pre-configured for Titan Email SSL/TLS on 465 or STARTTLS on 587). When
                  enabled, SMTP is preferred for outbound emails and falls back to the Email Delivery Hook above when
                  disabled. Manage per-template Email &amp; SMS auto-send triggers under{" "}
                  <strong>Templates &amp; Automations</strong>.
                </p>
              </div>
              <label class="comms-master-toggle">
                <input
                  type="checkbox"
                  checked={emailEnabled}
                  onChange={(e) => setEmailEnabled((e.target as HTMLInputElement).checked)}
                />
                <span>{emailEnabled ? "SMTP Enabled" : "SMTP Disabled"}</span>
              </label>
            </div>

            <div class="smtp-config-grid">
              <div class="form-group">
                <label>SMTP Host</label>
                <input
                  type="text"
                  placeholder="smtp.titan.email"
                  value={smtpHost}
                  onInput={(e) => setSmtpHost((e.target as HTMLInputElement).value)}
                  required
                />
              </div>
              <div class="form-group">
                <label>SMTP Port</label>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  class="mono-num"
                  value={smtpPort}
                  onInput={(e) => setSmtpPort((e.target as HTMLInputElement).value)}
                  required
                />
              </div>
              <div class="form-group">
                <label>Connection Security</label>
                <select
                  value={smtpSecure ? "ssl" : "starttls"}
                  onChange={(e) => {
                    const isSsl = (e.target as HTMLSelectElement).value === "ssl";
                    setSmtpSecure(isSsl);
                    if (isSsl && smtpPort === "587") setSmtpPort("465");
                    if (!isSsl && smtpPort === "465") setSmtpPort("587");
                  }}
                >
                  <option value="ssl">SSL / TLS (Port 465)</option>
                  <option value="starttls">STARTTLS (Port 587)</option>
                </select>
              </div>
              <div class="form-group">
                <label>From Display Name</label>
                <input
                  type="text"
                  placeholder="Service Elite"
                  value={smtpFromName}
                  onInput={(e) => setSmtpFromName((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="form-group">
                <label>SMTP Username / Sender Email</label>
                <input
                  type="email"
                  placeholder="service@yourdomain.com"
                  value={smtpUser}
                  onInput={(e) => setSmtpUser((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="form-group">
                <label>
                  SMTP Password (Encrypted)
                  {hasSmtpPass && <span class="text-muted"> · Saved ({smtpPassMasked || "••••••••"})</span>}
                </label>
                <div class="smtp-pass-row">
                  <input
                    type="password"
                    autoComplete="new-password"
                    placeholder={hasSmtpPass ? "•••••••• (leave blank to keep saved password)" : "Enter SMTP mailbox password"}
                    value={smtpPass}
                    onInput={(e) => setSmtpPass((e.target as HTMLInputElement).value)}
                  />
                  {hasSmtpPass && (
                    <button
                      type="button"
                      class="btn btn-sm btn-danger"
                      disabled={savingSmtp}
                      onClick={() => void handleClearSmtpPassword()}
                      title="Remove stored SMTP password"
                    >
                      <Trash2 size={12} /> Clear
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Test Email & Save Footer */}
            <div class="smtp-footer-bar">
              <div class="smtp-test-group">
                <input
                  type="email"
                  placeholder={smtpUser || "recipient@example.com"}
                  value={testEmailTo}
                  onInput={(e) => setTestEmailTo((e.target as HTMLInputElement).value)}
                  aria-label="Test email recipient"
                />
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={testingSmtp || savingSmtp}
                  onClick={() => void handleSendTestEmail()}
                >
                  <Send size={12} /> {testingSmtp ? "Sending..." : "Send Test Email"}
                </button>
              </div>
              <button type="submit" class="btn btn-primary btn-sm" disabled={savingSmtp}>
                <Save size={13} /> {savingSmtp ? "Saving..." : "Save SMTP Settings"}
              </button>
            </div>

            {testSmtpResult && (
              <div
                class={`smtp-test-feedback ${testSmtpResult.ok ? "is-ok" : "is-error"}`}
                role={testSmtpResult.ok ? "status" : "alert"}
              >
                {testSmtpResult.text}
              </div>
            )}
          </form>
        </>
      )}

      {showTemplates && (
        <div class="settings-section-card">
          <div class="settings-section-head">
            <div>
              <h2>Customer Notification Templates &amp; Automations</h2>
              <p class="text-muted">
                Customize automated lifecycle messages and toggle inline Email / SMS auto-send directly on each template. Supported tokens:{" "}
                <span class="mono-num" style={{ fontSize: 12 }}>
                  {TOKEN_HINTS.join(" · ")}
                </span>
              </p>
            </div>
          </div>

          {loading && templates.length === 0 ? (
            <div class="text-muted">Loading notification templates...</div>
          ) : (
            <div class="comms-templates-list">
              {templates.map((tpl) => {
                const isEditing = editingKey === tpl.template_key && tplDraft;
                const lifecycle = TEMPLATE_LIFECYCLE_MAP[tpl.template_key];
                const autoChannels = getTemplateAutoChannels(tpl);
                const emailBusy = savingToggleKey === `${tpl.template_key}:email`;
                const smsBusy = savingToggleKey === `${tpl.template_key}:sms`;
                const anyAuto = autoChannels.email || autoChannels.sms;

                return (
                  <div key={tpl.template_key} class="comms-template-item">
                    {isEditing ? (
                      <form onSubmit={handleSaveTemplate}>
                        <div class="comms-template-item-head">
                          <strong>{tpl.name}</strong>
                          <span class="text-muted mono-num">{tpl.template_key}</span>
                        </div>
                        <div class="comms-template-row" style={{ marginTop: 10 }}>
                          <div class="form-group">
                            <label>Default Channel</label>
                            <select
                              value={tplDraft.channel}
                              onChange={(e) =>
                                setTplDraft({
                                  ...tplDraft,
                                  channel: (e.target as HTMLSelectElement).value as "sms" | "email" | "both",
                                })
                              }
                            >
                              <option value="both">SMS + Email</option>
                              <option value="sms">SMS Only</option>
                              <option value="email">Email Only</option>
                            </select>
                          </div>
                          <label class="comms-checkbox-inline">
                            <input
                              type="checkbox"
                              checked={tplDraft.auto_send}
                              onChange={(e) =>
                                setTplDraft({ ...tplDraft, auto_send: (e.target as HTMLInputElement).checked })
                              }
                            />
                            <span>Auto-send on trigger</span>
                          </label>
                          <label class="comms-checkbox-inline">
                            <input
                              type="checkbox"
                              checked={tplDraft.is_active}
                              onChange={(e) =>
                                setTplDraft({ ...tplDraft, is_active: (e.target as HTMLInputElement).checked })
                              }
                            />
                            <span>Active</span>
                          </label>
                        </div>
                        <div class="form-group">
                          <label>Subject (Email)</label>
                          <input
                            type="text"
                            value={tplDraft.subject}
                            onInput={(e) => setTplDraft({ ...tplDraft, subject: (e.target as HTMLInputElement).value })}
                          />
                        </div>
                        <div class="form-group">
                          <label>Message Body</label>
                          <textarea
                            rows={3}
                            value={tplDraft.body}
                            onInput={(e) => setTplDraft({ ...tplDraft, body: (e.target as HTMLTextAreaElement).value })}
                          />
                        </div>
                        <div class="comms-template-actions">
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => {
                              setEditingKey(null);
                              setTplDraft(null);
                            }}
                          >
                            Cancel
                          </button>
                          <button type="submit" class="btn btn-primary btn-sm" disabled={savingTemplate}>
                            <Save size={12} /> {savingTemplate ? "Saving..." : "Save Template"}
                          </button>
                        </div>
                      </form>
                    ) : (
                      <>
                        <div class="comms-template-item-head">
                          <div class="comms-template-title-block">
                            <div class="comms-template-title-row">
                              <strong>{tpl.name}</strong>
                              {lifecycle && (
                                <span class="ticket-status-trigger-badge">
                                  <Bell size={11} /> Trigger: <code>{lifecycle.statusSlug}</code>
                                </span>
                              )}
                            </div>
                            <div class="comms-template-meta text-muted">
                              <span>{tpl.channel.toUpperCase()}</span>
                              <span aria-hidden="true">·</span>
                              <span>{anyAuto ? "Auto-send ON" : "Manual"}</span>
                              <span aria-hidden="true">·</span>
                              <span>{Number(tpl.is_active) === 1 ? "Active" : "Disabled"}</span>
                            </div>
                          </div>

                          <div class="comms-template-head-controls">
                            <div class="comms-inline-auto-toggles" role="group" aria-label={`${tpl.name} auto-send channels`}>
                              <label class="comms-inline-switch-label">
                                <span>Email Auto-Send</span>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={autoChannels.email}
                                  aria-label={`${tpl.name} Email Auto-Send`}
                                  disabled={Boolean(savingToggleKey)}
                                  class={`perm-switch perm-switch-sm${autoChannels.email ? " is-on" : ""}${emailBusy ? " is-busy" : ""}`}
                                  onClick={() => void handleToggleTemplateAutoChannel(tpl, "email")}
                                >
                                  <span class="perm-switch-thumb" />
                                </button>
                              </label>
                              <label class="comms-inline-switch-label">
                                <span>SMS Auto-Send</span>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={autoChannels.sms}
                                  aria-label={`${tpl.name} SMS Auto-Send`}
                                  disabled={Boolean(savingToggleKey)}
                                  class={`perm-switch perm-switch-sm${autoChannels.sms ? " is-on" : ""}${smsBusy ? " is-busy" : ""}`}
                                  onClick={() => void handleToggleTemplateAutoChannel(tpl, "sms")}
                                >
                                  <span class="perm-switch-thumb" />
                                </button>
                              </label>
                            </div>
                            <button type="button" class="btn btn-sm" onClick={() => startEditTemplate(tpl)}>
                              Edit
                            </button>
                          </div>
                        </div>
                        <p class="text-muted" style={{ fontSize: 12.5, margin: "6px 0 6px" }}>
                          {lifecycle ? lifecycle.triggerHint : tpl.description}
                        </p>
                        <div class="comms-template-preview-body">{tpl.body}</div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {showReviewsInline && <GoogleReviewsSettingsCard adminUnlocked={adminUnlocked} showAuditLog={false} />}
    </div>
  );
}
