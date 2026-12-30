import { randomUUID } from "node:crypto";
import { get, getRawDatabase, query, run } from "../db.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export type AccountingEntityType = "customer" | "invoice" | "estimate" | "payment" | "bill";

export const BIGCAPITAL_API_PATHS = {
  customers: "/api/customers",
  saleInvoices: "/api/sale-invoices",
  paymentsReceived: "/api/payments-received",
  saleEstimates: "/api/sale-estimates",
  bills: "/api/bills",
  accounts: "/api/accounts",
  organizationCurrent: "/api/organization/current",
} as const;

export interface AccountingAccountMappingSlot {
  id: string;
  name: string;
}

export interface AccountingAccountMappings {
  parts_revenue?: AccountingAccountMappingSlot;
  labor_revenue?: AccountingAccountMappingSlot;
  diagnostic_fees?: AccountingAccountMappingSlot;
  sales_tax_liability?: AccountingAccountMappingSlot;
  clearing_stripe?: AccountingAccountMappingSlot;
  clearing_cash?: AccountingAccountMappingSlot;
  clearing_check?: AccountingAccountMappingSlot;
}

export interface BigcapitalAccountOption {
  id: string;
  name: string;
  code?: string;
  account_type?: string;
}

export interface AccountingSettingsRow {
  id: number;
  enabled: number;
  bigcapital_url: string;
  api_key: string;
  auto_sync_invoices: number;
  auto_sync_customers: number;
  auto_sync_bills: number;
  account_mappings_json?: string;
  last_sync_at: string | null;
  last_error: string | null;
}

export interface AccountingSyncMapRow {
  id: string;
  entity_type: AccountingEntityType;
  local_id: string;
  external_id: string;
  sync_status: "synced" | "failed";
  last_synced_at: string;
  error_message: string | null;
}

export interface AccountingSettingsPublic {
  enabled: boolean;
  accounting_enabled: boolean;
  bigcapital_url: string;
  api_key_masked: string;
  has_api_key: boolean;
  auto_sync_invoices: boolean;
  auto_sync_customers: boolean;
  auto_sync_bills: boolean;
  account_mappings: AccountingAccountMappings;
  last_sync_at: string | null;
  last_error: string | null;
}

let schemaDbRef: unknown = null;

export async function ensureAccountingSchema(): Promise<void> {
  const db = getRawDatabase();
  if (schemaDbRef === db) return;

  await run(`
    CREATE TABLE IF NOT EXISTS accounting_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      bigcapital_url TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      auto_sync_invoices INTEGER NOT NULL DEFAULT 1,
      auto_sync_customers INTEGER NOT NULL DEFAULT 1,
      auto_sync_bills INTEGER NOT NULL DEFAULT 1,
      account_mappings_json TEXT NOT NULL DEFAULT '{}',
      last_sync_at TEXT,
      last_error TEXT
    )
  `);
  const cols = await query<{ name: string }>("PRAGMA table_info(accounting_settings)");
  if (!cols.some((c) => c.name === "account_mappings_json")) {
    await run("ALTER TABLE accounting_settings ADD COLUMN account_mappings_json TEXT NOT NULL DEFAULT '{}'");
  }
  await run("INSERT OR IGNORE INTO accounting_settings (id) VALUES (1)");

  await run(`
    CREATE TABLE IF NOT EXISTS accounting_sync_map (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      entity_type TEXT NOT NULL CHECK(entity_type IN ('customer','invoice','estimate','payment','bill')),
      local_id TEXT NOT NULL,
      external_id TEXT NOT NULL DEFAULT '',
      sync_status TEXT NOT NULL DEFAULT 'synced' CHECK(sync_status IN ('synced','failed')),
      last_synced_at TEXT NOT NULL,
      error_message TEXT,
      UNIQUE(entity_type, local_id)
    )
  `);
  const syncMapDdl = await get<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'accounting_sync_map'",
  );
  if (syncMapDdl?.sql && !syncMapDdl.sql.includes("'estimate'")) {
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec("DROP TABLE IF EXISTS accounting_sync_map_v2_tmp");
      db.exec(`
        CREATE TABLE accounting_sync_map_v2_tmp (
          id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
          entity_type TEXT NOT NULL CHECK(entity_type IN ('customer','invoice','estimate','payment','bill')),
          local_id TEXT NOT NULL,
          external_id TEXT NOT NULL DEFAULT '',
          sync_status TEXT NOT NULL DEFAULT 'synced' CHECK(sync_status IN ('synced','failed')),
          last_synced_at TEXT NOT NULL,
          error_message TEXT,
          UNIQUE(entity_type, local_id)
        )
      `);
      db.exec(`
        INSERT INTO accounting_sync_map_v2_tmp (id, entity_type, local_id, external_id, sync_status, last_synced_at, error_message)
        SELECT id, entity_type, local_id, external_id, sync_status, last_synced_at, error_message
        FROM accounting_sync_map
      `);
      db.exec("DROP TABLE accounting_sync_map");
      db.exec("ALTER TABLE accounting_sync_map_v2_tmp RENAME TO accounting_sync_map");
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }
  await run(
    "CREATE INDEX IF NOT EXISTS idx_accounting_sync_map_status ON accounting_sync_map(sync_status, last_synced_at DESC)",
  );

  schemaDbRef = db;
}

export function parseAccountMappings(rawJson: string | null | undefined): AccountingAccountMappings {
  const empty: AccountingAccountMappings = {};
  if (!rawJson) return empty;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return empty;
    const keys: Array<keyof AccountingAccountMappings> = [
      "parts_revenue",
      "labor_revenue",
      "diagnostic_fees",
      "sales_tax_liability",
      "clearing_stripe",
      "clearing_cash",
      "clearing_check",
    ];
    for (const k of keys) {
      const slot = parsed[k];
      if (slot && typeof slot === "object") {
        const rec = slot as Record<string, unknown>;
        const id = String(rec.id ?? "").trim();
        const name = String(rec.name ?? "").trim();
        if (id || name) {
          empty[k] = { id, name };
        }
      }
    }
  } catch {
    // ignore malformed JSON
  }
  return empty;
}

export function maskApiKey(rawKey: string | null | undefined): string {
  const key = (rawKey || "").trim();
  if (!key) return "";
  if (key.length <= 4) return "••••••••";
  if (key.startsWith("bc_") && key.length > 7) {
    return `bc_••••••••${key.slice(-4)}`;
  }
  if (key.length > 8) {
    return `${key.slice(0, 3)}••••••••${key.slice(-4)}`;
  }
  return `••••••••${key.slice(-4)}`;
}

export function isMaskedApiKeySubmission(submitted: string | undefined, existingKey: string): boolean {
  if (submitted === undefined) return true;
  const trimmed = submitted.trim();
  if (!trimmed) return true;
  if (trimmed.includes("••••") || trimmed.includes("****")) return true;
  const currentMask = maskApiKey(existingKey);
  if (currentMask && trimmed === currentMask) return true;
  return false;
}

