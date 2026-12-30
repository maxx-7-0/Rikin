import {
  clearOfflineOutbox,
  discardOfflineMutation,
  enqueueOfflineMutation,
  enqueueOfflinePhotoMutation,
  flushOfflineOutbox,
  isOfflineOutboxSupported,
  isRecentLocalMutationId,
  listOfflineMutations,
  OFFLINE_OUTBOX_EVENT,
  recordLocalMutationId,
  retryOfflineMutation,
  subscribeOfflineOutbox,
  updateOfflineMutationPayload,
  type ConflictFieldDiff,
  type EnqueueMutationInput,
  type EnqueuePhotoMutationInput,
  type FlushOutboxResult,
  type MutationConflictData,
  type QueuedMutation,
} from "./lib/offline-outbox";
import type {
  CustomerLookup,
  EntityTagBadge,
  Job,
  JobStatus,
  Material,
  PartsBox,
  QuoteRecord,
  TechnicianLookup,
} from "./types";

export {
  clearOfflineOutbox,
  discardOfflineMutation,
  enqueueOfflineMutation,
  enqueueOfflinePhotoMutation,
  flushOfflineOutbox,
  isOfflineOutboxSupported,
  isRecentLocalMutationId,
  listOfflineMutations,
  OFFLINE_OUTBOX_EVENT,
  recordLocalMutationId,
  retryOfflineMutation,
  subscribeOfflineOutbox,
  updateOfflineMutationPayload,
  type ConflictFieldDiff,
  type EnqueueMutationInput,
  type EnqueuePhotoMutationInput,
  type FlushOutboxResult,
  type MutationConflictData,
  type QueuedMutation,
};

export const OFFLINE_DATA_EVENT = "rikin:offline-data";
export const LIVE_DATA_EVENT = "rikin:live-data";
export const OFFLINE_STORAGE_CHANGE_EVENT = "rikin:offline-storage-change";
export const OFFLINE_SYNC_COMPLETE_EVENT = "rikin:offline-sync-complete";

const BACKOFF_DELAYS_MS = [500, 1500, 3500];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomMutationUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Flush the IndexedDB offline mutation outbox sequentially with:
 * - Persistent UUID `X-Mutation-Id` & `X-Idempotency-Key` headers (matched by backend `processed_mutations`)
 * - Session cookie (`credentials: "include"`) + CSRF header (`X-Requested-With`) + optional Bearer token
 * - Exponential backoff retry on transient network / 5xx failures
 */
export async function flushOutboxWithBackoff(options?: {
  getToken?: () => string | null;
  onAuthExpired?: () => void | Promise<void>;
}): Promise<FlushOutboxResult> {
  const idempotentFetch: typeof fetch = async (input, init) => {
    const baseHeaders = new Headers(init?.headers || {});
    baseHeaders.set("X-Requested-With", "Rikin");
    const mutationId = baseHeaders.get("X-Idempotency-Key") || baseHeaders.get("X-Mutation-Id") || randomMutationUuid();
    baseHeaders.set("X-Idempotency-Key", mutationId);
    baseHeaders.set("X-Mutation-Id", mutationId);
    const token = options?.getToken?.();
    if (token && !baseHeaders.has("Authorization")) {
      baseHeaders.set("Authorization", `Bearer ${token}`);
    }

    let lastResponse: Response | null = null;
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= BACKOFF_DELAYS_MS.length; attempt++) {
      try {
        const res = await fetch(input, {
          ...init,
          headers: baseHeaders,
          credentials: "include",
        });
        if (res.status < 500 || attempt === BACKOFF_DELAYS_MS.length) {
          return res;
        }
        lastResponse = res;
      } catch (err) {
        lastError = err;
        if (attempt === BACKOFF_DELAYS_MS.length) throw err;
      }
      await sleep(BACKOFF_DELAYS_MS[attempt]);
    }
    if (lastResponse) return lastResponse;
    throw lastError instanceof Error ? lastError : new Error("Offline sync retry exhausted");
  };

  const result = await flushOfflineOutbox({ fetchImpl: idempotentFetch });
  if (result.authFailed && options?.onAuthExpired) {
    await options.onAuthExpired();
  }
  return result;
}

export function announceOfflineSyncResult(result: FlushOutboxResult): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(OFFLINE_SYNC_COMPLETE_EVENT, { detail: result }));
  }
}

const DATA_CACHE = "rikin-data-v1";
const DISABLED_CACHE = "rikin-data-disabled-v1";
let savedDataActive = false;

export const OFFLINE_DEVICE_OVERRIDE_KEY = "rikin_offline_storage_override_v1";
export type OfflineStorageOverrideMode = "auto" | "on" | "off";
export type PersistenceStatus = "granted" | "standard" | "unsupported";

const SENSITIVE_OFFLINE_BLOCKED_PREFIXES = [
  "/api/admin",
  "/api/settings",
  "/api/vault",
  "/api/stripe",
  "/api/payments",
  "/api/payment-methods",
  "/api/invoices",
  "/api/billing",
  "/api/webhooks",
  "/api/terminal",
  "/api/audit-log",
  "/api/auth/",
];

const SENSITIVE_OFFLINE_PAYMENT_RE =
  /^\/api\/(?:tickets|jobs|invoices)\/[^/]+\/(?:payments|payment-attempts|terminal|checkout|refund|void|pay)(?:\/|$)/i;

