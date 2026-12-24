export const OFFLINE_IDEMPOTENCY_HEADER = "X-Idempotency-Key";
export const OFFLINE_IDEMPOTENCY_IN_PROGRESS_HEADER = "X-Rikin-Idempotent-In-Progress";
export const OFFLINE_OUTBOX_EVENT = "rikin:offline-outbox-change";
export const DEFAULT_OUTBOX_CACHE_PREFIX = "rikin-offline";

export type OfflineMutationMethod = "POST" | "PUT" | "PATCH" | "DELETE";
export type OfflineMutationStatus = "pending" | "failed" | "conflict";

export interface ConflictFieldDiff {
  field: string;
  base?: unknown;
  client?: unknown;
  server?: unknown;
}

export interface MutationConflictData {
  latest_ticket?: Record<string, unknown>;
  conflicting_fields?: ConflictFieldDiff[];
}

export interface QueuedPhotoMeta {
  category: string;
  caption?: string;
  asset_id?: string | null;
  width?: number;
  height?: number;
  mime_type?: string;
  preview_data_url?: string;
  occurred_at?: string;
}

export interface QueuedMutation {
  id: number;
  idempotencyKey: string;
  method: OfflineMutationMethod;
  url: string;
  body?: unknown;
  photoBlobId?: string;
  photoMeta?: QueuedPhotoMeta;
  entityKey?: string;
  label?: string;
  owner?: string;
  createdAt: number;
  attempts: number;
  status: OfflineMutationStatus;
  lastError?: string;
  conflictData?: MutationConflictData;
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

export interface EnqueuePhotoMutationInput {
  url: string;
  blob: Blob;
  photoMeta: QueuedPhotoMeta;
  entityKey?: string;
  label?: string;
  idempotencyKey?: string;
  owner?: string;
}

export interface OfflinePaymentAllocationItem {
  invoice_id: string;
  amount_cents: number;
}

export interface OfflineTicketPaymentPayload {
  invoice_id?: string | null;
  allocation_mode?: "single" | "all_unpaid" | "custom";
  allocations?: OfflinePaymentAllocationItem[];
  method: "cash" | "check";
  amount_cents: number;
  tendered_cents?: number | null;
  change_due_cents?: number | null;
  check_number?: string | null;
  notes?: string | null;
  idempotency_key: string;
}

export interface EnqueueOfflinePaymentInput {
  ticketId: string;
  invoiceId?: string | null;
  allocationMode?: "single" | "all_unpaid" | "custom";
  allocations?: OfflinePaymentAllocationItem[];
  method: "cash" | "check";
  amount_cents: number;
  tendered_cents?: number | null;
  change_due_cents?: number | null;
  check_number?: string | null;
  notes?: string | null;
  checkPhotoBlob?: Blob | null;
  checkPhotoPreviewDataUrl?: string | null;
  idempotencyKey?: string;
  label?: string;
  owner?: string;
}

export interface PendingOfflineTicketPayment {
  mutationId: number;
  idempotencyKey: string;
  ticket_id: string;
  invoice_id: string | null;
  allocation_mode?: "single" | "all_unpaid" | "custom";
  allocations?: OfflinePaymentAllocationItem[];
  method: "cash" | "check";
  amount_cents: number;
  tendered_cents: number | null;
  change_due_cents: number | null;
  check_number: string | null;
  check_photo_url: string | null;
  notes: string | null;
  createdAt: number;
  queueStatus: OfflineMutationStatus;
  lastError?: string;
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
  conflicts: number;
  remaining: number;
  authFailed: boolean;
  skippedLocked: boolean;
}

const STORE_NAME = "mutations";
const PHOTO_STORE_NAME = "photo_blobs";
const DB_VERSION = 2;
const DEFAULT_MAX_QUEUED = 100;
const FLUSH_FETCH_TIMEOUT_MS = 25_000;
const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]{8,128}$/;
const activeFlushes = new Map<string, Promise<FlushOutboxResult>>();

// Track recently sent local mutation IDs so SSE echoes of our own writes are skipped
const recentLocalMutationIds = new Map<string, number>();

export function recordLocalMutationId(mutationId: string | null | undefined): void {
  if (!mutationId) return;
  const now = Date.now();
  recentLocalMutationIds.set(mutationId, now);
  if (recentLocalMutationIds.size > 200) {
    for (const [k, ts] of recentLocalMutationIds.entries()) {
      if (now - ts > 120_000) recentLocalMutationIds.delete(k);
    }
  }
}