export function validateBigcapitalUrl(
  rawUrl: string,
  requireNonEmpty: boolean,
): { ok: true; url: string } | { ok: false; error: string } {
  const cleaned = (rawUrl || "").trim().replace(/\/+$/, "");
  if (!cleaned) {
    if (requireNonEmpty) {
      return { ok: false, error: "Bigcapital Internal URL is required when Accounting integration is enabled." };
    }
    return { ok: true, url: "" };
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return { ok: false, error: "Bigcapital Internal URL must be a valid http:// or https:// URL." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Bigcapital Internal URL must start with http:// or https://." };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "Bigcapital Internal URL must not embed credentials." };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    return { ok: false, error: "Bigcapital Internal URL must include a valid host." };
  }

  // Reject link-local & cloud instance metadata hosts while permitting Docker/LAN/localhost URLs
  if (
    hostname === "0.0.0.0" ||
    hostname === "metadata.google.internal" ||
    hostname.endsWith(".metadata.google.internal") ||
    hostname === "169.254.169.254" ||
    hostname.startsWith("169.254.") ||
    hostname.startsWith("fe80:") ||
    hostname.startsWith("::ffff:169.254.")
  ) {
    return { ok: false, error: "This Bigcapital URL host is restricted for security reasons." };
  }

  const normalizedPath = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") : "";
  return { ok: true, url: `${parsed.origin}${normalizedPath}` };
}

export async function getAccountingSettingsRow(): Promise<AccountingSettingsRow> {
  await ensureAccountingSchema();
  const row = await get<AccountingSettingsRow>("SELECT * FROM accounting_settings WHERE id = 1");
  if (row) return row;
  await run("INSERT OR IGNORE INTO accounting_settings (id) VALUES (1)");
  return (await get<AccountingSettingsRow>("SELECT * FROM accounting_settings WHERE id = 1"))!;
}

export async function isAccountingActive(): Promise<boolean> {
  try {
    const row = await getAccountingSettingsRow();
    return Number(row.enabled) === 1 && row.bigcapital_url.trim().length > 0;
  } catch {
    return false;
  }
}

export function formatAccountingSettingsPublic(row: AccountingSettingsRow): AccountingSettingsPublic {
  const url = (row.bigcapital_url || "").trim();
  const key = (row.api_key || "").trim();
  const enabled = Number(row.enabled) === 1;
  return {
    enabled,
    accounting_enabled: enabled && url.length > 0,
    bigcapital_url: url,
    api_key_masked: maskApiKey(key),
    has_api_key: key.length > 0,
    auto_sync_invoices: Number(row.auto_sync_invoices) === 1,
    auto_sync_customers: Number(row.auto_sync_customers) === 1,
    auto_sync_bills: Number(row.auto_sync_bills) === 1,
    account_mappings: parseAccountMappings(row.account_mappings_json),
    last_sync_at: row.last_sync_at ?? null,
    last_error: row.last_error ?? null,
  };
}

export async function fetchBigcapitalAccounts(overrides?: {
  bigcapital_url?: string;
  api_key?: string;
}): Promise<{ ok: boolean; accounts: BigcapitalAccountOption[]; error?: string }> {
  const saved = await getAccountingSettingsRow();
  const rawUrl = overrides?.bigcapital_url !== undefined ? overrides.bigcapital_url : saved.bigcapital_url;
  const urlCheck = validateBigcapitalUrl(rawUrl, true);
  if (!urlCheck.ok) {
    return { ok: false, accounts: [], error: urlCheck.error };
  }
  const apiKey = isMaskedApiKeySubmission(overrides?.api_key, saved.api_key)
    ? saved.api_key
    : (overrides?.api_key || "").trim();

  try {
    const res = await bigcapitalRequest({
      baseUrl: urlCheck.url,
      apiKey,
      method: "GET",
      path: BIGCAPITAL_API_PATHS.accounts,
      timeoutMs: 8_000,
    });
    if (!res.ok) {
      return { ok: false, accounts: [], error: res.errorText || `HTTP ${res.status} fetching accounts` };
    }
    const rawList = Array.isArray(res.data)
      ? res.data
      : res.data && typeof res.data === "object"
        ? (res.data as Record<string, unknown>).accounts ??
          (res.data as Record<string, unknown>).data ??
          []
        : [];
    const accounts: BigcapitalAccountOption[] = Array.isArray(rawList)
      ? rawList
          .map((item) => {
            if (!item || typeof item !== "object") return null;
            const rec = item as Record<string, unknown>;
            const id = String(rec.id ?? rec.account_id ?? "").trim();
            const name = String(rec.name ?? rec.account_name ?? "").trim();
            if (!id && !name) return null;
            return {
              id: id || name,
              name: name || `Account ${id}`,
              code: rec.code ? String(rec.code).trim() : undefined,
              account_type: rec.account_type ? String(rec.account_type).trim() : undefined,
            } as BigcapitalAccountOption;
          })
          .filter((x): x is BigcapitalAccountOption => Boolean(x))
      : [];
    return { ok: true, accounts };
  } catch (err) {
    return {
      ok: false,
      accounts: [],
      error: err instanceof Error ? err.message : "Unable to reach Bigcapital accounts endpoint",
    };
  }
}

export async function listAccountingSyncRecords(limit = 50): Promise<{
  failed: AccountingSyncMapRow[];
  recent: AccountingSyncMapRow[];
  counts: { synced: number; failed: number };
}> {
  await ensureAccountingSchema();
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const [failed, recent, countRows] = await Promise.all([
    query<AccountingSyncMapRow>(
      "SELECT * FROM accounting_sync_map WHERE sync_status = 'failed' ORDER BY last_synced_at DESC LIMIT ?",
      [safeLimit],
    ),
    query<AccountingSyncMapRow>(
      "SELECT * FROM accounting_sync_map ORDER BY last_synced_at DESC LIMIT ?",
      [safeLimit],
    ),
    query<{ sync_status: string; n: number }>(
      "SELECT sync_status, COUNT(*) AS n FROM accounting_sync_map GROUP BY sync_status",
    ),
  ]);

  let synced = 0;
  let failedCount = 0;
  for (const r of countRows) {
    if (r.sync_status === "synced") synced = Number(r.n || 0);
    if (r.sync_status === "failed") failedCount = Number(r.n || 0);
  }
  const sanitizeRow = (row: AccountingSyncMapRow): AccountingSyncMapRow => ({
    ...row,
    error_message: row.error_message ? normalizeStoredBigcapitalError(row.error_message) : null,
  });
  return {
    failed: failed.map(sanitizeRow),
    recent: recent.map(sanitizeRow),
    counts: { synced, failed: failedCount },
  };
}

async function recordSyncMap(params: {
  entityType: AccountingEntityType;
  localId: string;
  externalId: string;
  status: "synced" | "failed";
  errorMessage?: string | null;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  await run(
    `INSERT INTO accounting_sync_map (id, entity_type, local_id, external_id, sync_status, last_synced_at, error_message)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(entity_type, local_id) DO UPDATE SET
       external_id = CASE WHEN excluded.external_id != '' THEN excluded.external_id ELSE accounting_sync_map.external_id END,
       sync_status = excluded.sync_status,
       last_synced_at = excluded.last_synced_at,
       error_message = excluded.error_message`,
    [
      randomUUID(),
      params.entityType,
      params.localId,
      params.externalId,
      params.status,
      nowIso,
      params.status === "synced" ? null : (params.errorMessage || "Sync failed").slice(0, 500),
    ],
  );

  if (params.status === "synced") {
    await run("UPDATE accounting_settings SET last_sync_at = ?, last_error = NULL WHERE id = 1", [nowIso]);
  } else {
    await run("UPDATE accounting_settings SET last_error = ? WHERE id = 1", [
      (params.errorMessage || "Bigcapital sync error").slice(0, 500),
    ]);
  }
}

export function parsePositiveIntId(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function extractExternalIntegerId(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;
  const direct = parsePositiveIntId(obj.id);
  if (direct !== null) return direct;
  const nestedKeys = [
    "data",
    "customer",
    "contact",
    "saleInvoice",
    "sale_invoice",
    "invoice",
    "saleEstimate",
    "sale_estimate",
    "estimate",
    "paymentReceive",
    "payment_receive",
    "payment",
    "bill",
  ];
  for (const key of nestedKeys) {
    const nested = obj[key];
    if (nested && typeof nested === "object") {
      const rec = nested as Record<string, unknown>;
      const nid = parsePositiveIntId(rec.id);
      if (nid !== null) return nid;
      if (rec.data && typeof rec.data === "object") {
        const deepId = parsePositiveIntId((rec.data as Record<string, unknown>).id);
        if (deepId !== null) return deepId;
      }
    }
  }
  return null;
}

const CURRENCY_SYMBOL_TO_ISO: Record<string, string> = {
  $: "USD",
  "US$": "USD",
  "€": "EUR",
  "£": "GBP",
  "¥": "JPY",
  "CA$": "CAD",
  "C$": "CAD",
  "A$": "AUD",
  "AU$": "AUD",
  "NZ$": "NZD",
  "₹": "INR",
  "R$": "BRL",
  "MX$": "MXN",
};

export function normalizeIsoCurrencyCode(raw: string | null | undefined, fallback = "USD"): string {
  const cleaned = String(raw || "").trim();
  if (!cleaned) return fallback;
  const upper = cleaned.toUpperCase();
  if (/^[A-Z]{3}$/.test(upper)) return upper;
  const mapped = CURRENCY_SYMBOL_TO_ISO[cleaned] ?? CURRENCY_SYMBOL_TO_ISO[upper];
  if (mapped) return mapped;
  return fallback;
}

const orgCurrencyCache = new Map<string, { code: string; expiresAt: number }>();
const ORG_CURRENCY_CACHE_TTL_MS = 10 * 60 * 1000;

export function clearBigcapitalCurrencyCache(): void {
  orgCurrencyCache.clear();
}

async function resolveWorkspaceFallbackCurrencyCode(): Promise<string> {
  try {
    const metaRow = await get<{ value: string }>(
      "SELECT value FROM _meta WHERE key = 'currency_symbol'",
    );
    if (metaRow?.value) {
      return normalizeIsoCurrencyCode(metaRow.value, "USD");
    }
  } catch {
    // ignore
  }
  try {
    const settingRow = await get<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'currency_symbol'",
    );
    if (settingRow?.value) {
      return normalizeIsoCurrencyCode(settingRow.value, "USD");
    }
  } catch {
    // ignore
  }
  return "USD";
}

export async function resolveBigcapitalCurrencyCode(baseUrl: string, apiKey: string): Promise<string> {
  const cacheKey = baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  const cached = orgCurrencyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.code;
  }

  try {
    const res = await bigcapitalRequest({
      baseUrl,
      apiKey,
      method: "GET",
      path: BIGCAPITAL_API_PATHS.organizationCurrent,
      timeoutMs: 4_000,
    });
    if (res.ok && res.data && typeof res.data === "object") {
      const root = res.data as Record<string, unknown>;
      const org =
        root.organization && typeof root.organization === "object"
          ? (root.organization as Record<string, unknown>)
          : root.data && typeof root.data === "object"
            ? (root.data as Record<string, unknown>)
            : root;
      const candidates = [
        org.baseCurrency,
        org.currencyCode,
        org.base_currency,
        org.currency_code,
        root.baseCurrency,
        root.currencyCode,
        root.base_currency,
        root.currency_code,
      ];
      for (const candidate of candidates) {
        if (typeof candidate === "string" && /^[A-Za-z]{3}$/.test(candidate.trim())) {
          const iso = candidate.trim().toUpperCase();
          orgCurrencyCache.set(cacheKey, { code: iso, expiresAt: Date.now() + ORG_CURRENCY_CACHE_TTL_MS });
          return iso;
        }
      }
    }
  } catch {
    // Fall back to workspace currency symbol
  }

  const fallback = await resolveWorkspaceFallbackCurrencyCode();
  orgCurrencyCache.set(cacheKey, { code: fallback, expiresAt: Date.now() + 60_000 });
  return fallback;
}

export function toPositiveIntAccountId(slot?: AccountingAccountMappingSlot): number | undefined {
  const parsed = parsePositiveIntId(slot?.id);
  return parsed !== null ? parsed : undefined;
}

function extractReadableErrorFragments(value: unknown, depth = 0): string[] {
  if (value === null || value === undefined || depth > 5) return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed === "[object Object]") return [];
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed = JSON.parse(trimmed);
        const nested = extractReadableErrorFragments(parsed, depth + 1);
        if (nested.length > 0) return nested;
      } catch {
        // treat as plain text
      }
    }
    return [trimmed];
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return [String(value)];
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      parts.push(...extractReadableErrorFragments(item, depth + 1));
    }
    return parts;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const parts: string[] = [];

    // Handle NestJS / class-validator validation error objects: { property, constraints: { isNotEmpty: "..." }, children }
    if (rec.constraints && typeof rec.constraints === "object") {
      const constraintMsgs = Object.values(rec.constraints as Record<string, unknown>)
        .map((v) => (typeof v === "string" ? v.trim() : ""))
        .filter(Boolean);
      if (constraintMsgs.length > 0) {
        parts.push(...constraintMsgs);
      }
    }
    if (Array.isArray(rec.children) && rec.children.length > 0) {
      parts.push(...extractReadableErrorFragments(rec.children, depth + 1));
    }

    // Handle standard { message, error, errors, detail, type } shapes
    const primaryKeys = ["message", "detail", "error", "errors", "type"] as const;
    let foundStructured = parts.length > 0;
    for (const key of primaryKeys) {
      const val = rec[key];
      if (val === undefined || val === null || val === "") continue;
      if (key === "type" && parts.length > 0) continue;
      const extracted = extractReadableErrorFragments(val, depth + 1);
      if (extracted.length > 0) {
        foundStructured = true;
        parts.push(...extracted);
      }
    }

    if (!foundStructured) {
      const entries = Object.entries(rec)
        .filter(([, v]) => v !== undefined && v !== null && v !== "")
        .map(([k, v]) => {
          const inner = extractReadableErrorFragments(v, depth + 1);
          return inner.length > 0 ? `${k}: ${inner.join(", ")}` : "";
        })
        .filter(Boolean);
      if (entries.length > 0) {
        parts.push(entries.join("; "));
      }
    }

    return parts;
  }
  return [];
}