const CACHE_COST_REDACTED_KEYS = new Set<string>([
  "unit_cost",
  "unit_cost_snapshot",
  "markup_pct",
  "extended_cost",
  "distributor_invoice_number",
  "vendor_invoice_number",
  "vendor_bill_total",
  "supplier_bill_total",
  "supplier_cost",
  "margin",
  "margin_dollars",
  "margin_percent",
  "labor_cost",
  "parts_cost",
  "total_cost",
  "resolved_unit_cost",
  "line_cost",
  "avg_unit_cost",
  "inventory_value",
  "cost_source",
  "credit_amount",
]);

export function isSensitiveOfflineBlockedPath(pathname: string): boolean {
  const lower = (pathname || "").toLowerCase();
  if (
    SENSITIVE_OFFLINE_BLOCKED_PREFIXES.some(
      (prefix) => lower === prefix || lower.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
    )
  ) {
    return true;
  }
  return SENSITIVE_OFFLINE_PAYMENT_RE.test(lower);
}

export function stripCostFieldsForCache<T>(value: T, depth = 0): T {
  if (depth > 8 || value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripCostFieldsForCache(item, depth + 1)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (CACHE_COST_REDACTED_KEYS.has(k)) continue;
    out[k] = stripCostFieldsForCache(v, depth + 1);
  }
  return out as T;
}

export function getOfflineStorageOverride(
  storage?: Pick<Storage, "getItem"> | null,
): OfflineStorageOverrideMode {
  try {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    const raw = target?.getItem(OFFLINE_DEVICE_OVERRIDE_KEY);
    if (raw === "on" || raw === "off" || raw === "auto") return raw;
  } catch {
    // ignore storage read errors
  }
  return "auto";
}

export function setOfflineStorageOverride(
  mode: OfflineStorageOverrideMode,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): OfflineStorageOverrideMode {
  try {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (mode === "auto") {
      target?.removeItem(OFFLINE_DEVICE_OVERRIDE_KEY);
    } else {
      target?.setItem(OFFLINE_DEVICE_OVERRIDE_KEY, mode);
    }
  } catch {
    // ignore storage write errors
  }
  return mode;
}

export function resetOfflineStorageOverride(
  storage?: Pick<Storage, "removeItem"> | null,
): void {
  try {
    const target = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    target?.removeItem(OFFLINE_DEVICE_OVERRIDE_KEY);
  } catch {
    // ignore storage write errors
  }
}

export function resolveEffectiveOfflineStorage(
  roleDefault: boolean,
  overrideMode: OfflineStorageOverrideMode,
): boolean {
  if (overrideMode === "on") return true;
  if (overrideMode === "off") return false;
  return Boolean(roleDefault);
}

export function shouldShowOfflineDisabledBanner(params: {
  roleDefault: boolean;
  offlineStorageEnabled: boolean;
  isFieldRoute: boolean;
}): boolean {
  if (params.offlineStorageEnabled) return false;
  return Boolean(params.roleDefault || params.isFieldRoute);
}

export function isNonStandaloneIosSafari(
  userAgent?: string,
  isStandalone?: boolean,
): boolean {
  const ua =
    userAgent !== undefined
      ? userAgent
      : typeof navigator !== "undefined"
        ? navigator.userAgent || ""
        : "";
  if (!ua) return false;
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua);
  if (!isIos || !isSafari) return false;
  if (isStandalone !== undefined) return !isStandalone;
  if (typeof window === "undefined") return true;
  const mediaStandalone =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  const navStandalone = (window.navigator as unknown as { standalone?: boolean }).standalone === true;
  return !mediaStandalone && !navStandalone;
}

export async function queryPersistentStorage(): Promise<PersistenceStatus> {
  if (typeof navigator === "undefined" || !navigator.storage || typeof navigator.storage.persisted !== "function") {
    return "unsupported";
  }
  try {
    const granted = await navigator.storage.persisted();
    return granted ? "granted" : "standard";
  } catch {
    return "standard";
  }
}

export async function requestPersistentStorage(): Promise<PersistenceStatus> {
  if (typeof navigator === "undefined" || !navigator.storage || typeof navigator.storage.persist !== "function") {
    return "unsupported";
  }
  try {
    const granted = await navigator.storage.persist();
    return granted ? "granted" : "standard";
  } catch {
    return "standard";
  }
}

export function evaluateLogoutQueueAction(pendingCount: number): "proceed" | "confirm_modal" {
  return pendingCount > 0 ? "confirm_modal" : "proceed";
}

export function canCompleteSyncFirstLogout(result: {
  isOnline: boolean;
  authFailed?: boolean;
  remainingPending: number;
  failedCount: number;
  conflictCount: number;
}): boolean {
  return (
    Boolean(result.isOnline) &&
    !result.authFailed &&
    result.remainingPending === 0 &&
    result.failedCount === 0 &&
    result.conflictCount === 0
  );
}

export function isOfflineDataRequest(method: string, path: string): boolean {
  if (method.toUpperCase() !== "GET") return false;
  const pathname = new URL(path, "https://rikin.local").pathname;
  if (isSensitiveOfflineBlockedPath(pathname)) return false;
  return (
    pathname === "/api/schedule" ||
    pathname === "/api/dispatch" ||
    pathname === "/api/jobs" ||
    /^\/api\/jobs\/[^/]+$/.test(pathname) ||
    /^\/api\/tickets\/[^/]+$/.test(pathname) ||
    /^\/api\/jobs\/[^/]+\/photos$/.test(pathname) ||
    /^\/api\/jobs\/[^/]+\/messages$/.test(pathname) ||
    pathname === "/api/ticket-statuses" ||
    pathname === "/api/materials" ||
    pathname === "/api/inventory/stock" ||
    pathname === "/api/parts-orders" ||
    pathname === "/api/pricebook" ||
    pathname === "/api/quotes" ||
    /^\/api\/quotes\/[^/]+$/.test(pathname) ||
    pathname === "/api/parts-boxes" ||
    /^\/api\/parts-boxes\/[^/]+$/.test(pathname) ||
    pathname === "/api/part-units" ||
    pathname === "/api/inventory/locations" ||
    pathname === "/api/customers/all" ||
    pathname === "/api/technicians/all" ||
    pathname === "/api/quick-notes" ||
    pathname === "/api/timesheets" ||
    pathname === "/api/stats" ||
    pathname === "/api/customization/bootstrap"
  );
}

