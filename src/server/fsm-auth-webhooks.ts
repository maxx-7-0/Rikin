import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { Context } from "hono";
import { query, get, run } from "./db.js";
import { getRuntimeConfig } from "./config.js";
import { getSessionFromContext, isAgentBypassRequest } from "./middleware/permissions.js";
import { isAccountingActive } from "./services/bigcapitalSync.js";
import type { EffectivePermissionsMap } from "../shared/permissions.js";
import {
  getUnifiedInvoicePaymentSummary,
  reconcileUnifiedInvoiceBalance,
} from "./lib/ticket-payments-ledger.js";

export type StaffRole = "admin" | "dispatcher" | "technician";

export interface AuthSession {
  userId: string;
  username?: string;
  name: string;
  role: StaffRole;
  roleName?: string;
  technicianId: string | null;
  isSystemAdmin?: boolean;
  effectivePermissions?: Partial<EffectivePermissionsMap>;
}

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

const DEFAULT_PRICEBOOK: Array<[string, string, string, string, number, number, number, number, number]> = [
  ["HVAC-TUNE", "Seasonal Precision Tune-Up", "Full 21-point heating/cooling inspection, coil wash, filter swap, and static pressure test.", "Maintenance", 60, 45, 25, 189, 1],
  ["HVAC-CAP", "Dual Run Capacitor Replacement", "OEM dual run capacitor + electrical surge check and amp draw verification.", "Repair", 45, 35, 22, 245, 1],
  ["HVAC-BLWR", "ECM Blower Motor Rebuild", "OEM variable-speed blower motor replacement, wheel balancing, and airflow calibration.", "Rebuild", 120, 95, 260, 795, 1],
  ["HVAC-SYS", "High-Efficiency Condenser Replacement", "Complete outdoor unit replacement, line-set flush, vacuum test, and 10-year parts registration.", "Replacement", 360, 290, 1850, 4250, 1],
  ["PLMB-PRV", "Pressure Reducing Valve Replacement", "Main water line PRV replacement with brass unions and static pressure test.", "Repair", 90, 70, 95, 420, 1],
  ["ELEC-PNL", "Electrical Safety & Surge Upgrade", "Whole-home surge protector install plus full breaker torque and thermal inspection.", "Upgrade", 90, 75, 110, 485, 1],
];

