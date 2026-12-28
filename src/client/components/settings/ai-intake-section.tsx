import { useEffect, useState } from "preact/hooks";
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FileText,
  KeyRound,
  Lock,
  RefreshCw,
  Save,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-preact";
import { api } from "../../api";
import type { AiIngestionLog, AiProviderMode, AiSettingsPublic } from "../../types";
import { AttachmentPreviewModal } from "../attachment-preview-modal";
import { ConfirmDeleteModal } from "../confirm-delete-modal";

export function AiIntakeSettingsSection({
  onSavedBanner,
  onError,
}: {
  onSavedBanner: (msg: string | null) => void;
  onError: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [aiSettings, setAiSettings] = useState<AiSettingsPublic | null>(null);
  const [aiForm, setAiForm] = useState<{
    enabled: boolean;
    provider_mode: AiProviderMode | "";
    base_url: string;
    model: string;
    cli_command: string;
    timeout_sec: number;
  }>({
    enabled: true,
    provider_mode: "",
    base_url: "",
    model: "",
    cli_command: "",
    timeout_sec: 45,
  });
  const [aiKeyInput, setAiKeyInput] = useState("");
  const [showAiKey, setShowAiKey] = useState(false);
  const [editingAiKey, setEditingAiKey] = useState(false);
  const [savingAi, setSavingAi] = useState(false);
  const [testingAi, setTestingAi] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<{
    ok: boolean;
    message?: string;
    error?: string;
    duration_ms?: number;
    provider_mode?: string;
    model_used?: string;
    sample?: { status: string; echo: string };
  } | null>(null);
  const [aiLogs, setAiLogs] = useState<AiIngestionLog[]>([]);
  const [showAiLogs, setShowAiLogs] = useState(false);
  const [expandedAiLogId, setExpandedAiLogId] = useState<string | null>(null);
  const [previewAttachment, setPreviewAttachment] = useState<{
    id: string;
    filename?: string | null;
    mime_type?: string | null;
  } | null>(null);
  const [confirmClearKey, setConfirmClearKey] = useState(false);

  const applyAiSettingsState = (res: AiSettingsPublic) => {
    setAiSettings(res);
    setAiForm({
      enabled: Boolean(res.enabled),
      provider_mode: res.provider_mode || "",
      base_url: res.base_url || "",
      model: res.model || "",
      cli_command: res.cli_command || "",
      timeout_sec: res.timeout_sec || 45,
    });
    setEditingAiKey(false);
    setAiKeyInput("");
    setShowAiKey(false);
  };

  const refreshAiLogs = async () => {
    try {
      const logsRes = await api<{ logs: AiIngestionLog[] }>("GET", "/api/ai/logs");
      setAiLogs(logsRes.logs || []);
    } catch {
      setAiLogs([]);
    }
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    void Promise.all([
      api<AiSettingsPublic>("GET", "/api/settings/ai").catch(() => null),
      api<{ logs: AiIngestionLog[] }>("GET", "/api/ai/logs").catch(() => ({ logs: [] })),
    ])
      .then(([aiRes, logsRes]) => {
        if (!active) return;
        if (aiRes) applyAiSettingsState(aiRes);
        setAiLogs(logsRes.logs || []);
      })
      .catch((err) => {
        if (active) onError((err as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSaveAiSettings = async (e: Event) => {
    e.preventDefault();
    if (savingAi) return;
    setSavingAi(true);
    onSavedBanner(null);
    setAiTestResult(null);
    const trimmedKey = (aiKeyInput || "").trim();
    const trimmedMode = (aiForm.provider_mode || "").trim();
    try {
      const updated = await api<AiSettingsPublic>("PUT", "/api/settings/ai", {
        enabled: aiForm.enabled,
        ...(trimmedMode ? { provider_mode: trimmedMode as AiProviderMode } : {}),
        base_url: (aiForm.base_url || "").trim(),
        model: (aiForm.model || "").trim(),
        cli_command: (aiForm.cli_command || "").trim(),
        timeout_sec: Math.max(5, Math.min(180, Math.round(Number(aiForm.timeout_sec) || 45))),
        ...(trimmedKey ? { api_key: trimmedKey } : {}),
      });
      applyAiSettingsState(updated);
      onSavedBanner(
        updated.enabled
          ? trimmedKey
            ? "AI Document Parser settings saved & API key encrypted on server."
            : "AI Document Parser settings saved."
          : "AI Document Parser disabled — all manual workflows and file attachments remain active.",
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingAi(false);
    }
  };

  const handleClearAiKey = async () => {
    setSavingAi(true);
    onSavedBanner(null);
    try {
      const updated = await api<AiSettingsPublic>("PUT", "/api/settings/ai", {
        clear_api_key: true,
      });
      applyAiSettingsState(updated);
      setConfirmClearKey(false);
      onSavedBanner("Removed saved AI Provider API key from server.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingAi(false);
    }
  };

  const handleTestAiConnection = async () => {
    if (testingAi) return;
    setTestingAi(true);
    setAiTestResult(null);
    const trimmedKey = (aiKeyInput || "").trim();
    const trimmedMode = (aiForm.provider_mode || "").trim();
    try {
      const res = await api<{
        ok: boolean;
        provider_mode: string;
        model_used: string;
        duration_ms: number;
        sample?: { status: string; echo: string };
        error?: string;
      }>("POST", "/api/ai/test", {
        ...(trimmedMode ? { provider_mode: trimmedMode as AiProviderMode } : {}),
        base_url: (aiForm.base_url || "").trim(),
        model: (aiForm.model || "").trim(),
        cli_command: (aiForm.cli_command || "").trim(),
        timeout_sec: Math.max(5, Math.min(180, Math.round(Number(aiForm.timeout_sec) || 45))),
        ...(trimmedKey ? { api_key: trimmedKey } : {}),
      });
      setAiTestResult({
        ok: res.ok,
        error: res.error,
        duration_ms: res.duration_ms,
        provider_mode: res.provider_mode,
        model_used: res.model_used,
        sample: res.sample,
      });
      await refreshAiLogs();
    } catch (err) {
      setAiTestResult({ ok: false, error: (err as Error).message });
    } finally {
      setTestingAi(false);
    }
  };

  if (loading && !aiSettings) {
    return <div class="loading-text">Loading AI &amp; Rapid Intake settings...</div>;
  }

  return (
    <div class="settings-grid">
      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <Sparkles size={18} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
              <h2>AI Document Parser &amp; Rapid Intake</h2>
              <label class="ai-master-toggle">
                <input
                  type="checkbox"
                  checked={aiForm.enabled}
                  onChange={(e) => setAiForm({ ...aiForm, enabled: (e.target as HTMLInputElement).checked })}
                />
                <span>{aiForm.enabled ? "Enabled" : "Disabled (Manual Only)"}</span>
              </label>
            </div>
            <p class="text-muted">
              Optional AI extraction for distributor part invoices, dispatch sheets, and Rapid Call Intake via OpenAI-compatible APIs, local Ollama SLMs, or allowlisted CLI tools.
              Manual forms and file attachments always work when AI is off or offline.
            </p>
          </div>
        </div>

        {(Object.values(aiSettings?.env_overrides || {}).some(Boolean) || aiSettings?.has_env_gemini_fallback) && (
          <div class="ai-env-notice">
            {Object.values(aiSettings?.env_overrides || {}).some(Boolean) ? (
              <span>
                Server environment variables (<code>AI_PROVIDER_MODE</code> / <code>AI_BASE_URL</code> / <code>AI_API_KEY</code>) override matching fields below at runtime.
              </span>
            ) : (
              <span>
                Server <code>GEMINI_API_KEY</code> is available as an automatic fallback when no custom provider key is configured.
              </span>
            )}
          </div>
        )}

        {aiSettings && aiSettings.presets.length > 0 && (
          <div class="ai-presets-bar">
            <span class="ai-presets-label">Quick Presets:</span>
            <div class="ai-presets-list">
              {aiSettings.presets
                .filter((p) => aiSettings.cli_available || p.provider_mode !== "cli")
                .map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    class="btn btn-sm"
                    title={preset.notes}
                    onClick={() => {
                      setAiTestResult(null);
                      setAiForm((prev) => ({
                        ...prev,
                        provider_mode: preset.provider_mode || "",
                        base_url: preset.base_url || "",
                        model: preset.model || "",
                        cli_command: preset.cli_command || "",
                      }));
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
            </div>
          </div>
        )}

        <form class="settings-form" onSubmit={(e) => void handleSaveAiSettings(e)}>
          <div class="settings-form-grid">
            <div class="form-group">
              <label htmlFor="ai-provider-mode">Provider Transport Mode</label>
              <select
                id="ai-provider-mode"
                value={aiForm.provider_mode}
                onChange={(e) =>
                  setAiForm({
                    ...aiForm,
                    provider_mode: (e.target as HTMLSelectElement).value as AiProviderMode | "",
                  })
                }
              >
                {!aiForm.provider_mode && (
                  <option value="" disabled>
                    Select provider transport mode...
                  </option>
                )}
                <option value="openai_compat">OpenAI-Compatible HTTP API (Gemini, OpenAI, OpenRouter, LM Studio)</option>
                <option value="ollama">Native Ollama HTTP API (Grammar-Constrained JSON)</option>
                {aiSettings?.cli_available && (
                  <option value="cli">Local CLI Command Runner (Allowlisted Executable)</option>
                )}
              </select>
            </div>

            <div class="form-group">
              <label htmlFor="ai-timeout">Request Timeout (Seconds)</label>
              <input
                id="ai-timeout"
                type="number"
                min={5}
                max={180}
                class="mono-num"
                value={aiForm.timeout_sec}
                onInput={(e) =>
                  setAiForm({ ...aiForm, timeout_sec: parseInt((e.target as HTMLInputElement).value, 10) || 45 })
                }
              />
            </div>

            {aiForm.provider_mode === "cli" ? (
              <div class="form-group full-width">
                <label htmlFor="ai-cli-command">
                  <span class="settings-label-row">
                    <Terminal size={14} /> Local CLI Command Template
                  </span>
                </label>
                <input
                  id="ai-cli-command"
                  type="text"
                  class="mono-num"
                  placeholder="ollama run qwen3:8b --format json"
                  value={aiForm.cli_command}
                  onInput={(e) => setAiForm({ ...aiForm, cli_command: (e.target as HTMLInputElement).value })}
                />
                <span class="settings-key-meta">
                  Admin-only, executed without a shell. Allowed executables:{" "}
                  <code>{(aiSettings?.allowed_cli_executables || ["ollama", "llm", "claude"]).join(", ")}</code>.
                </span>
              </div>
            ) : (
              <>
                <div class="form-group">
                  <label htmlFor="ai-base-url">Base URL</label>
                  <input
                    id="ai-base-url"
                    type="url"
                    placeholder={
                      aiForm.provider_mode === "ollama"
                        ? "http://127.0.0.1:11434"
                        : "https://generativelanguage.googleapis.com/v1beta/openai"
                    }
                    value={aiForm.base_url}
                    onInput={(e) => setAiForm({ ...aiForm, base_url: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label htmlFor="ai-model">Model Name</label>
                  <input
                    id="ai-model"
                    type="text"
                    class="mono-num"
                    placeholder={aiForm.provider_mode === "ollama" ? "qwen3:8b" : "gemini-2.5-flash"}
                    value={aiForm.model}
                    onInput={(e) => setAiForm({ ...aiForm, model: (e.target as HTMLInputElement).value })}
                  />
                </div>
              </>
            )}
          </div>

          {aiForm.provider_mode !== "cli" && (
            aiSettings?.has_saved_key && !editingAiKey ? (
              <div class="vault-status-box">
                <div class="vault-status-info">
                  <Lock size={15} class="vault-lock-icon" />
                  <div>
                    <strong>AI Provider API Key</strong>
                    <span class="vault-status-text">Saved &amp; encrypted on server — hidden from view</span>
                  </div>
                </div>
                <div class="vault-status-actions">
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => {
                      setEditingAiKey(true);
                      setAiKeyInput("");
                      setShowAiKey(false);
                    }}
                  >
                    Replace Key
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={savingAi}
                    onClick={() => setConfirmClearKey(true)}
                  >
                    <Trash2 size={14} /> Remove
                  </button>
                </div>
              </div>
            ) : (
              <div class="settings-key-box">
                <label class="form-group" htmlFor="settings-ai-key">
                  <span class="settings-label-row">
                    <KeyRound size={14} />{" "}
                    {editingAiKey
                      ? "Replace AI Provider API Key"
                      : "API Key (Write-Only Vault · Leave blank for local Ollama / LM Studio)"}
                  </span>
                  <div class="settings-key-input-row">
                    <input
                      id="settings-ai-key"
                      type={showAiKey ? "text" : "password"}
                      autoComplete="new-password"
                      placeholder="sk-... or AIza... (encrypted on server once saved)"
                      value={aiKeyInput}
                      onInput={(e) => setAiKeyInput((e.target as HTMLInputElement).value)}
                    />
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => setShowAiKey((s) => !s)}
                      aria-label={showAiKey ? "Hide AI API key" : "Show AI API key"}
                    >
                      {showAiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                    {editingAiKey && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => {
                          setEditingAiKey(false);
                          setAiKeyInput("");
                          setShowAiKey(false);
                        }}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </label>
              </div>
            )
          )}

          <div class="settings-actions">
            <button type="submit" class="btn btn-primary btn-sm" disabled={savingAi}>
              <Save size={14} /> {savingAi ? "Saving..." : "Save AI Settings"}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              disabled={testingAi}
              onClick={() => void handleTestAiConnection()}
            >
              <Sparkles size={14} /> {testingAi ? "Testing Connection..." : "Test Connection"}
            </button>
          </div>
        </form>

        {aiTestResult && (
          <div class={aiTestResult.ok ? "settings-saved-banner" : "alert-error"} role="status">
            <span>
              {aiTestResult.ok
                ? `${aiTestResult.message || "Connected and validated JSON schema."} (${aiTestResult.provider_mode || aiForm.provider_mode || "provider"} · ${aiTestResult.model_used || aiForm.model || "default"} · ${aiTestResult.duration_ms ?? 0}ms)`
                : `Connection test failed: ${aiTestResult.error || "Unknown error"}`}
            </span>
          </div>
        )}

        <div class="ai-logs-section">
          <div class="ai-logs-header">
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => setShowAiLogs((v) => !v)}
            >
              {showAiLogs ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              Recent AI Ingestion Logs ({aiLogs.length})
            </button>
            {showAiLogs && (
              <button type="button" class="btn btn-sm" onClick={() => void refreshAiLogs()}>
                <RefreshCw size={13} /> Refresh
              </button>
            )}
          </div>

          {showAiLogs && (
            aiLogs.length === 0 ? (
              <div class="text-muted" style={{ fontSize: "12.5px", padding: "8px 2px" }}>
                No AI ingestion attempts logged yet.
              </div>
            ) : (
              <div class="ai-logs-list">
                {aiLogs.slice(0, 25).map((log) => {
                  const expanded = expandedAiLogId === log.id;
                  return (
                    <div key={log.id} class="ai-log-item">
                      <div class="ai-log-row">
                        <div class="ai-log-meta">
                          <span class="mono-num text-bold">{log.doc_type.toUpperCase()}</span>
                          <span>{log.filename || "—"}</span>
                          <span class="text-muted mono-num" style={{ fontSize: "11.5px" }}>
                            {log.provider_mode || "—"} · {log.model_used || "—"} · {log.duration_ms}ms
                          </span>
                          {log.error_message && (
                            <div class="text-danger" style={{ fontSize: "12px" }}>
                              {log.error_message}
                            </div>
                          )}
                        </div>
                        <div class="action-btns">
                          <span
                            class={`parts-status-tag tone-${
                              log.status === "success"
                                ? "received"
                                : log.status === "disabled"
                                  ? "ordered"
                                  : "requested"
                            }`}
                          >
                            {log.status}
                          </span>
                          {log.attachment_id && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() =>
                                setPreviewAttachment({
                                  id: log.attachment_id!,
                                  filename: log.attachment_filename || log.filename,
                                  mime_type: log.attachment_mime_type,
                                })
                              }
                            >
                              <FileText size={13} /> File
                            </button>
                          )}
                          {log.raw_json && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() => setExpandedAiLogId(expanded ? null : log.id)}
                            >
                              {expanded ? "Hide JSON" : "JSON"}
                            </button>
                          )}
                        </div>
                      </div>
                      {expanded && log.raw_json && (
                        <pre class="ai-log-json">{log.raw_json}</pre>
                      )}
                    </div>
                  );
                })}
              </div>
            )
          )}
        </div>
      </section>

      {confirmClearKey && (
        <ConfirmDeleteModal
          title="Remove Saved AI Provider API Key"
          itemName="Saved AI Provider API Key"
          description="Saved AI provider credentials will be erased; local Ollama/LM Studio or server environment fallbacks will still work if configured."
          confirmLabel="Remove"
          countdownSeconds={3}
          busy={savingAi}
          onConfirm={handleClearAiKey}
          onCancel={() => !savingAi && setConfirmClearKey(false)}
        />
      )}

      {previewAttachment && (
        <AttachmentPreviewModal
          attachmentId={previewAttachment.id}
          filename={previewAttachment.filename}
          mimeType={previewAttachment.mime_type}
          onClose={() => setPreviewAttachment(null)}
        />
      )}
    </div>
  );
}