export function shouldRedirectToScheduleOffline(pathname: string, isOffline: boolean): boolean {
  if (!isOffline) return false;
  const clean = pathname.replace(/^\/+|\/+$/g, "");
  return clean === "" || clean === "dashboard";
}

export function isOfflineReadUnavailable(liveDataLoaded: boolean, isOfflineOrReadOnly: boolean): boolean {
  return !liveDataLoaded && isOfflineOrReadOnly;
}

export function selectSchedulePrefetchIds(
  jobs: ReadonlyArray<{ id: string; scheduled_date: string }>,
  today: string,
  maxCount = 20,
): string[] {
  if (maxCount <= 0) return [];
  const todayIds: string[] = [];
  const upcomingIds: string[] = [];
  const pastIds: string[] = [];
  const seen = new Set<string>();
  for (const job of jobs) {
    if (!job.id || seen.has(job.id)) continue;
    seen.add(job.id);
    if (job.scheduled_date === today) todayIds.push(job.id);
    else if (job.scheduled_date > today) upcomingIds.push(job.id);
    else pastIds.push(job.id);
  }
  return [...todayIds, ...upcomingIds, ...pastIds].slice(0, maxCount);
}

export function selectOfflinePrefetchIds(
  scheduleJobs: ReadonlyArray<{ id: string; scheduled_date: string }>,
  listJobs: ReadonlyArray<{ id: string; scheduled_date: string }>,
  today: string,
  maxCount = 30,
): string[] {
  if (maxCount <= 0) return [];
  const primary = selectSchedulePrefetchIds(scheduleJobs, today, maxCount);
  const seen = new Set<string>(primary);
  const combined = [...primary];
  for (const job of listJobs) {
    if (combined.length >= maxCount) break;
    if (!job.id || seen.has(job.id)) continue;
    seen.add(job.id);
    combined.push(job.id);
  }
  return combined;
}

export function applyOutboxToBoxes(
  boxes: ReadonlyArray<PartsBox>,
  mutations: ReadonlyArray<QueuedMutation>,
): PartsBox[] {
  if (mutations.length === 0 || boxes.length === 0) return boxes as PartsBox[];
  const boxMap = new Map<string, PartsBox>();
  for (const box of boxes) {
    boxMap.set(box.id, {
      ...box,
      items: box.items.map((it) => ({ ...it })),
    });
  }

  for (const m of mutations) {
    if (m.status === "failed") continue;
    const body = (m.body && typeof m.body === "object" ? m.body : {}) as Record<string, unknown>;

    if (m.method === "POST" && /^\/api\/parts-boxes\/([^/]+)\/tech-confirm$/.test(m.url)) {
      const boxId = m.url.split("/")[3];
      const box = boxMap.get(boxId);
      if (!box) continue;
      const incoming = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
      const incomingMap = new Map<string, { qty_used: number; qty_unused: number }>();
      for (const row of incoming) {
        if (typeof row.item_id === "string") {
          incomingMap.set(row.item_id, {
            qty_used: Number(row.qty_used ?? 0),
            qty_unused: Number(row.qty_unused ?? 0),
          });
        }
      }
      box.items = box.items.map((it) => {
        const upd = incomingMap.get(it.id);
        if (!upd) return it;
        const maxAvail = Math.max(0, Number(it.qty_packed) - Number(it.qty_returned || 0));
        const used = Math.min(maxAvail, Math.max(0, upd.qty_used));
        const unused = Math.max(0, maxAvail - used);
        const item_status =
          unused > 0 ? "awaiting_return" : used > 0 ? "used" : it.item_status;
        return {
          ...it,
          qty_used: used,
          qty_unused: unused,
          item_status,
        };
      });
      box.used_total = box.items.reduce((s, it) => s + Number(it.qty_used || 0), 0);
      box.awaiting_return_total = box.items.reduce(
        (s, it) => (it.item_status === "awaiting_return" ? s + Math.max(0, Number(it.qty_packed) - Number(it.qty_used) - Number(it.qty_returned)) : s),
        0,
      );
      box.unconfirmed_total = box.items.reduce(
        (s, it) => s + Math.max(0, Number(it.qty_packed) - Number(it.qty_used) - Number(it.qty_returned)),
        0,
      );
      box.status = box.awaiting_return_total === 0 && box.unconfirmed_total === 0 ? "closed" : "tech_confirmed";
    } else if (m.method === "POST" && /^\/api\/part-units\/([^/]+)\/use$/.test(m.url)) {
      const unitId = m.url.split("/")[3];
      for (const box of boxMap.values()) {
        let touched = false;
        box.items = box.items.map((it) => {
          if (it.part_unit_id !== unitId) return it;
          touched = true;
          return {
            ...it,
            qty_used: Number(it.qty_packed || 1),
            qty_unused: 0,
            item_status: "used",
            unit_status: "used",
          };
        });
        if (touched) {
          box.used_total = box.items.reduce((s, it) => s + Number(it.qty_used || 0), 0);
          box.awaiting_return_total = box.items.reduce(
            (s, it) => (it.item_status === "awaiting_return" ? s + Math.max(0, Number(it.qty_packed) - Number(it.qty_used) - Number(it.qty_returned)) : s),
            0,
          );
          box.unconfirmed_total = box.items.reduce(
            (s, it) => s + Math.max(0, Number(it.qty_packed) - Number(it.qty_used) - Number(it.qty_returned)),
            0,
          );
        }
      }
    }
  }

  return Array.from(boxMap.values());
}

