import type { Context } from "hono";
import { OpenAPIHono, createRoute, z } from "../app-factory.js";
import { run } from "../db.js";
import { SESSION_COOKIE_NAME } from "../lib/auth-store.js";
import { checkPermission, getSessionFromContext } from "../middleware/permissions.js";
import {
  ensureAccountingSchema,
  formatAccountingSettingsPublic,
  getAccountingSettingsRow,
  isMaskedApiKeySubmission,
  listAccountingSyncRecords,
  retryFailedAccountingSyncs,
  testBigcapitalConnection,
  validateBigcapitalUrl,
} from "../services/bigcapitalSync.js";

const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

export const accountingApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

const AccountingUpdateSchema = z.object({
  enabled: z.boolean(),
  bigcapital_url: z.string().max(500).default(""),
  api_key: z.string().max(1000).optional(),
  clear_api_key: z.boolean().optional(),
  auto_sync_invoices: z.boolean().default(true),
  auto_sync_customers: z.boolean().default(true),
  auto_sync_bills: z.boolean().default(true),
});

const AccountingTestSchema = z.object({
  bigcapital_url: z.string().max(500).optional(),
  api_key: z.string().max(1000).optional(),
});

// ════════════════════════════════════════════════════════════════════
// 1. ADMIN SETTINGS & SYNC LOG ROUTES (/api/settings/accounting*)
// ════════════════════════════════════════════════════════════════════

