import { useCallback, useEffect, useState } from "preact/hooks";
import { AUTH_EXPIRED_EVENT, getAuthToken } from "../api";
import { clearCachedSession } from "../offline-auth";
import {
  announceOfflineSyncResult,
  discardOfflineMutation,
  flushOutboxWithBackoff,
  getOfflineStorageOverride,
  hasSavedFieldData,
  isOfflineOutboxSupported,
  isOfflineStorageEnabled,
  isUsingSavedData,
  listOfflineMutations,
  LIVE_DATA_EVENT,
  OFFLINE_DATA_EVENT,
  OFFLINE_STORAGE_CHANGE_EVENT,
  OFFLINE_SYNC_COMPLETE_EVENT,
  queryPersistentStorage,
  retryOfflineMutation,
  subscribeOfflineOutbox,
  type FlushOutboxResult,
  type OfflineStorageOverrideMode,
  type PersistenceStatus,
  type QueuedMutation,
} from "../offline";

export function useConnectivity() {
  const [isOffline, setIsOffline] = useState(() => !navigator.onLine);
  const [usingSavedData, setUsingSavedData] = useState(isUsingSavedData);
  const [hasSavedData, setHasSavedData] = useState(false);
  const [offlineStorageEnabled, setOfflineStorageEnabled] = useState(true);
  const [overrideMode, setOverrideMode] = useState<OfflineStorageOverrideMode>(() => getOfflineStorageOverride());
  const [persistenceStatus, setPersistenceStatus] = useState<PersistenceStatus>("unsupported");
  const [pendingMutations, setPendingMutations] = useState<QueuedMutation[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncAuthError, setSyncAuthError] = useState(false);

  const canEditOffline = isOfflineOutboxSupported();

  const refreshOutbox = useCallback(() => {
    void listOfflineMutations()
      .then((items) => setPendingMutations(items))
      .catch(() => setPendingMutations([]));
  }, []);

  const syncNow = useCallback(async () => {
    if (!isOfflineOutboxSupported() || !navigator.onLine) return;
    setSyncing(true);
    try {
      const res = await flushOutboxWithBackoff({
        getToken: getAuthToken,
        onAuthExpired: async () => {
          await clearCachedSession();
          if (typeof window !== "undefined") {
            window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
          }
        },
      });
      setSyncAuthError(res.authFailed);
      announceOfflineSyncResult(res);
      refreshOutbox();
      return res;
    } finally {
      setSyncing(false);
    }
  }, [refreshOutbox]);

  const retryMutation = useCallback(async (id: number) => {
    await retryOfflineMutation(id);
    refreshOutbox();
    if (navigator.onLine) {
      await syncNow();
    }
  }, [refreshOutbox, syncNow]);

  const discardMutation = useCallback(async (id: number) => {
    await discardOfflineMutation(id);
    refreshOutbox();
  }, [refreshOutbox]);

  useEffect(() => {
    let active = true;
    const wentOnline = () => {
      setIsOffline(false);
      setSyncAuthError(false);
    };
    const wentOffline = () => setIsOffline(true);
    const usedSavedData = () => setUsingSavedData(true);
    const receivedLiveData = () => setUsingSavedData(false);
    const offlineStorageChanged = () => {
      setOverrideMode(getOfflineStorageOverride());
      void Promise.all([hasSavedFieldData(), isOfflineStorageEnabled(), queryPersistentStorage()])
        .then(([available, enabled, persist]) => {
          if (!active) return;
          setHasSavedData(available);
          setOfflineStorageEnabled(enabled);
          setPersistenceStatus(persist);
        })
        .catch(() => {
          if (!active) return;
          setHasSavedData(false);
          setOfflineStorageEnabled(false);
          setPersistenceStatus("unsupported");
        });
    };
    const unsubOutbox = subscribeOfflineOutbox(() => {
      if (!active) return;
      refreshOutbox();
    });
    const onSyncComplete = (ev: Event) => {
      if (!active) return;
      const detail = (ev as CustomEvent<FlushOutboxResult>).detail;
      if (detail) setSyncAuthError(Boolean(detail.authFailed));
      refreshOutbox();
    };
    window.addEventListener("online", wentOnline);
    window.addEventListener("offline", wentOffline);
    window.addEventListener(OFFLINE_DATA_EVENT, usedSavedData);
    window.addEventListener(LIVE_DATA_EVENT, receivedLiveData);
    window.addEventListener(OFFLINE_STORAGE_CHANGE_EVENT, offlineStorageChanged);
    window.addEventListener(OFFLINE_SYNC_COMPLETE_EVENT, onSyncComplete);
    offlineStorageChanged();
    refreshOutbox();
    return () => {
      active = false;
      unsubOutbox();
      window.removeEventListener("online", wentOnline);
      window.removeEventListener("offline", wentOffline);
      window.removeEventListener(OFFLINE_DATA_EVENT, usedSavedData);
      window.removeEventListener(LIVE_DATA_EVENT, receivedLiveData);
      window.removeEventListener(OFFLINE_STORAGE_CHANGE_EVENT, offlineStorageChanged);
      window.removeEventListener(OFFLINE_SYNC_COMPLETE_EVENT, onSyncComplete);
    };
  }, [refreshOutbox]);

  const pendingCount = pendingMutations.filter((m) => m.status === "pending").length;
  const failedMutations = pendingMutations.filter((m) => m.status === "failed");
  const conflictMutations = pendingMutations.filter((m) => m.status === "conflict");

  return {
    isOffline,
    usingSavedData,
    hasSavedData,
    offlineStorageEnabled,
    overrideMode,
    persistenceStatus,
    readOnly: isOffline || usingSavedData,
    canEditOffline,
    pendingMutations,
    pendingCount,
    failedMutations,
    conflictMutations,
    syncing,
    syncAuthError,
    syncNow,
    retryMutation,
    discardMutation,
  };
}