export function normalizeStoredBigcapitalError(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    // Handle prefixed strings like "HTTP 400: [object Object]", "Bigcapital HTTP 400: [object Object]", or "HTTP 400: {...}"
    const httpPrefixMatch = trimmed.match(/^(?:Bigcapital\s+)?(HTTP\s+\d{3}):\s*(.+)$/is);
    if (httpPrefixMatch) {
      const prefix = httpPrefixMatch[1].toUpperCase();
      const rest = httpPrefixMatch[2].trim();
      if (rest === "[object Object]" || /^\[object\s+[^\]]+\]$/i.test(rest)) {
        return `${prefix}: Bigcapital rejected the request (check payload or endpoint details).`;
      }
      const fragments = extractReadableErrorFragments(rest);
      const deduped = Array.from(new Set(fragments));
      return deduped.length > 0
        ? `${prefix}: ${deduped.join(" — ")}`
        : `${prefix}: ${rest.replace(/\[object\s+[^\]]+\]/gi, "unparsed error object")}`;
    }
    if (trimmed === "[object Object]" || /^\[object\s+[^\]]+\]$/i.test(trimmed)) {
      return "Bigcapital returned an unrecognized error response.";
    }
    const fragments = extractReadableErrorFragments(trimmed);
    const deduped = Array.from(new Set(fragments));
    const result = deduped.length > 0 ? deduped.join(" — ") : trimmed;
    return result.replace(/\[object\s+[^\]]+\]/gi, "Bigcapital validation error");
  }
  const fragments = extractReadableErrorFragments(raw);
  const deduped = Array.from(new Set(fragments));
  return deduped.length > 0 ? deduped.join(" — ") : "Bigcapital sync error";
}

export function formatBigcapitalErrorMessage(
  parsed: unknown,
  rawText: string,
  status: number,
  statusText: string,
): string {
  const fragments = extractReadableErrorFragments(parsed);
  const deduped = Array.from(new Set(fragments));
  if (deduped.length > 0) {
    return deduped.join(" — ").slice(0, 460);
  }
  const cleanedRaw = rawText.trim();
  if (cleanedRaw && cleanedRaw !== "[object Object]") {
    return cleanedRaw.slice(0, 400);
  }
  return `HTTP ${status} ${statusText}`.trim();
}

async function bigcapitalRequest(params: {
  baseUrl: string;
  apiKey: string;
  method: "GET" | "POST" | "PUT";
  path: string;
  body?: unknown;
  timeoutMs?: number;
}): Promise<{ ok: boolean; status: number; data: unknown; errorText: string }> {
  const target = `${params.baseUrl.replace(/\/+$/, "")}${params.path.startsWith("/") ? params.path : `/${params.path}`}`;
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (params.apiKey.trim()) {
    headers.Authorization = `Bearer ${params.apiKey.trim()}`;
  }
  if (params.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(target, {
    method: params.method,
    headers,
    body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
    signal: AbortSignal.timeout(params.timeoutMs ?? 10_000),
  });

  const rawText = await res.text().catch(() => "");
  let parsed: unknown = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = rawText;
    }
  }

  if (!res.ok) {
    const msg = formatBigcapitalErrorMessage(parsed, rawText, res.status, res.statusText);
    return { ok: false, status: res.status, data: parsed, errorText: `HTTP ${res.status}: ${msg}` };
  }

  return { ok: true, status: res.status, data: parsed, errorText: "" };
}

