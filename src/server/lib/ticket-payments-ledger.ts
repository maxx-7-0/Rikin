import { get, getRawDatabase, query, run } from "../db.js";
import { emitWebhookEvent, ensureSuiteMigrations, getWorkspaceSettings } from "../fsm-auth-webhooks.js";
import { triggerPaidInvoiceSync } from "../services/bigcapitalSync.js";
import { scheduleReviewRequestForInvoice } from "../routes/reviews.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export type TicketPaymentMethod = "cash" | "check" | "stripe_card" | "stripe_qr" | "customer_portal";
export type TicketPaymentStatus = "pending" | "succeeded" | "failed" | "voided" | "refunded";
export type TicketBalanceStatus = "unpaid" | "partial" | "paid";

export interface TicketPaymentRow {
  id: string;
  ticket_id: string | null;
  invoice_id: string | null;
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

export interface TicketPaymentState {
  ticket_id: string;
  invoice_id: string | null;
  invoice_identifier: string | null;
  invoice_total_cents: number;
  amount_paid_cents: number;
  balance_due_cents: number;
  payment_status: TicketBalanceStatus;
  is_demo: boolean;
}

let paymentsSchemaDbRef: unknown = null;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (cols.length === 0) return;
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function ensureTicketPaymentsSchema(): Promise<void> {
  const db = getRawDatabase();
  if (paymentsSchemaDbRef === db) return;

  await ensureSuiteMigrations();

  // Additive columns on jobs for demo isolation & fast ticket payment status display
  await ensureColumn("jobs", "is_demo", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("jobs", "payment_status", "TEXT NOT NULL DEFAULT 'unpaid'");

  // Unified cent-precision payment ledger
  await run(`
    CREATE TABLE IF NOT EXISTS ticket_payments (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      ticket_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
      invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
      method TEXT NOT NULL CHECK(method IN ('cash', 'check', 'stripe_card', 'stripe_qr', 'customer_portal')),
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

  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_ticket ON ticket_payments(ticket_id, collected_at DESC)");
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_invoice ON ticket_payments(invoice_id, collected_at DESC)");
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_pi ON ticket_payments(stripe_payment_intent_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_cs ON ticket_payments(stripe_checkout_session_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_ticket_payments_status ON ticket_payments(status, is_demo)");

  // Idempotent backfill of legacy invoice_payments into ticket_payments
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

  paymentsSchemaDbRef = db;
}

async function nextInvoiceIdentifier(): Promise<string> {
  const prefix = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'invoice_prefix'");
  const counter = await get<{ value: string }>(
    "INSERT INTO _meta (key, value) VALUES ('invoice_counter', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value",
  );
  return `${prefix?.value || "INV"}-${counter!.value}`;
}

/**
 * Finds the active (non-cancelled) invoice linked to a ticket, or auto-creates one
 * from the ticket's total / parts when a payment is collected before an invoice exists.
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

  const existing = await get<{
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
     WHERE job_id = ? AND status != 'cancelled'
     ORDER BY created_at DESC
     LIMIT 1`,
    [ticketId],
  );
  if (existing) return existing;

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
    // Link any unlinked payments on this ticket to the newly created invoice
    await run(
      "UPDATE ticket_payments SET invoice_id = ? WHERE ticket_id = ? AND invoice_id IS NULL",
      [created.id, ticketId],
    );
  }

  return created ?? null;
}

/**
 * Computes current payment totals for a ticket without mutating DB state.
 */
export async function computeTicketPaymentState(ticketId: string): Promise<TicketPaymentState | null> {
  await ensureTicketPaymentsSchema();

  const job = await get<{ id: string; price: number; is_demo: number }>(
    "SELECT id, COALESCE(price, 0) AS price, COALESCE(is_demo, 0) AS is_demo FROM jobs WHERE id = ?",
    [ticketId],
  );
  if (!job) return null;

  const inv = await get<{ id: string; identifier: string; total: number; status: string }>(
    `SELECT id, identifier, total, status
     FROM invoices
     WHERE job_id = ? AND status != 'cancelled'
     ORDER BY created_at DESC
     LIMIT 1`,
    [ticketId],
  );

  let invoiceTotalCents = inv
    ? Math.max(0, Math.round(Number(inv.total || 0) * 100))
    : Math.max(0, Math.round(Number(job.price || 0) * 100));

  if (!inv && invoiceTotalCents === 0) {
    const matRow = await get<{ sum_amt: number }>(
      `SELECT COALESCE(SUM(jm.quantity * COALESCE(m.unit_price, jm.unit_cost, 0)), 0) AS sum_amt
       FROM job_materials jm
       LEFT JOIN materials m ON m.id = jm.material_id
       WHERE jm.job_id = ?`,
      [ticketId],
    );
    invoiceTotalCents = Math.max(0, Math.round(Number(matRow?.sum_amt || 0) * 100));
  }

  const paidRow = inv
    ? await get<{ paid_cents: number; cnt: number }>(
        `SELECT COALESCE(SUM(amount_cents), 0) AS paid_cents, COUNT(*) AS cnt
         FROM ticket_payments
         WHERE status = 'succeeded' AND (ticket_id = ? OR invoice_id = ?)`,
        [ticketId, inv.id],
      )
    : await get<{ paid_cents: number; cnt: number }>(
        `SELECT COALESCE(SUM(amount_cents), 0) AS paid_cents, COUNT(*) AS cnt
         FROM ticket_payments
         WHERE status = 'succeeded' AND ticket_id = ?`,
        [ticketId],
      );

  let amountPaidCents = Math.max(0, Math.round(Number(paidRow?.paid_cents || 0)));
  // Respect invoices manually marked paid with 0 payment rows
  if ((paidRow?.cnt ?? 0) === 0 && inv?.status === "paid" && invoiceTotalCents > 0) {
    amountPaidCents = invoiceTotalCents;
  }

  const balanceDueCents = Math.max(0, invoiceTotalCents - amountPaidCents);
  let paymentStatus: TicketBalanceStatus = "unpaid";
  if (amountPaidCents > 0 && balanceDueCents === 0) {
    paymentStatus = "paid";
  } else if (amountPaidCents > 0) {
    paymentStatus = "partial";
  } else if (inv?.status === "paid") {
    paymentStatus = "paid";
  }

  return {
    ticket_id: ticketId,
    invoice_id: inv?.id ?? null,
    invoice_identifier: inv?.identifier ?? null,
    invoice_total_cents: invoiceTotalCents,
    amount_paid_cents: amountPaidCents,
    balance_due_cents: balanceDueCents,
    payment_status: paymentStatus,
    is_demo: Boolean(job.is_demo),
  };
}

/**
 * Shared ledger recalculation helper:
 * - Sums succeeded `ticket_payments`
 * - Computes `balance_due_cents = MAX(0, invoice_total_cents - amount_paid_cents)`
 * - Updates ticket `payment_status` (`unpaid` | `partial` | `paid`)
 * - Updates linked invoice status (`paid` / `sent`) and triggers paid-invoice hooks once
 */
export async function recalculateTicketPaymentState(
  ticketId: string,
  options?: { latestPaidDate?: string; origin?: string; paymentMethod?: string; stripeSessionId?: string },
): Promise<TicketPaymentState | null> {
  await ensureTicketPaymentsSchema();

  const invBefore = await get<{ id: string; identifier: string; customer_id: string; status: string; paid_date: string }>(
    `SELECT id, identifier, customer_id, status, paid_date
     FROM invoices
     WHERE job_id = ? AND status != 'cancelled'
     ORDER BY created_at DESC
     LIMIT 1`,
    [ticketId],
  );

  const state = await computeTicketPaymentState(ticketId);
  if (!state) return null;

  await run("UPDATE jobs SET payment_status = ?, updated_at = datetime('now') WHERE id = ?", [
    state.payment_status,
    ticketId,
  ]);

  if (invBefore) {
    if (state.payment_status === "paid" && state.amount_paid_cents > 0) {
      const pd = options?.latestPaidDate || invBefore.paid_date || new Date().toISOString().split("T")[0];
      if (invBefore.status !== "paid") {
        await run(
          "UPDATE invoices SET status = 'paid', paid_date = ?, updated_at = datetime('now') WHERE id = ?",
          [pd, invBefore.id],
        );
        if (!state.is_demo) {
          triggerPaidInvoiceSync(invBefore.id);
          void emitWebhookEvent("invoice.paid", {
            invoice_id: invBefore.id,
            identifier: invBefore.identifier,
            customer_id: invBefore.customer_id,
            ticket_id: ticketId,
            amount_paid: state.amount_paid_cents / 100,
            payment_method: options?.paymentMethod || "in_app",
            stripe_session_id: options?.stripeSessionId || undefined,
          });
          await scheduleReviewRequestForInvoice({
            invoiceId: invBefore.id,
            triggerEvent: "invoice_paid",
            origin: options?.origin,
          });
        }
      }
    } else if (invBefore.status === "paid") {
      // Balance reopened (e.g. payment voided)
      await run(
        "UPDATE invoices SET status = 'sent', paid_date = '', updated_at = datetime('now') WHERE id = ?",
        [invBefore.id],
      );
    }
  }

  return state;
}

/**
 * Unified invoice summary backed by `ticket_payments` (used by Customer Portal, Invoices list/detail, and Analytics).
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
  const inv = await get<{ job_id: string | null }>("SELECT job_id FROM invoices WHERE id = ?", [invoiceId]);
  const totalCents = Math.max(0, Math.round(Number(total || 0) * 100));

  const row = inv?.job_id
    ? await get<{ paid_cents: number; cnt: number }>(
        `SELECT COALESCE(SUM(amount_cents), 0) AS paid_cents, COUNT(*) AS cnt
         FROM ticket_payments
         WHERE status = 'succeeded' AND (invoice_id = ? OR (ticket_id = ? AND invoice_id IS NULL))`,
        [invoiceId, inv.job_id],
      )
    : await get<{ paid_cents: number; cnt: number }>(
        `SELECT COALESCE(SUM(amount_cents), 0) AS paid_cents, COUNT(*) AS cnt
         FROM ticket_payments
         WHERE status = 'succeeded' AND invoice_id = ?`,
        [invoiceId],
      );

  const cnt = row?.cnt ?? 0;
  let paidCents = Math.max(0, Math.round(Number(row?.paid_cents || 0)));
  if (cnt === 0 && status === "paid") {
    paidCents = totalCents;
  }
  const balanceCents = Math.max(0, totalCents - paidCents);
  const paymentStatus: TicketBalanceStatus =
    paidCents > 0 && balanceCents === 0 ? "paid" : paidCents > 0 ? "partial" : status === "paid" ? "paid" : "unpaid";

  return {
    amount_paid: Math.round(paidCents) / 100,
    balance_due: Math.round(balanceCents) / 100,
    amount_paid_cents: paidCents,
    balance_due_cents: balanceCents,
    payment_count: cnt,
    payment_status: paymentStatus,
  };
}

/**
 * Reconciles an invoice (and its linked ticket if any) against the unified `ticket_payments` ledger.
 */
export async function reconcileUnifiedInvoiceBalance(
  invoiceId: string,
  latestPaidDate?: string,
): Promise<{ amount_paid: number; balance_due: number; status: string } | null> {
  await ensureTicketPaymentsSchema();
  const inv = await get<{ id: string; job_id: string | null; total: number; status: string; paid_date: string }>(
    "SELECT id, job_id, total, status, paid_date FROM invoices WHERE id = ?",
    [invoiceId],
  );
  if (!inv) return null;

  if (inv.job_id) {
    const state = await recalculateTicketPaymentState(inv.job_id, { latestPaidDate });
    const refreshed = await get<{ status: string }>("SELECT status FROM invoices WHERE id = ?", [invoiceId]);
    return {
      amount_paid: (state?.amount_paid_cents ?? 0) / 100,
      balance_due: (state?.balance_due_cents ?? 0) / 100,
      status: refreshed?.status || inv.status,
    };
  }

  const summary = await getUnifiedInvoicePaymentSummary(inv.id, Number(inv.total || 0), inv.status);
  let nextStatus = inv.status;
  if (summary.payment_count > 0 && inv.status !== "cancelled") {
    if (summary.balance_due_cents <= 0) {
      nextStatus = "paid";
      const pd = latestPaidDate || inv.paid_date || new Date().toISOString().split("T")[0];
      await run("UPDATE invoices SET status = 'paid', paid_date = ?, updated_at = datetime('now') WHERE id = ?", [
        pd,
        invoiceId,
      ]);
    } else if (inv.status === "paid") {
      nextStatus = "sent";
      await run("UPDATE invoices SET status = 'sent', paid_date = '', updated_at = datetime('now') WHERE id = ?", [
        invoiceId,
      ]);
    }
  } else if (summary.payment_count === 0 && inv.status === "paid") {
    nextStatus = "sent";
    await run("UPDATE invoices SET status = 'sent', paid_date = '', updated_at = datetime('now') WHERE id = ?", [
      invoiceId,
    ]);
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

  // Mirror into legacy invoice_payments only for Bigcapital/legacy compatibility if an invoice exists and not demo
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
