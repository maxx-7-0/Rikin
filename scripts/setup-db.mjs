import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { uuidMigration } from "./uuid-migration.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const migrate = args.includes("--migrate-uuids");

function resolveTargetDbPath() {
  let raw = "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--migrate-uuids") continue;
    if (arg === "--db" && args[i + 1]) {
      raw = args[++i];
      break;
    }
    if (arg.startsWith("--db=")) {
      raw = arg.slice("--db=".length);
      break;
    }
    if (!arg.startsWith("--")) {
      raw = arg;
      break;
    }
  }
  const target = raw || (process.env.DATABASE_PATH || "").trim() || "./data/rikin.db";
  const resolved = resolve(root, target);
  if (existsSync(resolved) && statSync(resolved).isDirectory()) {
    return join(resolved, "rikin.db");
  }
  return resolved;
}

const dbPath = resolveTargetDbPath();
mkdirSync(dirname(dbPath), { recursive: true });

const sqlite = new DatabaseSync(dbPath);
sqlite.exec("PRAGMA journal_mode = WAL;");
sqlite.exec("PRAGMA busy_timeout = 5000;");
sqlite.exec("PRAGMA foreign_keys = ON;");

const schema = readFileSync(new URL("../src/server/schema.sql", import.meta.url), "utf8");
const tables = [...schema.matchAll(/^CREATE TABLE IF NOT EXISTS (\w+)/gm)]
  .map((m) => m[1])
  .filter((name) => name !== "_meta");

const catalog = sqlite
  .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'index') AND sql IS NOT NULL")
  .all();

const customTables = catalog.filter(
  (entry) =>
    entry.type === "table" &&
    !tables.includes(entry.name) &&
    entry.name !== "_meta" &&
    !/^sqlite_/.test(entry.name),
);
if (customTables.length) {
  throw new Error(
    "Custom tables require an explicit migration: " + customTables.map((entry) => entry.name).join(", "),
  );
}

const customIndexes = catalog.filter(
  (entry) =>
    entry.type === "index" &&
    !schema.includes(`CREATE INDEX IF NOT EXISTS ${entry.name} `) &&
    !/^sqlite_/.test(entry.name),
);
if (customIndexes.length) {
  throw new Error(
    "Custom indexes require an explicit migration: " + customIndexes.map((entry) => entry.name).join(", "),
  );
}

const existing = Object.fromEntries(
  tables.map((name) => [name, sqlite.prepare(`PRAGMA table_info(${name})`).all()]),
);
const triggers = sqlite
  .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
  .all()
  .map((r) => r.name);

const migration = uuidMigration(schema, existing, triggers);
if (migration) {
  if (!migrate) {
    throw new Error(
      "This database uses integer IDs. Stop the app, back up the SQLite database file, then run npm run db:migrate-uuids. No data was changed.",
    );
  }
  sqlite.exec("BEGIN;");
  try {
    sqlite.exec(migration);
    sqlite.exec("COMMIT;");
  } catch (err) {
    sqlite.exec("ROLLBACK;");
    throw err;
  }
} else {
  sqlite.exec(schema);
}

sqlite.close();
console.log(`Local SQLite database schema is ready (UUID record IDs) at ${dbPath}.`);