export function applyOutboxToQuotes(
  quotes: ReadonlyArray<QuoteRecord>,
  mutations: ReadonlyArray<QueuedMutation>,
  lookups?: { customers?: ReadonlyArray<CustomerLookup> },
): QuoteRecord[] {
  const relevant = mutations.filter(
    (m) => m.status !== "failed" && (m.url === "/api/quotes" || /^\/api\/quotes\/[^/]+$/.test(m.url)),
  );
  if (relevant.length === 0) return quotes as QuoteRecord[];

  const list = quotes.map((q) => ({
    ...q,
    options: q.options.map((o) => ({ ...o, items: o.items.map((it) => ({ ...it })) })),
  }));

  for (const m of relevant) {
    const body = (m.body && typeof m.body === "object" ? m.body : {}) as Record<string, unknown>;
    const rawOpts = Array.isArray(body.options) ? (body.options as Array<Record<string, unknown>>) : [];
    const taxRate = typeof body.tax_rate === "number" ? body.tax_rate : 8.25;
    const custName =
      typeof body.customer_id === "string"
        ? lookups?.customers?.find((c) => c.id === body.customer_id)?.name
        : undefined;

    const mapOptions = (quoteId: string) =>
      rawOpts.map((opt, idx) => {
        const rawItems = Array.isArray(opt.items) ? (opt.items as Array<Record<string, unknown>>) : [];
        let subtotal = 0;
        let taxableSubtotal = 0;
        const items = rawItems.map((it, j) => {
          const qty = Number(it.quantity ?? 1);
          const price = Number(it.unit_price ?? 0);
          const total = Math.round(qty * price * 100) / 100;
          subtotal += total;
          if (it.taxable !== false) taxableSubtotal += total;
          return {
            id: `offline-qitem-${m.id}-${idx}-${j}`,
            option_id: `offline-qopt-${m.id}-${idx}`,
            pricebook_item_id: (it.pricebook_item_id as string | null) ?? null,
            material_id: (it.material_id as string | null) ?? null,
            part_unit_id: (it.part_unit_id as string | null) ?? null,
            description: String(it.description || "Item"),
            quantity: qty,
            unit_cost: Number(it.unit_cost ?? 0),
            unit_price: price,
            taxable: it.taxable === false ? 0 : 1,
            total,
          };
        });
        const taxAmount = Math.round(taxableSubtotal * (taxRate / 100) * 100) / 100;
        return {
          id: `offline-qopt-${m.id}-${idx}`,
          quote_id: quoteId,
          tier: ((opt.tier as string) || "good") as "good" | "better" | "best",
          name: String(opt.name || "Option"),
          summary: String(opt.summary || ""),
          recommended: opt.recommended ? 1 : 0,
          subtotal,
          tax_amount: taxAmount,
          total: Math.round((subtotal + taxAmount) * 100) / 100,
          items,
        };
      });

    if (m.method === "POST" && m.url === "/api/quotes") {
      const qid = `offline-quote-${m.id}`;
      list.unshift({
        id: qid,
        identifier: "QUO-PENDING",
        customer_id: String(body.customer_id || ""),
        customer_name: custName || "Customer (pending sync)",
        job_id: (body.job_id as string | null) ?? null,
        asset_id: (body.asset_id as string | null) ?? null,
        title: String(body.title || "Service Estimate"),
        status: "draft",
        approved_option_id: null,
        converted_job_id: null,
        converted_invoice_id: null,
        tax_rate: taxRate,
        notes: String(body.notes || ""),
        sent_at: "",
        approved_at: "",
        created_at: new Date(m.createdAt).toISOString(),
        options: mapOptions(qid),
      });
    } else if (m.method === "PUT" && /^\/api\/quotes\/([^/]+)$/.test(m.url)) {
      const targetId = m.url.split("/")[3];
      const idx = list.findIndex((q) => q.id === targetId);
      if (idx >= 0) {
        const cur = list[idx];
        list[idx] = {
          ...cur,
          title: typeof body.title === "string" ? body.title : cur.title,
          tax_rate: taxRate,
          notes: typeof body.notes === "string" ? body.notes : cur.notes,
          options: rawOpts.length > 0 ? mapOptions(targetId) : cur.options,
        };
      }
    }
  }

  return list;
}

/**
 * Apply queued IndexedDB offline mutations as an optimistic overlay on a job packet.
 * Because mutations are read from IndexedDB, edits remain visible even after closing
 * the job, force-quitting the app, or losing battery while still offline.
 */
