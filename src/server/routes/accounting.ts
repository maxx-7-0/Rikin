import type { Context } from "hono";
import { OpenAPIHono, createRoute, z } from "../app-factory.js";
import { run } from "../db.js";
import { SESSION_COOKIE_NAME } from "../lib/auth-store.js";
import { checkPermission, getSessionFromContext } from "../middleware/permissions.js";
import {
  ensureAccountingSchema,
  fetchBigcapitalAccounts,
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

const AccountMappingSlotSchema = z
  .object({
    id: z.string().trim().max(80).default(""),
    name: z.string().trim().max(160).default(""),
  })
  .optional();

const AccountingUpdateSchema = z.object({
  enabled: z.boolean(),
  bigcapital_url: z.string().max(500).default(""),
  api_key: z.string().max(1000).optional(),
  clear_api_key: z.boolean().optional(),
  auto_sync_invoices: z.boolean().default(true),
  auto_sync_customers: z.boolean().default(true),
  auto_sync_bills: z.boolean().default(true),
  account_mappings: z
    .object({
      parts_revenue: AccountMappingSlotSchema,
      labor_revenue: AccountMappingSlotSchema,
      diagnostic_fees: AccountMappingSlotSchema,
      sales_tax_liability: AccountMappingSlotSchema,
      clearing_stripe: AccountMappingSlotSchema,
      clearing_cash: AccountMappingSlotSchema,
      clearing_check: AccountMappingSlotSchema,
    })
    .optional(),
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

    const nextMappingsJson =
      body.account_mappings !== undefined
        ? JSON.stringify(body.account_mappings)
        : existing.account_mappings_json || "{}";

    await run(
      `UPDATE accounting_settings
       SET enabled = ?,
           bigcapital_url = ?,
           api_key = ?,
           auto_sync_invoices = ?,
           auto_sync_customers = ?,
           auto_sync_bills = ?,
           account_mappings_json = ?,
           last_error = CASE WHEN ? = 0 THEN NULL ELSE last_error END
       WHERE id = 1`,
      [
        body.enabled ? 1 : 0,
        urlCheck.url,
        nextApiKey,
        body.auto_sync_invoices ? 1 : 0,
        body.auto_sync_customers ? 1 : 0,
        body.auto_sync_bills ? 1 : 0,
        nextMappingsJson,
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
    path: "/api/settings/accounting/accounts",
    request: { body: { content: json(AccountingTestSchema), required: false } },
    responses: {
      200: { description: "Fetched Bigcapital Chart of Accounts", content: json(z.any()) },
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

    const result = await fetchBigcapitalAccounts(body);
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
  "if-none-match",
  "if-modified-since",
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
    .filter((d) => !/^frame-ancestors\b/i.test(d))
    .map((d) => {
      if (/^script-src\b/i.test(d) && !/'unsafe-inline'/i.test(d)) {
        return `${d} 'unsafe-inline'`;
      }
      return d;
    });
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

const ACCOUNTING_IFRAME_SHIM_SCRIPT = `<script>(function(){var P="/accounting";function stripPrefix(u){if(typeof u!=="string")return u;if(u===P||u===P+"/")return "/";if(u.indexOf(P+"/")===0)return u.slice(P.length)||"/";if(u.indexOf(P+"?")===0||u.indexOf(P+"#")===0)return "/"+u.slice(P.length);try{var parsed=new URL(u,window.location.origin);if(parsed.origin===window.location.origin){var p=parsed.pathname;if(p===P||p===P+"/"){return "/"+parsed.search+parsed.hash;}if(p.indexOf(P+"/")===0){return (p.slice(P.length)||"/")+parsed.search+parsed.hash;}}}catch(_e){}return u;}function rewriteApiUrl(u){if(typeof u==="string"){if(u==="/api"||u.indexOf("/api/")===0||u.indexOf("/api?")===0){return P+u;}var orig=window.location.origin;if(u===orig+"/api"||u.indexOf(orig+"/api/")===0||u.indexOf(orig+"/api?")===0){return orig+P+u.slice(orig.length);}return u;}if(typeof URL!=="undefined"&&u instanceof URL){if(u.origin===window.location.origin&&(u.pathname==="/api"||u.pathname.indexOf("/api/")===0)){var next=new URL(u.href);next.pathname=P+u.pathname;return next;}return u;}return u;}function rewriteAssetUrl(u){if(typeof u==="string"){if(u.indexOf("/assets/")===0||u.indexOf("/static/")===0||u.indexOf("/favicons/")===0){return P+u;}var orig=window.location.origin;if(u.indexOf(orig+"/assets/")===0||u.indexOf(orig+"/static/")===0||u.indexOf(orig+"/favicons/")===0){return orig+P+u.slice(orig.length);}return u;}if(typeof URL!=="undefined"&&u instanceof URL){if(u.origin===window.location.origin&&(u.pathname.indexOf("/assets/")===0||u.pathname.indexOf("/static/")===0||u.pathname.indexOf("/favicons/")===0)){var next=new URL(u.href);next.pathname=P+u.pathname;return next;}return u;}return u;}var origReplace=window.history.replaceState.bind(window.history);var origPush=window.history.pushState.bind(window.history);var curPath=window.location.pathname;if(curPath===P||curPath.indexOf(P+"/")===0){var norm=(curPath.slice(P.length)||"/")+window.location.search+window.location.hash;try{origReplace(window.history.state,"",norm);}catch(_e){}}window.history.pushState=function(state,title,url){if(url!=null){var nextUrl=typeof url==="string"?stripPrefix(url):(typeof URL!=="undefined"&&url instanceof URL)?stripPrefix(url.href):url;return origPush(state,title,nextUrl);}return origPush(state,title);};window.history.replaceState=function(state,title,url){if(url!=null){var nextUrl=typeof url==="string"?stripPrefix(url):(typeof URL!=="undefined"&&url instanceof URL)?stripPrefix(url.href):url;return origReplace(state,title,nextUrl);}return origReplace(state,title);};if(typeof window.fetch==="function"){var origFetch=window.fetch.bind(window);window.fetch=function(input,init){if(typeof input==="string"||(typeof URL!=="undefined"&&input instanceof URL)){return origFetch(rewriteApiUrl(input),init);}if(typeof Request!=="undefined"&&input instanceof Request){var rewritten=rewriteApiUrl(input.url);if(rewritten!==input.url){return origFetch(new Request(rewritten,input),init);}}return origFetch(input,init);};}if(typeof window.XMLHttpRequest!=="undefined"&&window.XMLHttpRequest.prototype){var origOpen=window.XMLHttpRequest.prototype.open;window.XMLHttpRequest.prototype.open=function(method,url){var args=Array.prototype.slice.call(arguments);if(typeof url==="string"||(typeof URL!=="undefined"&&url instanceof URL)){args[1]=rewriteApiUrl(url);}return origOpen.apply(this,args);};}var ElemCtor=window.Element||(typeof Element!=="undefined"?Element:null);if(ElemCtor&&ElemCtor.prototype&&typeof ElemCtor.prototype.setAttribute==="function"){var origSetAttr=ElemCtor.prototype.setAttribute;ElemCtor.prototype.setAttribute=function(name,value){var attr=typeof name==="string"?name.toLowerCase():"";if((attr==="src"||attr==="href")&&typeof value==="string"){value=rewriteAssetUrl(value);}return origSetAttr.call(this,name,value);};}function patchElProp(el,prop){try{var proto=Object.getPrototypeOf(el);var desc=null;while(proto&&!desc){desc=Object.getOwnPropertyDescriptor(proto,prop);proto=Object.getPrototypeOf(proto);}if(desc&&typeof desc.set==="function"){Object.defineProperty(el,prop,{configurable:true,enumerable:true,get:function(){return desc.get?desc.get.call(this):(typeof this.getAttribute==="function"?this.getAttribute(prop):"");},set:function(v){return desc.set.call(this,rewriteAssetUrl(v));}});}else{var val=typeof el[prop]==="string"?el[prop]:"";Object.defineProperty(el,prop,{configurable:true,enumerable:true,get:function(){return val;},set:function(v){val=rewriteAssetUrl(v);if(typeof this.setAttribute==="function"){this.setAttribute(prop,val);}}});}}catch(_e){}}var doc=window.document||(typeof document!=="undefined"?document:null);if(doc&&typeof doc.createElement==="function"){var origCreateEl=doc.createElement.bind(doc);doc.createElement=function(tagName,options){var el=options!==undefined?origCreateEl(tagName,options):origCreateEl(tagName);var lower=typeof tagName==="string"?tagName.toLowerCase():"";if(el&&(lower==="script"||lower==="link")){patchElProp(el,lower==="script"?"src":"href");}return el;};}})();</script>`;

export function rewriteProxyTextBody(body: string, isHtml: boolean): string {
  // Never mutate minified JS or CSS bundles with regex replacements
  if (!isHtml) {
    return body;
  }

  let rewritten = body.replace(
    /\b(href|src|action|data-src)=(["'])\/(?!\/|accounting(?:\/|$|["'#?]))/gi,
    (_m, attr: string, quote: string) => `${attr}=${quote}/accounting/`,
  );
  rewritten = rewritten.replace(
    /\b(href|src|action|data-src)=(["'])\/(?=["'])/gi,
    (_m, attr: string, quote: string) => `${attr}=${quote}/accounting/`,
  );

  const baseTag = /<base\s/i.test(rewritten) ? "" : `<base href="/accounting/" />`;
  const headInjection = `${baseTag}${ACCOUNTING_IFRAME_SHIM_SCRIPT}`;

  if (/<head\b[^>]*>/i.test(rewritten)) {
    rewritten = rewritten.replace(/<head\b[^>]*>/i, (headTag) => `${headTag}${headInjection}`);
  } else {
    rewritten = `${headInjection}${rewritten}`;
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

  const hasAccountingAccess =
    session.isSystemAdmin ||
    session.effectivePermissions["action.accounting.executive_kpis"] === true ||
    (session.effectivePermissions["can_access_accounting"] === true &&
      session.effectivePermissions["action.view_part_cost"] === true);
  if (!hasAccountingAccess) {
    return c.json(
      {
        error: "Forbidden: your role requires Admin, Bigcapital Accounting & Executive KPIs, or Accounting + Part Cost permissions.",
        code: "FORBIDDEN",
      },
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

  outHeaders.set("X-Rikin-Proxy", "accounting");
  outHeaders.set("Cache-Control", "no-store");

  if (upstreamRes.status === 304) {
    return new Response(null, { status: 204, headers: outHeaders });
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