export async function testBigcapitalConnection(override?: {
  bigcapital_url?: string;
  api_key?: string;
}): Promise<{
  ok: boolean;
  status?: number;
  endpoint?: string;
  organization?: string | null;
  message?: string;
  error?: string;
  latency_ms: number;
}> {
  const start = Date.now();
  const settings = await getAccountingSettingsRow();
  const rawUrl = override?.bigcapital_url !== undefined ? override.bigcapital_url : settings.bigcapital_url;
  const validated = validateBigcapitalUrl(rawUrl, true);
  if (!validated.ok) {
    return { ok: false, error: validated.error, latency_ms: Date.now() - start };
  }

  const effectiveKey = isMaskedApiKeySubmission(override?.api_key, settings.api_key)
    ? settings.api_key
    : (override?.api_key || "").trim();

  const probePaths = ["/api/organization/current", "/api/health", "/api/customers?page_size=1"];
  let lastFail: { status: number; errorText: string; endpoint: string } | null = null;

  for (const probe of probePaths) {
    try {
      const result = await bigcapitalRequest({
        baseUrl: validated.url,
        apiKey: effectiveKey,
        method: "GET",
        path: probe,
        timeoutMs: 5000,
      });
      if (result.ok) {
        let orgName: string | null = null;
        if (result.data && typeof result.data === "object") {
          const d = result.data as Record<string, unknown>;
          const org = (d.organization && typeof d.organization === "object"
            ? (d.organization as Record<string, unknown>)
            : d) as Record<string, unknown>;
          if (typeof org.name === "string" && org.name.trim()) {
            orgName = org.name.trim();
          }
        }
        return {
          ok: true,
          status: result.status,
          endpoint: probe,
          organization: orgName,
          message: orgName
            ? `Connected to Bigcapital (${orgName}) via ${probe}`
            : `Connected to Bigcapital (${result.status}) via ${probe}`,
          latency_ms: Date.now() - start,
        };
      }
      lastFail = { status: result.status, errorText: result.errorText, endpoint: probe };
      // Only fall back to alternative probes when the route doesn't exist (404)
      if (result.status !== 404) {
        return {
          ok: false,
          status: result.status,
          endpoint: probe,
          error: result.errorText,
          latency_ms: Date.now() - start,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Connection failed";
      return {
        ok: false,
        endpoint: probe,
        error: msg,
        latency_ms: Date.now() - start,
      };
    }
  }

  return {
    ok: false,
    status: lastFail?.status,
    endpoint: lastFail?.endpoint,
    error: lastFail?.errorText || "Bigcapital health endpoint did not respond.",
    latency_ms: Date.now() - start,
  };
}

function splitName(
  fullName: string,
  fallbackLabel = "Customer",
): { displayName: string; firstName: string; lastName: string } {
  const cleanFull = (fullName || "").replace(/\s+/g, " ").trim();
  const displayName = cleanFull || fallbackLabel;
  const parts = displayName.split(" ").filter(Boolean);
  if (parts.length === 0) {
    return { displayName: "Customer", firstName: "Customer", lastName: "Customer" };
  }
  if (parts.length === 1) {
    // Bigcapital validates first_name and last_name with isNotEmpty on individual contacts.
    return { displayName: parts[0], firstName: parts[0], lastName: parts[0] };
  }
  return {
    displayName,
    firstName: parts[0],
    lastName: parts.slice(1).join(" "),
  };
}

export function buildBigcapitalCustomerPayload(
  customer: {
    id: string;
    name?: string | null;
    phone?: string | null;
    email?: string | null;
    address?: string | null;
    city?: string | null;
    state?: string | null;
    zip?: string | null;
    notes?: string | null;
  },
  currencyCode = "USD",
) {
  const trimOpt = (v: string | null | undefined): string | undefined => {
    const cleaned = (v || "").trim();
    return cleaned.length > 0 ? cleaned : undefined;
  };
  const email = trimOpt(customer.email);
  const phone = trimOpt(customer.phone);
  const billingAddress1 = trimOpt(customer.address);
  const billingAddressCity = trimOpt(customer.city);
  const billingAddressState = trimOpt(customer.state);
  const billingAddressPostcode = trimOpt(customer.zip);
  const note = trimOpt(customer.notes);
  const fallbackName = email?.split("@")[0]?.trim() || phone || "Customer";
  const { displayName, firstName, lastName } = splitName(customer.name || "", fallbackName);

  return {
    customerType: "individual" as const,
    displayName,
    firstName,
    lastName,
    currencyCode: normalizeIsoCurrencyCode(currencyCode, "USD"),
    ...(email ? { email } : {}),
    ...(phone ? { workPhone: phone, personalPhone: phone } : {}),
    ...(billingAddress1 ? { billingAddress1 } : {}),
    ...(billingAddressCity ? { billingAddressCity } : {}),
    ...(billingAddressState ? { billingAddressState } : {}),
    ...(billingAddressPostcode ? { billingAddressPostcode } : {}),
    ...(note ? { note } : {}),
  };
}

function resolveIncomeAccountIdFromMappings(
  line: { description: string; source_type?: string | null },
  mappings: AccountingAccountMappings,
): number | undefined {
  const desc = (line.description || "").toLowerCase();
  const src = (line.source_type || "").toLowerCase();
  if (/diag|trip|dispatch|service call|inspection/.test(desc)) {
    return toPositiveIntAccountId(mappings.diagnostic_fees) ?? toPositiveIntAccountId(mappings.labor_revenue);
  }
  if (src === "used_part" || src === "part" || /part|oem|capacitor|motor|compressor|filter|valve|board/.test(desc)) {
    return toPositiveIntAccountId(mappings.parts_revenue) ?? toPositiveIntAccountId(mappings.labor_revenue);
  }
  return toPositiveIntAccountId(mappings.labor_revenue) ?? toPositiveIntAccountId(mappings.parts_revenue);
}

function resolveClearingAccountIdFromMappings(
  method: string,
  mappings: AccountingAccountMappings,
): number | undefined {
  const m = (method || "").toLowerCase();
  if (m === "cash") return toPositiveIntAccountId(mappings.clearing_cash);
  if (m === "check") return toPositiveIntAccountId(mappings.clearing_check);
  if (m.includes("stripe") || m === "card" || m === "customer_portal") {
    return toPositiveIntAccountId(mappings.clearing_stripe);
  }
  return undefined;
}

export function buildBigcapitalSaleInvoicePayload(params: {
  customerId: number;
  invoice: {
    id: string;
    identifier: string;
    notes?: string | null;
    tax_amount?: number | null;
    total?: number | null;
    due_date?: string | null;
    paid_date?: string | null;
    created_at?: string | null;
  };
  lines: Array<{
    description: string;
    quantity: number;
    unit_price: number;
    total: number;
    source_type?: string | null;
  }>;
  mappings?: AccountingAccountMappings;
  currencyCode?: string;
}) {
  if (!Number.isInteger(params.customerId) || params.customerId <= 0) {
    throw new Error("Bigcapital sale invoice requires a valid positive integer customerId.");
  }
  const mappings = params.mappings ?? {};
  const invoiceDate = (params.invoice.paid_date || params.invoice.created_at || new Date().toISOString()).slice(0, 10);
  const dueDate = (params.invoice.due_date || invoiceDate).slice(0, 10);
  const laborAccId = toPositiveIntAccountId(mappings.labor_revenue);
  const taxAccId = toPositiveIntAccountId(mappings.sales_tax_liability);

  const entries =
    params.lines.length > 0
      ? params.lines.map((line, idx) => {
          const incomeAccountId = resolveIncomeAccountIdFromMappings(line, mappings);
          return {
            index: idx + 1,
            name: line.description || "Service Item",
            description: line.description || "",
            quantity: Number(line.quantity || 1),
            rate: Number(line.unit_price || 0),
            amount: Number(line.total || 0),
            ...(incomeAccountId !== undefined ? { incomeAccountId } : {}),
          };
        })
      : [
          {
            index: 1,
            name: `Invoice ${params.invoice.identifier}`,
            description: params.invoice.notes || "Field service invoice",
            quantity: 1,
            rate: Number(params.invoice.total || 0),
            amount: Number(params.invoice.total || 0),
            ...(laborAccId !== undefined ? { incomeAccountId: laborAccId } : {}),
          },
        ];

  const note = (params.invoice.notes || "").trim();
  return {
    customerId: params.customerId,
    invoiceNo: params.invoice.identifier,
    referenceNo: params.invoice.id,
    invoiceDate,
    dueDate,
    delivered: true,
    currencyCode: normalizeIsoCurrencyCode(params.currencyCode, "USD"),
    ...(note ? { note } : {}),
    ...(taxAccId !== undefined ? { taxAccountId: taxAccId } : {}),
    entries,
  };
}

export function buildBigcapitalSaleEstimatePayload(params: {
  customerId: number;
  estimate: {
    id: string;
    identifier: string;
    notes?: string | null;
    total?: number | null;
    estimate_date?: string | null;
    expiration_date?: string | null;
    created_at?: string | null;
  };
  lines: Array<{
    description: string;
    quantity: number;
    unit_price: number;
    total: number;
    source_type?: string | null;
  }>;
  mappings?: AccountingAccountMappings;
  currencyCode?: string;
}) {
  if (!Number.isInteger(params.customerId) || params.customerId <= 0) {
    throw new Error("Bigcapital sale estimate requires a valid positive integer customerId.");
  }
  const mappings = params.mappings ?? {};
  const estimateDate = (params.estimate.estimate_date || params.estimate.created_at || new Date().toISOString()).slice(0, 10);
  const expirationDate = (params.estimate.expiration_date || estimateDate).slice(0, 10);
  const laborAccId = toPositiveIntAccountId(mappings.labor_revenue);

  const entries =
    params.lines.length > 0
      ? params.lines.map((line, idx) => {
          const incomeAccountId = resolveIncomeAccountIdFromMappings(line, mappings);
          return {
            index: idx + 1,
            name: line.description || "Estimate Item",
            description: line.description || "",
            quantity: Number(line.quantity || 1),
            rate: Number(line.unit_price || 0),
            amount: Number(line.total || 0),
            ...(incomeAccountId !== undefined ? { incomeAccountId } : {}),
          };
        })
      : [
          {
            index: 1,
            name: `Estimate ${params.estimate.identifier}`,
            description: params.estimate.notes || "Field service estimate",
            quantity: 1,
            rate: Number(params.estimate.total || 0),
            amount: Number(params.estimate.total || 0),
            ...(laborAccId !== undefined ? { incomeAccountId: laborAccId } : {}),
          },
        ];

  const note = (params.estimate.notes || "").trim();
  return {
    customerId: params.customerId,
    estimateNumber: params.estimate.identifier,
    reference: params.estimate.id,
    estimateDate,
    expirationDate,
    currencyCode: normalizeIsoCurrencyCode(params.currencyCode, "USD"),
    ...(note ? { note } : {}),
    entries,
  };
}

export function buildBigcapitalPaymentReceivedPayload(params: {
  customerId: number;
  invoiceId: number;
  payment: {
    localId: string;
    amount: number;
    method?: string;
    reference?: string;
    notes?: string;
    paidDate: string;
    invoiceIdentifier: string;
  };
  mappings?: AccountingAccountMappings;
  currencyCode?: string;
}) {
  if (!Number.isInteger(params.customerId) || params.customerId <= 0) {
    throw new Error("Bigcapital payment received requires a valid positive integer customerId.");
  }
  if (!Number.isInteger(params.invoiceId) || params.invoiceId <= 0) {
    throw new Error("Bigcapital payment received requires a valid positive integer invoiceId.");
  }
  const mappings = params.mappings ?? {};
  const depositAccountId = resolveClearingAccountIdFromMappings(params.payment.method || "", mappings);

  return {
    customerId: params.customerId,
    amount: Number(params.payment.amount || 0),
    paymentDate: params.payment.paidDate,
    paymentReceiveNo: params.payment.reference || params.payment.invoiceIdentifier,
    referenceNo: params.payment.localId,
    statement: params.payment.notes || `Payment for ${params.payment.invoiceIdentifier}`,
    currencyCode: normalizeIsoCurrencyCode(params.currencyCode, "USD"),
    ...(depositAccountId !== undefined ? { depositAccountId } : {}),
    entries: [
      {
        invoiceId: params.invoiceId,
        paymentAmount: Number(params.payment.amount || 0),
      },
    ],
  };
}

/**
 * Syncs a customer contact to Bigcapital if not already synced with a valid integer ID.
 * Returns the external Bigcapital integer customer ID (as string) on success, or null on skip/failure.
 */
export async function syncCustomerToBigcapital(
  customerId: string,
  options?: { forceSettingOverride?: boolean; forceResync?: boolean },
): Promise<string | null> {
  const settings = await getAccountingSettingsRow();
  if (Number(settings.enabled) !== 1 || !settings.bigcapital_url.trim()) return null;
  if (!options?.forceSettingOverride && Number(settings.auto_sync_customers) !== 1) return null;

  const existingMap = await get<AccountingSyncMapRow>(
    "SELECT * FROM accounting_sync_map WHERE entity_type = 'customer' AND local_id = ?",
    [customerId],
  );
  const existingIntId = parsePositiveIntId(existingMap?.external_id);
  if (!options?.forceResync && existingMap && existingMap.sync_status === "synced" && existingIntId !== null) {
    return String(existingIntId);
  }

  const customer = await get<{
    id: string;
    name: string;
    phone: string;
    email: string;
    address: string;
    city: string;
    state: string;
    zip: string;
    notes: string;
  }>("SELECT id, name, phone, email, address, city, state, zip, notes FROM customers WHERE id = ?", [customerId]);

  if (!customer) return null;

  const currencyCode = await resolveBigcapitalCurrencyCode(settings.bigcapital_url, settings.api_key);
  const payload = buildBigcapitalCustomerPayload(customer, currencyCode);

  try {
    const res = await bigcapitalRequest({
      baseUrl: settings.bigcapital_url,
      apiKey: settings.api_key,
      method: "POST",
      path: BIGCAPITAL_API_PATHS.customers,
      body: payload,
      timeoutMs: 10_000,
    });
    if (!res.ok) {
      await recordSyncMap({
        entityType: "customer",
        localId: customerId,
        externalId: existingIntId !== null ? String(existingIntId) : "",
        status: "failed",
        errorMessage: res.errorText,
      });
      return null;
    }

    const externalIntId = extractExternalIntegerId(res.data);
    if (externalIntId === null) {
      await recordSyncMap({
        entityType: "customer",
        localId: customerId,
        externalId: "",
        status: "failed",
        errorMessage: "Bigcapital customer response did not include a valid integer id.",
      });
      return null;
    }

    const externalId = String(externalIntId);
    await recordSyncMap({
      entityType: "customer",
      localId: customerId,
      externalId,
      status: "synced",
    });
    return externalId;
  } catch (err) {
    await recordSyncMap({
      entityType: "customer",
      localId: customerId,
      externalId: existingIntId !== null ? String(existingIntId) : "",
      status: "failed",
      errorMessage: err instanceof Error ? err.message : "Failed to reach Bigcapital",
    });
    return null;
  }
}

/**
 * Ensures the parent customer exists in Bigcapital with a valid positive integer customerId.
 * If unmapped, previously failed, or carrying a legacy non-integer placeholder ID, automatically
 * syncs/re-syncs the customer first so dependent invoices, estimates, and payments always send an integer customerId.
 */
async function ensureSyncedCustomerIntegerId(customerId: string): Promise<number | null> {
  const existingCustomerMap = await get<AccountingSyncMapRow>(
    "SELECT * FROM accounting_sync_map WHERE entity_type = 'customer' AND local_id = ?",
    [customerId],
  );
  const existingInt =
    existingCustomerMap?.sync_status === "synced"
      ? parsePositiveIntId(existingCustomerMap.external_id)
      : null;
  if (existingInt !== null) return existingInt;

  const syncedIdStr = await syncCustomerToBigcapital(customerId, {
    forceSettingOverride: true,
    forceResync: true,
  });
  return parsePositiveIntId(syncedIdStr);
}

/**
 * Posts a paid invoice and its associated payment(s) to Bigcapital idempotently.
 */
export async function syncPaidInvoiceToBigcapital(
  invoiceId: string,
  options?: { forceSettingOverride?: boolean },
): Promise<boolean> {
  const settings = await getAccountingSettingsRow();
  if (Number(settings.enabled) !== 1 || !settings.bigcapital_url.trim()) return false;
  if (!options?.forceSettingOverride && Number(settings.auto_sync_invoices) !== 1) return false;

  const invoice = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    bill_to_type?: string;
    auth_status?: string;
    status: string;
    subtotal: number;
    tax_rate: number;
    tax_amount: number;
    total: number;
    notes: string;
    due_date: string;
    paid_date: string;
    created_at: string;
  }>("SELECT * FROM invoices WHERE id = ?", [invoiceId]);

  if (!invoice) return false;
  const billToType = String(invoice.bill_to_type || "customer").toLowerCase();
  if (billToType === "payer") {
    const authStatus = String(invoice.auth_status || "pending_estimate").toLowerCase();
    if (
      invoice.status === "draft" ||
      invoice.status === "cancelled" ||
      ["pending_estimate", "submitted", "approved_full", "approved_partial", "denied"].includes(authStatus)
    ) {
      return false;
    }
    if (invoice.status !== "paid") {
      return syncPayerInvoiceToBigcapital(invoiceId, options);
    }
  } else if (invoice.status !== "paid") {
    return false;
  }

  const existingInvMap = await get<AccountingSyncMapRow>(
    "SELECT * FROM accounting_sync_map WHERE entity_type = 'invoice' AND local_id = ?",
    [invoiceId],
  );

  // Strict parent-first dependency sync: always ensure parent customer has a real integer ID first
  const externalCustomerIntId = await ensureSyncedCustomerIntegerId(invoice.customer_id);
  if (externalCustomerIntId === null) {
    await recordSyncMap({
      entityType: "invoice",
      localId: invoiceId,
      externalId: parsePositiveIntId(existingInvMap?.external_id) !== null ? existingInvMap!.external_id : "",
      status: "failed",
      errorMessage: "Parent customer could not be synced to Bigcapital (missing integer customerId).",
    });
    return false;
  }

  const currencyCode = await resolveBigcapitalCurrencyCode(settings.bigcapital_url, settings.api_key);
  const mappings = parseAccountMappings(settings.account_mappings_json);

  let externalInvoiceIntId: number | null =
    existingInvMap?.sync_status === "synced" ? parsePositiveIntId(existingInvMap.external_id) : null;

  if (externalInvoiceIntId === null) {
    const lines = await query<{
      description: string;
      quantity: number;
      unit_price: number;
      total: number;
      source_type?: string;
    }>(
      "SELECT description, quantity, unit_price, total, COALESCE(source_type, '') AS source_type FROM invoice_lines WHERE invoice_id = ?",
      [invoiceId],
    );

    const invoicePayload = buildBigcapitalSaleInvoicePayload({
      customerId: externalCustomerIntId,
      invoice,
      lines,
      mappings,
      currencyCode,
    });

    try {
      const invRes = await bigcapitalRequest({
        baseUrl: settings.bigcapital_url,
        apiKey: settings.api_key,
        method: "POST",
        path: BIGCAPITAL_API_PATHS.saleInvoices,
        body: invoicePayload,
        timeoutMs: 10_000,
      });

      if (!invRes.ok) {
        await recordSyncMap({
          entityType: "invoice",
          localId: invoiceId,
          externalId: "",
          status: "failed",
          errorMessage: invRes.errorText,
        });
        return false;
      }

      externalInvoiceIntId = extractExternalIntegerId(invRes.data);
      if (externalInvoiceIntId === null) {
        await recordSyncMap({
          entityType: "invoice",
          localId: invoiceId,
          externalId: "",
          status: "failed",
          errorMessage: "Bigcapital sale invoice response did not include a valid integer id.",
        });
        return false;
      }

      await recordSyncMap({
        entityType: "invoice",
        localId: invoiceId,
        externalId: String(externalInvoiceIntId),
        status: "synced",
      });
    } catch (err) {
      await recordSyncMap({
        entityType: "invoice",
        localId: invoiceId,
        externalId: "",
        status: "failed",
        errorMessage: err instanceof Error ? err.message : "Failed to reach Bigcapital",
      });
      return false;
    }
  }

  // Sync payment(s) for this paid invoice idempotently
  const payments = await query<{
    id: string;
    amount: number;
    method: string;
    reference: string;
    notes: string;
    paid_date: string;
  }>("SELECT id, amount, method, reference, notes, paid_date FROM invoice_payments WHERE invoice_id = ?", [invoiceId]);

  const paymentRecords =
    payments.length > 0
      ? payments.map((p) => ({
          localId: p.id,
          amount: Number(p.amount || 0),
          method: p.method || "card",
          reference: p.reference || invoice.identifier,
          notes: p.notes || "",
          paidDate: (p.paid_date || invoice.paid_date || new Date().toISOString()).slice(0, 10),
        }))
      : [
          {
            localId: `invoice:${invoiceId}`,
            amount: Number(invoice.total || 0),
            method: "other",
            reference: invoice.identifier,
            notes: "Marked paid in Rikin",
            paidDate: (invoice.paid_date || new Date().toISOString()).slice(0, 10),
          },
        ];

  let allPaymentsOk = true;
  for (const pay of paymentRecords) {
    if (pay.amount <= 0) continue;
    const existingPayMap = await get<AccountingSyncMapRow>(
      "SELECT * FROM accounting_sync_map WHERE entity_type = 'payment' AND local_id = ?",
      [pay.localId],
    );
    if (existingPayMap && existingPayMap.sync_status === "synced" && parsePositiveIntId(existingPayMap.external_id) !== null) {
      continue;
    }

    const paymentPayload = buildBigcapitalPaymentReceivedPayload({
      customerId: externalCustomerIntId,
      invoiceId: externalInvoiceIntId,
      payment: {
        ...pay,
        invoiceIdentifier: invoice.identifier,
      },
      mappings,
      currencyCode,
    });

    try {
      const payRes = await bigcapitalRequest({
        baseUrl: settings.bigcapital_url,
        apiKey: settings.api_key,
        method: "POST",
        path: BIGCAPITAL_API_PATHS.paymentsReceived,
        body: paymentPayload,
        timeoutMs: 10_000,
      });

      if (!payRes.ok) {
        allPaymentsOk = false;
        await recordSyncMap({
          entityType: "payment",
          localId: pay.localId,
          externalId: "",
          status: "failed",
          errorMessage: payRes.errorText,
        });
      } else {
        const extPayIntId = extractExternalIntegerId(payRes.data);
        if (extPayIntId === null) {
          allPaymentsOk = false;
          await recordSyncMap({
            entityType: "payment",
            localId: pay.localId,
            externalId: "",
            status: "failed",
            errorMessage: "Bigcapital payment response did not include a valid integer id.",
          });
        } else {
          await recordSyncMap({
            entityType: "payment",
            localId: pay.localId,
            externalId: String(extPayIntId),
            status: "synced",
          });
        }
      }
    } catch (err) {
      allPaymentsOk = false;
      await recordSyncMap({
        entityType: "payment",
        localId: pay.localId,
        externalId: "",
        status: "failed",
        errorMessage: err instanceof Error ? err.message : "Failed to reach Bigcapital",
      });
    }
  }

  return allPaymentsOk;
}

/**
 * Syncs a quote/estimate to Bigcapital `/api/sale-estimates` with strict parent-first customer sync.
 */
export async function syncEstimateToBigcapital(
  quoteId: string,
  options?: { forceSettingOverride?: boolean },
): Promise<boolean> {
  const settings = await getAccountingSettingsRow();
  if (Number(settings.enabled) !== 1 || !settings.bigcapital_url.trim()) return false;
  if (!options?.forceSettingOverride && Number(settings.auto_sync_invoices) !== 1) return false;

  const quote = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    title: string;
    approved_option_id: string | null;
    notes: string;
    created_at: string;
  }>(
    `SELECT id, identifier, customer_id, COALESCE(title, '') AS title, approved_option_id,
            COALESCE(notes, '') AS notes, COALESCE(created_at, '') AS created_at
     FROM quotes WHERE id = ?`,
    [quoteId],
  );

  if (!quote) return false;

  const existingMap = await get<AccountingSyncMapRow>(
    "SELECT * FROM accounting_sync_map WHERE entity_type = 'estimate' AND local_id = ?",
    [quoteId],
  );
  if (existingMap && existingMap.sync_status === "synced" && parsePositiveIntId(existingMap.external_id) !== null) {
    return true;
  }

  const externalCustomerIntId = await ensureSyncedCustomerIntegerId(quote.customer_id);
  if (externalCustomerIntId === null) {
    await recordSyncMap({
      entityType: "estimate",
      localId: quoteId,
      externalId: "",
      status: "failed",
      errorMessage: "Parent customer could not be synced to Bigcapital (missing integer customerId).",
    });
    return false;
  }

  const currencyCode = await resolveBigcapitalCurrencyCode(settings.bigcapital_url, settings.api_key);
  const mappings = parseAccountMappings(settings.account_mappings_json);
  const selectedOption = quote.approved_option_id
    ? await get<{ id: string; total: number }>(
        "SELECT id, COALESCE(total, 0) AS total FROM quote_options WHERE id = ? AND quote_id = ?",
        [quote.approved_option_id, quoteId],
      )
    : await get<{ id: string; total: number }>(
        "SELECT id, COALESCE(total, 0) AS total FROM quote_options WHERE quote_id = ? ORDER BY recommended DESC, sort_order ASC LIMIT 1",
        [quoteId],
      );

  const lines = selectedOption
    ? await query<{
        description: string;
        quantity: number;
        unit_price: number;
        total: number;
      }>(
        `SELECT description, quantity, unit_price, total
         FROM quote_option_items
         WHERE option_id = ?
         ORDER BY rowid ASC`,
        [selectedOption.id],
      )
    : [];

  const computedTotal =
    Number(selectedOption?.total || 0) || lines.reduce((sum, l) => sum + Number(l.total || 0), 0);

  const payload = buildBigcapitalSaleEstimatePayload({
    customerId: externalCustomerIntId,
    estimate: {
      id: quote.id,
      identifier: quote.identifier,
      notes: quote.notes || quote.title,
      total: computedTotal,
      created_at: quote.created_at,
    },
    lines,
    mappings,
    currencyCode,
  });

  try {
    const res = await bigcapitalRequest({
      baseUrl: settings.bigcapital_url,
      apiKey: settings.api_key,
      method: "POST",
      path: BIGCAPITAL_API_PATHS.saleEstimates,
      body: payload,
      timeoutMs: 10_000,
    });
    if (!res.ok) {
      await recordSyncMap({
        entityType: "estimate",
        localId: quoteId,
        externalId: "",
        status: "failed",
        errorMessage: res.errorText,
      });
      return false;
    }

    const extIntId = extractExternalIntegerId(res.data);
    if (extIntId === null) {
      await recordSyncMap({
        entityType: "estimate",
        localId: quoteId,
        externalId: "",
        status: "failed",
        errorMessage: "Bigcapital sale estimate response did not include a valid integer id.",
      });
      return false;
    }

    await recordSyncMap({
      entityType: "estimate",
      localId: quoteId,
      externalId: String(extIntId),
      status: "synced",
    });
    return true;
  } catch (err) {
    await recordSyncMap({
      entityType: "estimate",
      localId: quoteId,
      externalId: "",
      status: "failed",
      errorMessage: err instanceof Error ? err.message : "Failed to reach Bigcapital",
    });
    return false;
  }
}

