import type { EffectivePermissionsMap } from "../shared/permissions";
import type { StaffRole, StaffSessionUser } from "./types";

const DB_NAME = "rikin-auth-session-v1";
const STORE_NAME = "sessions";
const RECORD_KEY = "current";

export interface OfflineAuthSnapshot {
  userId: string;
  username: string;
  email?: string | null;
  displayName: string;
  roleId: string;
  roleName: string;
  role: StaffRole;
  isSystemAdmin: boolean;
  technicianId: string | null;
  assignedBoxId: string | null;
  totpEnabled?: boolean;
  effectivePermissions: EffectivePermissionsMap;
  defaultOfflineStorage?: boolean;
  sessionExpiresAt: string;
  cachedAt: string;
}

function openAuthDb(): Promise<IDBDatabase | null> {
  if (typeof window === "undefined" || typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveCachedSession(user: StaffSessionUser): Promise<void> {
  const db = await openAuthDb();
  if (!db) return;
  const snapshot: OfflineAuthSnapshot = {
    userId: user.userId,
    username: user.username,
    email: user.email ?? null,
    displayName: user.displayName || user.name,
    roleId: user.roleId,
    roleName: user.roleName,
    role: user.role,
    isSystemAdmin: Boolean(user.isSystemAdmin),
    technicianId: user.technicianId ?? null,
    assignedBoxId: user.assignedBoxId ?? null,
    totpEnabled: Boolean(user.totpEnabled),
    effectivePermissions: user.effectivePermissions,
    defaultOfflineStorage: Boolean(user.defaultOfflineStorage ?? user.default_offline_storage),
    sessionExpiresAt: user.sessionExpiresAt,
    cachedAt: new Date().toISOString(),
  };
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(snapshot, RECORD_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function clearCachedSession(): Promise<void> {
  const db = await openAuthDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(RECORD_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function loadCachedSession(): Promise<StaffSessionUser | null> {
  const db = await openAuthDb();
  if (!db) return null;
  const record = await new Promise<OfflineAuthSnapshot | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(RECORD_KEY);
      req.onsuccess = () => {
        const val = (req.result as OfflineAuthSnapshot | undefined) ?? null;
        db.close();
        resolve(val);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });

  if (!record || !record.sessionExpiresAt) return null;
  const expiresMs = Date.parse(record.sessionExpiresAt);
  if (Number.isNaN(expiresMs) || Date.now() >= expiresMs) {
    await clearCachedSession();
    return null;
  }

  return {
    userId: record.userId,
    username: record.username,
    email: record.email ?? null,
    displayName: record.displayName,
    name: record.displayName,
    roleId: record.roleId,
    roleName: record.roleName,
    role: record.role,
    isSystemAdmin: Boolean(record.isSystemAdmin),
    technicianId: record.technicianId ?? null,
    assignedBoxId: record.assignedBoxId ?? null,
    totpEnabled: Boolean(record.totpEnabled),
    effectivePermissions: record.effectivePermissions,
    adminUnlocked: false,
    adminUnlockedUntil: null,
    sessionExpiresAt: record.sessionExpiresAt,
    defaultOfflineStorage: Boolean(record.defaultOfflineStorage),
    default_offline_storage: Boolean(record.defaultOfflineStorage),
    offlineCached: true,
  };
}
