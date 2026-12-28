import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

test("Currency formatting & payment vs cancelled-pending-attempt classification", async () => {
  const {
    classifyPaymentRecord,
    formatCents,
    formatClassifiedStatusLabel,
    formatCurrency,
    isCancelledPendingAttempt,
  } = await import("../src/client/utils/billing-format.ts");

  // 1. Thousands-separator currency formatting
  assert.equal(formatCurrency(4547.5), "$4,547.50");
  assert.equal(formatCurrency(0), "$0.00");
  assert.equal(formatCurrency(-125), "-$125.00");
  assert.equal(formatCurrency(1234567.89), "$1,234,567.89");
  assert.equal(formatCurrency(4547.5, "€"), "€4,547.50");
  assert.equal(formatCents(454750), "$4,547.50");
  assert.equal(formatCents(150000, "£"), "£1,500.00");

  // 2. Settled Payments vs Refunded/Voided vs Incomplete Attempts vs Active Pending
  assert.deepEqual(
    classifyPaymentRecord({ status: "succeeded", method: "stripe_card" }),
    { section: "payments", bucket: "paid" },
  );
  assert.deepEqual(
    classifyPaymentRecord({ status: "paid", method: "cash" }),
    { section: "payments", bucket: "paid" },
  );

  // Manual cash/check void of a genuinely settled payment belongs in Payments -> Refunded / Voided
  assert.equal(
    isCancelledPendingAttempt({
      status: "voided",
      method: "cash",
      void_reason: "Duplicate cash entry",
    }),
    false,
  );
  assert.deepEqual(
    classifyPaymentRecord({
      status: "voided",
      method: "cash",
      void_reason: "Duplicate cash entry",
    }),
    { section: "payments", bucket: "refunded_voided" },
  );
  assert.equal(
    formatClassifiedStatusLabel({ status: "voided", method: "cash", void_reason: "Duplicate" }),
    "Voided",
  );

  // Genuine Stripe refund belongs in Payments -> Refunded / Voided
  assert.deepEqual(
    classifyPaymentRecord({ status: "refunded", method: "stripe_card" }),
    { section: "payments", bucket: "refunded_voided" },
  );

  // Cancelled pending Tap to Pay / Card / QR attempts NEVER pollute Refunded / Voided
  const cancelledTap = {
    status: "voided",
    method: "stripe_terminal",
    void_reason: "Cancelled pending Tap to Pay attempt",
  };
  assert.equal(isCancelledPendingAttempt(cancelledTap), true);
  assert.deepEqual(classifyPaymentRecord(cancelledTap), {
    section: "incomplete",
    bucket: "cancelled",
  });
  assert.equal(formatClassifiedStatusLabel(cancelledTap), "Cancelled");

  const cancelledCard = {
    status: "voided",
    method: "stripe_card",
    void_reason: "Cancelled pending Stripe card attempt",
  };
  assert.equal(isCancelledPendingAttempt(cancelledCard), true);
  assert.deepEqual(classifyPaymentRecord(cancelledCard), {
    section: "incomplete",
    bucket: "cancelled",
  });
  assert.equal(formatClassifiedStatusLabel(cancelledCard), "Cancelled");

  // Expired / failed attempts belong in Incomplete Attempts -> Expired
  assert.deepEqual(
    classifyPaymentRecord({ status: "expired", method: "stripe_qr" }),
    { section: "incomplete", bucket: "expired" },
  );
  assert.deepEqual(
    classifyPaymentRecord({ status: "failed", method: "stripe_card" }),
    { section: "incomplete", bucket: "expired" },
  );

  // Live Pending / offline Pending Sync are pinned above Payments
  assert.deepEqual(
    classifyPaymentRecord({ status: "pending", method: "stripe_terminal" }),
    { section: "pending", bucket: "pending" },
  );
  assert.deepEqual(
    classifyPaymentRecord({ status: "pending_sync", method: "cash" }),
    { section: "pending", bucket: "pending" },
  );
  assert.equal(formatClassifiedStatusLabel({ status: "pending_sync", method: "cash" }), "Pending Sync");
});