/**
 * Syncs a finalized or received purchase order as a vendor bill to Bigcapital idempotently.
 */
export async function syncVendorBillToBigcapital(
  purchaseOrderId: string,
  options?: { forceSettingOverride?: boolean },
): Promise<boolean> {
  const settings = await getAccountingSettingsRow();
  if (Number(settings.enabled) !== 1 || !settings.bigcapital_url.trim()) return false;
  if (!options?.forceSettingOverride && Number(settings.auto_sync_bills) !== 1) return false;

  const po = await get<{
    id: string;
    identifier: string;
    vendor_name: string;
    vendor_invoice_number: string;
    status: string;
    subtotal: number;
    tax_amount: number;
    shipping_cost: number;
    total: number;
    notes: string;
    ordered_at: string;
    received_at: string;
    expected_date: string;
    created_at: string;
  }>("SELECT * FROM purchase_orders WHERE id = ?", [purchaseOrderId]);

  if (!po || (po.status !== "submitted" && po.status !== "partial" && po.status !== "received")) {
    return false;
  }

  const existingBillMap = await get<AccountingSyncMapRow>(
    "SELECT * FROM accounting_sync_map WHERE entity_type = 'bill' AND local_id = ?",
    [purchaseOrderId],
  );
  if (existingBillMap && existingBillMap.sync_status === "synced" && parsePositiveIntId(existingBillMap.external_id) !== null) {
    return true;
  }

  const items = await query<{
    part_name: string;
    part_number: string;
    qty_ordered: number;
    qty_received: number;
    unit_cost: number;
    total: number;
  }>(
    "SELECT part_name, part_number, qty_ordered, qty_received, unit_cost, total FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY rowid ASC",
    [purchaseOrderId],
  );

  const currencyCode = await resolveBigcapitalCurrencyCode(settings.bigcapital_url, settings.api_key);
  const billDate = (po.received_at || po.ordered_at || po.created_at || new Date().toISOString()).slice(0, 10);
  const dueDate = (po.expected_date || billDate).slice(0, 10);
  const entries =
    items.length > 0
      ? items.map((item, idx) => {
          const qty = Number(item.qty_received || 0) > 0 ? Number(item.qty_received) : Number(item.qty_ordered || 1);
          const rate = Number(item.unit_cost || 0);
          return {
            index: idx + 1,
            name: item.part_name || item.part_number || "Purchased Part",
            description: item.part_number ? `MPN: ${item.part_number}` : item.part_name || "",
            quantity: qty,
            rate,
            amount: Math.round(qty * rate * 100) / 100,
          };
        })
      : [
          {
            index: 1,
            name: `Purchase Order ${po.identifier}`,
            description: po.notes || "Vendor bill",
            quantity: 1,
            rate: Number(po.total || 0),
            amount: Number(po.total || 0),
          },
        ];

  const note = (po.notes || "").trim();
  const billPayload = {
    vendorName: po.vendor_name || "Vendor",
    billNumber: po.vendor_invoice_number || po.identifier,
    referenceNo: po.identifier,
    billDate,
    dueDate,
    currencyCode,
    ...(note ? { note } : {}),
    subtotal: Number(po.subtotal || 0),
    taxAmount: Number(po.tax_amount || 0),
    total: Number(po.total || 0),
    entries,
  };

  try {
    const res = await bigcapitalRequest({
      baseUrl: settings.bigcapital_url,
      apiKey: settings.api_key,
      method: "POST",
      path: BIGCAPITAL_API_PATHS.bills,
      body: billPayload,
      timeoutMs: 10_000,
    });
    if (!res.ok) {
      await recordSyncMap({
        entityType: "bill",
        localId: purchaseOrderId,
        externalId: "",
        status: "failed",
        errorMessage: res.errorText,
      });
      return false;
    }

    const externalIntId = extractExternalIntegerId(res.data);
    if (externalIntId === null) {
      await recordSyncMap({
        entityType: "bill",
        localId: purchaseOrderId,
        externalId: "",
        status: "failed",
        errorMessage: "Bigcapital bill response did not include a valid integer id.",
      });
      return false;
    }

    await recordSyncMap({
      entityType: "bill",
      localId: purchaseOrderId,
      externalId: String(externalIntId),
      status: "synced",
    });
    return true;
  } catch (err) {
    await recordSyncMap({
      entityType: "bill",
      localId: purchaseOrderId,
      externalId: "",
      status: "failed",
      errorMessage: err instanceof Error ? err.message : "Failed to reach Bigcapital",
    });
    return false;
  }
}

