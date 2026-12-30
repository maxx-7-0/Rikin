import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { Context } from "hono";
import { OpenAPIHono, createRoute, z } from "../app-factory.js";
import { get, query, run } from "../db.js";
import { sha256Hex } from "../lib/crypto.js";
import {
  deleteAppSetting,
  getEncryptedAppSetting,
  setEncryptedAppSetting,
} from "../fsm-auth-webhooks.js";
import { checkPermission } from "../middleware/permissions.js";
import { buildZipArchive } from "../lib/zip-packager.js";
import { ensureCustomizationSchema, getActiveCustomFieldDefinitions } from "../fsm-customization.js";
import { geocodeAndPersistJobAddress } from "../fsm-extensions.js";
import { parseCustomFieldsJson, type CustomFieldDefinition } from "../../shared/field-rules.js";
import {
  applyAutoTriggerPayerForJob,
  ensureMultiPayerSchema,
} from "../lib/multi-payer-billing.js";

const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });
const IdParam = z.object({ id: z.string().uuid() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

const BRIDGE_ENABLED_KEY = "bridge_enabled";
const BRIDGE_TOKEN_HASH_KEY = "bridge_token_hash";
const BRIDGE_TOKEN_HINT_KEY = "bridge_token_hint";
const BRIDGE_TOKEN_UPDATED_AT_KEY = "bridge_token_updated_at";

const DEFAULT_SERVICEPOWER_DISPATCH_SELECTORS = {
  dispatchNumber: "#dispatchNumber, input[name='dispatchNumber'], [data-field='dispatchNumber']",
  customerName: "#customerName, input[name='customerName'], [data-field='customerName']",
  phone: "#customerPhone, input[name='phone'], [data-field='phone']",
  email: "#customerEmail, input[name='email'], [data-field='email']",
  address: "#serviceAddress, input[name='address'], [data-field='address']",
  city: "#serviceCity, input[name='city'], [data-field='city']",
  state: "#serviceState, input[name='state'], [data-field='state']",
  zip: "#serviceZip, input[name='zip'], [data-field='zip']",
  scheduledDate: "#scheduledDate, input[name='scheduledDate']",
  scheduledTime: "#scheduledTime, input[name='scheduledTime']",
  brand: "#applianceBrand, input[name='brand'], [data-field='brand']",
  model: "#modelNumber, input[name='model'], [data-field='model']",
  serial: "#serialNumber, input[name='serial'], [data-field='serial']",
  issueDescription: "#problemDescription, textarea[name='issue'], [data-field='issueDescription']",
};

const DEFAULT_SERVICEPOWER_CLAIM_SELECTORS = {
  dispatchNumber: "#claimDispatchNumber, input[name='dispatchNumber']",
  customerName: "#claimCustomerName, input[name='customerName']",
  brand: "#claimBrand, input[name='brand']",
  model: "#claimModel, input[name='model']",
  serial: "#claimSerial, input[name='serial']",
  techNotes: "#claimTechNotes, textarea[name='techNotes']",
  resolutionSummary: "#claimResolution, textarea[name='resolutionSummary']",
  oemPartNumbers: "#claimPartNumbers, textarea[name='oemPartNumbers'], input[name='partNumbers']",
};

const EXTENSION_FILES = ["manifest.json", "background.js", "popup.html", "popup.js"] as const;

let bridgeSchemaReady = false;

export interface BridgeProfileRow {
  id: string;
  name: string;
  url_pattern: string;
  is_enabled: number;
  dispatch_selectors_json: string;
  claim_selectors_json: string;
  default_tag: string;
  updated_at: string;
}

export async function ensureBridgeSchema(): Promise<void> {
  if (bridgeSchemaReady) return;
  bridgeSchemaReady = true;
  try {
    await run(`
      CREATE TABLE IF NOT EXISTS bridge_profiles (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        name TEXT NOT NULL,
        url_pattern TEXT NOT NULL,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        dispatch_selectors_json TEXT NOT NULL DEFAULT '{}',
        claim_selectors_json TEXT NOT NULL DEFAULT '{}',
        default_tag TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_bridge_profiles_enabled ON bridge_profiles(is_enabled, name)");

    await run(`
      CREATE TABLE IF NOT EXISTS bridge_dispatches (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        dispatch_number TEXT NOT NULL UNIQUE COLLATE NOCASE,
        profile_id TEXT REFERENCES bridge_profiles(id) ON DELETE SET NULL,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        brand TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        serial TEXT NOT NULL DEFAULT '',
        raw_payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_bridge_dispatches_job ON bridge_dispatches(job_id)");

    await run(`
      CREATE TABLE IF NOT EXISTS browser_bridge_tokens (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_used_at TEXT,
        revoked_at TEXT,
        revoked_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_browser_bridge_tokens_hash ON browser_bridge_tokens(token_hash)");
    await run("CREATE INDEX IF NOT EXISTS idx_browser_bridge_tokens_revoked ON browser_bridge_tokens(revoked_at, created_at DESC)");

    await run(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, '0')", [BRIDGE_ENABLED_KEY]);

    // Seamless migration: if a legacy single token exists in app_settings, import it as "Legacy Token"
    await migrateLegacyBridgeTokenIfNeeded();

    const seeded = await get<{ value: string }>(
      "SELECT value FROM _meta WHERE key = 'bridge_servicepower_seeded'",
    );
    if (!seeded) {
      const existingCount = await get<{ n: number }>("SELECT COUNT(*) AS n FROM bridge_profiles");
      if ((existingCount?.n ?? 0) === 0) {
        await run(
          `INSERT INTO bridge_profiles (
             name, url_pattern, is_enabled, dispatch_selectors_json, claim_selectors_json, default_tag
           ) VALUES (?, ?, 0, ?, ?, ?)`,
          [
            "ServicePower",
            "*://*.servicepower.com/*",
            JSON.stringify(DEFAULT_SERVICEPOWER_DISPATCH_SELECTORS, null, 2),
            JSON.stringify(DEFAULT_SERVICEPOWER_CLAIM_SELECTORS, null, 2),
            "ServicePower",
          ],
        );
      }
      await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('bridge_servicepower_seeded', '1')");
    }
  } catch (err) {
    console.error("Browser Bridge schema initialization error:", err);
    bridgeSchemaReady = false;
  }
}

function parseSelectorMapJson(raw: string): { ok: true; map: Record<string, string>; formatted: string } | { ok: false; error: string } {
  const trimmed = (raw || "").trim() || "{}";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Selector map must be a JSON object of field -> CSS selector strings." };
    }
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const key = k.trim();
      if (!key) continue;
      if (typeof v !== "string") {
        return { ok: false, error: `Selector for "${key}" must be a CSS selector string.` };
      }
      clean[key] = v.trim();
    }
    return { ok: true, map: clean, formatted: JSON.stringify(clean, null, 2) };
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${(err as Error).message}` };
  }
}

function safeParseSelectorMap(raw: string): Record<string, string> {
  const res = parseSelectorMapJson(raw);
  return res.ok ? res.map : {};
}

async function isBridgeEnabled(): Promise<boolean> {
  const row = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", [BRIDGE_ENABLED_KEY]);
  return row?.value === "1" || row?.value === "true";
}

async function setBridgeEnabled(enabled: boolean): Promise<void> {
  await run(
    "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    [BRIDGE_ENABLED_KEY, enabled ? "1" : "0"],
  );
}

async function getStoredBridgeTokenHash(): Promise<string> {
  return (await getEncryptedAppSetting(BRIDGE_TOKEN_HASH_KEY)).trim();
}

async function migrateLegacyBridgeTokenIfNeeded(): Promise<void> {
  try {
    const legacyHash = await getStoredBridgeTokenHash();
    if (!legacyHash) return;
    const existing = await get<{ id: string }>(
      "SELECT id FROM browser_bridge_tokens WHERE token_hash = ?",
      [legacyHash],
    );
    if (existing) return;
    const [hintRow, updatedRow] = await Promise.all([
      get<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", [BRIDGE_TOKEN_HINT_KEY]),
      get<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", [BRIDGE_TOKEN_UPDATED_AT_KEY]),
    ]);
    await run(
      `INSERT OR IGNORE INTO browser_bridge_tokens
        (name, token_hash, token_prefix, created_at)
       VALUES ('Legacy Token', ?, ?, COALESCE(NULLIF(?, ''), datetime('now')))`,
      [legacyHash, hintRow?.value || "rikin_br_••••", updatedRow?.value || ""],
    );
  } catch {
    // Best-effort migration
  }
}

const lastUsedTouchCache = new Map<string, number>();

function touchTokenLastUsedThrottled(tokenId: string, existingLastUsed: string | null): void {
  const now = Date.now();
  const prevTouch = lastUsedTouchCache.get(tokenId) || 0;
  // Always record first use immediately; thereafter throttle DB writes to once per 60s
  if (existingLastUsed && now - prevTouch < 60_000) return;
  lastUsedTouchCache.set(tokenId, now);
  void run("UPDATE browser_bridge_tokens SET last_used_at = datetime('now') WHERE id = ?", [tokenId]).catch(() => {});
}

interface BridgeTokenListRow {
  id: string;
  name: string;
  token_prefix: string;
  created_by_user_id: string | null;
  created_by_name: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_by_user_id: string | null;
  revoked_by_name: string | null;
}

async function listBridgeTokenRecords() {
  await migrateLegacyBridgeTokenIfNeeded();
  const rows = await query<BridgeTokenListRow>(
    `SELECT t.id, t.name, t.token_prefix, t.created_by_user_id,
            COALESCE(u1.display_name, u1.username, 'Admin') AS created_by_name,
            t.created_at, t.last_used_at, t.revoked_at, t.revoked_by_user_id,
            COALESCE(u2.display_name, u2.username) AS revoked_by_name
     FROM browser_bridge_tokens t
     LEFT JOIN users u1 ON u1.id = t.created_by_user_id
     LEFT JOIN users u2 ON u2.id = t.revoked_by_user_id
     ORDER BY CASE WHEN t.revoked_at IS NULL THEN 0 ELSE 1 END, t.created_at DESC`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    token_prefix: r.token_prefix,
    created_by_user_id: r.created_by_user_id,
    created_by_name: r.created_by_name || "Admin",
    created_at: r.created_at,
    last_used_at: r.last_used_at || null,
    revoked_at: r.revoked_at || null,
    revoked_by_user_id: r.revoked_by_user_id,
    revoked_by_name: r.revoked_by_name || null,
    status: r.revoked_at ? ("Revoked" as const) : ("Active" as const),
  }));
}

function verifyBearerHashConstantTime(candidateToken: string, storedHexHash: string): boolean {
  if (!candidateToken || !storedHexHash) return false;
  const candidateBuf = Buffer.from(sha256Hex(candidateToken), "hex");
  const expectedBuf = Buffer.from(storedHexHash, "hex");
  if (candidateBuf.length !== 32 || expectedBuf.length !== 32) return false;
  return timingSafeEqual(candidateBuf, expectedBuf);
}

function applyExtensionCorsHeaders(c: Context): void {
  const origin = (c.req.header("origin") || "").trim();
  if (origin.startsWith("chrome-extension://") && /^chrome-extension:\/\/[a-z]{32}$/i.test(origin)) {
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Vary", "Origin");
    c.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    c.header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Bridge-Token");
  }
}

async function requireBridgeBearerAuth(c: Context): Promise<Response | null> {
  await ensureBridgeSchema();
  await migrateLegacyBridgeTokenIfNeeded();
  applyExtensionCorsHeaders(c);

  const enabled = await isBridgeEnabled();
  if (!enabled) {
    return c.json(
      { error: "Browser Bridge is disabled. Enable it in System Settings → Browser Bridge.", code: "BRIDGE_DISABLED" },
      403,
    );
  }

  const activeCountRow = await get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM browser_bridge_tokens WHERE revoked_at IS NULL",
  );
  const legacyHash = await getStoredBridgeTokenHash();
  if ((activeCountRow?.n ?? 0) === 0 && !legacyHash) {
    return c.json(
      { error: "Browser Bridge token is not configured or has been revoked.", code: "BRIDGE_TOKEN_NOT_SET" },
      401,
    );
  }

  const authHeader = (c.req.header("authorization") || "").trim();
  const altHeader = (c.req.header("x-bridge-token") || "").trim();
  let candidateToken = "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    candidateToken = authHeader.slice(7).trim();
  } else if (altHeader) {
    candidateToken = altHeader;
  } else {
    return c.json({ error: "Missing Authorization: Bearer token.", code: "BRIDGE_UNAUTHORIZED" }, 401);
  }

  const candidateHash = sha256Hex(candidateToken);
  const matched = await get<{ id: string; token_hash: string; last_used_at: string | null }>(
    "SELECT id, token_hash, last_used_at FROM browser_bridge_tokens WHERE token_hash = ? AND revoked_at IS NULL",
    [candidateHash],
  );
  if (matched && verifyBearerHashConstantTime(candidateToken, matched.token_hash)) {
    touchTokenLastUsedThrottled(matched.id, matched.last_used_at);
    return null;
  }

  // Fallback for legacy env/settings token ONLY if not explicitly revoked in browser_bridge_tokens
  if (legacyHash && verifyBearerHashConstantTime(candidateToken, legacyHash)) {
    const revokedLegacy = await get<{ id: string }>(
      "SELECT id FROM browser_bridge_tokens WHERE token_hash = ? AND revoked_at IS NOT NULL",
      [legacyHash],
    );
    if (!revokedLegacy) {
      return null;
    }
  }

  return c.json({ error: "Invalid or revoked Browser Bridge token.", code: "BRIDGE_UNAUTHORIZED" }, 401);
}