test("Tap to Pay deduplication, idempotent Cancel Attempt, 4-digit invoice padding, and UI regression invariants", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-pay-dedup-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  const prevAdminPw = process.env.ADMIN_PASSWORD;

  process.env.DATABASE_PATH = join(dir, "test.sqlite");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-pay-dedup-key-0123456789abcdef";
  process.env.ADMIN_PASSWORD = "TestAdminPassword123!";

  try {
    const { closeLocalDatabase, query, run } = await import("../src/server/db.ts");
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema } = await import("../src/server/lib/auth-store.ts");
    const { ensureTicketPaymentsSchema } = await import("../src/server/lib/ticket-payments-ledger.ts");
    const { ensureBillingPipelineSchema } = await import("../src/server/lib/billing-pipeline.ts");

    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();
    await ensureTicketPaymentsSchema();
    await ensureBillingPipelineSchema();

    const reqJson = async (method, path, body, token) => {
      const headers = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await app.request(path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text };
      }
      return { status: res.status, data };
    };

    const loginRes = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "TestAdminPassword123!",
    });
    assert.equal(loginRes.status, 200);
    const adminToken = loginRes.data.token;

    const customerId = randomUUID();
    await run(
      `INSERT INTO customers (id, name, email, phone, address)
       VALUES (?, 'Dedup QA Customer', 'dedup@example.com', '555-0142', '200 Elm St')`,
      [customerId],
    );

    // 1. Newly created invoice gets consistent 4-digit zero-padded identifier (e.g. INV-0001)
    const invCreate = await reqJson(
      "POST",
      "/api/invoices",
      {
        customer_id: customerId,
        lines: [{ description: "Diagnostic Service", quantity: 1, unit_price: 150 }],
      },
      adminToken,
    );
    assert.equal(invCreate.status, 201);
    const createdInvIdentifier = invCreate.data?.invoice?.identifier || invCreate.data?.identifier || "";
    assert.match(
      createdInvIdentifier,
      /^INV-\d{4,}$/,
      `Invoice identifier must be 4-digit zero-padded, got ${JSON.stringify(invCreate.data)}`,
    );

    // 2. Duplicate Tap to Pay attempt creation reuses active pending attempt instead of stacking rows
    const jobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, notes, customer_id, status, scheduled_date, price, is_demo)
       VALUES (?, 'JOB-TAP1', 'Tap Dedup Demo Job', ?, 'in_progress', '2026-12-28', 250.00, 1)`,
      [jobId, customerId],
    );
    const invId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date)
       VALUES (?, 'INV-0015', ?, ?, 'sent', 250.00, 0, 0, 250.00, '2027-01-10')`,
      [invId, customerId, jobId],
    );

    const tap1 = await reqJson(
      "POST",
      "/api/terminal/payment-intent",
      { ticket_id: jobId, invoice_id: invId, amount_cents: 25000, allocation_mode: "single" },
      adminToken,
    );
    assert.equal(tap1.status, 201, `First Tap to Pay attempt failed: ${JSON.stringify(tap1.data)}`);
    assert.equal(tap1.data.reused, false);

    const tap2 = await reqJson(
      "POST",
      "/api/terminal/payment-intent",
      { ticket_id: jobId, invoice_id: invId, amount_cents: 25000, allocation_mode: "single" },
      adminToken,
    );
    assert.equal(tap2.status, 200, "Second Tap to Pay attempt for same invoice & amount must reuse (200)");
    assert.equal(tap2.data.reused, true);
    assert.equal(tap2.data.payment_id, tap1.data.payment_id);
    assert.equal(tap2.data.payment_intent_id, tap1.data.payment_intent_id);

    const tapRows = await query(
      "SELECT id, status FROM ticket_payments WHERE ticket_id = ? AND method = 'stripe_terminal'",
      [jobId],
    );
    assert.equal(tapRows.length, 1, "Must NOT create duplicate Tap to Pay rows in DB");

    // 3. Cancel Attempt called twice is idempotent and preserves the single audit row (zero deletions, zero duplicates)
    const cancel1 = await reqJson(
      "POST",
      `/api/tickets/${jobId}/payments/${tap1.data.payment_id}/cancel`,
      {},
      adminToken,
    );
    assert.equal(cancel1.status, 200);
    assert.equal(cancel1.data.ok, true);

    const cancel2 = await reqJson(
      "POST",
      `/api/tickets/${jobId}/payments/${tap1.data.payment_id}/cancel`,
      {},
      adminToken,
    );
    assert.equal(cancel2.status, 200, "Repeated Cancel Attempt must be idempotent (200)");
    assert.equal(cancel2.data.already_cancelled, true);

    const rowsAfterCancel = await query(
      "SELECT id, status, void_reason FROM ticket_payments WHERE ticket_id = ? AND method = 'stripe_terminal'",
      [jobId],
    );
    assert.equal(rowsAfterCancel.length, 1, "Cancel must preserve the single DB row without duplicating or deleting");
    assert.equal(rowsAfterCancel[0].status, "voided");

    // 4. UI regression invariants for all 5 deliverables
    const presetSrc = readFileSync(
      join(process.cwd(), "src/client/components/settings/industry-preset-card.tsx"),
      "utf8",
    );
    assert.ok(
      presetSrc.includes("preset-modal-overlay") &&
        presetSrc.includes("preset-pack-modal") &&
        presetSrc.includes("preset-pack-grid") &&
        !presetSrc.includes("modal-content"),
      "Industry Preset modal must use opaque preset-pack-modal & 2x2 preset-pack-grid",
    );

    const webhookSrc = readFileSync(
      join(process.cwd(), "src/client/components/settings/webhooks-api-section.tsx"),
      "utf8",
    );
    assert.ok(
      webhookSrc.includes("Recent Event Deliveries") &&
        webhookSrc.includes("No webhook events delivered yet. Click Send Test Event to verify your endpoint."),
      "Webhooks settings must always render Recent Event Deliveries empty state",
    );

    const fieldsTagsSrc = readFileSync(
      join(process.cwd(), "src/client/components/fields-tags-manager.tsx"),
      "utf8",
    );
    assert.ok(
      fieldsTagsSrc.includes("settings-sub-tabs") &&
        fieldsTagsSrc.includes("entity-switcher-btn") &&
        fieldsTagsSrc.includes("field-toggle-chip") &&
        !fieldsTagsSrc.includes("customization-subtab-btn") &&
        !fieldsTagsSrc.includes('"entity-switch-btn'),
      "Fields & Tags must use modernized Rikin pill tabs, entity-switcher-btn, and field-toggle-chip",
    );

    const quotesSrc = readFileSync(join(process.cwd(), "src/client/components/quotes-view.tsx"), "utf8");
    assert.ok(
      quotesSrc.includes("quote-builder-modal") &&
        quotesSrc.includes("quote-tier-select") &&
        quotesSrc.includes("quote-rec-toggle") &&
        quotesSrc.includes("quote-scope-textarea") &&
        quotesSrc.includes("formatCurrency("),
      "Good-Better-Best QuoteBuilderModal must use styled Rikin controls and formatCurrency",
    );

    for (const file of [
      "src/client/components/ticket-payment-section.tsx",
      "src/client/components/invoice-detail.tsx",
    ]) {
      const src = readFileSync(join(process.cwd(), file), "utf8");
      assert.ok(
        src.includes("Active Pending (") &&
          src.includes("Refunded / Voided") &&
          src.includes("Incomplete Attempts (") &&
          src.includes("Unassigned / Multi-invoice"),
        `${file} must render pinned Active Pending, Payments filters, collapsed Incomplete Attempts, and Unassigned / Multi-invoice tag`,
      );
    }

    closeLocalDatabase();
  } finally {
    process.env.DATABASE_PATH = prevDbPath;
    process.env.UPLOADS_DIR = prevUploads;
    process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    if (prevAdminPw !== undefined) process.env.ADMIN_PASSWORD = prevAdminPw;
    rmSync(dir, { recursive: true, force: true });
  }
});