export function applyOutboxToJob(
  job: Job,
  mutations: ReadonlyArray<QueuedMutation>,
  lookups?: {
    technicians?: ReadonlyArray<TechnicianLookup>;
    materials?: ReadonlyArray<Material>;
    tags?: ReadonlyArray<EntityTagBadge>;
  },
): Job {
  const boxIds = new Set((job.parts_boxes || []).map((b) => b.id));
  const unitIds = new Set(
    (job.parts_boxes || []).flatMap((b) => b.items.map((it) => it.part_unit_id).filter(Boolean) as string[]),
  );
  const relevant = mutations.filter((m) => {
    if (m.entityKey === `job:${job.id}`) return true;
    if (m.method === "POST" && m.url === `/api/entities/job/${job.id}/tags`) return true;
    if (m.method === "DELETE" && m.url.startsWith(`/api/entities/job/${job.id}/tags/`)) return true;
    if (m.method === "POST" && /^\/api\/parts-boxes\/([^/]+)\/tech-confirm$/.test(m.url)) {
      return boxIds.has(m.url.split("/")[3]);
    }
    if (m.method === "POST" && /^\/api\/part-units\/([^/]+)\/use$/.test(m.url)) {
      const bodyJobId =
        m.body && typeof m.body === "object" ? (m.body as Record<string, unknown>).job_id : null;
      return bodyJobId === job.id || unitIds.has(m.url.split("/")[3]);
    }
    return false;
  });
  if (relevant.length === 0) return job;

  let next: Job = {
    ...job,
    checklist: job.checklist ? job.checklist.map((item) => ({ ...item })) : [],
    job_notes: job.job_notes ? job.job_notes.map((n) => ({ ...n })) : [],
    job_materials: job.job_materials ? job.job_materials.map((jm) => ({ ...jm })) : [],
    photos: job.photos ? job.photos.map((p) => ({ ...p })) : [],
    parts_boxes: job.parts_boxes ? applyOutboxToBoxes(job.parts_boxes, relevant) : undefined,
    custom_fields: job.custom_fields ? { ...job.custom_fields } : {},
    tags: job.tags ? job.tags.map((t) => ({ ...t })) : [],
    timer_logs: job.timer_logs ? job.timer_logs.map((tl) => ({ ...tl })) : [],
  };

  for (const m of relevant) {
    // Stop overlaying once a mutation for this job failed so rejected changes don't look applied.
    if (m.status === "failed") break;
    const body = (m.body && typeof m.body === "object" ? m.body : {}) as Record<string, unknown>;
    if (m.method === "PUT" && m.url === `/api/jobs/${job.id}`) {
      if (typeof body.status === "string") {
        next.status = body.status as JobStatus;
      }
      if (typeof body.en_route_at === "string") next.en_route_at = body.en_route_at;
      if (typeof body.started_at === "string") next.started_at = body.started_at;
      if (typeof body.completed_at === "string") next.completed_at = body.completed_at;
      if (typeof body.completion_notes === "string") next.completion_notes = body.completion_notes;
      if (typeof body.warranty_claim_number === "string") next.warranty_claim_number = body.warranty_claim_number;
      if (typeof body.approval_number === "string") next.approval_number = body.approval_number;
      if (body.custom_fields && typeof body.custom_fields === "object" && !Array.isArray(body.custom_fields)) {
        next.custom_fields = {
          ...(next.custom_fields || {}),
          ...(body.custom_fields as Record<string, unknown>),
        };
      }
      if ("technician_id" in body) {
        const techId = typeof body.technician_id === "string" && body.technician_id ? body.technician_id : null;
        next.technician_id = techId;
        if (!techId) {
          next.technician_name = null;
          next.technician_color = null;
        } else {
          const found = lookups?.technicians?.find((t) => t.id === techId);
          if (found) {
            next.technician_name = found.name;
            next.technician_color = found.color;
          }
        }
      }
    } else if (m.method === "POST" && m.url === `/api/tickets/${job.id}/timer`) {
      const act = String(body.action || "").toLowerCase();
      const ts = typeof body.occurred_at === "string" && body.occurred_at ? body.occurred_at : new Date(m.createdAt).toISOString();
      const logs = next.timer_logs || [];
      if (act === "stop" || act === "pause") {
        const stopMs = Date.parse(ts);
        next.timer_logs = logs.map((tl) => {
          const isStart = String(tl.action || "start").toLowerCase() === "start";
          const isOpen = !String(tl.ended_at || tl.stopped_at || "").trim();
          if (!isStart || !isOpen) return tl;
          const startMs = Date.parse(tl.started_at || tl.occurred_at);
          const durSec =
            !Number.isNaN(startMs) && !Number.isNaN(stopMs)
              ? Math.max(0, Math.round((stopMs - startMs) / 1000))
              : 0;
          return {
            ...tl,
            ended_at: ts,
            stopped_at: ts,
            duration_seconds: durSec,
            duration_minutes: Math.round((durSec / 60) * 100) / 100,
            is_active: false,
          };
        });
      } else if (act === "start") {
        const hasOpen = logs.some(
          (tl) =>
            String(tl.action || "start").toLowerCase() === "start" &&
            !String(tl.ended_at || tl.stopped_at || "").trim(),
        );
        if (!hasOpen) {
          next.timer_logs = [
            {
              id: `offline-timer-${m.id}`,
              ticket_id: job.id,
              technician_id: (body.technician_id as string | null) ?? job.technician_id ?? null,
              action: "start",
              started_at: ts,
              ended_at: "",
              stopped_at: null,
              duration_seconds: 0,
              duration_minutes: 0,
              is_active: true,
              note: "",
              client_mutation_id: m.idempotencyKey || null,
              occurred_at: ts,
              synced_at: "",
            },
            ...logs,
          ];
        }
      }
    } else if (m.method === "POST" && m.url === `/api/entities/job/${job.id}/tags`) {
      const tagId = typeof body.tag_id === "string" ? body.tag_id : "";
      if (tagId && !(next.tags || []).some((t) => t.id === tagId)) {
        const found = lookups?.tags?.find((t) => t.id === tagId);
        if (found) {
          next.tags = [...(next.tags || []), { id: found.id, name: found.name, color: found.color }];
        }
      }
    } else if (m.method === "DELETE" && m.url.startsWith(`/api/entities/job/${job.id}/tags/`)) {
      const tagId = decodeURIComponent(m.url.slice(`/api/entities/job/${job.id}/tags/`.length));
      next.tags = (next.tags || []).filter((t) => t.id !== tagId);
    } else if (m.method === "POST" && (m.url === `/api/jobs/${job.id}/photos` || m.url === `/api/tickets/${job.id}/photos`)) {
      const dataUrl =
        (typeof body.data_url === "string" && body.data_url) ||
        m.photoMeta?.preview_data_url ||
        "";
      if (dataUrl || m.photoBlobId) {
        next.photos = [
          {
            id: `offline-photo-${m.id}`,
            job_id: job.id,
            asset_id: (body.asset_id as string | null) ?? m.photoMeta?.asset_id ?? job.asset_id,
            category: ((body.category as string) || m.photoMeta?.category || "before") as
              | "before"
              | "after"
              | "data_plate"
              | "damage",
            caption: typeof body.caption === "string" ? body.caption : m.photoMeta?.caption || "",
            mime_type: m.photoMeta?.mime_type || "image/webp",
            width: typeof body.width === "number" ? body.width : m.photoMeta?.width || 0,
            height: typeof body.height === "number" ? body.height : m.photoMeta?.height || 0,
            size_bytes: 0,
            created_at: new Date(m.createdAt).toISOString(),
            url: dataUrl,
            pending: true,
          },
          ...(next.photos || []),
        ];
      }
    } else if (m.method === "PUT" && m.url.startsWith("/api/checklist/")) {
      const itemId = m.url.slice("/api/checklist/".length);
      next.checklist = (next.checklist || []).map((item) => {
        if (item.id !== itemId) return item;
        const checked =
          body.checked !== undefined ? (body.checked ? 1 : 0) : item.checked ? 0 : 1;
        return { ...item, checked };
      });
    } else if (m.method === "POST" && m.url === `/api/jobs/${job.id}/checklist`) {
      const label = typeof body.label === "string" ? body.label : "";
      if (label) {
        const list = next.checklist || [];
        const maxOrder = list.reduce((max, it) => Math.max(max, it.sort_order || 0), 0);
        next.checklist = [
          ...list,
          {
            id: `offline-check-${m.id}`,
            job_id: job.id,
            label,
            checked: 0,
            sort_order: maxOrder + 1,
          },
        ];
      }
    } else if (m.method === "POST" && (m.url === `/api/jobs/${job.id}/notes` || m.url === `/api/tickets/${job.id}/notes`)) {
      const content = typeof body.content === "string" ? body.content : "";
      if (content) {
        next.job_notes = [
          {
            id: `offline-note-${m.id}`,
            job_id: job.id,
            content,
            created_at: new Date(m.createdAt).toISOString(),
            pending: true,
          },
          ...(next.job_notes || []),
        ];
      }
    } else if (m.method === "POST" && (m.url === `/api/jobs/${job.id}/signature` || m.url === `/api/tickets/${job.id}/signatures`)) {
      const signerName = typeof body.signer_name === "string" ? body.signer_name : "";
      const sigData = typeof body.signature_data === "string" ? body.signature_data : "";
      if (signerName && sigData) {
        next.signature = {
          id: `offline-sig-${m.id}`,
          job_id: job.id,
          signer_name: signerName,
          signature_data: sigData,
          mime_type: "image/png",
          signed_at: typeof body.signed_at === "string" ? body.signed_at : new Date(m.createdAt).toISOString(),
          pending: true,
        };
      }
    } else if (m.method === "POST" && (m.url === `/api/jobs/${job.id}/materials` || m.url === `/api/tickets/${job.id}/parts`)) {
      const matId = typeof body.material_id === "string" ? body.material_id : "";
      const qty = typeof body.quantity === "number" ? body.quantity : Number(body.quantity) || 1;
      if (matId) {
        const mat = lookups?.materials?.find((x) => x.id === matId);
        next.job_materials = [
          ...(next.job_materials || []),
          {
            id: `offline-mat-${m.id}`,
            job_id: job.id,
            material_id: matId,
            material_name: mat?.name ?? "Material (pending sync)",
            material_unit: mat?.unit ?? "ea",
            quantity: qty,
            retail_price_snapshot: mat?.retail_price ?? 0,
            unit_cost: mat?.unit_cost,
            pending: true,
          },
        ];
      }
    } else if (m.method === "POST" && /^\/api\/part-units\/([^/]+)\/use$/.test(m.url)) {
      const unitId = m.url.split("/")[3];
      const matchedBoxItem = (job.parts_boxes || [])
        .flatMap((b) => b.items)
        .find((it) => it.part_unit_id === unitId);
      const matId =
        matchedBoxItem?.material_id ||
        (typeof body.material_id === "string" ? body.material_id : "");
      if (matId && !(next.job_materials || []).some((jm) => jm.part_unit_id === unitId)) {
        const mat = lookups?.materials?.find((x) => x.id === matId);
        next.job_materials = [
          ...(next.job_materials || []),
          {
            id: `offline-unit-${m.id}`,
            job_id: job.id,
            material_id: matId,
            part_unit_id: unitId,
            unit_code: matchedBoxItem?.unit_code || (typeof body.unit_code === "string" ? body.unit_code : undefined),
            material_name: matchedBoxItem?.part_name || mat?.name || "Part Unit (pending sync)",
            material_part_number: matchedBoxItem?.part_number || mat?.part_number,
            material_unit: matchedBoxItem?.unit || mat?.unit || "ea",
            quantity: 1,
            unit_cost: matchedBoxItem?.unit_cost ?? mat?.unit_cost ?? 0,
          },
        ];
      }
    } else if (m.method === "POST" && /^\/api\/parts-boxes\/([^/]+)\/tech-confirm$/.test(m.url)) {
      const boxId = m.url.split("/")[3];
      const sourceBox = (job.parts_boxes || []).find((b) => b.id === boxId);
      const incoming = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
      if (sourceBox) {
        for (const row of incoming) {
          const usedQty = Number(row.qty_used ?? 0);
          if (usedQty <= 0 || typeof row.item_id !== "string") continue;
          const boxItem = sourceBox.items.find((it) => it.id === row.item_id);
          if (!boxItem) continue;
          const alreadyLogged = (next.job_materials || []).some(
            (jm) =>
              (boxItem.part_unit_id && jm.part_unit_id === boxItem.part_unit_id) ||
              jm.id === `offline-boxitem-${m.id}-${boxItem.id}`,
          );
          if (!alreadyLogged) {
            next.job_materials = [
              ...(next.job_materials || []),
              {
                id: `offline-boxitem-${m.id}-${boxItem.id}`,
                job_id: job.id,
                material_id: boxItem.material_id,
                part_unit_id: boxItem.part_unit_id ?? null,
                unit_code: boxItem.unit_code || undefined,
                material_name: boxItem.part_name,
                material_part_number: boxItem.part_number,
                material_unit: boxItem.unit || "ea",
                quantity: usedQty,
                unit_cost: boxItem.unit_cost ?? 0,
              },
            ];
          }
        }
      }
    }
  }

  return next;
}