async function nextJobIdentifier(): Promise<string> {
  const counter = await get<{ value: string }>(
    "INSERT INTO _meta (key, value) VALUES ('job_counter', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value",
  );
  const prefixRow = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'identifier_prefix'");
  const prefix = (prefixRow?.value || "JOB").trim() || "JOB";
  const num = Number(counter?.value || 1);
  return `${prefix}-${String(num).padStart(4, "0")}`;
}

function normalizePhoneDigits(phone: string): string {
  return (phone || "").replace(/\D+/g, "");
}

/**
 * Strips internal warehouse tracking labels like `P-1042` / `BO-0005` so warranty portals receive raw OEM MPNs.
 */
export function stripInternalPartCodeToOemMpn(raw: string | null | undefined): string {
  const input = (raw || "").trim();
  if (!input) return "";

  // Remove parenthetical or delimited internal tracking tokens like "(P-0123)", "P-0123 /", "[P-0123]", "BO-0001"
  let cleaned = input
    .replace(/\(\s*(?:P|BO)-\d+\s*\)/gi, " ")
    .replace(/\[\s*(?:P|BO)-\d+\s*\]/gi, " ")
    .replace(/(?:^|[\s/|·:,-]+)(?:P|BO)-\d+(?=$|[\s/|·:,-]+)/gi, " ")
    .replace(/^[\s/|·:,-]+|[\s/|·:,-]+$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  // If the entire string was just an internal code, return empty
  if (/^(?:P|BO)-\d+$/i.test(cleaned)) {
    return "";
  }
  return cleaned;
}

async function ensureAndAttachDefaultTag(jobId: string, tagNameRaw: string): Promise<string | null> {
  const tagName = (tagNameRaw || "").trim().slice(0, 48);
  if (!tagName) return null;

  let tag = await get<{ id: string; name: string; allowed_entities_json: string; is_active: number }>(
    "SELECT id, name, allowed_entities_json, is_active FROM tags WHERE lower(name) = lower(?)",
    [tagName],
  );

  if (!tag) {
    tag = await get<{ id: string; name: string; allowed_entities_json: string; is_active: number }>(
      `INSERT INTO tags (name, color, allowed_entities_json, sort_order, is_active, created_by_username)
       VALUES (?, '#2563eb', '["job","customer"]', 50, 1, 'browser-bridge')
       RETURNING id, name, allowed_entities_json, is_active`,
      [tagName],
    );
  } else {
    let allowed: string[] = [];
    try {
      const parsed = JSON.parse(tag.allowed_entities_json || "[]");
      if (Array.isArray(parsed)) allowed = parsed.map(String);
    } catch {
      allowed = [];
    }
    const needsJobScope = !allowed.includes("job");
    if (needsJobScope || tag.is_active !== 1) {
      const nextAllowed = needsJobScope ? [...allowed, "job"] : allowed;
      await run(
        "UPDATE tags SET is_active = 1, allowed_entities_json = ?, updated_at = datetime('now') WHERE id = ?",
        [JSON.stringify(nextAllowed), tag.id],
      );
    }
  }

  if (tag) {
    await run(
      `INSERT OR IGNORE INTO entity_tags (tag_id, entity_type, entity_id, assigned_by_username)
       VALUES (?, 'job', ?, 'browser-bridge')`,
      [tag.id, jobId],
    );
    return tag.name;
  }
  return null;
}

function normalizeFieldToken(raw: string): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeCompactAlnum(raw: string): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function stripTrailingPluralS(token: string): string {
  return token.length > 3 && token.endsWith("s") && !token.endsWith("ss") ? token.slice(0, -1) : token;
}

function matchDropdownOption(
  options: readonly string[],
  rawValue: string,
  allowSegmentMatch = false,
): string | null {
  const clean = rawValue.trim();
  if (!clean || options.length === 0) return null;

  const targetLower = clean.toLowerCase();
  for (const opt of options) {
    if (opt.trim().toLowerCase() === targetLower) return opt;
  }

  const targetCompact = normalizeCompactAlnum(clean);
  if (targetCompact) {
    for (const opt of options) {
      if (normalizeCompactAlnum(opt) === targetCompact) return opt;
    }
  }

  if (allowSegmentMatch) {
    const targetSingular = stripTrailingPluralS(targetLower);
    const targetCompactSingular = stripTrailingPluralS(targetCompact);
    for (const opt of options) {
      const optLower = opt.trim().toLowerCase();
      if (stripTrailingPluralS(optLower) === targetSingular) return opt;

      const segments = opt
        .split("/")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const seg of segments) {
        const segLower = seg.toLowerCase();
        const segCompact = normalizeCompactAlnum(seg);
        if (
          segLower === targetLower ||
          stripTrailingPluralS(segLower) === targetSingular ||
          (targetCompact && (segCompact === targetCompact || stripTrailingPluralS(segCompact) === targetCompactSingular))
        ) {
          return opt;
        }
      }
    }
  }

  return null;
}

