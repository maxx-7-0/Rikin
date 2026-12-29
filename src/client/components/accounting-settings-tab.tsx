import { useCallback, useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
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
  AccountingAccountMappings,
  AccountingConnectionTestResult,
  AccountingSettingsPublic,
  AccountingSyncRecord,
  BigcapitalAccountOption,
} from "../types";

const COA_SLOTS: Array<{
  key: keyof AccountingAccountMappings;
  label: string;
  group: "revenue_tax" | "clearing";
  placeholderId: string;
  placeholderName: string;
}> = [
  { key: "parts_revenue", label: "Parts Revenue", group: "revenue_tax", placeholderId: "e.g. 4010", placeholderName: "Parts Sales Income" },
  { key: "labor_revenue", label: "Labor Revenue", group: "revenue_tax", placeholderId: "e.g. 4020", placeholderName: "Service Labor Income" },
  { key: "diagnostic_fees", label: "Diagnostic / Trip Fees", group: "revenue_tax", placeholderId: "e.g. 4030", placeholderName: "Diagnostic & Dispatch Fees" },
  { key: "sales_tax_liability", label: "Sales Tax Liability", group: "revenue_tax", placeholderId: "e.g. 2100", placeholderName: "Sales Tax Payable" },
  { key: "clearing_stripe", label: "Stripe Clearing Account", group: "clearing", placeholderId: "e.g. 1050", placeholderName: "Stripe Clearing" },
  { key: "clearing_cash", label: "Cash Clearing Account", group: "clearing", placeholderId: "e.g. 1010", placeholderName: "Undeposited Cash" },
  { key: "clearing_check", label: "Check Clearing Account", group: "clearing", placeholderId: "e.g. 1020", placeholderName: "Undeposited Checks" },
];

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

  const [accountMappings, setAccountMappings] = useState<AccountingAccountMappings>({});
  const [fetchedAccounts, setFetchedAccounts] = useState<BigcapitalAccountOption[]>([]);
  const [fetchingAccounts, setFetchingAccounts] = useState(false);
  const [accountsFetchNotice, setAccountsFetchNotice] = useState<string | null>(null);

  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [failedItems, setFailedItems] = useState<AccountingSyncRecord[]>([]);
  const [recentItems, setRecentItems] = useState<AccountingSyncRecord[]>([]);
  const [syncCounts, setSyncCounts] = useState<{ synced: number; failed: number }>({ synced: 0, failed: 0 });
  const [logFilter, setLogFilter] = useState<"failed" | "recent">("failed");
  const [testResult, setTestResult] = useState<AccountingConnectionTestResult | null>(null);
  const [copiedIdKey, setCopiedIdKey] = useState<string | null>(null);
  const [expandedErrorIds, setExpandedErrorIds] = useState<Record<string, boolean>>({});

  const formatSyncError = (raw: unknown): string => {
    if (raw === null || raw === undefined) return "";
    const extract = (val: unknown, depth = 0): string[] => {
      if (val === null || val === undefined || depth > 4) return [];
      if (typeof val === "string") {
        const t = val.trim();
        if (!t || t === "[object Object]") return [];
        const httpMatch = t.match(/^(HTTP\s+\d{3}):\s*(.+)$/is);
        if (httpMatch) {
          const rest = httpMatch[2].trim();
          if (rest === "[object Object]") {
            return [`${httpMatch[1].toUpperCase()}: Bigcapital rejected the request`];
          }
          const inner = extract(rest, depth + 1);
          return inner.length > 0 ? [`${httpMatch[1].toUpperCase()}: ${inner.join(" — ")}`] : [t];
        }
        if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
          try {
            const parsed = JSON.parse(t);
            const inner = extract(parsed, depth + 1);
            if (inner.length > 0) return inner;
          } catch {
            // plain text
          }
        }
        return [t];
      }
      if (Array.isArray(val)) return val.flatMap((item) => extract(item, depth + 1));
      if (typeof val === "object") {
        const rec = val as Record<string, unknown>;
        const out: string[] = [];
        if (rec.constraints && typeof rec.constraints === "object") {
          for (const msg of Object.values(rec.constraints as Record<string, unknown>)) {
            if (typeof msg === "string" && msg.trim()) out.push(msg.trim());
          }
        }
        for (const k of ["message", "detail", "error", "errors"]) {
          if (rec[k] !== undefined && rec[k] !== null && rec[k] !== "") {
            out.push(...extract(rec[k], depth + 1));
          }
        }
        if (out.length > 0) return out;
        return Object.entries(rec)
          .map(([k, v]) => {
            const inner = extract(v, depth + 1);
            return inner.length > 0 ? `${k}: ${inner.join(", ")}` : "";
          })
          .filter(Boolean);
      }
      return [String(val)];
    };
    const parts = Array.from(new Set(extract(raw)));
    if (parts.length > 0) return parts.join(" — ");
    return typeof raw === "string" && raw.trim() && raw.trim() !== "[object Object]"
      ? raw.trim()
      : "Bigcapital sync error (click Retry Failed after verifying settings).";
  };

  const formatCompactId = (raw: string | null | undefined): { display: string; full: string; truncated: boolean } => {
    const full = (raw || "").trim();
    if (!full) return { display: "—", full: "", truncated: false };
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(full);
    if (isUuid || full.length > 14) {
      return { display: `${full.slice(0, 8)}…`, full, truncated: true };
    }
    return { display: full, full, truncated: false };
  };

  const handleCopyId = async (key: string, value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedIdKey(key);
      window.setTimeout(() => {
        setCopiedIdKey((prev) => (prev === key ? null : prev));
      }, 1600);
    } catch {
      // clipboard unavailable
    }
  };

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
    setAccountMappings(res.account_mappings || {});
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
        account_mappings: accountMappings,
      });
      applyResponse(res);
      await onSaved?.();
      onBanner(
        res.accounting_enabled
          ? "Bigcapital accounting integration & Chart of Accounts mappings saved."
          : "Accounting integration & Chart of Accounts settings saved.",
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleFetchAccounts = async () => {
    setFetchingAccounts(true);
    setAccountsFetchNotice(null);
    try {
      const res = await api<{ ok: boolean; accounts: BigcapitalAccountOption[]; error?: string }>(
        "POST",
        "/api/settings/accounting/accounts",
        {
          bigcapital_url: bigcapitalUrl.trim(),
          api_key: apiKeyInput.trim() ? apiKeyInput.trim() : undefined,
        },
      );
      if (res.ok) {
        setFetchedAccounts(res.accounts || []);
        setAccountsFetchNotice(
          res.accounts.length > 0
            ? `Loaded ${res.accounts.length} accounts from Bigcapital. Select from dropdowns below or enter manual IDs.`
            : "Connected to Bigcapital, but no accounts were returned. You can enter manual account IDs below.",
        );
      } else {
        setAccountsFetchNotice(
          `${res.error || "Unable to fetch accounts from Bigcapital."} Offline manual Account ID / Name entry remains available below.`,
        );
      }
    } catch (err) {
      setAccountsFetchNotice(
        `${(err as Error).message} Offline manual Account ID / Name entry remains available below.`,
      );
    } finally {
      setFetchingAccounts(false);
    }
  };

  const updateMappingSlot = (
    key: keyof AccountingAccountMappings,
    patch: { id?: string; name?: string },
  ) => {
    setAccountMappings((prev) => ({
      ...prev,
      [key]: {
        id: patch.id !== undefined ? patch.id : prev[key]?.id || "",
        name: patch.name !== undefined ? patch.name : prev[key]?.name || "",
      },
    }));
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

            {/* Chart of Accounts Mapping Card */}
            <div class="accounting-sync-options" style={{ marginTop: 14 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 8 }}>
                <div>
                  <div class="accounting-sync-options-title" style={{ marginBottom: 2 }}>Chart of Accounts Mapping</div>
                  <div class="text-muted" style={{ fontSize: 12 }}>
                    Map revenue, tax liability, and payment clearing accounts posted with synced invoices and payments.
                  </div>
                </div>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={fetchingAccounts || !bigcapitalUrl.trim()}
                  onClick={() => void handleFetchAccounts()}
                >
                  <RefreshCw size={13} />
                  <span>{fetchingAccounts ? "Fetching..." : "Fetch Accounts from Bigcapital"}</span>
                </button>
              </div>

              {accountsFetchNotice && (
                <div class="form-hint" style={{ marginBottom: 10, padding: "8px 10px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--surface-subtle, transparent)" }}>
                  {accountsFetchNotice}
                </div>
              )}

              <div class="settings-form-grid">
                {COA_SLOTS.map((slot) => {
                  const current = accountMappings[slot.key] || { id: "", name: "" };
                  return (
                    <div key={slot.key} class="form-group">
                      <label htmlFor={`coa-${slot.key}`}>{slot.label}</label>
                      {fetchedAccounts.length > 0 && (
                        <select
                          aria-label={`Select ${slot.label}`}
                          value={fetchedAccounts.some((a) => a.id === current.id) ? current.id : ""}
                          style={{ marginBottom: 6 }}
                          onChange={(e) => {
                            const val = (e.target as HTMLSelectElement).value;
                            const found = fetchedAccounts.find((a) => a.id === val);
                            if (found) {
                              updateMappingSlot(slot.key, { id: found.id, name: found.name });
                            }
                          }}
                        >
                          <option value="">Choose fetched Bigcapital account...</option>
                          {fetchedAccounts.map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {acc.code ? `[${acc.code}] ` : ""}{acc.name} (ID: {acc.id})
                            </option>
                          ))}
                        </select>
                      )}
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          id={`coa-${slot.key}`}
                          type="text"
                          class="mono-num"
                          style={{ width: "38%" }}
                          placeholder={slot.placeholderId}
                          aria-label={`${slot.label} Account ID`}
                          value={current.id}
                          onInput={(e) => updateMappingSlot(slot.key, { id: (e.target as HTMLInputElement).value })}
                        />
                        <input
                          type="text"
                          style={{ flex: 1 }}
                          placeholder={slot.placeholderName}
                          aria-label={`${slot.label} Account Name`}
                          value={current.name}
                          onInput={(e) => updateMappingSlot(slot.key, { name: (e.target as HTMLInputElement).value })}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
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
                <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                  <strong>Last Sync Error</strong>
                  <div>{formatSyncError(lastError)}</div>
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
          <div class="table-wrap accounting-sync-table-wrap">
            <table class="data-table accounting-sync-table">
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
                {displayedRows.map((row) => {
                  const localCompact = formatCompactId(row.local_id);
                  const extCompact = formatCompactId(row.external_id);
                  const cleanErr = row.error_message ? formatSyncError(row.error_message) : "";
                  const isLongErr = cleanErr.length > 72;
                  const isExpanded = Boolean(expandedErrorIds[row.id]);
                  const localKey = `${row.id}:local`;
                  const extKey = `${row.id}:ext`;
                  return (
                    <>
                      <tr key={row.id}>
                        <td>
                          <span class="accounting-entity-tag">{row.entity_type}</span>
                        </td>
                        <td>
                          <span class={`accounting-sync-state is-${row.sync_status}`}>{row.sync_status}</span>
                        </td>
                        <td class="mono-num">
                          {localCompact.full ? (
                            <button
                              type="button"
                              class="accounting-id-copy-btn"
                              title={`Click to copy full ID: ${localCompact.full}`}
                              onClick={() => void handleCopyId(localKey, localCompact.full)}
                            >
                              <span>{localCompact.display}</span>
                              {copiedIdKey === localKey ? <Check size={11} /> : <Copy size={11} />}
                            </button>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td class="mono-num">
                          {extCompact.full ? (
                            <button
                              type="button"
                              class="accounting-id-copy-btn"
                              title={`Click to copy full ID: ${extCompact.full}`}
                              onClick={() => void handleCopyId(extKey, extCompact.full)}
                            >
                              <span>{extCompact.display}</span>
                              {copiedIdKey === extKey ? <Check size={11} /> : <Copy size={11} />}
                            </button>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>{formatTimestamp(row.last_synced_at)}</td>
                        <td class={cleanErr ? "text-danger accounting-details-cell whitespace-normal break-words" : "text-muted accounting-details-cell whitespace-normal"}>
                          {cleanErr ? (
                            <div class="accounting-error-cell-inner">
                              <span
                                class={
                                  isLongErr
                                    ? "accounting-error-preview break-words whitespace-normal"
                                    : "accounting-error-full break-words whitespace-normal"
                                }
                                title={cleanErr}
                              >
                                {cleanErr}
                              </span>
                              {isLongErr && (
                                <button
                                  type="button"
                                  class={`accounting-error-expand-btn${isExpanded ? " is-expanded" : ""}`}
                                  aria-expanded={isExpanded}
                                  onClick={() =>
                                    setExpandedErrorIds((prev) => ({ ...prev, [row.id]: !prev[row.id] }))
                                  }
                                >
                                  {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                  <span>{isExpanded ? "Hide" : "Details"}</span>
                                </button>
                              )}
                            </div>
                          ) : (
                            "Synced"
                          )}
                        </td>
                      </tr>
                      {isExpanded && cleanErr && (
                        <tr key={`${row.id}-detail`} class="accounting-error-detail-row">
                          <td colSpan={6} class="whitespace-normal break-words">
                            <div class="accounting-error-detail-box">
                              <strong class="accounting-error-detail-label">Full Error Message</strong>
                              <p class="accounting-error-detail-text break-words whitespace-normal">{cleanErr}</p>
                            </div>
                          </td>
                        </tr>
                      )}
                    </>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