accountingApp.openapi(
  createRoute({
    method: "get",
    path: "/api/settings/accounting",
    responses: {
      200: { description: "Accounting integration settings & recent sync log", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const [row, syncLog] = await Promise.all([getAccountingSettingsRow(), listAccountingSyncRecords(50)]);
    return c.json(
      {
        ...formatAccountingSettingsPublic(row),
        sync_log: syncLog,
      },
      200,
    );
  },
);

accountingApp.openapi(
  createRoute({
    method: "put",
    path: "/api/settings/accounting",
    request: { body: { content: json(AccountingUpdateSchema) } },
    responses: {
      200: { description: "Accounting settings saved", content: json(z.any()) },
      400: { description: "Invalid settings", content: json(ErrorSchema) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const body = c.req.valid("json");
    const urlCheck = validateBigcapitalUrl(body.bigcapital_url, body.enabled);
    if (!urlCheck.ok) {
      return c.json({ error: urlCheck.error }, 400);
    }

    const existing = await getAccountingSettingsRow();
    let nextApiKey = existing.api_key;
    if (body.clear_api_key === true) {
      nextApiKey = "";
    } else if (!isMaskedApiKeySubmission(body.api_key, existing.api_key)) {
      nextApiKey = (body.api_key || "").trim();
    }

    await run(
      `UPDATE accounting_settings
       SET enabled = ?,
           bigcapital_url = ?,
           api_key = ?,
           auto_sync_invoices = ?,
           auto_sync_customers = ?,
           auto_sync_bills = ?,
           last_error = CASE WHEN ? = 0 THEN NULL ELSE last_error END
       WHERE id = 1`,
      [
        body.enabled ? 1 : 0,
        urlCheck.url,
        nextApiKey,
        body.auto_sync_invoices ? 1 : 0,
        body.auto_sync_customers ? 1 : 0,
        body.auto_sync_bills ? 1 : 0,
        body.enabled ? 1 : 0,
      ],
    );

    const [updated, syncLog] = await Promise.all([getAccountingSettingsRow(), listAccountingSyncRecords(50)]);
    return c.json(
      {
        ...formatAccountingSettingsPublic(updated),
        sync_log: syncLog,
      },
      200,
    );
  },
);

accountingApp.openapi(
  createRoute({
    method: "post",
    path: "/api/settings/accounting/test",
    request: { body: { content: json(AccountingTestSchema), required: false } },
    responses: {
      200: { description: "Bigcapital connection probe result", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    let body: z.infer<typeof AccountingTestSchema> = {};
    try {
      body = (await c.req.json()) as z.infer<typeof AccountingTestSchema>;
    } catch {
      body = {};
    }

    const result = await testBigcapitalConnection(body);
    return c.json(result, 200);
  },
);

accountingApp.openapi(
  createRoute({
    method: "post",
    path: "/api/settings/accounting/retry-failed",
    responses: {
      200: { description: "Failed accounting syncs retried", content: json(z.any()) },
      400: { description: "Integration disabled or unconfigured", content: json(ErrorSchema) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    try {
      const summary = await retryFailedAccountingSyncs();
      const [row, syncLog] = await Promise.all([getAccountingSettingsRow(), listAccountingSyncRecords(50)]);
      return c.json(
        {
          ok: true,
          ...summary,
          settings: formatAccountingSettingsPublic(row),
          sync_log: syncLog,
        },
        200,
      );
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to retry syncs" }, 400);
    }
  },
);

// ════════════════════════════════════════════════════════════════════
// 2. SAME-ORIGIN REVERSE PROXY (/accounting & /accounting/*)
// ════════════════════════════════════════════════════════════════════

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
  "authorization",
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "content-encoding",
  "x-frame-options",
]);

function stripRikinSessionCookie(cookieHeader: string): string {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(`${SESSION_COOKIE_NAME}=`))
    .join("; ");
}

function sanitizeCspFrameAncestors(csp: string): string {
  const directives = csp
    .split(";")
    .map((d) => d.trim())
    .filter(Boolean)
    .filter((d) => !/^frame-ancestors\b/i.test(d));
  directives.push("frame-ancestors 'self'");
  return directives.join("; ");
}

function rewriteUpstreamLocation(rawLocation: string, baseOrigin: string, basePath: string): string {
  const trimmed = rawLocation.trim();
  if (!trimmed) return "/accounting/";

  // Protocol-relative URLs to external hosts stay untouched
  if (trimmed.startsWith("//")) return trimmed;

  const normalizedBasePath = basePath === "/" ? "" : basePath.replace(/\/+$/, "");

  if (trimmed.startsWith("/")) {
    let relative = trimmed;
    if (normalizedBasePath && relative.startsWith(`${normalizedBasePath}/`)) {
      relative = relative.slice(normalizedBasePath.length);
    } else if (normalizedBasePath && relative === normalizedBasePath) {
      relative = "/";
    }
    if (relative === "/accounting" || relative.startsWith("/accounting/")) {
      return relative;
    }
    return `/accounting${relative}`;
  }

  try {
    const target = new URL(trimmed);
    if (target.origin === baseOrigin) {
      let relative = `${target.pathname}${target.search}${target.hash}`;
      if (normalizedBasePath && relative.startsWith(`${normalizedBasePath}/`)) {
        relative = relative.slice(normalizedBasePath.length);
      } else if (normalizedBasePath && relative === normalizedBasePath) {
        relative = "/";
      }
      if (relative === "/accounting" || relative.startsWith("/accounting/")) {
        return relative;
      }
      return `/accounting${relative}`;
    }
  } catch {
    // Relative path without leading slash resolves cleanly under /accounting/
  }
  return trimmed;
}

function rewriteProxyTextBody(body: string, isHtml: boolean): string {
  // Rewrite root-relative /assets/, /static/, and /api/ references without corrupting http(s):// URLs or /accounting/* paths
  let rewritten = body.replace(
    /(["'`(\s])\/(assets|static|api)(\/|(?=["'`)\s?#]))/g,
    (_m, lead: string, seg: string, tail: string) => `${lead}/accounting/${seg}${tail}`,
  );

  if (isHtml) {
    rewritten = rewritten.replace(
      /\b(href|src|action)=(["'])\/(?!\/|accounting(?:\/|$|["'#?]))/gi,
      (_m, attr: string, quote: string) => `${attr}=${quote}/accounting/`,
    );
    rewritten = rewritten.replace(
      /\b(href|src|action)=(["'])\/(?=["'])/gi,
      (_m, attr: string, quote: string) => `${attr}=${quote}/accounting/`,
    );
    if (!/<base\s/i.test(rewritten) && /<head\b[^>]*>/i.test(rewritten)) {
      rewritten = rewritten.replace(/<head\b[^>]*>/i, (headTag) => `${headTag}<base href="/accounting/" />`);
    }
  }
  return rewritten;
}

function rewriteProxySetCookie(rawCookie: string): string {
  const parts = rawCookie
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .filter((p) => !/^domain=/i.test(p));

  const withoutPath = parts.filter((p) => !/^path=/i.test(p));
  withoutPath.push("Path=/accounting");
  return withoutPath.join("; ");
}

async function handleAccountingProxy(c: Context) {
  await ensureAccountingSchema();
  const settings = await getAccountingSettingsRow();
  const enabled = Number(settings.enabled) === 1 && settings.bigcapital_url.trim().length > 0;
  if (!enabled) {
    return c.json({ error: "Not found" }, 404);
  }

  const session = await getSessionFromContext(c);
  if (!session) {
    return c.json({ error: "Authentication required. Please sign in.", code: "AUTH_REQUIRED" }, 401);
  }

  if (!session.isSystemAdmin && session.effectivePermissions["can_access_accounting"] !== true) {
    return c.json(
      { error: "Forbidden: your role does not allow access to Accounting.", code: "FORBIDDEN" },
      403,
    );
  }

  const urlCheck = validateBigcapitalUrl(settings.bigcapital_url, true);
  if (!urlCheck.ok) {
    return c.json({ error: "Invalid Bigcapital configuration" }, 502);
  }

  const baseParsed = new URL(urlCheck.url);
  const reqUrl = new URL(c.req.url);
  let subPath = reqUrl.pathname.slice("/accounting".length);
  if (!subPath) subPath = "/";
  if (!subPath.startsWith("/")) subPath = `/${subPath}`;

  const basePathPrefix = baseParsed.pathname === "/" ? "" : baseParsed.pathname.replace(/\/+$/, "");
  const upstreamUrl = `${baseParsed.origin}${basePathPrefix}${subPath}${reqUrl.search}`;

  const forwardHeaders = new Headers();
  c.req.raw.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) return;
    if (lower === "cookie") {
      const cleanedCookie = stripRikinSessionCookie(value);
      if (cleanedCookie) forwardHeaders.set("cookie", cleanedCookie);
      return;
    }
    forwardHeaders.set(key, value);
  });

  if (settings.api_key.trim()) {
    forwardHeaders.set("Authorization", `Bearer ${settings.api_key.trim()}`);
  }
  forwardHeaders.set("X-Forwarded-Prefix", "/accounting");
  forwardHeaders.set("X-Forwarded-Host", reqUrl.host);
  forwardHeaders.set("X-Forwarded-Proto", reqUrl.protocol.replace(":", ""));

  const method = c.req.method.toUpperCase();
  let bodyBuffer: ArrayBuffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const rawBuf = await c.req.arrayBuffer();
    if (rawBuf.byteLength > 0) bodyBuffer = rawBuf;
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(upstreamUrl, {
      method,
      headers: forwardHeaders,
      body: bodyBuffer,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    return c.json(
      {
        error: "Unable to reach Bigcapital service",
        details: err instanceof Error ? err.message : "Upstream connection error",
      },
      502,
    );
  }

  const outHeaders = new Headers();
  const rawSetCookies: string[] =
    typeof (upstreamRes.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === "function"
      ? (upstreamRes.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
      : [];

  upstreamRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) return;
    if (lower === "set-cookie") return;
    if (lower === "content-security-policy" || lower === "content-security-policy-report-only") {
      outHeaders.set(key, sanitizeCspFrameAncestors(value));
      return;
    }
    if (lower === "location") {
      outHeaders.set("Location", rewriteUpstreamLocation(value, baseParsed.origin, baseParsed.pathname));
      return;
    }
    outHeaders.set(key, value);
  });

  if (rawSetCookies.length > 0) {
    for (const sc of rawSetCookies) {
      outHeaders.append("Set-Cookie", rewriteProxySetCookie(sc));
    }
  } else {
    const singleCookie = upstreamRes.headers.get("set-cookie");
    if (singleCookie) {
      outHeaders.append("Set-Cookie", rewriteProxySetCookie(singleCookie));
    }
  }

  const contentType = (upstreamRes.headers.get("content-type") || "").toLowerCase();
  const isHtml = contentType.includes("text/html");
  const isTextAsset =
    isHtml ||
    contentType.includes("javascript") ||
    contentType.includes("text/css") ||
    contentType.includes("ecmascript");

  if (isTextAsset && method !== "HEAD") {
    const text = await upstreamRes.text();
    const rewrittenText = rewriteProxyTextBody(text, isHtml);
    return new Response(rewrittenText, {
      status: upstreamRes.status,
      headers: outHeaders,
    });
  }

  const bytes = method === "HEAD" ? null : await upstreamRes.arrayBuffer();
  return new Response(bytes, {
    status: upstreamRes.status,
    headers: outHeaders,
  });
}

accountingApp.all("/accounting", handleAccountingProxy);
accountingApp.all("/accounting/*", handleAccountingProxy);