let suiteMigrated = false;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function ensureSuiteMigrations(): Promise<void> {
  if (suiteMigrated) return;
  suiteMigrated = true;
  try {
    // ── Composite Performance Indexes on Core Tables ─────────────────
    await run("CREATE INDEX IF NOT EXISTS idx_jobs_date_tech_status ON jobs(scheduled_date, technician_id, status)");
    await run("CREATE INDEX IF NOT EXISTS idx_jobs_customer_date ON jobs(customer_id, scheduled_date DESC)");
    await run("CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone)");
    await run("CREATE INDEX IF NOT EXISTS idx_customers_address ON customers(address)");
    await run("CREATE INDEX IF NOT EXISTS idx_invoices_due_status ON invoices(status, due_date)");

    // ── Additive Customer Notification Opt-In Columns & Logs ─────────
    await ensureColumn("customers", "email_opt_in", "INTEGER NOT NULL DEFAULT 1");
    await ensureColumn("customers", "sms_opt_in", "INTEGER NOT NULL DEFAULT 1");
    await run(`
      CREATE TABLE IF NOT EXISTS notification_logs (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
        customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
        channel TEXT NOT NULL CHECK(channel IN ('email','sms')),
        event_type TEXT NOT NULL,
        recipient TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('sent','failed','skipped')),
        provider_message_id TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_notification_logs_job ON notification_logs(job_id, created_at DESC)");
    await run("CREATE INDEX IF NOT EXISTS idx_notification_logs_customer ON notification_logs(customer_id, created_at DESC)");
    await run("CREATE INDEX IF NOT EXISTS idx_notification_logs_created ON notification_logs(created_at DESC)");

    // ── Module 3: Flat-Rate Pricebook & Good-Better-Best Quoting ─────
    await run(`
      CREATE TABLE IF NOT EXISTS pricebook_items (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        code TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'Service',
        labor_minutes INTEGER NOT NULL DEFAULT 60,
        labor_cost REAL NOT NULL DEFAULT 0,
        flat_fee REAL NOT NULL DEFAULT 0,
        parts_cost REAL NOT NULL DEFAULT 0,
        unit_cost REAL NOT NULL DEFAULT 0,
        retail_price REAL NOT NULL DEFAULT 0,
        taxable INTEGER NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await ensureColumn("pricebook_items", "flat_fee", "REAL NOT NULL DEFAULT 0");
    await run("CREATE INDEX IF NOT EXISTS idx_pricebook_active_cat ON pricebook_items(active, category, name)");

    await run(`
      CREATE TABLE IF NOT EXISTS pricebook_item_parts (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        pricebook_item_id TEXT NOT NULL REFERENCES pricebook_items(id) ON DELETE CASCADE,
        material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
        part_unit_id TEXT,
        quantity REAL NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_pricebook_parts_item ON pricebook_item_parts(pricebook_item_id, sort_order)");
    await run("CREATE INDEX IF NOT EXISTS idx_pricebook_parts_mat ON pricebook_item_parts(material_id)");

    await run(`
      CREATE TABLE IF NOT EXISTS quotes (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        identifier TEXT NOT NULL UNIQUE,
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
        asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
        title TEXT NOT NULL DEFAULT 'Service Estimate',
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','sent','approved','declined','converted')),
        approved_option_id TEXT,
        converted_job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
        converted_invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        tax_rate REAL NOT NULL DEFAULT 8.25,
        notes TEXT NOT NULL DEFAULT '',
        sent_at TEXT NOT NULL DEFAULT '',
        approved_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_quotes_customer_status ON quotes(customer_id, status, created_at DESC)");
    await run("CREATE INDEX IF NOT EXISTS idx_quotes_job ON quotes(job_id)");

    await run(`
      CREATE TABLE IF NOT EXISTS quote_options (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
        tier TEXT NOT NULL DEFAULT 'good' CHECK(tier IN ('good','better','best')),
        name TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        recommended INTEGER NOT NULL DEFAULT 0,
        subtotal REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total REAL NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_quote_options_quote ON quote_options(quote_id, sort_order)");

    await run(`
      CREATE TABLE IF NOT EXISTS quote_option_items (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        option_id TEXT NOT NULL REFERENCES quote_options(id) ON DELETE CASCADE,
        pricebook_item_id TEXT REFERENCES pricebook_items(id) ON DELETE SET NULL,
        material_id TEXT,
        part_unit_id TEXT,
        description TEXT NOT NULL,
        quantity REAL NOT NULL DEFAULT 1,
        unit_cost REAL NOT NULL DEFAULT 0,
        unit_price REAL NOT NULL DEFAULT 0,
        taxable INTEGER NOT NULL DEFAULT 1,
        total REAL NOT NULL DEFAULT 0
      )
    `);
    await ensureColumn("quote_option_items", "material_id", "TEXT");
    await ensureColumn("quote_option_items", "part_unit_id", "TEXT");
    await run("CREATE INDEX IF NOT EXISTS idx_quote_option_items_opt ON quote_option_items(option_id)");

    // ── Module 4: Tokenized Customer Portal & Webhook Log ────────────
    await run(`
      CREATE TABLE IF NOT EXISTS portal_tokens (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        token TEXT NOT NULL UNIQUE,
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
        expires_at TEXT NOT NULL DEFAULT '',
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_portal_tokens_token ON portal_tokens(token)");
    await run("CREATE INDEX IF NOT EXISTS idx_portal_tokens_customer ON portal_tokens(customer_id, created_at DESC)");

    await run(`
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        event_type TEXT NOT NULL,
        target_url TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'skipped',
        response_code INTEGER NOT NULL DEFAULT 0,
        error_message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_created ON webhook_deliveries(created_at DESC)");

    // ── Module 5: Multi-Location Inventory & Parts Order Queue ───────
    await ensureColumn("materials", "part_number", "TEXT DEFAULT ''");
    await ensureColumn("materials", "reorder_point", "REAL NOT NULL DEFAULT 5");
    await run("CREATE INDEX IF NOT EXISTS idx_materials_mpn ON materials(part_number)");

    await run(`
      CREATE TABLE IF NOT EXISTS locations (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'warehouse' CHECK(type IN ('warehouse','van')),
        technician_id TEXT REFERENCES technicians(id) ON DELETE SET NULL,
        warehouse_id TEXT REFERENCES locations(id) ON DELETE SET NULL,
        address TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await ensureColumn("locations", "warehouse_id", "TEXT REFERENCES locations(id) ON DELETE SET NULL");
    await ensureColumn("locations", "address", "TEXT NOT NULL DEFAULT ''");
    await run("CREATE INDEX IF NOT EXISTS idx_locations_tech ON locations(technician_id)");
    await run("CREATE INDEX IF NOT EXISTS idx_locations_warehouse ON locations(warehouse_id)");
    await ensureColumn("technicians", "warehouse_id", "TEXT REFERENCES locations(id) ON DELETE SET NULL");
    await run("CREATE INDEX IF NOT EXISTS idx_technicians_warehouse ON technicians(warehouse_id)");

    await run(`
      CREATE TABLE IF NOT EXISTS location_stock (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
        material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
        quantity REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(location_id, material_id)
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_location_stock_loc_mat ON location_stock(location_id, material_id)");

    await run(`
      CREATE TABLE IF NOT EXISTS parts_orders (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        material_id TEXT REFERENCES materials(id) ON DELETE SET NULL,
        part_name TEXT NOT NULL,
        part_number TEXT NOT NULL DEFAULT '',
        quantity REAL NOT NULL DEFAULT 1,
        requested_by_technician_id TEXT REFERENCES technicians(id) ON DELETE SET NULL,
        destination_location_id TEXT REFERENCES locations(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','ordered','received','cancelled')),
        supplier TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        dispatch_notified INTEGER NOT NULL DEFAULT 0,
        requested_at TEXT NOT NULL DEFAULT (datetime('now')),
        ordered_at TEXT NOT NULL DEFAULT '',
        received_at TEXT NOT NULL DEFAULT ''
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_parts_orders_status_job ON parts_orders(status, job_id, requested_at DESC)");

    // ── Module 6: Recurring Maintenance & PIN RBAC ───────────────────
    await run(`
      CREATE TABLE IF NOT EXISTS recurring_schedules (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
        service_type_id TEXT REFERENCES service_types(id) ON DELETE SET NULL,
        technician_id TEXT REFERENCES technicians(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        interval TEXT NOT NULL DEFAULT 'quarterly' CHECK(interval IN ('monthly','quarterly','biannual','annual')),
        next_due_date TEXT NOT NULL,
        lead_days INTEGER NOT NULL DEFAULT 14,
        duration INTEGER NOT NULL DEFAULT 60,
        price REAL NOT NULL DEFAULT 0,
        address TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        last_generated_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_recurring_next_due ON recurring_schedules(active, next_due_date)");

    await run(`
      CREATE TABLE IF NOT EXISTS staff_users (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin','dispatcher','technician')),
        technician_id TEXT REFERENCES technicians(id) ON DELETE SET NULL,
        pin_hash TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_staff_users_role ON staff_users(active, role)");

    await run(`
      CREATE TABLE IF NOT EXISTS staff_sessions (
        token_hash TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin','dispatcher','technician')),
        technician_id TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('quote_counter', '0')");
    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('quote_prefix', 'QUO')");

    // ── Service Type Auto-Checklists, Signatures & Invoice Payments ──
    await run(`
      CREATE TABLE IF NOT EXISTS service_type_checklists (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        service_type_id TEXT NOT NULL REFERENCES service_types(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_st_checklist_service ON service_type_checklists(service_type_id, sort_order)");

    const checklistSeeded = await get<{ value: string }>(
      "SELECT value FROM _meta WHERE key = 'service_type_checklists_seeded'",
    );
    if (!checklistSeeded) {
      const existingTemplates = await get<{ n: number }>("SELECT COUNT(*) AS n FROM service_type_checklists");
      if ((existingTemplates?.n ?? 0) === 0) {
        const defaultTemplates: Record<string, string[]> = {
          "5a0a7cf3-6450-4c09-aed2-3e0cf4c6e4ba": [
            "Verify site access and safety clearance",
            "Inspect primary system operation and readings",
            "Test completed work and review with customer",
          ],
          "7bdeae08-1581-4054-b7e2-10cfac6ace0a": [
            "Verify equipment nameplate and serial number",
            "Check safety shutoffs and electrical connections",
            "Document findings and capture photos",
          ],
          "eea3c561-5658-4195-bd61-a678c5113ca3": [
            "Clean or replace serviceable filters and media",
            "Inspect wear components, belts, and seals",
            "Confirm normal run cycle and telemetry",
          ],
        };
        for (const [stId, steps] of Object.entries(defaultTemplates)) {
          const exists = await get<{ id: string }>("SELECT id FROM service_types WHERE id = ?", [stId]);
          if (exists) {
            for (let i = 0; i < steps.length; i++) {
              await run(
                "INSERT INTO service_type_checklists (service_type_id, label, sort_order) VALUES (?, ?, ?)",
                [stId, steps[i], i + 1],
              );
            }
          }
        }
      }
      await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('service_type_checklists_seeded', '1')");
    }

    await run(`
      CREATE TABLE IF NOT EXISTS job_signatures (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
        signer_name TEXT NOT NULL,
        signature_data TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'image/png',
        signed_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_job_signatures_job ON job_signatures(job_id)");

    await run(`
      CREATE TABLE IF NOT EXISTS invoice_payments (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        amount REAL NOT NULL CHECK(amount > 0),
        method TEXT NOT NULL DEFAULT 'card' CHECK(method IN ('card','ach','check','cash','other')),
        reference TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        paid_date TEXT NOT NULL DEFAULT (date('now')),
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_invoice_payments_inv ON invoice_payments(invoice_id, paid_date DESC, created_at DESC)");
    await ensureColumn("invoice_payments", "external_payment_id", "TEXT NOT NULL DEFAULT ''");
    await run(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_payments_ext ON invoice_payments(external_payment_id) WHERE external_payment_id != ''",
    );

    // ── Vendor Purchase Orders & Parts Receiving ──────────────────────
    await run(`
      CREATE TABLE IF NOT EXISTS purchase_orders (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        identifier TEXT NOT NULL UNIQUE,
        vendor_name TEXT NOT NULL,
        vendor_contact TEXT NOT NULL DEFAULT '',
        vendor_email TEXT NOT NULL DEFAULT '',
        destination_location_id TEXT REFERENCES locations(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','partial','received','cancelled')),
        expected_date TEXT NOT NULL DEFAULT '',
        subtotal REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        shipping_cost REAL NOT NULL DEFAULT 0,
        total REAL NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        ordered_at TEXT NOT NULL DEFAULT '',
        received_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_purchase_orders_status ON purchase_orders(status, created_at DESC)");

    await run(`
      CREATE TABLE IF NOT EXISTS purchase_order_items (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        material_id TEXT REFERENCES materials(id) ON DELETE SET NULL,
        parts_order_id TEXT REFERENCES parts_orders(id) ON DELETE SET NULL,
        part_name TEXT NOT NULL,
        part_number TEXT NOT NULL DEFAULT '',
        qty_ordered REAL NOT NULL DEFAULT 1 CHECK(qty_ordered > 0),
        qty_received REAL NOT NULL DEFAULT 0 CHECK(qty_received >= 0),
        unit_cost REAL NOT NULL DEFAULT 0,
        total REAL NOT NULL DEFAULT 0
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_po_items_po ON purchase_order_items(purchase_order_id)");
    await run("CREATE INDEX IF NOT EXISTS idx_po_items_parts_order ON purchase_order_items(parts_order_id)");
    await run("CREATE INDEX IF NOT EXISTS idx_assets_warranty_end ON assets(warranty_end)");
    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('po_counter', '0')");
    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('po_prefix', 'PO')");

    await run(`
      CREATE TABLE IF NOT EXISTS workspace_brand_assets (
        slot TEXT PRIMARY KEY NOT NULL,
        mime_type TEXT NOT NULL,
        filename TEXT NOT NULL DEFAULT '',
        data_base64 TEXT NOT NULL,
        byte_size INTEGER NOT NULL DEFAULT 0,
        width INTEGER,
        height INTEGER,
        version_hash TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS tax_zones (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        name TEXT NOT NULL,
        rate_percent REAL NOT NULL DEFAULT 0,
        is_default INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_tax_zones_active ON tax_zones(active, is_default DESC, name ASC)");

    // Seed default flat-rate pricebook if empty
    const pbCount = await get<{ n: number }>("SELECT COUNT(*) AS n FROM pricebook_items");
    if ((pbCount?.n ?? 0) === 0) {
      for (const [code, name, description, category, laborMins, laborCost, partsCost, retailPrice, taxable] of DEFAULT_PRICEBOOK) {
        const unitCost = laborCost + partsCost;
        await run(
          `INSERT INTO pricebook_items (code, name, description, category, labor_minutes, labor_cost, parts_cost, unit_cost, retail_price, taxable)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [code, name, description, category, laborMins, laborCost, partsCost, unitCost, retailPrice, taxable],
        );
      }
    }

    // Seed Main Warehouse & technician vans if locations table is empty
    const locCount = await get<{ n: number }>("SELECT COUNT(*) AS n FROM locations");
    if ((locCount?.n ?? 0) === 0) {
      const warehouse = await get<{ id: string }>(
        "INSERT INTO locations (name, type, notes) VALUES ('Main Warehouse', 'warehouse', 'Central supply depot') RETURNING id",
      );
      const techs = await query<{ id: string; name: string }>(
        "SELECT id, name FROM technicians WHERE active = 1 ORDER BY name ASC",
      );
      const vans: Array<{ id: string; technician_id: string }> = [];
      for (let i = 0; i < techs.length; i++) {
        const van = await get<{ id: string }>(
          "INSERT INTO locations (name, type, technician_id, warehouse_id, notes) VALUES (?, 'van', ?, ?, ?) RETURNING id",
          [`Van ${i + 1} (${techs[i].name.split(" ")[0]})`, techs[i].id, warehouse?.id ?? null, `Assigned to ${techs[i].name}`],
        );
        if (van) vans.push({ id: van.id, technician_id: techs[i].id });
      }

      // Seed initial stock split between warehouse & vans
      const mats = await query<{ id: string; in_stock: number; sku: string; part_number: string }>(
        "SELECT id, in_stock, COALESCE(sku, '') as sku, COALESCE(part_number, '') as part_number FROM materials",
      );
      for (const m of mats) {
        if (!m.part_number && m.sku) {
          await run("UPDATE materials SET part_number = ? WHERE id = ?", [`OEM-${m.sku}`, m.id]);
        }
        const total = Math.max(0, Number(m.in_stock || 0));
        const vanEach = vans.length > 0 && total >= vans.length * 2 ? Math.min(4, Math.floor(total / (vans.length + 2))) : 0;
        const whQty = Math.max(0, total - vanEach * vans.length);
        if (warehouse) {
          await run(
            "INSERT OR IGNORE INTO location_stock (location_id, material_id, quantity) VALUES (?, ?, ?)",
            [warehouse.id, m.id, whQty],
          );
        }
        for (const van of vans) {
          await run(
            "INSERT OR IGNORE INTO location_stock (location_id, material_id, quantity) VALUES (?, ?, ?)",
            [van.id, m.id, vanEach],
          );
        }
      }
    }
  } catch (err) {
    console.error("FSM Suite migration error:", err);
    suiteMigrated = false;
  }
}

export async function seedJobChecklistFromServiceType(
  jobId: string,
  serviceTypeId: string | null | undefined,
): Promise<number> {
  if (!jobId || !serviceTypeId) return 0;
  const existing = await get<{ n: number }>("SELECT COUNT(*) AS n FROM job_checklist WHERE job_id = ?", [jobId]);
  if ((existing?.n ?? 0) > 0) return 0;
  const templates = await query<{ label: string; sort_order: number }>(
    "SELECT label, sort_order FROM service_type_checklists WHERE service_type_id = ? ORDER BY sort_order ASC, created_at ASC",
    [serviceTypeId],
  );
  for (let i = 0; i < templates.length; i++) {
    await run(
      "INSERT INTO job_checklist (job_id, label, checked, sort_order) VALUES (?, ?, 0, ?)",
      [jobId, templates[i].label, i + 1],
    );
  }
  return templates.length;
}

export async function getInvoicePaymentSummary(
  invoiceId: string,
  total: number,
  status: string,
): Promise<{
  amount_paid: number;
  balance_due: number;
  amount_paid_cents: number;
  balance_due_cents: number;
  payment_count: number;
  payment_status: "unpaid" | "partial" | "paid";
}> {
  return getUnifiedInvoicePaymentSummary(invoiceId, total, status);
}

export async function reconcileInvoiceBalance(
  invoiceId: string,
  latestPaidDate?: string,
): Promise<{ amount_paid: number; balance_due: number; status: string } | null> {
  return reconcileUnifiedInvoiceBalance(invoiceId, latestPaidDate);
}

export interface TaxZoneRecord {
  id: string;
  name: string;
  rate_percent: number;
  is_default: boolean;
  active: boolean;
  created_at?: string;
  updated_at?: string;
}

export type FieldGpsTrackingMode = "always_on" | "clocked_in_only" | "en_route_only" | "off";

export interface SequenceCounterStats {
  highest_existing: number;
  meta_counter: number;
  min_next: number;
  next_number: number;
}

async function computeSequenceStats(table: "jobs" | "invoices" | "quotes", metaKey: string): Promise<SequenceCounterStats> {
  const [rows, metaRow] = await Promise.all([
    query<{ identifier: string }>(`SELECT identifier FROM ${table}`).catch(() => [] as Array<{ identifier: string }>),
    get<{ value: string }>("SELECT value FROM _meta WHERE key = ?", [metaKey]).catch(() => undefined),
  ]);
  let highestExisting = 0;
  for (const r of rows) {
    const m = String(r.identifier || "").match(/(\d+)$/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > highestExisting) highestExisting = n;
    }
  }
  const parsedMeta = parseInt(metaRow?.value || "0", 10);
  const metaCounter = Number.isFinite(parsedMeta) && parsedMeta >= 0 ? parsedMeta : 0;
  const effectiveCounter = Math.max(highestExisting, metaCounter);
  return {
    highest_existing: highestExisting,
    meta_counter: metaCounter,
    min_next: highestExisting + 1,
    next_number: effectiveCounter + 1,
  };
}

export async function getAllSequenceCounterStats(): Promise<{
  job: SequenceCounterStats;
  invoice: SequenceCounterStats;
  quote: SequenceCounterStats;
}> {
  const [job, invoice, quote] = await Promise.all([
    computeSequenceStats("jobs", "job_counter"),
    computeSequenceStats("invoices", "invoice_counter"),
    computeSequenceStats("quotes", "quote_counter"),
  ]);
  return { job, invoice, quote };
}

export async function listTaxZones(includeInactive = false): Promise<TaxZoneRecord[]> {
  await ensureSuiteMigrations();
  const rows = await query<{
    id: string;
    name: string;
    rate_percent: number;
    is_default: number;
    active: number;
    created_at: string;
    updated_at: string;
  }>(
    includeInactive
      ? "SELECT id, name, rate_percent, is_default, active, created_at, updated_at FROM tax_zones ORDER BY is_default DESC, name ASC"
      : "SELECT id, name, rate_percent, is_default, active, created_at, updated_at FROM tax_zones WHERE active = 1 ORDER BY is_default DESC, name ASC",
  ).catch(() => []);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    rate_percent: Number(r.rate_percent || 0),
    is_default: Number(r.is_default || 0) === 1,
    active: Number(r.active ?? 1) === 1,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

export interface WorkspaceSettings {
  company_name: string;
  company_tagline: string;
  support_phone: string;
  support_email: string;
  company_address: string;
  company_timezone: string;
  company_business_hours: string;
  company_license_number: string;
  company_epa_number: string;
  default_tax_rate: number;
  credit_before_tax_default: boolean;
  tax_parts_default: boolean;
  tax_labor_default: boolean;
  tax_zones: TaxZoneRecord[];
  default_payment_terms_days: number;
  currency_symbol: string;
  job_prefix: string;
  invoice_prefix: string;
  quote_prefix: string;
  job_next_number: number;
  invoice_next_number: number;
  quote_next_number: number;
  job_min_next_number: number;
  invoice_min_next_number: number;
  quote_min_next_number: number;
  terms_estimate_authorization: string;
  terms_diagnostic_fee: string;
  terms_invoice_warranty: string;
  field_photo_compression_enabled: boolean;
  field_gps_tracking_mode: FieldGpsTrackingMode;
  brand_accent_color: string;
  browser_title_suffix: string;
  logo_light_url: string | null;
  logo_dark_url: string | null;
  favicon_url: string | null;
  app_icon_180_url: string | null;
  app_icon_192_url: string | null;
  app_icon_512_url: string | null;
  accounting_enabled: boolean;
}

export async function getWorkspaceSettings(): Promise<WorkspaceSettings> {
  await ensureSuiteMigrations();
  const [settingsRows, metaRows, assetRows, accountingEnabled, seqStats, taxZones] = await Promise.all([
    query<{ key: string; value: string }>(
      `SELECT key, value FROM app_settings
       WHERE key IN (
         'company_name','company_tagline','support_phone','support_email',
         'company_address','company_timezone','company_business_hours','company_license_number','company_epa_number',
         'default_tax_rate','credit_before_tax_default','tax_parts_default','tax_labor_default',
         'default_payment_terms_days','currency_symbol','brand_accent_color','browser_title_suffix',
         'terms_estimate_authorization','terms_diagnostic_fee','terms_invoice_warranty',
         'field_photo_compression_enabled','field_gps_tracking_mode'
       )`,
    ),
    query<{ key: string; value: string }>(
      "SELECT key, value FROM _meta WHERE key IN ('identifier_prefix','invoice_prefix','quote_prefix')",
    ),
    query<{ slot: string; version_hash: string }>(
      "SELECT slot, version_hash FROM workspace_brand_assets",
    ).catch(() => [] as Array<{ slot: string; version_hash: string }>),
    isAccountingActive(),
    getAllSequenceCounterStats(),
    listTaxZones(false),
  ]);

  const sMap = new Map(settingsRows.map((r) => [r.key, r.value]));
  const mMap = new Map(metaRows.map((r) => [r.key, r.value]));
  const aMap = new Map(assetRows.map((r) => [r.slot, r.version_hash]));

  const taxParsed = parseFloat(sMap.get("default_tax_rate") ?? "8.25");
  const creditBeforeTaxRaw = sMap.get("credit_before_tax_default");
  const creditBeforeTaxDefault = creditBeforeTaxRaw === undefined ? true : creditBeforeTaxRaw !== "0" && creditBeforeTaxRaw !== "false";
  const taxPartsRaw = sMap.get("tax_parts_default");
  const taxPartsDefault = taxPartsRaw === undefined ? true : taxPartsRaw !== "0" && taxPartsRaw !== "false";
  const taxLaborRaw = sMap.get("tax_labor_default");
  const taxLaborDefault = taxLaborRaw === undefined ? false : taxLaborRaw === "1" || taxLaborRaw === "true";
  const photoCompRaw = sMap.get("field_photo_compression_enabled");
  const fieldPhotoCompressionEnabled = photoCompRaw === undefined ? true : photoCompRaw !== "0" && photoCompRaw !== "false";
  const rawGpsMode = (sMap.get("field_gps_tracking_mode") || "clocked_in_only").trim().toLowerCase();
  const fieldGpsTrackingMode: FieldGpsTrackingMode =
    rawGpsMode === "always_on" ||
    rawGpsMode === "clocked_in_only" ||
    rawGpsMode === "en_route_only" ||
    rawGpsMode === "off"
      ? rawGpsMode
      : "clocked_in_only";

  const termsParsed = parseInt(sMap.get("default_payment_terms_days") ?? "14", 10);
  const rawAccent = (sMap.get("brand_accent_color") || "").trim();
  const brandAccent = /^#[0-9a-fA-F]{6}$/.test(rawAccent) ? rawAccent.toLowerCase() : "";
  const assetUrl = (slot: string): string | null => {
    const hash = aMap.get(slot);
    return hash ? `/api/branding/assets/${slot}?v=${encodeURIComponent(hash)}` : null;
  };

  return {
    company_name: sMap.get("company_name") || "Rikin",
    company_tagline: sMap.get("company_tagline") || "Field Service Operations",
    support_phone: sMap.get("support_phone") || "",
    support_email: sMap.get("support_email") || "",
    company_address: sMap.get("company_address") || "",
    company_timezone: sMap.get("company_timezone") || "",
    company_business_hours: sMap.get("company_business_hours") || "",
    company_license_number: sMap.get("company_license_number") || "",
    company_epa_number: sMap.get("company_epa_number") || "",
    default_tax_rate: Number.isFinite(taxParsed) ? Math.max(0, Math.min(30, taxParsed)) : 8.25,
    credit_before_tax_default: creditBeforeTaxDefault,
    tax_parts_default: taxPartsDefault,
    tax_labor_default: taxLaborDefault,
    tax_zones: taxZones,
    default_payment_terms_days: Number.isFinite(termsParsed) ? Math.max(0, Math.min(365, termsParsed)) : 14,
    currency_symbol: sMap.get("currency_symbol") || "$",
    job_prefix: mMap.get("identifier_prefix") || "JOB",
    invoice_prefix: mMap.get("invoice_prefix") || "INV",
    quote_prefix: mMap.get("quote_prefix") || "QUO",
    job_next_number: seqStats.job.next_number,
    invoice_next_number: seqStats.invoice.next_number,
    quote_next_number: seqStats.quote.next_number,
    job_min_next_number: seqStats.job.min_next,
    invoice_min_next_number: seqStats.invoice.min_next,
    quote_min_next_number: seqStats.quote.min_next,
    terms_estimate_authorization: sMap.get("terms_estimate_authorization") || "",
    terms_diagnostic_fee: sMap.get("terms_diagnostic_fee") || "",
    terms_invoice_warranty: sMap.get("terms_invoice_warranty") || "",
    field_photo_compression_enabled: fieldPhotoCompressionEnabled,
    field_gps_tracking_mode: fieldGpsTrackingMode,
    brand_accent_color: brandAccent,
    browser_title_suffix: sMap.get("browser_title_suffix") || "",
    logo_light_url: assetUrl("logo_light"),
    logo_dark_url: assetUrl("logo_dark"),
    favicon_url: assetUrl("favicon"),
    app_icon_180_url: assetUrl("app_icon_180"),
    app_icon_192_url: assetUrl("app_icon_192"),
    app_icon_512_url: assetUrl("app_icon_512"),
    accounting_enabled:
      getRuntimeConfig().bigcapitalEnabled === false ? false : accountingEnabled,
  };
}

// ── PIN Hashing & Session RBAC Helpers ─────────────────────────────

export function hashPin(pin: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(pin, salt, 32).toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPinHash(pin: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 2) return false;
  const [salt, hex] = parts;
  if (!salt || !hex) return false;
  const candidate = scryptSync(pin, salt, 32);
  const expected = Buffer.from(hex, "hex");
  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
}

export function hashSessionToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export async function isRbacEnabled(): Promise<boolean> {
  return true;
}

export async function createStaffSession(session: AuthSession): Promise<string> {
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = hashSessionToken(rawToken);
  const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
  await run(
    "INSERT INTO staff_sessions (token_hash, user_id, user_name, role, technician_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    [tokenHash, session.userId, session.name, session.role, session.technicianId, expiresAt],
  );
  return rawToken;
}

export async function resolveAuthSession(c: Context): Promise<AuthSession | null> {
  const session = await getSessionFromContext(c);
  if (!session) return null;
  return {
    userId: session.userId,
    username: session.username,
    name: session.username,
    role: session.role,
    roleName: session.roleName,
    technicianId: session.technicianId,
    isSystemAdmin: session.isSystemAdmin,
    effectivePermissions: session.effectivePermissions,
  };
}

/**
 * Legacy compatibility helper delegating to the unified session/role engine.
 */
export async function enforceRole(
  c: Context,
  allowedRoles: StaffRole[],
): Promise<{ session: AuthSession | null; errorResponse: Response | null }> {
  const session = await resolveAuthSession(c);
  if (isAgentBypassRequest(c)) {
    return { session, errorResponse: null };
  }
  if (!session) {
    return {
      session: null,
      errorResponse: c.json({ error: "Authentication required. Please sign in.", code: "AUTH_REQUIRED" }, 401),
    };
  }
  if (!allowedRoles.includes(session.role)) {
    return {
      session,
      errorResponse: c.json(
        { error: `Role '${session.roleName || session.role}' does not have permission for this action.` },
        403,
      ),
    };
  }
  return { session, errorResponse: null };
}

// ── SSRF-Safe Outbound Webhook Dispatcher ──────────────────────────

function isBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower === "0.0.0.0" ||
    lower === "::1" ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  const ipVer = isIP(lower);
  if (ipVer === 4) {
    const parts = lower.split(".").map(Number);
    if (parts[0] === 127) return true; // 127.0.0.0/8 loopback
    if (parts[0] === 10) return true; // 10.0.0.0/8 private
    if (parts[0] === 0) return true; // 0.0.0.0/8
    if (parts[0] === 169 && parts[1] === 254) return true; // link-local / cloud metadata
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true; // 172.16.0.0/12
    if (parts[0] === 192 && parts[1] === 168) return true; // 192.168.0.0/16
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true; // CGNAT
  } else if (ipVer === 6) {
    if (lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80")) {
      return true;
    }
  }
  return false;
}

export function validateWebhookUrl(rawUrl: string): { valid: boolean; normalized?: string; reason?: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { valid: false, reason: "URL is empty" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: "Invalid webhook URL format" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { valid: false, reason: "Webhook URL must use http:// or https://" };
  }
  if (isBlockedHost(parsed.hostname)) {
    return { valid: false, reason: "Webhook URL cannot target loopback or private network addresses" };
  }
  return { valid: true, normalized: parsed.toString() };
}

// ── Encrypted Server Secret Vault (AES-256-GCM) ─────────────────────

const ENCRYPTED_SECRET_PREFIX = "enc:v1:";
let cachedVaultKey: Buffer | null = null;

async function getVaultEncryptionKey(): Promise<Buffer> {
  const envKey = (process.env.SETTINGS_ENCRYPTION_KEY || "").trim();
  if (envKey) {
    return createHash("sha256").update(envKey).digest();
  }
  if (cachedVaultKey) return cachedVaultKey;
  const row = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'settings_vault_key'");
  let rawSecret = (row?.value || "").trim();
  if (!rawSecret) {
    const generated = randomBytes(32).toString("base64");
    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('settings_vault_key', ?)", [generated]);
    const confirmed = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'settings_vault_key'");
    rawSecret = (confirmed?.value || generated).trim();
  }
  cachedVaultKey = createHash("sha256").update(rawSecret).digest();
  return cachedVaultKey;
}

export async function encryptSecretValue(plaintext: string): Promise<string> {
  const trimmed = plaintext.trim();
  if (!trimmed) return "";
  const key = await getVaultEncryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(trimmed, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_SECRET_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

export async function decryptSecretValue(stored: string): Promise<string> {
  const trimmed = (stored || "").trim();
  if (!trimmed) return "";
  if (!trimmed.startsWith(ENCRYPTED_SECRET_PREFIX)) {
    return trimmed;
  }
  const rest = trimmed.slice(ENCRYPTED_SECRET_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) return "";
  try {
    const key = await getVaultEncryptionKey();
    const iv = Buffer.from(parts[0], "base64");
    const tag = Buffer.from(parts[1], "base64");
    const data = Buffer.from(parts[2], "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
    return decrypted.toString("utf8").trim();
  } catch {
    return "";
  }
}

export async function getEncryptedAppSetting(key: string): Promise<string> {
  const row = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", [key]);
  if (!row?.value) return "";
  const decrypted = await decryptSecretValue(row.value);
  // Transparently upgrade any legacy plaintext secret row to AES-256-GCM
  if (decrypted && !row.value.startsWith(ENCRYPTED_SECRET_PREFIX)) {
    const encrypted = await encryptSecretValue(decrypted);
    await run("UPDATE app_settings SET value = ?, updated_at = datetime('now') WHERE key = ?", [encrypted, key]);
  }
  return decrypted;
}

export async function setEncryptedAppSetting(key: string, plaintext: string): Promise<void> {
  const trimmed = plaintext.trim();
  if (!trimmed) {
    await run("DELETE FROM app_settings WHERE key = ?", [key]);
    return;
  }
  const encrypted = await encryptSecretValue(trimmed);
  await run(
    "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    [key, encrypted],
  );
}

export async function hasEncryptedAppSetting(key: string): Promise<boolean> {
  const row = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", [key]);
  return Boolean(row?.value && row.value.trim().length > 0);
}

export async function deleteAppSetting(key: string): Promise<void> {
  await run("DELETE FROM app_settings WHERE key = ?", [key]);
}

function redactUrlForLog(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}/••••`;
  } catch {
    return "Configured endpoint";
  }
}

export async function getConfiguredWebhookUrl(): Promise<string> {
  const savedUrl = await getEncryptedAppSetting("webhook_url");
  if (savedUrl) return savedUrl;
  return (process.env.WEBHOOK_URL || "").trim();
}

export type WebhookEventType =
  | "job.scheduled"
  | "job.en_route"
  | "quote.sent"
  | "quote.approved"
  | "job.completed"
  | "invoice.overdue"
  | "invoice.paid"
  | "part.received"
  | "notification.sent"
  | "message.customer_received";

let lastOverdueSweepAt = 0;

export async function sweepOverdueInvoices(force = false): Promise<number> {
  const now = Date.now();
  if (!force && now - lastOverdueSweepAt < 120_000) return 0;
  lastOverdueSweepAt = now;
  try {
    const today = new Date().toISOString().split("T")[0];
    const candidates = await query<{
      id: string;
      identifier: string;
      customer_id: string;
      total: number;
      due_date: string;
    }>(
      `SELECT id, identifier, customer_id, total, due_date
       FROM invoices
       WHERE status = 'sent' AND COALESCE(due_date, '') != '' AND due_date < ?`,
      [today],
    );
    let count = 0;
    for (const inv of candidates) {
      await run("UPDATE invoices SET status = 'overdue', updated_at = datetime('now') WHERE id = ? AND status = 'sent'", [
        inv.id,
      ]);
      count++;
      void emitWebhookEvent("invoice.overdue", {
        invoice_id: inv.id,
        identifier: inv.identifier,
        customer_id: inv.customer_id,
        total: inv.total,
        due_date: inv.due_date,
        detected_by: "overdue_sweep",
      });
    }
    return count;
  } catch {
    return 0;
  }
}

export async function emitWebhookEvent(
  eventType: WebhookEventType,
  data: Record<string, unknown>,
): Promise<void> {
  const payload = {
    id: randomBytes(8).toString("hex"),
    event: eventType,
    timestamp: new Date().toISOString(),
    data,
  };
  const payloadJson = JSON.stringify(payload);

  try {
    const rawTarget = await getConfiguredWebhookUrl();
    if (!rawTarget) {
      await run(
        "INSERT INTO webhook_deliveries (event_type, target_url, payload_json, status, response_code, error_message) VALUES (?, '', ?, 'logged', 0, 'WEBHOOK_URL not configured')",
        [eventType, payloadJson],
      );
      return;
    }

    const check = validateWebhookUrl(rawTarget);
    const safeTarget = redactUrlForLog(rawTarget);
    if (!check.valid || !check.normalized) {
      await run(
        "INSERT INTO webhook_deliveries (event_type, target_url, payload_json, status, response_code, error_message) VALUES (?, ?, ?, 'blocked', 0, ?)",
        [eventType, safeTarget, payloadJson, check.reason || "Blocked URL"],
      );
      return;
    }

    const res = await fetch(check.normalized, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Rikin-Webhooks/1.0",
        "X-Rikin-Event": eventType,
      },
      body: payloadJson,
      signal: AbortSignal.timeout(5000),
    });

    await run(
      "INSERT INTO webhook_deliveries (event_type, target_url, payload_json, status, response_code, error_message) VALUES (?, ?, ?, ?, ?, ?)",
      [eventType, safeTarget, payloadJson, res.ok ? "delivered" : "failed", res.status, res.ok ? "" : `HTTP ${res.status}`],
    );
  } catch (err) {
    await run(
      "INSERT INTO webhook_deliveries (event_type, target_url, payload_json, status, response_code, error_message) VALUES (?, '', ?, 'failed', 0, ?)",
      [eventType, payloadJson, (err as Error).message.slice(0, 240)],
    ).catch(() => undefined);
  }
}

// ── Automatic Assigned-Van Stock Deduction Helper ──────────────────

export async function deductTechnicianVanStock(
  jobId: string,
  materialId: string,
  quantity: number,
): Promise<{ deductedLocationName: string | null; remainingInLocation: number | null }> {
  const qty = Number(quantity || 0);
  if (qty <= 0) return { deductedLocationName: null, remainingInLocation: null };

  const job = await get<{ technician_id: string | null }>("SELECT technician_id FROM jobs WHERE id = ?", [jobId]);
  let targetLoc: { id: string; name: string } | undefined;

  if (job?.technician_id) {
    targetLoc = await get<{ id: string; name: string }>(
      "SELECT id, name FROM locations WHERE technician_id = ? AND type = 'van' AND active = 1 LIMIT 1",
      [job.technician_id],
    );
  }
  if (!targetLoc) {
    targetLoc = await get<{ id: string; name: string }>(
      "SELECT id, name FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1",
    );
  }
  if (!targetLoc) return { deductedLocationName: null, remainingInLocation: null };

  const existing = await get<{ id: string; quantity: number }>(
    "SELECT id, quantity FROM location_stock WHERE location_id = ? AND material_id = ?",
    [targetLoc.id, materialId],
  );
  const nextQty = Math.max(0, Number(existing?.quantity || 0) - qty);
  if (existing) {
    await run(
      "UPDATE location_stock SET quantity = ?, updated_at = datetime('now') WHERE id = ?",
      [nextQty, existing.id],
    );
  } else {
    await run(
      "INSERT INTO location_stock (location_id, material_id, quantity) VALUES (?, ?, ?)",
      [targetLoc.id, materialId, nextQty],
    );
  }

  // Re-sync aggregate materials.in_stock from location_stock sum
  const sumRow = await get<{ total: number }>(
    "SELECT COALESCE(SUM(quantity), 0) AS total FROM location_stock WHERE material_id = ?",
    [materialId],
  );
  await run("UPDATE materials SET in_stock = ? WHERE id = ?", [sumRow?.total ?? 0, materialId]);

  return { deductedLocationName: targetLoc.name, remainingInLocation: nextQty };
}