export function normalizeVendorInvoiceKey(
  vendorName: string | null | undefined,
  poInvoiceNumber: string | null | undefined,
): string {
  const normInvoice = String(poInvoiceNumber || "").trim().toLowerCase();
  if (!normInvoice) return "";
  const normVendor = String(vendorName || "vendor").trim().toLowerCase() || "vendor";
  return `parts_bill:${normVendor}::${normInvoice}`;
}

/**
 * Syncs one or more Parts Queue rows sharing the same normalized (vendor_name, po_invoice_number)
 * as a single idempotent Bigcapital Vendor Bill.
 * Requires a non-empty po_invoice_number before pushing.
 */
export async function syncPartsQueueVendorBillToBigcapital(params: {
  vendorName: string;
  poInvoiceNumber: string;
  forceSettingOverride?: boolean;
}): Promise<{
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  already_synced?: boolean;
  external_id?: string;
  grouped_count?: number;
}> {
  const billKey = normalizeVendorInvoiceKey(params.vendorName, params.poInvoiceNumber);
  if (!billKey) {
    return { ok: false, skipped: true, reason: "po_invoice_number_required" };
  }

  const settings = await getAccountingSettingsRow();
  if (Number(settings.enabled) !== 1 || !settings.bigcapital_url.trim()) {
    return { ok: false, skipped: true, reason: "accounting_disabled" };
  }
  if (!params.forceSettingOverride && Number(settings.auto_sync_bills) !== 1) {
    return { ok: false, skipped: true, reason: "auto_sync_bills_disabled" };
  }

  const normVendor = String(params.vendorName || "vendor").trim().toLowerCase() || "vendor";
  const normInvoice = String(params.poInvoiceNumber || "").trim().toLowerCase();

  // Check existing sync map first for strict idempotency
  const existingMap = await get<AccountingSyncMapRow>(
    "SELECT * FROM accounting_sync_map WHERE entity_type = 'bill' AND local_id = ?",
    [billKey],
  );
  if (existingMap && existingMap.sync_status === "synced" && parsePositiveIntId(existingMap.external_id) !== null) {
    await run(
      `UPDATE parts_orders
       SET external_accounting_id = ?
       WHERE lower(trim(COALESCE(NULLIF(vendor_name, ''), supplier, 'vendor'))) = ?
         AND lower(trim(COALESCE(po_invoice_number, ''))) = ?
         AND (external_accounting_id IS NULL OR external_accounting_id = '')`,
      [existingMap.external_id, normVendor, normInvoice],
    );
    return { ok: true, already_synced: true, external_id: existingMap.external_id };
  }

  // Group all parts_orders sharing this normalized (vendor, po_invoice_number)
  const matchingOrders = await query<{
    id: string;
    part_name: string;
    part_number: string;
    quantity: number;
    received_qty: number;
    unit_cost: number;
    vendor_name: string;
    supplier: string;
    po_invoice_number: string;
    ordered_at: string;
    received_at: string;
    external_accounting_id: string;
  }>(
    `SELECT id, part_name, part_number, quantity, received_qty, unit_cost,
       vendor_name, supplier, po_invoice_number, ordered_at, received_at, external_accounting_id
     FROM parts_orders
     WHERE lower(trim(COALESCE(NULLIF(vendor_name, ''), supplier, 'vendor'))) = ?
       AND lower(trim(COALESCE(po_invoice_number, ''))) = ?
       AND status != 'cancelled'
     ORDER BY requested_at ASC`,
    [normVendor, normInvoice],
  );

  if (matchingOrders.length === 0) {
    return { ok: false, skipped: true, reason: "no_matching_orders" };
  }

  // Secondary idempotency guard via external_accounting_id on any matching row
  const alreadyLinked = matchingOrders.find((o) => parsePositiveIntId(o.external_accounting_id) !== null);
  if (alreadyLinked) {
    await run(
      `UPDATE parts_orders
       SET external_accounting_id = ?
       WHERE lower(trim(COALESCE(NULLIF(vendor_name, ''), supplier, 'vendor'))) = ?
         AND lower(trim(COALESCE(po_invoice_number, ''))) = ?`,
      [alreadyLinked.external_accounting_id, normVendor, normInvoice],
    );
    return {
      ok: true,
      already_synced: true,
      external_id: alreadyLinked.external_accounting_id,
      grouped_count: matchingOrders.length,
    };
  }

  const currencyCode = await resolveBigcapitalCurrencyCode(settings.bigcapital_url, settings.api_key);
  const displayVendor = matchingOrders[0].vendor_name || matchingOrders[0].supplier || params.vendorName || "Vendor";
  const displayInvoice = matchingOrders[0].po_invoice_number || params.poInvoiceNumber.trim();
  const billDate = (matchingOrders[0].received_at || matchingOrders[0].ordered_at || new Date().toISOString()).slice(0, 10);

  let subtotal = 0;
  const entries = matchingOrders.map((o, idx) => {
    const qty = Number(o.received_qty || 0) > 0 ? Number(o.received_qty) : Number(o.quantity || 1);
    const rate = Number(o.unit_cost || 0);
    const amount = Math.round(qty * rate * 100) / 100;
    subtotal += amount;
    return {
      index: idx + 1,
      name: o.part_name || o.part_number || "Part",
      description: o.part_number ? `SKU/MPN: ${o.part_number}` : o.part_name || "",
      quantity: qty,
      rate,
      amount,
    };
  });
  subtotal = Math.round(subtotal * 100) / 100;

  const billPayload = {
    vendorName: displayVendor,
    billNumber: displayInvoice,
    referenceNo: billKey,
    billDate,
    dueDate: billDate,
    currencyCode,
    subtotal,
    total: subtotal,
    entries,
  };

  try {
    const res = await bigcapitalRequest({
      baseUrl: settings.bigcapital_url,
      apiKey: settings.api_key,
      method: "POST",
      path: BIGCAPITAL_API_PATHS.bills,
      body: billPayload,
      timeoutMs: 10_000,
    });

    if (!res.ok) {
      await recordSyncMap({
        entityType: "bill",
        localId: billKey,
        externalId: "",
        status: "failed",
        errorMessage: res.errorText,
      });
      return { ok: false, reason: res.errorText };
    }

    const externalIntId = extractExternalIntegerId(res.data);
    if (externalIntId === null) {
      const reason = "Bigcapital bill response did not include a valid integer id.";
      await recordSyncMap({
        entityType: "bill",
        localId: billKey,
        externalId: "",
        status: "failed",
        errorMessage: reason,
      });
      return { ok: false, reason };
    }

    const externalId = String(externalIntId);
    await recordSyncMap({
      entityType: "bill",
      localId: billKey,
      externalId,
      status: "synced",
    });
    for (const o of matchingOrders) {
      await run("UPDATE parts_orders SET external_accounting_id = ? WHERE id = ?", [externalId, o.id]);
    }
    return { ok: true, external_id: externalId, grouped_count: matchingOrders.length };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to reach Bigcapital";
    await recordSyncMap({
      entityType: "bill",
      localId: billKey,
      externalId: "",
      status: "failed",
      errorMessage: msg,
    });
    return { ok: false, reason: msg };
  }
}

