import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { closeLocalDatabase, initDB, openLocalDatabase } from "./src/server/db.js";
import { attachRealtimeWebSocket, closeRealtimeWebSocket } from "./src/server/lib/realtime-hub.js";
import { startReviewQueueWorker, stopReviewQueueWorker } from "./src/server/routes/reviews.js";
import app from "./src/server/index.js";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const distDir = resolve(rootDir, "dist");
const distPrefix = distDir.endsWith(sep) ? distDir : `${distDir}${sep}`;
const publicDir = resolve(rootDir, "public");
const publicPrefix = publicDir.endsWith(sep) ? publicDir : `${publicDir}${sep}`;

function parseServerArgs() {
  let port = Number(process.env.PORT) || 3000;
  let host = process.env.HOST || "0.0.0.0";
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === "--port" || arg === "-p") && args[i + 1]) {
      const parsed = Number(args[++i]);
      if (Number.isFinite(parsed) && parsed > 0) port = parsed;
    } else if (arg.startsWith("--port=")) {
      const parsed = Number(arg.slice("--port=".length));
      if (Number.isFinite(parsed) && parsed > 0) port = parsed;
    } else if ((arg === "--host" || arg === "-H") && args[i + 1]) {
      host = args[++i];
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    }
  }
  return { port, host };
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

function sendFile(res: http.ServerResponse, filePath: string, cacheControl?: string) {
  const ext = extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const body = readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": body.byteLength,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    ...(cacheControl ? { "Cache-Control": cacheControl } : {}),
  });
  res.end(body);
}

function hasLocalDistAsset(pathname: string, allowPublicFallback = false): boolean {
  const safePath = pathname.replace(/^\/+/, "");
  if (!safePath || safePath.includes("..")) return false;
  const distCandidate = resolve(distDir, safePath);
  if (distCandidate.startsWith(distPrefix) && existsSync(distCandidate) && statSync(distCandidate).isFile()) {
    return true;
  }
  if (allowPublicFallback) {
    const publicCandidate = resolve(publicDir, safePath);
    if (publicCandidate.startsWith(publicPrefix) && existsSync(publicCandidate) && statSync(publicCandidate).isFile()) {
      return true;
    }
  }
  return false;
}

function serveStatic(res: http.ServerResponse, pathname: string) {
  const safePath = pathname.replace(/^\/+/, "");
  if (safePath && !safePath.includes("..")) {
    const distCandidate = resolve(distDir, safePath);
    if (distCandidate.startsWith(distPrefix) && existsSync(distCandidate) && statSync(distCandidate).isFile()) {
      const isHashed = pathname.startsWith("/assets/") && !pathname.startsWith("/assets/aistudio/");
      sendFile(res, distCandidate, isHashed ? "public, max-age=31536000, immutable" : "no-cache");
      return;
    }
    const publicCandidate = resolve(publicDir, safePath);
    if (publicCandidate.startsWith(publicPrefix) && existsSync(publicCandidate) && statSync(publicCandidate).isFile()) {
      sendFile(res, publicCandidate, "no-cache");
      return;
    }
    if (safePath === "manifest.json" || safePath === "icon.svg") {
      const rootCandidate = resolve(rootDir, safePath);
      if (existsSync(rootCandidate) && statSync(rootCandidate).isFile()) {
        sendFile(res, rootCandidate, "no-cache");
        return;
      }
    }
  }
  if (pathname.startsWith("/assets/")) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  const indexHtml = resolve(distDir, "index.html");
  if (existsSync(indexHtml)) {
    sendFile(res, indexHtml, "no-cache");
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
}

async function start() {
  const { port, host } = parseServerArgs();
  const sqlite = openLocalDatabase();
  initDB(sqlite);
  // Warm up Pass 1-5 migrations and default admin/customization seed on startup
  try {
    await app.fetch(new Request("http://localhost/api/auth/me"));
  } catch {
    // Non-fatal: e.g. legacy integer DB needing UUID migration
  }

  const honoListener = getRequestListener(async (request) => {
    const cleanHeaders = new Headers(request.headers);
    cleanHeaders.delete("if-none-match");
    cleanHeaders.delete("if-modified-since");
    const cleanReq = new Request(request, { headers: cleanHeaders });
    const res = await app.fetch(cleanReq);
    if (res.status === 304) {
      return new Response(null, { status: 204, headers: res.headers });
    }
    return res;
  });

  const isProd = process.env.NODE_ENV === "production";
  const vite = isProd
    ? null
    : await (await import("vite")).createServer({
        server: { middlewareMode: true, hmr: false },
        appType: "spa",
      });

  const server = http.createServer((req, res) => {
    res.setHeader("Permissions-Policy", "camera=(self), microphone=(self), geolocation=(self), fullscreen=(self)");
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (
      url.pathname === "/api" ||
      url.pathname.startsWith("/api/") ||
      url.pathname === "/accounting" ||
      url.pathname.startsWith("/accounting/") ||
      url.pathname === "/service-worker.js" ||
      url.pathname === "/llms.txt"
    ) {
      void honoListener(req, res);
      return;
    }
    const isAccountingAssetFallbackPath =
      url.pathname.startsWith("/assets/") ||
      url.pathname.startsWith("/favicons/") ||
      url.pathname === "/manifest.json";
    if (isAccountingAssetFallbackPath && !hasLocalDistAsset(url.pathname, Boolean(vite))) {
      req.url = `/accounting${url.pathname}${url.search}`;
      void honoListener(req, res);
      return;
    }
    if (vite) {
      vite.middlewares(req, res);
    } else {
      serveStatic(res, url.pathname);
    }
  });

  attachRealtimeWebSocket(server);
  startReviewQueueWorker();

  server.listen(port, host, () => {
    console.log(`Rikin listening on http://${host}:${port}`);
    if (isProd) {
      if (!(process.env.SETTINGS_ENCRYPTION_KEY || "").trim()) {
        console.warn(
          "[security] SETTINGS_ENCRYPTION_KEY is not set; using auto-generated vault key stored in SQLite _meta.",
        );
      }
      if (process.env.ALLOW_AGENT_BYPASS === "true") {
        console.warn(
          "[security] ALLOW_AGENT_BYPASS=true is enabled in production. Disable this on public deployments.",
        );
      }
      try {
        const defaultAdmin = sqlite
          .prepare("SELECT must_change_password FROM users WHERE lower(username) = 'admin' AND is_active = 1 LIMIT 1")
          .get() as { must_change_password?: number } | undefined;
        if (defaultAdmin && Number(defaultAdmin.must_change_password) === 1) {
          console.warn(
            "[security] Seeded admin account is still using default credentials. Sign in and change password/PIN or set ADMIN_PASSWORD and ADMIN_PIN.",
          );
        }
      } catch {
        // ignore if users table is not initialized yet
      }
    }
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down Rikin...`);
    const forceTimer = setTimeout(() => {
      closeLocalDatabase();
      process.exit(1);
    }, 8000);
    forceTimer.unref?.();

    stopReviewQueueWorker();
    closeRealtimeWebSocket();
    server.close(() => {
      closeLocalDatabase();
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
