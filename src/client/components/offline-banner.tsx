import { useState } from "preact/hooks";
import { AlertTriangle, CloudOff, HardDriveDownload, RotateCw, Trash2, X } from "lucide-preact";
import { useConnectivity } from "../hooks/use-connectivity";
import { clearSavedFieldData, enableOfflineStorage } from "../offline";

export function OfflineBanner() {
  const {
    isOffline,
    usingSavedData,
    hasSavedData,
    offlineStorageEnabled,
    canEditOffline,
    pendingCount,
    failedMutations,
    syncing,
    syncAuthError,
    syncNow,
    retryMutation,
    discardMutation,
  } = useConnectivity();
  const [confirmClear, setConfirmClear] = useState(false);

  const hasConnectionIssue = isOffline || usingSavedData;
  const totalQueued = pendingCount + failedMutations.length;

  if (!hasConnectionIssue && !hasSavedData && offlineStorageEnabled && totalQueued === 0 && !syncAuthError) {
    return null;
  }

  const executeClearSavedData = async () => {
    setConfirmClear(false);
    await clearSavedFieldData();
    if (hasConnectionIssue) window.location.reload();
  };

  const handleClearClick = () => {
    if (totalQueued > 0 && !confirmClear) {
      setConfirmClear(true);
      return;
    }
    void executeClearSavedData();
  };

  const enableStorage = async () => {
    await enableOfflineStorage();
    window.location.reload();
  };

  const statusText = (() => {
    if (syncAuthError && totalQueued > 0) {
      return `Session expired. Sign in again to sync ${totalQueued} saved ${totalQueued === 1 ? "change" : "changes"}.`;
    }
    if (syncing) {
      return `Syncing ${pendingCount} offline ${pendingCount === 1 ? "change" : "changes"}...`;
    }
    if (failedMutations.length > 0 && !hasConnectionIssue) {
      return `${failedMutations.length} offline ${failedMutations.length === 1 ? "change needs" : "changes need"} review (remaining queue synced).`;
    }
    if (hasConnectionIssue) {
      const prefix = isOffline ? "Offline" : "Connection issue";
      if (pendingCount > 0) {
        return `${prefix}: ${pendingCount} ${pendingCount === 1 ? "change" : "changes"} saved on device, will sync when connected.`;
      }
      if (canEditOffline) {
        return `${prefix}: showing saved schedule and jobs. Edits save on device and sync when connected.`;
      }
      return `${prefix}: showing saved schedule and jobs. Changes need a connection.`;
    }
    if (pendingCount > 0) {
      return `${pendingCount} offline ${pendingCount === 1 ? "change" : "changes"} waiting to sync.`;
    }
    if (!offlineStorageEnabled) {
      return "Offline storage is off. Field data won't be kept on this device.";
    }
    return "Offline access ready: schedule and jobs are saved on this device.";
  })();

  const isWarning = hasConnectionIssue || failedMutations.length > 0 || syncAuthError;

  return (
    <div class={`connection-banner ${isWarning ? "" : "ready"}`} role="status" style={{ flexWrap: "wrap" }}>
      {failedMutations.length > 0 || syncAuthError ? (
        <AlertTriangle size={16} />
      ) : hasConnectionIssue ? (
        <CloudOff size={16} />
      ) : (
        <HardDriveDownload size={16} />
      )}
      <span>{statusText}</span>
      {!hasConnectionIssue && pendingCount > 0 && !syncing && (
        <button type="button" class="btn btn-ghost" onClick={() => void syncNow()}>
          <RotateCw size={14} /> Sync now
        </button>
      )}
      {hasConnectionIssue && (
        <button type="button" class="btn btn-ghost" onClick={() => window.location.reload()}>
          <RotateCw size={14} /> Retry
        </button>
      )}
      {(hasSavedData || totalQueued > 0) && !confirmClear && (
        <button type="button" class="btn btn-ghost" onClick={handleClearClick}>
          <Trash2 size={14} /> Clear saved data
        </button>
      )}
      {confirmClear && (
        <span class="outbox-confirm-clear">
          <span>Discard {totalQueued} unsynced change{totalQueued === 1 ? "" : "s"}?</span>
          <button type="button" class="btn btn-sm btn-danger" onClick={() => void executeClearSavedData()}>
            Confirm Clear
          </button>
          <button type="button" class="btn btn-sm" onClick={() => setConfirmClear(false)}>
            Cancel
          </button>
        </span>
      )}
      {!hasConnectionIssue && !offlineStorageEnabled && (
        <button type="button" class="btn btn-ghost" onClick={enableStorage}>
          <HardDriveDownload size={14} /> Enable offline access
        </button>
      )}
      {failedMutations.length > 0 && (
        <div class="outbox-review-panel">
          {failedMutations.map((m) => (
            <div key={m.id} class="outbox-review-item">
              <span class="outbox-review-label">
                <strong>Needs Review:</strong> {m.label || `${m.method} ${m.url}`} — {m.lastError || "Sync conflict"}
              </span>
              <div class="action-btns">
                <button type="button" class="btn btn-ghost" onClick={() => void retryMutation(m.id)}>
                  <RotateCw size={12} /> Retry
                </button>
                <button type="button" class="btn btn-ghost" onClick={() => void discardMutation(m.id)}>
                  <X size={12} /> Discard
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
