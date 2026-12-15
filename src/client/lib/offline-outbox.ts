export const OFFLINE_IDEMPOTENCY_HEADER = "X-Idempotency-Key";
export const OFFLINE_IDEMPOTENCY_IN_PROGRESS_HEADER = "X-OpenFieldService-Idempotent-In-Progress";
export const OFFLINE_OUTBOX_EVENT = "openfieldservice:offline-outbox-change";
export const DEFAULT_OUTBOX_CACHE_PREFIX = "ofs-offline";

export type OfflineMutationMethod = "POST" | "PUT" | "PATCH" | "DELETE";
export type OfflineMutationStatus = "pending" | "failed";

export interface QueuedMutation {
  id: number;
  idempotencyKey: string;
  method: OfflineMutationMethod;
  url: string;
  body?: unknown;
  entityKey?: string;
  label?: string;
  owner?: string;
  createdAt: number;
  attempts: number;
  status: OfflineMutationStatus;
  lastError?: string;
}

export interface EnqueueMutationInput {
  method: OfflineMutationMethod;
  url: string;
  body?: unknown;
  entityKey?: string;
  label?: string;
  idempotencyKey?: string;
  owner?: string;
}

export interface OutboxOptions {
  cachePrefix?: string;
  maxQueued?: number;
}

export interface FlushOutboxOptions extends OutboxOptions {
  fetchImpl?: typeof fetch;
  owner?: string;
}

export interface FlushOutboxResult {
  synced: number;
  failed: number;
  remaining: number;
  authFailed: boolean;
  skippedLocked: boolean;
}

const STORE_NAME = "mutations";
const DB_VERSION = 1;
const DEFAULT_MAX_QUEUED = 100;
const FLUSH_FETCH_TIMEOUT_MS = 25_000;
const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]{8,128}$/;
const activeFlushes = new Map<string, Promise<FlushOutboxResult>>();

function outboxDbName(cachePrefix?: string): string {
  const prefix = (cachePrefix || DEFAULT_OUTBOX_CACHE_PREFIX).trim() || DEFAULT_OUTBOX_CACHE_PREFIX;
  return `${prefix}-outbox-v1`;
}

function ownerCacheName(cachePrefix?: string): string {
  const prefix = (cachePrefix || DEFAULT_OUTBOX_CACHE_PREFIX).trim() || DEFAULT_OUTBOX_CACHE_PREFIX;
  return `${prefix}-owner-v1`;
}

function outboxLockName(cachePrefix?: string): string {
  return `${outboxDbName(cachePrefix)}:flush`;
}

async function readCurrentOfflineOwner(cachePrefix?: string): Promise<string | undefined> {
  if (typeof caches === "undefined") return undefined;
  try {
    const cache = await caches.open(ownerCacheName(cachePrefix));
    const keys = await cache.keys();
    for (const req of keys) {
      const res = await cache.match(req);
      if (!res) continue;
      const text = (await res.text()).trim();
      if (text) return text;
    }
  } catch {
    // ignore
  }
  return undefined;
}

export function isOfflineOutboxSupported(): boolean {
  return typeof indexedDB !== "undefined";
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function normalizeMutationUrl(rawUrl: string): string {
  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "https://app.local";
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, origin);
  } catch {
    throw new Error(`Invalid offline mutation URL: ${rawUrl}`);
  }
  if (parsed.origin !== origin) {
    throw new Error(`Offline mutation URL must be same-origin: ${rawUrl}`);
  }
  if (!parsed.pathname.startsWith("/api/")) {
    throw new Error(`Offline mutation URL must target /api/: ${parsed.pathname}`);
  }
  return `${parsed.pathname}${parsed.search}`;
}

function notifyOutboxChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(OFFLINE_OUTBOX_EVENT));
  }
}

function openOutboxDb(cachePrefix?: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable in this environment."));
      return;
    }
    const req = indexedDB.open(outboxDbName(cachePrefix), DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id", autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open offline outbox database."));
  });
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed."));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

