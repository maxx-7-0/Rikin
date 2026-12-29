import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";

function futureIsoDate(daysAhead) {
  const d = new Date(Date.now() + daysAhead * 86_400_000);
  return d.toISOString().slice(0, 10);
}

test("Multi-Invoice Ticket Payments: per-invoice ledger, ticket rollups, draft exclusion, targeted collection, Stripe webhooks, and conservative backfill", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-multi-invoice-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  const prevStripeKey = process.env.STRIPE_SECRET_KEY;
  const prevStripePub = process.env.STRIPE_PUBLISHABLE_KEY;
  const prevStripeWebhook = process.env.STRIPE_WEBHOOK_SECRET;
  const prevAdminPw = process.env.ADMIN_PASSWORD;
  const prevAdminPin = process.env.ADMIN_PIN;

  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-multi-invoice-encryption-key-256b";
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_PUBLISHABLE_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PIN;

  try {
    const { closeLocalDatabase, initDB, openLocalDatabase, get, run } = await import("../src/server/db.ts");
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema } = await import("../src/server/lib/auth-store.ts");
    const {
      ensureTicketPaymentsSchema,
      repairTicketPaymentInvoiceLinks,
      recalculateTicketPaymentState,
    } = await import("../src/server/lib/ticket-payments-ledger.ts");

    const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(sqlite);
    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();
    await ensureTicketPaymentsSchema();

    const reqJson = async (method, path, body, token, extraHeaders = {}) => {
      const headers = { "X-Requested-With": "Rikin", ...extraHeaders };
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const init = { method, headers };
      if (typeof body === "string") {
        init.body = body;
      } else if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await app.request(new Request(`http://localhost${path}`, init));
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    };

    // ── Authenticate Admin & configure Stripe webhook secret ──
    const adminLogin = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "admin1234",
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.data.token;
    await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "1234" }, adminToken);

    const webhookSecret = "whsec_test_multi_invoice_secret_999";
    await reqJson(
      "PUT",
      "/api/settings/payments",
      {
        stripe_secret_key: "sk_test_51MultiInvoiceDummySecretKey12345",
        stripe_publishable_key: "pk_test_51MultiInvoiceDummyPubKey12345",
        stripe_webhook_secret: webhookSecret,
      },
      adminToken,
    );

    const stripeHelper = new Stripe("sk_test_51MultiInvoiceDummySecretKey12345");
    const sendSignedWebhook = async (eventObj) => {
      const payload = JSON.stringify(eventObj);
      const sigHeader = stripeHelper.webhooks.generateTestHeaderString({
        payload,
        secret: webhookSecret,
      });
      return reqJson("POST", "/api/webhooks/stripe", payload, null, {
        "Content-Type": "application/json",
        "stripe-signature": sigHeader,
      });
    };

    // ── Create customer & ticket ──
    const custRes = await reqJson(
      "POST",
      "/api/customers",
      { name: "Jordan Rivera", email: "jordan@example.com", phone: "555-0100" },
      adminToken,
    );
    assert.equal(custRes.status, 201);
    const customerId = custRes.data.id;

    const dueSoon = futureIsoDate(25);
    const dueLater = futureIsoDate(30);
    const dueDraft = futureIsoDate(35);

    const jobRes = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "Multi-invoice HVAC service",
        price: 4.21,
        scheduled_date: dueSoon,
        scheduled_time: "09:00",
        status: "in_progress",
      },
      adminToken,
    );
    assert.equal(jobRes.status, 201);
    const ticketId = jobRes.data.id;

    // ── SCENARIO 1: Exact Reported Bug (INV-0007 $3.21 Paid + INV-0011 $1.00 Unpaid) ──
    const inv7Id = randomUUID();
    const inv11Id = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-0007', ?, ?, 'sent', 3.21, 0, 0, 3.21, 'First invoice', ?, '2026-12-20 10:00:00', '2026-12-20 10:00:00')`,
      [inv7Id, ticketId, customerId, dueSoon],
    );
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-0011', ?, ?, 'sent', 1.00, 0, 0, 1.00, 'Follow-up invoice', ?, '2026-12-24 10:00:00', '2026-12-24 10:00:00')`,
      [inv11Id, ticketId, customerId, dueLater],
    );

    // Pay INV-0007 ($3.21) cleanly via offline cash payment targeting INV-0007
    const pay7 = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/offline`,
      {
        invoice_id: inv7Id,
        method: "cash",
        amount_cents: 321,
        tendered_cents: 321,
        idempotency_key: randomUUID(),
      },
      adminToken,
    );
    assert.equal(pay7.status, 201);

    // GET /api/tickets/:id/payments MUST show Total $4.21 | Paid $3.21 | Balance Due $1.00 | Partial
    const ledgerBefore = await reqJson("GET", `/api/tickets/${ticketId}/payments`, undefined, adminToken);
    assert.equal(ledgerBefore.status, 200);
    assert.equal(ledgerBefore.data.invoice_total_cents, 421);
    assert.equal(ledgerBefore.data.amount_paid_cents, 321);
    assert.equal(ledgerBefore.data.balance_due_cents, 100);
    assert.equal(ledgerBefore.data.payment_status, "partial");
    assert.equal(ledgerBefore.data.can_collect, true);
    assert.equal(ledgerBefore.data.invoice_id, inv11Id, "Default target invoice should be unpaid INV-0011");
    assert.equal(ledgerBefore.data.invoice_identifier, "INV-0011");
    assert.equal(ledgerBefore.data.invoices.length, 2);

    const summary7 = ledgerBefore.data.invoices.find((i) => i.id === inv7Id);
    const summary11 = ledgerBefore.data.invoices.find((i) => i.id === inv11Id);
    assert.equal(summary7.total_cents, 321);
    assert.equal(summary7.amount_paid_cents, 321);
    assert.equal(summary7.balance_due_cents, 0);
    assert.equal(summary7.payment_status, "paid");

    assert.equal(summary11.total_cents, 100);
    assert.equal(summary11.amount_paid_cents, 0);
    assert.equal(summary11.balance_due_cents, 100);
    assert.equal(summary11.payment_status, "unpaid");

    // Payment history includes invoice_identifier
    assert.equal(ledgerBefore.data.payments[0].invoice_identifier, "INV-0007");

    // Customer Portal agrees with exact per-invoice balances
    const portalLink = await reqJson(
      "POST",
      "/api/portal/tokens",
      { customer_id: customerId, job_id: ticketId },
      adminToken,
    );
    const portalToken = portalLink.data.token;
    const portalBefore = await reqJson("GET", `/api/portal/${portalToken}`, undefined, null);
    const pInv7 = portalBefore.data.invoices.find((i) => i.id === inv7Id);
    const pInv11 = portalBefore.data.invoices.find((i) => i.id === inv11Id);
    assert.equal(pInv7.status, "paid");
    assert.equal(pInv7.balance_due_cents, 0);
    assert.equal(pInv11.status, "sent");
    assert.equal(pInv11.balance_due_cents, 100);

    // ── SCENARIO 2: Draft invoice exclusion ──
    const invDraftId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-0012', ?, ?, 'draft', 50.00, 0, 0, 50.00, 'Draft not yet sent', ?, '2026-12-24 12:00:00', '2026-12-24 12:00:00')`,
      [invDraftId, ticketId, customerId, dueDraft],
    );

    const ledgerWithDraft = await reqJson("GET", `/api/tickets/${ticketId}/payments`, undefined, adminToken);
    assert.equal(ledgerWithDraft.data.invoice_total_cents, 421, "Draft invoice must be excluded from ticket total");
    assert.equal(ledgerWithDraft.data.balance_due_cents, 100, "Draft invoice must be excluded from balance due");
    assert.equal(ledgerWithDraft.data.invoices.length, 2, "Draft invoice must not appear in collectible invoices list");

    const payDraftAttempt = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/offline`,
      {
        invoice_id: invDraftId,
        method: "cash",
        amount_cents: 1000,
        tendered_cents: 1000,
        idempotency_key: randomUUID(),
      },
      adminToken,
    );
    assert.equal(payDraftAttempt.status, 400, "Collecting payment against a Draft invoice must be rejected");

    // ── SCENARIO 3: Overpayment against INV-0011 rejected; exact $1.00 succeeds & syncs Portal ──
    const overpay11 = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/offline`,
      {
        invoice_id: inv11Id,
        method: "cash",
        amount_cents: 150,
        tendered_cents: 150,
        idempotency_key: randomUUID(),
      },
      adminToken,
    );
    assert.equal(overpay11.status, 400, "Cannot exceed INV-0011 remaining $1.00 balance");

    const pay11 = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/offline`,
      {
        invoice_id: inv11Id,
        method: "cash",
        amount_cents: 100,
        tendered_cents: 100,
        idempotency_key: randomUUID(),
      },
      adminToken,
    );
    assert.equal(pay11.status, 201);
    assert.equal(pay11.data.payment.invoice_id, inv11Id);
    assert.equal(pay11.data.invoice_total_cents, 421);
    assert.equal(pay11.data.amount_paid_cents, 421);
    assert.equal(pay11.data.balance_due_cents, 0);
    assert.equal(pay11.data.payment_status, "paid");

    // Customer Portal immediately shows INV-0011 as Paid ($0.00 balance)
    const portalAfterPaid = await reqJson("GET", `/api/portal/${portalToken}`, undefined, null);
    const pInv11Paid = portalAfterPaid.data.invoices.find((i) => i.id === inv11Id);
    assert.equal(pInv11Paid.status, "paid");
    assert.equal(pInv11Paid.amount_paid_cents, 100);
    assert.equal(pInv11Paid.balance_due_cents, 0);

    // Voiding INV-0011's payment reopens ONLY INV-0011 while INV-0007 remains Paid
    const void11 = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/${pay11.data.payment.id}/void`,
      { void_reason: "Entered in error" },
      adminToken,
    );
    assert.equal(void11.status, 200);
    assert.equal(void11.data.invoice_total_cents, 421);
    assert.equal(void11.data.amount_paid_cents, 321);
    assert.equal(void11.data.balance_due_cents, 100);
    assert.equal(void11.data.payment_status, "partial");

    const inv7Row = await get("SELECT status FROM invoices WHERE id = ?", [inv7Id]);
    const inv11Row = await get("SELECT status FROM invoices WHERE id = ?", [inv11Id]);
    assert.equal(inv7Row.status, "paid");
    assert.equal(inv11Row.status, "sent");

    // ── SCENARIO 4: Two Unpaid Invoices — default oldest unpaid vs explicit selection + Stripe Webhook ──
    const job2Res = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "Two unpaid invoices job",
        price: 30,
        scheduled_date: dueSoon,
        scheduled_time: "13:00",
        status: "in_progress",
      },
      adminToken,
    );
    const ticket2Id = job2Res.data.id;
    const invAId = randomUUID();
    const invBId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-A', ?, ?, 'sent', 10.00, 0, 0, 10.00, 'Older unpaid', ?, '2026-12-21 10:00:00', '2026-12-21 10:00:00')`,
      [invAId, ticket2Id, customerId, dueSoon],
    );
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-B', ?, ?, 'sent', 20.00, 0, 0, 20.00, 'Newer unpaid', ?, '2026-12-24 10:00:00', '2026-12-24 10:00:00')`,
      [invBId, ticket2Id, customerId, dueLater],
    );

    // Explicit partial payment ($5.00) on INV-B
    const payBPartial = await reqJson(
      "POST",
      `/api/tickets/${ticket2Id}/payments/offline`,
      {
        invoice_id: invBId,
        method: "cash",
        amount_cents: 500,
        tendered_cents: 500,
        idempotency_key: randomUUID(),
      },
      adminToken,
    );
    assert.equal(payBPartial.status, 201);
    assert.equal(payBPartial.data.payment.invoice_id, invBId);
    assert.equal(payBPartial.data.invoice_total_cents, 3000);
    assert.equal(payBPartial.data.amount_paid_cents, 500);
    assert.equal(payBPartial.data.balance_due_cents, 2500);

    const invBPartialRow = await get("SELECT status FROM invoices WHERE id = ?", [invBId]);
    assert.equal(invBPartialRow.status, "partial");

    // Portal also reports INV-B as 'partial' with $15.00 remaining
    const portalPartial = await reqJson("GET", `/api/portal/${portalToken}`, undefined, null);
    const pInvB = portalPartial.data.invoices.find((i) => i.id === invBId);
    assert.equal(pInvB.status, "partial");
    assert.equal(pInvB.amount_paid_cents, 500);
    assert.equal(pInvB.balance_due_cents, 1500);

    // Stripe webhook targeting INV-B ($15.00) completes INV-B without touching INV-A
    const whB = await sendSignedWebhook({
      id: "evt_multi_inv_b_1",
      object: "event",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_multi_inv_b_1500",
          object: "payment_intent",
          amount: 1500,
          amount_received: 1500,
          status: "succeeded",
          metadata: {
            ticket_id: ticket2Id,
            invoice_id: invBId,
            source: "in_app_card",
          },
        },
      },
    });
    assert.equal(whB.status, 200);

    const t2AfterWh = await reqJson("GET", `/api/tickets/${ticket2Id}/payments`, undefined, adminToken);
    const sumA = t2AfterWh.data.invoices.find((i) => i.id === invAId);
    const sumB = t2AfterWh.data.invoices.find((i) => i.id === invBId);
    assert.equal(sumB.payment_status, "paid");
    assert.equal(sumB.balance_due_cents, 0);
    assert.equal(sumA.payment_status, "unpaid");
    assert.equal(sumA.balance_due_cents, 1000);
    assert.equal(t2AfterWh.data.balance_due_cents, 1000);
    assert.equal(t2AfterWh.data.payment_status, "partial");

    // Omitting invoice_id defaults to oldest unpaid active invoice (INV-A)
    const payADefault = await reqJson(
      "POST",
      `/api/tickets/${ticket2Id}/payments/offline`,
      {
        method: "cash",
        amount_cents: 1000,
        tendered_cents: 1000,
        idempotency_key: randomUUID(),
      },
      adminToken,
    );
    assert.equal(payADefault.status, 201);
    assert.equal(payADefault.data.payment.invoice_id, invAId);
    assert.equal(payADefault.data.balance_due_cents, 0);
    assert.equal(payADefault.data.payment_status, "paid");

    // ── SCENARIO 5: Conservative Backfill & Misbound Payment Repair ──
    const job3Res = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "Backfill repair ticket",
        price: 4.21,
        scheduled_date: dueSoon,
        scheduled_time: "15:00",
        status: "in_progress",
      },
      adminToken,
    );
    const ticket3Id = job3Res.data.id;
    const repairInv1 = randomUUID();
    const repairInv2 = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-R1', ?, ?, 'sent', 3.21, 0, 0, 3.21, '', ?, '2026-12-20 09:00:00', '2026-12-20 09:00:00')`,
      [repairInv1, ticket3Id, customerId, dueSoon],
    );
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-R2', ?, ?, 'sent', 1.00, 0, 0, 1.00, '', ?, '2026-12-24 09:00:00', '2026-12-24 09:00:00')`,
      [repairInv2, ticket3Id, customerId, dueLater],
    );
    // Simulate a legacy misbound payment ($3.21 attached to $1.00 INV-R2)
    const misboundId = `tp-${randomUUID()}`;
    await run(
      `INSERT INTO ticket_payments (id, ticket_id, invoice_id, method, amount_cents, status, collected_by_name, collected_at, is_demo)
       VALUES (?, ?, ?, 'customer_portal', 321, 'succeeded', 'Customer Portal', datetime('now'), 0)`,
      [misboundId, ticket3Id, repairInv2],
    );

    // Also test ambiguous duplicate-amount ticket where backfill MUST leave invoice_id NULL
    const job4Res = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "Ambiguous amounts ticket",
        price: 20,
        scheduled_date: dueSoon,
        scheduled_time: "16:00",
        status: "in_progress",
      },
      adminToken,
    );
    const ticket4Id = job4Res.data.id;
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-DUP1', ?, ?, 'sent', 10.00, 0, 0, 10.00, '', ?, '2026-12-20 09:00:00', '2026-12-20 09:00:00')`,
      [randomUUID(), ticket4Id, customerId, dueSoon],
    );
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-DUP2', ?, ?, 'sent', 10.00, 0, 0, 10.00, '', ?, '2026-12-24 09:00:00', '2026-12-24 09:00:00')`,
      [randomUUID(), ticket4Id, customerId, dueLater],
    );
    const ambigPayId = `tp-${randomUUID()}`;
    await run(
      `INSERT INTO ticket_payments (id, ticket_id, invoice_id, method, amount_cents, status, collected_by_name, collected_at, is_demo)
       VALUES (?, ?, NULL, 'cash', 1000, 'succeeded', 'Staff', datetime('now'), 0)`,
      [ambigPayId, ticket4Id],
    );

    await repairTicketPaymentInvoiceLinks();
    await recalculateTicketPaymentState(ticket3Id);

    const fixedRow = await get("SELECT invoice_id FROM ticket_payments WHERE id = ?", [misboundId]);
    assert.equal(fixedRow.invoice_id, repairInv1, "Misbound $3.21 payment must be repaired onto $3.21 INV-R1");

    const ambigRow = await get("SELECT invoice_id FROM ticket_payments WHERE id = ?", [ambigPayId]);
    assert.equal(ambigRow.invoice_id, null, "Ambiguous equal-amount invoices must leave unlinked payment unassigned");

    const t3State = await reqJson("GET", `/api/tickets/${ticket3Id}/payments`, undefined, adminToken);
    assert.equal(t3State.data.invoice_total_cents, 421);
    assert.equal(t3State.data.amount_paid_cents, 321);
    assert.equal(t3State.data.balance_due_cents, 100);
    assert.equal(t3State.data.payment_status, "partial");

    await closeLocalDatabase();
  } finally {
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevUploads === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = prevUploads;
    if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    if (prevStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = prevStripeKey;
    if (prevStripePub === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
    else process.env.STRIPE_PUBLISHABLE_KEY = prevStripePub;
    if (prevStripeWebhook === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = prevStripeWebhook;
    if (prevAdminPw === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPw;
    if (prevAdminPin === undefined) delete process.env.ADMIN_PIN;
    else process.env.ADMIN_PIN = prevAdminPin;
    rmSync(dir, { recursive: true, force: true });
  }
});