export async function retryFailedAccountingSyncs(): Promise<{
  attempted: number;
  succeeded: number;
  failed: number;
}> {
  const settings = await getAccountingSettingsRow();
  if (Number(settings.enabled) !== 1 || !settings.bigcapital_url.trim()) {
    throw new Error("Accounting integration must be enabled with a valid Bigcapital URL before retrying syncs.");
  }

  // Strict parent-first dependency ordering:
  // customer -> invoice -> estimate -> payment -> bill
  const failedRows = await query<AccountingSyncMapRow>(
    `SELECT * FROM accounting_sync_map
     WHERE sync_status = 'failed'
     ORDER BY CASE entity_type
       WHEN 'customer' THEN 0
       WHEN 'invoice' THEN 1
       WHEN 'estimate' THEN 2
       WHEN 'payment' THEN 3
       WHEN 'bill' THEN 4
       ELSE 5
     END ASC, last_synced_at ASC`,
  );

  let attempted = 0;
  let succeeded = 0;
  let failed = 0;

  for (const row of failedRows) {
    attempted += 1;
    let ok = false;

    if (row.entity_type === "customer") {
      ok = Boolean(await syncCustomerToBigcapital(row.local_id, { forceSettingOverride: true, forceResync: true }));
    } else if (row.entity_type === "invoice") {
      ok = await syncPaidInvoiceToBigcapital(row.local_id, { forceSettingOverride: true });
    } else if (row.entity_type === "estimate") {
      ok = await syncEstimateToBigcapital(row.local_id, { forceSettingOverride: true });
    } else if (row.entity_type === "payment") {
      // If its parent invoice retry already synced this payment earlier in this run, skip re-posting
      const refreshed = await get<AccountingSyncMapRow>(
        "SELECT sync_status, external_id FROM accounting_sync_map WHERE entity_type = 'payment' AND local_id = ?",
        [row.local_id],
      );
      if (refreshed?.sync_status === "synced" && parsePositiveIntId(refreshed.external_id) !== null) {
        ok = true;
      } else if (row.local_id.startsWith("invoice:")) {
        ok = await syncPaidInvoiceToBigcapital(row.local_id.slice("invoice:".length), {
          forceSettingOverride: true,
        });
      } else {
        const payRow = await get<{ invoice_id: string }>("SELECT invoice_id FROM invoice_payments WHERE id = ?", [
          row.local_id,
        ]);
        if (payRow?.invoice_id) {
          ok = await syncPaidInvoiceToBigcapital(payRow.invoice_id, { forceSettingOverride: true });
        }
      }
    } else if (row.entity_type === "bill") {
      if (row.local_id.startsWith("parts_bill:")) {
        const rest = row.local_id.slice("parts_bill:".length);
        const sepIdx = rest.indexOf("::");
        if (sepIdx > -1) {
          const vendorName = rest.slice(0, sepIdx);
          const poInvoiceNumber = rest.slice(sepIdx + 2);
          const res = await syncPartsQueueVendorBillToBigcapital({
            vendorName,
            poInvoiceNumber,
            forceSettingOverride: true,
          });
          ok = res.ok;
        }
      } else {
        ok = await syncVendorBillToBigcapital(row.local_id, { forceSettingOverride: true });
      }
    }

    if (ok) succeeded += 1;
    else failed += 1;
  }

  return { attempted, succeeded, failed };
}

