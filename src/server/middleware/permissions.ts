import type { Context, MiddlewareHandler } from "hono";
import { get, run } from "../db.js";
import type { PermissionKey } from "../../shared/permissions.js";
import {
  ensureAuthRbacSchema,
  resolveUserSession,
  unlockAdminSudoWindow,
  type AuthenticatedSession,
} from "../lib/auth-store.js";

const SESSION_CTX_KEY = "__rikin_auth_session";
const ADMIN_PIN_REFRESHED_CTX_KEY = "__rikin_admin_pin_refreshed";

const PUBLIC_EXACT_PATHS = new Set<string>([
  "/api/auth/login",
  "/api/auth/login/verify-2fa",
  "/api/auth/me",
  "/api/auth/logout",
  "/api/auth/forgot-password",
  "/api/auth/reset-password",
  "/api/webhooks/stripe",
  "/api/health",
]);

const MUST_CHANGE_PASSWORD_ALLOWED_PATHS = new Set<string>([
  "/api/auth/me",
  "/api/auth/logout",
  "/api/auth/password",
  "/api/auth/change-password",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAgentBypassRequest(c: Context): boolean {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_AGENT_BYPASS !== "true") {
    return false;
  }
  if (c.req.query("agent") !== undefined) return true;
  if (c.req.query("mode") === "agent") return true;
  return false;
}

export function isPublicApiPath(pathname: string): boolean {
  if (PUBLIC_EXACT_PATHS.has(pathname)) return true;
  if (pathname.startsWith("/api/portal/")) return true;
  if (pathname.startsWith("/api/public/")) return true;
  if (pathname.startsWith("/api/branding/")) return true;
  if (pathname.startsWith("/api/bridge/")) return true;
  return false;
}

export async function getSessionFromContext(c: Context): Promise<AuthenticatedSession | null> {
  const existing = (c as unknown as Record<string, unknown>)[SESSION_CTX_KEY] as
    | AuthenticatedSession
    | null
    | undefined;
  if (existing !== undefined) return existing;
  const resolved = await resolveUserSession(c);
  (c as unknown as Record<string, unknown>)[SESSION_CTX_KEY] = resolved;
  return resolved;
}

export function isCookieCsrfSafe(c: Context, session: AuthenticatedSession): boolean {
  if (session.authSource !== "cookie") return true;
  const method = c.req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;

  // Accept explicit custom header sent by the SPA fetch client
  const xrw = (c.req.header("x-requested-with") || "").trim();
  if (xrw.length > 0) return true;

  // Or verify Origin matches Host / X-Forwarded-Host
  const origin = (c.req.header("origin") || "").trim();
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const host = (c.req.header("x-forwarded-host") || c.req.header("host") || "")
        .split(",")[0]
        ?.trim()
        .toLowerCase();
      if (host && originHost === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Global API authentication guard mounted on `/api/*`.
 * Allows `/api/auth/login`, `/api/auth/me`, `/api/auth/logout`, `/api/portal/*`,
 * `/api/webhooks/stripe`, and `?agent` endpoints while requiring a valid session on all other `/api/*` routes.
 */
export const globalApiAuthMiddleware: MiddlewareHandler = async (c, next) => {
  await ensureAuthRbacSchema();
  const pathname = new URL(c.req.url).pathname;
  const session = await getSessionFromContext(c);

  if (isAgentBypassRequest(c) || isPublicApiPath(pathname)) {
    await next();
    return;
  }

  if (!session) {
    return c.json({ error: "Authentication required. Please sign in.", code: "AUTH_REQUIRED" }, 401);
  }

  if (!isCookieCsrfSafe(c, session)) {
    return c.json({ error: "Cross-site request rejected. Refresh and try again.", code: "CSRF_REJECTED" }, 403);
  }

  if (session.mustChangePassword && !MUST_CHANGE_PASSWORD_ALLOWED_PATHS.has(pathname)) {
    return c.json(
      {
        error: "Password change required before accessing the workspace.",
        code: "PASSWORD_CHANGE_REQUIRED",
      },
      403,
    );
  }

  await next();
};

/**
 * Industry-standard Idempotent Sync Middleware for offline PWA mutation retries.
 * Inspects `X-Mutation-Id` or `X-Idempotency-Key` (UUID) on mutating API calls.
 * Replays previously stored 2xx JSON responses from `processed_mutations` without re-executing handlers.
 */
export const idempotentMutationMiddleware: MiddlewareHandler = async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    await next();
    return;
  }

  const rawKey = (c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "").trim();
  if (!rawKey || !/^[a-zA-Z0-9._:-]{8,128}$/.test(rawKey)) {
    await next();
    return;
  }

  await ensureAuthRbacSchema();
  const session = await getSessionFromContext(c);
  const userId = session?.userId || "agent";
  const pathname = new URL(c.req.url).pathname;

  const existing = await get<{
    mutation_id: string;
    user_id: string;
    status_code: number;
    response_json: string;
  }>("SELECT mutation_id, user_id, status_code, response_json FROM processed_mutations WHERE mutation_id = ?", [
    rawKey,
  ]);

  if (existing) {
    if (existing.user_id && existing.user_id !== userId) {
      return c.json({ error: "Mutation ID conflict" }, 409);
    }
    return new Response(existing.response_json || "{}", {
      status: existing.status_code || 200,
      headers: {
        "Content-Type": "application/json",
        "X-Idempotent-Replay": "true",
      },
    });
  }

  await next();

  const res = c.res;
  if (res && res.status >= 200 && res.status < 300) {
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      try {
        const cloned = res.clone();
        const bodyText = await cloned.text();
        await run(
          `INSERT OR IGNORE INTO processed_mutations (mutation_id, user_id, method, path, status_code, response_json)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [rawKey, userId, method, pathname, res.status, bodyText.slice(0, 65000)],
        );
      } catch {
        // Non-fatal: never fail a succeeded request if idempotency persistence races
      }
    }
  }
};

export interface PermissionCheckResult {
  session: AuthenticatedSession | null;
  errorResponse: Response | null;
}

/**
 * Inline permission evaluator for OpenAPIHono route handlers.
 * Evaluates effective permissions using strict role-ceiling rules.
 */
export async function checkPermission(
  c: Context,
  required: PermissionKey | PermissionKey[],
  options?: { requireAdminStepUp?: boolean; requireAdminRole?: boolean },
): Promise<PermissionCheckResult> {
  const session = await getSessionFromContext(c);
  if (isAgentBypassRequest(c)) {
    return { session, errorResponse: null };
  }
  if (!session) {
    return {
      session: null,
      errorResponse: c.json({ error: "Authentication required. Please sign in.", code: "AUTH_REQUIRED" }, 401),
    };
  }

  if (options?.requireAdminRole && !session.isSystemAdmin) {
    return {
      session,
      errorResponse: c.json(
        { error: "Administrator role is required for this action.", code: "ADMIN_REQUIRED" },
        403,
      ),
    };
  }

  const keys = Array.isArray(required) ? required : [required];
  const hasAny = keys.some((k) => session.effectivePermissions[k] === true);
  if (!hasAny) {
    return {
      session,
      errorResponse: c.json(
        {
          error: `Permission denied (${keys.join(" or ")} required).`,
          code: "FORBIDDEN",
          missing_permission: keys[0],
        },
        403,
      ),
    };
  }

  if (options?.requireAdminStepUp) {
    if (!session.adminUnlocked) {
      return {
        session,
        errorResponse: c.json(
          {
            error: "Admin PIN verification is required to unlock sensitive settings.",
            code: "ADMIN_PIN_REQUIRED",
          },
          403,
        ),
      };
    }

    const reqPath = new URL(c.req.url).pathname;
    if (reqPath !== "/api/auth/lock-admin-pin") {
      const ctxBag = c as unknown as Record<string, unknown>;
      const existingRefreshed = ctxBag[ADMIN_PIN_REFRESHED_CTX_KEY] as string | undefined;
      if (existingRefreshed) {
        session.adminUnlockedUntil = existingRefreshed;
        c.header("X-Admin-Unlocked-Until", existingRefreshed);
      } else {
        const refreshedUntil = await unlockAdminSudoWindow(session.sessionId);
        session.adminUnlockedUntil = refreshedUntil;
        ctxBag[ADMIN_PIN_REFRESHED_CTX_KEY] = refreshedUntil;
        c.header("X-Admin-Unlocked-Until", refreshedUntil);
      }
    }
  }

  return { session, errorResponse: null };
}

/**
 * Hono middleware factory: `requirePermission('action.inventory.receive_mint')`
 */
export function requirePermission(
  required: PermissionKey | PermissionKey[],
  options?: { requireAdminStepUp?: boolean; requireAdminRole?: boolean },
): MiddlewareHandler {
  return async (c, next) => {
    const { errorResponse } = await checkPermission(c, required, options);
    if (errorResponse) return errorResponse;
    await next();
  };
}

/**
 * Hono middleware factory requiring Admin role + `action.users.manage` + active 20-min sliding Step-Up PIN window.
 */
export function requireAdminSudo(): MiddlewareHandler {
  return requirePermission("action.users.manage", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
}

export async function canViewPartCost(c: Context): Promise<boolean> {
  if (isAgentBypassRequest(c)) return true;
  const session = await getSessionFromContext(c);
  if (!session) return false;
  return (
    session.effectivePermissions["action.view_part_cost"] === true ||
    session.effectivePermissions["action.financials.view_costs"] === true
  );
}

export async function canViewWholesaleCosts(c: Context): Promise<boolean> {
  if (isAgentBypassRequest(c)) return true;
  const session = await getSessionFromContext(c);
  if (!session) return false;
  return (
    session.effectivePermissions["action.view_part_cost"] === true ||
    session.effectivePermissions["action.financials.view_costs"] === true
  );
}

export async function getActorAttribution(c: Context): Promise<{
  username: string;
  actorName: string;
  actorRole: string;
}> {
  const session = await getSessionFromContext(c);
  if (session) {
    return {
      username: session.username,
      actorName: session.username,
      actorRole: session.roleName,
    };
  }
  return {
    username: "system",
    actorName: "system",
    actorRole: "System",
  };
}

export const COST_REDACTED_KEYS = new Set<string>([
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

export const COST_WRITE_PROTECTED_KEYS = new Set<string>([
  "unit_cost",
  "unit_cost_snapshot",
  "markup_pct",
  "supplier_cost",
  "vendor_bill_total",
  "supplier_bill_total",
  "subtotal",
  "tax_amount",
  "shipping_cost",
  "labor_cost",
  "parts_cost",
]);

/**
 * Checks whether a write payload contains restricted cost/supplier-bill dollar fields.
 */
export function findUnauthorizedCostWriteFields(
  payload: Record<string, unknown> | null | undefined,
  allowCosts: boolean,
): string[] {
  if (allowCosts || !payload || typeof payload !== "object") return [];
  const found: string[] = [];
  for (const [k, v] of Object.entries(payload)) {
    if (COST_WRITE_PROTECTED_KEYS.has(k) && v !== undefined && v !== null && v !== "") {
      found.push(k);
    }
  }
  return found;
}

/**
 * Strips restricted cost/supplier-bill dollar fields from write payloads when requester lacks action.view_part_cost.
 */
export function stripUnauthorizedCostWriteFields<T extends Record<string, unknown>>(
  payload: T,
  allowCosts: boolean,
): T {
  if (allowCosts || !payload || typeof payload !== "object") return payload;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!COST_WRITE_PROTECTED_KEYS.has(k)) {
      out[k] = v;
    }
  }
  return out as T;
}

/**
 * Strictly strips wholesale cost, markup, margin, and supplier invoice dollar fields
 * from all read, search, 409 Conflict, and SSE payloads when the requesting user lacks
 * `action.view_part_cost`. Keys are omitted completely rather than nulled.
 */
export function redactWholesaleFields<T>(value: T, allowCosts: boolean): T {
  if (allowCosts || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactWholesaleFields(item, false)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (COST_REDACTED_KEYS.has(k)) {
        continue;
      }
      out[k] = redactWholesaleFields(v, false);
    }
    return out as T;
  }
  return value;
}

const SENSITIVE_NO_STORE_EXACT_OR_PREFIXES = [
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
  "/api/notifications",
  "/api/auth/",
];

const SENSITIVE_TICKET_PAYMENT_RE =
  /^\/api\/(?:tickets|jobs|invoices)\/[^/]+\/(?:payments|payment-attempts|terminal|checkout|refund|void|pay)(?:\/|$)/i;

const WHOLESALE_CACHEABLE_GET_RE =
  /^\/api\/(?:materials|pricebook|inventory\/stock|parts-boxes|part-units|parts-orders|part-requests|jobs\/[^/]+|tickets\/[^/]+|quotes(?:\/[^/]+)?)$/i;

/**
 * Returns true for admin, vault, settings, Stripe, payment, invoice, billing,
 * webhook, auth, and audit endpoints that must never be cached offline or in HTTP caches.
 */
export function isSensitiveNoStoreApiPath(pathname: string): boolean {
  const lower = (pathname || "").toLowerCase();
  if (
    SENSITIVE_NO_STORE_EXACT_OR_PREFIXES.some(
      (prefix) => lower === prefix || lower.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
    )
  ) {
    return true;
  }
  return SENSITIVE_TICKET_PAYMENT_RE.test(lower);
}

/**
 * Returns true when a JSON payload contains any wholesale cost/margin key anywhere in its object graph.
 */
export function containsWholesaleCostFields(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || value === undefined || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsWholesaleCostFields(item, depth + 1)) return true;
    }
    return false;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (COST_REDACTED_KEYS.has(k) && v !== undefined && v !== null) {
      return true;
    }
    if (containsWholesaleCostFields(v, depth + 1)) return true;
  }
  return false;
}

/**
 * Sets Cache-Control: no-store on all sensitive admin/vault/Stripe/payment/billing/auth routes
 * AND on any allowed GET response that carries wholesale cost/margin data (or when the requester
 * lacks wholesale cost permission on a cost-bearing endpoint).
 */
export const sensitiveNoStoreCacheMiddleware: MiddlewareHandler = async (c, next) => {
  await next();

  const pathname = new URL(c.req.url).pathname;
  const sensitive = isSensitiveNoStoreApiPath(pathname);

  if (sensitive) {
    c.header("Cache-Control", "no-store, no-cache, must-revalidate");
    c.header("Pragma", "no-cache");
    c.header("Expires", "0");
    return;
  }

  if (c.req.method.toUpperCase() === "GET" && WHOLESALE_CACHEABLE_GET_RE.test(pathname)) {
    const contentType = (c.res.headers.get("content-type") || "").toLowerCase();
    if (!contentType.includes("application/json")) return;
    const allowCosts = await canViewWholesaleCosts(c);
    // Users without wholesale cost permission get no-store on cost-bearing endpoints to prevent shared-device leakage
    if (!allowCosts) {
      c.header("Cache-Control", "no-store, no-cache, must-revalidate");
      c.header("Pragma", "no-cache");
      return;
    }
    // Admins/users WITH wholesale cost permission: inspect JSON clone and emit no-store if cost keys are present
    try {
      const cloned = c.res.clone();
      const body = await cloned.json();
      if (containsWholesaleCostFields(body)) {
        c.header("Cache-Control", "no-store, no-cache, must-revalidate");
        c.header("Pragma", "no-cache");
      }
    } catch {
      // Ignore non-JSON or unreadable streams
    }
  }
};
