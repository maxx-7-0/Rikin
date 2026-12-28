import { useCallback, useEffect, useState } from "preact/hooks";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  KeyRound,
  Plus,
  Plug,
  Save,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-preact";
import { api, getAuthToken } from "../api";
import { ConfirmDeleteModal } from "./confirm-delete-modal";

export interface BridgeProfile {
  id: string;
  name: string;
  url_pattern: string;
  is_enabled: boolean;
  dispatch_selectors_json: string;
  claim_selectors_json: string;
  default_tag: string;
  updated_at: string;
}

export interface BridgeTokenRecord {
  id: string;
  name: string;
  token_prefix: string;
  created_by_user_id: string | null;
  created_by_name: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_by_user_id: string | null;
  revoked_by_name: string | null;
  status: "Active" | "Revoked";
}

interface BridgeSettingsPayload {
  bridge_enabled: boolean;
  has_token: boolean;
  token_hint: string;
  token_updated_at: string;
  tokens?: BridgeTokenRecord[];
  profiles: BridgeProfile[];
}

function fmtBridgeTime(iso?: string | null): string {
  if (!iso) return "Never";
  const norm = iso.includes("T") ? iso : iso.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ms = Date.parse(withTz);
  if (Number.isNaN(ms)) return "—";
  return new Date(ms).toLocaleString([], {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

const EMPTY_DISPATCH_SELECTORS = JSON.stringify(
  {
    dispatchNumber: "#dispatchNumber",
    customerName: "#customerName",
    phone: "#customerPhone",
    email: "#customerEmail",
    address: "#serviceAddress",
    brand: "#applianceBrand",
    model: "#modelNumber",
    serial: "#serialNumber",
    issueDescription: "#problemDescription",
  },
  null,
  2,
);

const EMPTY_CLAIM_SELECTORS = JSON.stringify(
  {
    dispatchNumber: "#claimDispatchNumber",
    customerName: "#claimCustomerName",
    brand: "#claimBrand",
    model: "#claimModel",
    serial: "#claimSerial",
    techNotes: "#claimTechNotes",
    resolutionSummary: "#claimResolution",
    oemPartNumbers: "#claimPartNumbers",
  },
  null,
  2,
);

function countSelectorKeys(raw: string): number {
  try {
    const parsed = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.keys(parsed).length;
    }
  } catch {
    // ignore invalid json
  }
  return 0;
}

function validateJsonObjectString(raw: string): string | null {
  try {
    const parsed = JSON.parse((raw || "").trim() || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "Must be a JSON object mapping field names to CSS selector strings.";
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== "string") return `Selector "${k}" must be a string.`;
    }
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

export function BrowserBridgeSettings({
  onBanner,
  onError,
}: {
  onBanner: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [bridgeEnabled, setBridgeEnabled] = useState(false);
  const [tokens, setTokens] = useState<BridgeTokenRecord[]>([]);
  const [profiles, setProfiles] = useState<BridgeProfile[]>([]);

  const [togglingMaster, setTogglingMaster] = useState(false);
  const [showCreateTokenModal, setShowCreateTokenModal] = useState(false);
  const [newTokenName, setNewTokenName] = useState("");
  const [creatingToken, setCreatingToken] = useState(false);
  const [revealedToken, setRevealedToken] = useState<{ name: string; token: string } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [showRevokedSection, setShowRevokedSection] = useState(false);
  const [downloadingZip, setDownloadingZip] = useState(false);

  // Profile editor state
  const [editingProfileId, setEditingProfileId] = useState<string | "new" | null>(null);
  const [formName, setFormName] = useState("");
  const [formUrlPattern, setFormUrlPattern] = useState("");
  const [formDefaultTag, setFormDefaultTag] = useState("");
  const [formEnabled, setFormEnabled] = useState(true);
  const [formDispatchJson, setFormDispatchJson] = useState(EMPTY_DISPATCH_SELECTORS);
  const [formClaimJson, setFormClaimJson] = useState(EMPTY_CLAIM_SELECTORS);
  const [savingProfile, setSavingProfile] = useState(false);
  const [togglingProfileId, setTogglingProfileId] = useState<string | null>(null);

  const [confirmAction, setConfirmAction] = useState<
    | { kind: "revokeToken"; id: string; name: string }
    | { kind: "deleteProfile"; id: string; name: string }
    | null
  >(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const loadBridge = useCallback(async () => {
    setLoading(true);
    try {
      const [settingsRes, tokensRes] = await Promise.all([
        api<BridgeSettingsPayload>("GET", "/api/settings/bridge"),
        api<{ tokens: BridgeTokenRecord[] }>("GET", "/api/browser-bridge/tokens"),
      ]);
      setBridgeEnabled(Boolean(settingsRes.bridge_enabled));
      setTokens(tokensRes.tokens || settingsRes.tokens || []);
      setProfiles(settingsRes.profiles || []);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void loadBridge();
  }, [loadBridge]);

  const handleToggleMaster = async () => {
    setTogglingMaster(true);
    try {
      const next = !bridgeEnabled;
      const res = await api<{ ok: boolean; bridge_enabled: boolean }>("PUT", "/api/settings/bridge/toggle", {
        enabled: next,
      });
      setBridgeEnabled(Boolean(res.bridge_enabled));
      onBanner(res.bridge_enabled ? "Browser Bridge enabled." : "Browser Bridge disabled.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setTogglingMaster(false);
    }
  };

  const handleCreateNamedToken = async (e: Event) => {
    e.preventDefault();
    const cleanName = newTokenName.trim();
    if (!cleanName) {
      onError("Enter a name for this Browser Bridge token.");
      return;
    }
    setCreatingToken(true);
    try {
      const res = await api<{ ok: boolean; token: string; record: BridgeTokenRecord }>(
        "POST",
        "/api/browser-bridge/tokens",
        { name: cleanName },
      );
      setTokens((prev) => [res.record, ...prev]);
      setShowCreateTokenModal(false);
      setNewTokenName("");
      setRevealedToken({ name: res.record.name, token: res.token });
      setCopiedToken(false);
      onBanner(`Created Browser Bridge token "${res.record.name}". Copy it now — it will not be shown again.`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setCreatingToken(false);
    }
  };

  const handleCopyToken = async () => {
    if (!revealedToken) return;
    try {
      await navigator.clipboard.writeText(revealedToken.token);
      setCopiedToken(true);
      window.setTimeout(() => setCopiedToken(false), 2500);
    } catch {
      onError("Could not copy token to clipboard. Select and copy it manually.");
    }
  };

  const handleDownloadExtension = async () => {
    setDownloadingZip(true);
    try {
      const token = getAuthToken();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch("/api/settings/bridge/extension.zip", {
        method: "GET",
        credentials: "same-origin",
        headers,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body as { error?: string }).error || `Download failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "rikin-chrome-bridge.zip";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onBanner("Downloaded unpacked Chrome Extension package with this server URL pre-filled.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setDownloadingZip(false);
    }
  };

  const openNewProfile = () => {
    setEditingProfileId("new");
    setFormName("");
    setFormUrlPattern("*://*.example-portal.com/*");
    setFormDefaultTag("");
    setFormEnabled(true);
    setFormDispatchJson(EMPTY_DISPATCH_SELECTORS);
    setFormClaimJson(EMPTY_CLAIM_SELECTORS);
  };

  const openEditProfile = (profile: BridgeProfile) => {
    setEditingProfileId(profile.id);
    setFormName(profile.name);
    setFormUrlPattern(profile.url_pattern);
    setFormDefaultTag(profile.default_tag || "");
    setFormEnabled(profile.is_enabled);
    setFormDispatchJson(profile.dispatch_selectors_json || "{}");
    setFormClaimJson(profile.claim_selectors_json || "{}");
  };

  const dispatchJsonErr = validateJsonObjectString(formDispatchJson);
  const claimJsonErr = validateJsonObjectString(formClaimJson);

  const handleSaveProfile = async (e: Event) => {
    e.preventDefault();
    if (!formName.trim() || !formUrlPattern.trim()) {
      onError("Profile name and URL pattern are required.");
      return;
    }
    if (dispatchJsonErr || claimJsonErr) {
      onError("Fix JSON selector syntax errors before saving.");
      return;
    }
    setSavingProfile(true);
    try {
      const payload = {
        name: formName.trim(),
        url_pattern: formUrlPattern.trim(),
        default_tag: formDefaultTag.trim(),
        is_enabled: formEnabled,
        dispatch_selectors_json: formDispatchJson,
        claim_selectors_json: formClaimJson,
      };
      if (editingProfileId === "new") {
        const res = await api<{ profile: BridgeProfile }>("POST", "/api/settings/bridge/profiles", payload);
        setProfiles((prev) => [...prev, res.profile].sort((a, b) => a.name.localeCompare(b.name)));
        onBanner(`Created portal profile "${res.profile.name}".`);
      } else if (editingProfileId) {
        const res = await api<{ profile: BridgeProfile }>(
          "PATCH",
          `/api/settings/bridge/profiles/${editingProfileId}`,
          payload,
        );
        setProfiles((prev) =>
          prev.map((p) => (p.id === res.profile.id ? res.profile : p)).sort((a, b) => a.name.localeCompare(b.name)),
        );
        onBanner(`Updated portal profile "${res.profile.name}".`);
      }
      setEditingProfileId(null);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingProfile(false);
    }
  };

  const handleToggleProfile = async (profile: BridgeProfile) => {
    setTogglingProfileId(profile.id);
    try {
      const res = await api<{ profile: BridgeProfile }>(
        "PATCH",
        `/api/settings/bridge/profiles/${profile.id}`,
        { is_enabled: !profile.is_enabled },
      );
      setProfiles((prev) => prev.map((p) => (p.id === res.profile.id ? res.profile : p)));
      onBanner(`${res.profile.name} ${res.profile.is_enabled ? "enabled" : "disabled"}.`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setTogglingProfileId(null);
    }
  };

  const handleConfirmDestructive = async () => {
    if (!confirmAction) return;
    setConfirmBusy(true);
    try {
      if (confirmAction.kind === "revokeToken") {
        const res = await api<{ ok: boolean; record: BridgeTokenRecord | null }>(
          "POST",
          `/api/browser-bridge/tokens/${confirmAction.id}/revoke`,
          {},
        );
        if (res.record) {
          setTokens((prev) => prev.map((t) => (t.id === confirmAction.id ? res.record! : t)));
        } else {
          await loadBridge();
        }
        onBanner(`Revoked "${confirmAction.name}". That Chrome extension immediately lost access.`);
      } else {
        await api("DELETE", `/api/settings/bridge/profiles/${confirmAction.id}`);
        setProfiles((prev) => prev.filter((p) => p.id !== confirmAction.id));
        if (editingProfileId === confirmAction.id) setEditingProfileId(null);
        onBanner(`Deleted portal profile "${confirmAction.name}".`);
      }
      setConfirmAction(null);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setConfirmBusy(false);
    }
  };

  const activeTokens = tokens.filter((t) => t.status === "Active");
  const revokedTokens = tokens.filter((t) => t.status === "Revoked");

  if (loading) {
    return <div class="loading-text">Loading Browser Bridge settings...</div>;
  }

  return (
    <div class="settings-grid">
      {/* Master Toggle & Extension Download */}
      <section class="settings-card">
        <div class="settings-card-head">
          <Plug size={18} />
          <div>
            <h2>Browser Bridge Control</h2>
            <p class="text-muted">
              Connect Chrome on warranty portals (ServicePower, OEM dispatch portals) for two-way ticket intake and claim closeout.
            </p>
          </div>
        </div>

        <div class="bridge-control-row">
          <div>
            <strong>Enable Browser Bridge</strong>
            <div class="text-muted" style={{ fontSize: "12.5px", marginTop: "2px" }}>
              {bridgeEnabled
                ? "Active — accepting authenticated Chrome extension requests"
                : "Off — all browser bridge API routes are blocked"}
            </div>
          </div>
          <div class="bridge-toggle-control">
            <span class={`bridge-status-pill${bridgeEnabled ? " is-active" : ""}`}>
              {togglingMaster ? "Updating..." : bridgeEnabled ? "Active" : "Off"}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={bridgeEnabled}
              aria-label={bridgeEnabled ? "Turn Browser Bridge off" : "Turn Browser Bridge on"}
              class={`perm-switch${bridgeEnabled ? " is-on" : ""}`}
              disabled={togglingMaster}
              onClick={() => void handleToggleMaster()}
            >
              <span class="perm-switch-thumb" />
            </button>
          </div>
        </div>

        <div class="bridge-divider" />

        <div class="bridge-control-row">
          <div>
            <strong>Unpacked Chrome Extension (Manifest V3)</strong>
            <div class="text-muted" style={{ fontSize: "12.5px", marginTop: "2px" }}>
              Downloads a ZIP pre-filled with this server URL. Unzip, open <code>chrome://extensions</code>, enable Developer Mode, and click <strong>Load unpacked</strong>.
            </div>
          </div>
          <button
            type="button"
            class="btn btn-sm"
            disabled={downloadingZip}
            onClick={() => void handleDownloadExtension()}
          >
            <Download size={14} />
            <span>{downloadingZip ? "Packaging..." : "Download Extension Package"}</span>
          </button>
        </div>
      </section>

      {/* Named Multi-Token Management */}
      <section class="settings-card settings-card-full">
        <div class="bridge-profiles-head">
          <div class="settings-card-head" style={{ marginBottom: 0 }}>
            <KeyRound size={18} />
            <div>
              <h2>Extension Access Tokens ({activeTokens.length} Active)</h2>
              <p class="text-muted">
                Issue individual named tokens per dispatcher workstation so you can track usage and revoke one browser without disrupting the rest of the team.
              </p>
            </div>
          </div>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            onClick={() => {
              setNewTokenName("");
              setShowCreateTokenModal(true);
            }}
          >
            <Plus size={14} />
            <span>Create Named Token</span>
          </button>
        </div>

        {activeTokens.length === 0 ? (
          <div class="bridge-empty-tokens">
            No active Browser Bridge tokens yet. Click <strong>Create Named Token</strong> to authorize a dispatcher's Chrome extension.
          </div>
        ) : (
          <div class="bridge-tokens-table-wrap">
            <table class="bridge-tokens-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Token Prefix</th>
                  <th>Created</th>
                  <th>Last Used</th>
                  <th style={{ textAlign: "right" }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {activeTokens.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <strong>{t.name}</strong>
                    </td>
                    <td>
                      <code class="mono-num">{t.token_prefix}</code>
                    </td>
                    <td class="tabular-nums text-muted">
                      {fmtBridgeTime(t.created_at)}
                      {t.created_by_name ? ` · ${t.created_by_name}` : ""}
                    </td>
                    <td class="tabular-nums text-muted">{fmtBridgeTime(t.last_used_at)}</td>
                    <td style={{ textAlign: "right" }}>
                      <button
                        type="button"
                        class="btn btn-sm btn-danger-outline"
                        onClick={() => setConfirmAction({ kind: "revokeToken", id: t.id, name: t.name })}
                      >
                        <Trash2 size={13} />
                        <span>Revoke</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {revokedTokens.length > 0 && (
          <div class="bridge-revoked-section">
            <button
              type="button"
              class="bridge-revoked-toggle"
              onClick={() => setShowRevokedSection((v) => !v)}
            >
              {showRevokedSection ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>Revoked Tokens ({revokedTokens.length})</span>
            </button>
            {showRevokedSection && (
              <div class="bridge-tokens-table-wrap is-muted">
                <table class="bridge-tokens-table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Token Prefix</th>
                      <th>Revoked</th>
                      <th>Last Used</th>
                    </tr>
                  </thead>
                  <tbody>
                    {revokedTokens.map((t) => (
                      <tr key={t.id} class="is-revoked-row">
                        <td>{t.name}</td>
                        <td>
                          <code class="mono-num">{t.token_prefix}</code>
                        </td>
                        <td class="tabular-nums text-muted">
                          {fmtBridgeTime(t.revoked_at)}
                          {t.revoked_by_name ? ` · ${t.revoked_by_name}` : ""}
                        </td>
                        <td class="tabular-nums text-muted">{fmtBridgeTime(t.last_used_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Portal Selector Profiles CRUD */}
      <section class="settings-card settings-card-full">
        <div class="bridge-profiles-head">
          <div class="settings-card-head" style={{ marginBottom: 0 }}>
            <Plug size={18} />
            <div>
              <h2>Portal Selector Profiles</h2>
              <p class="text-muted">
                Map DOM CSS selectors per warranty portal. The Chrome Extension fetches enabled profiles dynamically—no reinstall needed when portal field IDs change.
              </p>
            </div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" onClick={openNewProfile}>
            <Plus size={14} />
            <span>Add Portal Profile</span>
          </button>
        </div>

        {editingProfileId !== null && (
          <form class="bridge-profile-editor" onSubmit={(e) => void handleSaveProfile(e)}>
            <div class="bridge-editor-head">
              <strong>{editingProfileId === "new" ? "New Portal Profile" : `Edit Profile · ${formName}`}</strong>
              <button
                type="button"
                class="btn-icon"
                aria-label="Cancel editing"
                onClick={() => setEditingProfileId(null)}
              >
                <X size={16} />
              </button>
            </div>

            <div class="bridge-editor-fields">
              <label class="form-field">
                <span>Portal Name</span>
                <input
                  type="text"
                  required
                  placeholder="e.g. ServicePower"
                  value={formName}
                  onInput={(e) => setFormName((e.target as HTMLInputElement).value)}
                />
              </label>

              <label class="form-field">
                <span>URL Match Pattern</span>
                <input
                  type="text"
                  required
                  class="mono-num"
                  placeholder="*://*.servicepower.com/*"
                  value={formUrlPattern}
                  onInput={(e) => setFormUrlPattern((e.target as HTMLInputElement).value)}
                />
              </label>

              <label class="form-field">
                <span>Default Ticket Tag</span>
                <input
                  type="text"
                  placeholder="e.g. ServicePower"
                  value={formDefaultTag}
                  onInput={(e) => setFormDefaultTag((e.target as HTMLInputElement).value)}
                />
              </label>

              <label class="checkbox-label" style={{ alignSelf: "end", paddingBottom: "8px" }}>
                <input
                  type="checkbox"
                  checked={formEnabled}
                  onChange={(e) => setFormEnabled((e.target as HTMLInputElement).checked)}
                />
                <span>Profile enabled for extension</span>
              </label>
            </div>

            <div class="bridge-json-grid">
              <label class="form-field">
                <span>Dispatch Intake Selectors JSON (Portal → Rikin)</span>
                <textarea
                  rows={10}
                  class="mono-num bridge-json-textarea"
                  value={formDispatchJson}
                  onInput={(e) => setFormDispatchJson((e.target as HTMLTextAreaElement).value)}
                />
                {dispatchJsonErr && <span class="bridge-json-err">{dispatchJsonErr}</span>}
              </label>

              <label class="form-field">
                <span>Warranty Claim Closeout Selectors JSON (Rikin → Portal)</span>
                <textarea
                  rows={10}
                  class="mono-num bridge-json-textarea"
                  value={formClaimJson}
                  onInput={(e) => setFormClaimJson((e.target as HTMLTextAreaElement).value)}
                />
                {claimJsonErr && <span class="bridge-json-err">{claimJsonErr}</span>}
              </label>
            </div>

            <div class="bridge-editor-footer">
              <button
                type="button"
                class="btn btn-sm"
                disabled={savingProfile}
                onClick={() => setEditingProfileId(null)}
              >
                Cancel
              </button>
              <button
                type="submit"
                class="btn btn-primary btn-sm"
                disabled={savingProfile || Boolean(dispatchJsonErr || claimJsonErr)}
              >
                <Save size={14} />
                <span>{savingProfile ? "Saving..." : "Save Profile"}</span>
              </button>
            </div>
          </form>
        )}

        {profiles.length === 0 ? (
          <div class="empty-state" style={{ marginTop: "14px" }}>
            No portal profiles configured yet. Add your first portal profile to map dispatch and closeout selectors.
          </div>
        ) : (
          <div class="bridge-profile-list">
            {profiles.map((profile) => {
              const dispatchCount = countSelectorKeys(profile.dispatch_selectors_json);
              const claimCount = countSelectorKeys(profile.claim_selectors_json);
              return (
                <div key={profile.id} class="bridge-profile-row">
                  <div class="bridge-profile-main">
                    <div class="bridge-profile-title">
                      <strong>{profile.name}</strong>
                      <span class="bridge-profile-meta-sep" aria-hidden="true">·</span>
                      <span class={profile.is_enabled ? "bridge-state-on" : "bridge-state-off"}>
                        {profile.is_enabled ? "Enabled" : "Disabled"}
                      </span>
                    </div>
                    <div class="bridge-profile-meta tabular-nums">
                      <span class="mono-num">{profile.url_pattern}</span>
                      {profile.default_tag ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>Tag: {profile.default_tag}</span>
                        </>
                      ) : null}
                      <span aria-hidden="true">·</span>
                      <span>
                        {dispatchCount} intake / {claimCount} closeout selectors
                      </span>
                    </div>
                  </div>
                  <div class="bridge-profile-actions">
                    <button
                      type="button"
                      class={`btn btn-sm${profile.is_enabled ? " btn-primary" : ""}`}
                      disabled={togglingProfileId === profile.id}
                      onClick={() => void handleToggleProfile(profile)}
                    >
                      {togglingProfileId === profile.id
                        ? "Saving..."
                        : profile.is_enabled
                          ? "Disable"
                          : "Enable"}
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => openEditProfile(profile)}
                    >
                      <Edit3 size={13} />
                      <span>Edit</span>
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm btn-danger-outline"
                      onClick={() => setConfirmAction({ kind: "deleteProfile", id: profile.id, name: profile.name })}
                    >
                      <Trash2 size={13} />
                      <span>Delete</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Create Named Token Modal */}
      {showCreateTokenModal && (
        <div class="modal-overlay" onClick={() => { if (!creatingToken) setShowCreateTokenModal(false); }}>
          <div class="modal modal-compact" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Create Named Extension Token</h2>
              <button
                type="button"
                class="btn-icon"
                aria-label="Close"
                disabled={creatingToken}
                onClick={() => setShowCreateTokenModal(false)}
              >
                <X size={18} />
              </button>
            </div>
            <form onSubmit={(e) => void handleCreateNamedToken(e)}>
              <div class="modal-body" style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                <p class="text-muted" style={{ margin: 0, fontSize: "13px" }}>
                  Label this token by dispatcher or workstation so you can recognize and revoke it individually later.
                </p>
                <div class="form-group" style={{ margin: 0 }}>
                  <label>Assigned Name</label>
                  <input
                    type="text"
                    required
                    maxLength={100}
                    autoFocus
                    placeholder="e.g. Sarah Desk Chrome or Dispatch Laptop 2"
                    value={newTokenName}
                    disabled={creatingToken}
                    onInput={(e) => setNewTokenName((e.target as HTMLInputElement).value)}
                  />
                </div>
              </div>
              <div class="modal-footer">
                <button
                  type="button"
                  class="btn"
                  disabled={creatingToken}
                  onClick={() => setShowCreateTokenModal(false)}
                >
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={creatingToken || !newTokenName.trim()}>
                  <KeyRound size={14} /> {creatingToken ? "Generating..." : "Create Token"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* One-Time Copy Token Modal */}
      {revealedToken && (
        <div class="modal-overlay" onClick={() => setRevealedToken(null)}>
          <div class="modal modal-compact" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Copy Token — {revealedToken.name}</h2>
              <button
                type="button"
                class="btn-icon"
                aria-label="Close"
                onClick={() => setRevealedToken(null)}
              >
                <X size={18} />
              </button>
            </div>
            <div class="modal-body" style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <div class="bridge-onetime-warn">
                <ShieldAlert size={16} />
                <span>
                  This full token will <strong>only be shown once</strong>. Copy it now and paste it into the Chrome Extension popup.
                </span>
              </div>
              <div class="bridge-token-copy-row">
                <code class="bridge-token-value mono-num">{revealedToken.token}</code>
                <button type="button" class="btn btn-sm btn-primary" onClick={() => void handleCopyToken()}>
                  {copiedToken ? <Check size={14} /> : <Copy size={14} />}
                  <span>{copiedToken ? "Copied" : "Copy Token"}</span>
                </button>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-primary" onClick={() => setRevealedToken(null)}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmAction && (
        <ConfirmDeleteModal
          title={confirmAction.kind === "revokeToken" ? "Revoke Extension Token" : "Delete Portal Profile"}
          itemName={confirmAction.name}
          description={
            confirmAction.kind === "revokeToken"
              ? `Revoke "${confirmAction.name}"? Their Chrome extension will immediately lose access.`
              : "This removes the portal URL pattern and selector mappings. Previously imported jobs and tags will not be affected."
          }
          confirmLabel={confirmAction.kind === "revokeToken" ? "Revoke Token" : "Delete Profile"}
          countdownSeconds={confirmAction.kind === "revokeToken" ? 2 : 3}
          busy={confirmBusy}
          onConfirm={handleConfirmDestructive}
          onCancel={() => !confirmBusy && setConfirmAction(null)}
        />
      )}
    </div>
  );
}
