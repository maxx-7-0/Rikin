import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

test("Billing QA Fixes: All Unpaid multi-invoice, 3 edge cases, safe Draft deletion, duplicate used-part protection, is_demo isolation, and formatters", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-billing-qa-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  const prevAdminPw = process.env.ADMIN_PASSWORD;
  const prevAdminPin = process.env.ADMIN_PIN;

  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-billing-qa-key-256b";
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PIN;

  try {
    const { closeLocalDatabase, initDB, openLocalDatabase, get, all, run } = await import("../src/server/db.ts");
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema, createUserSession } = await import("../src/server/lib/auth-store.ts");
    const {
      ensureTicketPaymentsSchema,
      recalculateTicketPaymentState,
    } = await import("../src/server/lib/ticket-payments-ledger.ts");
    const { ensureBillingPipelineSchema } = await import("../src/server/lib/billing-pipeline.ts");
    const {
      formatLocalDateTime,
      formatPaymentMethodLabel,
      computeFifoAllocations,
      parseUtcAwareTimestamp,
    } = await import("../src/client/utils/billing-format.ts");

    const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(sqlite);
    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();
    await ensureTicketPaymentsSchema();
    await ensureBillingPipelineSchema();

    const reqJson = async (method, path, body, token, extraHeaders = {}) => {
      const headers = { "X-Requested-With": "Rikin", ...extraHeaders };
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const init = { method, headers };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await app.request(new Request(`http://localhost${path}`, init));
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    };

    // ── Authenticate Admin & create Technician session ──
    const adminLogin = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "admin1234",
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.data.token;
    await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "1234" }, adminToken);

    const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician'");
    assert.ok(techRole);
    let techUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [techRole.id]);
    if (!techUser) {
      await run(
        `INSERT INTO users (display_name, email, username, password_hash, role_id, is_active)
         VALUES ('QA Tech', 'qatech@rikin.test', 'qatech', 'x', ?, 1)`,
        [techRole.id],
      );
      techUser = await get("SELECT id FROM users WHERE username = 'qatech'");
    }
    const techSess = await createUserSession({
      userId: techUser.id,
      ipAddress: "127.0.0.1",
      userAgent: "qa-tech",
    });
    const techToken = techSess.rawToken;

    // ── Create customer & JOB-10 replica ──
    const custRes = await reqJson(
      "POST",
      "/api/customers",
      { name: "JOB10 QA Customer", email: "job10qa@example.com", phone: "555-0100" },
      adminToken,
    );
    assert.equal(custRes.status, 201);
    const customerId = custRes.data.id;

    const job10Res = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "JOB-10 Multi-Invoice QA",
        price: 0,
        scheduled_date: "2026-12-24",
        scheduled_time: "09:00",
        status: "in_progress",
      },
      adminToken,
    );
    assert.equal(job10Res.status, 201);
    const job10Id = job10Res.data.id;

    // Create INV-0007 ($3.21 paid), INV-0011 ($1.00 sent), INV-15 ($803.56 sent)
    const inv7Id = randomUUID();
    const inv11Id = randomUUID();
    const inv15Id = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date, created_at)
       VALUES (?, 'INV-0007', ?, ?, 'sent', 3.21, 0, 0, 3.21, '2026-12-23', '2026-12-23 10:00:00')`,
      [inv7Id, customerId, job10Id],
    );
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date, created_at)
       VALUES (?, 'INV-0011', ?, ?, 'sent', 1.00, 0, 0, 1.00, '2026-12-24', '2026-12-24 09:00:00')`,
      [inv11Id, customerId, job10Id],
    );
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date, created_at)
       VALUES (?, 'INV-15', ?, ?, 'sent', 803.56, 0, 0, 803.56, '2026-12-24', '2026-12-24 10:00:00')`,
      [inv15Id, customerId, job10Id],
    );

    // Record $3.21 paid on INV-0007
    const pay7Res = await reqJson(
      "POST",
      `/api/tickets/${job10Id}/payments/offline`,
      {
        invoice_id: inv7Id,
        method: "cash",
        amount_cents: 321,
        tendered_cents: 321,
        idempotency_key: `qa-pay7-${randomUUID()}`,
      },
      adminToken,
    );
    assert.equal(pay7Res.status, 201);

    // Verify exact JOB-10 math: Total $807.77, Paid $3.21, Balance Due $804.56
    const job10PayState = await reqJson("GET", `/api/tickets/${job10Id}/payments`, undefined, adminToken);
    assert.equal(job10PayState.status, 200);
    assert.equal(job10PayState.data.invoice_total_cents, 80777);
    assert.equal(job10PayState.data.amount_paid_cents, 321);
    assert.equal(job10PayState.data.balance_due_cents, 80456);

    // =========================================================================
    // 1. DUPLICATE USED-PART PROTECTION + SAFE DRAFT DELETION
    // =========================================================================
    // Create an inventory part AEB76044903, log it on job10, and lock it onto INV-15
    const matId = randomUUID();
    await run(
      `INSERT INTO materials (id, name, part_number, sku, unit_cost, retail_price, in_stock)
       VALUES (?, 'Control Board', 'AEB76044903', 'SKU-AEB', 120, 250, 5)`,
      [matId],
    );
    const jobMatId = randomUUID();
    await run(
      `INSERT INTO job_materials (id, job_id, material_id, quantity, unit_cost)
       VALUES (?, ?, ?, 1, 120)`,
      [jobMatId, job10Id, matId],
    );
    await run(
      `INSERT INTO invoice_lines (id, invoice_id, description, quantity, unit_price, total, source_type, source_part_id, source_part_log_id, is_locked_used_part, is_taxable)
       VALUES (?, ?, 'Control Board (AEB76044903)', 1, 250, 250, 'used_part', ?, ?, 1, 1)`,
      [randomUUID(), inv15Id, matId, jobMatId],
    );

    // 1a. POST /api/jobs/:id/invoice should NOT duplicate AEB76044903 into a new Draft
    const jobInvRes = await reqJson("POST", `/api/jobs/${job10Id}/invoice`, {}, adminToken);
    assert.equal(jobInvRes.status, 201);
    const createdFromJobInvId = jobInvRes.data.id;
    const jobInvDetail = await reqJson("GET", `/api/invoices/${createdFromJobInvId}`, undefined, adminToken);
    assert.equal(jobInvDetail.status, 200);
    const dupLinesOnNewDraft = (jobInvDetail.data.invoice.lines || []).filter(
      (l) => l.source_part_id === matId || l.source_part_log_id === jobMatId,
    );
    assert.equal(dupLinesOnNewDraft.length, 0, "Already-billed AEB76044903 must NOT be duplicated on new Draft");

    // Clean up that Draft
    const delEmptyDraft = await reqJson("DELETE", `/api/invoices/${createdFromJobInvId}`, undefined, adminToken);
    assert.equal(delEmptyDraft.status, 200);

    // 1b. Simulate a legacy duplicate Draft INV-0016 linked to a converted Quote AND duplicating AEB76044903
    const quoteId = randomUUID();
    const optId = randomUUID();
    const dupDraftId = randomUUID();
    await run(
      `INSERT INTO quotes (id, identifier, customer_id, job_id, title, status, approved_option_id)
       VALUES (?, 'QUO-QA-1', ?, ?, 'Repair Quote', 'converted', ?)`,
      [quoteId, customerId, job10Id, optId],
    );
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, source_quote_id, source_option_id)
       VALUES (?, 'INV-0016', ?, ?, 'draft', 250, 0, 0, 250, ?, ?)`,
      [dupDraftId, customerId, job10Id, quoteId, optId],
    );
    await run("UPDATE quotes SET converted_invoice_id = ? WHERE id = ?", [dupDraftId, quoteId]);
    await run(
      `INSERT INTO invoice_lines (id, invoice_id, description, quantity, unit_price, total, source_type, source_part_id, source_part_log_id, is_locked_used_part, is_taxable)
       VALUES (?, ?, 'Control Board (AEB76044903)', 1, 250, 250, 'used_part', ?, ?, 1, 1)`,
      [randomUUID(), dupDraftId, matId, jobMatId],
    );

    const dupDetail = await reqJson("GET", `/api/invoices/${dupDraftId}`, undefined, adminToken);
    assert.equal(dupDetail.status, 200);
    assert.equal(dupDetail.data.invoice.all_locked_parts_are_duplicates, true);
    assert.equal(dupDetail.data.invoice.duplicate_used_parts.length, 1);
    assert.equal(dupDetail.data.invoice.duplicate_used_parts[0].duplicate_of_invoice_identifier, "INV-15");
    assert.equal(dupDetail.data.invoice.lines[0].duplicate_of_invoice_identifier, "INV-15");

    // Technician without action.jobs.delete gets 403
    const techDel = await reqJson("DELETE", `/api/invoices/${dupDraftId}`, undefined, techToken);
    assert.equal(techDel.status, 403, "Technician without action.jobs.delete cannot delete Draft");

    // Admin deletes duplicate Draft cleanly without needing unlink_used_parts=true; quote reverts to approved
    const adminDelDup = await reqJson("DELETE", `/api/invoices/${dupDraftId}`, undefined, adminToken);
    assert.equal(adminDelDup.status, 200);
    assert.equal(adminDelDup.data.reverted_quote_id, quoteId);
    const revertedQuote = await get("SELECT status, converted_invoice_id FROM quotes WHERE id = ?", [quoteId]);
    assert.equal(revertedQuote.status, "approved");
    assert.equal(revertedQuote.converted_invoice_id, null);

    // 1c. Draft with an UNBILLED locked used_part requires ?unlink_used_parts=true confirmation
    const mat2Id = randomUUID();
    await run(
      `INSERT INTO materials (id, name, part_number, unit_cost, retail_price, in_stock)
       VALUES (?, 'Capacitor', 'CAP-45-5', 15, 45, 10)`,
      [mat2Id],
    );
    const jobMat2Id = randomUUID();
    await run(
      `INSERT INTO job_materials (id, job_id, material_id, quantity, unit_cost)
       VALUES (?, ?, ?, 1, 15)`,
      [jobMat2Id, job10Id, mat2Id],
    );
    const unbilledDraftId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total)
       VALUES (?, 'INV-0017', ?, ?, 'draft', 45, 0, 0, 45)`,
      [unbilledDraftId, customerId, job10Id],
    );
    await run(
      `INSERT INTO invoice_lines (id, invoice_id, description, quantity, unit_price, total, source_type, source_part_id, source_part_log_id, is_locked_used_part, is_taxable)
       VALUES (?, ?, 'Capacitor (CAP-45-5)', 1, 45, 45, 'used_part', ?, ?, 1, 1)`,
      [randomUUID(), unbilledDraftId, mat2Id, jobMat2Id],
    );

    const blockedDel = await reqJson("DELETE", `/api/invoices/${unbilledDraftId}`, undefined, adminToken);
    assert.equal(blockedDel.status, 409);
    assert.equal(blockedDel.data.requires_unlink_confirmation, true);

    const confirmedDel = await reqJson(
      "DELETE",
      `/api/invoices/${unbilledDraftId}?unlink_used_parts=true`,
      undefined,
      adminToken,
    );
    assert.equal(confirmedDel.status, 200);
    assert.equal(confirmedDel.data.unlinked_used_parts, 1);

    // Deleting an issued invoice is blocked
    const issuedDel = await reqJson("DELETE", `/api/invoices/${inv15Id}`, undefined, adminToken);
    assert.equal(issuedDel.status, 409);

    // =========================================================================
    // 2. MULTI-INVOICE "ALL UNPAID" FIFO COLLECTION + ATOMIC VOID
    // =========================================================================
    // Pay $100.00 across All Unpaid (INV-0011 $1.00 + INV-15 $99.00)
    const partialAllRes = await reqJson(
      "POST",
      `/api/tickets/${job10Id}/payments/offline`,
      {
        allocation_mode: "all_unpaid",
        method: "cash",
        amount_cents: 10000,
        tendered_cents: 10000,
        idempotency_key: `qa-all-partial-${randomUUID()}`,
      },
      adminToken,
    );
    assert.equal(partialAllRes.status, 201);
    const partialPayId = partialAllRes.data.payment.id;

    const afterPartial = await reqJson("GET", `/api/tickets/${job10Id}/payments`, undefined, adminToken);
    const inv11AfterPartial = afterPartial.data.invoices.find((i) => i.id === inv11Id);
    const inv15AfterPartial = afterPartial.data.invoices.find((i) => i.id === inv15Id);
    assert.equal(inv11AfterPartial.amount_paid_cents, 100, "INV-0011 receives $1.00 FIFO first");
    assert.equal(inv11AfterPartial.balance_due_cents, 0);
    assert.equal(inv15AfterPartial.amount_paid_cents, 9900, "INV-15 receives remaining $99.00");
    assert.equal(inv15AfterPartial.balance_due_cents, 70456);
    assert.equal(afterPartial.data.balance_due_cents, 70456);

    // Atomically void the multi-invoice payment via /api/invoices/:id/payments/:paymentId/void
    const voidMulti = await reqJson(
      "POST",
      `/api/invoices/${inv15Id}/payments/${partialPayId}/void`,
      { reason: "QA rollback test" },
      adminToken,
    );
    assert.equal(voidMulti.status, 200);
    const afterVoid = await reqJson("GET", `/api/tickets/${job10Id}/payments`, undefined, adminToken);
    assert.equal(afterVoid.data.balance_due_cents, 80456, "Both invoices restored after multi-invoice void");
    assert.equal(afterVoid.data.invoices.find((i) => i.id === inv11Id).balance_due_cents, 100);
    assert.equal(afterVoid.data.invoices.find((i) => i.id === inv15Id).balance_due_cents, 80356);

    // =========================================================================
    // 3. EDGE CASE #3: CONCURRENT OVERPAYMENT GUARD + ADMIN REVIEW FLAG
    // =========================================================================
    // Create a Demo multi-invoice ticket to test pending intent -> concurrent pay -> demo-confirm settlement
    const demoJobRes = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "Demo Concurrent Guard Job",
        price: 0,
        scheduled_date: "2026-12-24",
        scheduled_time: "11:00",
        status: "in_progress",
      },
      adminToken,
    );
    assert.equal(demoJobRes.status, 201);
    const demoJobId = demoJobRes.data.id;
    await run("UPDATE jobs SET is_demo = 1 WHERE id = ?", [demoJobId]);

    const demoInvA = randomUUID();
    const demoInvB = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date, created_at)
       VALUES (?, 'INV-0091', ?, ?, 'sent', 10.00, 0, 0, 10.00, '2026-12-24', '2026-12-24 09:00:00')`,
      [demoInvA, customerId, demoJobId],
    );
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date, created_at)
       VALUES (?, 'INV-0092', ?, ?, 'sent', 90.00, 0, 0, 90.00, '2026-12-24', '2026-12-24 09:05:00')`,
      [demoInvB, customerId, demoJobId],
    );

    // Start pending Stripe intent for All Unpaid ($100.00 = $10 on A + $90 on B)
    const intentRes = await reqJson(
      "POST",
      `/api/tickets/${demoJobId}/payments/stripe/intent`,
      {
        allocation_mode: "all_unpaid",
        amount_cents: 10000,
        idempotency_key: `qa-demo-intent-${randomUUID()}`,
      },
      adminToken,
    );
    assert.equal(intentRes.status, 201);
    const pendingIntentPaymentId = intentRes.data.payment_id;

    // Concurrent payment pays INV-0091 ($10.00) before the pending intent settles!
    const concurrentPay = await reqJson(
      "POST",
      `/api/tickets/${demoJobId}/payments/offline`,
      {
        invoice_id: demoInvA,
        method: "cash",
        amount_cents: 1000,
        tendered_cents: 1000,
        idempotency_key: `qa-concurrent-${randomUUID()}`,
      },
      adminToken,
    );
    assert.equal(concurrentPay.status, 201);

    // Now settle the $100.00 pending intent -> must NOT overpay INV-0091; must clamp to $90 on INV-0092 and flag $10 excess!
    const confirmRes = await reqJson(
      "POST",
      `/api/tickets/${demoJobId}/payments/${pendingIntentPaymentId}/demo-confirm`,
      {},
      adminToken,
    );
    assert.equal(confirmRes.status, 200);
    const settledRow = await get(
      "SELECT status, unallocated_excess_cents, needs_admin_review FROM ticket_payments WHERE id = ?",
      [pendingIntentPaymentId],
    );
    assert.equal(settledRow.status, "succeeded");
    assert.equal(settledRow.unallocated_excess_cents, 1000, "Excess $10.00 must be recorded as unallocated_excess_cents");
    assert.equal(settledRow.needs_admin_review, 1, "needs_admin_review must be flagged");

    const demoState = await reqJson("GET", `/api/tickets/${demoJobId}/payments`, undefined, adminToken);
    const invAState = demoState.data.invoices.find((i) => i.id === demoInvA);
    const invBState = demoState.data.invoices.find((i) => i.id === demoInvB);
    assert.equal(invAState.amount_paid_cents, 1000, "INV-0091 must NOT be overpaid");
    assert.equal(invBState.amount_paid_cents, 9000, "INV-0092 receives valid $90.00 allocation");
    assert.equal(demoState.data.balance_due_cents, 0);

    // =========================================================================
    // 4. STALE PENDING >24H AUTO-EXPIRY & CANCEL ATTEMPT
    // =========================================================================
    const stalePayId = randomUUID();
    await run(
      `INSERT INTO ticket_payments (id, ticket_id, invoice_id, method, amount_cents, status, stripe_checkout_session_id, collected_by_name, collected_at)
       VALUES (?, ?, ?, 'stripe_qr', 80356, 'pending', 'cs_test_stale_qa', 'Admin', datetime('now', '-30 hours'))`,
      [stalePayId, job10Id, inv15Id],
    );
    await run(
      `INSERT INTO ticket_payment_allocations (id, payment_id, invoice_id, amount_cents)
       VALUES (?, ?, ?, 80356)`,
      [randomUUID(), stalePayId, inv15Id],
    );

    const inv15AfterSweep = await reqJson("GET", `/api/invoices/${inv15Id}`, undefined, adminToken);
    assert.equal(inv15AfterSweep.status, 200);
    const staleRowAfter = inv15AfterSweep.data.invoice.payments.find((p) => p.id === stalePayId);
    assert.equal(staleRowAfter.status, "expired", "Pending Stripe attempt >24h old must auto-expire");

    // Fresh pending demo attempt -> Cancel Attempt marks expired cleanly
    const freshPendingId = randomUUID();
    await run(
      `INSERT INTO ticket_payments (id, ticket_id, invoice_id, method, amount_cents, status, stripe_payment_intent_id, collected_by_name, is_demo)
       VALUES (?, ?, ?, 'stripe_card', 1000, 'pending', 'pi_demo_cancel_test', 'Admin', 1)`,
      [freshPendingId, demoJobId, demoInvB],
    );
    const cancelPendingRes = await reqJson(
      "POST",
      `/api/invoices/${demoInvB}/payments/${freshPendingId}/cancel`,
      {},
      adminToken,
    );
    assert.equal(cancelPendingRes.status, 200);
    assert.ok(
      cancelPendingRes.data.status === "voided" || cancelPendingRes.data.status === "expired",
      `Expected canceled pending Stripe card attempt to be voided or expired, got ${cancelPendingRes.data.status}`,
    );

    // =========================================================================
    // 5. STRIPE PAYMENTINTENT & CANCEL ATTEMPT CODE-LEVEL INVARIANTS
    // =========================================================================
    const tpSrc = readFileSync(join(process.cwd(), "src/server/routes/ticket-payments.ts"), "utf8");
    assert.equal(
      /\bpayment_method_types\s*:/.test(tpSrc),
      false,
      "Stripe PaymentIntent must NOT pass deprecated payment_method_types",
    );
    assert.ok(
      tpSrc.includes("automatic_payment_methods: { enabled: true }"),
      "Stripe PaymentIntent must default to automatic_payment_methods: { enabled: true }",
    );
    assert.ok(
      tpSrc.includes("STRIPE_CARD_PMC_ID") && tpSrc.includes("payment_method_configuration"),
      "Stripe PaymentIntent must support optional STRIPE_CARD_PMC_ID payment_method_configuration override",
    );
    const collectModalSrc = readFileSync(join(process.cwd(), "src/client/components/collect-payment-modal.tsx"), "utf8");
    assert.ok(
      collectModalSrc.includes('paymentMethodOrder: ["card"]') && collectModalSrc.includes('wallets: { link: "never" }'),
      "Stripe Payment Element must order card first and disable Link wallet",
    );
    assert.ok(
      tpSrc.includes("settled_instead_of_cancelled"),
      "Cancel Attempt must inspect live Stripe status and settle instead of canceling if already succeeded",
    );

    // =========================================================================
    // 6. IS_DEMO ISOLATION ON APPLY FEE / CREDIT
    // =========================================================================
    const demoDraftId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total)
       VALUES (?, 'INV-0093', ?, ?, 'draft', 50, 0, 0, 50)`,
      [demoDraftId, customerId, demoJobId],
    );
    const realDraftId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total)
       VALUES (?, 'INV-0094', ?, ?, 'draft', 50, 0, 0, 50)`,
      [realDraftId, customerId, job10Id],
    );

    // Demo draft must NOT see real paid INV-0007; Real draft must NOT see demo paid INV-0091/INV-0092
    const demoEligible = await reqJson("GET", `/api/invoices/${demoDraftId}/eligible-fee-credits`, undefined, adminToken);
    assert.equal(demoEligible.status, 200);
    assert.equal(
      (demoEligible.data.eligible_invoices || []).some((e) => e.id === inv7Id),
      false,
      "Demo draft cannot pull credit from real paid invoice INV-0007",
    );
    const realEligible = await reqJson("GET", `/api/invoices/${realDraftId}/eligible-fee-credits`, undefined, adminToken);
    assert.equal(realEligible.status, 200);
    assert.equal(
      (realEligible.data.eligible_invoices || []).some((e) => e.id === demoInvA || e.id === demoInvB),
      false,
      "Real draft cannot pull credit from demo paid invoices",
    );
    assert.equal(
      (realEligible.data.eligible_invoices || []).some((e) => e.id === inv7Id),
      true,
      "Real draft sees real paid INV-0007",
    );

    // =========================================================================
    // 7. QUICK NEW DRAFT (EMPTY LINES) + EDITABLE DUE DATE
    // =========================================================================
    const quickDraft = await reqJson(
      "POST",
      "/api/invoices",
      { customer_id: customerId, due_date: "2027-01-15" },
      adminToken,
    );
    assert.equal(quickDraft.status, 201);
    assert.equal(quickDraft.data.status, "draft");
    assert.equal(quickDraft.data.due_date, "2027-01-15");

    const updDue = await reqJson(
      "PUT",
      `/api/invoices/${quickDraft.data.id}`,
      { due_date: "2027-01-25" },
      adminToken,
    );
    assert.equal(updDue.status, 200);
    const checkDue = await reqJson("GET", `/api/invoices/${quickDraft.data.id}`, undefined, adminToken);
    assert.equal(checkDue.data.invoice.due_date, "2027-01-25");

    // =========================================================================
    // 8. CLIENT FORMATTERS & FIFO HELPER
    // =========================================================================
    const parsedUtc = parseUtcAwareTimestamp("2026-12-24 19:39:00");
    assert.ok(parsedUtc);
    assert.equal(parsedUtc.toISOString(), "2026-12-24T19:39:00.000Z", "SQLite UTC timestamp must parse as explicit UTC");
    assert.equal(formatPaymentMethodLabel("stripe_qr"), "Scan QR");
    assert.equal(formatPaymentMethodLabel("stripe_card"), "Card");
    assert.equal(formatPaymentMethodLabel("stripe_portal"), "Portal");
    assert.equal(formatPaymentMethodLabel("customer_credit"), "Customer Credit");
    assert.ok(formatLocalDateTime("2026-12-24 19:39:00").length > 5);

    const fifo = computeFifoAllocations(
      [
        { id: "b", identifier: "INV-15", due_date: "2026-12-24", created_at: "2026-12-24 10:00:00", balance_due_cents: 80356 },
        { id: "a", identifier: "INV-0011", due_date: "2026-12-24", created_at: "2026-12-24 09:00:00", balance_due_cents: 100 },
      ],
      80456,
    );
    assert.equal(fifo.length, 2);
    assert.equal(fifo[0].identifier, "INV-0011");
    assert.equal(fifo[0].amount_cents, 100);
    assert.equal(fifo[1].identifier, "INV-15");
    assert.equal(fifo[1].amount_cents, 80356);

    closeLocalDatabase();
  } finally {
    process.env.DATABASE_PATH = prevDbPath;
    process.env.UPLOADS_DIR = prevUploads;
    process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    if (prevAdminPw !== undefined) process.env.ADMIN_PASSWORD = prevAdminPw;
    if (prevAdminPin !== undefined) process.env.ADMIN_PIN = prevAdminPin;
    rmSync(dir, { recursive: true, force: true });
  }
});
