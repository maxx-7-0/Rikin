import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import type { Context } from "hono";
import { get, getRawDatabase, query, run, runInTransactionSync } from "./db.js";
import {
  checkPermission,
  getActorAttribution,
  getSessionFromContext,
  isAgentBypassRequest,
  requirePermission,
} from "./middleware/permissions.js";
import { recordJobAudit } from "./fsm-intake-audit.js";
import {
  CORE_FIELD_DB_ALIAS_MAP,
  CORE_FIELD_REGISTRY,
  ENTITY_TYPES,
  canRoleEditField,
  isSystemLockedCoreField,
  isValidEntityType,
  normalizeEditableRoleIds,
  normalizeVisibilityRules,
  parseCustomFieldsJson,
  resolveCoreFieldKeyAlias,
  slugifyCustomFieldKey,
  validateCustomFields,
  type CoreFieldOverride,
  type CustomFieldDefinition,
  type CustomFieldType,
  type CustomizationBootstrap,
  type EntityTagBadge,
  type EntityType,
  type RoleSummary,
  type TagDefinition,
} from "../shared/field-rules.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

const ENTITY_TABLE_MAP: Record<EntityType, "jobs" | "customers" | "assets" | "materials"> = {
  job: "jobs",
  customer: "customers",
  equipment: "assets",
  inventory: "materials",
};

const STARTER_TAGS: ReadonlyArray<{ name: string; color: string; sort_order: number }> = [
  { name: "VIP", color: "#7c3aed", sort_order: 1 },
  { name: "Warranty", color: "#0d9488", sort_order: 2 },
  { name: "Commercial", color: "#2563eb", sort_order: 3 },
  { name: "Parts Hold", color: "#d97706", sort_order: 4 },
];

const STARTER_JOB_DROPDOWNS: ReadonlyArray<{
  field_key: string;
  display_label: string;
  options: string[];
  placeholder: string;
  sort_order: number;
}> = [
  {
    field_key: "cf_appliance_type",
    display_label: "Appliance Type",
    options: [
      "Refrigerator",
      "Washer",
      "Dryer",
      "Dishwasher",
      "Oven / Range",
      "Microwave",
      "Freezer / Ice Maker",
      "HVAC / Heat Pump",
      "Water Heater",
      "Commercial Cooler",
      "Other",
    ],
    placeholder: "Select appliance type",
    sort_order: 1,
  },
  {
    field_key: "cf_brand",
    display_label: "Brand / Manufacturer",
    options: [
      "LG",
      "Samsung",
      "Whirlpool",
      "GE",
      "Bosch",
      "Frigidaire",
      "KitchenAid",
      "Maytag",
      "Sub-Zero",
      "Carrier",
      "Trane",
      "Other",
    ],
    placeholder: "Select brand",
    sort_order: 2,
  },
];

const ErrorSchema = z.object({ error: z.string(), code: z.string().optional(), fieldErrors: z.record(z.string(), z.string()).optional() });
const OkSchema = z.object({ ok: z.boolean() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const EntityTypeEnum = z.enum(["job", "customer", "equipment", "inventory"]);
const FieldTypeEnum = z.enum(["text", "textarea", "number", "select", "multiselect", "checkbox", "date"]);
const OperatorEnum = z.enum(["equals", "not_equals", "contains", "in", "is_checked", "is_empty"]);

const VisibilityConditionSchema = z.object({
  source_field: z.string().trim().min(1).max(80),
  operator: OperatorEnum,
  value: z.any().optional(),
});

const VisibilityRulesSchema = z
  .object({
    match: z.enum(["ALL", "ANY"]).default("ALL"),
    conditions: z.array(VisibilityConditionSchema).max(20),
  })
  .nullable()
  .optional();

const HEX_OR_TOKEN_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z0-9_-]{2,24})$/;