/** Apply queued job-level mutations (status / technician / custom_fields / tags) onto job lists and schedule views. */
export function applyOutboxToJobs(
  jobs: ReadonlyArray<Job>,
  mutations: ReadonlyArray<QueuedMutation>,
  technicians?: ReadonlyArray<TechnicianLookup>,
  tags?: ReadonlyArray<EntityTagBadge>,
): Job[] {
  if (mutations.length === 0 || jobs.length === 0) return jobs as Job[];
  const jobUpdates = mutations.filter(
    (m) =>
      (m.method === "PUT" && /^\/api\/jobs\/[^/]+$/.test(m.url)) ||
      (m.method === "POST" && /^\/api\/entities\/job\/[^/]+\/tags$/.test(m.url)) ||
      (m.method === "DELETE" && /^\/api\/entities\/job\/[^/]+\/tags\/[^/]+$/.test(m.url)),
  );
  if (jobUpdates.length === 0) return jobs as Job[];
  return jobs.map((job) => applyOutboxToJob(job, jobUpdates, { technicians, tags }));
}

function requestFor(path: string): Request {
  return new Request(new URL(path, window.location.origin).toString(), { method: "GET" });
}

export async function cacheOfflineResponse(path: string, response: Response): Promise<void> {
  if (!("caches" in window) || !(await isOfflineStorageEnabled())) return;
  const pathname = new URL(path, window.location.origin).pathname;
  if (isSensitiveOfflineBlockedPath(pathname)) return;
  let resToStore = response;
  try {
    const ct = (response.headers.get("Content-Type") || "").toLowerCase();
    if (ct.includes("application/json")) {
      const json = await response.clone().json();
      const scrubbed = stripCostFieldsForCache(json);
      const headers = new Headers(response.headers);
      headers.delete("Content-Length");
      headers.delete("Cache-Control");
      resToStore = new Response(JSON.stringify(scrubbed), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  } catch {
    // Fall back to skipping unreadable response
    return;
  }
  const cache = await caches.open(DATA_CACHE);
  if (!(await isOfflineStorageEnabled())) return;
  await cache.put(requestFor(path), resToStore);
  if (!(await isOfflineStorageEnabled())) {
    await caches.delete(DATA_CACHE);
    return;
  }
  window.dispatchEvent(new Event(OFFLINE_STORAGE_CHANGE_EVENT));
}

export async function getOfflineResponse(path: string): Promise<Response | undefined> {
  if (!("caches" in window) || !(await isOfflineStorageEnabled())) return undefined;
  const cache = await caches.open(DATA_CACHE);
  const direct = await cache.match(requestFor(path), { ignoreVary: true });
  if (direct) return direct;
  // Also check the Service Worker data cache so cold-start offline reads find SW-cached entries.
  const names = (await caches.keys()).filter((n) => n.startsWith("rikin-offline-data-"));
  for (const name of names) {
    const swCache = await caches.open(name);
    const hit = await swCache.match(requestFor(path), { ignoreVary: true });
    if (hit) return hit;
  }
  return undefined;
}

export function announceOfflineData(): void {
  savedDataActive = true;
  window.dispatchEvent(new Event(OFFLINE_DATA_EVENT));
}

export function announceLiveData(): void {
  savedDataActive = false;
  window.dispatchEvent(new Event(LIVE_DATA_EVENT));
}

export function isUsingSavedData(): boolean {
  return savedDataActive;
}

export async function hasSavedFieldData(): Promise<boolean> {
  if (!("caches" in window)) return false;
  const names = await caches.keys();
  const candidates = names.filter((n) => n === DATA_CACHE || n.startsWith("rikin-offline-data-"));
  for (const name of candidates) {
    const cache = await caches.open(name);
    if ((await cache.keys()).length > 0) return true;
  }
  return false;
}

export async function isOfflineStorageEnabled(): Promise<boolean> {
  if (!("caches" in window)) return false;
  return !(await caches.keys()).includes(DISABLED_CACHE);
}

/**
 * Clears read-only HTTP & Service Worker caches that may contain wholesale part costs
 * (on logout, user switch, or permission downgrade) WITHOUT silently wiping pending
 * unsynced offline outbox mutations.
 */
export async function purgeCostReadCachesOnly(): Promise<void> {
  if (typeof window !== "undefined" && "caches" in window) {
    await caches.delete(DATA_CACHE).catch(() => undefined);
    const swCaches = (await caches.keys()).filter(
      (n) => n.startsWith("rikin-offline-data-") || n === "rikin-offline-owner-v1",
    );
    await Promise.allSettled(swCaches.map((n) => caches.delete(n)));
  }
  if (typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: "CLEAR_OFFLINE_DATA" });
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(OFFLINE_STORAGE_CHANGE_EVENT));
  }
}

