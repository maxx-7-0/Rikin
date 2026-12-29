import { useEffect, useState } from "preact/hooks";
import { AlertTriangle, Eye, EyeOff, KeyRound, Lock, Map as MapIcon, Save, Trash2 } from "lucide-preact";
import { api } from "../../api";
import { refreshMapConfig } from "../../maps/google-loader";
import { ConfirmDeleteModal } from "../confirm-delete-modal";

type VaultStatus = "valid" | "unreadable_or_invalid" | "env_fallback" | "unset";

interface MapSettingsResponse {
  preferredProvider: "osm" | "google";
  activeProvider: "osm" | "google";
  hasSavedKey: boolean;
  hasEnvKey: boolean;
  vaultStatus?: VaultStatus;
  google_maps_api_key_vault_status?: VaultStatus;
  hasEnvFallback?: boolean;
}

export function MapsRoutingSettingsSection({
  onSavedBanner,
  onError,
}: {
  onSavedBanner: (msg: string | null) => void;
  onError: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [provider, setProvider] = useState<"osm" | "google">("osm");
  const [activeProvider, setActiveProvider] = useState<"osm" | "google">("osm");
  const [hasSavedKey, setHasSavedKey] = useState(false);
  const [hasEnvKey, setHasEnvKey] = useState(false);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus>("unset");
  const [hasEnvFallback, setHasEnvFallback] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [editingMapsKey, setEditingMapsKey] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void api<MapSettingsResponse>("GET", "/api/settings/maps")
      .then((res) => {
        if (!active) return;
        setProvider(res.preferredProvider);
        setActiveProvider(res.activeProvider);
        setHasSavedKey(res.hasSavedKey);
        setHasEnvKey(res.hasEnvKey);
        setVaultStatus(res.vaultStatus || res.google_maps_api_key_vault_status || (res.hasSavedKey ? "valid" : res.hasEnvKey ? "env_fallback" : "unset"));
        setHasEnvFallback(Boolean(res.hasEnvFallback));
        setEditingMapsKey(false);
        setApiKeyInput("");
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

  const handleSaveMaps = async (e: Event) => {
    e.preventDefault();
    setSaving(true);
    onSavedBanner(null);
    const submittedKey = apiKeyInput.trim();
    try {
      const res = await api<MapSettingsResponse>("PUT", "/api/settings/maps", {
        provider,
        ...(submittedKey ? { google_maps_api_key: submittedKey } : {}),
      });
      setProvider(res.preferredProvider);
      setActiveProvider(res.activeProvider);
      setHasSavedKey(res.hasSavedKey);
      setHasEnvKey(res.hasEnvKey);
      setVaultStatus(res.vaultStatus || res.google_maps_api_key_vault_status || (res.hasSavedKey ? "valid" : res.hasEnvKey ? "env_fallback" : "unset"));
      setHasEnvFallback(Boolean(res.hasEnvFallback));
      setApiKeyInput("");
      setShowKey(false);
      setEditingMapsKey(false);
      await refreshMapConfig(true);
      onSavedBanner(
        submittedKey
          ? "Saved — Google Maps API key encrypted on server and hidden from view."
          : res.activeProvider === "google"
            ? "Saved — Google Maps Platform is now active."
            : "Saved — using free OpenStreetMap, Leaflet & Nominatim (no API key required).",
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleClearSavedKey = async () => {
    setSaving(true);
    onSavedBanner(null);
    try {
      const res = await api<MapSettingsResponse>("PUT", "/api/settings/maps", {
        provider: "osm",
        clear_key: true,
      });
      setProvider(res.preferredProvider);
      setActiveProvider(res.activeProvider);
      setHasSavedKey(res.hasSavedKey);
      setHasEnvKey(res.hasEnvKey);
      setVaultStatus(res.vaultStatus || res.google_maps_api_key_vault_status || (res.hasSavedKey ? "valid" : res.hasEnvKey ? "env_fallback" : "unset"));
      setHasEnvFallback(Boolean(res.hasEnvFallback));
      setApiKeyInput("");
      setShowKey(false);
      setEditingMapsKey(false);
      setConfirmClear(false);
      await refreshMapConfig(true);
      onSavedBanner("Removed saved Google Maps API key and reverted to OpenStreetMap.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div class="loading-text">Loading Maps &amp; Routing settings...</div>;
  }

  return (
    <div class="settings-grid">
      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <MapIcon size={18} />
          <div>
            <h2>Maps, Geocoding &amp; Route Optimization</h2>
            <p class="text-muted">
              Active engine:{" "}
              <strong>{activeProvider === "google" ? "Google Maps Platform" : "OpenStreetMap + Leaflet + Nominatim"}</strong>
            </p>
          </div>
        </div>

        <form class="settings-form" onSubmit={(e) => void handleSaveMaps(e)}>
          <div class="settings-provider-options" role="radiogroup" aria-label="Map provider">
            <label class={`settings-provider-card${provider === "osm" ? " is-selected" : ""}`}>
              <input
                type="radio"
                name="map_provider"
                value="osm"
                checked={provider === "osm"}
                onChange={() => setProvider("osm")}
              />
              <div>
                <strong>OpenStreetMap + Leaflet + Nominatim (Default)</strong>
                <p>
                  Free and ready immediately with no API key. Powers the Dispatch Map, live address autocomplete,
                  geocoding, and OSRM/distance-matrix route optimization.
                </p>
              </div>
            </label>

            <label class={`settings-provider-card${provider === "google" ? " is-selected" : ""}`}>
              <input
                type="radio"
                name="map_provider"
                value="google"
                checked={provider === "google"}
                onChange={() => setProvider("google")}
              />
              <div>
                <strong>Google Maps Platform (Optional)</strong>
                <p>
                  Uses Google Maps tiles, Places Autocomplete, Google Geocoding, and Google Routes API when an API key
                  is stored in the server vault or environment variables.
                </p>
              </div>
            </label>
          </div>

          {vaultStatus === "unreadable_or_invalid" && !editingMapsKey ? (
            <div
              class="vault-status-box"
              role="alert"
              style={{ borderColor: "var(--warning)", background: "var(--warning-tint)" }}
            >
              <div class="vault-status-info">
                <AlertTriangle size={16} style={{ color: "var(--warning)", flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>Google Maps API Key</strong>
                  <span style={{ fontSize: "12.5px", color: "var(--warning)", fontWeight: 500 }}>
                    Stored value could not be decrypted or failed validation. Replace or clear it.
                  </span>
                  {hasEnvFallback && (
                    <span class="text-muted" style={{ fontSize: "12px", display: "block", marginTop: 2 }}>
                      Server environment Google Maps API key fallback is currently active.
                    </span>
                  )}
                </div>
              </div>
              <div class="vault-status-actions">
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setEditingMapsKey(true);
                    setApiKeyInput("");
                    setShowKey(false);
                  }}
                >
                  Replace Key
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={saving}
                  onClick={() => void handleClearSavedKey()}
                >
                  <Trash2 size={14} /> Clear Stored Value
                </button>
              </div>
            </div>
          ) : hasSavedKey && !editingMapsKey ? (
            <div class="vault-status-box">
              <div class="vault-status-info">
                <Lock size={15} class="vault-lock-icon" />
                <div>
                  <strong>Google Maps API Key</strong>
                  <span class="vault-status-text">Saved &amp; encrypted on server — hidden from view</span>
                </div>
              </div>
              <div class="vault-status-actions">
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setEditingMapsKey(true);
                    setApiKeyInput("");
                    setShowKey(false);
                  }}
                >
                  Replace Key
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={saving}
                  onClick={() => setConfirmClear(true)}
                >
                  <Trash2 size={14} /> Remove
                </button>
              </div>
            </div>
          ) : (
            <div class="settings-key-box">
              <label class="form-group" htmlFor="settings-gmaps-key">
                <span class="settings-label-row">
                  <KeyRound size={14} />{" "}
                  {editingMapsKey ? "Replace Google Maps API Key" : "Google Maps API Key (Write-Only Vault)"}
                </span>
                <div class="settings-key-input-row">
                  <input
                    id="settings-gmaps-key"
                    type={showKey ? "text" : "password"}
                    value={apiKeyInput}
                    autoComplete="new-password"
                    placeholder="AIza... (encrypted on server once saved)"
                    onInput={(e) => setApiKeyInput((e.target as HTMLInputElement).value)}
                  />
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => setShowKey((s) => !s)}
                    aria-label={showKey ? "Hide API key" : "Show API key"}
                  >
                    {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </label>

              <div class="settings-key-meta">
                {hasEnvKey ? (
                  <span>Server environment Google Maps key is available (skipped while OpenStreetMap is selected).</span>
                ) : (
                  <span>Once saved, keys are encrypted on the server and no longer displayed in Settings.</span>
                )}
              </div>
            </div>
          )}

          <div class="settings-actions">
            <button type="submit" class="btn btn-primary" disabled={saving}>
              <Save size={15} /> {saving ? "Saving..." : "Save Map Settings"}
            </button>
            {editingMapsKey && (
              <button
                type="button"
                class="btn"
                onClick={() => {
                  setEditingMapsKey(false);
                  setApiKeyInput("");
                  setShowKey(false);
                }}
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      </section>

      {confirmClear && (
        <ConfirmDeleteModal
          title="Remove Saved Google Maps API Key"
          itemName="Saved Google Maps API Key"
          description="Maps, address autocomplete, and route optimization will revert to OpenStreetMap and Nominatim."
          confirmLabel="Remove"
          countdownSeconds={3}
          busy={saving}
          onConfirm={handleClearSavedKey}
          onCancel={() => !saving && setConfirmClear(false)}
        />
      )}
    </div>
  );
}
