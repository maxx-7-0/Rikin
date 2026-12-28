import { useEffect, useState } from "preact/hooks";
import { AlertTriangle, Check, Copy, KeyRound, Lock, RefreshCw, Save, Send, ShieldCheck, Trash2, Webhook } from "lucide-preact";
import { api } from "../../api";
import { ConfirmDeleteModal } from "../confirm-delete-modal";

type VaultStatus = "valid" | "unreadable_or_invalid" | "env_fallback" | "unset";

interface WebhookDelivery {
  id: string;
  event_type: string;
  target_url: string;
  status: string;
  response_code: number;
  error_message: string;
  created_at: string;
}

interface WebhookSettingsResponse {
  hasEnvWebhook: boolean;
  hasSavedWebhook: boolean;
  activeConfigured: boolean;
  vaultStatus: VaultStatus;
  hasEnvSigningSecret?: boolean;
  hasSavedSigningSecret?: boolean;
  signingActive?: boolean;
  signingSecretStatus?: VaultStatus;
  deliveries: WebhookDelivery[];
}

interface WebhookSaveResponse extends Omit<WebhookSettingsResponse, "deliveries"> {
  ok: boolean;
  generated_signing_secret?: string;
}

interface WebhookTestResponse {
  ok: boolean;
  status: "delivered" | "logged" | "blocked" | "failed";
  response_code: number;
  error_message: string | null;
}

function getDeliveryToneClass(status: string): string {
  switch (status) {
    case "delivered":
      return "tone-received";
    case "logged":
      return "tone-cancelled";
    case "blocked":
      return "tone-ordered";
    case "failed":
    default:
      return "tone-requested";
  }
}