export async function enqueueOfflineMutation(
  input: EnqueueMutationInput,
  opts?: OutboxOptions,
): Promise<QueuedMutation> {
  if (!isOfflineOutboxSupported()) {
    throw new Error("Offline storage (IndexedDB) is unavailable in this browser.");
  }
  const url = normalizeMutationUrl(input.url);
  const method = input.method.toUpperCase() as OfflineMutationMethod;
  const maxQueued = opts?.maxQueued ?? DEFAULT_MAX_QUEUED;
  const key = (input.idempotencyKey?.trim() || generateIdempotencyKey()).trim();
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    throw new Error("Invalid idempotencyKey format.");
  }
  const owner = input.owner ?? (await readCurrentOfflineOwner(opts?.cachePrefix));
  const db = await openOutboxDb(opts?.cachePrefix);
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const existingCount = await idbReq(store.count());
    if (existingCount >= maxQueued) {
      tx.abort();
      throw new Error(`Offline queue is full (${maxQueued} pending changes). Reconnect to sync first.`);
    }
    const record: Omit<QueuedMutation, "id"> = {
      idempotencyKey: key,
      method,
      url,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.entityKey ? { entityKey: input.entityKey } : {}),
      ...(input.label ? { label: input.label } : {}),
      ...(owner ? { owner } : {}),
      createdAt: Date.now(),
      attempts: 0,
      status: "pending",
    };
    const assignedId = Number(await idbReq(store.add(record)));
    await txDone(tx);
    notifyOutboxChanged();
    return { id: assignedId, ...record };
  } finally {
    db.close();
  }
}

export async function listOfflineMutations(opts?: OutboxOptions): Promise<QueuedMutation[]> {
  if (!isOfflineOutboxSupported()) return [];
  const db = await openOutboxDb(opts?.cachePrefix);
  try {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const rows = (await idbReq(store.getAll())) as QueuedMutation[];
    return rows.sort((a, b) => a.id - b.id);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

async function getMutationRecord(id: number, cachePrefix?: string): Promise<QueuedMutation | undefined> {
  if (typeof indexedDB === "undefined") return undefined;
  const db = await openOutboxDb(cachePrefix);
  try {
    const tx = db.transaction(STORE_NAME, "readonly");
    return (await idbReq(tx.objectStore(STORE_NAME).get(id))) as QueuedMutation | undefined;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

export async function retryOfflineMutation(id: number, opts?: OutboxOptions): Promise<void> {
  if (!isOfflineOutboxSupported()) return;
  const db = await openOutboxDb(opts?.cachePrefix);
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const existing = (await idbReq(store.get(id))) as QueuedMutation | undefined;
    if (existing) {
      existing.status = "pending";
      delete existing.lastError;
      await idbReq(store.put(existing));
    }
    await txDone(tx);
    notifyOutboxChanged();
  } finally {
    db.close();
  }
}

export async function discardOfflineMutation(id: number, opts?: OutboxOptions): Promise<void> {
  if (!isOfflineOutboxSupported()) return;
  const db = await openOutboxDb(opts?.cachePrefix);
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    await idbReq(store.delete(id));
    await txDone(tx);
    notifyOutboxChanged();
  } finally {
    db.close();
  }
}

export async function clearOfflineOutbox(opts?: OutboxOptions): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const name = outboxDbName(opts?.cachePrefix);
  await new Promise<void>((resolve, reject) => {
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error("Failed to delete offline outbox database."));
      req.onblocked = () => reject(new Error("Offline outbox database deletion was blocked."));
    } catch (err) {
      reject(err);
    }
  });
  notifyOutboxChanged();
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const text = await res.clone().text();
    if (!text) return `Server error (${res.status})`;
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
      if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
    } catch {
      // ignore non-json
    }
    return text.slice(0, 200);
  } catch {
    return `Server error (${res.status})`;
  }
}

async function updateMutationRecord(
  id: number,
  patch: Partial<QueuedMutation>,
  cachePrefix?: string,
): Promise<void> {
  const db = await openOutboxDb(cachePrefix);
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const existing = (await idbReq(store.get(id))) as QueuedMutation | undefined;
    if (!existing) return;
    Object.assign(existing, patch);
    await idbReq(store.put(existing));
    await txDone(tx);
  } finally {
    db.close();
  }
}

async function deleteMutationRecord(id: number, cachePrefix?: string): Promise<void> {
  const db = await openOutboxDb(cachePrefix);
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    await idbReq(tx.objectStore(STORE_NAME).delete(id));
    await txDone(tx);
  } finally {
    db.close();
  }
}

function isAuthRedirectOrHtml(res: Response): boolean {
  if (res.redirected || res.type === "opaqueredirect") return true;
  if (res.status >= 300 && res.status < 400) return true;
  const ct = (res.headers.get("Content-Type") || "").toLowerCase();
  if (res.ok && ct.includes("text/html")) return true;
  return false;
}