let customizationSchemaPromise: Promise<void> | null = null;
let customizationSchemaDbRef: unknown = null;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const existing = await get<{ name: string }>(
    `SELECT name FROM pragma_table_info('${table}') WHERE name = ?`,
    [column],
  );
  if (!existing) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function ensureCustomizationSchema(): Promise<void> {
  const db = getRawDatabase();
  if (customizationSchemaDbRef === db && customizationSchemaPromise) return customizationSchemaPromise;
  customizationSchemaDbRef = db;
  customizationSchemaPromise = (async () => {
    // 1. Additive custom_fields JSON column on the four core operational tables (never dynamic per-field ALTER TABLE)
    await ensureColumn("jobs", "custom_fields", "TEXT NOT NULL DEFAULT '{}'");
    await ensureColumn("customers", "custom_fields", "TEXT NOT NULL DEFAULT '{}'");
    await ensureColumn("assets", "custom_fields", "TEXT NOT NULL DEFAULT '{}'");
    await ensureColumn("materials", "custom_fields", "TEXT NOT NULL DEFAULT '{}'");

    // 2. Core field label / visibility / required / HUD card / role edit permissions overrides
    await run(`
      CREATE TABLE IF NOT EXISTS core_field_overrides (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        entity_type TEXT NOT NULL CHECK(entity_type IN ('job','customer','equipment','inventory')),
        field_key TEXT NOT NULL,
        custom_label TEXT,
        placeholder TEXT,
        is_required INTEGER NOT NULL DEFAULT 0,
        is_hidden INTEGER NOT NULL DEFAULT 0,
        show_on_hud_card INTEGER NOT NULL DEFAULT 0,
        editable_role_ids_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(entity_type, field_key)
      )
    `);
    await ensureColumn("core_field_overrides", "editable_role_ids_json", "TEXT NOT NULL DEFAULT '[]'");
    await ensureColumn("core_field_overrides", "show_on_hud_card", "INTEGER NOT NULL DEFAULT 0");
    await ensureColumn("core_field_overrides", "options_json", "TEXT NOT NULL DEFAULT '[]'");
    await run("CREATE INDEX IF NOT EXISTS idx_core_field_overrides_entity ON core_field_overrides(entity_type)");

    // 3. Dynamic custom field definitions with conditional visibility rules, HUD card flag & role permissions
    await run(`
      CREATE TABLE IF NOT EXISTS custom_field_definitions (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        entity_type TEXT NOT NULL CHECK(entity_type IN ('job','customer','equipment','inventory')),
        field_key TEXT NOT NULL,
        display_label TEXT NOT NULL,
        field_type TEXT NOT NULL CHECK(field_type IN ('text','textarea','number','select','multiselect','checkbox','date')),
        options_json TEXT NOT NULL DEFAULT '[]',
        default_value TEXT,
        placeholder TEXT,
        is_required INTEGER NOT NULL DEFAULT 0,
        show_on_hud_card INTEGER NOT NULL DEFAULT 0,
        show_on_portal_pdf INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        visibility_rules_json TEXT NOT NULL DEFAULT 'null',
        editable_role_ids_json TEXT NOT NULL DEFAULT '[]',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(entity_type, field_key)
      )
    `);
    await ensureColumn("custom_field_definitions", "editable_role_ids_json", "TEXT NOT NULL DEFAULT '[]'");
    await ensureColumn("custom_field_definitions", "show_on_hud_card", "INTEGER NOT NULL DEFAULT 0");
    await ensureColumn("custom_field_definitions", "show_on_portal_pdf", "INTEGER NOT NULL DEFAULT 0");
    await run(
      "CREATE INDEX IF NOT EXISTS idx_custom_fields_entity_sort ON custom_field_definitions(entity_type, is_active, sort_order)",
    );

    // 4. Admin-curated tags
    await run(`
      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        color TEXT NOT NULL DEFAULT '#2563eb',
        allowed_entities_json TEXT NOT NULL DEFAULT '["job","customer","equipment","inventory"]',
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_by_username TEXT NOT NULL DEFAULT 'system',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await ensureColumn("tags", "sort_order", "INTEGER NOT NULL DEFAULT 0");

    // 5. Normalized entity tag assignments
    await run(`
      CREATE TABLE IF NOT EXISTS entity_tags (
        tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        entity_type TEXT NOT NULL CHECK(entity_type IN ('job','customer','equipment','inventory')),
        entity_id TEXT NOT NULL,
        assigned_by_username TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (tag_id, entity_type, entity_id)
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_entity_tags_lookup ON entity_tags(entity_type, entity_id)");
    await run("CREATE INDEX IF NOT EXISTS idx_entity_tags_tag ON entity_tags(tag_id, entity_type)");

    // 6. Seed starter common FSM tags once (VIP, Warranty, Commercial, Parts Hold)
    const seededFlag = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'starter_tags_seeded'");
    if (!seededFlag) {
      const existingCount = await get<{ n: number }>("SELECT COUNT(*) AS n FROM tags");
      if ((existingCount?.n ?? 0) === 0) {
        const allEntitiesJson = JSON.stringify(ENTITY_TYPES);
        for (const tag of STARTER_TAGS) {
          await run(
            `INSERT OR IGNORE INTO tags (name, color, allowed_entities_json, sort_order, is_active, created_by_username)
             VALUES (?, ?, ?, ?, 1, 'system')`,
            [tag.name, tag.color, allEntitiesJson, tag.sort_order],
          );
        }
      }
      await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('starter_tags_seeded', '1')");
    }

    // 7. Seed permanent Admin-editable Job dropdown fields once (never overwrites Admin edits)
    const seededDropdowns = await get<{ value: string }>(
      "SELECT value FROM _meta WHERE key = 'starter_job_dropdowns_seeded'",
    );
    if (!seededDropdowns) {
      for (const field of STARTER_JOB_DROPDOWNS) {
        await run(
          `INSERT OR IGNORE INTO custom_field_definitions (
            entity_type, field_key, display_label, field_type, options_json,
            default_value, placeholder, is_required, sort_order, visibility_rules_json, is_active
          ) VALUES ('job', ?, ?, 'select', ?, NULL, ?, 0, ?, 'null', 1)`,
          [
            field.field_key,
            field.display_label,
            JSON.stringify(field.options),
            field.placeholder,
            field.sort_order,
          ],
        );
      }
      await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('starter_job_dropdowns_seeded', '1')");
    }

    // 8. One-time lossless migration: consolidate legacy custom `cf_dispatch_source` into built-in `dispatch_source`
    const dedupFlag = await get<{ value: string }>(
      "SELECT value FROM _meta WHERE key = 'dispatch_source_dedup_migrated'",
    );
    if (!dedupFlag) {
      const legacyCf = await get<{
        id: string;
        options_json: string;
        placeholder: string | null;
        is_required: number;
        show_on_hud_card?: number;
        editable_role_ids_json?: string;
        is_active: number;
      }>(
        "SELECT id, options_json, placeholder, is_required, show_on_hud_card, editable_role_ids_json, is_active FROM custom_field_definitions WHERE entity_type = 'job' AND field_key = 'cf_dispatch_source'",
      );
      if (legacyCf) {
        const existingCore = await get<{ id: string; options_json?: string }>(
          "SELECT id, options_json FROM core_field_overrides WHERE entity_type = 'job' AND field_key = 'dispatch_source'",
        );
        const legacyOptions = (() => {
          try {
            const parsed = JSON.parse(legacyCf.options_json || "[]");
            return Array.isArray(parsed)
              ? parsed.map((o) => String(o || "").trim()).filter(Boolean)
              : [];
          } catch {
            return [];
          }
        })();
        if (legacyOptions.length > 0) {
          if (!existingCore) {
            await run(
              `INSERT INTO core_field_overrides (
                 entity_type, field_key, custom_label, placeholder, is_required, is_hidden, show_on_hud_card, editable_role_ids_json, options_json, updated_at
               ) VALUES ('job', 'dispatch_source', NULL, ?, ?, 0, ?, ?, ?, datetime('now'))`,
              [
                legacyCf.placeholder || null,
                Number(legacyCf.is_required) === 1 ? 1 : 0,
                Number(legacyCf.show_on_hud_card || 0) === 1 ? 1 : 0,
                legacyCf.editable_role_ids_json || "[]",
                JSON.stringify(legacyOptions),
              ],
            );
          } else if (!existingCore.options_json || existingCore.options_json === "[]") {
            await run(
              "UPDATE core_field_overrides SET options_json = ?, updated_at = datetime('now') WHERE id = ?",
              [JSON.stringify(legacyOptions), existingCore.id],
            );
          }
        }
        // Retire legacy duplicate from new forms while preserving the row and all historical job custom_fields values
        await run("UPDATE custom_field_definitions SET is_active = 0 WHERE id = ?", [legacyCf.id]);
      }
      await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('dispatch_source_dedup_migrated', '1')");
    }

    // 9. Native Warranty # & Approval # columns on jobs + one-time idempotent backfill from legacy custom_fields
    await ensureColumn("jobs", "warranty_claim_number", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("jobs", "approval_number", "TEXT NOT NULL DEFAULT ''");
    await run("CREATE INDEX IF NOT EXISTS idx_jobs_warranty_claim ON jobs(warranty_claim_number)");

    const backfillDone = await get<{ value: string }>(
      "SELECT value FROM _meta WHERE key = 'warranty_fields_backfilled_v1'",
    );
    if (!backfillDone) {
      const defs = await query<{ field_key: string; display_label: string }>(
        "SELECT field_key, display_label FROM custom_field_definitions WHERE entity_type = 'job'",
      ).catch(() => [] as Array<{ field_key: string; display_label: string }>);

      const warrantyKeys = new Set<string>(Array.from(WARRANTY_KEY_CANDIDATES));
      const approvalKeys = new Set<string>(Array.from(APPROVAL_KEY_CANDIDATES));
      for (const d of defs) {
        if (isWarrantyLabelOrKey(d.field_key) || isWarrantyLabelOrKey(d.display_label)) {
          warrantyKeys.add(d.field_key.toLowerCase());
        }
        if (isApprovalLabelOrKey(d.field_key) || isApprovalLabelOrKey(d.display_label)) {
          approvalKeys.add(d.field_key.toLowerCase());
        }
      }

      const jobsWithCf = await query<{
        id: string;
        custom_fields: string;
        warranty_claim_number: string;
        approval_number: string;
      }>(
        `SELECT id, COALESCE(custom_fields, '{}') AS custom_fields,
                COALESCE(warranty_claim_number, '') AS warranty_claim_number,
                COALESCE(approval_number, '') AS approval_number
         FROM jobs
         WHERE custom_fields IS NOT NULL AND custom_fields != '' AND custom_fields != '{}'`,
      );

      for (const j of jobsWithCf) {
        let nextWarranty = (j.warranty_claim_number || "").trim();
        let nextApproval = (j.approval_number || "").trim();
        const parsed = parseCustomFieldsJson(j.custom_fields);
        for (const [rawKey, rawVal] of Object.entries(parsed)) {
          if (rawVal === undefined || rawVal === null) continue;
          const val = String(rawVal).trim();
          if (!val) continue;
          const lk = rawKey.toLowerCase();
          if (!nextWarranty && (warrantyKeys.has(lk) || isWarrantyLabelOrKey(rawKey))) {
            nextWarranty = val.slice(0, 120);
          }
          if (!nextApproval && (approvalKeys.has(lk) || isApprovalLabelOrKey(rawKey))) {
            nextApproval = val.slice(0, 120);
          }
        }
        if (
          nextWarranty !== (j.warranty_claim_number || "").trim() ||
          nextApproval !== (j.approval_number || "").trim()
        ) {
          await run(
            "UPDATE jobs SET warranty_claim_number = ?, approval_number = ? WHERE id = ?",
            [nextWarranty, nextApproval, j.id],
          );
        }
      }

      await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('warranty_fields_backfilled_v1', '1')");
    }
  })().catch((err) => {
    customizationSchemaPromise = null;
    throw err;
  });
  return customizationSchemaPromise;
}

// ════════════════════════════════════════════════════════════════════
// LEGACY WARRANTY / APPROVAL / DISPATCH SOURCE EXTRACTION HELPERS
// ════════════════════════════════════════════════════════════════════

const WARRANTY_KEY_CANDIDATES = new Set([
  "warranty_number",
  "cf_warranty_number",
  "warranty_claim_number",
  "cf_warranty_claim_number",
  "warranty_num",
  "warranty#",
  "warranty #",
  "claim_number",
  "cf_claim_number",
  "dispatch_warranty_number",
]);

const APPROVAL_KEY_CANDIDATES = new Set([
  "approval_number",
  "cf_approval_number",
  "approval_num",
  "approval#",
  "approval #",
  "auth_number",
  "cf_auth_number",
  "authorization_number",
  "cf_authorization_number",
]);

function normalizeLegacyFieldToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function isWarrantyLabelOrKey(keyOrLabel: string): boolean {
  const norm = normalizeLegacyFieldToken(keyOrLabel);
  if (!norm) return false;
  if (WARRANTY_KEY_CANDIDATES.has(norm)) return true;
  return (
    norm === "warranty #" ||
    norm === "warranty#" ||
    norm === "warranty number" ||
    norm === "warranty claim #"
  );
}

function isApprovalLabelOrKey(keyOrLabel: string): boolean {
  const norm = normalizeLegacyFieldToken(keyOrLabel);
  if (!norm) return false;
  if (APPROVAL_KEY_CANDIDATES.has(norm)) return true;
  return (
    norm === "approval #" ||
    norm === "approval#" ||
    norm === "approval number" ||
    norm === "auth #" ||
    norm === "authorization #"
  );
}

export interface LegacyWarrantyExtractResult {
  warranty_claim_number: string;
  approval_number: string;
}

/**
 * Extracts `Warranty #` and `Approval #` values from any legacy custom-field payload
 * (checking both key names and active `custom_field_definitions` display labels case-insensitively).
 */
export async function extractLegacyWarrantyAndApprovalFromCustomFields(
  customFields: Record<string, unknown> | string | null | undefined,
): Promise<LegacyWarrantyExtractResult> {
  const parsed =
    typeof customFields === "string"
      ? parseCustomFieldsJson(customFields)
      : customFields && typeof customFields === "object"
        ? customFields
        : {};

  let warranty = "";
  let approval = "";

  const defs = await query<{ field_key: string; display_label: string }>(
    "SELECT field_key, display_label FROM custom_field_definitions WHERE entity_type = 'job'",
  ).catch(() => [] as Array<{ field_key: string; display_label: string }>);

  const labelByKey = new Map<string, string>();
  for (const d of defs) {
    labelByKey.set(d.field_key.toLowerCase(), d.display_label || "");
  }

  for (const [rawKey, rawVal] of Object.entries(parsed)) {
    if (rawVal === undefined || rawVal === null) continue;
    const strVal = String(rawVal).trim();
    if (!strVal) continue;
    const lowerKey = rawKey.toLowerCase();
    const mappedLabel = labelByKey.get(lowerKey) || "";

    if (!warranty && (isWarrantyLabelOrKey(rawKey) || isWarrantyLabelOrKey(mappedLabel))) {
      warranty = strVal.slice(0, 120);
    }
    if (!approval && (isApprovalLabelOrKey(rawKey) || isApprovalLabelOrKey(mappedLabel))) {
      approval = strVal.slice(0, 120);
    }
  }

  return { warranty_claim_number: warranty, approval_number: approval };
}

export function extractDispatchSourceFromInput(
  directValue: unknown,
  customFields?: Record<string, unknown> | string | null,
): string {
  const direct = typeof directValue === "string" ? directValue.trim() : "";
  if (direct) return direct;
  const cf =
    typeof customFields === "string"
      ? parseCustomFieldsJson(customFields)
      : customFields && typeof customFields === "object"
        ? customFields
        : {};
  for (const key of ["dispatch_source", "cf_dispatch_source", "work_order_source", "lead_source", "source"]) {
    const val = cf[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

// ════════════════════════════════════════════════════════════════════
// ROW MAPPERS & SHARED LOADERS
// ════════════════════════════════════════════════════════════════════

function parseOptionsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      const s = String(item || "").trim();
      if (!s) continue;
      const lower = s.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(s);
    }
    return out;
  } catch {
    return [];
  }
}

function mapCoreOverrideRow(row: {
  id: string;
  entity_type: string;
  field_key: string;
  custom_label: string | null;
  placeholder: string | null;
  is_required: number;
  is_hidden: number;
  show_on_hud_card?: number;
  editable_role_ids_json?: string;
  options_json?: string;
  updated_at: string;
}): CoreFieldOverride {
  const entityType = (isValidEntityType(row.entity_type) ? row.entity_type : "job") as EntityType;
  const locked = isSystemLockedCoreField(entityType, row.field_key);
  const options = parseOptionsJson(row.options_json);
  return {
    id: row.id,
    entity_type: entityType,
    field_key: row.field_key,
    custom_label: row.custom_label,
    placeholder: row.placeholder,
    is_required: locked ? true : Number(row.is_required) === 1,
    is_hidden: locked ? false : Number(row.is_hidden) === 1,
    show_on_hud_card: Number(row.show_on_hud_card || 0) === 1,
    editable_role_ids: normalizeEditableRoleIds(row.editable_role_ids_json),
    options: options.length > 0 ? options : undefined,
    updated_at: row.updated_at,
  };
}

function mapCustomFieldRow(row: {
  id: string;
  entity_type: string;
  field_key: string;
  display_label: string;
  field_type: string;
  options_json: string;
  default_value: string | null;
  placeholder: string | null;
  is_required: number;
  show_on_hud_card?: number;
  show_on_portal_pdf?: number;
  sort_order: number;
  visibility_rules_json: string;
  editable_role_ids_json?: string;
  is_active: number;
  created_at: string;
}): CustomFieldDefinition {
  let options: string[] = [];
  try {
    const parsed = JSON.parse(row.options_json || "[]");
    if (Array.isArray(parsed)) {
      options = parsed.map((v) => String(v).trim()).filter(Boolean);
    }
  } catch {
    options = [];
  }
  return {
    id: row.id,
    entity_type: (isValidEntityType(row.entity_type) ? row.entity_type : "job") as EntityType,
    field_key: row.field_key,
    display_label: row.display_label,
    field_type: row.field_type as CustomFieldType,
    options,
    default_value: row.default_value,
    placeholder: row.placeholder,
    is_required: Number(row.is_required) === 1,
    show_on_hud_card: Number(row.show_on_hud_card || 0) === 1,
    show_on_portal_pdf: Number(row.show_on_portal_pdf || 0) === 1,
    sort_order: Number(row.sort_order || 0),
    visibility_rules: normalizeVisibilityRules(row.visibility_rules_json),
    editable_role_ids: normalizeEditableRoleIds(row.editable_role_ids_json),
    is_active: Number(row.is_active) === 1,
    created_at: row.created_at,
  };
}

function mapTagRow(row: {
  id: string;
  name: string;
  color: string;
  allowed_entities_json: string;
  sort_order: number;
  is_active: number;
  created_by_username: string;
  created_at: string;
}): TagDefinition {
  let allowed: EntityType[] = [...ENTITY_TYPES];
  try {
    const parsed = JSON.parse(row.allowed_entities_json || "[]");
    if (Array.isArray(parsed)) {
      const filtered = parsed.filter((x): x is EntityType => typeof x === "string" && isValidEntityType(x));
      allowed = filtered.length > 0 ? filtered : [...ENTITY_TYPES];
    }
  } catch {
    allowed = [...ENTITY_TYPES];
  }
  return {
    id: row.id,
    name: row.name,
    color: row.color || "#2563eb",
    allowed_entities: allowed,
    sort_order: Number(row.sort_order || 0),
    is_active: Number(row.is_active) === 1,
    created_by_username: row.created_by_username,
    created_at: row.created_at,
  };
}

export async function getCustomizationBootstrap(includeInactive = false): Promise<CustomizationBootstrap> {
  await ensureCustomizationSchema();
  const [overrideRows, fieldRows, tagRows, roleRows] = await Promise.all([
    query<{
      id: string;
      entity_type: string;
      field_key: string;
      custom_label: string | null;
      placeholder: string | null;
      is_required: number;
      is_hidden: number;
      show_on_hud_card?: number;
      editable_role_ids_json?: string;
      updated_at: string;
    }>("SELECT * FROM core_field_overrides ORDER BY entity_type ASC, field_key ASC"),
    query<{
      id: string;
      entity_type: string;
      field_key: string;
      display_label: string;
      field_type: string;
      options_json: string;
      default_value: string | null;
      placeholder: string | null;
      is_required: number;
      show_on_hud_card?: number;
      sort_order: number;
      visibility_rules_json: string;
      editable_role_ids_json?: string;
      is_active: number;
      created_at: string;
    }>(
      includeInactive
        ? "SELECT * FROM custom_field_definitions ORDER BY entity_type ASC, sort_order ASC, created_at ASC"
        : "SELECT * FROM custom_field_definitions WHERE is_active = 1 ORDER BY entity_type ASC, sort_order ASC, created_at ASC",
    ),
    query<{
      id: string;
      name: string;
      color: string;
      allowed_entities_json: string;
      sort_order: number;
      is_active: number;
      created_by_username: string;
      created_at: string;
    }>(
      includeInactive
        ? "SELECT * FROM tags ORDER BY sort_order ASC, lower(name) ASC"
        : "SELECT * FROM tags WHERE is_active = 1 ORDER BY sort_order ASC, lower(name) ASC",
    ),
    query<{
      id: string;
      name: string;
      is_system: number;
    }>("SELECT id, name, is_system FROM roles ORDER BY is_system DESC, lower(name) ASC").catch(
      () => [] as Array<{ id: string; name: string; is_system: number }>,
    ),
  ]);

  const roles: RoleSummary[] = roleRows.map((r) => ({
    id: r.id,
    name: r.name,
    is_system: Number(r.is_system) === 1,
    is_system_admin: Number(r.is_system) === 1 && r.name.toLowerCase() === "admin",
  }));

  const mappedFields = fieldRows.map(mapCustomFieldRow);
  let activeFields = mappedFields;
  let archivedCustomFields: CustomFieldDefinition[];

  if (includeInactive) {
    archivedCustomFields = mappedFields.filter(
      (f) => !f.is_active && !(f.entity_type === "job" && f.field_key === "cf_dispatch_source"),
    );
  } else {
    activeFields = mappedFields.filter((f) => f.is_active);
    const archivedRows = await query<{
      id: string;
      entity_type: string;
      field_key: string;
      display_label: string;
      field_type: string;
      options_json: string;
      default_value: string | null;
      placeholder: string | null;
      is_required: number;
      show_on_hud_card?: number;
      show_on_portal_pdf?: number;
      sort_order: number;
      visibility_rules_json: string;
      editable_role_ids_json?: string;
      is_active: number;
      created_at: string;
    }>(
      "SELECT * FROM custom_field_definitions WHERE is_active = 0 ORDER BY entity_type ASC, sort_order ASC, created_at ASC",
    );
    archivedCustomFields = archivedRows
      .map(mapCustomFieldRow)
      .filter((f) => !(f.entity_type === "job" && f.field_key === "cf_dispatch_source"));
  }

  return {
    coreOverrides: overrideRows.map(mapCoreOverrideRow),
    customFields: activeFields,
    archivedCustomFields,
    tags: tagRows.map(mapTagRow),
    roles,
    updatedAt: new Date().toISOString(),
  };
}

function isNonEmptyCustomFieldValue(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (typeof val === "boolean") return val === true;
  if (typeof val === "number") return Number.isFinite(val);
  if (Array.isArray(val)) return val.some((item) => String(item ?? "").trim() !== "");
  return String(val).trim() !== "";
}

interface CustomFieldStorageTarget {
  table: string;
  column: string;
  entityType: EntityType | null;
}

const KNOWN_CUSTOM_FIELD_TARGETS: ReadonlyArray<CustomFieldStorageTarget> = [
  { table: "jobs", column: "custom_fields", entityType: "job" },
  { table: "job_templates", column: "custom_fields_json", entityType: "job" },
  { table: "customers", column: "custom_fields", entityType: "customer" },
  { table: "assets", column: "custom_fields", entityType: "equipment" },
  { table: "materials", column: "custom_fields", entityType: "inventory" },
];

function discoverCustomFieldStorageTargetsSync(): CustomFieldStorageTarget[] {
  const db = getRawDatabase();
  const existingTables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name),
  );

  const targets: CustomFieldStorageTarget[] = [];
  const seen = new Set<string>();

  for (const known of KNOWN_CUSTOM_FIELD_TARGETS) {
    if (!existingTables.has(known.table)) continue;
    const cols = db.prepare(`PRAGMA table_info("${known.table}")`).all() as Array<{ name: string }>;
    if (cols.some((col) => col.name === known.column)) {
      targets.push(known);
      seen.add(`${known.table}.${known.column}`);
    }
  }

  // Safety scan: include any additional tables in the schema that store custom field JSON columns
  for (const tableName of existingTables) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName)) continue;
    const cols = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
    for (const col of cols) {
      if (col.name !== "custom_fields" && col.name !== "custom_fields_json") continue;
      const key = `${tableName}.${col.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ table: tableName, column: col.name, entityType: null });
    }
  }

  return targets;
}

export async function computeCustomFieldUsageCounts(
  fields: ReadonlyArray<CustomFieldDefinition>,
): Promise<Record<string, number>> {
  await ensureCustomizationSchema();
  const counts: Record<string, number> = {};
  for (const f of fields) counts[f.id] = 0;
  if (fields.length === 0) return counts;

  const byEntity = new Map<EntityType, CustomFieldDefinition[]>();
  for (const f of fields) {
    const arr = byEntity.get(f.entity_type) || [];
    arr.push(f);
    byEntity.set(f.entity_type, arr);
  }

  const db = getRawDatabase();
  const targets = discoverCustomFieldStorageTargetsSync();

  for (const target of targets) {
    const candidateFields =
      target.entityType !== null
        ? byEntity.get(target.entityType) || []
        : fields;
    if (candidateFields.length === 0) continue;

    const rows = db
      .prepare(
        `SELECT "${target.column}" AS raw_cf FROM "${target.table}" WHERE "${target.column}" IS NOT NULL AND "${target.column}" != '' AND "${target.column}" != '{}'`,
      )
      .all() as Array<{ raw_cf: string }>;

    for (const row of rows) {
      const parsed = parseCustomFieldsJson(row.raw_cf);
      for (const field of candidateFields) {
        if (
          Object.prototype.hasOwnProperty.call(parsed, field.field_key) &&
          isNonEmptyCustomFieldValue(parsed[field.field_key])
        ) {
          counts[field.id] = (counts[field.id] || 0) + 1;
        }
      }
    }
  }

  return counts;
}

export async function getActiveCustomFieldDefinitions(entityType: EntityType): Promise<CustomFieldDefinition[]> {
  await ensureCustomizationSchema();
  const rows = await query<{
    id: string;
    entity_type: string;
    field_key: string;
    display_label: string;
    field_type: string;
    options_json: string;
    default_value: string | null;
    placeholder: string | null;
    is_required: number;
    show_on_hud_card?: number;
    sort_order: number;
    visibility_rules_json: string;
    editable_role_ids_json?: string;
    is_active: number;
    created_at: string;
  }>(
    "SELECT * FROM custom_field_definitions WHERE entity_type = ? AND is_active = 1 ORDER BY sort_order ASC, created_at ASC",
    [entityType],
  );
  return rows.map(mapCustomFieldRow);
}

function normFieldValueForCompare(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (Array.isArray(v)) {
    return JSON.stringify(v.map((x) => String(x || "").trim()).filter(Boolean));
  }
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  return String(v).trim();
}

function valuesDifferForPermission(beforeVal: unknown, afterVal: unknown, fieldType?: string): boolean {
  if (fieldType === "checkbox") {
    const toBool = (x: unknown) =>
      x === true || x === 1 || String(x || "").trim().toLowerCase() === "true" || String(x || "").trim() === "1";
    return toBool(beforeVal) !== toBool(afterVal);
  }
  const a = normFieldValueForCompare(beforeVal);
  const b = normFieldValueForCompare(afterVal);
  if (a === b) return false;
  if (a !== "" && b !== "" && !Number.isNaN(Number(a)) && !Number.isNaN(Number(b))) {
    return Number(a) !== Number(b);
  }
  return true;
}

const CORE_CREATE_DEFAULTS: Record<EntityType, Record<string, unknown>> = {
  job: {
    priority: "normal",
    status: "scheduled",
    duration: 60,
    price: 0,
    scheduled_time: "09:00",
  },
  customer: {},
  equipment: {
    status: "in_service",
  },
  inventory: {
    unit: "ea",
    unit_cost: 0,
    reorder_point: 5,
  },
};

export async function assertFieldEditPermissions(params: {
  entityType: EntityType;
  c: Context;
  existingCore?: Record<string, unknown> | null;
  incomingCore?: Record<string, unknown> | null;
  existingCustomJson?: unknown;
  incomingCustom?: Record<string, unknown> | null;
  isCreate?: boolean;
}): Promise<{ ok: true } | { ok: false; fieldKey: string; label: string; error: string }> {
  const { entityType, c, existingCore, incomingCore, existingCustomJson, incomingCustom, isCreate } = params;
  const session = await getSessionFromContext(c);
  if (!session && isAgentBypassRequest(c)) return { ok: true };
  if (!session) return { ok: true };
  if (session.isSystemAdmin) return { ok: true };

  await ensureCustomizationSchema();
  const [overrideRows, customFields] = await Promise.all([
    query<{
      id: string;
      entity_type: string;
      field_key: string;
      custom_label: string | null;
      placeholder: string | null;
      is_required: number;
      is_hidden: number;
      editable_role_ids_json?: string;
      updated_at: string;
    }>("SELECT * FROM core_field_overrides WHERE entity_type = ?", [entityType]),
    getActiveCustomFieldDefinitions(entityType),
  ]);

  const overrideByKey = new Map(overrideRows.map((r) => [r.field_key, mapCoreOverrideRow(r)]));
  const specByKey = new Map(CORE_FIELD_REGISTRY[entityType].map((s) => [s.field_key, s]));
  const aliasMap = CORE_FIELD_DB_ALIAS_MAP[entityType] || {};

  // 1. Check core fields present in incomingCore
  if (incomingCore && typeof incomingCore === "object") {
    for (const [rawKey, incomingVal] of Object.entries(incomingCore)) {
      if (incomingVal === undefined) continue;
      if (!(rawKey in aliasMap)) continue;
      const canonicalKey = resolveCoreFieldKeyAlias(entityType, rawKey);
      const spec = specByKey.get(canonicalKey);
      const ov = overrideByKey.get(canonicalKey);
      const editableRoleIds = normalizeEditableRoleIds(ov?.editable_role_ids);
      if (canRoleEditField({ editableRoleIds, roleId: session.roleId, isSystemAdmin: session.isSystemAdmin })) {
        continue;
      }
      const label = (ov?.custom_label && ov.custom_label.trim()) || spec?.default_label || canonicalKey;
      if (isCreate) {
        if (spec?.system_locked) continue;
        const defaultVal = CORE_CREATE_DEFAULTS[entityType]?.[rawKey] ?? CORE_CREATE_DEFAULTS[entityType]?.[canonicalKey] ?? "";
        if (valuesDifferForPermission(defaultVal, incomingVal)) {
          return {
            ok: false,
            fieldKey: canonicalKey,
            label,
            error: `Role "${session.roleName}" is not permitted to set "${label}".`,
          };
        }
      } else if (existingCore) {
        const beforeVal = existingCore[rawKey];
        if (valuesDifferForPermission(beforeVal, incomingVal)) {
          return {
            ok: false,
            fieldKey: canonicalKey,
            label,
            error: `Role "${session.roleName}" is not permitted to edit "${label}".`,
          };
        }
      }
    }
  }

  // 2. Check custom fields present in incomingCustom
  if (incomingCustom && typeof incomingCustom === "object") {
    const existingCustom = parseCustomFieldsJson(existingCustomJson);
    for (const def of customFields) {
      if (!(def.field_key in incomingCustom)) continue;
      const incomingVal = incomingCustom[def.field_key];
      if (incomingVal === undefined) continue;
      const editableRoleIds = normalizeEditableRoleIds(def.editable_role_ids);
      if (canRoleEditField({ editableRoleIds, roleId: session.roleId, isSystemAdmin: session.isSystemAdmin })) {
        continue;
      }
      if (isCreate) {
        const baseDefault = def.field_type === "checkbox" ? false : def.default_value ?? "";
        if (valuesDifferForPermission(baseDefault, incomingVal, def.field_type)) {
          return {
            ok: false,
            fieldKey: def.field_key,
            label: def.display_label,
            error: `Role "${session.roleName}" is not permitted to set "${def.display_label}".`,
          };
        }
      } else {
        const beforeVal = existingCustom[def.field_key];
        if (valuesDifferForPermission(beforeVal, incomingVal, def.field_type)) {
          return {
            ok: false,
            fieldKey: def.field_key,
            label: def.display_label,
            error: `Role "${session.roleName}" is not permitted to edit "${def.display_label}".`,
          };
        }
      }
    }
  }

  return { ok: true };
}

export async function getActiveTagsForEntity(entityType: EntityType): Promise<TagDefinition[]> {
  await ensureCustomizationSchema();
  const rows = await query<{
    id: string;
    name: string;
    color: string;
    allowed_entities_json: string;
    sort_order: number;
    is_active: number;
    created_by_username: string;
    created_at: string;
  }>("SELECT * FROM tags WHERE is_active = 1 ORDER BY sort_order ASC, lower(name) ASC");
  return rows.map(mapTagRow).filter((t) => t.allowed_entities.includes(entityType));
}

export async function getEntityTagsMap(
  entityType: EntityType,
  entityIds: ReadonlyArray<string>,
): Promise<Map<string, EntityTagBadge[]>> {
  const map = new Map<string, EntityTagBadge[]>();
  const cleanIds = Array.from(new Set(entityIds.filter(Boolean)));
  if (cleanIds.length === 0) return map;
  await ensureCustomizationSchema();
  const placeholders = cleanIds.map(() => "?").join(", ");
  const rows = await query<{
    entity_id: string;
    tag_id: string;
    name: string;
    color: string;
    assigned_by_username: string;
    created_at: string;
  }>(
    `SELECT et.entity_id, t.id AS tag_id, t.name, t.color, et.assigned_by_username, et.created_at
     FROM entity_tags et
     JOIN tags t ON t.id = et.tag_id
     WHERE et.entity_type = ? AND et.entity_id IN (${placeholders}) AND t.is_active = 1
     ORDER BY t.sort_order ASC, lower(t.name) ASC`,
    [entityType, ...cleanIds],
  );

  for (const r of rows) {
    const list = map.get(r.entity_id) || [];
    list.push({
      id: r.tag_id,
      name: r.name,
      color: r.color,
      assigned_by_username: r.assigned_by_username,
      created_at: r.created_at,
    });
    map.set(r.entity_id, list);
  }
  return map;
}

export async function getEntityTags(entityType: EntityType, entityId: string): Promise<EntityTagBadge[]> {
  const map = await getEntityTagsMap(entityType, [entityId]);
  return map.get(entityId) || [];
}

export async function verifyEntityExists(entityType: EntityType, entityId: string): Promise<boolean> {
  const table = ENTITY_TABLE_MAP[entityType];
  if (!table) return false;
  const row = await get<{ id: string }>(`SELECT id FROM ${table} WHERE id = ?`, [entityId]);
  return Boolean(row);
}

/**
 * Assigns validated active Admin tags to an entity. Never creates ad-hoc tags.
 */
export async function assignTagIdsToEntity(
  entityType: EntityType,
  entityId: string,
  tagIds: ReadonlyArray<string>,
  username: string,
): Promise<{ ok: boolean; error?: string; tags: EntityTagBadge[] }> {
  await ensureCustomizationSchema();
  const uniqueIds = Array.from(new Set(tagIds.map((x) => String(x || "").trim()).filter(Boolean)));
  if (uniqueIds.length === 0) {
    return { ok: true, tags: await getEntityTags(entityType, entityId) };
  }

  const placeholders = uniqueIds.map(() => "?").join(", ");
  const tagRows = await query<{
    id: string;
    name: string;
    color: string;
    allowed_entities_json: string;
    sort_order: number;
    is_active: number;
    created_by_username: string;
    created_at: string;
  }>(`SELECT * FROM tags WHERE id IN (${placeholders})`, uniqueIds);

  const validTags = tagRows.map(mapTagRow);
  const validById = new Map(validTags.map((t) => [t.id, t]));

  for (const tid of uniqueIds) {
    const tag = validById.get(tid);
    if (!tag || !tag.is_active) {
      return { ok: false, error: "Selected tag does not exist or has been archived.", tags: [] };
    }
    if (!tag.allowed_entities.includes(entityType)) {
      return { ok: false, error: `Tag "${tag.name}" is not enabled for ${entityType} records.`, tags: [] };
    }
  }

  for (const tid of uniqueIds) {
    await run(
      `INSERT OR IGNORE INTO entity_tags (tag_id, entity_type, entity_id, assigned_by_username)
       VALUES (?, ?, ?, ?)`,
      [tid, entityType, entityId, username || "staff"],
    );
  }

  return { ok: true, tags: await getEntityTags(entityType, entityId) };
}

export async function validateAndPrepareEntityCustomFields(
  entityType: EntityType,
  incomingCustomFields: Record<string, unknown> | undefined,
  options: {
    coreValues?: Record<string, unknown>;
    existingCustomFieldsJson?: string | null;
    entityId?: string;
    pendingTagIds?: ReadonlyArray<string>;
  } = {},
): Promise<{ valid: boolean; sanitizedJson: string; sanitized: Record<string, unknown>; errors: Record<string, string> }> {
  const definitions = await getActiveCustomFieldDefinitions(entityType);
  const existingValues = parseCustomFieldsJson(options.existingCustomFieldsJson);

  // Gather active assigned tags (existing + pending tag IDs if creating) so __tags rules work identically server-side
  const assignedTagTokens: Array<{ id: string; name: string }> = [];
  if (options.entityId) {
    const currentTags = await getEntityTags(entityType, options.entityId);
    for (const t of currentTags) assignedTagTokens.push({ id: t.id, name: t.name });
  }
  if (options.pendingTagIds && options.pendingTagIds.length > 0) {
    const allowedTags = await getActiveTagsForEntity(entityType);
    const idSet = new Set(options.pendingTagIds);
    for (const t of allowedTags) {
      if (idSet.has(t.id) && !assignedTagTokens.some((x) => x.id === t.id)) {
        assignedTagTokens.push({ id: t.id, name: t.name });
      }
    }
  }

  const res = validateCustomFields(definitions, incomingCustomFields, {
    coreValues: options.coreValues,
    assignedTags: assignedTagTokens,
    existingValues,
  });

  return {
    valid: res.valid,
    sanitized: res.sanitized,
    sanitizedJson: JSON.stringify(res.sanitized),
    errors: res.errors,
  };
}

/**
 * Builds parameterized SQL WHERE clause for filtering list endpoints by tag_ids (OR / AND).
 */
export function buildEntityTagFilterSql(
  entityType: EntityType,
  entityIdExpr: string,
  rawTagIds: string | undefined,
  rawTagMatch: string | undefined,
): { clause: string; params: unknown[] } {
  const ids = String(rawTagIds || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) return { clause: "", params: [] };

  const matchAll = String(rawTagMatch || "any").toLowerCase() === "all";
  const placeholders = ids.map(() => "?").join(", ");

  if (matchAll && ids.length > 1) {
    return {
      clause: ` AND (
        SELECT COUNT(DISTINCT et_f.tag_id)
        FROM entity_tags et_f
        JOIN tags t_f ON t_f.id = et_f.tag_id AND t_f.is_active = 1
        WHERE et_f.entity_type = ? AND et_f.entity_id = ${entityIdExpr} AND et_f.tag_id IN (${placeholders})
      ) = ?`,
      params: [entityType, ...ids, ids.length],
    };
  }

  return {
    clause: ` AND EXISTS (
      SELECT 1
      FROM entity_tags et_f
      JOIN tags t_f ON t_f.id = et_f.tag_id AND t_f.is_active = 1
      WHERE et_f.entity_type = ? AND et_f.entity_id = ${entityIdExpr} AND et_f.tag_id IN (${placeholders})
    )`,
    params: [entityType, ...ids],
  };
}

/**
 * Formats active custom fields & active Admin tags for Pass 3 AI Document Ingestion prompts.
 */
export async function buildAiCustomizationPromptContext(entityType: EntityType): Promise<{
  promptInstructions: string;
  customFields: CustomFieldDefinition[];
  tags: TagDefinition[];
}> {
  const [customFields, tags] = await Promise.all([
    getActiveCustomFieldDefinitions(entityType),
    getActiveTagsForEntity(entityType),
  ]);

  const lines: string[] = [];
  if (customFields.length > 0) {
    lines.push(`Active workspace custom fields for ${entityType} records (populate matching keys inside "suggested_custom_fields" object ONLY when clearly stated in the document):`);
    for (const f of customFields) {
      const opts = f.options.length > 0 ? ` [allowed options: ${f.options.join(", ")}]` : "";
      lines.push(`- "${f.field_key}" (label: "${f.display_label}", type: ${f.field_type}${opts})`);
    }
  }
  if (tags.length > 0) {
    lines.push(
      `Active Admin-curated tags for ${entityType} records (return matching tag names inside "suggested_tags" array ONLY from this exact list; never invent new tags): ${tags.map((t) => `"${t.name}"`).join(", ")}`,
    );
  }

  return {
    promptInstructions: lines.join("\n"),
    customFields,
    tags,
  };
}

// ════════════════════════════════════════════════════════════════════
// HONO ROUTES (`/api/customization/*`, `/api/admin/fields/*`, `/api/admin/tags/*`, `/api/entities/*`)
// ════════════════════════════════════════════════════════════════════

export const fsmCustomizationApp = new OpenAPIHono();

// 1. Public-to-authenticated-staff customization bootstrap (cached in IndexedDB for offline PWA)
fsmCustomizationApp.openapi(
  createRoute({
    method: "get",
    path: "/api/customization/bootstrap",
    responses: {
      200: { description: "Active core field overrides, custom field definitions, and active tags", content: json(z.any()) },
    },
  }),
  async (c) => {
    c.header("Cache-Control", "no-store");
    const data = await getCustomizationBootstrap(false);
    return c.json(data, 200);
  },
);

// 2. Admin-only + Step-Up PIN full customization dump (including archived fields/tags + usage counts)
fsmCustomizationApp.openapi(
  createRoute({
    method: "get",
    path: "/api/admin/customization",
    responses: {
      200: { description: "Full admin customization data", content: json(z.any()) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    c.header("Cache-Control", "no-store");
    const data = await getCustomizationBootstrap(true);
    const [usageRows, fieldUsageCounts] = await Promise.all([
      query<{ tag_id: string; cnt: number }>(
        "SELECT tag_id, COUNT(*) AS cnt FROM entity_tags GROUP BY tag_id",
      ),
      computeCustomFieldUsageCounts(data.customFields),
    ]);
    const tagUsageCounts: Record<string, number> = {};
    for (const r of usageRows) tagUsageCounts[r.tag_id] = Number(r.cnt || 0);

    return c.json(
      {
        ...data,
        coreRegistry: CORE_FIELD_REGISTRY,
        tagUsageCounts,
        fieldUsageCounts,
      },
      200,
    );
  },
);

// 3. Upsert core field override (Admin + Step-Up PIN)
fsmCustomizationApp.openapi(
  createRoute({
    method: "put",
    path: "/api/admin/fields/core",
    request: {
      body: {
        content: json(
          z.object({
            entity_type: EntityTypeEnum,
            field_key: z.string().trim().min(1).max(64),
            custom_label: z.string().trim().max(80).nullable().optional(),
            placeholder: z.string().trim().max(160).nullable().optional(),
            is_required: z.boolean().optional(),
            is_hidden: z.boolean().optional(),
            show_on_hud_card: z.boolean().optional(),
            editable_role_ids: z.array(z.string().uuid()).max(50).optional(),
            options: z.array(z.string().trim().min(1).max(80)).max(60).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Core field override saved", content: json(z.any()) },
      400: { description: "Validation error or locked system field", content: json(ErrorSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureCustomizationSchema();
    const b = c.req.valid("json");
    const spec = CORE_FIELD_REGISTRY[b.entity_type].find((f) => f.field_key === b.field_key);
    if (!spec) {
      return c.json({ error: `Unknown core field "${b.field_key}" for ${b.entity_type}.` }, 400);
    }

    if (spec.system_locked && b.is_hidden === true) {
      return c.json(
        { error: `"${spec.default_label}" is a required system field and cannot be hidden.` },
        400,
      );
    }

    const customLabel = b.custom_label && b.custom_label.trim() ? b.custom_label.trim() : null;
    const placeholder = b.placeholder !== undefined ? (b.placeholder === null ? null : b.placeholder.trim()) : null;
    const isRequired = spec.system_locked ? 1 : b.is_required ? 1 : 0;
    const isHidden = spec.system_locked ? 0 : b.is_hidden ? 1 : 0;
    const showOnHudCard =
      b.show_on_hud_card !== undefined ? (b.show_on_hud_card ? 1 : 0) : null;
    const editableRoleIdsJson =
      b.editable_role_ids !== undefined
        ? JSON.stringify(normalizeEditableRoleIds(b.editable_role_ids))
        : null;
    const optionsJson =
      b.options !== undefined
        ? JSON.stringify(
            Array.from(
              new Set(b.options.map((item) => item.trim()).filter(Boolean)),
            ),
          )
        : null;

    await run(
      `INSERT INTO core_field_overrides (
         entity_type, field_key, custom_label, placeholder, is_required, is_hidden, show_on_hud_card, editable_role_ids_json, options_json, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, 0), COALESCE(?, '[]'), COALESCE(?, '[]'), datetime('now'))
       ON CONFLICT(entity_type, field_key) DO UPDATE SET
         custom_label = excluded.custom_label,
         placeholder = excluded.placeholder,
         is_required = excluded.is_required,
         is_hidden = excluded.is_hidden,
         show_on_hud_card = COALESCE(?, core_field_overrides.show_on_hud_card),
         editable_role_ids_json = COALESCE(?, core_field_overrides.editable_role_ids_json),
         options_json = COALESCE(?, core_field_overrides.options_json),
         updated_at = datetime('now')`,
      [
        b.entity_type,
        b.field_key,
        customLabel,
        placeholder,
        isRequired,
        isHidden,
        showOnHudCard,
        editableRoleIdsJson,
        optionsJson,
        showOnHudCard,
        editableRoleIdsJson,
        optionsJson,
      ],
    );

    const row = await get<{
      id: string;
      entity_type: string;
      field_key: string;
      custom_label: string | null;
      placeholder: string | null;
      is_required: number;
      is_hidden: number;
      show_on_hud_card?: number;
      editable_role_ids_json?: string;
      options_json?: string;
      updated_at: string;
    }>("SELECT * FROM core_field_overrides WHERE entity_type = ? AND field_key = ?", [b.entity_type, b.field_key]);

    return c.json({ override: row ? mapCoreOverrideRow(row) : null }, 200);
  },
);

// 4. Reset core field override to default (Admin + Step-Up PIN)
fsmCustomizationApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/admin/fields/core/{entityType}/{fieldKey}",
    request: {
      params: z.object({
        entityType: EntityTypeEnum,
        fieldKey: z.string().trim().min(1).max(64),
      }),
    },
    responses: {
      200: { description: "Core field reset to default", content: json(OkSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureCustomizationSchema();
    const { entityType, fieldKey } = c.req.valid("param");
    await run("DELETE FROM core_field_overrides WHERE entity_type = ? AND field_key = ?", [entityType, fieldKey]);
    return c.json({ ok: true }, 200);
  },
);

// 5. Create custom field definition (Admin + Step-Up PIN)
fsmCustomizationApp.openapi(
  createRoute({
    method: "post",
    path: "/api/admin/fields/custom",
    request: {
      body: {
        content: json(
          z.object({
            entity_type: EntityTypeEnum,
            display_label: z.string().trim().min(1, "Display label is required").max(80),
            field_key: z.string().trim().max(64).optional(),
            field_type: FieldTypeEnum,
            options: z.array(z.string().trim().min(1).max(120)).max(100).optional().default([]),
            default_value: z.string().max(500).nullable().optional(),
            placeholder: z.string().max(160).nullable().optional(),
            is_required: z.boolean().optional().default(false),
            show_on_hud_card: z.boolean().optional().default(false),
            show_on_portal_pdf: z.boolean().optional().default(false),
            sort_order: z.number().int().min(0).max(9999).optional(),
            visibility_rules: VisibilityRulesSchema,
            editable_role_ids: z.array(z.string().uuid()).max(50).optional().default([]),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Custom field created", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureCustomizationSchema();
    const b = c.req.valid("json");
    const cleanOptions = Array.from(new Set((b.options || []).map((o) => o.trim()).filter(Boolean)));
    if ((b.field_type === "select" || b.field_type === "multiselect") && cleanOptions.length === 0) {
      return c.json({ error: "Select and Multi-Select fields require at least one option." }, 400);
    }

    const baseKey = slugifyCustomFieldKey(b.field_key || b.display_label);
    let fieldKey = baseKey;
    let suffix = 2;
    while (
      await get<{ id: string }>(
        "SELECT id FROM custom_field_definitions WHERE entity_type = ? AND field_key = ?",
        [b.entity_type, fieldKey],
      )
    ) {
      fieldKey = `${baseKey.slice(0, 44)}_${suffix++}`;
    }

    const maxOrder = await get<{ m: number }>(
      "SELECT COALESCE(MAX(sort_order), 0) AS m FROM custom_field_definitions WHERE entity_type = ?",
      [b.entity_type],
    );
    const sortOrder = b.sort_order !== undefined ? b.sort_order : Number(maxOrder?.m || 0) + 1;
    const normalizedRules = normalizeVisibilityRules(b.visibility_rules);
    const editableRoleIds = normalizeEditableRoleIds(b.editable_role_ids);

    const row = await get<{
      id: string;
      entity_type: string;
      field_key: string;
      display_label: string;
      field_type: string;
      options_json: string;
      default_value: string | null;
      placeholder: string | null;
      is_required: number;
      show_on_hud_card?: number;
      show_on_portal_pdf?: number;
      sort_order: number;
      visibility_rules_json: string;
      editable_role_ids_json?: string;
      is_active: number;
      created_at: string;
    }>(
      `INSERT INTO custom_field_definitions (
        entity_type, field_key, display_label, field_type, options_json,
        default_value, placeholder, is_required, show_on_hud_card, show_on_portal_pdf, sort_order, visibility_rules_json, editable_role_ids_json, is_active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1) RETURNING *`,
      [
        b.entity_type,
        fieldKey,
        b.display_label.trim(),
        b.field_type,
        JSON.stringify(cleanOptions),
        b.default_value ?? null,
        b.placeholder ?? null,
        b.is_required ? 1 : 0,
        b.show_on_hud_card ? 1 : 0,
        b.show_on_portal_pdf ? 1 : 0,
        sortOrder,
        JSON.stringify(normalizedRules),
        JSON.stringify(editableRoleIds),
      ],
    );

    return c.json({ field: mapCustomFieldRow(row!) }, 201);
  },
);

// 6. Update custom field definition (Admin + Step-Up PIN; field_key & entity_type remain immutable)
fsmCustomizationApp.openapi(
  createRoute({
    method: "put",
    path: "/api/admin/fields/custom/{id}",
    request: {
      params: z.object({ id: z.string().uuid() }),
      body: {
        content: json(
          z.object({
            display_label: z.string().trim().min(1).max(80).optional(),
            field_type: FieldTypeEnum.optional(),
            options: z.array(z.string().trim().min(1).max(120)).max(100).optional(),
            default_value: z.string().max(500).nullable().optional(),
            placeholder: z.string().max(160).nullable().optional(),
            is_required: z.boolean().optional(),
            show_on_hud_card: z.boolean().optional(),
            show_on_portal_pdf: z.boolean().optional(),
            sort_order: z.number().int().min(0).max(9999).optional(),
            visibility_rules: VisibilityRulesSchema,
            editable_role_ids: z.array(z.string().uuid()).max(50).optional(),
            is_active: z.boolean().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Custom field updated", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureCustomizationSchema();
    const { id } = c.req.valid("param");
    const existing = await get<{
      id: string;
      entity_type: string;
      field_key: string;
      display_label: string;
      field_type: string;
      options_json: string;
      default_value: string | null;
      placeholder: string | null;
      is_required: number;
      show_on_hud_card?: number;
      show_on_portal_pdf?: number;
      sort_order: number;
      visibility_rules_json: string;
      editable_role_ids_json?: string;
      is_active: number;
      created_at: string;
    }>("SELECT * FROM custom_field_definitions WHERE id = ?", [id]);
    if (!existing) return c.json({ error: "Custom field not found." }, 404);

    const b = c.req.valid("json");
    const nextType = b.field_type || (existing.field_type as CustomFieldType);
    const nextOptions =
      b.options !== undefined
        ? Array.from(new Set(b.options.map((o) => o.trim()).filter(Boolean)))
        : mapCustomFieldRow(existing).options;

    if ((nextType === "select" || nextType === "multiselect") && nextOptions.length === 0) {
      return c.json({ error: "Select and Multi-Select fields require at least one option." }, 400);
    }

    const nextRules =
      b.visibility_rules !== undefined
        ? normalizeVisibilityRules(b.visibility_rules)
        : normalizeVisibilityRules(existing.visibility_rules_json);

    // Prevent self-referencing visibility rules
    if (nextRules && nextRules.conditions.some((cond) => cond.source_field === existing.field_key)) {
      return c.json({ error: "A custom field cannot reference itself in its own visibility rule." }, 400);
    }

    const nextEditableRoleIdsJson =
      b.editable_role_ids !== undefined
        ? JSON.stringify(normalizeEditableRoleIds(b.editable_role_ids))
        : existing.editable_role_ids_json || "[]";

    const updated = await get<{
      id: string;
      entity_type: string;
      field_key: string;
      display_label: string;
      field_type: string;
      options_json: string;
      default_value: string | null;
      placeholder: string | null;
      is_required: number;
      show_on_hud_card?: number;
      show_on_portal_pdf?: number;
      sort_order: number;
      visibility_rules_json: string;
      editable_role_ids_json?: string;
      is_active: number;
      created_at: string;
    }>(
      `UPDATE custom_field_definitions
       SET display_label = ?, field_type = ?, options_json = ?, default_value = ?,
           placeholder = ?, is_required = ?, show_on_hud_card = ?, show_on_portal_pdf = ?, sort_order = ?, visibility_rules_json = ?, editable_role_ids_json = ?, is_active = ?
       WHERE id = ? RETURNING *`,
      [
        b.display_label !== undefined ? b.display_label.trim() : existing.display_label,
        nextType,
        JSON.stringify(nextOptions),
        b.default_value !== undefined ? b.default_value : existing.default_value,
        b.placeholder !== undefined ? b.placeholder : existing.placeholder,
        b.is_required !== undefined ? (b.is_required ? 1 : 0) : existing.is_required,
        b.show_on_hud_card !== undefined ? (b.show_on_hud_card ? 1 : 0) : Number(existing.show_on_hud_card || 0),
        b.show_on_portal_pdf !== undefined ? (b.show_on_portal_pdf ? 1 : 0) : Number(existing.show_on_portal_pdf || 0),
        b.sort_order !== undefined ? b.sort_order : existing.sort_order,
        JSON.stringify(nextRules),
        nextEditableRoleIdsJson,
        b.is_active !== undefined ? (b.is_active ? 1 : 0) : existing.is_active,
        id,
      ],
    );

    return c.json({ field: mapCustomFieldRow(updated!) }, 200);
  },
);

// 6b. Permanently delete an archived custom field definition and purge its stored JSON values across all scopes (Admin + Step-Up PIN)
fsmCustomizationApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/admin/fields/custom/{id}",
    request: {
      params: z.object({ id: z.string().uuid() }),
    },
    responses: {
      200: { description: "Custom field permanently deleted and stored values purged", content: json(z.any()) },
      400: { description: "Field must be archived first", content: json(ErrorSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureCustomizationSchema();
    const { id } = c.req.valid("param");
    const existing = await get<{
      id: string;
      entity_type: string;
      field_key: string;
      display_label: string;
      is_active: number;
    }>("SELECT id, entity_type, field_key, display_label, is_active FROM custom_field_definitions WHERE id = ?", [id]);

    if (!existing) {
      return c.json({ error: "Custom field not found." }, 404);
    }

    if (Number(existing.is_active) === 1) {
      return c.json(
        { error: "Archive this custom field before permanently deleting it." },
        400,
      );
    }

    const targets = discoverCustomFieldStorageTargetsSync().filter(
      (t) => t.entityType === null || t.entityType === existing.entity_type,
    );

    const purgedRecords = runInTransactionSync((db) => {
      db.prepare("DELETE FROM custom_field_definitions WHERE id = ?").run(id);

      let purged = 0;
      for (const target of targets) {
        const rows = db
          .prepare(
            `SELECT id, "${target.column}" AS raw_cf FROM "${target.table}" WHERE "${target.column}" IS NOT NULL AND "${target.column}" != '' AND "${target.column}" != '{}'`,
          )
          .all() as Array<{ id: string; raw_cf: string }>;

        const updateStmt = db.prepare(
          `UPDATE "${target.table}" SET "${target.column}" = ? WHERE id = ?`,
        );

        for (const row of rows) {
          const parsed = parseCustomFieldsJson(row.raw_cf);
          if (!Object.prototype.hasOwnProperty.call(parsed, existing.field_key)) continue;
          delete parsed[existing.field_key];
          updateStmt.run(JSON.stringify(parsed), row.id);
          purged += 1;
        }
      }
      return purged;
    });

    return c.json(
      {
        ok: true,
        deleted_id: id,
        field_key: existing.field_key,
        purged_records: purgedRecords,
      },
      200,
    );
  },
);

// 7. Reorder custom fields (Admin + Step-Up PIN)
fsmCustomizationApp.openapi(
  createRoute({
    method: "post",
    path: "/api/admin/fields/custom/reorder",
    request: {
      body: {
        content: json(
          z.object({
            entity_type: EntityTypeEnum,
            ordered_ids: z.array(z.string().uuid()).min(1).max(200),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Custom fields reordered", content: json(OkSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureCustomizationSchema();
    const { entity_type, ordered_ids } = c.req.valid("json");
    for (let i = 0; i < ordered_ids.length; i++) {
      await run(
        "UPDATE custom_field_definitions SET sort_order = ? WHERE id = ? AND entity_type = ?",
        [i + 1, ordered_ids[i], entity_type],
      );
    }
    return c.json({ ok: true }, 200);
  },
);

// 8. Admin Tags CRUD (Strictly Admin + Step-Up PIN)
fsmCustomizationApp.openapi(
  createRoute({
    method: "post",
    path: "/api/admin/tags",
    request: {
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(1, "Tag name is required").max(40),
            color: z.string().trim().regex(HEX_OR_TOKEN_COLOR_RE, "Invalid color").default("#2563eb"),
            allowed_entities: z.array(EntityTypeEnum).min(1).default(["job", "customer", "equipment", "inventory"]),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Admin tag created", content: json(z.any()) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
      409: { description: "Duplicate tag name", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureCustomizationSchema();
    const b = c.req.valid("json");
    const dup = await get<{ id: string }>("SELECT id FROM tags WHERE lower(name) = lower(?)", [b.name.trim()]);
    if (dup) {
      return c.json({ error: `A tag named "${b.name.trim()}" already exists.` }, 409);
    }

    const actor = await getActorAttribution(c);
    const maxOrder = await get<{ m: number }>("SELECT COALESCE(MAX(sort_order), 0) AS m FROM tags");
    const allowedUnique = Array.from(new Set(b.allowed_entities));

    const row = await get<{
      id: string;
      name: string;
      color: string;
      allowed_entities_json: string;
      sort_order: number;
      is_active: number;
      created_by_username: string;
      created_at: string;
    }>(
      `INSERT INTO tags (name, color, allowed_entities_json, sort_order, is_active, created_by_username)
       VALUES (?, ?, ?, ?, 1, ?) RETURNING *`,
      [b.name.trim(), b.color, JSON.stringify(allowedUnique), Number(maxOrder?.m || 0) + 1, actor.username],
    );

    return c.json({ tag: mapTagRow(row!) }, 201);
  },
);

fsmCustomizationApp.openapi(
  createRoute({
    method: "put",
    path: "/api/admin/tags/{id}",
    request: {
      params: z.object({ id: z.string().uuid() }),
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(1).max(40).optional(),
            color: z.string().trim().regex(HEX_OR_TOKEN_COLOR_RE).optional(),
            allowed_entities: z.array(EntityTypeEnum).min(1).optional(),
            sort_order: z.number().int().min(0).max(9999).optional(),
            is_active: z.boolean().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Admin tag updated", content: json(z.any()) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
      404: { description: "Tag not found", content: json(ErrorSchema) },
      409: { description: "Duplicate tag name", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureCustomizationSchema();
    const { id } = c.req.valid("param");
    const existing = await get<{
      id: string;
      name: string;
      color: string;
      allowed_entities_json: string;
      sort_order: number;
      is_active: number;
      created_by_username: string;
      created_at: string;
    }>("SELECT * FROM tags WHERE id = ?", [id]);
    if (!existing) return c.json({ error: "Tag not found." }, 404);

    const b = c.req.valid("json");
    if (b.name && b.name.trim().toLowerCase() !== existing.name.toLowerCase()) {
      const dup = await get<{ id: string }>(
        "SELECT id FROM tags WHERE lower(name) = lower(?) AND id != ?",
        [b.name.trim(), id],
      );
      if (dup) return c.json({ error: `A tag named "${b.name.trim()}" already exists.` }, 409);
    }

    const updated = await get<{
      id: string;
      name: string;
      color: string;
      allowed_entities_json: string;
      sort_order: number;
      is_active: number;
      created_by_username: string;
      created_at: string;
    }>(
      `UPDATE tags
       SET name = ?, color = ?, allowed_entities_json = ?, sort_order = ?, is_active = ?
       WHERE id = ? RETURNING *`,
      [
        b.name !== undefined ? b.name.trim() : existing.name,
        b.color !== undefined ? b.color : existing.color,
        b.allowed_entities !== undefined
          ? JSON.stringify(Array.from(new Set(b.allowed_entities)))
          : existing.allowed_entities_json,
        b.sort_order !== undefined ? b.sort_order : existing.sort_order,
        b.is_active !== undefined ? (b.is_active ? 1 : 0) : existing.is_active,
        id,
      ],
    );

    return c.json({ tag: mapTagRow(updated!) }, 200);
  },
);

fsmCustomizationApp.openapi(
  createRoute({
    method: "post",
    path: "/api/admin/tags/reorder",
    request: {
      body: {
        content: json(
          z.object({
            ordered_ids: z.array(z.string().uuid()).min(1).max(200),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Tags reordered", content: json(OkSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureCustomizationSchema();
    const { ordered_ids } = c.req.valid("json");
    for (let i = 0; i < ordered_ids.length; i++) {
      await run("UPDATE tags SET sort_order = ? WHERE id = ?", [i + 1, ordered_ids[i]]);
    }
    return c.json({ ok: true }, 200);
  },
);

// 9. Entity Tag Assignment Routes (Enforced by `requirePermission('action.tags.assign')`)
fsmCustomizationApp.use("/api/entities/:entityType/:entityId/tags", async (c, next) => {
  if (c.req.method.toUpperCase() === "POST") {
    return requirePermission("action.tags.assign")(c, next);
  }
  await next();
});

fsmCustomizationApp.use("/api/entities/:entityType/:entityId/tags/:tagId", async (c, next) => {
  if (c.req.method.toUpperCase() === "DELETE") {
    return requirePermission("action.tags.assign")(c, next);
  }
  await next();
});

fsmCustomizationApp.openapi(
  createRoute({
    method: "get",
    path: "/api/entities/{entityType}/{entityId}/tags",
    request: {
      params: z.object({
        entityType: EntityTypeEnum,
        entityId: z.string().trim().min(1).max(64),
      }),
    },
    responses: {
      200: { description: "Assigned tags for entity", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { entityType, entityId } = c.req.valid("param");
    const tags = await getEntityTags(entityType, entityId);
    return c.json({ tags }, 200);
  },
);

fsmCustomizationApp.openapi(
  createRoute({
    method: "post",
    path: "/api/entities/{entityType}/{entityId}/tags",
    request: {
      params: z.object({
        entityType: EntityTypeEnum,
        entityId: z.string().trim().min(1).max(64),
      }),
      body: {
        content: json(
          z.object({
            tag_id: z.string().uuid().optional(),
            tag_ids: z.array(z.string().uuid()).max(50).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Tag(s) assigned", content: json(z.any()) },
      400: { description: "Invalid tag or entity mismatch", content: json(ErrorSchema) },
      403: { description: "action.tags.assign required", content: json(ErrorSchema) },
      404: { description: "Entity not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { entityType, entityId } = c.req.valid("param");
    const b = c.req.valid("json");
    const ids = [...(b.tag_id ? [b.tag_id] : []), ...(b.tag_ids || [])];
    if (ids.length === 0) {
      return c.json({ error: "Provide tag_id or tag_ids to assign." }, 400);
    }

    const exists = await verifyEntityExists(entityType, entityId);
    if (!exists) return c.json({ error: `${entityType} record not found.` }, 404);

    const beforeTags = entityType === "job" ? await getEntityTags("job", entityId) : [];
    const actor = await getActorAttribution(c);
    const result = await assignTagIdsToEntity(entityType, entityId, ids, actor.username);
    if (!result.ok) {
      return c.json({ error: result.error || "Unable to assign tag." }, 400);
    }
    if (entityType === "job") {
      const beforeSet = new Set(beforeTags.map((t) => t.id));
      const added = result.tags.filter((t) => !beforeSet.has(t.id));
      if (added.length > 0) {
        await recordJobAudit({
          jobId: entityId,
          actorName: actor.username,
          actorRole: actor.actorRole,
          action: "tag_added",
          summary: `Added tag${added.length > 1 ? "s" : ""}: ${added.map((t) => t.name).join(", ")}`,
          changes: [
            {
              field: "tags",
              label: "Tags",
              before: beforeTags.map((t) => t.name).join(", ") || "None",
              after: result.tags.map((t) => t.name).join(", ") || "None",
            },
          ],
        });
      }
    }
    return c.json({ tags: result.tags }, 200);
  },
);

fsmCustomizationApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/entities/{entityType}/{entityId}/tags/{tagId}",
    request: {
      params: z.object({
        entityType: EntityTypeEnum,
        entityId: z.string().trim().min(1).max(64),
        tagId: z.string().uuid(),
      }),
    },
    responses: {
      200: { description: "Tag removed", content: json(z.any()) },
      403: { description: "action.tags.assign required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { entityType, entityId, tagId } = c.req.valid("param");
    await ensureCustomizationSchema();
    const beforeTags = entityType === "job" ? await getEntityTags("job", entityId) : [];
    await run(
      "DELETE FROM entity_tags WHERE entity_type = ? AND entity_id = ? AND tag_id = ?",
      [entityType, entityId, tagId],
    );
    const tags = await getEntityTags(entityType, entityId);
    if (entityType === "job") {
      const removed = beforeTags.find((t) => t.id === tagId);
      if (removed) {
        const actor = await getActorAttribution(c);
        await recordJobAudit({
          jobId: entityId,
          actorName: actor.username,
          actorRole: actor.actorRole,
          action: "tag_removed",
          summary: `Removed tag "${removed.name}"`,
          changes: [
            {
              field: "tags",
              label: "Tags",
              before: beforeTags.map((t) => t.name).join(", ") || "None",
              after: tags.map((t) => t.name).join(", ") || "None",
            },
          ],
        });
      }
    }
    return c.json({ ok: true, tags }, 200);
  },
);