export async function getPendingOutboxCount(): Promise<number> {
  try {
    const items = await listOfflineMutations();
    return items.length;
  } catch {
    return 0;
  }
}

export async function clearSavedFieldData(): Promise<void> {
  if ("caches" in window) {
    await caches.open(DISABLED_CACHE);
    await caches.delete(DATA_CACHE);
    const swCaches = (await caches.keys()).filter(
      (n) => n.startsWith("rikin-offline-data-") || n === "rikin-offline-owner-v1",
    );
    await Promise.allSettled(swCaches.map((n) => caches.delete(n)));
  }
  if (typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: "CLEAR_OFFLINE_DATA" });
  }
  await clearOfflineOutbox().catch(() => undefined);
  window.dispatchEvent(new Event(OFFLINE_STORAGE_CHANGE_EVENT));
}

export async function enableOfflineStorage(): Promise<PersistenceStatus> {
  if ("caches" in window) await caches.delete(DISABLED_CACHE);
  const persistence = await requestPersistentStorage();
  window.dispatchEvent(new Event(OFFLINE_STORAGE_CHANGE_EVENT));
  return persistence;
}

export async function disableOfflineStorageCacheSentinel(options?: { purgeReadCaches?: boolean }): Promise<void> {
  if (typeof window !== "undefined" && "caches" in window) {
    await caches.open(DISABLED_CACHE);
    if (options?.purgeReadCaches) {
      await caches.delete(DATA_CACHE).catch(() => undefined);
      const swCaches = (await caches.keys()).filter(
        (n) => n.startsWith("rikin-offline-data-") || n === "rikin-offline-owner-v1",
      );
      await Promise.allSettled(swCaches.map((n) => caches.delete(n)));
    }
  }
  if (options?.purgeReadCaches && typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: "CLEAR_OFFLINE_DATA" });
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(OFFLINE_STORAGE_CHANGE_EVENT));
  }
}

