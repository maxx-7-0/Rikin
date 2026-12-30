import { get, getRawDatabase, query, run, runInTransactionSync } from "../db.js";
import { emitWebhookEvent, ensureSuiteMigrations, getWorkspaceSettings } from "../fsm-auth-webhooks.js";
import { triggerPaidInvoiceSync } from "../services/bigcapitalSync.js";
import { scheduleReviewRequestForInvoice } from "../routes/reviews.js";
import { ensureBillingPipelineSchema, nextPaddedInvoiceIdentifier } from "./billing-pipeline.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export type TicketPaymentMethod =
  | "cash"
  | "check"
  | "stripe_card"
  | "stripe_qr"
  | "stripe_terminal"
  | "customer_portal"
  | "external"
  | "customer_credit";
export type TicketPaymentStatus = "pending" | "succeeded" | "failed" | "voided" | "expired" | "refunded";
export type TicketBalanceStatus = "unpaid" | "partial" | "paid";
export type PaymentAllocationMode = "single" | "all_unpaid";

export interface TicketPaymentAllocationRow {
  id?: string;
  payment_id?: string;
  invoice_id: string;
  invoice_identifier?: string;
  amount_cents: number;
  created_at?: string;
}

export interface TicketPaymentRow {
  id: string;
  ticket_id: string | null;
  invoice_id: string | null;
  invoice_identifier?: string | null;
  credit_id?: string | null;
  method: TicketPaymentMethod;
  amount_cents: number;
  tendered_cents: number | null;
  change_due_cents: number | null;
  status: TicketPaymentStatus;
  check_number: string | null;
  check_photo_url: string | null;
  stripe_payment_intent_id: string | null;
  stripe_checkout_session_id: string | null;
  idempotency_key: string | null;
  collected_by_user_id: string | null;
  collected_by_name: string;
  collected_at: string;
  voided_by_user_id: string | null;
  voided_by_name?: string | null;
  voided_at: string | null;
  void_reason: string | null;
  notes: string | null;
  is_demo: number;
  allocation_mode?: PaymentAllocationMode;
  unallocated_excess_cents?: number;
  needs_admin_review?: number;
  allocations?: TicketPaymentAllocationRow[];
}

export interface TicketInvoicePaymentSummary {
  id: string;
  identifier: string;
  status: string;
  payment_status: TicketBalanceStatus;
  subtotal_cents: number;
  tax_rate: number;
  tax_cents: number;
  total_cents: number;
  amount_paid_cents: number;
  balance_due_cents: number;
  due_date: string;
  paid_date: string;
  created_at: string;
}

export interface TicketDraftInvoiceSummary {
  id: string;
  identifier: string;
  status: "draft";
  subtotal_cents: number;
  tax_rate: number;
  tax_cents: number;
  total_cents: number;
  due_date: string;
  created_at: string;
}

export interface TicketPaymentState {
  ticket_id: string;
  invoice_id: string | null;
  invoice_identifier: string | null;
  invoice_total_cents: number;
  amount_paid_cents: number;
  balance_due_cents: number;
  payment_status: TicketBalanceStatus;
  is_demo: boolean;
  invoices: TicketInvoicePaymentSummary[];
  draft_invoices: TicketDraftInvoiceSummary[];
  unassigned_payments: TicketPaymentRow[];
}

export interface TargetInvoiceResolution {
  id: string;
  identifier: string;
  customer_id: string;
  job_id: string;
  total: number;
  total_cents: number;
  amount_paid_cents: number;
  balance_due_cents: number;
  status: string;
  paid_date: string;
}

let paymentsSchemaDbRef: unknown = null;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (cols.length === 0) return;
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Conservative, idempotent repair pass for `ticket_payments.invoice_id`:
 * 1. Exact match against `invoice_payments` via `legacy_invoice_payment_id` or Stripe IDs.
 * 2. Fixes misbound succeeded payments whose amount exceeds their bound invoice's total when
 *    a unique unpaid/exact-amount active invoice exists on the same ticket.
 * 3. For remaining `invoice_id IS NULL` rows on a ticket, matches ONLY when an unambiguous
 *    exact amount match exists on a single active invoice; leaves unmatched/ambiguous rows NULL.
 */
export async function repairTicketPaymentInvoiceLinks(): Promise<void> {
  // Pass 1: Bind via exact legacy_invoice_payment_id or Stripe IDs from invoice_payments
  const ipMatches = await query<{
    tp_id: string;
    tp_invoice_id: string | null;
    tp_ticket_id: string | null;
    ip_invoice_id: string;
    inv_job_id: string | null;
  }>(
    `SELECT tp.id AS tp_id, tp.invoice_id AS tp_invoice_id, tp.ticket_id AS tp_ticket_id,
            ip.invoice_id AS ip_invoice_id, i.job_id AS inv_job_id
     FROM ticket_payments tp
     JOIN invoice_payments ip
       ON tp.legacy_invoice_payment_id = ip.id
       OR (COALESCE(ip.external_payment_id, '') != '' AND (
            ip.external_payment_id = tp.stripe_payment_intent_id
            OR ip.external_payment_id = tp.stripe_checkout_session_id
            OR ip.external_payment_id = ('tp_' || tp.id)
          ))
       OR (COALESCE(ip.reference, '') != '' AND (
            ip.reference = tp.stripe_checkout_session_id
            OR ip.reference = tp.stripe_payment_intent_id
          ))
     JOIN invoices i ON i.id = ip.invoice_id
     WHERE (tp.invoice_id IS NULL OR tp.invoice_id != ip.invoice_id)
       AND COALESCE(tp.allocation_mode, 'single') != 'all_unpaid'
       AND NOT EXISTS (
         SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id
       )`,
  );

  for (const m of ipMatches) {
    await run(
      `UPDATE ticket_payments
       SET invoice_id = ?,
           ticket_id = COALESCE(ticket_id, ?)
       WHERE id = ?`,
      [m.ip_invoice_id, m.inv_job_id, m.tp_id],
    );
  }

  // Pass 2: Repair misbound rows where amount_cents exceeds the linked invoice's total_cents
  // and a unique active invoice on the same ticket has that exact total_cents with $0 paid.
  const overboundRows = await query<{
    id: string;
    ticket_id: string;
    invoice_id: string;
    amount_cents: number;
    bound_total: number;
  }>(
    `SELECT tp.id, tp.ticket_id, tp.invoice_id, tp.amount_cents, COALESCE(i.total, 0) AS bound_total
     FROM ticket_payments tp
     JOIN invoices i ON i.id = tp.invoice_id
     WHERE tp.status = 'succeeded'
       AND tp.ticket_id IS NOT NULL
       AND COALESCE(tp.allocation_mode, 'single') != 'all_unpaid'
       AND tp.amount_cents > CAST(ROUND(COALESCE(i.total, 0) * 100) AS INTEGER)`,
  );

  for (const row of overboundRows) {
    const candidates = await query<{ id: string; total: number }>(
      `SELECT inv.id, inv.total
       FROM invoices inv
       WHERE inv.job_id = ?
         AND inv.id != ?
         AND inv.status NOT IN ('cancelled', 'draft')
         AND CAST(ROUND(COALESCE(inv.total, 0) * 100) AS INTEGER) = ?
         AND NOT EXISTS (
           SELECT 1 FROM ticket_payments other
           WHERE other.invoice_id = inv.id
             AND other.status = 'succeeded'
             AND other.id != ?
         )`,
      [row.ticket_id, row.invoice_id, row.amount_cents, row.id],
    );
    if (candidates.length === 1) {
      await run("UPDATE ticket_payments SET invoice_id = ? WHERE id = ?", [candidates[0].id, row.id]);
    }
  }

  // Pass 3: Unlinked ticket_payments (invoice_id IS NULL and not multi-allocated) — bind ONLY on unambiguous exact amount match
  const unlinkedRows = await query<{
    id: string;
    ticket_id: string;
    amount_cents: number;
    collected_at: string;
  }>(
    `SELECT id, ticket_id, amount_cents, collected_at
     FROM ticket_payments tp
     WHERE tp.invoice_id IS NULL
       AND tp.ticket_id IS NOT NULL
       AND tp.status IN ('succeeded', 'pending')
       AND COALESCE(tp.allocation_mode, 'single') != 'all_unpaid'
       AND NOT EXISTS (
         SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id
       )
     ORDER BY tp.collected_at ASC, tp.rowid ASC`,
  );

  for (const row of unlinkedRows) {
    const exactMatches = await query<{ id: string; total: number }>(
      `SELECT inv.id, inv.total
       FROM invoices inv
       WHERE inv.job_id = ?
         AND inv.status NOT IN ('cancelled', 'draft')
         AND CAST(ROUND(COALESCE(inv.total, 0) * 100) AS INTEGER) = ?
         AND COALESCE((
           SELECT SUM(tp2.amount_cents)
           FROM ticket_payments tp2
           WHERE tp2.invoice_id = inv.id AND tp2.status = 'succeeded'
         ), 0) = 0`,
      [row.ticket_id, row.amount_cents],
    );
    if (exactMatches.length === 1) {
      await run("UPDATE ticket_payments SET invoice_id = ? WHERE id = ?", [exactMatches[0].id, row.id]);
    }
    // If 0 or >1 matches, leave invoice_id NULL (unassigned) rather than guessing
  }
}

