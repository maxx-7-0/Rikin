import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { initDB, openLocalDatabase } from "./src/server/db.js";
import { attachRealtimeWebSocket } from "./src/server/lib/realtime-hub.js";
import app from "./src/server/index.js";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const distDir = resolve(rootDir, "dist");
const distPrefix = distDir.endsWith(sep) ? distDir : `${distDir}${sep}`;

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
    ...(cacheControl ? { "Cache-Control": cacheControl } : {}),
  });
  res.end(body);
}

function serveStatic(res: http.ServerResponse, pathname: string) {
  const safePath = pathname.replace(/^\/+/, "");
  if (safePath && !safePath.includes("..")) {
    const distCandidate = resolve(distDir, safePath);
    if (distCandidate.startsWith(distPrefix) && existsSync(distCandidate) && statSync(distCandidate).isFile()) {
      const isHashed = pathname.startsWith("/assets/");
      sendFile(res, distCandidate, isHashed ? "public, max-age=31536000, immutable" : "no-cache");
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
  const indexHtml = resolve(distDir, "index.html");
  if (existsSync(indexHtml)) {
    sendFile(res, indexHtml, "no-cache");
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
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

  const honoListener = getRequestListener((request) => app.fetch(request));

  const isProd = process.env.NODE_ENV === "production";
  const vite = isProd
    ? null
    : await (await import("vite")).createServer({
        server: { middlewareMode: true, hmr: false },
        appType: "spa",
      });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (
      url.pathname === "/api" ||
      url.pathname.startsWith("/api/") ||
      url.pathname === "/service-worker.js" ||
      url.pathname === "/llms.txt"
    ) {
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

  server.listen(port, host, () => {
    console.log(`OpenFieldService listening on http://${host}:${port}`);
  });
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