export async function syncOfflineStoragePolicy(roleDefault: boolean): Promise<{
  enabled: boolean;
  overrideMode: OfflineStorageOverrideMode;
  persistenceStatus: PersistenceStatus;
}> {
  const overrideMode = getOfflineStorageOverride();
  const enabled = resolveEffectiveOfflineStorage(roleDefault, overrideMode);
  let persistenceStatus: PersistenceStatus = "unsupported";
  if (enabled) {
    if (typeof window !== "undefined" && "caches" in window) {
      await caches.delete(DISABLED_CACHE).catch(() => undefined);
    }
    persistenceStatus = await requestPersistentStorage();
  } else {
    if (typeof window !== "undefined" && "caches" in window) {
      await caches.open(DISABLED_CACHE).catch(() => undefined);
    }
    persistenceStatus = await queryPersistentStorage();
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(OFFLINE_STORAGE_CHANGE_EVENT));
  }
  return { enabled, overrideMode, persistenceStatus };
}

/**
 * Full Sign Out cleanup: clears workspace Cache Storage entries, IndexedDB offline outbox,
 * and resets the per-device Offline Storage override back to "Follow role default".
 */
export async function wipeOfflineWorkspaceOnSignOut(): Promise<void> {
  if (typeof window !== "undefined" && "caches" in window) {
    const names = await caches.keys().catch(() => [] as string[]);
    const toDelete = names.filter(
      (n) =>
        n === DATA_CACHE ||
        n === DISABLED_CACHE ||
        n.startsWith("rikin-offline-data-") ||
        n === "rikin-offline-owner-v1",
    );
    await Promise.allSettled(toDelete.map((n) => caches.delete(n)));
  }
  if (typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: "CLEAR_OFFLINE_DATA" });
  }
  await clearOfflineOutbox().catch(() => undefined);
  resetOfflineStorageOverride();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(OFFLINE_STORAGE_CHANGE_EVENT));
  }
}

let controllerListenerBound = false;

function collectShellAssetUrls(): string[] {
  const urls = new Set<string>(["/"]);
  for (const entry of performance.getEntriesByType("resource")) {
    const url = new URL(entry.name);
    if (
      url.origin === window.location.origin &&
      !url.pathname.startsWith("/api/") &&
      url.pathname !== "/service-worker.js"
    ) {
      urls.add(url.pathname + url.search);
    }
  }
  return [...urls];
}

function sendShellAssets(worker: ServiceWorker | null | undefined): void {
  if (!worker) return;
  worker.postMessage({ type: "CACHE_APP_SHELL", urls: collectShellAssetUrls() });
}

export async function prepareOfflineSupport(): Promise<void> {
  if (!("serviceWorker" in navigator) || !("caches" in window)) return;
  const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  if (window.location.protocol !== "https:" && !localHost) return;

  if (!controllerListenerBound) {
    controllerListenerBound = true;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      sendShellAssets(navigator.serviceWorker.controller);
    });
  }

  try {
    const registration = await navigator.serviceWorker.register("/service-worker.js");
    const ready = await navigator.serviceWorker.ready;
    sendShellAssets(navigator.serviceWorker.controller || ready.active || registration.active);
  } catch {
    // Offline support is progressive enhancement; the online app still works.
  }
}