async function runFlushUnlocked(opts?: FlushOutboxOptions): Promise<FlushOutboxResult> {
  const fetcher = opts?.fetchImpl ?? fetch;
  const items = await listOfflineMutations(opts);
  if (items.length === 0) {
    return { synced: 0, failed: 0, remaining: 0, authFailed: false, skippedLocked: false };
  }
  const currentOwner = opts?.owner ?? (await readCurrentOfflineOwner(opts?.cachePrefix));
  let synced = 0;
  let failed = 0;
  let authFailed = false;
  const blockedEntityKeys = new Set<string>();
  let unkeyedBlocked = false;

  for (const snapshot of items) {
    const item = await getMutationRecord(snapshot.id, opts?.cachePrefix);
    if (!item) continue;
    if (item.status === "failed") {
      if (item.entityKey) blockedEntityKeys.add(item.entityKey);
      else unkeyedBlocked = true;
      continue;
    }
    if (item.entityKey ? blockedEntityKeys.has(item.entityKey) : unkeyedBlocked) {
      continue;
    }
    if (item.owner && currentOwner && item.owner !== currentOwner) {
      authFailed = true;
      break;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      break;
    }

    const headers: Record<string, string> = {
      [OFFLINE_IDEMPOTENCY_HEADER]: item.idempotencyKey,
    };
    let body: string | undefined;
    if (item.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(item.body);
    }
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(FLUSH_FETCH_TIMEOUT_MS)
        : undefined;

    let res: Response;
    try {
      res = await fetcher(item.url, {
        method: item.method,
        credentials: "same-origin",
        redirect: "manual",
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      await updateMutationRecord(
        item.id,
        { attempts: item.attempts + 1, lastError: msg },
        opts?.cachePrefix,
      ).catch(() => undefined);
      break;
    }

    if (res.status === 401 || isAuthRedirectOrHtml(res)) {
      authFailed = true;
      break;
    }

    if (res.ok) {
      await deleteMutationRecord(item.id, opts?.cachePrefix);
      synced += 1;
      notifyOutboxChanged();
      continue;
    }

    const errMsg = await readErrorMessage(res);
    const isInProgressConflict =
      res.status === 409 && res.headers.get(OFFLINE_IDEMPOTENCY_IN_PROGRESS_HEADER) === "true";
    if (res.status >= 500 || res.status === 408 || res.status === 429 || isInProgressConflict) {
      await updateMutationRecord(
        item.id,
        { attempts: item.attempts + 1, lastError: errMsg },
        opts?.cachePrefix,
      ).catch(() => undefined);
      notifyOutboxChanged();
      break;
    }

    await updateMutationRecord(
      item.id,
      { attempts: item.attempts + 1, status: "failed", lastError: errMsg },
      opts?.cachePrefix,
    );
    failed += 1;
    if (item.entityKey) {
      blockedEntityKeys.add(item.entityKey);
    } else {
      unkeyedBlocked = true;
    }
    notifyOutboxChanged();
  }

  const remaining = (await listOfflineMutations(opts)).length;
  return { synced, failed, remaining, authFailed, skippedLocked: false };
}

export async function flushOfflineOutbox(opts?: FlushOutboxOptions): Promise<FlushOutboxResult> {
  if (!isOfflineOutboxSupported()) {
    return { synced: 0, failed: 0, remaining: 0, authFailed: false, skippedLocked: false };
  }
  const lockKey = outboxLockName(opts?.cachePrefix);
  const existing = activeFlushes.get(lockKey);
  if (existing) return existing;

  const runFlush = (async () => {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (locks && typeof locks.request === "function") {
      return locks.request(lockKey, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          const remaining = (await listOfflineMutations(opts)).length;
          return { synced: 0, failed: 0, remaining, authFailed: false, skippedLocked: true };
        }
        return runFlushUnlocked(opts);
      });
    }
    return runFlushUnlocked(opts);
  })();

  activeFlushes.set(lockKey, runFlush);
  try {
    return await runFlush;
  } finally {
    if (activeFlushes.get(lockKey) === runFlush) {
      activeFlushes.delete(lockKey);
    }
  }
}

export function subscribeOfflineOutbox(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(OFFLINE_OUTBOX_EVENT, listener);
  return () => window.removeEventListener(OFFLINE_OUTBOX_EVENT, listener);
}
