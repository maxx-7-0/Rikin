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
  | "customer_portal"
  | "external"
  | "customer_credit";
export type TicketPaymentStatus = "pending" | "succeeded" | "failed" | "voided" | "refunded";
export type TicketBalanceStatus = "unpaid" | "partial" | "paid";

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
     WHERE tp.invoice_id IS NULL OR tp.invoice_id != ip.invoice_id`,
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

  // Pass 3: Unlinked ticket_payments (invoice_id IS NULL) — bind ONLY on unambiguous exact amount match
  const unlinkedRows = await query<{
    id: string;
    ticket_id: string;
    amount_cents: number;
    collected_at: string;
  }>(
    `SELECT id, ticket_id, amount_cents, collected_at
     FROM ticket_payments
     WHERE invoice_id IS NULL
       AND ticket_id IS NOT NULL
       AND status IN ('succeeded', 'pending')
     ORDER BY collected_at ASC, rowid ASC`,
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

  // Additive columns on jobs for demo isolation & fast ticket payment status display
  await ensureColumn("jobs", "is_demo", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("jobs", "payment_status", "TEXT NOT NULL DEFAULT 'unpaid'");

  // Unified cent-precision payment ledger (includes 'external' & 'customer_credit' methods + credit_id)
  await run(`
    CREATE TABLE IF NOT EXISTS ticket_payments (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      ticket_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
      invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
      credit_id TEXT REFERENCES customer_credits(id) ON DELETE SET NULL,
      method TEXT NOT NULL CHECK(method IN ('cash', 'check', 'stripe_card', 'stripe_qr', 'customer_portal', 'external', 'customer_credit')),
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      tendered_cents INTEGER,
      change_due_cents INTEGER,
      status TEXT NOT NULL DEFAULT 'succeeded' CHECK(status IN ('pending', 'succeeded', 'failed', 'voided', 'refunded')),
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
      legacy_invoice_payment_id TEXT UNIQUE
    )
  `);

  // Safe idempotent migration for pre-existing databases whose `ticket_payments` CHECK constraint
  // did not yet include 'external' / 'customer_credit' or `credit_id`.
  const tableDdlRow = await get<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ticket_payments'",
  );
  const existingDdl = tableDdlRow?.sql || "";
  if (existingDdl && (!existingDdl.includes("'external'") || !existingDdl.includes("'customer_credit'"))) {
    runInTransactionSync((rawDb) => {
      const existingCols = (rawDb.prepare("PRAGMA table_info(ticket_payments)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      const hasCreditId = existingCols.includes("credit_id");

      rawDb.exec("PRAGMA foreign_keys = OFF");
      rawDb.exec("DROP TABLE IF EXISTS ticket_payments_v2_tmp");
      rawDb.exec(`
        CREATE TABLE ticket_payments_v2_tmp (
          id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
          ticket_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
          invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
          credit_id TEXT REFERENCES customer_credits(id) ON DELETE SET NULL,
          method TEXT NOT NULL CHECK(method IN ('cash', 'check', 'stripe_card', 'stripe_qr', 'customer_portal', 'external', 'customer_credit')),
          amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
          tendered_cents INTEGER,
          change_due_cents INTEGER,
          status TEXT NOT NULL DEFAULT 'succeeded' CHECK(status IN ('pending', 'succeeded', 'failed', 'voided', 'refunded')),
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
          legacy_invoice_payment_id TEXT UNIQUE
        )
      `);
      rawDb.exec(`
        INSERT INTO ticket_payments_v2_tmp (
          id, ticket_id, invoice_id, credit_id, method, amount_cents, tendered_cents, change_due_cents,
          status, check_number, check_photo_url, stripe_payment_intent_id, stripe_checkout_session_id,
          idempotency_key, collected_by_user_id, collected_by_name, collected_at,
          voided_by_user_id, voided_at, void_reason, notes, is_demo, legacy_invoice_payment_id
        )
        SELECT
          id, ticket_id, invoice_id, ${hasCreditId ? "credit_id" : "NULL"}, method, amount_cents, tendered_cents, change_due_cents,
          status, check_number, check_photo_url, stripe_payment_intent_id, stripe_checkout_session_id,
          idempotency_key, collected_by_user_id, collected_by_name, collected_at,
          voided_by_user_id, voided_at, void_reason, notes, is_demo, legacy_invoice_payment_id
        FROM ticket_payments
      `);
      rawDb.exec("DROP TABLE ticket_payments");
      rawDb.exec("ALTER TABLE ticket_payments_v2_tmp RENAME TO ticket_payments");
      rawDb.exec("PRAGMA foreign_keys = ON");
    });
  } else {
    await ensureColumn("ticket_payments", "credit_id", "TEXT REFERENCES customer_credits(id) ON DELETE SET NULL");
  }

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

  paymentsSchemaDbRef = db;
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
     WHERE job_id = ? AND status NOT IN ('cancelled', 'draft')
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
    service_type_name: string | null;
  }>(
    `SELECT j.id, j.identifier, j.customer_id, COALESCE(j.price, 0) AS price, COALESCE(j.notes, '') AS notes,
       st.name AS service_type_name
     FROM jobs j
     LEFT JOIN service_types st ON st.id = j.service_type_id
     WHERE j.id = ?`,
    [ticketId],
  );
  if (!job) return null;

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
         COALESCE(m.unit_price, jm.unit_cost, 0) AS unit_price,
         COALESCE(jm.unit_cost, 0) AS unit_cost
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
    await run(
      "UPDATE ticket_payments SET invoice_id = ? WHERE ticket_id = ? AND invoice_id IS NULL",
      [created.id, ticketId],
    );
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
      total: number;
      status: string;
      paid_date: string;
    }>(
      `SELECT id, identifier, customer_id, job_id, total, status, paid_date
       FROM invoices
       WHERE id = ? AND job_id = ?`,
      [cleanRequested, ticketId],
    );
    if (!inv) {
      return { error: "Selected invoice does not belong to this ticket.", status: 404 };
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
    return { error: "Ticket not found.", status: 404 };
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

  const job = await get<{ id: string; price: number; is_demo: number }>(
    "SELECT id, COALESCE(price, 0) AS price, COALESCE(is_demo, 0) AS is_demo FROM jobs WHERE id = ?",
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
       WHERE job_id = ? AND status NOT IN ('cancelled', 'draft')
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
       WHERE job_id = ? AND status = 'draft'
       ORDER BY created_at DESC, rowid DESC`,
      [ticketId],
    ),
    query<TicketPaymentRow>(
      `SELECT tp.*, NULL AS invoice_identifier, u.display_name AS voided_by_name
       FROM ticket_payments tp
       LEFT JOIN users u ON u.id = tp.voided_by_user_id
       WHERE tp.ticket_id = ? AND tp.invoice_id IS NULL AND tp.status = 'succeeded'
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
           COALESCE(SUM(CASE WHEN status = 'succeeded' THEN amount_cents ELSE 0 END), 0) AS paid_cents,
           COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0) AS succeeded_cnt,
           COUNT(*) AS total_cnt
         FROM ticket_payments
         WHERE invoice_id = ?`,
        [inv.id],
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

  // Zero non-cancelled invoices fallback: use job price (or materials sum) and unassigned ticket payments
  let ticketTotalCents = Math.max(0, Math.round(Number(job.price || 0) * 100));
  if (ticketTotalCents === 0) {
    const matRow = await get<{ sum_amt: number }>(
      `SELECT COALESCE(SUM(jm.quantity * COALESCE(m.unit_price, jm.unit_cost, 0)), 0) AS sum_amt
       FROM job_materials jm
       LEFT JOIN materials m ON m.id = jm.material_id
       WHERE jm.job_id = ?`,
      [ticketId],
    );
    ticketTotalCents = Math.max(0, Math.round(Number(matRow?.sum_amt || 0) * 100));
  }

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
       COALESCE(SUM(CASE WHEN status = 'succeeded' THEN amount_cents ELSE 0 END), 0) AS paid_cents,
       COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0) AS succeeded_cnt,
       COUNT(*) AS total_cnt
     FROM ticket_payments
     WHERE invoice_id = ?`,
    [invoiceId],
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
  }>(
    "SELECT id, job_id, total, status, COALESCE(due_date, '') AS due_date, COALESCE(paid_date, '') AS paid_date FROM invoices WHERE id = ?",
    [invoiceId],
  );
  if (!inv) return null;

  if (inv.job_id) {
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
      await run("UPDATE invoices SET status = 'paid', paid_date = ?, updated_at = datetime('now') WHERE id = ?", [
        pd,
        invoiceId,
      ]);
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
  ticketId?: string | null;
  invoiceId?: string | null;
  amountCents: number;
  method: "stripe_card" | "stripe_qr" | "customer_portal";
  paymentIntentId?: string | null;
  checkoutSessionId?: string | null;
  collectedByUserId?: string | null;
  collectedByName?: string;
  notes?: string;
  origin?: string;
}): Promise<{ paymentId: string | null; state: TicketPaymentState | null }> {
  await ensureTicketPaymentsSchema();

  const piId = (params.paymentIntentId || "").trim() || null;
  const csId = (params.checkoutSessionId || "").trim() || null;

  // 1. Check if a row already exists matching PaymentIntent or Checkout Session
  let existing: { id: string; ticket_id: string | null; invoice_id: string | null; status: string } | undefined;
  if (piId && csId) {
    existing = await get(
      `SELECT id, ticket_id, invoice_id, status FROM ticket_payments
       WHERE stripe_payment_intent_id = ? OR stripe_checkout_session_id = ?
       LIMIT 1`,
      [piId, csId],
    );
  } else if (piId) {
    existing = await get(
      "SELECT id, ticket_id, invoice_id, status FROM ticket_payments WHERE stripe_payment_intent_id = ? LIMIT 1",
      [piId],
    );
  } else if (csId) {
    existing = await get(
      "SELECT id, ticket_id, invoice_id, status FROM ticket_payments WHERE stripe_checkout_session_id = ? LIMIT 1",
      [csId],
    );
  }

  let ticketId = existing?.ticket_id || params.ticketId || null;
  let invoiceId = existing?.invoice_id || params.invoiceId || null;

  if (!ticketId && invoiceId) {
    const inv = await get<{ job_id: string | null }>("SELECT job_id FROM invoices WHERE id = ?", [invoiceId]);
    if (inv?.job_id) ticketId = inv.job_id;
  }
  if (!invoiceId && ticketId) {
    const inv = await ensureTicketInvoice(ticketId);
    if (inv) invoiceId = inv.id;
  }

  let paymentId = existing?.id || null;

  if (existing) {
    await run(
      `UPDATE ticket_payments
       SET status = 'succeeded',
           invoice_id = COALESCE(invoice_id, ?),
           ticket_id = COALESCE(ticket_id, ?),
           stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?),
           stripe_checkout_session_id = COALESCE(stripe_checkout_session_id, ?),
           collected_at = CASE WHEN status != 'succeeded' THEN datetime('now') ELSE collected_at END
       WHERE id = ?`,
      [invoiceId, ticketId, piId, csId, existing.id],
    );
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
      const inserted = await get<{ id: string }>(
        `INSERT INTO ticket_payments
          (ticket_id, invoice_id, method, amount_cents, status,
           stripe_payment_intent_id, stripe_checkout_session_id, idempotency_key,
           collected_by_user_id, collected_by_name, collected_at, notes, is_demo)
         VALUES (?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, datetime('now'), ?, ?)
         RETURNING id`,
        [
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
        ],
      );
      paymentId = inserted?.id ?? null;
    } catch (err) {
      const msg = (err as Error).message || "";
      if (!msg.includes("UNIQUE")) throw err;
    }
  }

  // Mirror into legacy invoice_payments for Bigcapital/legacy compatibility if an invoice exists and not demo
  if (invoiceId && params.amountCents > 0) {
    const extId = piId || csId || (paymentId ? `tp_${paymentId}` : "");
    let isDemo = 0;
    if (ticketId) {
      const j = await get<{ is_demo: number }>("SELECT COALESCE(is_demo, 0) AS is_demo FROM jobs WHERE id = ?", [
        ticketId,
      ]);
      isDemo = Number(j?.is_demo || 0) ? 1 : 0;
    }
    if (!isDemo && extId) {
      await run(
        `INSERT OR IGNORE INTO invoice_payments
          (invoice_id, amount, method, reference, notes, paid_date, created_by, external_payment_id)
         VALUES (?, ?, 'card', ?, ?, date('now'), ?, ?)`,
        [
          invoiceId,
          Math.round(params.amountCents) / 100,
          csId || piId || "",
          params.notes || "Stripe payment",
          params.collectedByName || (params.method === "customer_portal" ? "Customer Portal (Stripe)" : "In-App Stripe"),
          extId,
        ],
      );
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

  return { paymentId, state };
}