type BridgeMappedFieldKind = "warranty" | "brand" | "dispatch_source" | "product";

const UPPERCASE_PRODUCT_ACRONYMS = new Set([
  "AC",
  "BBQ",
  "BTU",
  "HE",
  "HVAC",
  "LED",
  "LP",
  "OTR",
  "PTAC",
  "RV",
  "TV",
]);

function normalizeProductLabel(raw: string): string {
  const collapsed = String(raw || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 80)
    .trim();
  if (!collapsed) return "";

  const hasUpper = /[A-Z]/.test(collapsed);
  const hasLower = /[a-z]/.test(collapsed);
  const needsCaseNormalization = !hasUpper || !hasLower;

  if (!needsCaseNormalization) {
    return collapsed;
  }

  return collapsed
    .split(" ")
    .map((word) => {
      if (word === "/" || word === "-" || word === "&") return word;
      return word
        .split(/([/-])/)
        .map((part) => {
          if (!part || part === "/" || part === "-") return part;
          const upper = part.toUpperCase();
          if (UPPERCASE_PRODUCT_ACRONYMS.has(upper)) return upper;
          return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
        })
        .join("");
    })
    .join(" ");
}

function findJobCustomFieldDef(
  defs: readonly CustomFieldDefinition[],
  kind: BridgeMappedFieldKind,
): CustomFieldDefinition | undefined {
  if (kind === "product") {
    // Prefer an explicit "Product" label match first (case-insensitive)
    const byProductLabel = defs.find((d) => normalizeFieldToken(d.display_label) === "product");
    if (byProductLabel) return byProductLabel;
  }

  const keySets: Record<BridgeMappedFieldKind, ReadonlySet<string>> = {
    warranty: new Set([
      "cf_warranty_number",
      "cf_warranty",
      "warranty_number",
      "warranty_num",
      "warranty_id",
      "warranty",
      "cf_dispatch_number",
      "dispatch_number",
    ]),
    brand: new Set(["cf_brand", "brand", "cf_manufacturer", "manufacturer"]),
    dispatch_source: new Set(["cf_dispatch_source", "dispatch_source", "cf_lead_source", "lead_source", "source"]),
    product: new Set([
      "cf_product",
      "product",
      "cf_appliance_type",
      "appliance_type",
      "cf_equipment_type",
      "equipment_type",
      "product_type",
    ]),
  };

  const exactByKey = defs.find((d) => keySets[kind].has(d.field_key.toLowerCase()));
  if (exactByKey) return exactByKey;

  if (kind === "warranty") {
    const warrantyLabels = new Set(["warranty #", "warranty number", "warranty no", "warranty id", "warranty", "dispatch #"]);
    return defs.find(
      (d) =>
        (d.field_type === "text" || d.field_type === "textarea" || d.field_type === "number") &&
        (warrantyLabels.has(normalizeFieldToken(d.display_label)) ||
          normalizeFieldToken(d.display_label).includes("warranty #") ||
          normalizeFieldToken(d.display_label).includes("warranty number")),
    );
  }

  if (kind === "brand") {
    return defs.find((d) => {
      const label = normalizeFieldToken(d.display_label);
      return label === "brand" || label === "brand manufacturer" || label.includes("brand") || label === "manufacturer";
    });
  }

  if (kind === "dispatch_source") {
    return defs.find((d) => {
      const label = normalizeFieldToken(d.display_label);
      return label === "dispatch source" || label.includes("dispatch source");
    });
  }

  return defs.find((d) => {
    const label = normalizeFieldToken(d.display_label);
    return label === "product" || label === "product type" || label === "appliance type" || label === "equipment type";
  });
}

async function ensureDropdownOption(
  def: CustomFieldDefinition,
  rawValue: string,
  allowSegmentMatch = false,
): Promise<string | null> {
  const cleanValue = rawValue.trim().slice(0, 80);
  if (!cleanValue) return null;

  if (def.field_type !== "select" && def.field_type !== "multiselect") {
    return cleanValue;
  }

  const matched = matchDropdownOption(def.options, cleanValue, allowSegmentMatch);
  if (matched) return matched;

  // Auto-add the new option to the active dropdown options (before trailing "Other" if present)
  const nextOptions = [...def.options];
  const lastIdx = nextOptions.length - 1;
  if (lastIdx >= 0 && nextOptions[lastIdx].trim().toLowerCase() === "other") {
    nextOptions.splice(lastIdx, 0, cleanValue);
  } else {
    nextOptions.push(cleanValue);
  }

  await run(
    "UPDATE custom_field_definitions SET options_json = ? WHERE id = ?",
    [JSON.stringify(nextOptions), def.id],
  );
  def.options = nextOptions;
  return cleanValue;
}

function isEmptyCustomFieldValue(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === "string") return val.trim() === "";
  if (Array.isArray(val)) return val.length === 0;
  return false;
}

