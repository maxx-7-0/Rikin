import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface DBEnv {
  DB?: DatabaseSync;
}

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

type SqliteParam = string | number | bigint | Uint8Array | null;

let activeDb: DatabaseSync | null = null;
let activeDbPath: string | null = null;

function resolveWorkspaceRoot(): string {
  return process.cwd();
}

export function resolveDatabasePath(): string {
  const root = resolveWorkspaceRoot();
  const configured = (process.env.DATABASE_PATH || "").trim();
  if (configured) {
    return resolve(root, configured);
  }
  return resolve(root, "data", "ofs.db");
}

function migrateLegacyDatabaseIfNeeded(targetDbPath: string): void {
  if (existsSync(targetDbPath)) return;
  const root = resolveWorkspaceRoot();
  const legacyPath = resolve(root, ".data", "open-fieldservice.sqlite");
  if (!existsSync(legacyPath) || resolve(legacyPath) === resolve(targetDbPath)) {
    return;
  }
  mkdirSync(dirname(targetDbPath), { recursive: true });
  copyFileSync(legacyPath, targetDbPath);
  for (const suffix of ["-wal", "-shm"]) {
    const legacySidecar = `${legacyPath}${suffix}`;
    if (existsSync(legacySidecar)) {
      copyFileSync(legacySidecar, `${targetDbPath}${suffix}`);
    }
  }
  console.log(`Migrated legacy SQLite database to ${targetDbPath}`);
}

export function openLocalDatabase(customPath?: string): DatabaseSync {
  const dbPath = customPath ? resolve(customPath) : resolveDatabasePath();
  if (activeDb && activeDbPath === dbPath) {
    return activeDb;
  }
  if (!customPath) {
    migrateLegacyDatabaseIfNeeded(dbPath);
  }
  mkdirSync(dirname(dbPath), { recursive: true });

  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  const schemaPath = resolve(resolveWorkspaceRoot(), "src/server/schema.sql");
  if (existsSync(schemaPath)) {
    const schemaSql = readFileSync(schemaPath, "utf8");
    sqlite.exec(schemaSql);
  }

  activeDb = sqlite;
  activeDbPath = dbPath;
  return sqlite;
}

export function initDB(arg?: DatabaseSync | DBEnv): DatabaseSync {
  if (arg && typeof (arg as DatabaseSync).prepare === "function") {
    const db = arg as DatabaseSync;
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    activeDb = db;
    return db;
  }
  if (arg && typeof arg === "object" && "DB" in arg && arg.DB && typeof arg.DB.prepare === "function") {
    return initDB(arg.DB);
  }
  return openLocalDatabase();
}

export function getRawDatabase(): DatabaseSync {
  if (activeDb) return activeDb;
  return openLocalDatabase();
}

export function closeLocalDatabase(): void {
  if (!activeDb) return;
  try {
    activeDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // ignore checkpoint errors if DB is already closing or read-only
  }
  try {
    activeDb.close();
  } catch {
    // ignore close errors during shutdown
  }
  activeDb = null;
  activeDbPath = null;
}

export function assertBindable(params: unknown[]): void {
  for (let i = 0; i < params.length; i++) {
    const v = params[i];
    if (v === null || v === undefined) continue;
    const t = typeof v;
    if (t === "string" || t === "number" || t === "boolean" || t === "bigint") continue;
    if (v instanceof Uint8Array || v instanceof ArrayBuffer) continue;
    let preview = String(v);
    try {
      const s = JSON.stringify(v);
      preview = s.length > 80 ? `${s.slice(0, 77)}...` : s;
    } catch {
      // keep String(v)
    }
    throw new TypeError(
      `db: param [${i}] is ${t} — SQLite only binds scalars. Wrap objects with json(value). Got: ${preview}`,
    );
  }
}

function normalizeParam(value: unknown): SqliteParam {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return value as SqliteParam;
}

function bindParams(params: unknown[]): SqliteParam[] {
  assertBindable(params);
  return params.map(normalizeParam);
}

export function json<T = unknown>(value: T): string | null {
  if (value === null || value === undefined) return null;
  return JSON.stringify(value);
}

export async function query<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const db = getRawDatabase();
  const bound = bindParams(params);
  const rows = db.prepare(sql).all(...bound);
  return rows.map((row) => ({ ...(row as Record<string, unknown>) })) as T[];
}

export async function get<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  const db = getRawDatabase();
  const bound = bindParams(params);
  const row = db.prepare(sql).get(...bound) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return { ...row } as T;
}

export async function run(
  sql: string,
  params: unknown[] = [],
): Promise<RunResult> {
  const db = getRawDatabase();
  const bound = bindParams(params);
  const res = db.prepare(sql).run(...bound);
  return {
    changes: Number(res.changes ?? 0),
    lastInsertRowid: Number(res.lastInsertRowid ?? 0),
  };
}
