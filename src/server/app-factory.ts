import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Env } from "hono";
import { getRawDatabase, type DBEnv } from "./db.js";

export { OpenAPIHono, createRoute, z };

export type AppEnv = {
  Bindings: DBEnv;
};

export interface OfflineOptions {
  routes: readonly string[];
  version?: string;
  cachePrefix?: string;
  maxEntries?: number;
  unavailableMessage?: string;
}

export interface CreateAppOptions {
  title?: string;
  version?: string;
  description?: string;
  db?: boolean;
  discovery?: boolean;
  offline?: OfflineOptions;
}

const DEFAULT_CACHE_PREFIX = "rikin-offline";
const DEFAULT_VERSION = "v1";
const DEFAULT_MAX_ENTRIES = 150;
const DEFAULT_UNAVAILABLE_MSG =
  "This data is not available offline yet. Open it once while connected.";

const SAFE_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function compileOfflineRoutePattern(route: string): string {
  const trimmed = route.trim();
  if (!trimmed.startsWith("/api/") || trimmed.includes("*") || trimmed.includes("?")) {
    throw new Error(`Invalid offline route pattern: ${JSON.stringify(route)}`);
  }
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length < 2) {
    throw new Error(`Offline route pattern is too broad: ${JSON.stringify(route)}`);
  }
  if (segments.length === 2 && segments[1].startsWith(":")) {
    throw new Error(`Wildcard top-level parameter is not allowed in offline routes: ${JSON.stringify(route)}`);
  }
  const regexSegments = segments.map((seg) => {
    if (seg.startsWith(":")) {
      return "[^/]+";
    }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  return `^/${regexSegments.join("/")}$`;
}

export function renderOfflineServiceWorker(opts: OfflineOptions): string {
  if (!opts || !Array.isArray(opts.routes) || opts.routes.length === 0) {
    throw new Error("Offline options must declare at least one allowlisted /api/... route.");
  }
  const cachePrefix = opts.cachePrefix ?? DEFAULT_CACHE_PREFIX;
  const version = opts.version ?? DEFAULT_VERSION;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const unavailableMessage = opts.unavailableMessage ?? DEFAULT_UNAVAILABLE_MSG;

  if (!SAFE_TOKEN.test(cachePrefix) || cachePrefix.length > 64) {
    throw new Error(`Invalid offline cachePrefix: ${JSON.stringify(cachePrefix)}`);
  }
  if (!SAFE_TOKEN.test(version) || version.length > 32) {
    throw new Error(`Invalid offline version: ${JSON.stringify(version)}`);
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 1000) {
    throw new Error(`Invalid offline maxEntries: ${JSON.stringify(maxEntries)}`);
  }

  const patterns = opts.routes.map(compileOfflineRoutePattern);

  return `// Rikin standalone offline Service Worker
const CACHE_PREFIX = ${JSON.stringify(`${cachePrefix}-`)};
const SHELL_CACHE = ${JSON.stringify(`${cachePrefix}-shell-${version}`)};
const DATA_CACHE = ${JSON.stringify(`${cachePrefix}-data-${version}`)};
const DISABLED_CACHE = "rikin-offline-disabled";
const OFFLINE_HEADER = "X-Rikin-Offline";
const UNAVAILABLE_MESSAGE = ${JSON.stringify(unavailableMessage)};
const DATA_PATTERNS = ${JSON.stringify(patterns)}.map((src) => new RegExp(src));
const MAX_DATA_ENTRIES = ${maxEntries};
const SHELL_ROOT_PATHS = new Set(["/", "/manifest.webmanifest", "/icon.svg", "/favicon.ico", "/favicon.png"]);
const STATIC_ASSET_EXT = /\\.(?:js|mjs|css|woff2?|ttf|otf|svg|png|jpe?g|webp|ico)$/i;

function isBypassedPath(pathname) {
  return (
    pathname === "/api/events" ||
    pathname.startsWith("/api/events/") ||
    pathname === "/accounting" ||
    pathname.startsWith("/accounting/") ||
    pathname.startsWith("/favicons/") ||
    pathname === "/manifest.json"
  );
}

function isNonCacheableProxyResponse(res) {
  if (!res) return true;
  if (res.headers.get("X-Rikin-Proxy") === "accounting") return true;
  const cc = (res.headers.get("Cache-Control") || "").toLowerCase();
  return cc.includes("no-store");
}

const SENSITIVE_SW_PATH_RE =
  /^\\/api\\/(?:admin|settings|vault|stripe|payments|payment-methods|invoices|billing|webhooks|terminal|audit-log|auth)(?:\\/|$)|^\\/api\\/(?:tickets|jobs|invoices)\\/[^/]+\\/(?:payments|payment-attempts|terminal|checkout|refund|void|pay)(?:\\/|$)/i;

const SW_COST_REDACTED_KEYS = new Set([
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

function stripSwCostFields(val, depth) {
  if (depth > 8 || val === null || val === undefined || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map((item) => stripSwCostFields(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (SW_COST_REDACTED_KEYS.has(k)) continue;
    out[k] = stripSwCostFields(v, depth + 1);
  }
  return out;
}

async function sanitizeResponseForSwCache(res) {
  try {
    const ct = (res.headers.get("Content-Type") || "").toLowerCase();
    if (!ct.includes("application/json")) return res.clone();
    const json = await res.clone().json();
    const cleaned = stripSwCostFields(json, 0);
    const headers = new Headers(res.headers);
    headers.delete("Content-Length");
    return new Response(JSON.stringify(cleaned), {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  } catch {
    return null;
  }
}

function isAllowedDataPath(pathname) {
  if (SENSITIVE_SW_PATH_RE.test(pathname)) return false;
  return DATA_PATTERNS.some((re) => re.test(pathname));
}

function isShellAssetPath(pathname) {
  if (pathname === "/service-worker.js" || pathname.startsWith("/api/") || isBypassedPath(pathname)) return false;
  if (SHELL_ROOT_PATHS.has(pathname)) return true;
  return (pathname.startsWith("/assets/") || pathname.startsWith("/icons/")) && STATIC_ASSET_EXT.test(pathname);
}

async function isOfflineEnabled() {
  try {
    return !(await caches.keys()).includes(DISABLED_CACHE);
  } catch {
    return true;
  }
}

async function trimCache(cache, maxItems) {
  const keys = await cache.keys();
  if (keys.length <= maxItems) return;
  const excess = keys.length - maxItems;
  for (let i = 0; i < excess; i++) {
    await cache.delete(keys[i]);
  }
}

async function purgeOfflineDataCaches() {
  const names = await caches.keys();
  await Promise.all(
    names
      .filter((n) => n.startsWith(CACHE_PREFIX) && n !== SHELL_CACHE)
      .map((n) => caches.delete(n)),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(["/"]).catch(() => undefined)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((n) => n.startsWith(CACHE_PREFIX) && n !== SHELL_CACHE && n !== DATA_CACHE)
            .map((n) => caches.delete(n)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "CLEAR_OFFLINE_DATA") {
    event.waitUntil(purgeOfflineDataCaches());
  } else if (data.type === "SYNC_SHELL_ASSETS" && Array.isArray(data.urls)) {
    event.waitUntil(
      caches.open(SHELL_CACHE).then(async (cache) => {
        for (const u of data.urls.slice(0, 60)) {
          if (typeof u === "string" && u.startsWith("/")) {
            await cache.add(u).catch(() => undefined);
          }
        }
      }),
    );
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isBypassedPath(url.pathname)) return;
  if (req.referrer) {
    try {
      const refUrl = new URL(req.referrer);
      if (
        refUrl.origin === self.location.origin &&
        (refUrl.pathname === "/accounting" || refUrl.pathname.startsWith("/accounting/"))
      ) {
        return;
      }
    } catch {}
  }

  if (url.pathname.startsWith("/api/")) {
    if (url.pathname === "/api/events" || url.pathname.startsWith("/api/events/")) return;
    if (!isAllowedDataPath(url.pathname)) return;
    event.respondWith(
      (async () => {
        try {
          const networkRes = await fetch(req);
          if (networkRes.status === 401 || networkRes.status === 403) {
            await purgeOfflineDataCaches().catch(() => undefined);
            return networkRes;
          }
          if (networkRes.ok && !isNonCacheableProxyResponse(networkRes) && (await isOfflineEnabled())) {
            const safeRes = await sanitizeResponseForSwCache(networkRes);
            if (safeRes) {
              const cache = await caches.open(DATA_CACHE);
              await cache.put(req, safeRes);
              await trimCache(cache, MAX_DATA_ENTRIES).catch(() => undefined);
            }
          }
          return networkRes;
        } catch {
          if (await isOfflineEnabled()) {
            const cache = await caches.open(DATA_CACHE);
            const cached = await cache.match(req);
            if (cached) {
              const headers = new Headers(cached.headers);
              headers.set(OFFLINE_HEADER, "true");
              return new Response(cached.body, {
                status: cached.status,
                statusText: cached.statusText,
                headers,
              });
            }
          }
          return new Response(JSON.stringify({ error: UNAVAILABLE_MESSAGE }), {
            status: 503,
            headers: { "Content-Type": "application/json", [OFFLINE_HEADER]: "true" },
          });
        }
      })(),
    );
    return;
  }

  if (req.mode === "navigate" || isShellAssetPath(url.pathname)) {
    event.respondWith(
      (async () => {
        try {
          const networkRes = await fetch(req);
          if (networkRes.ok && !isNonCacheableProxyResponse(networkRes)) {
            const cache = await caches.open(SHELL_CACHE);
            await cache.put(req, networkRes.clone()).catch(() => undefined);
          }
          return networkRes;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          const cached = (await cache.match(req)) || (req.mode === "navigate" ? await cache.match("/") : undefined);
          if (cached) return cached;
          return new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } });
        }
      })(),
    );
  }
});
`;
}

function toOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

const OWN_PATHS = new Set(["/api/openapi.json", "/llms.txt"]);

function collectApiRoutes<E extends Env>(app: OpenAPIHono<E>): Array<{ method: string; path: string }> {
  const seen = new Set<string>();
  const out: Array<{ method: string; path: string }> = [];
  for (const r of app.routes ?? []) {
    if (!r || typeof r.path !== "string" || typeof r.method !== "string") continue;
    if (r.method === "ALL" || !r.path.startsWith("/api") || OWN_PATHS.has(r.path)) continue;
    const method = r.method.toUpperCase();
    const key = `${method} ${r.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method, path: r.path });
  }
  return out;
}

function buildOpenApiDocument<E extends Env>(app: OpenAPIHono<E>, opts: CreateAppOptions) {
  const config = {
    openapi: "3.1.0" as const,
    info: {
      title: opts.title ?? "Rikin API",
      version: opts.version ?? "1.0.0",
      ...(opts.description ? { description: opts.description } : {}),
    },
  };
  try {
    return app.getOpenAPI31Document(config);
  } catch {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const r of collectApiRoutes(app)) {
      const p = toOpenApiPath(r.path);
      (paths[p] ??= {})[r.method.toLowerCase()] = {
        responses: { "200": { description: "OK" } },
      };
    }
    return { ...config, paths };
  }
}

function buildLlmsTxt<E extends Env>(app: OpenAPIHono<E>, opts: CreateAppOptions): string {
  const doc = buildOpenApiDocument(app, opts);
  const title = doc.info?.title || opts.title || "Rikin API";
  const lines = [`# ${title}`];
  const summary = doc.info?.description || opts.description;
  if (summary) lines.push("", `> ${summary}`);

  const entries: string[] = [];
  const seen = new Set<string>();
  for (const [path, ops] of Object.entries(doc.paths ?? {})) {
    for (const [method, op] of Object.entries((ops || {}) as Record<string, { summary?: string; description?: string }>)) {
      const key = `${method.toUpperCase()} ${path}`;
      seen.add(key);
      const note = op?.summary || op?.description;
      entries.push(`- \`${key}\`${note ? ` — ${note}` : ""}`);
    }
  }
  for (const r of collectApiRoutes(app)) {
    const oapiPath = toOpenApiPath(r.path);
    if (!seen.has(`${r.method} ${oapiPath}`)) {
      entries.push(`- \`${r.method} ${r.path}\``);
    }
  }
  if (entries.length) {
    lines.push("", "## API", ...entries);
  }
  lines.push("", "Full machine-readable spec: [/api/openapi.json](/api/openapi.json)");
  return `${lines.join("\n")}\n`;
}

export function createApp<E extends Env = AppEnv>(opts: CreateAppOptions = {}): OpenAPIHono<E> {
  const app = new OpenAPIHono<E>();

  if (opts.db !== false) {
    app.use("*", async (_c, next) => {
      getRawDatabase();
      await next();
    });
  }

  if (opts.offline) {
    const swScript = renderOfflineServiceWorker(opts.offline);
    app.get("/service-worker.js", () =>
      new Response(swScript, {
        status: 200,
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-cache",
          "Service-Worker-Allowed": "/",
          "X-Content-Type-Options": "nosniff",
        },
      }),
    );
  }

  if (opts.discovery !== false) {
    app.get("/api/openapi.json", (c) => c.json(buildOpenApiDocument(app, opts)));
    app.get("/llms.txt", (c) =>
      c.text(buildLlmsTxt(app, opts), 200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      }),
    );
    app.notFound((c) => {
      if (!c.req.path.startsWith("/api")) {
        return c.text("404 Not Found", 404);
      }
      return c.json(
        {
          error: "not_found",
          message: `No route for ${c.req.method} ${c.req.path} on this app.`,
          hint: "GET /llms.txt lists every endpoint; GET /api/openapi.json has full request/response schemas.",
        },
        404,
      );
    });
  }

  app.onError((err, c) => {
    const scrub = (text: string): string =>
      text
        .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
        .replace(/\b(?:sk|pk|rk|whsec|bc|AIza)[_-]?[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_KEY]");
    const rawMsg = err instanceof Error ? err.message : String(err ?? "Unknown error");
    const rawStack = err instanceof Error && err.stack ? err.stack : "";
    const safeMsg = scrub(rawMsg);
    const safeStack = rawStack ? scrub(rawStack) : "";
    console.error(`[HTTP 500] ${c.req.method} ${c.req.path}: ${safeMsg}${safeStack ? `\n${safeStack}` : ""}`);
    if (c.req.path.startsWith("/api/")) {
      return c.json({ error: "Internal server error." }, 500);
    }
    return c.text("Internal server error.", 500);
  });

  return app;
}
