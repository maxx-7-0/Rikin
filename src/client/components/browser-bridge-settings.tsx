import { useCallback, useEffect, useState } from "preact/hooks";
import {
  Check,
  Copy,
  Download,
  Edit3,
  KeyRound,
  Plus,
  Plug,
  RefreshCw,
  Save,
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

interface BridgeSettingsPayload {
  bridge_enabled: boolean;
  has_token: boolean;
  token_hint: string;
  token_updated_at: string;
  profiles: BridgeProfile[];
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
  const [hasToken, setHasToken] = useState(false);
  const [tokenHint, setTokenHint] = useState("");
  const [tokenUpdatedAt, setTokenUpdatedAt] = useState("");
  const [profiles, setProfiles] = useState<BridgeProfile[]>([]);

  const [togglingMaster, setTogglingMaster] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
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
    | { kind: "revokeToken" }
    | { kind: "deleteProfile"; id: string; name: string }
    | null
  >(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const loadBridge = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<BridgeSettingsPayload>("GET", "/api/settings/bridge");
      setBridgeEnabled(Boolean(res.bridge_enabled));
      setHasToken(Boolean(res.has_token));
      setTokenHint(res.token_hint || "");
      setTokenUpdatedAt(res.token_updated_at || "");
      setProfiles(res.profiles || []);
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

  const handleGenerateToken = async () => {
    setTokenBusy(true);
    try {
      const res = await api<{ ok: boolean; token: string; token_hint: string; token_updated_at: string }>(
        "POST",
        "/api/settings/bridge/token",
        {},
      );
      setHasToken(true);
      setTokenHint(res.token_hint || "");
      setTokenUpdatedAt(res.token_updated_at || "");
      setRevealedToken(res.token);
      setCopiedToken(false);
      onBanner("New Browser Bridge token generated. Copy it now — it will not be shown again.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setTokenBusy(false);
    }
  };

  const handleCopyToken = async () => {
    if (!revealedToken) return;
    try {
      await navigator.clipboard.writeText(revealedToken);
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
      a.download = "openfieldservice-chrome-bridge.zip";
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
        await api("DELETE", "/api/settings/bridge/token");
        setHasToken(false);
        setTokenHint("");
        setTokenUpdatedAt("");
        setRevealedToken(null);
        onBanner("Browser Bridge token revoked. Connected extensions can no longer authenticate.");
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
              Status: {bridgeEnabled ? "Active — accepting authenticated extension requests" : "Disabled — all bridge API routes blocked"}
            </div>
          </div>
          <button
            type="button"
            class={`btn btn-sm${bridgeEnabled ? " btn-primary" : ""}`}
            disabled={togglingMaster}
            onClick={() => void handleToggleMaster()}
          >
            {togglingMaster ? "Updating..." : bridgeEnabled ? "Bridge Enabled" : "Enable Bridge"}
          </button>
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

      {/* Bridge Bearer Token Vault */}
      <section class="settings-card">
        <div class="settings-card-head">
          <KeyRound size={18} />
          <div>
            <h2>Bridge Authentication Token</h2>
            <p class="text-muted">
              Stored hashed and encrypted on the server. Paste the generated token into the Chrome Extension popup once after unpacking.
            </p>
          </div>
        </div>

        <div class="bridge-token-status">
          <div class="text-muted tabular-nums" style={{ fontSize: "13px" }}>
            {hasToken ? (
              <>
                Active token: <code class="mono-num">{tokenHint || "Configured"}</code>
                {tokenUpdatedAt ? ` · Generated ${new Date(tokenUpdatedAt).toLocaleString()}` : ""}
              </>
            ) : (
              "No active bridge token. Generate one to authorize the Chrome Extension."
            )}
          </div>
          <div class="bridge-token-actions">
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled={tokenBusy}
              onClick={() => void handleGenerateToken()}
            >
              <RefreshCw size={14} />
              <span>{tokenBusy ? "Generating..." : hasToken ? "Rotate Token" : "Generate Bridge Token"}</span>
            </button>
            {hasToken && (
              <button
                type="button"
                class="btn btn-sm btn-danger-outline"
                disabled={tokenBusy}
                onClick={() => setConfirmAction({ kind: "revokeToken" })}
              >
                <Trash2 size={14} />
                <span>Revoke Token</span>
              </button>
            )}
          </div>
        </div>

        {revealedToken && (
          <div class="bridge-token-reveal" role="status">
            <div class="bridge-token-reveal-head">
              <strong>Copy your new Bridge Token now</strong>
              <button
                type="button"
                class="btn-icon"
                aria-label="Dismiss token"
                onClick={() => setRevealedToken(null)}
              >
                <X size={15} />
              </button>
            </div>
            <p class="text-muted" style={{ fontSize: "12px", margin: "2px 0 8px" }}>
              For security, this plaintext token cannot be viewed again after you close this notice.
            </p>
            <div class="bridge-token-copy-row">
              <code class="bridge-token-value mono-num">{revealedToken}</code>
              <button type="button" class="btn btn-sm btn-primary" onClick={() => void handleCopyToken()}>
                {copiedToken ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedToken ? "Copied" : "Copy"}</span>
              </button>
            </div>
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
                <span>Dispatch Intake Selectors JSON (Portal → OpenFieldService)</span>
                <textarea
                  rows={10}
                  class="mono-num bridge-json-textarea"
                  value={formDispatchJson}
                  onInput={(e) => setFormDispatchJson((e.target as HTMLTextAreaElement).value)}
                />
                {dispatchJsonErr && <span class="bridge-json-err">{dispatchJsonErr}</span>}
              </label>

              <label class="form-field">
                <span>Warranty Claim Closeout Selectors JSON (OpenFieldService → Portal)</span>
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

      {confirmAction && (
        <ConfirmDeleteModal
          title={confirmAction.kind === "revokeToken" ? "Revoke Bridge Token" : "Delete Portal Profile"}
          itemName={confirmAction.kind === "revokeToken" ? tokenHint || "Active Bridge Token" : confirmAction.name}
          description={
            confirmAction.kind === "revokeToken"
              ? "All Chrome Extension installations using this token will immediately lose access until a new token is generated and saved."
              : "This removes the portal URL pattern and selector mappings. Previously imported jobs and tags will not be affected."
          }
          confirmLabel={confirmAction.kind === "revokeToken" ? "Revoke Token" : "Delete Profile"}
          countdownSeconds={3}
          busy={confirmBusy}
          onConfirm={handleConfirmDestructive}
          onCancel={() => !confirmBusy && setConfirmAction(null)}
        />
      )}
    </div>
  );
}