export async function ensureTicketPaymentsSchema(): Promise<void> {
  const db = getRawDatabase();
  if (paymentsSchemaDbRef === db) return;

  await ensureSuiteMigrations();
  await ensureBillingPipelineSchema();

  // Additive columns on jobs, invoices & materials for demo isolation, retail fallback, multi-payer safety, and payment status display
  await ensureColumn("jobs", "is_demo", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("jobs", "payment_status", "TEXT NOT NULL DEFAULT 'unpaid'");
  await ensureColumn("jobs", "billing_mode", "TEXT NOT NULL DEFAULT 'cod'");
  await ensureColumn("jobs", "payer_id", "TEXT");
  await ensureColumn("invoices", "bill_to_type", "TEXT NOT NULL DEFAULT 'customer'");
  await ensureColumn("materials", "retail_price", "REAL NOT NULL DEFAULT 0");
  await ensureColumn("job_materials", "retail_price_snapshot", "REAL NOT NULL DEFAULT 0");

  // Unified cent-precision payment ledger (includes 'external' & 'customer_credit' methods + credit_id)
  await run(`
    CREATE TABLE IF NOT EXISTS ticket_payments (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      ticket_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
      invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
      credit_id TEXT REFERENCES customer_credits(id) ON DELETE SET NULL,
      method TEXT NOT NULL CHECK(method IN ('cash', 'check', 'stripe_card', 'stripe_qr', 'stripe_terminal', 'customer_portal', 'external', 'customer_credit')),
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      tendered_cents INTEGER,
      change_due_cents INTEGER,
      status TEXT NOT NULL DEFAULT 'succeeded' CHECK(status IN ('pending', 'succeeded', 'failed', 'voided', 'expired', 'refunded')),
      check_number TEXT,
      check_photo_url TEXT,
      stripe_payment_intent_id TEXT,
      stripe_checkout_session_id TEXT,
      idempotency_key TEXT UNIQUE,
      collected_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      collected_by_name TEXT NOT NULL DEFAULT '',
      collected_at TEXT NOT NULL DEFAULT (datetime('now')),
      voided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      voided_at TEXT,
      void_reason TEXT,
      notes TEXT,
      is_demo INTEGER NOT NULL DEFAULT 0,
      legacy_invoice_payment_id TEXT UNIQUE,
      allocation_mode TEXT NOT NULL DEFAULT 'single',
      unallocated_excess_cents INTEGER NOT NULL DEFAULT 0,
      needs_admin_review INTEGER NOT NULL DEFAULT 0
    )
  `);

  // Safe idempotent migration for pre-existing databases whose `ticket_payments` CHECK constraint
  // did not yet include 'stripe_terminal' / 'external' / 'customer_credit' / 'expired' or allocation columns.
  // NOTE: SQLite ignores PRAGMA foreign_keys changes inside an active transaction, so toggle outside.
  const tableDdlRow = await get<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ticket_payments'",
  );
  const existingDdl = tableDdlRow?.sql || "";
  if (
    existingDdl &&
    (!existingDdl.includes("'stripe_terminal'") ||
      !existingDdl.includes("'external'") ||
      !existingDdl.includes("'customer_credit'") ||
      !existingDdl.includes("'expired'"))
  ) {
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      runInTransactionSync((rawDb) => {
        const existingCols = new Set(
          (rawDb.prepare("PRAGMA table_info(ticket_payments)").all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        );
        const colOr = (name: string, fallbackSql: string): string =>
          existingCols.has(name) ? name : fallbackSql;
        const coalescedOr = (name: string, fallbackSql: string): string =>
          existingCols.has(name) ? `COALESCE(${name}, ${fallbackSql})` : fallbackSql;

        rawDb.exec("DROP TABLE IF EXISTS ticket_payments_v3_tmp");
        rawDb.exec(`
          CREATE TABLE ticket_payments_v3_tmp (
            id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
            ticket_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
            invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
            credit_id TEXT REFERENCES customer_credits(id) ON DELETE SET NULL,
            method TEXT NOT NULL CHECK(method IN ('cash', 'check', 'stripe_card', 'stripe_qr', 'stripe_terminal', 'customer_portal', 'external', 'customer_credit')),
            amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
            tendered_cents INTEGER,
            change_due_cents INTEGER,
            status TEXT NOT NULL DEFAULT 'succeeded' CHECK(status IN ('pending', 'succeeded', 'failed', 'voided', 'expired', 'refunded')),
            check_number TEXT,
            check_photo_url TEXT,
            stripe_payment_intent_id TEXT,
            stripe_checkout_session_id TEXT,
            idempotency_key TEXT UNIQUE,
            collected_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            collected_by_name TEXT NOT NULL DEFAULT '',
            collected_at TEXT NOT NULL DEFAULT (datetime('now')),
            voided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            voided_at TEXT,
            void_reason TEXT,
            notes TEXT,
            is_demo INTEGER NOT NULL DEFAULT 0,
            legacy_invoice_payment_id TEXT UNIQUE,
            allocation_mode TEXT NOT NULL DEFAULT 'single',
            unallocated_excess_cents INTEGER NOT NULL DEFAULT 0,
            needs_admin_review INTEGER NOT NULL DEFAULT 0
          )
        `);
        rawDb.exec(`
          INSERT INTO ticket_payments_v3_tmp (
            id, ticket_id, invoice_id, credit_id, method, amount_cents, tendered_cents, change_due_cents,
            status, check_number, check_photo_url, stripe_payment_intent_id, stripe_checkout_session_id,
            idempotency_key, collected_by_user_id, collected_by_name, collected_at,
            voided_by_user_id, voided_at, void_reason, notes, is_demo, legacy_invoice_payment_id,
            allocation_mode, unallocated_excess_cents, needs_admin_review
          )
          SELECT
            id,
            ${colOr("ticket_id", "NULL")},
            ${colOr("invoice_id", "NULL")},
            ${colOr("credit_id", "NULL")},
            method,
            amount_cents,
            ${colOr("tendered_cents", "NULL")},
            ${colOr("change_due_cents", "NULL")},
            ${coalescedOr("status", "'succeeded'")},
            ${colOr("check_number", "NULL")},
            ${colOr("check_photo_url", "NULL")},
            ${colOr("stripe_payment_intent_id", "NULL")},
            ${colOr("stripe_checkout_session_id", "NULL")},
            ${colOr("idempotency_key", "NULL")},
            ${colOr("collected_by_user_id", "NULL")},
            ${coalescedOr("collected_by_name", "''")},
            ${coalescedOr("collected_at", "datetime('now')")},
            ${colOr("voided_by_user_id", "NULL")},
            ${colOr("voided_at", "NULL")},
            ${colOr("void_reason", "NULL")},
            ${colOr("notes", "NULL")},
            ${coalescedOr("is_demo", "0")},
            ${colOr("legacy_invoice_payment_id", "NULL")},
            ${coalescedOr("allocation_mode", "'single'")},
            ${coalescedOr("unallocated_excess_cents", "0")},
            ${coalescedOr("needs_admin_review", "0")}
          FROM ticket_payments
        `);
        rawDb.exec("DROP TABLE ticket_payments");
        rawDb.exec("ALTER TABLE ticket_payments_v3_tmp RENAME TO ticket_payments");
      });
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  } else {
    await ensureColumn("ticket_payments", "credit_id", "TEXT REFERENCES customer_credits(id) ON DELETE SET NULL");
    await ensureColumn("ticket_payments", "tendered_cents", "INTEGER");
    await ensureColumn("ticket_payments", "change_due_cents", "INTEGER");
    await ensureColumn("ticket_payments", "check_number", "TEXT");
    await ensureColumn("ticket_payments", "check_photo_url", "TEXT");
    await ensureColumn("ticket_payments", "stripe_payment_intent_id", "TEXT");
    await ensureColumn("ticket_payments", "stripe_checkout_session_id", "TEXT");
    await ensureColumn("ticket_payments", "idempotency_key", "TEXT");
    await ensureColumn("ticket_payments", "collected_by_user_id", "TEXT REFERENCES users(id) ON DELETE SET NULL");
    await ensureColumn("ticket_payments", "collected_by_name", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("ticket_payments", "collected_at", "TEXT NOT NULL DEFAULT (datetime('now'))");
    await ensureColumn("ticket_payments", "voided_by_user_id", "TEXT REFERENCES users(id) ON DELETE SET NULL");
    await ensureColumn("ticket_payments", "voided_at", "TEXT");
    await ensureColumn("ticket_payments", "void_reason", "TEXT");
    await ensureColumn("ticket_payments", "notes", "TEXT");
    await ensureColumn("ticket_payments", "is_demo", "INTEGER NOT NULL DEFAULT 0");
    await ensureColumn("ticket_payments", "legacy_invoice_payment_id", "TEXT");
    await ensureColumn("ticket_payments", "allocation_mode", "TEXT NOT NULL DEFAULT 'single'");
    await ensureColumn("ticket_payments", "unallocated_excess_cents", "INTEGER NOT NULL DEFAULT 0");
    await ensureColumn("ticket_payments", "needs_admin_review", "INTEGER NOT NULL DEFAULT 0");
  }

  // Multi-invoice payment allocations (1-to-many from ticket_payments -> invoices)
  await run(`
    CREATE TABLE IF NOT EXISTS ticket_payment_allocations (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      payment_id TEXT NOT NULL REFERENCES ticket_payments(id) ON DELETE CASCADE,
      invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(payment_id, invoice_id)
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_tpa_payment ON ticket_payment_allocations(payment_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_tpa_invoice ON ticket_payment_allocations(invoice_id)");

  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_ticket ON ticket_payments(ticket_id, collected_at DESC)");
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_invoice ON ticket_payments(invoice_id, collected_at DESC)");
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_credit ON ticket_payments(credit_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_pi ON ticket_payments(stripe_payment_intent_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_cs ON ticket_payments(stripe_checkout_session_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_status ON ticket_payments(status, is_demo)");

  // Idempotent backfill of legacy invoice_payments into ticket_payments (preserves exact invoice_id)
  const legacyRows = await query<{
    id: string;
    invoice_id: string;
    amount: number;
    method: string;
    reference: string;
    notes: string;
    paid_date: string;
    created_by: string;
    created_at: string;
    external_payment_id: string;
    job_id: string | null;
    job_is_demo: number | null;
  }>(
    `SELECT ip.id, ip.invoice_id, ip.amount, ip.method, ip.reference, ip.notes, ip.paid_date,
       ip.created_by, ip.created_at, COALESCE(ip.external_payment_id, '') AS external_payment_id,
       i.job_id, COALESCE(j.is_demo, 0) AS job_is_demo
     FROM invoice_payments ip
     JOIN invoices i ON i.id = ip.invoice_id
     LEFT JOIN jobs j ON j.id = i.job_id
     WHERE NOT EXISTS (
       SELECT 1 FROM ticket_payments tp
       WHERE tp.legacy_invoice_payment_id = ip.id
          OR (COALESCE(ip.external_payment_id, '') != '' AND (
               tp.stripe_payment_intent_id = ip.external_payment_id
               OR tp.stripe_checkout_session_id = ip.external_payment_id
               OR ('tp_' || tp.id) = ip.external_payment_id
             ))
     )`,
  );

  for (const row of legacyRows) {
    const cents = Math.max(1, Math.round(Number(row.amount || 0) * 100));
    const ext = (row.external_payment_id || "").trim();
    const ref = (row.reference || "").trim();
    const isPortal =
      ext.startsWith("cs_") ||
      ext.startsWith("pi_") ||
      (row.created_by || "").toLowerCase().includes("portal") ||
      (row.notes || "").toLowerCase().includes("customer portal");

    let mappedMethod: TicketPaymentMethod = "customer_portal";
    if (isPortal) mappedMethod = "customer_portal";
    else if (row.method === "cash") mappedMethod = "cash";
    else if (row.method === "check") mappedMethod = "check";
    else mappedMethod = "stripe_card";

    const piId = ext.startsWith("pi_") ? ext : null;
    const csId = ref.startsWith("cs_") ? ref : ext.startsWith("cs_") ? ext : null;
    const checkNum = mappedMethod === "check" && ref ? ref : null;
    const collectedAt = row.created_at || (row.paid_date ? `${row.paid_date}T12:00:00Z` : new Date().toISOString());

    await run(
      `INSERT OR IGNORE INTO ticket_payments
        (ticket_id, invoice_id, method, amount_cents, status, check_number,
         stripe_payment_intent_id, stripe_checkout_session_id,
         collected_by_name, collected_at, notes, is_demo, legacy_invoice_payment_id)
       VALUES (?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.job_id ?? null,
        row.invoice_id,
        mappedMethod,
        cents,
        checkNum,
        piId,
        csId,
        row.created_by || (isPortal ? "Customer Portal (Stripe)" : "Office"),
        collectedAt,
        row.notes || null,
        Number(row.job_is_demo || 0) ? 1 : 0,
        row.id,
      ],
    );
  }

  // Repair any NULL or misbound invoice_id values using exact conservative matching
  await repairTicketPaymentInvoiceLinks();

  // Idempotent backfill of existing single-invoice ticket_payments into ticket_payment_allocations
  await run(`
    INSERT OR IGNORE INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents, created_at)
    SELECT tp.id, tp.invoice_id, tp.amount_cents, tp.collected_at
    FROM ticket_payments tp
    JOIN invoices i ON i.id = tp.invoice_id
    WHERE tp.invoice_id IS NOT NULL
      AND tp.amount_cents > 0
      AND NOT EXISTS (
        SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id
      )
  `);

  paymentsSchemaDbRef = db;
}

/**
 * Parses numeric suffix from invoice identifier for FIFO tie-breaking (`INV-0011` -> 11, `INV-15` -> 15).
 */
export function parseNumericInvoiceSeq(identifier: string | null | undefined): number {
  const m = String(identifier || "").match(/(\d+)$/);
  if (!m) return Number.MAX_SAFE_INTEGER;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

/**
 * Auto-expires uncompleted pending Stripe intents / QR checkout sessions older than 24 hours.
 */
export async function expireStalePendingStripePayments(filter?: {
  ticketId?: string | null;
  invoiceId?: string | null;
}): Promise<number> {
  await ensureTicketPaymentsSchema();
  if (filter?.ticketId) {
    const res = await run(
      `UPDATE ticket_payments
       SET status = 'expired',
           notes = CASE WHEN COALESCE(notes, '') = '' THEN 'Expired after 24 hours without completion' ELSE notes END
       WHERE status = 'pending'
         AND method IN ('stripe_card', 'stripe_qr', 'stripe_terminal', 'customer_portal')
         AND ticket_id = ?
         AND datetime(collected_at) <= datetime('now', '-24 hours')`,
      [filter.ticketId],
    );
    return Number((res as { changes?: number })?.changes || 0);
  }
  if (filter?.invoiceId) {
    const res = await run(
      `UPDATE ticket_payments
       SET status = 'expired',
           notes = CASE WHEN COALESCE(notes, '') = '' THEN 'Expired after 24 hours without completion' ELSE notes END
       WHERE status = 'pending'
         AND method IN ('stripe_card', 'stripe_qr', 'stripe_terminal', 'customer_portal')
         AND (
           invoice_id = ?
           OR EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = ticket_payments.id AND a.invoice_id = ?)
         )
         AND datetime(collected_at) <= datetime('now', '-24 hours')`,
      [filter.invoiceId, filter.invoiceId],
    );
    return Number((res as { changes?: number })?.changes || 0);
  }
  const res = await run(
    `UPDATE ticket_payments
     SET status = 'expired',
         notes = CASE WHEN COALESCE(notes, '') = '' THEN 'Expired after 24 hours without completion' ELSE notes END
     WHERE status = 'pending'
       AND method IN ('stripe_card', 'stripe_qr', 'stripe_terminal', 'customer_portal')
       AND datetime(collected_at) <= datetime('now', '-24 hours')`,
  );
  return Number((res as { changes?: number })?.changes || 0);
}

/**
 * Fetches allocations grouped by payment_id for enriching payment history lists.
 */
export async function getPaymentAllocationsMap(
  paymentIds: string[],
): Promise<Map<string, TicketPaymentAllocationRow[]>> {
  const map = new Map<string, TicketPaymentAllocationRow[]>();
  const cleanIds = Array.from(new Set(paymentIds.filter(Boolean)));
  if (cleanIds.length === 0) return map;

  const placeholders = cleanIds.map(() => "?").join(", ");
  const rows = await query<{
    id: string;
    payment_id: string;
    invoice_id: string;
    invoice_identifier: string;
    amount_cents: number;
    created_at: string;
  }>(
    `SELECT tpa.id, tpa.payment_id, tpa.invoice_id, COALESCE(i.identifier, '') AS invoice_identifier,
            tpa.amount_cents, tpa.created_at
     FROM ticket_payment_allocations tpa
     LEFT JOIN invoices i ON i.id = tpa.invoice_id
     WHERE tpa.payment_id IN (${placeholders})
     ORDER BY CASE WHEN COALESCE(i.due_date, '') = '' THEN 1 ELSE 0 END ASC,
              COALESCE(i.due_date, '') ASC,
              tpa.rowid ASC`,
    cleanIds,
  );
  for (const r of rows) {
    const list = map.get(r.payment_id) || [];
    list.push({
      id: r.id,
      payment_id: r.payment_id,
      invoice_id: r.invoice_id,
      invoice_identifier: r.invoice_identifier,
      amount_cents: Number(r.amount_cents || 0),
      created_at: r.created_at,
    });
    map.set(r.payment_id, list);
  }
  return map;
}

/**
 * Sorts unpaid issued invoices in FIFO order: due_date ascending (empty last),
 * then numeric invoice sequence ascending, then created_at / id ascending.
 */
export function sortInvoicesFifo<T extends { id: string; identifier: string; due_date?: string | null; created_at?: string | null }>(
  invoices: T[],
): T[] {
  return [...invoices].sort((a, b) => {
    const da = (a.due_date || "").trim();
    const db = (b.due_date || "").trim();
    if (da && db && da !== db) return da.localeCompare(db);
    if (da && !db) return -1;
    if (!da && db) return 1;
    const seqA = parseNumericInvoiceSeq(a.identifier);
    const seqB = parseNumericInvoiceSeq(b.identifier);
    if (seqA !== seqB) return seqA - seqB;
    const ca = (a.created_at || "").trim();
    const cb = (b.created_at || "").trim();
    if (ca !== cb) return ca.localeCompare(cb);
    return a.id.localeCompare(b.id);
  });
}

export interface PlannedAllocation {
  invoice_id: string;
  invoice_identifier: string;
  amount_cents: number;
  balance_due_cents: number;
}

/**
 * Plans and validates single-invoice or multi-invoice ("all_unpaid") FIFO allocations for a payment.
 */
export async function planTicketPaymentAllocations(params: {
  ticketId: string;
  amountCents: number;
  allocationMode?: string | null;
  requestedInvoiceId?: string | null;
  explicitAllocations?: Array<{ invoice_id: string; amount_cents: number }> | null;
}): Promise<
  | {
      allocation_mode: PaymentAllocationMode;
      primary_invoice_id: string | null;
      primary_invoice_identifier: string;
      allocations: PlannedAllocation[];
      total_balance_due_cents: number;
    }
  | { error: string; status: 400 | 404 }
> {
  await ensureTicketPaymentsSchema();
  const state = await computeTicketPaymentState(params.ticketId);
  if (!state) return { error: "Ticket not found.", status: 404 };

  const amountCents = Math.round(Number(params.amountCents || 0));
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return { error: "Payment amount must be greater than $0.00.", status: 400 };
  }

  const rawMode = String(params.allocationMode || "").trim().toLowerCase();
  const rawInvId = String(params.requestedInvoiceId || "").trim();
  const isAllUnpaidRequested =
    rawMode === "all_unpaid" || rawInvId === "all_unpaid" || (Array.isArray(params.explicitAllocations) && params.explicitAllocations.length > 1);

  // Explicit allocations supplied by client (e.g., offline queue or pre-computed FIFO split)
  if (Array.isArray(params.explicitAllocations) && params.explicitAllocations.length > 0) {
    const byId = new Map(state.invoices.map((inv) => [inv.id, inv]));
    const dedup = new Map<string, number>();
    for (const item of params.explicitAllocations) {
      const invId = String(item?.invoice_id || "").trim();
      const cents = Math.round(Number(item?.amount_cents || 0));
      if (!invId || !Number.isFinite(cents) || cents <= 0) {
        return { error: "Each invoice allocation must specify a valid invoice_id and positive amount_cents.", status: 400 };
      }
      dedup.set(invId, (dedup.get(invId) || 0) + cents);
    }

    let sumCents = 0;
    let totalBal = 0;
    const planned: PlannedAllocation[] = [];
    for (const [invId, cents] of dedup.entries()) {
      const inv = byId.get(invId);
      if (!inv) {
        return { error: "One or more allocated invoices are not active issued invoices on this ticket.", status: 400 };
      }
      if (cents > inv.balance_due_cents) {
        return {
          error: `Allocated amount ($${(cents / 100).toFixed(2)}) exceeds remaining balance ($${(inv.balance_due_cents / 100).toFixed(2)}) on ${inv.identifier}.`,
          status: 400,
        };
      }
      sumCents += cents;
      totalBal += inv.balance_due_cents;
      planned.push({
        invoice_id: inv.id,
        invoice_identifier: inv.identifier,
        amount_cents: cents,
        balance_due_cents: inv.balance_due_cents,
      });
    }

    if (sumCents !== amountCents) {
      return {
        error: `Allocated invoice amounts ($${(sumCents / 100).toFixed(2)}) must equal payment total ($${(amountCents / 100).toFixed(2)}).`,
        status: 400,
      };
    }

    const mode: PaymentAllocationMode = planned.length > 1 || isAllUnpaidRequested ? "all_unpaid" : "single";
    return {
      allocation_mode: mode,
      primary_invoice_id: planned.length === 1 ? planned[0].invoice_id : null,
      primary_invoice_identifier:
        planned.length === 1
          ? planned[0].invoice_identifier
          : planned.map((p) => p.invoice_identifier).join(" + "),
      allocations: planned,
      total_balance_due_cents: totalBal,
    };
  }

  // Automatic FIFO All-Unpaid split across all issued unpaid invoices
  if (isAllUnpaidRequested) {
    const unpaid = sortInvoicesFifo(state.invoices.filter((inv) => inv.balance_due_cents > 0));
    if (unpaid.length === 0) {
      return { error: "There are no unpaid issued invoices remaining on this ticket.", status: 400 };
    }
    const totalUnpaidCents = unpaid.reduce((sum, inv) => sum + inv.balance_due_cents, 0);
    if (amountCents > totalUnpaidCents) {
      return {
        error: `Amount ($${(amountCents / 100).toFixed(2)}) exceeds total unpaid balance ($${(totalUnpaidCents / 100).toFixed(2)}) across active invoices.`,
        status: 400,
      };
    }

    let remaining = amountCents;
    const planned: PlannedAllocation[] = [];
    for (const inv of unpaid) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, inv.balance_due_cents);
      if (take > 0) {
        planned.push({
          invoice_id: inv.id,
          invoice_identifier: inv.identifier,
          amount_cents: take,
          balance_due_cents: inv.balance_due_cents,
        });
        remaining -= take;
      }
    }

    return {
      allocation_mode: planned.length > 1 ? "all_unpaid" : "single",
      primary_invoice_id: planned.length === 1 ? planned[0].invoice_id : null,
      primary_invoice_identifier:
        planned.length === 1
          ? planned[0].invoice_identifier
          : planned.map((p) => p.invoice_identifier).join(" + "),
      allocations: planned,
      total_balance_due_cents: totalUnpaidCents,
    };
  }

  // Single-invoice target resolution
  const resolved = await resolveTargetInvoiceForCollection(params.ticketId, rawInvId || null);
  if ("error" in resolved) return resolved;
  const inv = resolved.invoice;

  if (inv.total_cents > 0 && amountCents > inv.balance_due_cents) {
    return {
      error: `Amount exceeds remaining balance of $${(inv.balance_due_cents / 100).toFixed(2)} on ${inv.identifier}.`,
      status: 400,
    };
  }

  return {
    allocation_mode: "single",
    primary_invoice_id: inv.id,
    primary_invoice_identifier: inv.identifier,
    allocations: [
      {
        invoice_id: inv.id,
        invoice_identifier: inv.identifier,
        amount_cents: amountCents,
        balance_due_cents: inv.balance_due_cents,
      },
    ],
    total_balance_due_cents: inv.balance_due_cents,
  };
}