export function WebhooksApiSettingsSection({
  onSavedBanner,
  onError,
}: {
  onSavedBanner: (msg: string | null) => void;
  onError: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [hasSavedWebhook, setHasSavedWebhook] = useState(false);
  const [hasEnvWebhook, setHasEnvWebhook] = useState(false);
  const [activeWebhookConfigured, setActiveWebhookConfigured] = useState(false);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus>("unset");
  const [editingWebhook, setEditingWebhook] = useState(false);

  const [signingSecretInput, setSigningSecretInput] = useState("");
  const [hasSavedSigningSecret, setHasSavedSigningSecret] = useState(false);
  const [hasEnvSigningSecret, setHasEnvSigningSecret] = useState(false);
  const [signingActive, setSigningActive] = useState(false);
  const [signingSecretStatus, setSigningSecretStatus] = useState<VaultStatus>("unset");
  const [editingSigningSecret, setEditingSigningSecret] = useState(false);
  const [revealedGeneratedSecret, setRevealedGeneratedSecret] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const [webhookDeliveries, setWebhookDeliveries] = useState<WebhookDelivery[]>([]);
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [savingSigningSecret, setSavingSigningSecret] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmClearSigning, setConfirmClearSigning] = useState(false);

  const applySettingsResponse = (res: WebhookSettingsResponse) => {
    setHasSavedWebhook(Boolean(res.hasSavedWebhook));
    setHasEnvWebhook(Boolean(res.hasEnvWebhook));
    setActiveWebhookConfigured(Boolean(res.activeConfigured));
    setVaultStatus(
      res.vaultStatus ||
        (res.hasSavedWebhook ? (res.activeConfigured ? "valid" : "unreadable_or_invalid") : res.hasEnvWebhook ? "env_fallback" : "unset"),
    );
    setHasSavedSigningSecret(Boolean(res.hasSavedSigningSecret));
    setHasEnvSigningSecret(Boolean(res.hasEnvSigningSecret));
    setSigningActive(Boolean(res.signingActive));
    setSigningSecretStatus(
      res.signingSecretStatus ||
        (res.hasSavedSigningSecret
          ? res.signingActive
            ? "valid"
            : "unreadable_or_invalid"
          : res.hasEnvSigningSecret
            ? "env_fallback"
            : "unset"),
    );
    setWebhookDeliveries(res.deliveries || []);
  };

  const refreshWebhooks = async () => {
    const res = await api<WebhookSettingsResponse>("GET", "/api/settings/webhooks");
    applySettingsResponse(res);
  };

  const loadWebhooks = async () => {
    setLoading(true);
    try {
      await refreshWebhooks();
      setEditingWebhook(false);
      setWebhookUrl("");
      setEditingSigningSecret(false);
      setSigningSecretInput("");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadWebhooks();
  }, []);

  const handleSaveWebhook = async (e: Event) => {
    e.preventDefault();
    const trimmed = webhookUrl.trim();
    if (!trimmed) return;
    setSavingWebhook(true);
    onSavedBanner(null);
    try {
      await api<WebhookSaveResponse>("PUT", "/api/settings/webhooks", { webhook_url: trimmed });
      await refreshWebhooks();
      setWebhookUrl("");
      setEditingWebhook(false);
      onSavedBanner("Webhook endpoint encrypted and saved on server — hidden from view.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleClearWebhook = async () => {
    setSavingWebhook(true);
    onSavedBanner(null);
    try {
      await api<WebhookSaveResponse>("PUT", "/api/settings/webhooks", { clear_webhook: true });
      await refreshWebhooks();
      setWebhookUrl("");
      setEditingWebhook(false);
      setConfirmClear(false);
      onSavedBanner("Removed saved webhook endpoint from server.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleGenerateSigningSecret = async () => {
    setSavingSigningSecret(true);
    onSavedBanner(null);
    try {
      const saved = await api<WebhookSaveResponse>("PUT", "/api/settings/webhooks", {
        generate_signing_secret: true,
      });
      if (saved.generated_signing_secret) {
        setRevealedGeneratedSecret(saved.generated_signing_secret);
        setCopiedSecret(false);
      }
      await refreshWebhooks();
      setEditingSigningSecret(false);
      setSigningSecretInput("");
      onSavedBanner("Generated and encrypted a new HMAC-SHA256 signing secret. Copy it now — it is shown once.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingSigningSecret(false);
    }
  };

  const handleSaveSigningSecret = async (e: Event) => {
    e.preventDefault();
    const trimmed = signingSecretInput.trim();
    if (!trimmed) return;
    setSavingSigningSecret(true);
    onSavedBanner(null);
    try {
      await api<WebhookSaveResponse>("PUT", "/api/settings/webhooks", { signing_secret: trimmed });
      await refreshWebhooks();
      setSigningSecretInput("");
      setEditingSigningSecret(false);
      setRevealedGeneratedSecret(null);
      onSavedBanner("Webhook signing secret encrypted and saved on server.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingSigningSecret(false);
    }
  };

  const handleClearSigningSecret = async () => {
    setSavingSigningSecret(true);
    onSavedBanner(null);
    try {
      await api<WebhookSaveResponse>("PUT", "/api/settings/webhooks", { clear_signing_secret: true });
      await refreshWebhooks();
      setSigningSecretInput("");
      setEditingSigningSecret(false);
      setRevealedGeneratedSecret(null);
      setConfirmClearSigning(false);
      onSavedBanner("Removed saved webhook signing secret from server.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingSigningSecret(false);
    }
  };

  const handleCopyRevealedSecret = async () => {
    if (!revealedGeneratedSecret) return;
    try {
      await navigator.clipboard.writeText(revealedGeneratedSecret);
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 2000);
    } catch {
      onError("Unable to copy automatically — please select and copy the signing secret manually.");
    }
  };

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    onSavedBanner(null);
    try {
      const result = await api<WebhookTestResponse>("POST", "/api/settings/webhooks/test", {});
      onSavedBanner(
        `Test job.scheduled webhook delivered (HTTP ${result.response_code || 200}).`,
      );
    } catch (err) {
      onError((err as Error).message || "Test webhook delivery failed.");
    } finally {
      try {
        await refreshWebhooks();
      } catch {
        // Keep primary test result banner visible if refresh fails
      }
      setTestingWebhook(false);
    }
  };

  if (loading) {
    return <div class="loading-text">Loading Webhooks &amp; API settings...</div>;
  }

  return (
    <div class="settings-grid">
      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <Webhook size={18} />
          <div>
            <h2>Automated Lifecycle Webhooks</h2>
            <p class="text-muted">
              Stream real-time JSON events to automation platforms (Zapier, Make, n8n, or custom CRMs) for{" "}
              <code>job.scheduled</code>, <code>job.en_route</code>, <code>quote.sent</code>,{" "}
              <code>quote.approved</code>, <code>job.completed</code>, <code>invoice.paid</code>,{" "}
              <code>invoice.overdue</code>, <code>part.received</code>, <code>notification.sent</code>, and{" "}
              <code>message.customer_received</code>.
            </p>
          </div>
        </div>

        {vaultStatus === "valid" && !editingWebhook ? (
          <div class="vault-status-box">
            <div class="vault-status-info">
              <Lock size={15} class="vault-lock-icon" />
              <div>
                <strong>Webhook Endpoint URL</strong>
                <span class="vault-status-text">Active &amp; encrypted on server — hidden from view</span>
              </div>
            </div>
            <div class="vault-status-actions">
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => {
                  setEditingWebhook(true);
                  setWebhookUrl("");
                }}
              >
                Replace Endpoint
              </button>
              <button
                type="button"
                class="btn btn-sm"
                disabled={savingWebhook}
                onClick={() => setConfirmClear(true)}
              >
                <Trash2 size={14} /> Remove
              </button>
              <button
                type="button"
                class="btn btn-sm"
                disabled={testingWebhook}
                onClick={() => void handleTestWebhook()}
              >
                <Send size={14} /> {testingWebhook ? "Sending..." : "Send Test Event"}
              </button>
            </div>
          </div>
        ) : vaultStatus === "unreadable_or_invalid" && !editingWebhook ? (
          <div
            class="vault-status-box"
            role="alert"
            style={{
              borderColor: "var(--warning)",
              background: "var(--warning-tint)",
            }}
          >
            <div class="vault-status-info">
              <AlertTriangle size={16} style={{ color: "var(--warning)", flexShrink: 0, marginTop: 2 }} />
              <div>
                <strong>Webhook Endpoint Needs Attention</strong>
                <span style={{ fontSize: "12.5px", color: "var(--warning)", fontWeight: 500 }}>
                  Stored value could not be decrypted or is not a valid URL. Replace or remove it.
                </span>
                {hasEnvWebhook && activeWebhookConfigured && (
                  <span class="text-muted" style={{ fontSize: "12px", marginTop: 2 }}>
                    Server environment <code>WEBHOOK_URL</code> fallback is currently active.
                  </span>
                )}
              </div>
            </div>
            <div class="vault-status-actions">
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => {
                  setEditingWebhook(true);
                  setWebhookUrl("");
                }}
              >
                Replace Endpoint
              </button>
              {hasSavedWebhook && (
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={savingWebhook}
                  onClick={() => setConfirmClear(true)}
                >
                  <Trash2 size={14} /> Remove
                </button>
              )}
              {activeWebhookConfigured && (
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={testingWebhook}
                  onClick={() => void handleTestWebhook()}
                >
                  <Send size={14} /> {testingWebhook ? "Sending..." : "Send Test Event"}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {vaultStatus === "env_fallback" && !editingWebhook && (
              <div class="vault-status-box">
                <div class="vault-status-info">
                  <Webhook size={15} style={{ color: "var(--text-muted)", flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong>Server Environment Fallback Active</strong>
                    <span class="text-muted" style={{ fontSize: "12.5px" }}>
                      Delivering via server environment <code>WEBHOOK_URL</code>. Save a URL below to override it in the encrypted vault.
                    </span>
                  </div>
                </div>
                <div class="vault-status-actions">
                  <span class="parts-status-tag tone-cancelled">env fallback</span>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={testingWebhook}
                    onClick={() => void handleTestWebhook()}
                  >
                    <Send size={14} /> {testingWebhook ? "Sending..." : "Send Test Event"}
                  </button>
                </div>
              </div>
            )}

            <form class="settings-form" onSubmit={(e) => void handleSaveWebhook(e)}>
              <div class="form-group">
                <label htmlFor="settings-webhook-url">
                  {editingWebhook
                    ? "Replace Webhook Endpoint URL (Write-Only Vault)"
                    : "Webhook Endpoint URL (Zapier, Make, n8n, or custom CRM)"}
                </label>
                <input
                  id="settings-webhook-url"
                  type="url"
                  required
                  autoComplete="off"
                  placeholder={
                    hasEnvWebhook
                      ? "Server environment WEBHOOK_URL active — paste URL to override"
                      : "https://hooks.example.com/rikin-events"
                  }
                  value={webhookUrl}
                  onInput={(e) => setWebhookUrl((e.target as HTMLInputElement).value)}
                />
                <span class="settings-key-meta">
                  Once saved, the endpoint URL is encrypted on the server and no longer visible in Settings. Use{" "}
                  <strong>Communications → Channels</strong> for direct SMS/Email relays.
                </span>
              </div>

              <div class="settings-actions">
                <button
                  type="submit"
                  class="btn btn-primary btn-sm"
                  disabled={savingWebhook || !webhookUrl.trim()}
                >
                  <Save size={14} /> {savingWebhook ? "Encrypting..." : "Save & Encrypt Endpoint"}
                </button>
                {editingWebhook && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => {
                      setEditingWebhook(false);
                      setWebhookUrl("");
                    }}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </form>
          </div>
        )}

        <div style={{ marginTop: 18, paddingTop: 16, borderTop: "1px solid var(--border)" }}>
          <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 10 }}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: 8, minWidth: 0 }}>
              <ShieldCheck size={16} style={{ marginTop: 2, flexShrink: 0, color: signingActive ? "var(--success)" : "var(--text-muted)" }} />
              <div style={{ minWidth: 0 }}>
                <strong style={{ fontSize: "13.5px" }}>HMAC-SHA256 Payload Signing Secret (Optional)</strong>
                <p class="text-muted" style={{ fontSize: "12px", marginTop: 2 }}>
                  When configured, outgoing requests include <code>X-Rikin-Timestamp</code> and{" "}
                  <code>X-Rikin-Signature-256: sha256=HMAC(secret, &quot;&lt;timestamp&gt;.&lt;raw_body&gt;&quot;)</code>.
                </p>
              </div>
            </div>
          </div>

          {revealedGeneratedSecret && (
            <div
              class="vault-status-box"
              role="status"
              style={{
                marginBottom: 12,
                borderColor: "var(--success)",
                background: "var(--success-tint)",
                flexDirection: "column",
                alignItems: "stretch",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong style={{ fontSize: "12.5px", color: "var(--success)" }}>
                  New Signing Secret (Shown Once — Copy Now)
                </strong>
                <div style={{ display: "flex", gap: 6 }}>
                  <button type="button" class="btn btn-sm" onClick={() => void handleCopyRevealedSecret()}>
                    {copiedSecret ? <Check size={13} /> : <Copy size={13} />} {copiedSecret ? "Copied" : "Copy Secret"}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => setRevealedGeneratedSecret(null)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
              <code
                style={{
                  display: "block",
                  padding: "8px 10px",
                  borderRadius: 6,
                  background: "var(--surface)",
                  border: "1px solid var(--border)",
                  fontSize: "12px",
                  wordBreak: "break-all",
                }}
              >
                {revealedGeneratedSecret}
              </code>
              <span class="text-muted" style={{ fontSize: "11.5px" }}>
                Store this secret in your webhook receiver now. Once dismissed or refreshed, it cannot be viewed again.
              </span>
            </div>
          )}

          {signingSecretStatus === "valid" && !editingSigningSecret ? (
            <div class="vault-status-box">
              <div class="vault-status-info">
                <KeyRound size={15} class="vault-lock-icon" />
                <div>
                  <strong>Signing Secret</strong>
                  <span class="vault-status-text">Active &amp; encrypted on server — hidden from view</span>
                </div>
              </div>
              <div class="vault-status-actions">
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={savingSigningSecret}
                  onClick={() => void handleGenerateSigningSecret()}
                >
                  <RefreshCw size={13} /> Regenerate
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setEditingSigningSecret(true);
                    setSigningSecretInput("");
                  }}
                >
                  Replace
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={savingSigningSecret}
                  onClick={() => setConfirmClearSigning(true)}
                >
                  <Trash2 size={14} /> Clear
                </button>
              </div>
            </div>
          ) : signingSecretStatus === "unreadable_or_invalid" && !editingSigningSecret ? (
            <div
              class="vault-status-box"
              role="alert"
              style={{
                borderColor: "var(--warning)",
                background: "var(--warning-tint)",
              }}
            >
              <div class="vault-status-info">
                <AlertTriangle size={15} style={{ color: "var(--warning)", flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>Signing Secret Needs Attention</strong>
                  <span style={{ fontSize: "12.5px", color: "var(--warning)", fontWeight: 500 }}>
                    Stored signing secret could not be decrypted or is too short. Regenerate, replace, or clear it.
                  </span>
                </div>
              </div>
              <div class="vault-status-actions">
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={savingSigningSecret}
                  onClick={() => void handleGenerateSigningSecret()}
                >
                  <RefreshCw size={13} /> Generate
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setEditingSigningSecret(true);
                    setSigningSecretInput("");
                  }}
                >
                  Replace
                </button>
                {hasSavedSigningSecret && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={savingSigningSecret}
                    onClick={() => setConfirmClearSigning(true)}
                  >
                    <Trash2 size={14} /> Clear
                  </button>
                )}
              </div>
            </div>
          ) : !editingSigningSecret ? (
            <div class="vault-status-box">
              <div class="vault-status-info">
                <KeyRound size={15} style={{ color: "var(--text-muted)", flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>
                    {signingSecretStatus === "env_fallback"
                      ? "Server Environment Signing Secret Active"
                      : "Signing Disabled"}
                  </strong>
                  <span class="text-muted" style={{ fontSize: "12.5px" }}>
                    {signingSecretStatus === "env_fallback"
                      ? "Using server environment WEBHOOK_SIGNING_SECRET. Generate or set a vault secret to override."
                      : "Generate or paste a signing secret (16+ chars) to attach HMAC-SHA256 verification headers."}
                  </span>
                </div>
              </div>
              <div class="vault-status-actions">
                {hasEnvSigningSecret && signingSecretStatus === "env_fallback" && (
                  <span class="parts-status-tag tone-cancelled">env fallback</span>
                )}
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={savingSigningSecret}
                  onClick={() => void handleGenerateSigningSecret()}
                >
                  <KeyRound size={13} /> {savingSigningSecret ? "Generating..." : "Generate Secret"}
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setEditingSigningSecret(true);
                    setSigningSecretInput("");
                  }}
                >
                  Set Custom Secret
                </button>
              </div>
            </div>
          ) : (
            <form class="settings-form" onSubmit={(e) => void handleSaveSigningSecret(e)}>
              <div class="form-group">
                <label htmlFor="settings-webhook-signing-secret">
                  Custom HMAC-SHA256 Signing Secret (min 16 characters, Write-Only Vault)
                </label>
                <input
                  id="settings-webhook-signing-secret"
                  type="password"
                  minLength={16}
                  required
                  autoComplete="new-password"
                  placeholder="whsec_..."
                  value={signingSecretInput}
                  onInput={(e) => setSigningSecretInput((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="settings-actions">
                <button
                  type="submit"
                  class="btn btn-primary btn-sm"
                  disabled={savingSigningSecret || signingSecretInput.trim().length < 16}
                >
                  <Save size={14} /> {savingSigningSecret ? "Saving..." : "Save Signing Secret"}
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={savingSigningSecret}
                  onClick={() => void handleGenerateSigningSecret()}
                >
                  <KeyRound size={13} /> Generate Instead
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setEditingSigningSecret(false);
                    setSigningSecretInput("");
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      </section>

      <section class="settings-card settings-card-full">
        <div class="settings-card-head" style={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 10, minWidth: 0 }}>
            <Send size={17} />
            <div>
              <h2>Recent Event Deliveries</h2>
              <p class="text-muted">
                Latest outgoing webhook payloads, HTTP response codes, and delivery diagnostics.
              </p>
            </div>
          </div>
          {activeWebhookConfigured && (
            <button
              type="button"
              class="btn btn-sm"
              disabled={testingWebhook}
              onClick={() => void handleTestWebhook()}
            >
              <Send size={13} /> {testingWebhook ? "Sending..." : "Send Test Event"}
            </button>
          )}
        </div>

        {webhookDeliveries.length === 0 ? (
          <div class="webhook-empty-state" role="status">
            <Webhook size={18} />
            <div>
              <strong>Delivery log is empty</strong>
              <p class="text-muted">
                No webhook events delivered yet. Click Send Test Event to verify your endpoint.
              </p>
            </div>
          </div>
        ) : (
          <div class="webhook-log-list">
            {webhookDeliveries.slice(0, 10).map((d) => (
              <div key={d.id} class="webhook-log-row">
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <code>{d.event_type}</code>
                    {d.created_at && (
                      <span class="text-muted tabular-nums" style={{ fontSize: "11px" }}>
                        {new Date(d.created_at.includes("T") ? d.created_at : `${d.created_at.replace(" ", "T")}Z`).toLocaleString()}
                      </span>
                    )}
                  </div>
                  <div class="text-muted" style={{ fontSize: "11.5px", marginTop: 2, wordBreak: "break-all" }}>
                    {d.target_url || "No endpoint configured"}
                    {d.error_message ? ` · ${d.error_message}` : ""}
                  </div>
                </div>
                <span class={`parts-status-tag ${getDeliveryToneClass(d.status)}`}>
                  {d.status}
                  {d.response_code ? ` ${d.response_code}` : ""}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {confirmClear && (
        <ConfirmDeleteModal
          title="Remove Saved Webhook Endpoint"
          itemName="Saved Lifecycle Webhook URL"
          description="Automated lifecycle webhook deliveries to this saved endpoint will stop unless a server environment WEBHOOK_URL is configured."
          confirmLabel="Remove"
          countdownSeconds={3}
          busy={savingWebhook}
          onConfirm={handleClearWebhook}
          onCancel={() => !savingWebhook && setConfirmClear(false)}
        />
      )}

      {confirmClearSigning && (
        <ConfirmDeleteModal
          title="Clear Webhook Signing Secret"
          itemName="Saved HMAC-SHA256 Signing Secret"
          description="Outgoing webhook requests will stop attaching X-Rikin-Signature-256 unless WEBHOOK_SIGNING_SECRET is set in the server environment."
          confirmLabel="Clear Secret"
          countdownSeconds={3}
          busy={savingSigningSecret}
          onConfirm={handleClearSigningSecret}
          onCancel={() => !savingSigningSecret && setConfirmClearSigning(false)}
        />
      )}
    </div>
  );
}
