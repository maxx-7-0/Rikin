import { get, getRawDatabase, query, run, runInTransactionSync } from "../db.js";
import { ensureFsmMigrations } from "../fsm-extensions.js";
import { ensureSuiteMigrations, getWorkspaceSettings } from "../fsm-auth-webhooks.js";
import {
  ensureBillingPipelineSchema,
  nextPaddedInvoiceIdentifierSync,
  recalculateInvoiceTotalsSync,
} from "./billing-pipeline.js";
import { ensureCustomizationSchema } from "../fsm-customization.js";
import { ensurePartUnitsSchema, recordPartUnitEvent } from "../fsm-part-units.js";
import { parseCustomFieldsJson } from "../../shared/field-rules.js";
import { triggerCustomerSync, triggerPayerInvoiceSync } from "../services/bigcapitalSync.js";
import { emitRealtimeEvent } from "./realtime-bus.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export const WARRANTY_BILLING_ENABLED_KEY = "warranty_billing_enabled";

export type CustomerKind = "customer" | "billing_payer";
export type PayerType = "home_warranty" | "oem_warranty" | "recall" | "commercial_third_party";
export type PartsPricingMode = "retail_pricebook" | "exact_distributor_cost" | "cost_plus_percent";
export type TaxTreatment = "tax_inclusive_payout" | "tax_exempt_resale" | "standard_taxable";
export type JobBillingMode = "cod" | "home_warranty" | "oem_warranty" | "recall";
export type BillToType = "customer" | "payer";
export type InvoiceAuthStatus =
  | "pending_estimate"
  | "submitted"
  | "approved_full"
  | "approved_partial"
  | "denied"
  | "claim_submitted"
  | "paid";
export type PartBillingMode = "customer_billable" | "payer_billable" | "distributor_rma" | "no_charge";

export interface BillingPayerRecord {
  id: string;
  name: string;
  linked_customer_id: string;
  payer_type: PayerType;
  parts_pricing_mode: PartsPricingMode;
  cost_markup_percent: number;
  tax_treatment: TaxTreatment;
  default_diagnostic_fee: number;
  diagnostic_credits_toward_repair: boolean;
  allow_variable_copay_split: boolean;
  requires_pre_authorization: boolean;
  suppress_auto_customer_invoice: boolean;
  auto_apply_tags: string[];
  match_dispatch_sources: string[];
  match_when_warranty_number_present: boolean;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface BillingPayerInput {
  name: string;
  payer_type: PayerType;
  parts_pricing_mode?: PartsPricingMode;
  cost_markup_percent?: number;
  tax_treatment?: TaxTreatment;
  default_diagnostic_fee?: number;
  diagnostic_credits_toward_repair?: boolean;
  allow_variable_copay_split?: boolean;
  requires_pre_authorization?: boolean;
  suppress_auto_customer_invoice?: boolean;
  auto_apply_tags?: string[];
  match_dispatch_sources?: string[];
  match_when_warranty_number_present?: boolean;
  active?: boolean;
  email?: string;
  phone?: string;
  notes?: string;
}

export const STARTER_PAYER_PRESETS: BillingPayerInput[] = [
  {
    name: "Home Warranty (Tax-Inclusive)",
    payer_type: "home_warranty",
    parts_pricing_mode: "retail_pricebook",
    cost_markup_percent: 0,
    tax_treatment: "tax_inclusive_payout",
    default_diagnostic_fee: 100,
    diagnostic_credits_toward_repair: true,
    allow_variable_copay_split: true,
    requires_pre_authorization: true,
    suppress_auto_customer_invoice: true,
    auto_apply_tags: ["Warranty", "Home Warranty"],
    match_dispatch_sources: ["Choice Home Warranty", "AHS", "American Home Shield"],
    match_when_warranty_number_present: false,
    active: true,
  },
  {
    name: "OEM Warranty (Distributor Part Refund)",
    payer_type: "oem_warranty",
    parts_pricing_mode: "exact_distributor_cost",
    cost_markup_percent: 0,
    tax_treatment: "tax_exempt_resale",
    default_diagnostic_fee: 0,
    diagnostic_credits_toward_repair: false,
    allow_variable_copay_split: false,
    requires_pre_authorization: false,
    suppress_auto_customer_invoice: true,
    auto_apply_tags: ["Warranty", "OEM Warranty"],
    match_dispatch_sources: ["ServicePower"],
    match_when_warranty_number_present: false,
    active: true,
  },
  {
    name: "Manufacturer Recall (No-Charge)",
    payer_type: "recall",
    parts_pricing_mode: "exact_distributor_cost",
    cost_markup_percent: 0,
    tax_treatment: "tax_exempt_resale",
    default_diagnostic_fee: 0,
    diagnostic_credits_toward_repair: false,
    allow_variable_copay_split: false,
    requires_pre_authorization: false,
    suppress_auto_customer_invoice: true,
    auto_apply_tags: ["Recall"],
    match_dispatch_sources: [],
    match_when_warranty_number_present: false,
    active: true,
  },
];

let multiPayerSchemaDbRef: unknown = null;

function roundMoney(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 100) / 100;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(
      new Set(
        raw
          .map((item) => String(item ?? "").trim())
          .filter(Boolean),
      ),
    );
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed
          .map((item) => String(item ?? "").trim())
          .filter(Boolean),
      ),
    );
  } catch {
    return [];
  }
}

function hydratePayerRow(row: Record<string, unknown>): BillingPayerRecord {
  return {
    id: String(row.id),
    name: String(row.name || ""),
    linked_customer_id: String(row.linked_customer_id || ""),
    payer_type: (String(row.payer_type || "home_warranty") as PayerType),
    parts_pricing_mode: (String(row.parts_pricing_mode || "retail_pricebook") as PartsPricingMode),
    cost_markup_percent: Number(row.cost_markup_percent || 0),
    tax_treatment: (String(row.tax_treatment || "tax_inclusive_payout") as TaxTreatment),
    default_diagnostic_fee: roundMoney(Number(row.default_diagnostic_fee || 0)),
    diagnostic_credits_toward_repair: Number(row.diagnostic_credits_toward_repair || 0) === 1,
    allow_variable_copay_split: Number(row.allow_variable_copay_split || 0) === 1,
    requires_pre_authorization: Number(row.requires_pre_authorization || 0) === 1,
    suppress_auto_customer_invoice: Number(row.suppress_auto_customer_invoice ?? 1) === 1,
    auto_apply_tags: parseJsonStringArray(row.auto_apply_tags),
    match_dispatch_sources: parseJsonStringArray(row.match_dispatch_sources),
    match_when_warranty_number_present: Number(row.match_when_warranty_number_present || 0) === 1,
    active: Number(row.active ?? 1) === 1,
    created_at: String(row.created_at || ""),
    updated_at: String(row.updated_at || ""),
  };
}

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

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

function normalizeFieldToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function isWarrantyLabelOrKey(keyOrLabel: string): boolean {
  const norm = normalizeFieldToken(keyOrLabel);
  if (!norm) return false;
  if (WARRANTY_KEY_CANDIDATES.has(norm)) return true;
  if (norm === "warranty #" || norm === "warranty#" || norm === "warranty number" || norm === "warranty claim #") {
    return true;
  }
  return false;
}