/**
 * Sync helper to compute an invoice's live succeeded paid cents & balance due using
 * `ticket_payment_allocations` with legacy fallback for single-invoice rows.
 */
export function getInvoiceLiveBalanceSync(
  db: ReturnType<typeof getRawDatabase>,
  invoiceId: string,
  excludePaymentId?: string | null,
): { total_cents: number; paid_cents: number; balance_due_cents: number; identifier: string; status: string } | null {
  const inv = db
    .prepare("SELECT id, identifier, status, COALESCE(total, 0) AS total FROM invoices WHERE id = ?")
    .get(invoiceId) as { id: string; identifier: string; status: string; total: number } | undefined;
  if (!inv) return null;

  const totalCents = Math.max(0, Math.round(Number(inv.total || 0) * 100));
  const row = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN src.status = 'succeeded' THEN src.alloc_cents ELSE 0 END), 0) AS paid_cents,
         COUNT(*) AS total_cnt
       FROM (
         SELECT tp.id, tp.status, tpa.amount_cents AS alloc_cents
         FROM ticket_payment_allocations tpa
         JOIN ticket_payments tp ON tp.id = tpa.payment_id
         WHERE tpa.invoice_id = ?
           AND (? IS NULL OR tp.id != ?)
         UNION ALL
         SELECT tp.id, tp.status, tp.amount_cents AS alloc_cents
         FROM ticket_payments tp
         WHERE tp.invoice_id = ?
           AND (? IS NULL OR tp.id != ?)
           AND NOT EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id)
       ) src`,
    )
    .get(
      invoiceId,
      excludePaymentId ?? null,
      excludePaymentId ?? null,
      invoiceId,
      excludePaymentId ?? null,
      excludePaymentId ?? null,
    ) as { paid_cents: number; total_cnt: number } | undefined;

  let paidCents = Math.max(0, Math.round(Number(row?.paid_cents || 0)));
  if (Number(row?.total_cnt || 0) === 0 && inv.status === "paid" && totalCents > 0) {
    paidCents = totalCents;
  }

  return {
    identifier: inv.identifier,
    status: inv.status,
    total_cents: totalCents,
    paid_cents: paidCents,
    balance_due_cents: Math.max(0, totalCents - paidCents),
  };
}

/**
 * Edge Case 3 — Race-safe atomic settlement of payment allocations:
 * Validates each planned allocation against each invoice's live remaining balance inside the transaction.
 * Never overpays an invoice whose balance dropped concurrently (e.g., paid simultaneously via Customer Portal).
 * Clamps allocations to live remaining balances and flags any unallocated excess cents for Admin review.
 */
export function settlePaymentAllocationsSafelySync(
  db: ReturnType<typeof getRawDatabase>,
  paymentId: string,
  fallbackInvoiceId: string | null,
  paymentAmountCents: number,
  ticketId: string | null,
): {
  settled_allocations: Array<{ invoice_id: string; invoice_identifier: string; amount_cents: number }>;
  unallocated_excess_cents: number;
  needs_admin_review: boolean;
} {
  let planned = db
    .prepare(
      `SELECT tpa.id, tpa.invoice_id, tpa.amount_cents, COALESCE(i.identifier, '') AS invoice_identifier
       FROM ticket_payment_allocations tpa
       LEFT JOIN invoices i ON i.id = tpa.invoice_id
       WHERE tpa.payment_id = ?
       ORDER BY tpa.rowid ASC`,
    )
    .all(paymentId) as Array<{ id: string; invoice_id: string; amount_cents: number; invoice_identifier: string }>;

  if (planned.length === 0 && fallbackInvoiceId) {
    db.prepare(
      "INSERT OR IGNORE INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)",
    ).run(paymentId, fallbackInvoiceId, Math.max(1, paymentAmountCents));
    planned = db
      .prepare(
        `SELECT tpa.id, tpa.invoice_id, tpa.amount_cents, COALESCE(i.identifier, '') AS invoice_identifier
         FROM ticket_payment_allocations tpa
         LEFT JOIN invoices i ON i.id = tpa.invoice_id
         WHERE tpa.payment_id = ?
         ORDER BY tpa.rowid ASC`,
      )
      .all(paymentId) as Array<{ id: string; invoice_id: string; amount_cents: number; invoice_identifier: string }>;
  }

  const settled: Array<{ invoice_id: string; invoice_identifier: string; amount_cents: number }> = [];
  let excessCents = 0;

  for (const alloc of planned) {
    const live = getInvoiceLiveBalanceSync(db, alloc.invoice_id, paymentId);
    const liveBal = live ? live.balance_due_cents : 0;
    const isBillable = live && live.status !== "cancelled" && live.status !== "draft";
    const applied = isBillable ? Math.min(alloc.amount_cents, liveBal) : 0;

    if (applied <= 0) {
      db.prepare("DELETE FROM ticket_payment_allocations WHERE id = ?").run(alloc.id);
      excessCents += alloc.amount_cents;
    } else if (applied < alloc.amount_cents) {
      db.prepare("UPDATE ticket_payment_allocations SET amount_cents = ? WHERE id = ?").run(applied, alloc.id);
      excessCents += alloc.amount_cents - applied;
      settled.push({
        invoice_id: alloc.invoice_id,
        invoice_identifier: live?.identifier || alloc.invoice_identifier,
        amount_cents: applied,
      });
    } else {
      settled.push({
        invoice_id: alloc.invoice_id,
        invoice_identifier: live?.identifier || alloc.invoice_identifier,
        amount_cents: applied,
      });
    }
  }

  const needsAdminReview = excessCents > 0;
  if (needsAdminReview) {
    const alertNote = `Admin Review Required: $${(excessCents / 100).toFixed(2)} of this $${(paymentAmountCents / 100).toFixed(2)} payment could not be allocated because an invoice balance changed before settlement (overpayment prevented). Issue a refund or Customer Account Credit.`;
    db.prepare(
      `UPDATE ticket_payments
       SET unallocated_excess_cents = ?,
           needs_admin_review = 1,
           notes = CASE
             WHEN COALESCE(notes, '') = '' THEN ?
             WHEN instr(notes, 'Admin Review Required:') > 0 THEN notes
             ELSE notes || ' · ' || ?
           END
       WHERE id = ?`,
    ).run(excessCents, alertNote, alertNote, paymentId);

    if (ticketId) {
      db.prepare("INSERT INTO job_notes (job_id, content, created_by) VALUES (?, ?, ?)").run(
        ticketId,
        alertNote,
        "System",
      );
    }
  }

  // Keep ticket_payments.invoice_id clean: single invoice if 1 settled allocation, NULL if split across multiple
  if (settled.length === 1) {
    db.prepare("UPDATE ticket_payments SET invoice_id = ? WHERE id = ?").run(settled[0].invoice_id, paymentId);
  } else if (settled.length > 1) {
    db.prepare("UPDATE ticket_payments SET invoice_id = NULL, allocation_mode = 'all_unpaid' WHERE id = ?").run(
      paymentId,
    );
  }

  return {
    settled_allocations: settled,
    unallocated_excess_cents: excessCents,
    needs_admin_review: needsAdminReview,
  };
}

async function nextInvoiceIdentifier(): Promise<string> {
  return nextPaddedInvoiceIdentifier();
}

/**
 * Finds the oldest unpaid active (non-draft, non-cancelled) invoice linked to a ticket,
 * or auto-creates a 'sent' invoice from the ticket's total / parts when zero active invoices exist.
 */
export async function ensureTicketInvoice(ticketId: string): Promise<{
  id: string;
  identifier: string;
  customer_id: string;
  job_id: string;
  total: number;
  status: string;
  paid_date: string;
} | null> {
  await ensureTicketPaymentsSchema();

  const activeInvoices = await query<{
    id: string;
    identifier: string;
    customer_id: string;
    job_id: string;
    total: number;
    status: string;
    paid_date: string;
  }>(
    `SELECT id, identifier, customer_id, job_id, total, status, paid_date
     FROM invoices
     WHERE job_id = ?
       AND COALESCE(bill_to_type, 'customer') = 'customer'
       AND status NOT IN ('cancelled', 'draft')
     ORDER BY created_at ASC, rowid ASC`,
    [ticketId],
  );

  if (activeInvoices.length > 0) {
    // Prefer oldest unpaid active invoice
    for (const inv of activeInvoices) {
      const summary = await getUnifiedInvoicePaymentSummary(inv.id, Number(inv.total || 0), inv.status);
      if (summary.balance_due_cents > 0) return inv;
    }
    return activeInvoices[activeInvoices.length - 1];
  }

  const job = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    price: number;
    notes: string;
    billing_mode?: string;
    payer_id?: string | null;
    suppress_auto_customer_invoice?: number | null;
    service_type_name: string | null;
  }>(
    `SELECT j.id, j.identifier, j.customer_id, COALESCE(j.price, 0) AS price, COALESCE(j.notes, '') AS notes,
       COALESCE(j.billing_mode, 'cod') AS billing_mode, j.payer_id,
       bp.suppress_auto_customer_invoice,
       st.name AS service_type_name
     FROM jobs j
     LEFT JOIN billing_payers bp ON bp.id = j.payer_id
     LEFT JOIN service_types st ON st.id = j.service_type_id
     WHERE j.id = ?`,
    [ticketId],
  );
  if (!job) return null;

  // Suppress automatic customer invoice generation on non-COD tickets when payer suppresses auto customer invoicing
  if (
    String(job.billing_mode || "cod").toLowerCase() !== "cod" &&
    (job.suppress_auto_customer_invoice === null ||
      job.suppress_auto_customer_invoice === undefined ||
      Number(job.suppress_auto_customer_invoice) === 1)
  ) {
    return null;
  }

  const ws = await getWorkspaceSettings();
  const identifier = await nextInvoiceIdentifier();
  const dueDate = new Date(Date.now() + ws.default_payment_terms_days * 86400000).toISOString().split("T")[0];

  const jobPrice = Math.round(Number(job.price || 0) * 100) / 100;
  const lineItems: Array<{ description: string; quantity: number; unit_price: number; total: number }> = [];
  let subtotal = 0;
  let taxRate = 0;

  if (jobPrice > 0) {
    subtotal = jobPrice;
    taxRate = 0;
    lineItems.push({
      description: `${job.service_type_name || "Service Visit"} (${job.identifier})`,
      quantity: 1,
      unit_price: jobPrice,
      total: jobPrice,
    });
  } else {
    const mats = await query<{ name: string; quantity: number; unit_price: number; unit_cost: number }>(
      `SELECT COALESCE(m.name, 'Part') AS name, jm.quantity,
         COALESCE(
           NULLIF(jm.retail_price_snapshot, 0),
           NULLIF(m.retail_price, 0),
           NULLIF(jm.unit_cost, 0),
           NULLIF(m.unit_cost, 0),
           0
         ) AS unit_price,
         COALESCE(jm.unit_cost, m.unit_cost, 0) AS unit_cost
       FROM job_materials jm
       LEFT JOIN materials m ON m.id = jm.material_id
       WHERE jm.job_id = ?`,
      [ticketId],
    );
    for (const m of mats) {
      const qty = Math.max(1, Number(m.quantity || 1));
      const price = Math.round(Number(m.unit_price || m.unit_cost || 0) * 100) / 100;
      if (price <= 0) continue;
      const lineTotal = Math.round(qty * price * 100) / 100;
      subtotal += lineTotal;
      lineItems.push({ description: m.name, quantity: qty, unit_price: price, total: lineTotal });
    }
    subtotal = Math.round(subtotal * 100) / 100;
    taxRate = subtotal > 0 ? ws.default_tax_rate : 0;
  }

  const taxAmount = Math.round(subtotal * (taxRate / 100) * 100) / 100;
  const total = Math.round((subtotal + taxAmount) * 100) / 100;

  const created = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    job_id: string;
    total: number;
    status: string;
    paid_date: string;
  }>(
    `INSERT INTO invoices (identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date)
     VALUES (?, ?, ?, 'sent', ?, ?, ?, ?, ?, ?)
     RETURNING id, identifier, customer_id, job_id, total, status, paid_date`,
    [
      identifier,
      job.customer_id,
      job.id,
      subtotal,
      taxRate,
      taxAmount,
      total,
      `Auto-created for ${job.identifier}`,
      dueDate,
    ],
  );

  if (created) {
    for (const li of lineItems) {
      await run(
        "INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total) VALUES (?, ?, ?, ?, ?)",
        [created.id, li.description, li.quantity, li.unit_price, li.total],
      );
    }
    // Link any unlinked payments on this zero-invoice ticket to the newly created invoice
    const unlinked = await query<{ id: string; amount_cents: number }>(
      `SELECT id, amount_cents FROM ticket_payments
       WHERE ticket_id = ? AND invoice_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = ticket_payments.id)`,
      [ticketId],
    );
    for (const u of unlinked) {
      await run("UPDATE ticket_payments SET invoice_id = ? WHERE id = ?", [created.id, u.id]);
      await run(
        "INSERT OR IGNORE INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)",
        [u.id, created.id, u.amount_cents],
      );
    }
  }

  return created ?? null;
}

/**
 * Resolves and validates the target invoice for a payment collection request:
 * - If `requestedInvoiceId` is supplied, validates it belongs to `ticketId` and is active (not draft/cancelled).
 * - Otherwise picks the oldest unpaid active invoice, or auto-creates one if zero active invoices exist.
 */
export async function resolveTargetInvoiceForCollection(
  ticketId: string,
  requestedInvoiceId?: string | null,
): Promise<{ invoice: TargetInvoiceResolution } | { error: string; status: 400 | 404 }> {
  await ensureTicketPaymentsSchema();

  const cleanRequested = (requestedInvoiceId || "").trim();
  if (cleanRequested) {
    const inv = await get<{
      id: string;
      identifier: string;
      customer_id: string;
      job_id: string;
      bill_to_type?: string;
      total: number;
      status: string;
      paid_date: string;
    }>(
      `SELECT id, identifier, customer_id, job_id, COALESCE(bill_to_type, 'customer') AS bill_to_type,
              total, status, paid_date
       FROM invoices
       WHERE id = ? AND job_id = ?`,
      [cleanRequested, ticketId],
    );
    if (!inv) {
      return { error: "Selected invoice does not belong to this ticket.", status: 404 };
    }
    if (String(inv.bill_to_type || "customer").toLowerCase() === "payer") {
      return {
        error: "Third-party payer invoices cannot be charged through customer payment channels.",
        status: 400,
      };
    }
    if (inv.status === "cancelled" || inv.status === "draft") {
      return {
        error: "Payments can only be collected on Sent or Overdue invoices (Draft and Cancelled invoices are excluded).",
        status: 400,
      };
    }
    const summary = await getUnifiedInvoicePaymentSummary(inv.id, Number(inv.total || 0), inv.status);
    const totalCents = Math.max(0, Math.round(Number(inv.total || 0) * 100));
    return {
      invoice: {
        ...inv,
        total_cents: totalCents,
        amount_paid_cents: summary.amount_paid_cents,
        balance_due_cents: summary.balance_due_cents,
      },
    };
  }

  const ensured = await ensureTicketInvoice(ticketId);
  if (!ensured) {
    const jobExists = await get<{ id: string }>("SELECT id FROM jobs WHERE id = ?", [ticketId]);
    if (!jobExists) return { error: "Ticket not found.", status: 404 };
    return { error: "No issued customer invoice exists on this ticket.", status: 400 };
  }
  const summary = await getUnifiedInvoicePaymentSummary(ensured.id, Number(ensured.total || 0), ensured.status);
  const totalCents = Math.max(0, Math.round(Number(ensured.total || 0) * 100));
  return {
    invoice: {
      ...ensured,
      total_cents: totalCents,
      amount_paid_cents: summary.amount_paid_cents,
      balance_due_cents: summary.balance_due_cents,
    },
  };
}

/**
 * Computes invoice-level and ticket-rollup payment totals without mutating DB state.
 * - Counts ONLY active billable invoices (`status NOT IN ('cancelled', 'draft')`).
 * - Scopes every invoice's paid sum strictly to `ticket_payments WHERE invoice_id = invoice.id AND status = 'succeeded'`.
 * - Ticket rollup sums across all active invoices (never subtracts ticket-wide payments from a single invoice).
 * - Falls back to job price / materials + unassigned (`invoice_id IS NULL`) payments only when zero active invoices exist.
 */
export async function computeTicketPaymentState(ticketId: string): Promise<TicketPaymentState | null> {
  await ensureTicketPaymentsSchema();
  await expireStalePendingStripePayments({ ticketId });

  const job = await get<{ id: string; price: number; is_demo: number; billing_mode?: string }>(
    "SELECT id, COALESCE(price, 0) AS price, COALESCE(is_demo, 0) AS is_demo, COALESCE(billing_mode, 'cod') AS billing_mode FROM jobs WHERE id = ?",
    [ticketId],
  );
  if (!job) return null;

  const todayIso = new Date().toISOString().split("T")[0];

  const [activeInvoices, rawDraftInvoices, unassignedPayments] = await Promise.all([
    query<{
      id: string;
      identifier: string;
      subtotal: number;
      tax_rate: number;
      tax_amount: number;
      total: number;
      status: string;
      due_date: string;
      paid_date: string;
      created_at: string;
    }>(
      `SELECT id, identifier, COALESCE(subtotal, 0) AS subtotal, COALESCE(tax_rate, 0) AS tax_rate,
              COALESCE(tax_amount, 0) AS tax_amount, COALESCE(total, 0) AS total, status,
              COALESCE(due_date, '') AS due_date, COALESCE(paid_date, '') AS paid_date,
              COALESCE(created_at, '') AS created_at
       FROM invoices
       WHERE job_id = ?
         AND COALESCE(bill_to_type, 'customer') = 'customer'
         AND status NOT IN ('cancelled', 'draft')
       ORDER BY created_at ASC, rowid ASC`,
      [ticketId],
    ),
    query<{
      id: string;
      identifier: string;
      subtotal: number;
      tax_rate: number;
      tax_amount: number;
      total: number;
      due_date: string;
      created_at: string;
    }>(
      `SELECT id, identifier, COALESCE(subtotal, 0) AS subtotal, COALESCE(tax_rate, 0) AS tax_rate,
              COALESCE(tax_amount, 0) AS tax_amount, COALESCE(total, 0) AS total,
              COALESCE(due_date, '') AS due_date, COALESCE(created_at, '') AS created_at
       FROM invoices
       WHERE job_id = ?
         AND COALESCE(bill_to_type, 'customer') = 'customer'
         AND status = 'draft'
       ORDER BY created_at DESC, rowid DESC`,
      [ticketId],
    ),
    query<TicketPaymentRow>(
      `SELECT tp.*, NULL AS invoice_identifier, u.display_name AS voided_by_name
       FROM ticket_payments tp
       LEFT JOIN users u ON u.id = tp.voided_by_user_id
       WHERE tp.ticket_id = ?
         AND tp.invoice_id IS NULL
         AND tp.status = 'succeeded'
         AND NOT EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id)
       ORDER BY tp.collected_at DESC`,
      [ticketId],
    ),
  ]);

  const draftSummaries: TicketDraftInvoiceSummary[] = rawDraftInvoices.map((d) => ({
    id: d.id,
    identifier: d.identifier,
    status: "draft",
    subtotal_cents: Math.round(Number(d.subtotal || 0) * 100),
    tax_rate: Number(d.tax_rate || 0),
    tax_cents: Math.round(Number(d.tax_amount || 0) * 100),
    total_cents: Math.max(0, Math.round(Number(d.total || 0) * 100)),
    due_date: d.due_date,
    created_at: d.created_at,
  }));

  if (activeInvoices.length > 0) {
    const invoiceSummaries: TicketInvoicePaymentSummary[] = [];

    for (const inv of activeInvoices) {
      const subtotalCents = Math.round(Number(inv.subtotal || 0) * 100);
      const taxCents = Math.round(Number(inv.tax_amount || 0) * 100);
      const totalCents = Math.max(0, Math.round(Number(inv.total || 0) * 100));
      const payRow = await get<{ paid_cents: number; succeeded_cnt: number; total_cnt: number }>(
        `SELECT
           COALESCE(SUM(CASE WHEN src.status = 'succeeded' THEN src.alloc_cents ELSE 0 END), 0) AS paid_cents,
           COALESCE(SUM(CASE WHEN src.status = 'succeeded' THEN 1 ELSE 0 END), 0) AS succeeded_cnt,
           COUNT(*) AS total_cnt
         FROM (
           SELECT tp.id, tp.status, tpa.amount_cents AS alloc_cents
           FROM ticket_payment_allocations tpa
           JOIN ticket_payments tp ON tp.id = tpa.payment_id
           WHERE tpa.invoice_id = ?
           UNION ALL
           SELECT tp.id, tp.status, tp.amount_cents AS alloc_cents
           FROM ticket_payments tp
           WHERE tp.invoice_id = ?
             AND NOT EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id)
         ) src`,
        [inv.id, inv.id],
      );

      const totalCnt = Number(payRow?.total_cnt || 0);
      let paidCents = Math.max(0, Math.round(Number(payRow?.paid_cents || 0)));

      // Respect legacy invoices manually marked paid with 0 ledger rows ever created
      if (totalCnt === 0 && inv.status === "paid" && totalCents > 0) {
        paidCents = totalCents;
      }

      const balanceDueCents = Math.max(0, totalCents - paidCents);
      let invPaymentStatus: TicketBalanceStatus = "unpaid";
      let effectiveStatus = inv.status;
      if (balanceDueCents === 0 && totalCents > 0 && (paidCents > 0 || (totalCnt === 0 && inv.status === "paid"))) {
        invPaymentStatus = "paid";
        effectiveStatus = "paid";
      } else if (paidCents > 0) {
        invPaymentStatus = "partial";
        effectiveStatus = "partial";
      } else {
        effectiveStatus = inv.due_date && inv.due_date < todayIso ? "overdue" : "sent";
      }

      invoiceSummaries.push({
        id: inv.id,
        identifier: inv.identifier,
        status: effectiveStatus,
        payment_status: invPaymentStatus,
        subtotal_cents: subtotalCents,
        tax_rate: Number(inv.tax_rate || 0),
        tax_cents: taxCents,
        total_cents: totalCents,
        amount_paid_cents: paidCents,
        balance_due_cents: balanceDueCents,
        due_date: inv.due_date,
        paid_date: inv.paid_date,
        created_at: inv.created_at,
      });
    }

    const ticketTotalCents = invoiceSummaries.reduce((sum, i) => sum + i.total_cents, 0);
    const ticketPaidCents = invoiceSummaries.reduce((sum, i) => sum + i.amount_paid_cents, 0);
    const ticketBalanceDueCents = invoiceSummaries.reduce((sum, i) => sum + i.balance_due_cents, 0);

    let paymentStatus: TicketBalanceStatus = "unpaid";
    if (ticketBalanceDueCents === 0 && ticketTotalCents > 0) {
      paymentStatus = "paid";
    } else if (ticketPaidCents > 0) {
      paymentStatus = "partial";
    }

    // Default primary invoice points to oldest unpaid active invoice (or newest active invoice when all paid)
    const primaryInvoice =
      invoiceSummaries.find((i) => i.balance_due_cents > 0) || invoiceSummaries[invoiceSummaries.length - 1];

    return {
      ticket_id: ticketId,
      invoice_id: primaryInvoice?.id ?? null,
      invoice_identifier: primaryInvoice?.identifier ?? null,
      invoice_total_cents: ticketTotalCents,
      amount_paid_cents: ticketPaidCents,
      balance_due_cents: ticketBalanceDueCents,
      payment_status: paymentStatus,
      is_demo: Boolean(job.is_demo),
      invoices: invoiceSummaries,
      draft_invoices: draftSummaries,
      unassigned_payments: unassignedPayments,
    };
  }

  // If the ticket has Draft invoice(s) and ZERO issued invoices, exclude Drafts from ticket Balance Due!
  if (draftSummaries.length > 0) {
    return {
      ticket_id: ticketId,
      invoice_id: null,
      invoice_identifier: null,
      invoice_total_cents: 0,
      amount_paid_cents: 0,
      balance_due_cents: 0,
      payment_status: "unpaid",
      is_demo: Boolean(job.is_demo),
      invoices: [],
      draft_invoices: draftSummaries,
      unassigned_payments: unassignedPayments,
    };
  }

  // Zero non-cancelled customer invoices fallback:
  // On non-COD tickets (home_warranty / oem_warranty / recall), customer owes $0.00 until a customer invoice is issued.
  const isNonCodTicket = String(job.billing_mode || "cod").toLowerCase() !== "cod";
  const ticketTotalCents = isNonCodTicket ? 0 : Math.max(0, Math.round(Number(job.price || 0) * 100));

  const paidRow = await get<{ paid_cents: number }>(
    `SELECT COALESCE(SUM(amount_cents), 0) AS paid_cents
     FROM ticket_payments
     WHERE status = 'succeeded' AND ticket_id = ? AND invoice_id IS NULL`,
    [ticketId],
  );
  const amountPaidCents = Math.max(0, Math.round(Number(paidRow?.paid_cents || 0)));
  const balanceDueCents = Math.max(0, ticketTotalCents - amountPaidCents);

  let paymentStatus: TicketBalanceStatus = "unpaid";
  if (balanceDueCents === 0 && ticketTotalCents > 0 && amountPaidCents > 0) {
    paymentStatus = "paid";
  } else if (amountPaidCents > 0) {
    paymentStatus = "partial";
  }

  return {
    ticket_id: ticketId,
    invoice_id: null,
    invoice_identifier: null,
    invoice_total_cents: ticketTotalCents,
    amount_paid_cents: amountPaidCents,
    balance_due_cents: balanceDueCents,
    payment_status: paymentStatus,
    is_demo: Boolean(job.is_demo),
    invoices: [],
    draft_invoices: [],
    unassigned_payments: [],
  };
}

/**
 * Shared ledger recalculation helper:
 * - Calculates per-invoice balances across EVERY active (non-draft, non-cancelled) invoice on the ticket
 * - Updates each invoice's own status ('paid' | 'partial' | 'sent' | 'overdue') and triggers paid hooks once per newly paid invoice
 * - Computes the ticket rollup (`unpaid` | `partial` | `paid`) and persists `jobs.payment_status`
 */
export async function recalculateTicketPaymentState(
  ticketId: string,
  options?: { latestPaidDate?: string; origin?: string; paymentMethod?: string; stripeSessionId?: string },
): Promise<TicketPaymentState | null> {
  await ensureTicketPaymentsSchema();

  const state = await computeTicketPaymentState(ticketId);
  if (!state) return null;

  await run("UPDATE jobs SET payment_status = ?, updated_at = datetime('now') WHERE id = ?", [
    state.payment_status,
    ticketId,
  ]);

  const todayIso = new Date().toISOString().split("T")[0];

  if (state.invoices.length > 0) {
    const metaRows = await query<{ id: string; customer_id: string; status: string }>(
      "SELECT id, customer_id, status FROM invoices WHERE job_id = ? AND status NOT IN ('cancelled', 'draft')",
      [ticketId],
    );
    const metaByInvId = new Map(metaRows.map((r) => [r.id, r]));

    for (const inv of state.invoices) {
      const dbMeta = metaByInvId.get(inv.id);
      const dbStatus = dbMeta?.status || inv.status;
      let nextStatus = dbStatus;

      if (inv.payment_status === "paid" && inv.total_cents > 0) {
        nextStatus = "paid";
        const pd = options?.latestPaidDate || inv.paid_date || todayIso;
        if (dbStatus !== "paid") {
          await run(
            "UPDATE invoices SET status = 'paid', paid_date = ?, updated_at = datetime('now') WHERE id = ?",
            [pd, inv.id],
          );
          inv.status = "paid";
          inv.paid_date = pd;
          if (!state.is_demo) {
            triggerPaidInvoiceSync(inv.id);
            void emitWebhookEvent("invoice.paid", {
              invoice_id: inv.id,
              identifier: inv.identifier,
              customer_id: dbMeta?.customer_id || "",
              ticket_id: ticketId,
              amount_paid: inv.amount_paid_cents / 100,
              payment_method: options?.paymentMethod || "in_app",
              stripe_session_id: options?.stripeSessionId || undefined,
            });
            await scheduleReviewRequestForInvoice({
              invoiceId: inv.id,
              triggerEvent: "invoice_paid",
              origin: options?.origin,
            });
          }
        }
      } else if (inv.payment_status === "partial") {
        nextStatus = "partial";
        if (dbStatus !== "partial" || inv.paid_date) {
          await run(
            "UPDATE invoices SET status = 'partial', paid_date = '', updated_at = datetime('now') WHERE id = ?",
            [inv.id],
          );
          inv.status = "partial";
          inv.paid_date = "";
        }
      } else {
        // Unpaid ($0 paid) -> derive sent vs overdue
        nextStatus = inv.due_date && inv.due_date < todayIso ? "overdue" : "sent";
        if (dbStatus !== nextStatus || inv.paid_date) {
          await run(
            "UPDATE invoices SET status = ?, paid_date = '', updated_at = datetime('now') WHERE id = ?",
            [nextStatus, inv.id],
          );
          inv.status = nextStatus;
          inv.paid_date = "";
        }
      }
    }
  }

  return state;
}

/**
 * Unified invoice summary backed strictly by `ticket_payments WHERE invoice_id = ?`
 * (used by Customer Portal, Invoices list/detail, and Analytics).
 */
export async function getUnifiedInvoicePaymentSummary(
  invoiceId: string,
  total: number,
  status: string,
): Promise<{
  amount_paid: number;
  balance_due: number;
  amount_paid_cents: number;
  balance_due_cents: number;
  payment_count: number;
  payment_status: TicketBalanceStatus;
}> {
  await ensureTicketPaymentsSchema();
  const totalCents = Math.max(0, Math.round(Number(total || 0) * 100));

  const row = await get<{ paid_cents: number; succeeded_cnt: number; total_cnt: number }>(
    `SELECT
       COALESCE(SUM(CASE WHEN src.status = 'succeeded' THEN src.alloc_cents ELSE 0 END), 0) AS paid_cents,
       COALESCE(SUM(CASE WHEN src.status = 'succeeded' THEN 1 ELSE 0 END), 0) AS succeeded_cnt,
       COUNT(*) AS total_cnt
     FROM (
       SELECT tp.id, tp.status, tpa.amount_cents AS alloc_cents
       FROM ticket_payment_allocations tpa
       JOIN ticket_payments tp ON tp.id = tpa.payment_id
       WHERE tpa.invoice_id = ?
       UNION ALL
       SELECT tp.id, tp.status, tp.amount_cents AS alloc_cents
       FROM ticket_payments tp
       WHERE tp.invoice_id = ?
         AND NOT EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id)
     ) src`,
    [invoiceId, invoiceId],
  );

  const succeededCnt = Number(row?.succeeded_cnt || 0);
  const totalCnt = Number(row?.total_cnt || 0);
  let paidCents = Math.max(0, Math.round(Number(row?.paid_cents || 0)));

  // Only treat an invoice as manually paid if it has zero ledger rows at all
  if (totalCnt === 0 && status === "paid" && totalCents > 0) {
    paidCents = totalCents;
  }

  const balanceCents = Math.max(0, totalCents - paidCents);
  const paymentStatus: TicketBalanceStatus =
    balanceCents === 0 && totalCents > 0 && (paidCents > 0 || (totalCnt === 0 && status === "paid"))
      ? "paid"
      : paidCents > 0
        ? "partial"
        : "unpaid";

  return {
    amount_paid: Math.round(paidCents) / 100,
    balance_due: Math.round(balanceCents) / 100,
    amount_paid_cents: paidCents,
    balance_due_cents: balanceCents,
    payment_count: succeededCnt,
    payment_status: paymentStatus,
  };
}

/**
 * Reconciles an invoice (and its linked ticket if any) against the unified `ticket_payments` ledger,
 * returning THIS specific invoice's updated paid/balance/status values.
 */
export async function reconcileUnifiedInvoiceBalance(
  invoiceId: string,
  latestPaidDate?: string,
): Promise<{ amount_paid: number; balance_due: number; status: string } | null> {
  await ensureTicketPaymentsSchema();
  const inv = await get<{
    id: string;
    job_id: string | null;
    total: number;
    status: string;
    due_date: string;
    paid_date: string;
    bill_to_type: string;
  }>(
    `SELECT id, job_id, total, status,
            COALESCE(due_date, '') AS due_date,
            COALESCE(paid_date, '') AS paid_date,
            COALESCE(bill_to_type, 'customer') AS bill_to_type
     FROM invoices WHERE id = ?`,
    [invoiceId],
  );
  if (!inv) return null;

  const isPayerInvoice = String(inv.bill_to_type || "customer").toLowerCase() === "payer";

  if (inv.job_id && !isPayerInvoice) {
    await recalculateTicketPaymentState(inv.job_id, { latestPaidDate });
    const refreshed = await get<{ total: number; status: string }>(
      "SELECT total, status FROM invoices WHERE id = ?",
      [invoiceId],
    );
    const invSummary = await getUnifiedInvoicePaymentSummary(
      invoiceId,
      Number(refreshed?.total ?? inv.total ?? 0),
      refreshed?.status || inv.status,
    );
    return {
      amount_paid: invSummary.amount_paid,
      balance_due: invSummary.balance_due,
      status: refreshed?.status || inv.status,
    };
  }

  const summary = await getUnifiedInvoicePaymentSummary(inv.id, Number(inv.total || 0), inv.status);
  let nextStatus = inv.status;
  const todayIso = new Date().toISOString().split("T")[0];

  if (inv.status !== "cancelled" && inv.status !== "draft") {
    if (summary.payment_status === "paid" && Math.round(Number(inv.total || 0) * 100) > 0) {
      nextStatus = "paid";
      const pd = latestPaidDate || inv.paid_date || todayIso;
      if (isPayerInvoice) {
        await run(
          "UPDATE invoices SET status = 'paid', auth_status = 'paid', paid_date = ?, updated_at = datetime('now') WHERE id = ?",
          [pd, invoiceId],
        );
      } else {
        await run("UPDATE invoices SET status = 'paid', paid_date = ?, updated_at = datetime('now') WHERE id = ?", [
          pd,
          invoiceId,
        ]);
      }
    } else if (summary.payment_status === "partial") {
      nextStatus = "partial";
      await run("UPDATE invoices SET status = 'partial', paid_date = '', updated_at = datetime('now') WHERE id = ?", [
        invoiceId,
      ]);
    } else if (inv.status === "paid" || inv.status === "partial") {
      nextStatus = inv.due_date && inv.due_date < todayIso ? "overdue" : "sent";
      await run("UPDATE invoices SET status = ?, paid_date = '', updated_at = datetime('now') WHERE id = ?", [
        nextStatus,
        invoiceId,
      ]);
    }
  }
  return { amount_paid: summary.amount_paid, balance_due: summary.balance_due, status: nextStatus };
}

/**
 * Idempotently records or finalizes a verified Stripe payment (from webhook or direct Stripe retrieve)
 * across BOTH in-app ticket payments (`stripe_card`, `stripe_qr`) and Customer Portal payments (`customer_portal`).
 */
export async function finalizeVerifiedStripePayment(params: {
  paymentId?: string | null;
  ticketId?: string | null;
  invoiceId?: string | null;
  amountCents: number;
  method: "stripe_card" | "stripe_qr" | "stripe_terminal" | "customer_portal";
  paymentIntentId?: string | null;
  checkoutSessionId?: string | null;
  collectedByUserId?: string | null;
  collectedByName?: string;
  notes?: string;
  origin?: string;
}): Promise<{
  paymentId: string | null;
  state: TicketPaymentState | null;
  unallocated_excess_cents?: number;
  needs_admin_review?: boolean;
}> {
  await ensureTicketPaymentsSchema();

  const piId = (params.paymentIntentId || "").trim() || null;
  const csId = (params.checkoutSessionId || "").trim() || null;
  const explicitPaymentId = (params.paymentId || "").trim() || null;

  // 1. Check if a row already exists matching payment_id, PaymentIntent, or Checkout Session
  let existing:
    | { id: string; ticket_id: string | null; invoice_id: string | null; status: string; amount_cents: number; allocation_mode: string | null }
    | undefined;
  if (explicitPaymentId) {
    existing = await get(
      "SELECT id, ticket_id, invoice_id, status, amount_cents, allocation_mode FROM ticket_payments WHERE id = ? LIMIT 1",
      [explicitPaymentId],
    );
  }
  if (!existing && piId && csId) {
    existing = await get(
      `SELECT id, ticket_id, invoice_id, status, amount_cents, allocation_mode FROM ticket_payments
       WHERE stripe_payment_intent_id = ? OR stripe_checkout_session_id = ?
       LIMIT 1`,
      [piId, csId],
    );
  } else if (!existing && piId) {
    existing = await get(
      "SELECT id, ticket_id, invoice_id, status, amount_cents, allocation_mode FROM ticket_payments WHERE stripe_payment_intent_id = ? LIMIT 1",
      [piId],
    );
  } else if (!existing && csId) {
    existing = await get(
      "SELECT id, ticket_id, invoice_id, status, amount_cents, allocation_mode FROM ticket_payments WHERE stripe_checkout_session_id = ? LIMIT 1",
      [csId],
    );
  }

  let ticketId = existing?.ticket_id || params.ticketId || null;
  let invoiceId = existing?.invoice_id || params.invoiceId || null;

  if (!ticketId && invoiceId) {
    const inv = await get<{ job_id: string | null }>("SELECT job_id FROM invoices WHERE id = ?", [invoiceId]);
    if (inv?.job_id) ticketId = inv.job_id;
  }
  const hasExistingAllocs = existing
    ? Boolean(
        await get<{ c: number }>("SELECT COUNT(*) AS c FROM ticket_payment_allocations WHERE payment_id = ?", [
          existing.id,
        ]).then((r) => Number(r?.c || 0) > 0),
      )
    : false;

  if (!invoiceId && !hasExistingAllocs && ticketId) {
    const inv = await ensureTicketInvoice(ticketId);
    if (inv) invoiceId = inv.id;
  }

  let paymentId = existing?.id || null;
  let unallocatedExcessCents = 0;
  let needsAdminReview = false;
  let settledAllocations: Array<{ invoice_id: string; invoice_identifier: string; amount_cents: number }> = [];

  if (existing) {
    if (existing.status === "succeeded") {
      // Idempotent replay: already settled
      const currentRow = await get<{ unallocated_excess_cents: number; needs_admin_review: number }>(
        "SELECT COALESCE(unallocated_excess_cents, 0) AS unallocated_excess_cents, COALESCE(needs_admin_review, 0) AS needs_admin_review FROM ticket_payments WHERE id = ?",
        [existing.id],
      );
      unallocatedExcessCents = Number(currentRow?.unallocated_excess_cents || 0);
      needsAdminReview = Boolean(currentRow?.needs_admin_review);
    } else {
      // Edge Case 3: Atomically validate allocations against live balances inside BEGIN IMMEDIATE transaction
      const settlement = runInTransactionSync((db) => {
        const res = settlePaymentAllocationsSafelySync(
          db,
          existing!.id,
          invoiceId,
          Math.max(1, Math.round(params.amountCents || existing!.amount_cents)),
          ticketId,
        );
        db.prepare(
          `UPDATE ticket_payments
           SET status = 'succeeded',
               ticket_id = COALESCE(ticket_id, ?),
               stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?),
               stripe_checkout_session_id = COALESCE(stripe_checkout_session_id, ?),
               collected_at = datetime('now')
           WHERE id = ?`,
        ).run(ticketId, piId, csId, existing!.id);
        return res;
      });
      settledAllocations = settlement.settled_allocations;
      unallocatedExcessCents = settlement.unallocated_excess_cents;
      needsAdminReview = settlement.needs_admin_review;
    }
  } else if (params.amountCents > 0 && (ticketId || invoiceId)) {
    let isDemo = 0;
    if (ticketId) {
      const j = await get<{ is_demo: number }>("SELECT COALESCE(is_demo, 0) AS is_demo FROM jobs WHERE id = ?", [
        ticketId,
      ]);
      isDemo = Number(j?.is_demo || 0) ? 1 : 0;
    }
    const idempKey = piId ? `stripe_pi_${piId}` : csId ? `stripe_cs_${csId}` : null;
    try {
      const created = runInTransactionSync((db) => {
        const inserted = db
          .prepare(
            `INSERT INTO ticket_payments
              (ticket_id, invoice_id, method, amount_cents, status,
               stripe_payment_intent_id, stripe_checkout_session_id, idempotency_key,
               collected_by_user_id, collected_by_name, collected_at, notes, is_demo)
             VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, datetime('now'), ?, ?)
             RETURNING id`,
          )
          .get(
            ticketId,
            invoiceId,
            params.method,
            Math.round(params.amountCents),
            piId,
            csId,
            idempKey,
            params.collectedByUserId || null,
            params.collectedByName || (params.method === "customer_portal" ? "Customer Portal (Stripe)" : "Stripe"),
            params.notes || (params.method === "customer_portal" ? "Online balance payment via Customer Portal" : null),
            isDemo,
          ) as { id: string };
        const res = settlePaymentAllocationsSafelySync(
          db,
          inserted.id,
          invoiceId,
          Math.round(params.amountCents),
          ticketId,
        );
        db.prepare("UPDATE ticket_payments SET status = 'succeeded' WHERE id = ?").run(inserted.id);
        return { id: inserted.id, ...res };
      });
      paymentId = created.id;
      settledAllocations = created.settled_allocations;
      unallocatedExcessCents = created.unallocated_excess_cents;
      needsAdminReview = created.needs_admin_review;
    } catch (err) {
      const msg = (err as Error).message || "";
      if (!msg.includes("UNIQUE")) throw err;
    }
  }

  // Mirror into legacy invoice_payments for Bigcapital/legacy compatibility (per allocated invoice, non-demo only)
  if (paymentId && params.amountCents > 0) {
    let isDemo = 0;
    if (ticketId) {
      const j = await get<{ is_demo: number }>("SELECT COALESCE(is_demo, 0) AS is_demo FROM jobs WHERE id = ?", [
        ticketId,
      ]);
      isDemo = Number(j?.is_demo || 0) ? 1 : 0;
    }
    if (!isDemo) {
      const mirrorList =
        settledAllocations.length > 0
          ? settledAllocations
          : invoiceId
            ? [{ invoice_id: invoiceId, invoice_identifier: "", amount_cents: Math.round(params.amountCents) }]
            : [];
      for (const alloc of mirrorList) {
        const baseExt = piId || csId || `tp_${paymentId}`;
        const extId = mirrorList.length === 1 ? baseExt : `${baseExt}_${alloc.invoice_id}`;
        await run(
          `INSERT OR IGNORE INTO invoice_payments
            (invoice_id, amount, method, reference, notes, paid_date, created_by, external_payment_id)
           VALUES (?, ?, 'card', ?, ?, date('now'), ?, ?)`,
          [
            alloc.invoice_id,
            Math.round(alloc.amount_cents) / 100,
            csId || piId || "",
            params.notes || "Stripe payment",
            params.collectedByName || (params.method === "customer_portal" ? "Customer Portal (Stripe)" : "In-App Stripe"),
            extId,
          ],
        );
      }
    }
  }

  let state: TicketPaymentState | null = null;
  if (ticketId) {
    state = await recalculateTicketPaymentState(ticketId, {
      origin: params.origin,
      paymentMethod: params.method,
      stripeSessionId: csId || undefined,
    });
  } else if (invoiceId) {
    const summary = await reconcileUnifiedInvoiceBalance(invoiceId);
    if (summary?.status === "paid") {
      const inv = await get<{ id: string; identifier: string; customer_id: string }>(
        "SELECT id, identifier, customer_id FROM invoices WHERE id = ?",
        [invoiceId],
      );
      if (inv) {
        triggerPaidInvoiceSync(inv.id);
        void emitWebhookEvent("invoice.paid", {
          invoice_id: inv.id,
          identifier: inv.identifier,
          customer_id: inv.customer_id,
          amount_paid: summary.amount_paid,
          payment_method: params.method,
          stripe_session_id: csId || undefined,
        });
        await scheduleReviewRequestForInvoice({
          invoiceId: inv.id,
          triggerEvent: "invoice_paid",
          origin: params.origin,
        });
      }
    }
  }

  return {
    paymentId,
    state,
    unallocated_excess_cents: unallocatedExcessCents,
    needs_admin_review: needsAdminReview,
  };
}