export async function resolveBridgeCustomFields(params: {
  dispatchNumber: string;
  brand?: string;
  profileName?: string;
  product?: string;
  applianceType?: string;
  existingValues?: Record<string, unknown>;
}): Promise<{
  values: Record<string, unknown>;
  normalizedBrand: string | null;
  normalizedApplianceType: string | null;
}> {
  await ensureCustomizationSchema();
  const defs = await getActiveCustomFieldDefinitions("job");
  const values: Record<string, unknown> = {};
  let normalizedBrand: string | null = null;
  let normalizedApplianceType: string | null = null;

  const warrantyDef = findJobCustomFieldDef(defs, "warranty");
  if (warrantyDef && params.dispatchNumber.trim()) {
    values[warrantyDef.field_key] = params.dispatchNumber.trim();
  }

  const rawBrand = (params.brand || "").trim();
  const brandDef = findJobCustomFieldDef(defs, "brand");
  if (rawBrand && brandDef) {
    if (brandDef.field_type === "select" || brandDef.field_type === "multiselect") {
      const matchedBrand = matchDropdownOption(brandDef.options, rawBrand, false);
      if (matchedBrand) {
        normalizedBrand = matchedBrand;
        values[brandDef.field_key] = brandDef.field_type === "multiselect" ? [matchedBrand] : matchedBrand;
      }
    } else if (brandDef.field_type === "text" || brandDef.field_type === "textarea") {
      normalizedBrand = rawBrand;
      values[brandDef.field_key] = rawBrand;
    }
  }

  const rawSource = (params.profileName || "").trim();
  const sourceDef = findJobCustomFieldDef(defs, "dispatch_source");
  if (rawSource && sourceDef) {
    const alreadyPopulated = params.existingValues && !isEmptyCustomFieldValue(params.existingValues[sourceDef.field_key]);
    if (!alreadyPopulated) {
      const resolvedSource = await ensureDropdownOption(sourceDef, rawSource, false);
      if (resolvedSource) {
        values[sourceDef.field_key] = sourceDef.field_type === "multiselect" ? [resolvedSource] : resolvedSource;
      }
    }
  } else if (rawSource) {
    const alreadyPopulated =
      params.existingValues &&
      (!isEmptyCustomFieldValue(params.existingValues.dispatch_source) ||
        !isEmptyCustomFieldValue(params.existingValues.cf_dispatch_source));
    if (!alreadyPopulated) {
      const cleanSource = rawSource.slice(0, 80);
      const coreRow = await get<{ id: string; options_json: string | null }>(
        "SELECT id, options_json FROM core_field_overrides WHERE entity_type = 'job' AND field_key = 'dispatch_source'",
      );
      let existingOpts: string[] = [];
      if (coreRow?.options_json) {
        try {
          const parsed = JSON.parse(coreRow.options_json);
          if (Array.isArray(parsed)) {
            existingOpts = parsed.map((o) => String(o || "").trim()).filter(Boolean);
          }
        } catch {
          existingOpts = [];
        }
      }
      const matched = matchDropdownOption(existingOpts, cleanSource, false);
      if (matched) {
        values.dispatch_source = matched;
      } else {
        const nextOpts = [...existingOpts, cleanSource];
        if (coreRow) {
          await run(
            "UPDATE core_field_overrides SET options_json = ?, updated_at = datetime('now') WHERE id = ?",
            [JSON.stringify(nextOpts), coreRow.id],
          );
        } else {
          await run(
            `INSERT INTO core_field_overrides (
               entity_type, field_key, custom_label, placeholder, is_required, is_hidden, show_on_hud_card, editable_role_ids_json, options_json, updated_at
             ) VALUES ('job', 'dispatch_source', NULL, NULL, 0, 0, 0, '[]', ?, datetime('now'))`,
            [JSON.stringify(nextOpts)],
          );
        }
        values.dispatch_source = cleanSource;
      }
    }
  }

  const normalizedProductInput = normalizeProductLabel(params.product || params.applianceType || "");
  if (normalizedProductInput) {
    normalizedApplianceType = normalizedProductInput;
  }
  const productDef = findJobCustomFieldDef(defs, "product");
  if (normalizedProductInput && productDef) {
    const alreadyPopulated =
      params.existingValues && !isEmptyCustomFieldValue(params.existingValues[productDef.field_key]);
    if (!alreadyPopulated) {
      const resolvedProduct = await ensureDropdownOption(productDef, normalizedProductInput, true);
      if (resolvedProduct) {
        normalizedApplianceType = resolvedProduct;
        values[productDef.field_key] = productDef.field_type === "multiselect" ? [resolvedProduct] : resolvedProduct;
      }
    }
  }

  return { values, normalizedBrand, normalizedApplianceType };
}

function parseScheduledTimeAndWindow(raw?: string): { scheduledTime: string; arrivalWindow: string | null } {
  const clean = (raw || "").trim();
  if (!clean) return { scheduledTime: "09:00", arrivalWindow: null };

  const formatHm = (hStr: string, mStr: string): string | null => {
    const h = Number(hStr);
    const m = Number(mStr);
    if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  };

  const rangeMatch = clean.match(/^(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})$/);
  if (rangeMatch) {
    const start = formatHm(rangeMatch[1], rangeMatch[2]);
    const end = formatHm(rangeMatch[3], rangeMatch[4]);
    if (start && end) {
      return { scheduledTime: start, arrivalWindow: `${start}-${end}` };
    }
  }

  const singleMatch = clean.match(/^(\d{1,2}):(\d{2})$/);
  if (singleMatch) {
    const single = formatHm(singleMatch[1], singleMatch[2]);
    if (single) {
      return { scheduledTime: single, arrivalWindow: null };
    }
  }

  return { scheduledTime: "09:00", arrivalWindow: null };
}