/**
 * Syncs a submitted/issued third-party Payer Invoice (`bill_to_type = 'payer'`)
 * to Bigcapital `/api/sale-invoices` under the payer's linked corporate customer (`invoice.customer_id`).
 * Strictly skips Draft, Pending Estimate, Submitted-for-Auth, Approved-but-Draft, Denied, and Cancelled payer invoices.
 */
export async function syncPayerInvoiceToBigcapital(
  invoiceId: string,
  options?: { forceSettingOverride?: boolean },
): Promise<boolean> {
  const settings = await getAccountingSettingsRow();
  if (Number(settings.enabled) !== 1 || !settings.bigcapital_url.trim()) return false;
  if (!options?.forceSettingOverride && Number(settings.auto_sync_invoices) !== 1) return false;

  const invoice = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    bill_to_type?: string;
    auth_status?: string;
    status: string;
    subtotal: number;
    tax_rate: number;
    tax_amount: number;
    total: number;
    notes: string;
    due_date: string;
    paid_date: string;
    created_at: string;
  }>("SELECT * FROM invoices WHERE id = ?", [invoiceId]);

  if (!invoice) return false;
  if (String(invoice.bill_to_type || "customer").toLowerCase() !== "payer") return false;
  if (invoice.status === "draft" || invoice.status === "cancelled") return false;

  const authStatus = String(invoice.auth_status || "pending_estimate").toLowerCase();
  if (["pending_estimate", "submitted", "approved_full", "approved_partial", "denied"].includes(authStatus)) {
    return false;
  }

  const existingInvMap = await get<AccountingSyncMapRow>(
    "SELECT * FROM accounting_sync_map WHERE entity_type = 'invoice' AND local_id = ?",
    [invoiceId],
  );
  if (existingInvMap?.sync_status === "synced" && parsePositiveIntId(existingInvMap.external_id) !== null) {
    return true;
  }

  const externalCustomerIntId = await ensureSyncedCustomerIntegerId(invoice.customer_id);
  if (externalCustomerIntId === null) {
    await recordSyncMap({
      entityType: "invoice",
      localId: invoiceId,
      externalId: "",
      status: "failed",
      errorMessage: "Parent corporate payer customer could not be synced to Bigcapital (missing integer customerId).",
    });
    return false;
  }

  const currencyCode = await resolveBigcapitalCurrencyCode(settings.bigcapital_url, settings.api_key);
  const mappings = parseAccountMappings(settings.account_mappings_json);
  const lines = await query<{
    description: string;
    quantity: number;
    unit_price: number;
    total: number;
    source_type?: string;
  }>(
    "SELECT description, quantity, unit_price, total, COALESCE(source_type, '') AS source_type FROM invoice_lines WHERE invoice_id = ?",
    [invoiceId],
  );

  const invoicePayload = buildBigcapitalSaleInvoicePayload({
    customerId: externalCustomerIntId,
    invoice,
    lines,
    mappings,
    currencyCode,
  });

  try {
    const invRes = await bigcapitalRequest({
      baseUrl: settings.bigcapital_url,
      apiKey: settings.api_key,
      method: "POST",
      path: BIGCAPITAL_API_PATHS.saleInvoices,
      body: invoicePayload,
      timeoutMs: 10_000,
    });

    if (!invRes.ok) {
      await recordSyncMap({
        entityType: "invoice",
        localId: invoiceId,
        externalId: "",
        status: "failed",
        errorMessage: invRes.errorText,
      });
      return false;
    }

    const externalInvoiceIntId = extractExternalIntegerId(invRes.data);
    if (externalInvoiceIntId === null) {
      await recordSyncMap({
        entityType: "invoice",
        localId: invoiceId,
        externalId: "",
        status: "failed",
        errorMessage: "Bigcapital sale invoice response did not include a valid integer id.",
      });
      return false;
    }

    await recordSyncMap({
      entityType: "invoice",
      localId: invoiceId,
      externalId: String(externalInvoiceIntId),
      status: "synced",
    });
    return true;
  } catch (err) {
    await recordSyncMap({
      entityType: "invoice",
      localId: invoiceId,
      externalId: "",
      status: "failed",
      errorMessage: err instanceof Error ? err.message : "Failed to reach Bigcapital",
    });
    return false;
  }
}

/**
 * Non-blocking async background triggers safe to invoke with `void ...` from API routes.
 */
export function triggerCustomerSync(customerId: string): void {
  void syncCustomerToBigcapital(customerId).catch(() => undefined);
}

export function triggerPaidInvoiceSync(invoiceId: string): void {
  void syncPaidInvoiceToBigcapital(invoiceId).catch(() => undefined);
}

export function triggerPayerInvoiceSync(invoiceId: string): void {
  void syncPayerInvoiceToBigcapital(invoiceId).catch(() => undefined);
}

export function triggerEstimateSync(quoteId: string): void {
  void syncEstimateToBigcapital(quoteId).catch(() => undefined);
}

export function triggerVendorBillSync(purchaseOrderId: string): void {
  void syncVendorBillToBigcapital(purchaseOrderId).catch(() => undefined);
}
