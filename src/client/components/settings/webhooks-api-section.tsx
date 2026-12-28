import { useEffect, useState } from "preact/hooks";
import { Lock, Save, Send, Trash2, Webhook } from "lucide-preact";
import { api } from "../../api";
import { ConfirmDeleteModal } from "../confirm-delete-modal";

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
  deliveries: WebhookDelivery[];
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
  const [editingWebhook, setEditingWebhook] = useState(false);
  const [webhookDeliveries, setWebhookDeliveries] = useState<WebhookDelivery[]>([]);
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const loadWebhooks = async () => {
    setLoading(true);
    try {
      const res = await api<WebhookSettingsResponse>("GET", "/api/settings/webhooks");
      setHasSavedWebhook(res.hasSavedWebhook);
      setHasEnvWebhook(res.hasEnvWebhook);
      setActiveWebhookConfigured(res.activeConfigured);
      setWebhookDeliveries(res.deliveries || []);
      setEditingWebhook(false);
      setWebhookUrl("");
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
      await api("PUT", "/api/settings/webhooks", { webhook_url: trimmed });
      const res = await api<WebhookSettingsResponse>("GET", "/api/settings/webhooks");
      setHasSavedWebhook(res.hasSavedWebhook);
      setHasEnvWebhook(res.hasEnvWebhook);
      setActiveWebhookConfigured(res.activeConfigured);
      setWebhookDeliveries(res.deliveries || []);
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
      await api("PUT", "/api/settings/webhooks", { clear_webhook: true });
      const res = await api<WebhookSettingsResponse>("GET", "/api/settings/webhooks");
      setHasSavedWebhook(res.hasSavedWebhook);
      setHasEnvWebhook(res.hasEnvWebhook);
      setActiveWebhookConfigured(res.activeConfigured);
      setWebhookDeliveries(res.deliveries || []);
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

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    onSavedBanner(null);
    try {
      await api("POST", "/api/settings/webhooks/test", {});
      const res = await api<WebhookSettingsResponse>("GET", "/api/settings/webhooks");
      setWebhookDeliveries(res.deliveries || []);
      onSavedBanner("Test job.scheduled webhook event logged and dispatched.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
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
              <code>job.completed</code>, <code>invoice.overdue</code>, and <code>part.received</code>.
            </p>
          </div>
        </div>

        {hasSavedWebhook && !editingWebhook ? (
          <div class="vault-status-box">
            <div class="vault-status-info">
              <Lock size={15} class="vault-lock-icon" />
              <div>
                <strong>Webhook Endpoint URL</strong>
                <span class="vault-status-text">Saved &amp; encrypted on server — hidden from view</span>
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
        ) : (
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
          </form>
        )}

        {webhookDeliveries.length > 0 && (
          <div class="webhook-log-list">
            <div class="text-muted" style={{ fontSize: "12px", fontWeight: 600 }}>
              Recent Event Deliveries
            </div>
            {webhookDeliveries.slice(0, 10).map((d) => (
              <div key={d.id} class="webhook-log-row">
                <div>
                  <code>{d.event_type}</code>
                  <div class="text-muted" style={{ fontSize: "11px" }}>
                    {d.target_url || "No endpoint configured"}
                    {d.error_message ? ` · ${d.error_message}` : ""}
                  </div>
                </div>
                <span
                  class={`parts-status-tag tone-${
                    d.status === "delivered" ? "received" : d.status === "skipped" ? "ordered" : "requested"
                  }`}
                >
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
    </div>
  );
}