async function ensureCustomerDefaultSite(
  customerId: string,
  fallback: { address?: string; contactName?: string; contactPhone?: string; contactEmail?: string },
): Promise<string> {
  const existingSite = await get<{ id: string }>(
    "SELECT id FROM sites WHERE customer_id = ? ORDER BY created_at ASC LIMIT 1",
    [customerId],
  );
  if (existingSite) return existingSite.id;

  const cust = await get<{
    name: string;
    phone: string;
    email: string;
    address: string;
    city: string;
    state: string;
    zip: string;
  }>("SELECT name, phone, email, address, city, state, zip FROM customers WHERE id = ?", [customerId]);

  const custAddr = cust
    ? [cust.address, [cust.city, cust.state, cust.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")
    : "";
  const siteAddress = (fallback.address || custAddr || "").trim();
  const contactName = (fallback.contactName || cust?.name || "").trim();
  const contactPhone = (fallback.contactPhone || cust?.phone || "").trim();
  const contactEmail = (fallback.contactEmail || cust?.email || "").trim();

  const created = await get<{ id: string }>(
    `INSERT INTO sites (customer_id, name, address, contact_name, contact_phone, contact_email)
     VALUES (?, 'Primary Service Site', ?, ?, ?, ?)
     RETURNING id`,
    [customerId, siteAddress, contactName, contactPhone, contactEmail],
  );
  return created!.id;
}

async function resolveOrCreateBridgeAsset(params: {
  customerId: string;
  dispatchNumber: string;
  brand?: string;
  normalizedBrand?: string | null;
  model?: string;
  serial?: string;
  product?: string;
  normalizedApplianceType?: string | null;
  fullAddress?: string;
  customerName?: string;
  phone?: string;
  email?: string;
}): Promise<string | null> {
  const rawSerial = (params.serial || "").trim();
  const rawModel = (params.model || "").trim();
  const rawBrand = (params.brand || "").trim();
  const displayBrand = (params.normalizedBrand || rawBrand).trim();
  const displayProduct = (params.normalizedApplianceType || params.product || "").trim();

  if (!rawSerial && !displayBrand && !rawModel) {
    return null;
  }

  // 1. Match existing equipment for this customer by serial (case-insensitive)
  if (rawSerial) {
    const bySerial = await get<{ id: string }>(
      "SELECT id FROM assets WHERE customer_id = ? AND lower(serial_number) = lower(?) LIMIT 1",
      [params.customerId, rawSerial],
    );
    if (bySerial) return bySerial.id;
  } else {
    // 2. When serial is missing, try matching existing customer equipment by brand + model
    if (displayBrand && rawModel) {
      const byBrandModel = await get<{ id: string }>(
        `SELECT id FROM assets
         WHERE customer_id = ?
           AND (lower(manufacturer) = lower(?) OR lower(manufacturer) = lower(?))
           AND lower(model) = lower(?)
         ORDER BY created_at ASC LIMIT 1`,
        [params.customerId, displayBrand, rawBrand || displayBrand, rawModel],
      );
      if (byBrandModel) return byBrandModel.id;
    } else if (rawModel) {
      const byModel = await get<{ id: string }>(
        "SELECT id FROM assets WHERE customer_id = ? AND lower(model) = lower(?) ORDER BY created_at ASC LIMIT 1",
        [params.customerId, rawModel],
      );
      if (byModel) return byModel.id;
    } else if (displayBrand) {
      const byBrand = await get<{ id: string }>(
        `SELECT id FROM assets
         WHERE customer_id = ?
           AND (lower(manufacturer) = lower(?) OR lower(manufacturer) = lower(?))
           AND model = ''
         ORDER BY created_at ASC LIMIT 1`,
        [params.customerId, displayBrand, rawBrand || displayBrand],
      );
      if (byBrand) return byBrand.id;
    }
  }

  // 3. Create new customer equipment record (using "PENDING-" + dispatchNumber when serial is absent)
  const serialNumber = rawSerial || `PENDING-${params.dispatchNumber.trim()}`;
  const existingPending = await get<{ id: string }>(
    "SELECT id FROM assets WHERE customer_id = ? AND lower(serial_number) = lower(?) LIMIT 1",
    [params.customerId, serialNumber],
  );
  if (existingPending) return existingPending.id;

  const siteId = await ensureCustomerDefaultSite(params.customerId, {
    address: params.fullAddress,
    contactName: params.customerName,
    contactPhone: params.phone,
    contactEmail: params.email,
  });

  const assetName =
    [displayBrand, displayProduct, rawModel].filter(Boolean).join(" ").trim().slice(0, 160) ||
    "Customer Equipment";

  const createdAsset = await get<{ id: string }>(
    `INSERT INTO assets (customer_id, site_id, name, serial_number, manufacturer, model, status, notes)
     VALUES (?, ?, ?, ?, ?, ?, 'in_service', '')
     RETURNING id`,
    [params.customerId, siteId, assetName, serialNumber, displayBrand, rawModel],
  );
  return createdAsset!.id;
}

function parseSafeHttpOrigin(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const origin = parsed.origin.replace(/\/+$/, "");
    if (/["'\\<>\r\n\s]/.test(origin)) return null;
    return origin;
  } catch {
    return null;
  }
}

function resolveRequestOrigin(c: Context): string {
  const originHeader = (c.req.header("origin") || "").trim();
  const safeHeaderOrigin = originHeader ? parseSafeHttpOrigin(originHeader) : null;
  if (safeHeaderOrigin) return safeHeaderOrigin;

  const forwardedProto = (c.req.header("x-forwarded-proto") || "").split(",")[0]?.trim();
  const forwardedHost = (c.req.header("x-forwarded-host") || c.req.header("host") || "").split(",")[0]?.trim();
  if (forwardedHost) {
    const proto = forwardedProto === "http" ? "http" : "https";
    const safeForwarded = parseSafeHttpOrigin(`${proto}://${forwardedHost}`);
    if (safeForwarded) return safeForwarded;
  }

  return parseSafeHttpOrigin(c.req.url) || "http://localhost:3000";
}

export const bridgeApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

// Scoped CORS preflight for Chrome extension requests on /api/bridge/*
bridgeApp.options("/api/bridge/*", (c) => {
  applyExtensionCorsHeaders(c);
  return c.body(null, 204);
});

// ════════════════════════════════════════════════════════════════════
// 1. BRIDGE EXTENSION API (/api/bridge/*) — Bearer Token + Kill Switch
// ════════════════════════════════════════════════════════════════════

bridgeApp.openapi(
  createRoute({
    method: "get",
    path: "/api/bridge/config",
    responses: {
      200: { description: "Enabled Browser Bridge portal profiles and JSON selector maps", content: json(z.any()) },
      401: { description: "Unauthorized bridge token", content: json(ErrorSchema) },
      403: { description: "Browser Bridge disabled", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const authErr = await requireBridgeBearerAuth(c);
    if (authErr) return authErr as never;

    const rows = await query<BridgeProfileRow>(
      `SELECT id, name, url_pattern, is_enabled, dispatch_selectors_json, claim_selectors_json, default_tag, updated_at
       FROM bridge_profiles
       WHERE is_enabled = 1
       ORDER BY lower(name) ASC`,
    );

    const profiles = rows.map((row) => ({
      id: row.id,
      name: row.name,
      url_pattern: row.url_pattern,
      default_tag: row.default_tag,
      dispatch_selectors: safeParseSelectorMap(row.dispatch_selectors_json),
      claim_selectors: safeParseSelectorMap(row.claim_selectors_json),
      dispatch_selectors_json: row.dispatch_selectors_json,
      claim_selectors_json: row.claim_selectors_json,
      updated_at: row.updated_at,
    }));

    return c.json({ ok: true, profiles }, 200);
  },
);

bridgeApp.openapi(
  createRoute({
    method: "post",
    path: "/api/bridge/import-dispatch",
    request: {
      body: {
        content: json(
          z.object({
            dispatchNumber: z.string().trim().min(1, "dispatchNumber is required").max(120),
            warrantyClaimNumber: z.string().trim().max(120).optional(),
            warrantyNumber: z.string().trim().max(120).optional(),
            approvalNumber: z.string().trim().max(120).optional(),
            authNumber: z.string().trim().max(120).optional(),
            dispatchSource: z.string().trim().max(120).optional(),
            profileId: z.string().uuid().optional(),
            profileName: z.string().trim().max(120).optional(),
            defaultTag: z.string().trim().max(48).optional(),
            customerName: z.string().trim().max(200).optional(),
            phone: z.string().trim().max(64).optional(),
            email: z.string().trim().max(200).optional(),
            address: z.string().trim().max(300).optional(),
            city: z.string().trim().max(120).optional(),
            state: z.string().trim().max(64).optional(),
            zip: z.string().trim().max(32).optional(),
            scheduledDate: z.string().trim().max(32).optional(),
            scheduledTime: z.string().trim().max(32).optional(),
            brand: z.string().trim().max(120).optional(),
            model: z.string().trim().max(120).optional(),
            serial: z.string().trim().max(120).optional(),
            product: z.string().trim().max(120).optional(),
            applianceType: z.string().trim().max(120).optional(),
            issueDescription: z.string().trim().max(4000).optional(),
            notes: z.string().trim().max(4000).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Dispatch imported or matched existing ticket", content: json(z.any()) },
      400: { description: "Invalid payload", content: json(ErrorSchema) },
      401: { description: "Unauthorized bridge token", content: json(ErrorSchema) },
      403: { description: "Browser Bridge disabled", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const authErr = await requireBridgeBearerAuth(c);
    if (authErr) return authErr as never;

    const body = c.req.valid("json");
    const dispatchNumber = body.dispatchNumber.trim();

    // Resolve profile for profileName and default_tag if provided
    let profile: BridgeProfileRow | undefined;
    if (body.profileId) {
      profile = await get<BridgeProfileRow>("SELECT * FROM bridge_profiles WHERE id = ?", [body.profileId]);
    } else if (body.profileName) {
      profile = await get<BridgeProfileRow>("SELECT * FROM bridge_profiles WHERE lower(name) = lower(?)", [
        body.profileName,
      ]);
    }
    const effectiveProfileName = (body.profileName || profile?.name || "").trim();
    const rawProduct = (body.product || body.applianceType || "").trim();

    // 1. Deduplicate by dispatchNumber — keep existing notes & populated values intact,
    //    backfilling only missing structured Custom Fields and an unlinked Equipment record.
    await ensureCustomizationSchema();
    const existingDispatch = await get<{
      job_id: string;
      identifier: string;
      customer_id: string | null;
      asset_id: string | null;
      custom_fields: string;
    }>(
      `SELECT bd.job_id, j.identifier, j.customer_id, j.asset_id, COALESCE(j.custom_fields, '{}') AS custom_fields
       FROM bridge_dispatches bd
       JOIN jobs j ON j.id = bd.job_id
       WHERE lower(bd.dispatch_number) = lower(?)`,
      [dispatchNumber],
    );
    if (existingDispatch) {
      const currentCf = parseCustomFieldsJson(existingDispatch.custom_fields);
      const mapped = await resolveBridgeCustomFields({
        dispatchNumber,
        brand: body.brand,
        profileName: effectiveProfileName,
        product: body.product,
        applianceType: body.applianceType,
        existingValues: currentCf,
      });

      let cfUpdated = false;
      for (const [key, val] of Object.entries(mapped.values)) {
        if (isEmptyCustomFieldValue(currentCf[key]) && !isEmptyCustomFieldValue(val)) {
          currentCf[key] = val;
          cfUpdated = true;
        }
      }

      let nextAssetId = existingDispatch.asset_id;
      let assetUpdated = false;
      if (!nextAssetId && existingDispatch.customer_id) {
        const backfilledAssetId = await resolveOrCreateBridgeAsset({
          customerId: existingDispatch.customer_id,
          dispatchNumber,
          brand: body.brand,
          normalizedBrand: mapped.normalizedBrand,
          model: body.model,
          serial: body.serial,
          product: rawProduct,
          normalizedApplianceType: mapped.normalizedApplianceType,
          fullAddress: [body.address, [body.city, body.state, body.zip].filter(Boolean).join(" ")]
            .filter(Boolean)
            .join(", "),
          customerName: body.customerName,
          phone: body.phone,
          email: body.email,
        });
        if (backfilledAssetId) {
          nextAssetId = backfilledAssetId;
          assetUpdated = true;
        }
      }

      if (cfUpdated || assetUpdated) {
        await run(
          `UPDATE jobs
           SET custom_fields = ?, asset_id = ?, updated_at = datetime('now')
           WHERE id = ?`,
          [JSON.stringify(currentCf), nextAssetId, existingDispatch.job_id],
        );
      }

      return c.json(
        {
          ok: true,
          jobId: existingDispatch.job_id,
          identifier: existingDispatch.identifier,
          deduplicated: true,
        },
        200,
      );
    }

    // 2. Match or create customer
    const customerName = (body.customerName || "").trim() || `Warranty Customer (${dispatchNumber})`;
    const email = (body.email || "").trim();
    const phone = (body.phone || "").trim();
    const address = (body.address || "").trim();
    const city = (body.city || "").trim();
    const state = (body.state || "").trim();
    const zip = (body.zip || "").trim();

    let customerId: string | null = null;
    if (email) {
      const byEmail = await get<{ id: string }>(
        "SELECT id FROM customers WHERE lower(email) = lower(?) AND email != '' LIMIT 1",
        [email],
      );
      if (byEmail) customerId = byEmail.id;
    }

    if (!customerId && phone) {
      const targetDigits = normalizePhoneDigits(phone);
      if (targetDigits.length >= 7) {
        const candidates = await query<{ id: string; phone: string }>(
          "SELECT id, phone FROM customers WHERE phone != ''",
        );
        const matched = candidates.find((row) => {
          const digits = normalizePhoneDigits(row.phone);
          return digits.length >= 7 && (digits === targetDigits || digits.endsWith(targetDigits.slice(-10)));
        });
        if (matched) customerId = matched.id;
      }
    }

    if (!customerId) {
      const byNameAddr = address
        ? await get<{ id: string }>(
            "SELECT id FROM customers WHERE lower(name) = lower(?) AND lower(address) = lower(?) LIMIT 1",
            [customerName, address],
          )
        : await get<{ id: string }>("SELECT id FROM customers WHERE lower(name) = lower(?) LIMIT 1", [customerName]);
      if (byNameAddr) customerId = byNameAddr.id;
    }

    if (!customerId) {
      const createdCustomer = await get<{ id: string }>(
        `INSERT INTO customers (name, email, phone, address, city, state, zip, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`,
        [
          customerName,
          email,
          phone,
          address,
          city,
          state,
          zip,
          `Created via Browser Bridge (${effectiveProfileName || "Portal"} · Dispatch ${dispatchNumber})`,
        ],
      );
      customerId = createdCustomer!.id;
    }

    // 3. Map incoming dispatch fields to structured Custom Fields & upsert/link Equipment
    const fullAddress = [address, [city, state, zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const mappedCustomFields = await resolveBridgeCustomFields({
      dispatchNumber,
      brand: body.brand,
      profileName: effectiveProfileName,
      product: body.product,
      applianceType: body.applianceType,
    });

    const assetId = await resolveOrCreateBridgeAsset({
      customerId,
      dispatchNumber,
      brand: body.brand,
      normalizedBrand: mappedCustomFields.normalizedBrand,
      model: body.model,
      serial: body.serial,
      product: rawProduct,
      normalizedApplianceType: mappedCustomFields.normalizedApplianceType,
      fullAddress,
      customerName,
      phone,
      email,
    });

    // 4. Create ticket in existing jobs table with clean Notes & structured Custom Fields
    const identifier = await nextJobIdentifier();
    const scheduledDate =
      body.scheduledDate && /^\d{4}-\d{2}-\d{2}$/.test(body.scheduledDate)
        ? body.scheduledDate
        : new Date().toISOString().split("T")[0];
    const { scheduledTime, arrivalWindow } = parseScheduledTimeAndWindow(body.scheduledTime);

    const noteLines: string[] = [];
    if (body.issueDescription) {
      noteLines.push(body.issueDescription);
    }
    if (body.notes) {
      noteLines.push(body.notes);
    }
    if (arrivalWindow) {
      noteLines.push(`Arrival window: ${arrivalWindow}`);
    }

    await ensureMultiPayerSchema();
    const nativeWarrantyClaimNumber = (
      body.warrantyClaimNumber ||
      body.warrantyNumber ||
      dispatchNumber ||
      ""
    ).trim();
    const nativeApprovalNumber = (body.approvalNumber || body.authNumber || "").trim();
    const effectiveDispatchSource = (body.dispatchSource || effectiveProfileName || "").trim();
    if (effectiveDispatchSource && !mappedCustomFields.values.dispatch_source) {
      mappedCustomFields.values.dispatch_source = effectiveDispatchSource;
    }

    const createdJob = await get<{ id: string }>(
      `INSERT INTO jobs (
         identifier, customer_id, asset_id, status, priority,
         scheduled_date, scheduled_time, duration, price, address, notes, custom_fields,
         warranty_claim_number, approval_number
       ) VALUES (?, ?, ?, 'scheduled', 'normal', ?, ?, 60, 0, ?, ?, ?, ?, ?)
       RETURNING id`,
      [
        identifier,
        customerId,
        assetId,
        scheduledDate,
        scheduledTime,
        fullAddress,
        noteLines.join("\n"),
        JSON.stringify(mappedCustomFields.values),
        nativeWarrantyClaimNumber,
        nativeApprovalNumber,
      ],
    );
    const jobId = createdJob!.id;

    await run(
      `INSERT INTO bridge_dispatches (
         dispatch_number, profile_id, job_id, brand, model, serial, raw_payload_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        dispatchNumber,
        profile?.id || null,
        jobId,
        mappedCustomFields.normalizedBrand || body.brand || "",
        body.model || "",
        body.serial || "",
        JSON.stringify(body),
      ],
    );

    // 5. Attach (and auto-create if missing) the profile default tag
    const tagToApply = (body.defaultTag || profile?.default_tag || "").trim();
    const tagApplied = tagToApply ? await ensureAndAttachDefaultTag(jobId, tagToApply) : null;

    // 5b. Auto-trigger matching Payer Profile (dispatch_source first, then warranty #) when enabled
    const payerAutoMatch = await applyAutoTriggerPayerForJob({
      jobId,
      dispatchSource: effectiveDispatchSource,
      warrantyClaimNumber: nativeWarrantyClaimNumber,
      approvalNumber: nativeApprovalNumber,
      actorName: "Browser Bridge",
    });

    // 6. Auto-geocode the newly imported job address in the background so imports stay instant
    if (fullAddress) {
      void geocodeAndPersistJobAddress({
        jobId,
        address: fullAddress,
        customerId,
        assetId,
      });
    }

    return c.json(
      {
        ok: true,
        jobId,
        identifier,
        deduplicated: false,
        tagApplied,
        warranty_claim_number: nativeWarrantyClaimNumber,
        approval_number: nativeApprovalNumber,
        billing_mode: payerAutoMatch.billing_mode,
        payer_id: payerAutoMatch.payer?.id ?? null,
        payer_tags_applied: payerAutoMatch.tags_applied,
      },
      200,
    );
  },
);

bridgeApp.openapi(
  createRoute({
    method: "get",
    path: "/api/bridge/sp-closeout/{jobIdOrDispatch}",
    request: {
      params: z.object({ jobIdOrDispatch: z.string().trim().min(1).max(120) }),
    },
    responses: {
      200: { description: "Closeout payload formatted for warranty portal claim submission", content: json(z.any()) },
      401: { description: "Unauthorized bridge token", content: json(ErrorSchema) },
      403: { description: "Browser Bridge disabled", content: json(ErrorSchema) },
      404: { description: "Job or dispatch not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const authErr = await requireBridgeBearerAuth(c);
    if (authErr) return authErr as never;

    const { jobIdOrDispatch } = c.req.valid("param");
    const lookup = jobIdOrDispatch.trim();

    let bridgeLink = await get<{
      dispatch_number: string;
      job_id: string;
      brand: string;
      model: string;
      serial: string;
    }>(
      `SELECT dispatch_number, job_id, brand, model, serial
       FROM bridge_dispatches
       WHERE lower(dispatch_number) = lower(?) OR job_id = ?
       LIMIT 1`,
      [lookup, lookup],
    );

    let jobId = bridgeLink?.job_id || null;
    if (!jobId) {
      const matchedJob = await get<{ id: string }>(
        "SELECT id FROM jobs WHERE id = ? OR lower(identifier) = lower(?) LIMIT 1",
        [lookup, lookup],
      );
      if (matchedJob) {
        jobId = matchedJob.id;
        bridgeLink = await get<{
          dispatch_number: string;
          job_id: string;
          brand: string;
          model: string;
          serial: string;
        }>(
          "SELECT dispatch_number, job_id, brand, model, serial FROM bridge_dispatches WHERE job_id = ? LIMIT 1",
          [jobId],
        );
      }
    }

    if (!jobId) {
      return c.json({ error: `No job or dispatch found for "${lookup}".`, code: "NOT_FOUND" }, 404);
    }

    const job = await get<{
      id: string;
      identifier: string;
      notes: string;
      completion_notes: string;
      customer_name: string | null;
      asset_manufacturer: string | null;
      asset_model: string | null;
      asset_serial: string | null;
    }>(
      `SELECT j.id, j.identifier, j.notes, j.completion_notes,
              c.name AS customer_name,
              a.manufacturer AS asset_manufacturer,
              a.model AS asset_model,
              a.serial_number AS asset_serial
       FROM jobs j
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN assets a ON a.id = j.asset_id
       WHERE j.id = ?`,
      [jobId],
    );

    if (!job) {
      return c.json({ error: "Job not found.", code: "NOT_FOUND" }, 404);
    }

    const jobNotes = await query<{ content: string }>(
      "SELECT content FROM job_notes WHERE job_id = ? ORDER BY created_at ASC",
      [jobId],
    );
    const techNotes =
      jobNotes
        .map((n) => (n.content || "").trim())
        .filter(Boolean)
        .join("\n\n") || (job.notes || "").trim();

    const resolutionSummary =
      (job.completion_notes || "").trim() ||
      (jobNotes.length > 0 ? (jobNotes[jobNotes.length - 1].content || "").trim() : "");

    // Gather all parts used on this job (serialized P-xxxx units + job_materials), stripping internal P-xxxx labels to raw OEM MPNs
    const [unitRows, materialRows] = await Promise.all([
      query<{ unit_part_number: string; mat_part_number: string; mat_sku: string; mat_name: string }>(
        `SELECT pu.part_number AS unit_part_number,
                COALESCE(m.part_number, '') AS mat_part_number,
                COALESCE(m.sku, '') AS mat_sku,
                COALESCE(m.name, '') AS mat_name
         FROM part_units pu
         LEFT JOIN materials m ON m.id = pu.material_id
         WHERE pu.job_id = ?`,
        [jobId],
      ),
      query<{ part_number: string; sku: string; name: string }>(
        `SELECT COALESCE(m.part_number, '') AS part_number,
                COALESCE(m.sku, '') AS sku,
                COALESCE(m.name, '') AS name
         FROM job_materials jm
         JOIN materials m ON m.id = jm.material_id
         WHERE jm.job_id = ?`,
        [jobId],
      ),
    ]);

    const seenMpns = new Set<string>();
    const oemPartNumbers: string[] = [];
    const pushMpn = (candidate: string) => {
      const clean = stripInternalPartCodeToOemMpn(candidate);
      if (!clean) return;
      const key = clean.toLowerCase();
      if (!seenMpns.has(key)) {
        seenMpns.add(key);
        oemPartNumbers.push(clean);
      }
    };

    for (const u of unitRows) {
      const candidate = u.unit_part_number || u.mat_part_number || u.mat_sku || "";
      pushMpn(candidate);
    }
    for (const m of materialRows) {
      const candidate = m.part_number || m.sku || "";
      pushMpn(candidate);
    }

    return c.json(
      {
        dispatchNumber: bridgeLink?.dispatch_number || job.identifier,
        customerName: (job.customer_name || "").trim(),
        brand: (job.asset_manufacturer || bridgeLink?.brand || "").trim(),
        model: (job.asset_model || bridgeLink?.model || "").trim(),
        serial: (job.asset_serial || bridgeLink?.serial || "").trim(),
        techNotes,
        resolutionSummary,
        oemPartNumbers,
      },
      200,
    );
  },
);

// ════════════════════════════════════════════════════════════════════
// 2. ADMIN SETTINGS API (/api/settings/bridge/*) — PIN-Gated Admin Only
// ════════════════════════════════════════════════════════════════════

bridgeApp.openapi(
  createRoute({
    method: "get",
    path: "/api/settings/bridge",
    responses: {
      200: { description: "Browser Bridge admin settings and selector profiles", content: json(z.any()) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
      403: { description: "Admin role & Step-Up PIN required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureBridgeSchema();
    const [enabled, tokens, profiles] = await Promise.all([
      isBridgeEnabled(),
      listBridgeTokenRecords(),
      query<BridgeProfileRow>(
        `SELECT id, name, url_pattern, is_enabled, dispatch_selectors_json, claim_selectors_json, default_tag, updated_at
         FROM bridge_profiles
         ORDER BY lower(name) ASC`,
      ),
    ]);
    const activeTokens = tokens.filter((t) => t.status === "Active");
    const primaryToken = activeTokens[0] || null;

    return c.json(
      {
        bridge_enabled: enabled,
        has_token: activeTokens.length > 0,
        token_hint: primaryToken?.token_prefix || "",
        token_updated_at: primaryToken?.created_at || "",
        tokens,
        profiles: profiles.map((p) => ({
          ...p,
          is_enabled: p.is_enabled === 1,
        })),
      },
      200,
    );
  },
);

bridgeApp.openapi(
  createRoute({
    method: "put",
    path: "/api/settings/bridge/toggle",
    request: {
      body: { content: json(z.object({ enabled: z.boolean() })) },
    },
    responses: {
      200: { description: "Updated master Browser Bridge toggle", content: json(z.any()) },
      403: { description: "Admin role & Step-Up PIN required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureBridgeSchema();
    const { enabled } = c.req.valid("json");
    await setBridgeEnabled(enabled);
    return c.json({ ok: true, bridge_enabled: enabled }, 200);
  },
);

// ── Multi-Token Browser Bridge Management Endpoints (Admin Only) ─────

bridgeApp.get("/api/browser-bridge/tokens", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse;

  await ensureBridgeSchema();
  const tokens = await listBridgeTokenRecords();
  return c.json({ tokens }, 200);
});

bridgeApp.post("/api/browser-bridge/tokens", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse;

  const body = (await c.req.json().catch(() => null)) as { name?: string } | null;
  const name = String(body?.name || "").trim().slice(0, 100);
  if (!name) {
    return c.json({ error: "A token name is required (e.g. 'Sarah Desk Chrome')." }, 400);
  }

  await ensureBridgeSchema();
  const rawToken = `rikin_br_${randomBytes(32).toString("base64url")}`;
  const tokenHash = sha256Hex(rawToken);
  const tokenPrefix = `${rawToken.slice(0, 12)}••••${rawToken.slice(-4)}`;

  const inserted = await get<{ id: string; created_at: string }>(
    `INSERT INTO browser_bridge_tokens (name, token_hash, token_prefix, created_by_user_id)
     VALUES (?, ?, ?, ?)
     RETURNING id, created_at`,
    [name, tokenHash, tokenPrefix, session?.userId ?? null],
  );

  return c.json(
    {
      ok: true,
      token: rawToken,
      record: {
        id: inserted!.id,
        name,
        token_prefix: tokenPrefix,
        created_by_user_id: session?.userId ?? null,
        created_by_name: session?.displayName || session?.username || "Admin",
        created_at: inserted!.created_at,
        last_used_at: null,
        revoked_at: null,
        revoked_by_user_id: null,
        revoked_by_name: null,
        status: "Active" as const,
      },
    },
    201,
  );
});

bridgeApp.post("/api/browser-bridge/tokens/:id/revoke", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse;

  const id = c.req.param("id");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return c.json({ error: "Invalid token id." }, 400);
  }

  await ensureBridgeSchema();
  const existing = await get<{ id: string; name: string; token_hash: string; revoked_at: string | null }>(
    "SELECT id, name, token_hash, revoked_at FROM browser_bridge_tokens WHERE id = ?",
    [id],
  );
  if (!existing) {
    return c.json({ error: "Browser Bridge token not found." }, 404);
  }

  if (!existing.revoked_at) {
    await run(
      `UPDATE browser_bridge_tokens
       SET revoked_at = datetime('now'),
           revoked_by_user_id = ?
       WHERE id = ?`,
      [session?.userId ?? null, id],
    );
  }

  // If this was the migrated legacy token, also clear legacy app_settings entries
  const legacyHash = await getStoredBridgeTokenHash();
  if (legacyHash && legacyHash === existing.token_hash) {
    await Promise.all([
      deleteAppSetting(BRIDGE_TOKEN_HASH_KEY),
      deleteAppSetting(BRIDGE_TOKEN_HINT_KEY),
      deleteAppSetting(BRIDGE_TOKEN_UPDATED_AT_KEY),
    ]);
  }

  const tokens = await listBridgeTokenRecords();
  const updated = tokens.find((t) => t.id === id) || null;
  return c.json({ ok: true, record: updated }, 200);
});

// ── Legacy Single-Token Compatibility Endpoints ──────────────────────

bridgeApp.openapi(
  createRoute({
    method: "post",
    path: "/api/settings/bridge/token",
    responses: {
      200: { description: "Generated a new Bridge Token (displayed once)", content: json(z.any()) },
      403: { description: "Admin role & Step-Up PIN required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureBridgeSchema();
    const rawToken = `rikin_br_${randomBytes(32).toString("base64url")}`;
    const tokenHash = sha256Hex(rawToken);
    const tokenHint = `${rawToken.slice(0, 12)}••••${rawToken.slice(-4)}`;
    const updatedAt = new Date().toISOString();

    // Rotate any previously generated legacy/default token cleanly
    const prevLegacyHash = await getStoredBridgeTokenHash();
    if (prevLegacyHash) {
      await run(
        "UPDATE browser_bridge_tokens SET revoked_at = datetime('now'), revoked_by_user_id = ? WHERE token_hash = ? AND revoked_at IS NULL",
        [session?.userId ?? null, prevLegacyHash],
      );
    }

    await run(
      `INSERT INTO browser_bridge_tokens (name, token_hash, token_prefix, created_by_user_id)
       VALUES ('Default Extension Token', ?, ?, ?)`,
      [tokenHash, tokenHint, session?.userId ?? null],
    );

    await setEncryptedAppSetting(BRIDGE_TOKEN_HASH_KEY, tokenHash);
    await run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
      [BRIDGE_TOKEN_HINT_KEY, tokenHint],
    );
    await run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
      [BRIDGE_TOKEN_UPDATED_AT_KEY, updatedAt],
    );

    return c.json({ ok: true, token: rawToken, token_hint: tokenHint, token_updated_at: updatedAt }, 200);
  },
);

bridgeApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/settings/bridge/token",
    responses: {
      200: { description: "Revoked active Bridge Token(s)", content: json(z.any()) },
      403: { description: "Admin role & Step-Up PIN required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureBridgeSchema();
    await run(
      "UPDATE browser_bridge_tokens SET revoked_at = datetime('now'), revoked_by_user_id = ? WHERE revoked_at IS NULL",
      [session?.userId ?? null],
    );
    await Promise.all([
      deleteAppSetting(BRIDGE_TOKEN_HASH_KEY),
      deleteAppSetting(BRIDGE_TOKEN_HINT_KEY),
      deleteAppSetting(BRIDGE_TOKEN_UPDATED_AT_KEY),
    ]);
    return c.json({ ok: true, has_token: false }, 200);
  },
);

bridgeApp.openapi(
  createRoute({
    method: "post",
    path: "/api/settings/bridge/profiles",
    request: {
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(1, "Profile name is required").max(80),
            url_pattern: z.string().trim().min(1, "URL pattern is required").max(240),
            is_enabled: z.boolean().optional(),
            dispatch_selectors_json: z.string().max(16000).optional(),
            claim_selectors_json: z.string().max(16000).optional(),
            default_tag: z.string().trim().max(48).optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Created Browser Bridge profile", content: json(z.any()) },
      400: { description: "Validation failed", content: json(ErrorSchema) },
      403: { description: "Admin role & Step-Up PIN required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureBridgeSchema();
    const body = c.req.valid("json");
    const parsedDispatch = parseSelectorMapJson(body.dispatch_selectors_json ?? "{}");
    if (!parsedDispatch.ok) return c.json({ error: `Dispatch selectors: ${parsedDispatch.error}` }, 400);
    const parsedClaim = parseSelectorMapJson(body.claim_selectors_json ?? "{}");
    if (!parsedClaim.ok) return c.json({ error: `Claim selectors: ${parsedClaim.error}` }, 400);

    const created = await get<BridgeProfileRow>(
      `INSERT INTO bridge_profiles (
         name, url_pattern, is_enabled, dispatch_selectors_json, claim_selectors_json, default_tag, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
       RETURNING id, name, url_pattern, is_enabled, dispatch_selectors_json, claim_selectors_json, default_tag, updated_at`,
      [
        body.name,
        body.url_pattern,
        body.is_enabled === false ? 0 : 1,
        parsedDispatch.formatted,
        parsedClaim.formatted,
        body.default_tag || "",
      ],
    );

    return c.json(
      {
        profile: {
          ...created!,
          is_enabled: created!.is_enabled === 1,
        },
      },
      201,
    );
  },
);

bridgeApp.openapi(
  createRoute({
    method: "patch",
    path: "/api/settings/bridge/profiles/{id}",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(1).max(80).optional(),
            url_pattern: z.string().trim().min(1).max(240).optional(),
            is_enabled: z.boolean().optional(),
            dispatch_selectors_json: z.string().max(16000).optional(),
            claim_selectors_json: z.string().max(16000).optional(),
            default_tag: z.string().trim().max(48).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Updated Browser Bridge profile", content: json(z.any()) },
      400: { description: "Validation failed", content: json(ErrorSchema) },
      403: { description: "Admin role & Step-Up PIN required", content: json(ErrorSchema) },
      404: { description: "Profile not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureBridgeSchema();
    const { id } = c.req.valid("param");
    const existing = await get<BridgeProfileRow>("SELECT * FROM bridge_profiles WHERE id = ?", [id]);
    if (!existing) return c.json({ error: "Bridge profile not found." }, 404);

    const body = c.req.valid("json");
    let dispatchJson = existing.dispatch_selectors_json;
    let claimJson = existing.claim_selectors_json;

    if (body.dispatch_selectors_json !== undefined) {
      const parsed = parseSelectorMapJson(body.dispatch_selectors_json);
      if (!parsed.ok) return c.json({ error: `Dispatch selectors: ${parsed.error}` }, 400);
      dispatchJson = parsed.formatted;
    }
    if (body.claim_selectors_json !== undefined) {
      const parsed = parseSelectorMapJson(body.claim_selectors_json);
      if (!parsed.ok) return c.json({ error: `Claim selectors: ${parsed.error}` }, 400);
      claimJson = parsed.formatted;
    }

    const nextName = body.name !== undefined ? body.name : existing.name;
    const nextUrlPattern = body.url_pattern !== undefined ? body.url_pattern : existing.url_pattern;
    const nextEnabled = body.is_enabled !== undefined ? (body.is_enabled ? 1 : 0) : existing.is_enabled;
    const nextDefaultTag = body.default_tag !== undefined ? body.default_tag : existing.default_tag;

    const updated = await get<BridgeProfileRow>(
      `UPDATE bridge_profiles
       SET name = ?, url_pattern = ?, is_enabled = ?,
           dispatch_selectors_json = ?, claim_selectors_json = ?,
           default_tag = ?, updated_at = datetime('now')
       WHERE id = ?
       RETURNING id, name, url_pattern, is_enabled, dispatch_selectors_json, claim_selectors_json, default_tag, updated_at`,
      [nextName, nextUrlPattern, nextEnabled, dispatchJson, claimJson, nextDefaultTag, id],
    );

    return c.json(
      {
        profile: {
          ...updated!,
          is_enabled: updated!.is_enabled === 1,
        },
      },
      200,
    );
  },
);

bridgeApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/settings/bridge/profiles/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Deleted Browser Bridge profile", content: json(z.any()) },
      403: { description: "Admin role & Step-Up PIN required", content: json(ErrorSchema) },
      404: { description: "Profile not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureBridgeSchema();
    const { id } = c.req.valid("param");
    const res = await run("DELETE FROM bridge_profiles WHERE id = ?", [id]);
    if (res.changes === 0) return c.json({ error: "Bridge profile not found." }, 404);
    return c.json({ ok: true }, 200);
  },
);

bridgeApp.openapi(
  createRoute({
    method: "get",
    path: "/api/settings/bridge/extension.zip",
    responses: {
      200: {
        description: "Downloadable unpacked Manifest V3 Chrome Extension ZIP archive",
        content: { "application/zip": { schema: z.any() } },
      },
      403: { description: "Admin role & Step-Up PIN required", content: json(ErrorSchema) },
      500: { description: "Extension files missing", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const extDir = resolve(process.cwd(), "chrome-extension");
    const extDirPrefix = extDir.endsWith(sep) ? extDir : `${extDir}${sep}`;
    const serverOrigin = resolveRequestOrigin(c);

    const entries: Array<{ name: string; content: Buffer }> = [];
    for (const fileName of EXTENSION_FILES) {
      const fullPath = resolve(extDir, fileName);
      if (!fullPath.startsWith(extDirPrefix) || !existsSync(fullPath)) {
        return c.json({ error: `Extension asset "${fileName}" not found on server.` }, 500);
      }
      let raw = readFileSync(fullPath, "utf8");
      // Pre-fill server origin into packaged JS files (never embeds any secret Bridge Token)
      if (fileName === "background.js" || fileName === "popup.js") {
        raw = raw.replace(/__RIKIN_DEFAULT_SERVER_URL__/g, serverOrigin);
      }
      entries.push({ name: `rikin-bridge/${fileName}`, content: Buffer.from(raw, "utf8") });
    }

    const zipBuffer = buildZipArchive(entries);
    return new Response(new Uint8Array(zipBuffer), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="rikin-chrome-bridge.zip"',
        "Content-Length": String(zipBuffer.byteLength),
        "Cache-Control": "no-store",
      },
    }) as never;
  },
);
