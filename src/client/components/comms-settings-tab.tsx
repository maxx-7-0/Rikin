import { useCallback, useEffect, useState } from "preact/hooks";
import {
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
import type { NotificationTemplate } from "../types";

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
}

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
}: {
  adminUnlocked: boolean;
  onRequestAdminPin: () => void;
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

  // Template editing state
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [tplDraft, setTplDraft] = useState<{
    channel: "sms" | "email" | "both";
    subject: string;
    body: string;
    auto_send: boolean;
    is_active: boolean;
  } | null>(null);
  const [savingTemplate, setSavingTemplate] = useState(false);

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
            Unlock Admin PIN to configure SMS/Email delivery hooks and edit automated customer notification templates.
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

      {/* Notification Templates Card */}
      <div class="settings-section-card">
        <div class="settings-section-head">
          <div>
            <h2>Customer Notification Templates</h2>
            <p class="text-muted">
              Customize automated lifecycle messages and one-click job alerts. Supported tokens:{" "}
              <span class="mono-num" style={{ fontSize: 12 }}>
                {TOKEN_HINTS.join(" · ")}
              </span>
            </p>
          </div>
        </div>

        <div class="comms-templates-list">
          {templates.map((tpl) => {
            const isEditing = editingKey === tpl.template_key && tplDraft;
            return (
              <div key={tpl.template_key} class="comms-template-item">
                {isEditing ? (
                  <form onSubmit={handleSaveTemplate}>
                    <div class="comms-template-item-head">
                      <strong>{tpl.name}</strong>
                      <span class="text-muted">{tpl.template_key}</span>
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
                      <div>
                        <strong>{tpl.name}</strong>
                        <span class="text-muted">
                          {" "}
                          · {tpl.channel.toUpperCase()} · {Number(tpl.auto_send) === 1 ? "Auto-send ON" : "Manual"} ·{" "}
                          {Number(tpl.is_active) === 1 ? "Active" : "Disabled"}
                        </span>
                      </div>
                      <button type="button" class="btn btn-sm" onClick={() => startEditTemplate(tpl)}>
                        Edit
                      </button>
                    </div>
                    <p class="text-muted" style={{ fontSize: 12.5, margin: "4px 0 6px" }}>
                      {tpl.description}
                    </p>
                    <div class="comms-template-preview-body">{tpl.body}</div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
