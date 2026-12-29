import {
  announceLiveData,
  announceOfflineData,
  cacheOfflineResponse,
  getOfflineResponse,
  isOfflineDataRequest,
} from "./offline";

export const AUTH_EXPIRED_EVENT = "rikin:auth-expired";
export const ADMIN_UNLOCKED_UNTIL_EVENT = "rikin:admin-unlocked-until";

let adminPinLockEpoch = 0;

export function markAdminPinLocked(): number {
  adminPinLockEpoch += 1;
  return adminPinLockEpoch;
}

export function isAdminPinLockEpochCurrent(epoch: number): boolean {
  return epoch === adminPinLockEpoch;
}

export class OfflineError extends Error {
  readonly kind: "read" | "write";

  constructor(message: string, kind: "read" | "write") {
    super(message);
    this.name = "OfflineError";
    this.kind = kind;
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;

  constructor(message: string, status: number, code?: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

let inMemoryAuthToken: string | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryAuthToken = token ? token.trim() : null;
}

export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}

function shouldBroadcastAuthExpired(path: string): boolean {
  if (path.startsWith("/api/auth/login")) return false;
  if (path.startsWith("/api/auth/verify-admin-pin")) return false;
  if (path.startsWith("/api/auth/forgot-password")) return false;
  if (path.startsWith("/api/auth/reset-password")) return false;
  if (path.startsWith("/api/auth/me")) return false;
  if (path.startsWith("/api/portal/")) return false;
  return true;
}

export async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: { signal?: AbortSignal },
): Promise<T> {
  const upperMethod = method.toUpperCase();
  const canUseSavedData = isOfflineDataRequest(upperMethod, path);
  if (upperMethod !== "GET" && !navigator.onLine) {
    throw new OfflineError("You're offline. Changes require a connection and were not saved.", "write");
  }

  const headers: Record<string, string> = {
    "X-Requested-With": "Rikin",
  };
  if (inMemoryAuthToken) {
    headers["Authorization"] = `Bearer ${inMemoryAuthToken}`;
  }
  const opts: RequestInit = { method, headers, credentials: "include" };
  if (options?.signal) {
    opts.signal = options.signal;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let r: Response;
  let usedSavedData = false;
  const requestLockEpoch = adminPinLockEpoch;
  try {
    r = await fetch(path, opts);
  } catch (err) {
    if ((err as { name?: string } | null)?.name === "AbortError" || options?.signal?.aborted) {
      throw err;
    }
    if (!canUseSavedData) {
      if (upperMethod === "GET") {
        announceOfflineData();
        throw new OfflineError("Some data isn't available offline. Saved schedules and job packets still work.", "read");
      }
      throw new OfflineError("Unable to reach the server. Changes were not saved.", "write");
    }
    const cached = await getOfflineResponse(path);
    if (!cached) {
      announceOfflineData();
      throw new OfflineError(path.startsWith("/api/schedule")
        ? "This schedule has not been saved for offline use yet. Open it once while connected."
        : "This job is not available offline yet. Open it once while connected.", "read");
    }
    r = cached;
    usedSavedData = true;
  }

  if (r.headers.get("X-Rikin-Offline") === "true") {
    usedSavedData = true;
  }
  if (usedSavedData) announceOfflineData();
  if (
    !usedSavedData &&
    typeof window !== "undefined" &&
    !path.startsWith("/api/auth/lock-admin-pin") &&
    isAdminPinLockEpochCurrent(requestLockEpoch)
  ) {
    const refreshedUntil = r.headers.get("X-Admin-Unlocked-Until");
    if (refreshedUntil) {
      window.dispatchEvent(
        new CustomEvent(ADMIN_UNLOCKED_UNTIL_EVENT, {
          detail: { adminUnlockedUntil: refreshedUntil, lockEpoch: requestLockEpoch },
        }),
      );
    }
  }
  const responseForCache = canUseSavedData && !usedSavedData && r.ok ? r.clone() : null;
  const text = await r.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError(`Server error: ${r.status} ${r.statusText}`, r.status);
  }
  if (!r.ok) {
    const payload = (data && typeof data === "object" ? data : {}) as {
      error?: string;
      message?: string;
      code?: string;
      retry_after_seconds?: number;
    };
    const errorMessage =
      (typeof payload.message === "string" && payload.message.trim()) ||
      payload.error ||
      "Request failed";
    if (canUseSavedData && r.status === 503 && (usedSavedData || !navigator.onLine)) {
      throw new OfflineError(errorMessage, "read");
    }
    if (r.status === 401 && !usedSavedData && shouldBroadcastAuthExpired(path) && typeof window !== "undefined") {
      window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    }
    throw new ApiError(
      errorMessage,
      r.status,
      payload.code || (payload.message ? payload.error : undefined),
      payload.retry_after_seconds,
    );
  }
  if (!usedSavedData) announceLiveData();
  if (responseForCache) {
    void cacheOfflineResponse(path, responseForCache).catch(() => undefined);
  }
  return data as T;
}

export async function fetchAttachmentBlobUrl(attachmentId: string): Promise<{ blobUrl: string; mimeType: string }> {
  const headers: Record<string, string> = {
    "X-Requested-With": "Rikin",
  };
  if (inMemoryAuthToken) {
    headers["Authorization"] = `Bearer ${inMemoryAuthToken}`;
  }
  const r = await fetch(`/api/attachments/${encodeURIComponent(attachmentId)}`, {
    headers,
    credentials: "include",
  });
  if (!r.ok) {
    let msg = "Unable to load attached document.";
    try {
      const parsed = (await r.json()) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {
      // ignore
    }
    throw new ApiError(msg, r.status);
  }
  const blob = await r.blob();
  const mimeType = r.headers.get("Content-Type") || blob.type || "application/octet-stream";
  return { blobUrl: URL.createObjectURL(blob), mimeType };
}

