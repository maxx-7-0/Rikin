import { useCallback, useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  Landmark,
  Plug,
  RefreshCw,
  RotateCw,
  Save,
  Trash2,
} from "lucide-preact";
import { api } from "../api";
import type {
  AccountingConnectionTestResult,
  AccountingSettingsPublic,
  AccountingSyncRecord,
} from "../types";

export function AccountingSettingsTab({
  onSaved,
  onBanner,
  onError,
}: {
  onSaved?: () => Promise<void> | void;
  onBanner: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const [enabled, setEnabled] = useState(false);
  const [bigcapitalUrl, setBigcapitalUrl] = useState("");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [apiKeyMasked, setApiKeyMasked] = useState("");
  const [hasApiKey, setHasApiKey] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [clearStoredKey, setClearStoredKey] = useState(false);

  const [autoSyncInvoices, setAutoSyncInvoices] = useState(true);
  const [autoSyncCustomers, setAutoSyncCustomers] = useState(true);
  const [autoSyncBills, setAutoSyncBills] = useState(true);

  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [failedItems, setFailedItems] = useState<AccountingSyncRecord[]>([]);
  const [recentItems, setRecentItems] = useState<AccountingSyncRecord[]>([]);
  const [syncCounts, setSyncCounts] = useState<{ synced: number; failed: number }>({ synced: 0, failed: 0 });
  const [logFilter, setLogFilter] = useState<"failed" | "recent">("failed");
  const [testResult, setTestResult] = useState<AccountingConnectionTestResult | null>(null);

  const applyResponse = useCallback((res: AccountingSettingsPublic) => {
    setEnabled(Boolean(res.enabled));
    setBigcapitalUrl(res.bigcapital_url || "");
    setApiKeyMasked(res.api_key_masked || "");
    setHasApiKey(Boolean(res.has_api_key));
    setApiKeyInput("");
    setClearStoredKey(false);
    setAutoSyncInvoices(Boolean(res.auto_sync_invoices));
    setAutoSyncCustomers(Boolean(res.auto_sync_customers));
    setAutoSyncBills(Boolean(res.auto_sync_bills));
    setLastSyncAt(res.last_sync_at || null);
    setLastError(res.last_error || null);
    const log = res.sync_log;
    if (log) {
      setFailedItems(log.failed || []);
      setRecentItems(log.recent || []);
      setSyncCounts(log.counts || { synced: 0, failed: 0 });
      if ((log.failed || []).length === 0 && (log.recent || []).length > 0) {
        setLogFilter("recent");
      }
    }
  }, []);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<AccountingSettingsPublic>("GET", "/api/settings/accounting");
      applyResponse(res);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [applyResponse, onError]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const handleSave = async (e: Event) => {
    e.preventDefault();
    setSaving(true);
    setTestResult(null);
    try {
      const res = await api<AccountingSettingsPublic>("PUT", "/api/settings/accounting", {
        enabled,
        bigcapital_url: bigcapitalUrl.trim(),
        api_key: apiKeyInput.trim() ? apiKeyInput.trim() : undefined,
        clear_api_key: clearStoredKey || undefined,
        auto_sync_invoices: autoSyncInvoices,
        auto_sync_customers: autoSyncCustomers,
        auto_sync_bills: autoSyncBills,
      });
      applyResponse(res);
      await onSaved?.();
      onBanner(
        res.accounting_enabled
          ? "Bigcapital accounting integration enabled and saved."
          : "Accounting integration settings saved.",
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api<AccountingConnectionTestResult>("POST", "/api/settings/accounting/test", {
        bigcapital_url: bigcapitalUrl.trim(),
        api_key: apiKeyInput.trim() ? apiKeyInput.trim() : undefined,
      });
      setTestResult(res);
      if (res.ok) {
        onBanner(res.message || "Connected to Bigcapital.");
      }
    } catch (err) {
      setTestResult({
        ok: false,
        error: (err as Error).message,
        latency_ms: 0,
      });
    } finally {
      setTesting(false);
    }
  };

  const handleRetryFailed = async () => {
    setRetrying(true);
    try {
      const res = await api<{
        ok: boolean;
        attempted: number;
        succeeded: number;
        failed: number;
        settings: AccountingSettingsPublic;
        sync_log: AccountingSettingsPublic["sync_log"];
      }>("POST", "/api/settings/accounting/retry-failed");
      applyResponse({
        ...res.settings,
        sync_log: res.sync_log,
      });
      onBanner(
        res.attempted === 0
          ? "No failed accounting records to retry."
          : `Retried ${res.attempted} record${res.attempted === 1 ? "" : "s"}: ${res.succeeded} synced, ${res.failed} failed.`,
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setRetrying(false);
    }
  };

  const formatTimestamp = (iso: string | null | undefined) => {
    if (!iso) return "Never";
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return iso;
    return parsed.toLocaleString();
  };

  const displayedRows = logFilter === "failed" ? failedItems : recentItems;

  return (
    <div class="accounting-settings-stack">
      <section class="settings-card">
        <div class="settings-card-header">
          <div class="settings-card-title-row">
            <Landmark size={18} />
            <div>
              <h2>Accounting Integration (Bigcapital)</h2>
              <p class="text-muted">
                Connect Rikin to your self-hosted Bigcapital instance for embedded workspace access and automated
                double-entry synchronization.
              </p>
            </div>
          </div>
          <span class={`accounting-status-badge ${enabled && bigcapitalUrl.trim() ? "is-active" : "is-inactive"}`}>
            {enabled && bigcapitalUrl.trim() ? "Enabled" : "Disabled"}
          </span>
        </div>

        {loading ? (
          <div class="loading-text">Loading accounting configuration…</div>
        ) : (
          <form onSubmit={handleSave} class="accounting-settings-form">
            <label class="accounting-master-toggle">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled((e.target as HTMLInputElement).checked)}
              />
              <div>
                <strong>Enable Accounting Tab &amp; Auto-Sync</strong>
                <span>
                  Shows the Accounting sidebar workspace for permitted users and activates real-time API syncing.
                </span>
              </div>
            </label>

            <div class="form-row">
              <div class="form-group">
                <label for="bigcapital-url">Bigcapital Internal URL</label>
                <input
                  id="bigcapital-url"
                  type="url"
                  value={bigcapitalUrl}
                  placeholder="http://bigcapital:3000"
                  onInput={(e) => setBigcapitalUrl((e.target as HTMLInputElement).value)}
                />
                <small class="field-hint">
                  Internal or reverse-proxyable HTTP/HTTPS origin reachable by Rikin (e.g.{" "}
                  <code>http://bigcapital:3000</code>).
                </small>
              </div>

              <div class="form-group">
                <label for="bigcapital-api-key">Organization API Key</label>
                <div class="accounting-key-row">
                  <input
                    id="bigcapital-api-key"
                    type={showKey ? "text" : "password"}
                    value={clearStoredKey ? "" : apiKeyInput}
                    placeholder={
                      clearStoredKey
                        ? "Key will be cleared on save"
                        : hasApiKey
                          ? apiKeyMasked || "bc_••••••••"
                          : "bc_..."
                    }
                    onInput={(e) => {
                      setClearStoredKey(false);
                      setApiKeyInput((e.target as HTMLInputElement).value);
                    }}
                    autocomplete="off"
                  />
                  <button
                    type="button"
                    class="btn btn-sm"
                    aria-label={showKey ? "Hide API key" : "Show API key"}
                    onClick={() => setShowKey(!showKey)}
                  >
                    {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                  {hasApiKey && !clearStoredKey && (
                    <button
                      type="button"
                      class="btn btn-sm"
                      title="Clear saved API key on save"
                      onClick={() => {
                        setClearStoredKey(true);
                        setApiKeyInput("");
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
                <small class="field-hint">
                  {hasApiKey && !clearStoredKey
                    ? `Saved key: ${apiKeyMasked}. Leave blank to keep existing key.`
                    : "Sent as Bearer authentication for API sync and proxied workspace requests."}
                </small>
              </div>
            </div>

            <div class="accounting-sync-options">
              <div class="accounting-sync-options-title">Automatic Background Sync Triggers</div>
              <label class="accounting-check">
                <input
                  type="checkbox"
                  checked={autoSyncInvoices}
                  onChange={(e) => setAutoSyncInvoices((e.target as HTMLInputElement).checked)}
                />
                <span>Auto-sync paid invoices &amp; customer payments</span>
              </label>
              <label class="accounting-check">
                <input
                  type="checkbox"
                  checked={autoSyncCustomers}
                  onChange={(e) => setAutoSyncCustomers((e.target as HTMLInputElement).checked)}
                />
                <span>Auto-sync customers</span>
              </label>
              <label class="accounting-check">
                <input
                  type="checkbox"
                  checked={autoSyncBills}
                  onChange={(e) => setAutoSyncBills((e.target as HTMLInputElement).checked)}
                />
                <span>Auto-sync vendor bills (purchase orders)</span>
              </label>
            </div>

            <div class="accounting-status-panel">
              <div class="accounting-status-item">
                <span class="accounting-status-label">Last Successful Sync</span>
                <strong>{formatTimestamp(lastSyncAt)}</strong>
              </div>
              <div class="accounting-status-item">
                <span class="accounting-status-label">Synced Records</span>
                <strong class="mono-num">{syncCounts.synced}</strong>
              </div>
              <div class="accounting-status-item">
                <span class="accounting-status-label">Failed Queue</span>
                <strong class={`mono-num ${syncCounts.failed > 0 ? "text-danger" : ""}`}>{syncCounts.failed}</strong>
              </div>
            </div>

            {lastError && (
              <div class="accounting-error-banner" role="alert">
                <AlertTriangle size={16} />
                <div>
                  <strong>Last Sync Error</strong>
                  <div>{lastError}</div>
                </div>
              </div>
            )}

            {testResult && (
              <div class={`accounting-test-banner ${testResult.ok ? "is-ok" : "is-fail"}`} role="status">
                {testResult.ok ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
                <div>
                  <strong>{testResult.ok ? "Connection Verified" : "Connection Failed"}</strong>
                  <div>
                    {testResult.ok
                      ? `${testResult.message || "Reachable"} (${testResult.latency_ms}ms)`
                      : `${testResult.error || "Unable to reach Bigcapital"}${testResult.status ? ` (HTTP ${testResult.status})` : ""}`}
                  </div>
                </div>
              </div>
            )}

            <div class="accounting-actions-row">
              <button type="submit" class="btn btn-primary" disabled={saving}>
                <Save size={15} />
                <span>{saving ? "Saving..." : "Save Accounting Settings"}</span>
              </button>
              <button
                type="button"
                class="btn"
                disabled={testing || !bigcapitalUrl.trim()}
                onClick={() => void handleTestConnection()}
              >
                <Plug size={15} />
                <span>{testing ? "Testing..." : "Test Connection"}</span>
              </button>
              <button type="button" class="btn" disabled={loading} onClick={() => void loadSettings()}>
                <RefreshCw size={15} />
                <span>Refresh</span>
              </button>
            </div>
          </form>
        )}
      </section>

      <section class="settings-card">
        <div class="settings-card-header">
          <div>
            <h2>Sync Activity &amp; Failed Queue</h2>
            <p class="text-muted">
              Tracks idempotent mappings in <code>accounting_sync_map</code> so entities are never double-posted.
            </p>
          </div>
          <div class="accounting-log-toolbar">
            <div class="accounting-seg-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={logFilter === "failed"}
                class={`accounting-seg-btn ${logFilter === "failed" ? "active" : ""}`}
                onClick={() => setLogFilter("failed")}
              >
                Failed ({syncCounts.failed})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={logFilter === "recent"}
                class={`accounting-seg-btn ${logFilter === "recent" ? "active" : ""}`}
                onClick={() => setLogFilter("recent")}
              >
                Recent ({recentItems.length})
              </button>
            </div>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              disabled={retrying || !enabled || !bigcapitalUrl.trim() || syncCounts.failed === 0}
              onClick={() => void handleRetryFailed()}
            >
              <RotateCw size={14} />
              <span>{retrying ? "Retrying..." : `Retry Failed (${syncCounts.failed})`}</span>
            </button>
          </div>
        </div>

        {displayedRows.length === 0 ? (
          <div class="empty-inline-note">
            {logFilter === "failed"
              ? "No failed Bigcapital sync records."
              : "No synchronization records recorded yet."}
          </div>
        ) : (
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Entity</th>
                  <th>Status</th>
                  <th>Rikin ID</th>
                  <th>Bigcapital ID</th>
                  <th>Last Attempt</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {displayedRows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <span class="accounting-entity-tag">{row.entity_type}</span>
                    </td>
                    <td>
                      <span class={`accounting-sync-state is-${row.sync_status}`}>{row.sync_status}</span>
                    </td>
                    <td class="mono-num">{row.local_id}</td>
                    <td class="mono-num">{row.external_id || "—"}</td>
                    <td>{formatTimestamp(row.last_synced_at)}</td>
                    <td class={row.error_message ? "text-danger" : "text-muted"}>
                      {row.error_message || "Synced"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
