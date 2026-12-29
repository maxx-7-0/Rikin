import { useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  HardDriveDownload,
  Keyboard,
  Monitor,
  Moon,
  Palette,
  RotateCw,
  SlidersHorizontal,
  Sun,
  Trash2,
} from "lucide-preact";
import {
  ACCENT_OPTIONS,
  getShortcutLabels,
  loadDisplayPreferences,
  saveDisplayPreferences,
  subscribeDisplayPreferences,
  type AccentPreset,
  type DensityMode,
  type DisplayPreferences,
  type ThemeMode,
} from "../../preferences";
import { isValidHexColor } from "../../branding";
import { useConnectivity } from "../../hooks/use-connectivity";
import { useApp } from "../../context";
import {
  clearSavedFieldData,
  disableOfflineStorageCacheSentinel,
  getPendingOutboxCount,
  isNonStandaloneIosSafari,
  purgeCostReadCachesOnly,
  resetOfflineStorageOverride,
  setOfflineStorageOverride,
  syncOfflineStoragePolicy,
  type OfflineStorageOverrideMode,
} from "../../offline";
import type { WorkspaceSettings } from "../../types";
import { PortalModal } from "../portal-modal";

export function MyPreferencesSection({
  workspace,
  onSavedBanner,
}: {
  workspace: WorkspaceSettings;
  onSavedBanner: (msg: string) => void;
}) {
  const { authStatus } = useApp();
  const [prefs, setPrefs] = useState<DisplayPreferences>(() => loadDisplayPreferences());
  const {
    isOffline,
    usingSavedData,
    hasSavedData,
    offlineStorageEnabled,
    overrideMode,
    persistenceStatus,
    pendingCount,
    failedMutations,
    conflictMutations,
    syncing,
    syncNow,
  } = useConnectivity();

  const roleDefaultOffline = Boolean(
    authStatus.user?.defaultOfflineStorage ??
      authStatus.user?.default_offline_storage ??
      authStatus.defaultOfflineStorage ??
      authStatus.default_offline_storage,
  );
  const showIosSafariTip = isNonStandaloneIosSafari();

  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [clearOutboxCount, setClearOutboxCount] = useState(0);
  const [confirmDiscardOutbox, setConfirmDiscardOutbox] = useState(false);
  const [clearingOfflineData, setClearingOfflineData] = useState(false);
  const [overrideWarning, setOverrideWarning] = useState<string | null>(null);
  const [updatingOverride, setUpdatingOverride] = useState(false);

  useEffect(() => subscribeDisplayPreferences(setPrefs), []);

  const handleSetOfflineMode = async (nextMode: OfflineStorageOverrideMode) => {
    setOverrideWarning(null);
    setUpdatingOverride(true);
    try {
      const nextEffective =
        nextMode === "on" ? true : nextMode === "off" ? false : roleDefaultOffline;
      if (!nextEffective) {
        // Safeguard #3: Guard switching Offline Storage to Off if unsynced outbox items exist
        const dbPending = await getPendingOutboxCount();
        const totalPending = Math.max(dbPending, pendingCount + failedMutations.length + conflictMutations.length);
        if (totalPending > 0) {
          setOverrideWarning(
            `Cannot turn Offline Storage off while ${totalPending} unsynced offline change${totalPending === 1 ? "" : "s"} remain queued. Sync now or use Clear saved data to discard them first.`,
          );
          return;
        }
      }
      if (nextMode === "auto") {
        resetOfflineStorageOverride();
      } else {
        setOfflineStorageOverride(nextMode);
      }
      if (nextEffective) {
        const res = await syncOfflineStoragePolicy(roleDefaultOffline);
        onSavedBanner(
          res.persistenceStatus === "granted"
            ? nextMode === "auto"
              ? `Following role default (On). Persistent storage granted.`
              : "Offline storage turned On for this device. Persistent storage granted."
            : nextMode === "auto"
              ? `Following role default (On).`
              : "Offline storage turned On for this device.",
        );
      } else {
        // Purge cached job packets immediately when switching Off with an empty outbox
        await disableOfflineStorageCacheSentinel({ purgeReadCaches: true });
        onSavedBanner(
          nextMode === "auto"
            ? "Following role default (Off). Cached job packets cleared from this device."
            : "Offline storage turned Off on this device. Cached job packets cleared.",
        );
      }
    } finally {
      setUpdatingOverride(false);
    }
  };

  const updateAppearance = (patch: Partial<DisplayPreferences>, msg: string) => {
    const next = saveDisplayPreferences(patch);
    setPrefs(next);
    onSavedBanner(msg);
  };

  const companyAccentHex = isValidHexColor(workspace.brand_accent_color)
    ? workspace.brand_accent_color
    : "#2563eb";

  return (
    <div class="settings-grid">
      <section class="settings-card">
        <div class="settings-card-head">
          <Palette size={18} />
          <div>
            <h2>Color Mode</h2>
            <p class="text-muted">Switch between Swiss Slate Light, Dark, or follow your OS preference.</p>
          </div>
        </div>

        <div class="settings-choice-grid cols-3" role="radiogroup" aria-label="Theme mode">
          {[
            { id: "system" as ThemeMode, label: "System", sub: "Match device OS", icon: Monitor },
            { id: "light" as ThemeMode, label: "Light", sub: "Crisp Swiss paper", icon: Sun },
            { id: "dark" as ThemeMode, label: "Dark", sub: "Low-glare night slate", icon: Moon },
          ].map((opt) => {
            const Icon = opt.icon;
            const selected = prefs.theme === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                class={`settings-choice-card${selected ? " is-selected" : ""}`}
                onClick={() => updateAppearance({ theme: opt.id }, `Theme switched to ${opt.label}.`)}
              >
                <Icon size={16} />
                <strong>{opt.label}</strong>
                <span>{opt.sub}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section class="settings-card">
        <div class="settings-card-head">
          <SlidersHorizontal size={18} />
          <div>
            <h2>Interface Density</h2>
            <p class="text-muted">Adjust table row height, padding, and control spacing across operational views.</p>
          </div>
        </div>

        <div class="settings-choice-grid cols-2" role="radiogroup" aria-label="Interface density">
          {[
            { id: "comfortable" as DensityMode, label: "Comfortable", sub: "Standard Swiss spacing for touch & desktop" },
            { id: "compact" as DensityMode, label: "Compact", sub: "Higher information density for dispatch consoles" },
          ].map((opt) => {
            const selected = prefs.density === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                class={`settings-choice-card${selected ? " is-selected" : ""}`}
                onClick={() => updateAppearance({ density: opt.id }, `Density set to ${opt.label}.`)}
              >
                <strong>{opt.label}</strong>
                <span>{opt.sub}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <Palette size={18} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2>Accent Color</h2>
            <p class="text-muted">
              Company Brand Accent Color ({companyAccentHex}) applies automatically unless you opt into a personal override on this device.
            </p>
          </div>
        </div>

        <div class="settings-accent-override-row">
          <div class="settings-accent-override-copy">
            <strong>Use personal accent color override on this device</strong>
            <span class="text-muted">
              {prefs.usePersonalAccentOverride
                ? "Personal swatch override is active on this browser only."
                : "Following your company's Primary Brand Accent Color."}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={prefs.usePersonalAccentOverride}
            aria-label="Use personal accent color override on this device"
            class={`perm-switch${prefs.usePersonalAccentOverride ? " is-on" : ""}`}
            onClick={() => {
              const nextVal = !prefs.usePersonalAccentOverride;
              updateAppearance(
                { usePersonalAccentOverride: nextVal },
                nextVal
                  ? "Personal accent color override enabled on this device."
                  : "Reverted to Company Brand Accent Color.",
              );
            }}
          >
            <span class="perm-switch-thumb" />
          </button>
        </div>

        {prefs.usePersonalAccentOverride && (
          <div class="settings-accent-grid" role="radiogroup" aria-label="Accent color">
            {ACCENT_OPTIONS.map((opt) => {
              const selected = prefs.accent === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  class={`settings-accent-card${selected ? " is-selected" : ""}`}
                  onClick={() =>
                    updateAppearance(
                      { accent: opt.id as AccentPreset, usePersonalAccentOverride: true },
                      `Personal accent color set to ${opt.label}.`,
                    )
                  }
                >
                  <span class="settings-accent-swatch" style={{ background: opt.swatch }} />
                  <div>
                    <strong>{opt.label}</strong>
                    <span>{opt.description}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        <div class="settings-preview-strip">
          <div class="settings-preview-meta">
            <span class="mono-num">{workspace.job_prefix || "JOB"}-0428</span>
            <span>·</span>
            <span>{workspace.company_name || "Rikin"}</span>
            <span>·</span>
            <span class="mono-num">{workspace.currency_symbol || "$"}485.00</span>
          </div>
          <div class="settings-preview-actions">
            <span class="status-badge status-en_route">En Route</span>
            <button type="button" class="btn btn-primary btn-sm">Primary Action</button>
          </div>
        </div>
      </section>

      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <Keyboard size={18} />
          <div>
            <h2>Keyboard Shortcuts</h2>
            <p class="text-muted">
              Enable or disable global workspace hotkeys on this device. Dialog keys like Esc remain active.
            </p>
          </div>
        </div>

        <div class="settings-choice-grid cols-2" role="radiogroup" aria-label="Global keyboard shortcuts">
          <button
            type="button"
            class={`settings-choice-card${prefs.keyboardShortcutsEnabled ? " is-selected" : ""}`}
            onClick={() =>
              updateAppearance({ keyboardShortcutsEnabled: true }, "Global keyboard shortcuts enabled.")
            }
          >
            <strong>Enabled</strong>
            <span>Use {getShortcutLabels().searchLabel} for Search and {getShortcutLabels().intakeLabel} for Quick Intake</span>
          </button>
          <button
            type="button"
            class={`settings-choice-card${!prefs.keyboardShortcutsEnabled ? " is-selected" : ""}`}
            onClick={() =>
              updateAppearance({ keyboardShortcutsEnabled: false }, "Global keyboard shortcuts disabled.")
            }
          >
            <strong>Disabled</strong>
            <span>Turn off global hotkeys to avoid accidental triggers while browsing</span>
          </button>
        </div>

        <div class="settings-shortcut-list" aria-label="Configured keyboard shortcuts">
          <div class="settings-shortcut-row">
            <span>Global Search</span>
            <kbd class="settings-shortcut-kbd">{getShortcutLabels().searchLabel}</kbd>
          </div>
          <div class="settings-shortcut-row">
            <span>Rapid Call Intake</span>
            <kbd class="settings-shortcut-kbd">{getShortcutLabels().intakeLabel}</kbd>
          </div>
          <div class="settings-shortcut-row">
            <span>Send Job Message</span>
            <kbd class="settings-shortcut-kbd">{getShortcutLabels().sendLabel}</kbd>
          </div>
          <div class="settings-shortcut-row">
            <span>Close Modal / Drawer</span>
            <kbd class="settings-shortcut-kbd">Esc</kbd>
          </div>
        </div>
      </section>

      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <HardDriveDownload size={18} />
          <div>
            <h2>Offline Storage &amp; Saved Data</h2>
            <p class="text-muted">
              Manage locally cached schedules, job packets, and queued offline changes on this device.
            </p>
          </div>
        </div>

        <div class="settings-choice-grid cols-3" role="radiogroup" aria-label="Offline storage mode on this device" style={{ marginBottom: "14px" }}>
          <button
            type="button"
            disabled={updatingOverride}
            class={`settings-choice-card${overrideMode === "auto" ? " is-selected" : ""}`}
            onClick={() => void handleSetOfflineMode("auto")}
          >
            <strong>Follow role default</strong>
            <span>Following role default: {roleDefaultOffline ? "On" : "Off"}</span>
          </button>
          <button
            type="button"
            disabled={updatingOverride}
            class={`settings-choice-card${overrideMode === "on" ? " is-selected" : ""}`}
            onClick={() => void handleSetOfflineMode("on")}
          >
            <strong>Always On</strong>
            <span>Override ON for this device only</span>
          </button>
          <button
            type="button"
            disabled={updatingOverride}
            class={`settings-choice-card${overrideMode === "off" ? " is-selected" : ""}`}
            onClick={() => void handleSetOfflineMode("off")}
          >
            <strong>Off on this device</strong>
            <span>Clear read cache &amp; disable locally</span>
          </button>
        </div>

        {overrideWarning && (
          <div class="portal-modal-error" role="alert" style={{ marginBottom: "12px" }}>
            <AlertTriangle size={16} />
            <span>{overrideWarning}</span>
          </div>
        )}

        {showIosSafariTip && (
          <div
            role="note"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: "8px",
              padding: "10px 12px",
              marginBottom: "12px",
              borderRadius: "8px",
              border: "1px solid rgba(217, 119, 6, 0.35)",
              background: "rgba(245, 158, 11, 0.1)",
              color: "var(--text)",
              fontSize: "13px",
              lineHeight: 1.45,
            }}
          >
            <AlertTriangle size={15} style={{ color: "#d97706", flexShrink: 0, marginTop: "2px" }} />
            <span>
              <strong>iOS Safari Tip:</strong> Tap Share &rarr; <strong>Add to Home Screen</strong> so Safari does not evict cached field packets after 7 days of inactivity.
            </span>
          </div>
        )}

        <div class="settings-offline-summary">
          <div class="settings-offline-metrics" style={{ flexWrap: "wrap", gap: "8px" }}>
            <span class={`badge ${offlineStorageEnabled ? "badge-success" : "badge-muted"}`}>
              {offlineStorageEnabled ? "Offline access enabled" : "Offline access disabled"}
            </span>
            <span class={`badge ${persistenceStatus === "granted" ? "badge-success" : "badge-muted"}`}>
              {persistenceStatus === "granted" ? "Persistent storage granted" : "Standard browser storage"}
            </span>
            <span class="text-muted" style={{ fontSize: "13px" }}>
              {hasSavedData ? "Saved schedule & job packets present on device" : "No cached offline packets stored"}
            </span>
            {(pendingCount > 0 || failedMutations.length > 0 || conflictMutations.length > 0) && (
              <span class="text-warning text-bold" style={{ fontSize: "13px" }}>
                {pendingCount} pending · {failedMutations.length + conflictMutations.length} needs review
              </span>
            )}
          </div>

          <div class="action-btns" style={{ flexWrap: "wrap" }}>
            {overrideMode !== "auto" && (
              <button
                type="button"
                class="btn btn-sm"
                disabled={updatingOverride}
                onClick={() => void handleSetOfflineMode("auto")}
              >
                Reset to role default ({roleDefaultOffline ? "On" : "Off"})
              </button>
            )}
            {!isOffline && pendingCount > 0 && (
              <button
                type="button"
                class="btn btn-sm btn-primary"
                disabled={syncing}
                onClick={() => void syncNow()}
              >
                <RotateCw size={14} /> {syncing ? "Syncing..." : `Sync Now (${pendingCount})`}
              </button>
            )}
            <button
              type="button"
              class="btn btn-sm btn-danger"
              disabled={!hasSavedData && pendingCount === 0 && failedMutations.length === 0 && conflictMutations.length === 0}
              onClick={() => {
                void getPendingOutboxCount().then((dbCount) => {
                  const total = Math.max(dbCount, pendingCount + failedMutations.length + conflictMutations.length);
                  setClearOutboxCount(total);
                  setConfirmDiscardOutbox(false);
                  setClearModalOpen(true);
                });
              }}
            >
              <Trash2 size={14} /> Clear saved data
            </button>
          </div>
        </div>
      </section>

      <PortalModal
        open={clearModalOpen}
        title="Clear Saved Offline Data"
        subtitle={
          clearOutboxCount > 0
            ? `${clearOutboxCount} unsynced offline change${clearOutboxCount === 1 ? "" : "s"} still queued on this device.`
            : "Remove cached offline schedule and ticket packets from this browser."
        }
        onClose={() => {
          if (!clearingOfflineData) setClearModalOpen(false);
        }}
        busy={clearingOfflineData}
        size="sm"
        testId="settings-clear-saved-data-modal"
      >
        {clearOutboxCount > 0 ? (
          <>
            <div class="portal-modal-error" role="alert" style={{ marginBottom: "12px" }}>
              <AlertTriangle size={16} />
              <span>
                Clearing all offline storage will permanently discard {clearOutboxCount} queued change
                {clearOutboxCount === 1 ? "" : "s"} that have not synced to the server yet.
              </span>
            </div>
            <label class="checkbox-label" style={{ marginBottom: "14px" }}>
              <input
                type="checkbox"
                checked={confirmDiscardOutbox}
                disabled={clearingOfflineData}
                onChange={(e) => setConfirmDiscardOutbox((e.target as HTMLInputElement).checked)}
              />
              <span>
                I understand this will permanently discard {clearOutboxCount} unsynced offline change
                {clearOutboxCount === 1 ? "" : "s"}.
              </span>
            </label>
          </>
        ) : (
          <p style={{ margin: "0 0 14px", fontSize: "13.5px", lineHeight: 1.5 }}>
            This removes cached schedule and ticket read data from this device and pauses background offline caching until re-enabled.
          </p>
        )}

        <div class="action-btns" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
          <button
            type="button"
            class="btn"
            disabled={clearingOfflineData}
            onClick={() => setClearModalOpen(false)}
          >
            Cancel
          </button>
          {clearOutboxCount > 0 && !isOffline && (
            <button
              type="button"
              class="btn"
              disabled={clearingOfflineData || syncing}
              onClick={() => {
                void syncNow().then(async () => {
                  const next = await getPendingOutboxCount();
                  setClearOutboxCount(next);
                });
              }}
            >
              <RotateCw size={14} /> {syncing ? "Syncing..." : "Sync Now First"}
            </button>
          )}
          {clearOutboxCount > 0 && (
            <button
              type="button"
              class="btn"
              disabled={clearingOfflineData}
              onClick={() => {
                setClearingOfflineData(true);
                void purgeCostReadCachesOnly()
                  .then(() => {
                    setClearModalOpen(false);
                    onSavedBanner("Cleared cached read data while preserving queued offline mutations.");
                  })
                  .finally(() => setClearingOfflineData(false));
              }}
            >
              Clear Read Cache Only
            </button>
          )}
          <button
            type="button"
            class="btn btn-danger"
            disabled={clearingOfflineData || (clearOutboxCount > 0 && !confirmDiscardOutbox)}
            onClick={() => {
              setClearingOfflineData(true);
              void clearSavedFieldData()
                .then(() => {
                  setClearModalOpen(false);
                  onSavedBanner("Saved offline data cleared from this device.");
                  if (isOffline || usingSavedData) {
                    window.location.reload();
                  }
                })
                .finally(() => setClearingOfflineData(false));
            }}
          >
            <Trash2 size={14} />{" "}
            {clearOutboxCount > 0 ? "Discard Outbox & Clear All" : "Clear Saved Data"}
          </button>
        </div>
      </PortalModal>
    </div>
  );
}