function isApprovalLabelOrKey(keyOrLabel: string): boolean {
  const norm = normalizeFieldToken(keyOrLabel);
  if (!norm) return false;
  if (APPROVAL_KEY_CANDIDATES.has(norm)) return true;
  if (
    norm === "approval #" ||
    norm === "approval#" ||
    norm === "approval number" ||
    norm === "auth #" ||
    norm === "authorization #"
  ) {
    return true;
  }
  return false;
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

export function mapPayerTypeToJobBillingMode(payerType: PayerType): JobBillingMode {
  switch (payerType) {
    case "oem_warranty":
      return "oem_warranty";
    case "recall":
      return "recall";
    case "home_warranty":
    case "commercial_third_party":
    default:
      return "home_warranty";
  }
}

export function defaultPartBillingModeForJob(billingMode: string | null | undefined): PartBillingMode {
  switch ((billingMode || "cod").toLowerCase()) {
    case "home_warranty":
      return "payer_billable";
    case "oem_warranty":
      return "distributor_rma";
    case "recall":
      return "no_charge";
    case "cod":
    default:
      return "customer_billable";
  }
}

/**
 * Memoized additive migration for Multi-Payer & Split-Billing (Pass 2A).
 * Runs once per SQLite database connection; executes one-time idempotent backfill
 * for legacy `Warranty #` and `Approval #` custom fields.
 */
export async function ensureMultiPayerSchema(): Promise<void> {
  const db = getRawDatabase();
  if (multiPayerSchemaDbRef === db) return;

  await ensureFsmMigrations();
  await ensureSuiteMigrations();
  await ensureBillingPipelineSchema();
  await ensurePartUnitsSchema();
  await ensureCustomizationSchema();

  // 1. Customers: distinguish homeowners ('customer') vs corporate third-party payers ('billing_payer')
  await ensureColumn("customers", "customer_kind", "TEXT NOT NULL DEFAULT 'customer'");
  await run("CREATE INDEX IF NOT EXISTS idx_customers_kind ON customers(customer_kind, name)");

  // 2. Billing Payers catalog
  await run(`
    CREATE TABLE IF NOT EXISTS billing_payers (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      name TEXT NOT NULL,
      linked_customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
      payer_type TEXT NOT NULL DEFAULT 'home_warranty'
        CHECK(payer_type IN ('home_warranty', 'oem_warranty', 'recall', 'commercial_third_party')),
      parts_pricing_mode TEXT NOT NULL DEFAULT 'retail_pricebook'
        CHECK(parts_pricing_mode IN ('retail_pricebook', 'exact_distributor_cost', 'cost_plus_percent')),
      cost_markup_percent REAL NOT NULL DEFAULT 0,
      tax_treatment TEXT NOT NULL DEFAULT 'tax_inclusive_payout'
        CHECK(tax_treatment IN ('tax_inclusive_payout', 'tax_exempt_resale', 'standard_taxable')),
      default_diagnostic_fee REAL NOT NULL DEFAULT 0,
      diagnostic_credits_toward_repair INTEGER NOT NULL DEFAULT 0,
      allow_variable_copay_split INTEGER NOT NULL DEFAULT 0,
      requires_pre_authorization INTEGER NOT NULL DEFAULT 0,
      suppress_auto_customer_invoice INTEGER NOT NULL DEFAULT 1,
      auto_apply_tags TEXT NOT NULL DEFAULT '[]',
      match_dispatch_sources TEXT NOT NULL DEFAULT '[]',
      match_when_warranty_number_present INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_billing_payers_active ON billing_payers(active, payer_type)");
  await run("CREATE INDEX IF NOT EXISTS idx_billing_payers_linked_customer ON billing_payers(linked_customer_id)");

  // 3. Jobs: native billing mode, payer linkage, native Warranty # & Approval # columns, diagnostic split fields
  await ensureColumn("jobs", "billing_mode", "TEXT NOT NULL DEFAULT 'cod'");
  await ensureColumn("jobs", "payer_id", "TEXT REFERENCES billing_payers(id) ON DELETE SET NULL");
  await ensureColumn("jobs", "warranty_claim_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("jobs", "approval_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("jobs", "diagnostic_total_fee", "REAL NOT NULL DEFAULT 0");
  await ensureColumn("jobs", "customer_copay_amount", "REAL NOT NULL DEFAULT 0");
  await ensureColumn("jobs", "payer_diagnostic_share", "REAL NOT NULL DEFAULT 0");
  await run("CREATE INDEX IF NOT EXISTS idx_jobs_billing_mode ON jobs(billing_mode, payer_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_jobs_warranty_claim ON jobs(warranty_claim_number)");

  // 4. Invoices: native bill_to_type targeting & payer claim metadata
  await ensureColumn("invoices", "bill_to_type", "TEXT NOT NULL DEFAULT 'customer'");
  await ensureColumn("invoices", "payer_id", "TEXT REFERENCES billing_payers(id) ON DELETE SET NULL");
  await ensureColumn("invoices", "claim_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("invoices", "auth_number", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("invoices", "auth_status", "TEXT NOT NULL DEFAULT 'pending_estimate'");
  await ensureColumn("invoices", "submitted_estimate_total", "REAL NOT NULL DEFAULT 0");
  await ensureColumn("invoices", "approved_payout_amount", "REAL NOT NULL DEFAULT 0");
  await ensureColumn("invoices", "claim_notes", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("invoices", "submitted_at", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("invoices", "approved_at", "TEXT NOT NULL DEFAULT ''");
  await run("CREATE INDEX IF NOT EXISTS idx_invoices_job_bill_to ON invoices(job_id, bill_to_type, status)");
  await run("CREATE INDEX IF NOT EXISTS idx_invoices_bill_to_auth ON invoices(bill_to_type, auth_status, status)");

  // 5. Line-item billing mode on job_materials & bill_to on invoice_lines
  await ensureColumn("job_materials", "part_billing_mode", "TEXT NOT NULL DEFAULT 'customer_billable'");
  await ensureColumn("invoice_lines", "bill_to", "TEXT NOT NULL DEFAULT 'customer'");

  // 6. Master feature toggle (defaults to false / '0' for fresh workspaces)
  await run(
    "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, '0', datetime('now'))",
    [WARRANTY_BILLING_ENABLED_KEY],
  );

  // 7. One-time idempotent startup backfill for legacy Warranty # / Approval # custom fields
  const backfillDone = await get<{ value: string }>(
    "SELECT value FROM _meta WHERE key = 'warranty_fields_backfilled_v1'",
  );
  if (!backfillDone) {
    let foundWarrantyEvidence = false;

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
       WHERE (custom_fields IS NOT NULL AND custom_fields != '' AND custom_fields != '{}')
          OR COALESCE(warranty_claim_number, '') != ''
          OR COALESCE(approval_number, '') != ''`,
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
      if (nextWarranty || nextApproval) {
        foundWarrantyEvidence = true;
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

    const existingPayerCount = await get<{ n: number }>("SELECT COUNT(*) AS n FROM billing_payers");
    if ((existingPayerCount?.n ?? 0) > 0) {
      foundWarrantyEvidence = true;
    }

    if (foundWarrantyEvidence) {
      await run(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, '1', datetime('now')) ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = datetime('now')",
        [WARRANTY_BILLING_ENABLED_KEY],
      );
    }

    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('warranty_fields_backfilled_v1', '1')");
  }

  multiPayerSchemaDbRef = db;
}

export async function isWarrantyBillingEnabled(): Promise<boolean> {
  await ensureMultiPayerSchema();
  const row = await get<{ value: string }>(
    "SELECT value FROM app_settings WHERE key = ?",
    [WARRANTY_BILLING_ENABLED_KEY],
  );
  return row?.value === "1" || row?.value === "true";
}

export async function setWarrantyBillingEnabled(enabled: boolean): Promise<boolean> {
  await ensureMultiPayerSchema();
  await run(
    "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    [WARRANTY_BILLING_ENABLED_KEY, enabled ? "1" : "0"],
  );
  return enabled;
}

// ── Payer Profiles CRUD & Starter Presets ─────────────────────────────

export async function listBillingPayers(includeInactive = true): Promise<BillingPayerRecord[]> {
  await ensureMultiPayerSchema();
  const rows = await query<Record<string, unknown>>(
    includeInactive
      ? "SELECT * FROM billing_payers ORDER BY active DESC, lower(name) ASC"
      : "SELECT * FROM billing_payers WHERE active = 1 ORDER BY created_at ASC, rowid ASC",
  );
  return rows.map(hydratePayerRow);
}

export async function getBillingPayerById(payerId: string): Promise<BillingPayerRecord | null> {
  await ensureMultiPayerSchema();
  const row = await get<Record<string, unknown>>("SELECT * FROM billing_payers WHERE id = ?", [payerId]);
  return row ? hydratePayerRow(row) : null;
}

export async function createBillingPayer(input: BillingPayerInput): Promise<BillingPayerRecord> {
  await ensureMultiPayerSchema();
  const cleanName = input.name.trim().slice(0, 120);
  if (!cleanName) throw new Error("Payer name is required.");

  const created = runInTransactionSync((db) => {
    const corpCustomer = db
      .prepare(
        `INSERT INTO customers (name, email, phone, notes, customer_kind, email_opt_in, sms_opt_in)
         VALUES (?, ?, ?, ?, 'billing_payer', 0, 0)
         RETURNING id`,
      )
      .get(
        cleanName,
        (input.email || "").trim(),
        (input.phone || "").trim(),
        (input.notes || `Corporate Billing Payer (${input.payer_type})`).trim(),
      ) as { id: string };

    const row = db
      .prepare(
        `INSERT INTO billing_payers (
           name, linked_customer_id, payer_type, parts_pricing_mode, cost_markup_percent,
           tax_treatment, default_diagnostic_fee, diagnostic_credits_toward_repair,
           allow_variable_copay_split, requires_pre_authorization, suppress_auto_customer_invoice,
           auto_apply_tags, match_dispatch_sources, match_when_warranty_number_present, active
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get(
        cleanName,
        corpCustomer.id,
        input.payer_type,
        input.parts_pricing_mode || "retail_pricebook",
        roundMoney(Number(input.cost_markup_percent || 0)),
        input.tax_treatment || "tax_inclusive_payout",
        Math.max(0, roundMoney(Number(input.default_diagnostic_fee || 0))),
        input.diagnostic_credits_toward_repair ? 1 : 0,
        input.allow_variable_copay_split ? 1 : 0,
        input.requires_pre_authorization ? 1 : 0,
        input.suppress_auto_customer_invoice === false ? 0 : 1,
        JSON.stringify(parseJsonStringArray(input.auto_apply_tags || [])),
        JSON.stringify(parseJsonStringArray(input.match_dispatch_sources || [])),
        input.match_when_warranty_number_present ? 1 : 0,
        input.active === false ? 0 : 1,
      ) as Record<string, unknown>;

    return hydratePayerRow(row);
  });

  if (created.linked_customer_id) {
    triggerCustomerSync(created.linked_customer_id);
  }
  return created;
}

export async function updateBillingPayer(
  payerId: string,
  input: Partial<BillingPayerInput>,
): Promise<BillingPayerRecord | null> {
  await ensureMultiPayerSchema();
  const existing = await getBillingPayerById(payerId);
  if (!existing) return null;

  const updated = runInTransactionSync((db) => {
    const nextName = input.name !== undefined ? input.name.trim().slice(0, 120) : existing.name;
    if (!nextName) throw new Error("Payer name cannot be empty.");

    db.prepare(
      `UPDATE billing_payers
       SET name = ?,
           payer_type = ?,
           parts_pricing_mode = ?,
           cost_markup_percent = ?,
           tax_treatment = ?,
           default_diagnostic_fee = ?,
           diagnostic_credits_toward_repair = ?,
           allow_variable_copay_split = ?,
           requires_pre_authorization = ?,
           suppress_auto_customer_invoice = ?,
           auto_apply_tags = ?,
           match_dispatch_sources = ?,
           match_when_warranty_number_present = ?,
           active = ?,
           updated_at = datetime('now')
       WHERE id = ?`,
    ).run(
      nextName,
      input.payer_type ?? existing.payer_type,
      input.parts_pricing_mode ?? existing.parts_pricing_mode,
      input.cost_markup_percent !== undefined ? roundMoney(Number(input.cost_markup_percent)) : existing.cost_markup_percent,
      input.tax_treatment ?? existing.tax_treatment,
      input.default_diagnostic_fee !== undefined
        ? Math.max(0, roundMoney(Number(input.default_diagnostic_fee)))
        : existing.default_diagnostic_fee,
      (input.diagnostic_credits_toward_repair ?? existing.diagnostic_credits_toward_repair) ? 1 : 0,
      (input.allow_variable_copay_split ?? existing.allow_variable_copay_split) ? 1 : 0,
      (input.requires_pre_authorization ?? existing.requires_pre_authorization) ? 1 : 0,
      (input.suppress_auto_customer_invoice ?? existing.suppress_auto_customer_invoice) ? 1 : 0,
      JSON.stringify(parseJsonStringArray(input.auto_apply_tags ?? existing.auto_apply_tags)),
      JSON.stringify(parseJsonStringArray(input.match_dispatch_sources ?? existing.match_dispatch_sources)),
      (input.match_when_warranty_number_present ?? existing.match_when_warranty_number_present) ? 1 : 0,
      (input.active ?? existing.active) ? 1 : 0,
      payerId,
    );

    if (nextName !== existing.name || input.email !== undefined || input.phone !== undefined) {
      db.prepare(
        `UPDATE customers
         SET name = ?,
             email = COALESCE(?, email),
             phone = COALESCE(?, phone)
         WHERE id = ?`,
      ).run(
        nextName,
        input.email !== undefined ? input.email.trim() : null,
        input.phone !== undefined ? input.phone.trim() : null,
        existing.linked_customer_id,
      );
    }

    const row = db.prepare("SELECT * FROM billing_payers WHERE id = ?").get(payerId) as Record<string, unknown>;
    return hydratePayerRow(row);
  });

  if (updated.linked_customer_id) {
    triggerCustomerSync(updated.linked_customer_id);
  }
  return updated;
}

export async function deleteOrDeactivateBillingPayer(
  payerId: string,
): Promise<{ ok: boolean; action: "deleted" | "deactivated"; payer?: BillingPayerRecord } | null> {
  await ensureMultiPayerSchema();
  const existing = await getBillingPayerById(payerId);
  if (!existing) return null;

  const usage = await get<{ jobs_cnt: number; inv_cnt: number }>(
    `SELECT
       (SELECT COUNT(*) FROM jobs WHERE payer_id = ?) AS jobs_cnt,
       (SELECT COUNT(*) FROM invoices WHERE payer_id = ? OR customer_id = ?) AS inv_cnt`,
    [payerId, payerId, existing.linked_customer_id],
  );

  if ((usage?.jobs_cnt ?? 0) > 0 || (usage?.inv_cnt ?? 0) > 0) {
    const deactivated = await updateBillingPayer(payerId, { active: false });
    return { ok: true, action: "deactivated", payer: deactivated ?? undefined };
  }

  runInTransactionSync((db) => {
    db.prepare("DELETE FROM billing_payers WHERE id = ?").run(payerId);
    db.prepare("DELETE FROM customers WHERE id = ? AND customer_kind = 'billing_payer'").run(existing.linked_customer_id);
  });
  return { ok: true, action: "deleted" };
}

/**
 * Append-only idempotent starter presets seeder.
 * Adds any missing preset by case-insensitive name without overwriting existing user payers.
 */
export async function seedStarterPayerPresets(): Promise<{
  created: BillingPayerRecord[];
  skipped: string[];
  payers: BillingPayerRecord[];
}> {
  await ensureMultiPayerSchema();
  const existing = await listBillingPayers(true);
  const existingNames = new Set(existing.map((p) => p.name.trim().toLowerCase()));
  const created: BillingPayerRecord[] = [];
  const skipped: string[] = [];

  for (const preset of STARTER_PAYER_PRESETS) {
    if (existingNames.has(preset.name.trim().toLowerCase())) {
      skipped.push(preset.name);
      continue;
    }
    const record = await createBillingPayer(preset);
    created.push(record);
    existingNames.add(record.name.trim().toLowerCase());
  }

  const payers = await listBillingPayers(true);
  return { created, skipped, payers };
}

// ── Idempotent Tag Attachment Helper ──────────────────────────────────

export async function ensureAndAttachJobTags(
  jobId: string,
  tagNames: string[],
  actorName = "System",
): Promise<string[]> {
  await ensureCustomizationSchema();
  const attached: string[] = [];
  for (const rawName of tagNames) {
    const clean = rawName.trim().slice(0, 64);
    if (!clean) continue;

    let tagRow = await get<{ id: string; name: string }>(
      "SELECT id, name FROM tags WHERE lower(name) = lower(?) LIMIT 1",
      [clean],
    );
    if (!tagRow) {
      const lower = clean.toLowerCase();
      const color = lower.includes("recall")
        ? "#dc2626"
        : lower.includes("oem")
          ? "#0284c7"
          : "#7c3aed";
      tagRow = await get<{ id: string; name: string }>(
        `INSERT INTO tags (name, color, is_active, created_by_username)
         VALUES (?, ?, 1, ?)
         RETURNING id, name`,
        [clean, color, actorName || "system"],
      );
    }
    if (tagRow) {
      await run(
        `INSERT OR IGNORE INTO entity_tags (tag_id, entity_type, entity_id, assigned_by_username)
         VALUES (?, 'job', ?, ?)`,
        [tagRow.id, jobId, actorName || "system"],
      );
      attached.push(tagRow.name);
    }
  }
  return attached;
}

// ── Auto-Trigger Matching Engine (Dispatch Source First, Warranty # Second) ──

export async function matchActivePayerForJob(params: {
  dispatchSource?: string | null;
  warrantyClaimNumber?: string | null;
}): Promise<{ payer: BillingPayerRecord; matchedBy: "dispatch_source" | "warranty_number" } | null> {
  await ensureMultiPayerSchema();
  const activePayers = await listBillingPayers(false);
  if (activePayers.length === 0) return null;

  const cleanSource = (params.dispatchSource || "").trim().toLowerCase();
  const cleanWarranty = (params.warrantyClaimNumber || "").trim();

  // Priority 1: Match dispatch_source first (confirmed user preference)
  if (cleanSource) {
    for (const payer of activePayers) {
      if (payer.match_dispatch_sources.some((src) => src.trim().toLowerCase() === cleanSource)) {
        return { payer, matchedBy: "dispatch_source" };
      }
    }
  }

  // Priority 2: Fallback to match_when_warranty_number_present
  if (cleanWarranty) {
    for (const payer of activePayers) {
      if (payer.match_when_warranty_number_present) {
        return { payer, matchedBy: "warranty_number" };
      }
    }
  }

  return null;
}

export async function applyAutoTriggerPayerForJob(params: {
  jobId: string;
  dispatchSource?: string | null;
  warrantyClaimNumber?: string | null;
  approvalNumber?: string | null;
  explicitBillingMode?: JobBillingMode | null;
  explicitPayerId?: string | null;
  actorName?: string;
}): Promise<{
  enabled: boolean;
  matched: boolean;
  matched_by: "explicit" | "dispatch_source" | "warranty_number" | null;
  billing_mode: JobBillingMode;
  payer: BillingPayerRecord | null;
  tags_applied: string[];
}> {
  await ensureMultiPayerSchema();
  const enabled = await isWarrantyBillingEnabled();
  if (!enabled) {
    return {
      enabled: false,
      matched: false,
      matched_by: null,
      billing_mode: "cod",
      payer: null,
      tags_applied: [],
    };
  }

  let matchedPayer: BillingPayerRecord | null = null;
  let matchedBy: "explicit" | "dispatch_source" | "warranty_number" | null = null;
  let resolvedMode: JobBillingMode = params.explicitBillingMode || "cod";

  if (params.explicitPayerId) {
    const explicit = await getBillingPayerById(params.explicitPayerId);
    if (explicit) {
      matchedPayer = explicit;
      matchedBy = "explicit";
      if (!params.explicitBillingMode || params.explicitBillingMode === "cod") {
        resolvedMode = mapPayerTypeToJobBillingMode(explicit.payer_type);
      }
    }
  } else if (!params.explicitBillingMode || params.explicitBillingMode === "cod") {
    const autoMatch = await matchActivePayerForJob({
      dispatchSource: params.dispatchSource,
      warrantyClaimNumber: params.warrantyClaimNumber,
    });
    if (autoMatch) {
      matchedPayer = autoMatch.payer;
      matchedBy = autoMatch.matchedBy;
      resolvedMode = mapPayerTypeToJobBillingMode(autoMatch.payer.payer_type);
    }
  }

  if (!matchedPayer && resolvedMode === "cod") {
    return {
      enabled: true,
      matched: false,
      matched_by: null,
      billing_mode: "cod",
      payer: null,
      tags_applied: [],
    };
  }

  const defaultDiag = matchedPayer ? Math.max(0, roundMoney(matchedPayer.default_diagnostic_fee)) : 0;
  await run(
    `UPDATE jobs
     SET billing_mode = ?,
         payer_id = COALESCE(?, payer_id),
         diagnostic_total_fee = CASE WHEN COALESCE(diagnostic_total_fee, 0) = 0 AND ? > 0 THEN ? ELSE diagnostic_total_fee END,
         warranty_claim_number = CASE WHEN COALESCE(warranty_claim_number, '') = '' AND ? != '' THEN ? ELSE warranty_claim_number END,
         approval_number = CASE WHEN COALESCE(approval_number, '') = '' AND ? != '' THEN ? ELSE approval_number END,
         updated_at = datetime('now')
     WHERE id = ?`,
    [
      resolvedMode,
      matchedPayer?.id ?? null,
      defaultDiag,
      defaultDiag,
      (params.warrantyClaimNumber || "").trim(),
      (params.warrantyClaimNumber || "").trim(),
      (params.approvalNumber || "").trim(),
      (params.approvalNumber || "").trim(),
      params.jobId,
    ],
  );

  const tagsApplied =
    matchedPayer && matchedPayer.auto_apply_tags.length > 0
      ? await ensureAndAttachJobTags(params.jobId, matchedPayer.auto_apply_tags, params.actorName || "Payer Auto-Trigger")
      : [];

  return {
    enabled: true,
    matched: Boolean(matchedPayer),
    matched_by: matchedBy,
    billing_mode: resolvedMode,
    payer: matchedPayer,
    tags_applied: tagsApplied,
  };
}

// ── OEM Auto-RMA Hook (Idempotent Warranty Refund staging on part_units) ──

export async function maybeStageOemAutoRmaForPartUnit(params: {
  partUnitId: string;
  jobId: string;
  partBillingMode?: PartBillingMode | null;
  actorName?: string;
}): Promise<{ staged: boolean; already_staged?: boolean; reason?: string }> {
  await ensureMultiPayerSchema();
  if (!(await isWarrantyBillingEnabled())) {
    return { staged: false, reason: "warranty_billing_disabled" };
  }

  const job = await get<{ id: string; identifier: string; billing_mode: string }>(
    "SELECT id, identifier, COALESCE(billing_mode, 'cod') AS billing_mode FROM jobs WHERE id = ?",
    [params.jobId],
  );
  if (!job || job.billing_mode !== "oem_warranty") {
    return { staged: false, reason: "not_oem_warranty" };
  }

  let effectiveMode = params.partBillingMode ?? null;
  if (!effectiveMode) {
    const jm = await get<{ part_billing_mode: string }>(
      `SELECT COALESCE(part_billing_mode, 'distributor_rma') AS part_billing_mode
       FROM job_materials
       WHERE job_id = ? AND part_unit_id = ?
       ORDER BY rowid DESC
       LIMIT 1`,
      [params.jobId, params.partUnitId],
    );
    effectiveMode = (jm?.part_billing_mode as PartBillingMode) || "distributor_rma";
  }

  if (effectiveMode !== "distributor_rma") {
    return { staged: false, reason: "not_distributor_rma" };
  }

  const unit = await get<{
    id: string;
    unit_code: string;
    part_number: string;
    status: string;
    unit_cost: number;
    distributor_name: string;
    distributor_invoice_number: string;
    attachment_id: string | null;
    rma_reason: string;
    rma_requested_at: string;
    rma_credit_amount: number;
    location_id: string | null;
  }>(
    `SELECT id, unit_code, part_number, status, COALESCE(unit_cost, 0) AS unit_cost,
            COALESCE(distributor_name, '') AS distributor_name,
            COALESCE(distributor_invoice_number, '') AS distributor_invoice_number,
            attachment_id,
            COALESCE(rma_reason, '') AS rma_reason,
            COALESCE(rma_requested_at, '') AS rma_requested_at,
            COALESCE(rma_credit_amount, 0) AS rma_credit_amount,
            location_id
     FROM part_units
     WHERE id = ?`,
    [params.partUnitId],
  );
  if (!unit) return { staged: false, reason: "unit_not_found" };

  // Strict idempotency guard: never duplicate or overwrite an already-staged RMA
  if (
    ["rma_pending", "rma_returned", "rma_credited"].includes(unit.status) ||
    (unit.rma_requested_at && unit.rma_reason.toLowerCase() === "warranty refund")
  ) {
    return { staged: false, already_staged: true, reason: "already_staged" };
  }

  const creditAmount = roundMoney(Number(unit.unit_cost || 0));
  await run(
    `UPDATE part_units
     SET status = 'rma_pending',
         rma_reason = 'Warranty Refund',
         rma_credit_amount = CASE WHEN COALESCE(rma_credit_amount, 0) > 0 THEN rma_credit_amount ELSE ? END,
         rma_requested_at = CASE WHEN COALESCE(rma_requested_at, '') = '' THEN datetime('now') ELSE rma_requested_at END,
         updated_at = datetime('now')
     WHERE id = ?`,
    [creditAmount, unit.id],
  );

  await recordPartUnitEvent({
    partUnitId: unit.id,
    eventType: "rma_requested",
    actorName: params.actorName || "OEM Auto-RMA",
    locationId: unit.location_id,
    jobId: job.id,
    summary: `Auto-staged OEM Warranty Refund RMA for ${unit.unit_code} on ${job.identifier}`,
    details: `${unit.part_number} · Distributor: ${unit.distributor_name || "Unassigned"} · Invoice: ${unit.distributor_invoice_number || "N/A"} · Cost: $${creditAmount.toFixed(2)}`,
  });

  return { staged: true };
}

// ── Payer Invoice Tax & Pricing Helpers ───────────────────────────────

export function resolvePayerInvoiceTaxRate(payer: BillingPayerRecord | null, workspaceTaxRate: number): number {
  if (!payer) return 0;
  if (payer.tax_treatment === "tax_inclusive_payout" || payer.tax_treatment === "tax_exempt_resale") {
    return 0;
  }
  return workspaceTaxRate;
}

export function computeContractorTaxHint(
  payer: BillingPayerRecord | null,
  payoutAmount: number,
  workspaceTaxRate: number,
): {
  applicable: boolean;
  workspace_tax_rate: number;
  estimated_implied_tax: number;
  note: string;
} | null {
  if (!payer || payer.tax_treatment !== "tax_inclusive_payout") return null;
  const safeAmount = Math.max(0, roundMoney(payoutAmount));
  const rate = Math.max(0, Number(workspaceTaxRate || 0));
  const impliedTax = rate > 0 ? roundMoney(safeAmount - safeAmount / (1 + rate / 100)) : 0;
  return {
    applicable: true,
    workspace_tax_rate: rate,
    estimated_implied_tax: impliedTax,
    note: `Tax-inclusive payout ($0.00 tax billed to payer). Implied contractor sales tax at ${rate}% is approx. $${impliedTax.toFixed(2)}.`,
  };
}

export function computePayerPartUnitPrice(
  payer: BillingPayerRecord | null,
  unitCost: number,
  retailPrice: number,
): number {
  const safeCost = Math.max(0, roundMoney(unitCost));
  const safeRetail = Math.max(0, roundMoney(retailPrice > 0 ? retailPrice : safeCost));
  if (!payer) return safeRetail;
  switch (payer.parts_pricing_mode) {
    case "exact_distributor_cost":
      return safeCost;
    case "cost_plus_percent":
      return roundMoney(safeCost * (1 + Math.max(0, Number(payer.cost_markup_percent || 0)) / 100));
    case "retail_pricebook":
    default:
      return safeRetail;
  }
}

export function isInvoiceEligibleForBigcapitalSync(inv: {
  bill_to_type?: string | null;
  status: string;
  auth_status?: string | null;
}): boolean {
  const billTo = (inv.bill_to_type || "customer").toLowerCase();
  if (billTo === "payer") {
    if (inv.status === "draft" || inv.status === "cancelled") return false;
    const auth = (inv.auth_status || "pending_estimate").toLowerCase();
    if (["pending_estimate", "submitted", "approved_full", "approved_partial", "denied"].includes(auth)) {
      return false;
    }
    return inv.status === "sent" || inv.status === "partial" || inv.status === "overdue" || inv.status === "paid";
  }
  return inv.status === "paid";
}

// ── Home Warranty Diagnostic Split ────────────────────────────────────

export async function runDiagnosticSplitForJob(params: {
  jobId: string;
  diagnosticTotalFee?: number;
  customerCopayAmount: number;
  payerId?: string | null;
  warrantyClaimNumber?: string;
  approvalNumber?: string;
  actorName?: string;
}): Promise<
  | {
      ok: true;
      job_id: string;
      diagnostic_total_fee: number;
      customer_copay_amount: number;
      payer_diagnostic_share: number;
      customer_invoice: Record<string, unknown> | null;
      payer_invoice: Record<string, unknown> | null;
      estimated_contractor_tax_hint: ReturnType<typeof computeContractorTaxHint>;
    }
  | { error: string; status: 400 | 404 | 409 }
> {
  await ensureMultiPayerSchema();
  if (!(await isWarrantyBillingEnabled())) {
    return {
      error: "Warranty & third-party payer billing is disabled in workspace settings.",
      status: 409,
    };
  }

  const job = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    billing_mode: string;
    payer_id: string | null;
    diagnostic_total_fee: number;
    warranty_claim_number: string;
    approval_number: string;
  }>(
    `SELECT id, identifier, customer_id, COALESCE(billing_mode, 'cod') AS billing_mode,
            payer_id, COALESCE(diagnostic_total_fee, 0) AS diagnostic_total_fee,
            COALESCE(warranty_claim_number, '') AS warranty_claim_number,
            COALESCE(approval_number, '') AS approval_number
     FROM jobs WHERE id = ?`,
    [params.jobId],
  );
  if (!job) return { error: "Job not found.", status: 404 };

  const resolvedPayerId = params.payerId || job.payer_id;
  if (!resolvedPayerId) {
    return { error: "A billing payer profile must be linked to this job before splitting diagnostic fees.", status: 400 };
  }
  const payer = await getBillingPayerById(resolvedPayerId);
  if (!payer) return { error: "Linked billing payer profile not found.", status: 404 };

  const diagTotal = roundMoney(
    params.diagnosticTotalFee !== undefined
      ? Number(params.diagnosticTotalFee)
      : Number(job.diagnostic_total_fee || payer.default_diagnostic_fee || 0),
  );
  if (!Number.isFinite(diagTotal) || diagTotal < 0) {
    return { error: "Diagnostic total fee must be zero or greater.", status: 400 };
  }

  const copay = roundMoney(Number(params.customerCopayAmount));
  if (!Number.isFinite(copay) || copay < 0 || copay > diagTotal) {
    return {
      error: `Customer copay ($${copay.toFixed(2)}) must be between $0.00 and the diagnostic total fee ($${diagTotal.toFixed(2)}).`,
      status: 400,
    };
  }

  const payerShare = Math.max(0, roundMoney(diagTotal - copay));
  const claimNum = (params.warrantyClaimNumber ?? job.warranty_claim_number ?? "").trim();
  const authNum = (params.approvalNumber ?? job.approval_number ?? "").trim();
  const ws = await getWorkspaceSettings();
  const dueDate = new Date(Date.now() + ws.default_payment_terms_days * 86400000).toISOString().split("T")[0];
  const payerTaxRate = resolvePayerInvoiceTaxRate(payer, ws.default_tax_rate);
  const customerLaborTaxable = ws.tax_labor_default ? 1 : 0;

  const txResult = runInTransactionSync((db) => {
    const nextBillingMode =
      job.billing_mode === "cod" ? mapPayerTypeToJobBillingMode(payer.payer_type) : job.billing_mode;

    db.prepare(
      `UPDATE jobs
       SET billing_mode = ?,
           payer_id = ?,
           diagnostic_total_fee = ?,
           customer_copay_amount = ?,
           payer_diagnostic_share = ?,
           warranty_claim_number = ?,
           approval_number = ?,
           updated_at = datetime('now')
       WHERE id = ?`,
    ).run(nextBillingMode, payer.id, diagTotal, copay, payerShare, claimNum, authNum, job.id);

    // 1. Customer Copay Invoice (bill_to_type = 'customer') when copay > 0
    let customerInvoiceId: string | null = null;
    if (copay > 0) {
      const existingCustInv = db
        .prepare(
          `SELECT id, status FROM invoices
           WHERE job_id = ?
             AND COALESCE(bill_to_type, 'customer') = 'customer'
             AND status NOT IN ('cancelled', 'paid')
           ORDER BY created_at ASC, rowid ASC
           LIMIT 1`,
        )
        .get(job.id) as { id: string; status: string } | undefined;

      if (existingCustInv && existingCustInv.status === "draft") {
        customerInvoiceId = existingCustInv.id;
        const existingDiagLine = db
          .prepare(
            `SELECT id FROM invoice_lines
             WHERE invoice_id = ? AND source_type = 'diagnostic_copay'
             LIMIT 1`,
          )
          .get(customerInvoiceId) as { id: string } | undefined;

        if (existingDiagLine) {
          db.prepare(
            `UPDATE invoice_lines
             SET description = ?, quantity = 1, unit_price = ?, total = ?, is_taxable = ?, bill_to = 'customer'
             WHERE id = ?`,
          ).run(`Diagnostic Trade Call / Copay (${payer.name})`, copay, copay, customerLaborTaxable, existingDiagLine.id);
        } else {
          db.prepare(
            `INSERT INTO invoice_lines
               (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
             VALUES (?, ?, 1, ?, ?, 'diagnostic_copay', 0, ?, 'customer')`,
          ).run(customerInvoiceId, `Diagnostic Trade Call / Copay (${payer.name})`, copay, copay, customerLaborTaxable);
        }
        recalculateInvoiceTotalsSync(db, customerInvoiceId);
      } else if (!existingCustInv) {
        const custIdent = nextPaddedInvoiceIdentifierSync(db);
        const createdCust = db
          .prepare(
            `INSERT INTO invoices (
               identifier, customer_id, job_id, bill_to_type, payer_id,
               status, subtotal, tax_rate, tax_amount, total, notes, due_date
             ) VALUES (?, ?, ?, 'customer', NULL, 'sent', ?, ?, 0, ?, ?, ?)
             RETURNING id`,
          )
          .get(
            custIdent,
            job.customer_id,
            job.id,
            copay,
            ws.default_tax_rate,
            copay,
            `Visit 1 Diagnostic Copay for ${job.identifier}`,
            dueDate,
          ) as { id: string };
        customerInvoiceId = createdCust.id;
        db.prepare(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
           VALUES (?, ?, 1, ?, ?, 'diagnostic_copay', 0, ?, 'customer')`,
        ).run(customerInvoiceId, `Diagnostic Trade Call / Copay (${payer.name})`, copay, copay, customerLaborTaxable);
        recalculateInvoiceTotalsSync(db, customerInvoiceId);
      } else {
        customerInvoiceId = existingCustInv.id;
      }
    }

    // 2. Draft Payer Invoice (bill_to_type = 'payer') targeting payer.linked_customer_id
    const existingPayerDraft = db
      .prepare(
        `SELECT id FROM invoices
         WHERE job_id = ?
           AND bill_to_type = 'payer'
           AND status = 'draft'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(job.id) as { id: string } | undefined;

    let payerInvoiceId: string;
    if (existingPayerDraft) {
      payerInvoiceId = existingPayerDraft.id;
      db.prepare(
        `UPDATE invoices
         SET customer_id = ?, payer_id = ?, claim_number = ?, auth_number = ?, tax_rate = ?, updated_at = datetime('now')
         WHERE id = ?`,
      ).run(payer.linked_customer_id, payer.id, claimNum, authNum, payerTaxRate, payerInvoiceId);
    } else {
      const payerIdent = nextPaddedInvoiceIdentifierSync(db);
      const createdPayer = db
        .prepare(
          `INSERT INTO invoices (
             identifier, customer_id, job_id, bill_to_type, payer_id,
             claim_number, auth_number, auth_status,
             status, subtotal, tax_rate, tax_amount, total, notes, due_date
           ) VALUES (?, ?, ?, 'payer', ?, ?, ?, 'pending_estimate', 'draft', 0, ?, 0, 0, ?, ?)
           RETURNING id`,
        )
        .get(
          payerIdent,
          payer.linked_customer_id,
          job.id,
          payer.id,
          claimNum,
          authNum,
          payerTaxRate,
          `Payer Claim Draft (${payer.name}) — ${job.identifier}`,
          dueDate,
        ) as { id: string };
      payerInvoiceId = createdPayer.id;
    }

    const existingPayerDiagLine = db
      .prepare(
        `SELECT id FROM invoice_lines
         WHERE invoice_id = ? AND source_type = 'payer_diagnostic_share'
         LIMIT 1`,
      )
      .get(payerInvoiceId) as { id: string } | undefined;

    const payerTaxableFlag = payerTaxRate > 0 ? 1 : 0;
    if (payerShare > 0) {
      if (existingPayerDiagLine) {
        db.prepare(
          `UPDATE invoice_lines
           SET description = ?, quantity = 1, unit_price = ?, total = ?, is_taxable = ?, bill_to = 'payer'
           WHERE id = ?`,
        ).run(
          `Diagnostic Fee — Payer Share (Total $${diagTotal.toFixed(2)} less $${copay.toFixed(2)} Copay)`,
          payerShare,
          payerShare,
          payerTaxableFlag,
          existingPayerDiagLine.id,
        );
      } else {
        db.prepare(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
           VALUES (?, ?, 1, ?, ?, 'payer_diagnostic_share', 0, ?, 'payer')`,
        ).run(
          payerInvoiceId,
          `Diagnostic Fee — Payer Share (Total $${diagTotal.toFixed(2)} less $${copay.toFixed(2)} Copay)`,
          payerShare,
          payerShare,
          payerTaxableFlag,
        );
      }
    } else if (existingPayerDiagLine) {
      db.prepare("DELETE FROM invoice_lines WHERE id = ?").run(existingPayerDiagLine.id);
    }

    recalculateInvoiceTotalsSync(db, payerInvoiceId);

    const customerInv = customerInvoiceId
      ? (db.prepare("SELECT * FROM invoices WHERE id = ?").get(customerInvoiceId) as Record<string, unknown>)
      : null;
    const payerInv = db.prepare("SELECT * FROM invoices WHERE id = ?").get(payerInvoiceId) as Record<string, unknown>;
    const customerLines = customerInvoiceId
      ? (db.prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC").all(customerInvoiceId) as Record<string, unknown>[])
      : [];
    const payerLines = db
      .prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC")
      .all(payerInvoiceId) as Record<string, unknown>[];

    return {
      customer_invoice: customerInv ? ({ ...customerInv, lines: customerLines } as Record<string, unknown>) : null,
      payer_invoice: payerInv ? ({ ...payerInv, lines: payerLines } as Record<string, unknown>) : null,
    };
  });

  void emitRealtimeEvent({ type: "ticket.updated", id: job.id });

  const payerTotal = Number((txResult.payer_invoice as Record<string, unknown> | null)?.total || 0);
  return {
    ok: true,
    job_id: job.id,
    diagnostic_total_fee: diagTotal,
    customer_copay_amount: copay,
    payer_diagnostic_share: payerShare,
    customer_invoice: txResult.customer_invoice,
    payer_invoice: txResult.payer_invoice,
    estimated_contractor_tax_hint: computeContractorTaxHint(payer, payerTotal, ws.default_tax_rate),
  };
}

