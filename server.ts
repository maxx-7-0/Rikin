import http from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getRequestListener } from "@hono/node-server";
import { initDB } from "./src/server/db.js";
import { attachRealtimeWebSocket } from "./src/server/lib/realtime-hub.js";
import app from "./src/server/index.js";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const distDir = resolve(rootDir, "dist");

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

type SqliteParam = string | number | bigint | Uint8Array | null;

function normalizeParam(value: unknown): SqliteParam {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return value as SqliteParam;
}

function createD1Adapter(sqlite: DatabaseSync) {
  const makeStatement = (sql: string, params: unknown[] = []) => {
    const bound = params.map(normalizeParam);
    return {
      bind(...nextParams: unknown[]) {
        return makeStatement(sql, nextParams);
      },
      async all<T = Record<string, unknown>>() {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...bound).map((row) => ({
          ...(row as Record<string, unknown>),
        })) as T[];
        return { results: rows, success: true, meta: {} };
      },
      async first<T = Record<string, unknown>>(colName?: string) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...bound) as Record<string, unknown> | undefined;
        if (!row) return null;
        const plain = { ...row };
        if (colName !== undefined) return (plain[colName] ?? null) as T | null;
        return plain as T;
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const res = stmt.run(...bound);
        return {
          success: true,
          meta: {
            changes: Number(res.changes ?? 0),
            last_row_id: Number(res.lastInsertRowid ?? 0),
          },
        };
      },
    };
  };

  return {
    prepare(sql: string) {
      return makeStatement(sql);
    },
  };
}

function initLocalDatabase() {
  const dataDir = resolve(rootDir, ".data");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "open-fieldservice.sqlite");
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const schemaSql = readFileSync(resolve(rootDir, "src/server/schema.sql"), "utf8");
  sqlite.exec(schemaSql);
  return createD1Adapter(sqlite);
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
    if (distCandidate.startsWith(distDir) && existsSync(distCandidate) && statSync(distCandidate).isFile()) {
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
  const db = initLocalDatabase();
  initDB(db as never);
  const env = { DB: db, CLAWNIFY_LOCAL_OFFLINE_SCOPE: "open-fieldservice" };
  const honoListener = getRequestListener((request) => app.fetch(request, env as never));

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