export function isRecentLocalMutationId(mutationId: string | null | undefined): boolean {
  if (!mutationId) return false;
  const ts = recentLocalMutationIds.get(mutationId);
  if (!ts) return false;
  if (Date.now() - ts > 120_000) {
    recentLocalMutationIds.delete(mutationId);
    return false;
  }
  return true;
}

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
      if (!db.objectStoreNames.contains(PHOTO_STORE_NAME)) {
        db.createObjectStore(PHOTO_STORE_NAME, { keyPath: "id" });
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

/**
 * Store a compressed photo as a binary Blob inside IndexedDB `photo_blobs` and enqueue
 * an individual multipart upload mutation (never stores base64 strings in localStorage).
 */
export async function enqueueOfflinePhotoMutation(
  input: EnqueuePhotoMutationInput,
  opts?: OutboxOptions,
): Promise<QueuedMutation> {
  if (!isOfflineOutboxSupported()) {
    throw new Error("Offline storage (IndexedDB) is unavailable in this browser.");
  }
  const url = normalizeMutationUrl(input.url);
  const maxQueued = opts?.maxQueued ?? DEFAULT_MAX_QUEUED;
  const key = (input.idempotencyKey?.trim() || generateIdempotencyKey()).trim();
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    throw new Error("Invalid idempotencyKey format.");
  }
  const owner = input.owner ?? (await readCurrentOfflineOwner(opts?.cachePrefix));
  const photoBlobId = `photo-blob-${key}`;
  const db = await openOutboxDb(opts?.cachePrefix);
  try {
    const tx = db.transaction([STORE_NAME, PHOTO_STORE_NAME], "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const photoStore = tx.objectStore(PHOTO_STORE_NAME);
    const existingCount = await idbReq(store.count());
    if (existingCount >= maxQueued) {
      tx.abort();
      throw new Error(`Offline queue is full (${maxQueued} pending changes). Reconnect to sync first.`);
    }
    await idbReq(
      photoStore.put({
        id: photoBlobId,
        blob: input.blob,
        mimeType: input.blob.type || input.photoMeta.mime_type || "image/webp",
        createdAt: Date.now(),
      }),
    );
    const record: Omit<QueuedMutation, "id"> = {
      idempotencyKey: key,
      method: "POST",
      url,
      photoBlobId,
      photoMeta: {
        ...input.photoMeta,
        occurred_at: input.photoMeta.occurred_at || new Date().toISOString(),
      },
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

/**
 * Enqueues an offline Cash or Check payment (with optional compressed Check photo Blob
 * stored in IndexedDB `photo_blobs`) so reconnect flushes both atomically via idempotency_key.
 */
export async function enqueueOfflinePaymentMutation(
  input: EnqueueOfflinePaymentInput,
  opts?: OutboxOptions,
): Promise<QueuedMutation> {
  if (!isOfflineOutboxSupported()) {
    throw new Error("Offline storage (IndexedDB) is unavailable in this browser.");
  }
  const url = normalizeMutationUrl(`/api/tickets/${encodeURIComponent(input.ticketId)}/payments/offline`);
  const maxQueued = opts?.maxQueued ?? DEFAULT_MAX_QUEUED;
  const key = (input.idempotencyKey?.trim() || generateIdempotencyKey()).trim();
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    throw new Error("Invalid idempotencyKey format.");
  }
  const owner = input.owner ?? (await readCurrentOfflineOwner(opts?.cachePrefix));
  const payload: OfflineTicketPaymentPayload = {
    ...(input.invoiceId ? { invoice_id: input.invoiceId } : {}),
    ...(input.allocationMode ? { allocation_mode: input.allocationMode } : {}),
    ...(input.allocations && input.allocations.length > 0 ? { allocations: input.allocations } : {}),
    method: input.method,
    amount_cents: Math.round(input.amount_cents),
    tendered_cents: input.tendered_cents ?? null,
    change_due_cents: input.change_due_cents ?? null,
    check_number: input.check_number?.trim() || null,
    notes: input.notes?.trim() || null,
    idempotency_key: key,
  };
  const hasPhoto = Boolean(input.checkPhotoBlob);
  const photoBlobId = hasPhoto ? `check-blob-${key}` : undefined;

  const db = await openOutboxDb(opts?.cachePrefix);
  try {
    const tx = db.transaction([STORE_NAME, PHOTO_STORE_NAME], "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const existingCount = await idbReq(store.count());
    if (existingCount >= maxQueued) {
      tx.abort();
      throw new Error(`Offline queue is full (${maxQueued} pending changes). Reconnect to sync first.`);
    }
    if (hasPhoto && input.checkPhotoBlob && photoBlobId) {
      await idbReq(
        tx.objectStore(PHOTO_STORE_NAME).put({
          id: photoBlobId,
          blob: input.checkPhotoBlob,
          mimeType: input.checkPhotoBlob.type || "image/jpeg",
          createdAt: Date.now(),
        }),
      );
    }
    const record: Omit<QueuedMutation, "id"> = {
      idempotencyKey: key,
      method: "POST",
      url,
      body: payload,
      ...(photoBlobId ? { photoBlobId } : {}),
      ...(input.checkPhotoPreviewDataUrl
        ? {
            photoMeta: {
              category: "check_payment",
              preview_data_url: input.checkPhotoPreviewDataUrl,
              mime_type: input.checkPhotoBlob?.type || "image/jpeg",
              occurred_at: new Date().toISOString(),
            },
          }
        : {}),
      entityKey: `ticket:${input.ticketId}`,
      label:
        input.label ||
        `${input.method === "cash" ? "Cash" : "Check"} payment ($${(payload.amount_cents / 100).toFixed(2)})`,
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

export async function listPendingTicketPayments(
  ticketId: string,
  opts?: OutboxOptions,
): Promise<PendingOfflineTicketPayment[]> {
  const all = await listOfflineMutations(opts);
  const targetUrl = `/api/tickets/${encodeURIComponent(ticketId)}/payments/offline`;
  const results: PendingOfflineTicketPayment[] = [];
  for (const m of all) {
    if (m.url !== targetUrl || !m.body || typeof m.body !== "object") continue;
    const b = m.body as Partial<OfflineTicketPaymentPayload>;
    if (b.method !== "cash" && b.method !== "check") continue;
    results.push({
      mutationId: m.id,
      idempotencyKey: m.idempotencyKey,
      ticket_id: ticketId,
      invoice_id: b.invoice_id ?? null,
      allocation_mode: b.allocation_mode,
      allocations: Array.isArray(b.allocations) ? b.allocations : undefined,
      method: b.method,
      amount_cents: Number(b.amount_cents || 0),
      tendered_cents: b.tendered_cents ?? null,
      change_due_cents: b.change_due_cents ?? null,
      check_number: b.check_number ?? null,
      check_photo_url: m.photoMeta?.preview_data_url || null,
      notes: b.notes ?? null,
      createdAt: m.createdAt,
      queueStatus: m.status,
      lastError: m.lastError,
    });
  }
  return results;
}

async function getPhotoBlobRecord(
  photoBlobId: string,
  cachePrefix?: string,
): Promise<{ id: string; blob: Blob; mimeType?: string } | undefined> {
  if (typeof indexedDB === "undefined") return undefined;
  const db = await openOutboxDb(cachePrefix);
  try {
    const tx = db.transaction(PHOTO_STORE_NAME, "readonly");
    return (await idbReq(tx.objectStore(PHOTO_STORE_NAME).get(photoBlobId))) as
      | { id: string; blob: Blob; mimeType?: string }
      | undefined;
  } catch {
    return undefined;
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
      delete existing.conflictData;
      await idbReq(store.put(existing));
    }
    await txDone(tx);
    notifyOutboxChanged();
  } finally {
    db.close();
  }
}

export async function updateOfflineMutationPayload(
  id: number,
  nextBody: unknown,
  opts?: OutboxOptions,
): Promise<void> {
  if (!isOfflineOutboxSupported()) return;
  const db = await openOutboxDb(opts?.cachePrefix);
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const existing = (await idbReq(store.get(id))) as QueuedMutation | undefined;
    if (existing) {
      existing.body = nextBody;
      existing.status = "pending";
      delete existing.lastError;
      delete existing.conflictData;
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
    const tx = db.transaction([STORE_NAME, PHOTO_STORE_NAME], "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const existing = (await idbReq(store.get(id))) as QueuedMutation | undefined;
    await idbReq(store.delete(id));
    if (existing?.photoBlobId) {
      await idbReq(tx.objectStore(PHOTO_STORE_NAME).delete(existing.photoBlobId));
    }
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

async function readErrorPayload(res: Response): Promise<{ message: string; json?: Record<string, unknown> }> {
  try {
    const text = await res.clone().text();
    if (!text) return { message: `Server error (${res.status})` };
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const msg =
        (typeof parsed.error === "string" && parsed.error.trim()) ||
        (typeof parsed.message === "string" && parsed.message.trim()) ||
        `Server error (${res.status})`;
      return { message: msg, json: parsed };
    } catch {
      return { message: text.slice(0, 200) };
    }
  } catch {
    return { message: `Server error (${res.status})` };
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

async function deleteMutationAndBlobRecord(
  id: number,
  photoBlobId: string | undefined,
  cachePrefix?: string,
): Promise<void> {
  const db = await openOutboxDb(cachePrefix);
  try {
    const tx = db.transaction([STORE_NAME, PHOTO_STORE_NAME], "readwrite");
    await idbReq(tx.objectStore(STORE_NAME).delete(id));
    if (photoBlobId) {
      await idbReq(tx.objectStore(PHOTO_STORE_NAME).delete(photoBlobId));
    }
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
    return { synced: 0, failed: 0, conflicts: 0, remaining: 0, authFailed: false, skippedLocked: false };
  }
  const currentOwner = opts?.owner ?? (await readCurrentOfflineOwner(opts?.cachePrefix));
  let synced = 0;
  let failed = 0;
  let conflicts = 0;
  let authFailed = false;
  const blockedEntityKeys = new Set<string>();
  let unkeyedBlocked = false;

  for (const snapshot of items) {
    const item = await getMutationRecord(snapshot.id, opts?.cachePrefix);
    if (!item) continue;
    if (item.status === "failed" || item.status === "conflict") {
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
      "X-Mutation-Id": item.idempotencyKey,
      "X-Requested-With": "RikinSPA",
    };
    let reqBody: BodyInit | undefined;

    if (item.photoBlobId) {
      const blobRecord = await getPhotoBlobRecord(item.photoBlobId, opts?.cachePrefix);
      if (!blobRecord?.blob) {
        await updateMutationRecord(
          item.id,
          { status: "failed", lastError: "Queued photo binary blob missing from local storage." },
          opts?.cachePrefix,
        );
        failed += 1;
        notifyOutboxChanged();
        continue;
      }
      const form = new FormData();
      const rawMime = blobRecord.mimeType || blobRecord.blob.type || "image/jpeg";
      const ext = rawMime.includes("png") ? "png" : rawMime.includes("webp") ? "webp" : "jpg";
      if (item.url.includes("/payments/offline") && item.body && typeof item.body === "object") {
        const pay = item.body as Record<string, unknown>;
        form.append("file", blobRecord.blob, `check-photo-${item.id}.${ext}`);
        for (const [k, v] of Object.entries(pay)) {
          if (v === null || v === undefined) continue;
          if (Array.isArray(v) || typeof v === "object") {
            form.append(k, JSON.stringify(v));
          } else if (String(v) !== "") {
            form.append(k, String(v));
          }
        }
        if (!pay.idempotency_key) {
          form.append("idempotency_key", item.idempotencyKey);
        }
      } else {
        form.append("file", blobRecord.blob, `field-photo-${item.id}.${ext}`);
        form.append("category", item.photoMeta?.category || "before");
        if (item.photoMeta?.caption) form.append("caption", item.photoMeta.caption);
        if (item.photoMeta?.asset_id) form.append("asset_id", item.photoMeta.asset_id);
        if (item.photoMeta?.width) form.append("width", String(item.photoMeta.width));
        if (item.photoMeta?.height) form.append("height", String(item.photoMeta.height));
        form.append("client_mutation_id", item.idempotencyKey);
        form.append("occurred_at", item.photoMeta?.occurred_at || new Date(item.createdAt).toISOString());
      }
      reqBody = form;
    } else if (item.body !== undefined) {
      headers["Content-Type"] = "application/json";
      reqBody = JSON.stringify(item.body);
    }

    recordLocalMutationId(item.idempotencyKey);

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
        ...(reqBody !== undefined ? { body: reqBody } : {}),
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
      await deleteMutationAndBlobRecord(item.id, item.photoBlobId, opts?.cachePrefix);
      synced += 1;
      notifyOutboxChanged();
      continue;
    }

    const { message: errMsg, json: errJson } = await readErrorPayload(res);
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

    if (res.status === 409) {
      await updateMutationRecord(
        item.id,
        {
          attempts: item.attempts + 1,
          status: "conflict",
          lastError: errMsg,
          conflictData: {
            latest_ticket:
              errJson?.latest_ticket && typeof errJson.latest_ticket === "object"
                ? (errJson.latest_ticket as Record<string, unknown>)
                : undefined,
            conflicting_fields: Array.isArray(errJson?.conflicting_fields)
              ? (errJson.conflicting_fields as ConflictFieldDiff[])
              : [],
          },
        },
        opts?.cachePrefix,
      );
      conflicts += 1;
      if (item.entityKey) blockedEntityKeys.add(item.entityKey);
      else unkeyedBlocked = true;
      notifyOutboxChanged();
      continue;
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
  return { synced, failed, conflicts, remaining, authFailed, skippedLocked: false };
}

export async function flushOfflineOutbox(opts?: FlushOutboxOptions): Promise<FlushOutboxResult> {
  if (!isOfflineOutboxSupported()) {
    return { synced: 0, failed: 0, conflicts: 0, remaining: 0, authFailed: false, skippedLocked: false };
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
          return { synced: 0, failed: 0, conflicts: 0, remaining, authFailed: false, skippedLocked: true };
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