// ── Payer Authorization, Partial Cap, Submit Claim & Convert to COD ───

export type PayerAuthAction = "submit" | "approve_full" | "approve_partial" | "submit_claim" | "convert_to_cod";

export async function runPayerAuthTransition(params: {
  jobId: string;
  action: PayerAuthAction;
  payerInvoiceId?: string | null;
  coveredTotal?: number;
  approvedPayoutAmount?: number;
  authNumber?: string | null;
  claimNumber?: string | null;
  claimNotes?: string | null;
  billOvercapToCustomer?: boolean;
  applyCopayCredit?: boolean;
  actorName?: string;
}): Promise<
  | {
      ok: true;
      action: PayerAuthAction;
      job_id: string;
      billing_mode: JobBillingMode;
      payer_invoice: Record<string, unknown> | null;
      customer_invoice: Record<string, unknown> | null;
      overcap_amount: number;
      credited_copay: number;
      estimated_contractor_tax_hint: ReturnType<typeof computeContractorTaxHint>;
    }
  | { error: string; status: 400 | 404 | 409 }
> {
  await ensureMultiPayerSchema();
  if (!(await isWarrantyBillingEnabled())) {
    return {
      error: "Warranty & third-party payer billing is disabled in workspace settings.",
      status: 409,
    };
  }

  const job = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    billing_mode: string;
    payer_id: string | null;
    price: number;
    diagnostic_total_fee: number;
    customer_copay_amount: number;
    payer_diagnostic_share: number;
    warranty_claim_number: string;
    approval_number: string;
  }>(
    `SELECT id, identifier, customer_id, COALESCE(billing_mode, 'cod') AS billing_mode,
            payer_id, COALESCE(price, 0) AS price,
            COALESCE(diagnostic_total_fee, 0) AS diagnostic_total_fee,
            COALESCE(customer_copay_amount, 0) AS customer_copay_amount,
            COALESCE(payer_diagnostic_share, 0) AS payer_diagnostic_share,
            COALESCE(warranty_claim_number, '') AS warranty_claim_number,
            COALESCE(approval_number, '') AS approval_number
     FROM jobs WHERE id = ?`,
    [params.jobId],
  );
  if (!job) return { error: "Job not found.", status: 404 };

  const payer = job.payer_id ? await getBillingPayerById(job.payer_id) : null;
  const ws = await getWorkspaceSettings();
  const dueDate = new Date(Date.now() + ws.default_payment_terms_days * 86400000).toISOString().split("T")[0];
  const payerTaxRate = resolvePayerInvoiceTaxRate(payer, ws.default_tax_rate);
  const customerPartsTaxable = ws.tax_parts_default ? 1 : 0;
  const customerLaborTaxable = ws.tax_labor_default ? 1 : 0;

  let shouldTriggerBigcapitalPayerSyncId: string | null = null;

  const txResult = runInTransactionSync((db) => {
    // Resolve or create the payer invoice for this job
    let payerInv = params.payerInvoiceId
      ? (db
          .prepare("SELECT * FROM invoices WHERE id = ? AND job_id = ? AND bill_to_type = 'payer'")
          .get(params.payerInvoiceId, job.id) as Record<string, unknown> | undefined)
      : (db
          .prepare(
            `SELECT * FROM invoices
             WHERE job_id = ? AND bill_to_type = 'payer' AND status != 'cancelled'
             ORDER BY CASE WHEN status = 'draft' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(job.id) as Record<string, unknown> | undefined);

    if (!payerInv && params.action !== "convert_to_cod") {
      if (!payer) {
        return { error: "No billing payer profile is linked to this job.", status: 400 as const };
      }
      const ident = nextPaddedInvoiceIdentifierSync(db);
      const claimNum = (params.claimNumber ?? job.warranty_claim_number ?? "").trim();
      const authNum = (params.authNumber ?? job.approval_number ?? "").trim();
      payerInv = db
        .prepare(
          `INSERT INTO invoices (
             identifier, customer_id, job_id, bill_to_type, payer_id,
             claim_number, auth_number, auth_status,
             status, subtotal, tax_rate, tax_amount, total, notes, due_date
           ) VALUES (?, ?, ?, 'payer', ?, ?, ?, 'pending_estimate', 'draft', 0, ?, 0, 0, ?, ?)
           RETURNING *`,
        )
        .get(
          ident,
          payer.linked_customer_id,
          job.id,
          payer.id,
          claimNum,
          authNum,
          payerTaxRate,
          `Payer Claim (${payer.name}) — ${job.identifier}`,
          dueDate,
        ) as Record<string, unknown>;
    }

    const claimNum = (params.claimNumber ?? (payerInv?.claim_number as string) ?? job.warranty_claim_number ?? "").trim();
    const incomingAuthNum =
      params.authNumber !== undefined
        ? String(params.authNumber ?? "").trim()
        : String(payerInv?.auth_number || job.approval_number || "").trim();
    const notesText = params.claimNotes !== undefined ? String(params.claimNotes ?? "").trim() : String(payerInv?.claim_notes || "");

    // Compute covered total from payer invoice lines (excluding prior cap adjustments) or explicit coveredTotal
    const payerLinesBefore = payerInv
      ? (db
          .prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC")
          .all(String(payerInv.id)) as Array<Record<string, unknown>>)
      : [];

    const existingLinesSubtotal = roundMoney(
      payerLinesBefore
        .filter((l) => String(l.source_type || "") !== "payer_cap_adjustment")
        .reduce((sum, l) => sum + Number(l.total || 0), 0),
    );
    const coveredTotal =
      params.coveredTotal !== undefined && Number.isFinite(Number(params.coveredTotal))
        ? Math.max(0, roundMoney(Number(params.coveredTotal)))
        : existingLinesSubtotal > 0
          ? existingLinesSubtotal
          : roundMoney(Number(payerInv?.submitted_estimate_total || payerInv?.total || job.price || 0));

    const hasSplitDiagnosticLine = payerLinesBefore.some(
      (l) => String(l.source_type || "") === "payer_diagnostic_share",
    );
    const creditedCopay =
      !hasSplitDiagnosticLine &&
      payer?.diagnostic_credits_toward_repair &&
      Number(job.customer_copay_amount || 0) > 0
        ? roundMoney(Number(job.customer_copay_amount || 0))
        : 0;

    // ── Action 1: submit ────────────────────────────────────────────────
    if (params.action === "submit") {
      const invId = String(payerInv!.id);
      if (coveredTotal > 0 && payerLinesBefore.length === 0) {
        db.prepare(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
           VALUES (?, ?, 1, ?, ?, 'payer_covered_estimate', 0, ?, 'payer')`,
        ).run(invId, `Covered Repair Estimate — ${job.identifier}`, coveredTotal, coveredTotal, payerTaxRate > 0 ? 1 : 0);
      }
      db.prepare(
        `UPDATE invoices
         SET auth_status = 'submitted',
             claim_number = ?,
             auth_number = ?,
             submitted_estimate_total = ?,
             claim_notes = ?,
             submitted_at = datetime('now'),
             tax_rate = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(claimNum, incomingAuthNum, coveredTotal, notesText, payerTaxRate, invId);
      recalculateInvoiceTotalsSync(db, invId);

      if (claimNum || incomingAuthNum) {
        db.prepare(
          `UPDATE jobs
           SET warranty_claim_number = CASE WHEN ? != '' THEN ? ELSE warranty_claim_number END,
               approval_number = CASE WHEN ? != '' THEN ? ELSE approval_number END,
               updated_at = datetime('now')
           WHERE id = ?`,
        ).run(claimNum, claimNum, incomingAuthNum, incomingAuthNum, job.id);
      }

      const refreshedPayer = db.prepare("SELECT * FROM invoices WHERE id = ?").get(invId) as Record<string, unknown>;
      const refreshedLines = db.prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC").all(invId) as Record<string, unknown>[];
      return {
        ok: true as const,
        billing_mode: job.billing_mode as JobBillingMode,
        payer_invoice: { ...refreshedPayer, lines: refreshedLines },
        customer_invoice: null,
        overcap_amount: 0,
        credited_copay: creditedCopay,
      };
    }

    // ── Action 2: approve_full (keeps payer invoice in DRAFT) ───────────
    if (params.action === "approve_full") {
      const invId = String(payerInv!.id);
      const approvedPayout =
        params.approvedPayoutAmount !== undefined && Number.isFinite(Number(params.approvedPayoutAmount))
          ? Math.max(0, roundMoney(Number(params.approvedPayoutAmount)))
          : Math.max(0, roundMoney(coveredTotal - creditedCopay));

      // Remove any previous cap adjustment and ensure payer invoice total reflects approved payout cleanly
      db.prepare("DELETE FROM invoice_lines WHERE invoice_id = ? AND source_type = 'payer_cap_adjustment'").run(invId);
      const currentSum = roundMoney(
        (
          db
            .prepare("SELECT COALESCE(SUM(total), 0) AS s FROM invoice_lines WHERE invoice_id = ?")
            .get(invId) as { s: number }
        ).s,
      );
      if (currentSum === 0 && approvedPayout > 0) {
        db.prepare(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
           VALUES (?, ?, 1, ?, ?, 'payer_covered_estimate', 0, ?, 'payer')`,
        ).run(invId, `Approved Covered Repair — ${job.identifier}`, approvedPayout, approvedPayout, payerTaxRate > 0 ? 1 : 0);
      } else if (Math.abs(currentSum - approvedPayout) > 0.005) {
        const diff = roundMoney(approvedPayout - currentSum);
        db.prepare(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
           VALUES (?, ?, 1, ?, ?, 'payer_cap_adjustment', 0, 0, 'payer')`,
        ).run(
          invId,
          creditedCopay > 0
            ? `Less Customer Copay Credit ($${creditedCopay.toFixed(2)})`
            : "Approved Payout Adjustment",
          diff,
          diff,
        );
      }

      // Confirmed Q1: Keep status = 'draft' until marked claim_submitted!
      db.prepare(
        `UPDATE invoices
         SET status = 'draft',
             auth_status = 'approved_full',
             claim_number = ?,
             auth_number = ?,
             submitted_estimate_total = CASE WHEN submitted_estimate_total > 0 THEN submitted_estimate_total ELSE ? END,
             approved_payout_amount = ?,
             claim_notes = ?,
             approved_at = datetime('now'),
             tax_rate = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(claimNum, incomingAuthNum, coveredTotal, approvedPayout, notesText, payerTaxRate, invId);
      recalculateInvoiceTotalsSync(db, invId);

      db.prepare(
        `UPDATE jobs
         SET warranty_claim_number = CASE WHEN ? != '' THEN ? ELSE warranty_claim_number END,
             approval_number = CASE WHEN ? != '' THEN ? ELSE approval_number END,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(claimNum, claimNum, incomingAuthNum, incomingAuthNum, job.id);

      const refreshedPayer = db.prepare("SELECT * FROM invoices WHERE id = ?").get(invId) as Record<string, unknown>;
      const refreshedLines = db.prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC").all(invId) as Record<string, unknown>[];
      return {
        ok: true as const,
        billing_mode: job.billing_mode as JobBillingMode,
        payer_invoice: { ...refreshedPayer, lines: refreshedLines },
        customer_invoice: null,
        overcap_amount: 0,
        credited_copay: creditedCopay,
      };
    }

    // ── Action 3: approve_partial (keeps payer invoice in DRAFT, spawns Visit 2 Customer Invoice if Visit 1 paid) ──
    if (params.action === "approve_partial") {
      if (params.approvedPayoutAmount === undefined || !Number.isFinite(Number(params.approvedPayoutAmount))) {
        return { error: "approved_payout_amount is required for approve_partial.", status: 400 as const };
      }
      const approvedPayout = Math.max(0, roundMoney(Number(params.approvedPayoutAmount)));
      const invId = String(payerInv!.id);

      // Over-cap remainder = max(0, covered_total - approved_payout - credited_copay)
      const overcapRemainder = Math.max(0, roundMoney(coveredTotal - approvedPayout - creditedCopay));

      db.prepare("DELETE FROM invoice_lines WHERE invoice_id = ? AND source_type = 'payer_cap_adjustment'").run(invId);
      const currentSum = roundMoney(
        (
          db
            .prepare("SELECT COALESCE(SUM(total), 0) AS s FROM invoice_lines WHERE invoice_id = ?")
            .get(invId) as { s: number }
        ).s,
      );
      if (currentSum === 0 && approvedPayout > 0) {
        db.prepare(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
           VALUES (?, ?, 1, ?, ?, 'payer_covered_estimate', 0, ?, 'payer')`,
        ).run(invId, `Approved Partial Payout — ${job.identifier}`, approvedPayout, approvedPayout, payerTaxRate > 0 ? 1 : 0);
      } else if (Math.abs(currentSum - approvedPayout) > 0.005) {
        const diff = roundMoney(approvedPayout - currentSum);
        db.prepare(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
           VALUES (?, ?, 1, ?, ?, 'payer_cap_adjustment', 0, 0, 'payer')`,
        ).run(invId, `Payer Cap / Copay Adjustment (Approved Cap $${approvedPayout.toFixed(2)})`, diff, diff);
      }

      // Confirmed Q1: Keep status = 'draft' until marked claim_submitted!
      db.prepare(
        `UPDATE invoices
         SET status = 'draft',
             auth_status = 'approved_partial',
             claim_number = ?,
             auth_number = ?,
             submitted_estimate_total = CASE WHEN submitted_estimate_total > 0 THEN submitted_estimate_total ELSE ? END,
             approved_payout_amount = ?,
             claim_notes = ?,
             approved_at = datetime('now'),
             tax_rate = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(claimNum, incomingAuthNum, coveredTotal, approvedPayout, notesText, payerTaxRate, invId);
      recalculateInvoiceTotalsSync(db, invId);

      db.prepare(
        `UPDATE jobs
         SET warranty_claim_number = CASE WHEN ? != '' THEN ? ELSE warranty_claim_number END,
             approval_number = CASE WHEN ? != '' THEN ? ELSE approval_number END,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(claimNum, claimNum, incomingAuthNum, incomingAuthNum, job.id);

      // Confirmed Q2: If Visit 1 customer invoice is already paid (or issued), create a NEW Visit 2 customer invoice!
      let customerInvoiceObj: Record<string, unknown> | null = null;
      if (params.billOvercapToCustomer && overcapRemainder > 0) {
        const openCustDraft = db
          .prepare(
            `SELECT id FROM invoices
             WHERE job_id = ?
               AND COALESCE(bill_to_type, 'customer') = 'customer'
               AND status = 'draft'
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(job.id) as { id: string } | undefined;

        let targetCustInvId: string;
        if (openCustDraft) {
          targetCustInvId = openCustDraft.id;
        } else {
          const visit2Ident = nextPaddedInvoiceIdentifierSync(db);
          const createdV2 = db
            .prepare(
              `INSERT INTO invoices (
                 identifier, customer_id, job_id, bill_to_type, payer_id,
                 status, subtotal, tax_rate, tax_amount, total, notes, due_date
               ) VALUES (?, ?, ?, 'customer', NULL, 'draft', 0, ?, 0, 0, ?, ?)
               RETURNING id`,
            )
            .get(
              visit2Ident,
              job.customer_id,
              job.id,
              ws.default_tax_rate,
              `Visit 2 Customer Over-Cap Balance — ${job.identifier}`,
              dueDate,
            ) as { id: string };
          targetCustInvId = createdV2.id;
        }

        const existingOvercapLine = db
          .prepare("SELECT id FROM invoice_lines WHERE invoice_id = ? AND source_type = 'overcap_remainder' LIMIT 1")
          .get(targetCustInvId) as { id: string } | undefined;
        const lineDesc = `Uncovered Over-Cap Repair Balance (${payer?.name || "Warranty"} Cap $${approvedPayout.toFixed(2)})`;
        if (existingOvercapLine) {
          db.prepare(
            `UPDATE invoice_lines
             SET description = ?, quantity = 1, unit_price = ?, total = ?, is_taxable = ?, bill_to = 'customer'
             WHERE id = ?`,
          ).run(lineDesc, overcapRemainder, overcapRemainder, customerPartsTaxable, existingOvercapLine.id);
        } else {
          db.prepare(
            `INSERT INTO invoice_lines
               (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
             VALUES (?, ?, 1, ?, ?, 'overcap_remainder', 0, ?, 'customer')`,
          ).run(targetCustInvId, lineDesc, overcapRemainder, overcapRemainder, customerPartsTaxable);
        }
        recalculateInvoiceTotalsSync(db, targetCustInvId);

        const custRow = db.prepare("SELECT * FROM invoices WHERE id = ?").get(targetCustInvId) as Record<string, unknown>;
        const custLines = db
          .prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC")
          .all(targetCustInvId) as Record<string, unknown>[];
        customerInvoiceObj = { ...custRow, lines: custLines };
      }

      const refreshedPayer = db.prepare("SELECT * FROM invoices WHERE id = ?").get(invId) as Record<string, unknown>;
      const refreshedLines = db.prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC").all(invId) as Record<string, unknown>[];
      return {
        ok: true as const,
        billing_mode: job.billing_mode as JobBillingMode,
        payer_invoice: { ...refreshedPayer, lines: refreshedLines },
        customer_invoice: customerInvoiceObj,
        overcap_amount: overcapRemainder,
        credited_copay: creditedCopay,
      };
    }

    // ── Action 4: submit_claim (Direct Draft -> Sent + claim_submitted, ZERO outbound comms, triggers Bigcapital) ──
    if (params.action === "submit_claim") {
      const invId = String(payerInv!.id);
      const currentAuth = String(payerInv!.auth_status || "pending_estimate");
      if (currentAuth === "denied" || String(payerInv!.status || "") === "cancelled") {
        return { error: "Cannot submit claim on a denied or cancelled payer invoice.", status: 400 as const };
      }

      // Required Adjustment #3: Allow direct submit_claim from draft/pending_estimate without forced pre-auth or Approval #
      if (coveredTotal > 0 && payerLinesBefore.length === 0) {
        db.prepare(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
           VALUES (?, ?, 1, ?, ?, 'payer_covered_estimate', 0, ?, 'payer')`,
        ).run(invId, `Warranty Claim — ${job.identifier}`, coveredTotal, coveredTotal, payerTaxRate > 0 ? 1 : 0);
      }

      db.prepare(
        `UPDATE invoices
         SET status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END,
             auth_status = 'claim_submitted',
             claim_number = ?,
             auth_number = ?,
             claim_notes = ?,
             submitted_at = CASE WHEN COALESCE(submitted_at, '') = '' THEN datetime('now') ELSE submitted_at END,
             tax_rate = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(claimNum, incomingAuthNum, notesText, payerTaxRate, invId);
      recalculateInvoiceTotalsSync(db, invId);

      db.prepare(
        `UPDATE jobs
         SET warranty_claim_number = CASE WHEN ? != '' THEN ? ELSE warranty_claim_number END,
             approval_number = CASE WHEN ? != '' THEN ? ELSE approval_number END,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(claimNum, claimNum, incomingAuthNum, incomingAuthNum, job.id);

      shouldTriggerBigcapitalPayerSyncId = invId;

      const refreshedPayer = db.prepare("SELECT * FROM invoices WHERE id = ?").get(invId) as Record<string, unknown>;
      const refreshedLines = db.prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC").all(invId) as Record<string, unknown>[];
      return {
        ok: true as const,
        billing_mode: job.billing_mode as JobBillingMode,
        payer_invoice: { ...refreshedPayer, lines: refreshedLines },
        customer_invoice: null,
        overcap_amount: 0,
        credited_copay: creditedCopay,
      };
    }

    // ── Action 5: convert_to_cod (Void draft Payer Invoice, flip to COD, Visit 2 COD Customer Invoice with non-taxable copay credit) ──
    let voidedPayerInv: Record<string, unknown> | null = null;
    if (payerInv) {
      const invId = String(payerInv.id);
      db.prepare(
        `UPDATE invoices
         SET auth_status = 'denied',
             status = 'cancelled',
             claim_notes = CASE WHEN ? != '' THEN ? ELSE claim_notes END,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(notesText || "Converted to COD", notesText || "Converted to COD", invId);
      voidedPayerInv = db.prepare("SELECT * FROM invoices WHERE id = ?").get(invId) as Record<string, unknown>;
    }

    // Flip job to COD and convert uncovered payer_billable materials to customer_billable
    db.prepare(
      `UPDATE jobs
       SET billing_mode = 'cod',
           updated_at = datetime('now')
       WHERE id = ?`,
    ).run(job.id);

    const convertedMats = db
      .prepare(
        `SELECT jm.id, jm.material_id, jm.quantity, COALESCE(jm.retail_price_snapshot, m.retail_price, jm.unit_cost, 0) AS retail_price,
                COALESCE(m.name, 'Repair Part') AS material_name
         FROM job_materials jm
         LEFT JOIN materials m ON m.id = jm.material_id
         WHERE jm.job_id = ? AND COALESCE(jm.part_billing_mode, 'customer_billable') = 'payer_billable'`,
      )
      .all(job.id) as Array<{
      id: string;
      material_id: string;
      quantity: number;
      retail_price: number;
      material_name: string;
    }>;

    db.prepare(
      `UPDATE job_materials
       SET part_billing_mode = 'customer_billable'
       WHERE job_id = ? AND COALESCE(part_billing_mode, 'customer_billable') = 'payer_billable'`,
    ).run(job.id);

    // Confirmed Q2: Always create a NEW Visit 2 COD customer invoice if Visit 1 copay invoice is paid/issued (or if no draft exists)
    const openCustDraft = db
      .prepare(
        `SELECT id FROM invoices
         WHERE job_id = ?
           AND COALESCE(bill_to_type, 'customer') = 'customer'
           AND status = 'draft'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(job.id) as { id: string } | undefined;

    let codCustInvId: string;
    if (openCustDraft) {
      codCustInvId = openCustDraft.id;
    } else {
      const codIdent = nextPaddedInvoiceIdentifierSync(db);
      const createdCod = db
        .prepare(
          `INSERT INTO invoices (
             identifier, customer_id, job_id, bill_to_type, payer_id,
             status, subtotal, tax_rate, tax_amount, total, notes, due_date
           ) VALUES (?, ?, ?, 'customer', NULL, 'draft', 0, ?, 0, 0, ?, ?)
           RETURNING id`,
        )
        .get(
          codIdent,
          job.customer_id,
          job.id,
          ws.default_tax_rate,
          `Visit 2 COD Repair Invoice (Converted from Warranty) — ${job.identifier}`,
          dueDate,
        ) as { id: string };
      codCustInvId = createdCod.id;
    }

    // Add converted payer_billable materials onto COD customer invoice
    let addedLinesCount = 0;
    for (const m of convertedMats) {
      const qty = Math.max(0.01, Number(m.quantity || 1));
      const price = Math.max(0, roundMoney(Number(m.retail_price || 0)));
      const lineTotal = roundMoney(qty * price);
      db.prepare(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total, source_type, source_part_id, source_part_log_id, is_locked_used_part, is_taxable, bill_to)
         VALUES (?, ?, ?, ?, ?, 'used_part', ?, ?, 1, ?, 'customer')`,
      ).run(codCustInvId, m.material_name, qty, price, lineTotal, m.material_id, m.id, customerPartsTaxable);
      addedLinesCount += 1;
    }

    // Also carry over non-diagnostic payer estimate lines if present (e.g. labor/repair lines from payer draft)
    const carryOverPayerLines = payerLinesBefore.filter(
      (l) =>
        !["payer_diagnostic_share", "payer_cap_adjustment", "used_part"].includes(String(l.source_type || "")) &&
        Number(l.total || 0) > 0,
    );
    for (const pl of carryOverPayerLines) {
      const lineTotal = roundMoney(Number(pl.total || 0));
      const qty = Math.max(0.01, Number(pl.quantity || 1));
      const unitPrice = roundMoney(Number(pl.unit_price || lineTotal / qty));
      const isPart = String(pl.source_type || "").includes("part");
      db.prepare(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
         VALUES (?, ?, ?, ?, ?, 'manual', 0, ?, 'customer')`,
      ).run(
        codCustInvId,
        String(pl.description || "COD Repair Service"),
        qty,
        unitPrice,
        lineTotal,
        isPart ? customerPartsTaxable : customerLaborTaxable,
      );
      addedLinesCount += 1;
    }

    // If coveredTotal was passed explicitly and no lines were carried over yet, add the COD repair charge line
    if (addedLinesCount === 0 && coveredTotal > 0) {
      db.prepare(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total, source_type, is_locked_used_part, is_taxable, bill_to)
         VALUES (?, ?, 1, ?, ?, 'manual', 0, ?, 'customer')`,
      ).run(codCustInvId, `COD Repair Service — ${job.identifier}`, coveredTotal, coveredTotal, customerPartsTaxable);
    }

    // Required Adjustment #5: Negative Diagnostic Copay Credit line MUST be non-taxable (is_taxable = 0),
    // and total invoice tax is clamped at $0.00 minimum in recalculateInvoiceTotalsSync.
    let appliedCredit = 0;
    const copayAmount = roundMoney(Number(job.customer_copay_amount || 0));
    if (params.applyCopayCredit && copayAmount > 0) {
      appliedCredit = copayAmount;
      const paidCopayInv = db
        .prepare(
          `SELECT id, identifier FROM invoices
           WHERE job_id = ? AND COALESCE(bill_to_type, 'customer') = 'customer' AND id != ? AND status != 'cancelled'
           ORDER BY created_at ASC, rowid ASC
           LIMIT 1`,
        )
        .get(job.id, codCustInvId) as { id: string; identifier: string } | undefined;

      db.prepare(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total, source_type, source_invoice_id, is_locked_used_part, is_taxable, bill_to)
         VALUES (?, ?, 1, ?, ?, 'prior_invoice_credit', ?, 0, 0, 'customer')`,
      ).run(
        codCustInvId,
        `Diagnostic Copay Credit${paidCopayInv?.identifier ? ` (${paidCopayInv.identifier})` : ""}`,
        -appliedCredit,
        -appliedCredit,
        paidCopayInv?.id ?? null,
      );
    }

    recalculateInvoiceTotalsSync(db, codCustInvId);

    const custRow = db.prepare("SELECT * FROM invoices WHERE id = ?").get(codCustInvId) as Record<string, unknown>;
    const custLines = db
      .prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC")
      .all(codCustInvId) as Record<string, unknown>[];

    return {
      ok: true as const,
      billing_mode: "cod" as JobBillingMode,
      payer_invoice: voidedPayerInv as Record<string, unknown> | null,
      customer_invoice: { ...custRow, lines: custLines } as Record<string, unknown>,
      overcap_amount: 0,
      credited_copay: appliedCredit,
    };
  });

  if ("error" in txResult && typeof txResult.error === "string") {
    return { error: txResult.error, status: txResult.status ?? 400 };
  }

  // Trigger Bigcapital sync ONLY after submit_claim moves payer invoice to 'sent' + 'claim_submitted'
  // (Required Adjustment #4: ZERO emails, ZERO SMS, ZERO Customer Portal links!)
  if (shouldTriggerBigcapitalPayerSyncId) {
    triggerPayerInvoiceSync(shouldTriggerBigcapitalPayerSyncId);
  }

  void emitRealtimeEvent({ type: "ticket.updated", id: job.id });

  const payerInvRec = txResult.payer_invoice as Record<string, unknown> | null;
  const payerTotal = Number(payerInvRec?.total || 0);
  return {
    ok: true,
    action: params.action,
    job_id: job.id,
    billing_mode: txResult.billing_mode,
    payer_invoice: payerInvRec,
    customer_invoice: txResult.customer_invoice as Record<string, unknown> | null,
    overcap_amount: txResult.overcap_amount,
    credited_copay: txResult.credited_copay,
    estimated_contractor_tax_hint:
      params.action === "convert_to_cod" ? null : computeContractorTaxHint(payer, payerTotal, ws.default_tax_rate),
  };
}
