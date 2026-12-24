import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

test("Unified Billing Pipeline: per-invoice math, Draft editing, parts sync, GBB quotes, credits, and all 3 safeguards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-billing-pipeline-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  const prevAdminPw = process.env.ADMIN_PASSWORD;
  const prevAdminPin = process.env.ADMIN_PIN;

  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-billing-pipeline-key-256b";
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PIN;

  try {
    const { closeLocalDatabase, initDB, openLocalDatabase, get, all, run } = await import("../src/server/db.ts");
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema, createUserSession } = await import("../src/server/lib/auth-store.ts");
    const { ensureTicketPaymentsSchema } = await import("../src/server/lib/ticket-payments-ledger.ts");
    const {
      ensureBillingPipelineSchema,
      nextPaddedInvoiceIdentifier,
    } = await import("../src/server/lib/billing-pipeline.ts");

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

    // ── Authenticate Admin & create a Technician session ──
    const adminLogin = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "admin1234",
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.data.token;
    await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "1234" }, adminToken);

    const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician'");
    assert.ok(techRole, "Technician role should exist");
    let techUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [techRole.id]);
    if (!techUser) {
      await run(
        `INSERT INTO users (display_name, email, username, password_hash, role_id, is_active)
         VALUES ('Field Tech One', 'tech1@rikin.test', 'fieldtech1', 'x', ?, 1)`,
        [techRole.id],
      );
      techUser = await get("SELECT id FROM users WHERE username = 'fieldtech1'");
    }
    const techSess = await createUserSession({
      userId: techUser.id,
      ipAddress: "127.0.0.1",
      userAgent: "test-tech",
    });
    const techToken = techSess.rawToken;

    // ── Create customer & base ticket ──
    const custRes = await reqJson(
      "POST",
      "/api/customers",
      { name: "Alex Mercer", email: "alex@example.com", phone: "555-0199" },
      adminToken,
    );
    assert.equal(custRes.status, 201);
    const customerId = custRes.data.id;

    const job10Res = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "JOB-10 Multi-Invoice Repair",
        price: 0,
        scheduled_date: "2026-12-24",
        scheduled_time: "09:00",
        status: "in_progress",
      },
      adminToken,
    );
    assert.equal(job10Res.status, 201);
    const job10Id = job10Res.data.id;

    // =========================================================================
    // 1. PART 1 & SAFEGUARD #1: EXACT JOB-10 MATH + NUMERIC INVOICE NUMBERING
    // =========================================================================
    const inv7Id = randomUUID();
    const inv11Id = randomUUID();
    const inv15Id = randomUUID();

    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-0007', ?, ?, 'sent', 3.00, 7, 0.21, 3.21, 'Diag', '2026-12-23', '2026-12-20 10:00:00', '2026-12-20 10:00:00')`,
      [inv7Id, job10Id, customerId],
    );
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-0011', ?, ?, 'sent', 1.00, 0, 0, 1.00, 'Add-on', '2026-12-28', '2026-12-22 10:00:00', '2026-12-22 10:00:00')`,
      [inv11Id, job10Id, customerId],
    );
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, created_at, updated_at)
       VALUES (?, 'INV-15', ?, ?, 'sent', 750.99, 7, 52.57, 803.56, 'Repair', '2026-12-28', '2026-12-24 10:00:00', '2026-12-24 10:00:00')`,
      [inv15Id, job10Id, customerId],
    );

    // Safeguard #1 check: numeric suffix parsing past mixed padding (INV-15 -> INV-0016)
    const nextAfter15 = await nextPaddedInvoiceIdentifier();
    assert.equal(nextAfter15, "INV-0016", "Should parse 15 numerically from INV-15 and zero-pad to INV-0016");

    // Also test past INV-99 -> INV-0100 (where lexicographical 'INV-99' > 'INV-0100' would break)
    const tempInv99Id = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total)
       VALUES (?, 'INV-99', NULL, ?, 'cancelled', 0, 0, 0, 0)`,
      [tempInv99Id, customerId],
    );
    const nextAfter99 = await nextPaddedInvoiceIdentifier();
    assert.equal(nextAfter99, "INV-0100", "Numeric suffix parsing must increment INV-99 to INV-0100");
    await run(`DELETE FROM invoices WHERE id = ?`, [tempInv99Id]);

    // Pay INV-0007 ($3.21) cleanly
    const pay7 = await reqJson(
      "POST",
      `/api/tickets/${job10Id}/payments/offline`,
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

    // Check JOB-10 rollup: Total $807.77 (80777c), Paid $3.21 (321c), Balance Due $804.56 (80456c)
    const j10Ledger = await reqJson("GET", `/api/tickets/${job10Id}/payments`, undefined, adminToken);
    assert.equal(j10Ledger.status, 200);
    assert.equal(j10Ledger.data.invoice_total_cents, 80777);
    assert.equal(j10Ledger.data.amount_paid_cents, 321);
    assert.equal(j10Ledger.data.balance_due_cents, 80456);
    assert.equal(j10Ledger.data.payment_status, "partial");

    const j10Inv15 = j10Ledger.data.invoices.find((i) => i.id === inv15Id);
    assert.ok(j10Inv15);
    assert.equal(j10Inv15.total_cents, 80356);
    assert.equal(j10Inv15.amount_paid_cents, 0, "INV-0007 payment must NEVER bleed onto INV-15");
    assert.equal(j10Inv15.balance_due_cents, 80356);

    // Insert an unassigned legacy payment (invoice_id IS NULL) & verify zero bleed + Admin assign
    const orphanPayId = randomUUID();
    await run(
      `INSERT INTO ticket_payments (id, ticket_id, invoice_id, method, amount_cents, status, collected_by_name, notes)
       VALUES (?, ?, NULL, 'cash', 100, 'succeeded', 'Legacy Import', 'Unlinked $1')`,
      [orphanPayId, job10Id],
    );
    const withOrphan = await reqJson("GET", `/api/tickets/${job10Id}/payments`, undefined, adminToken);
    assert.equal(withOrphan.data.balance_due_cents, 80456, "Unassigned payment must not silently bleed into issued invoices");
    assert.equal(withOrphan.data.unassigned_payments.length, 1);
    assert.equal(withOrphan.data.unassigned_payments[0].id, orphanPayId);

    // Tech cannot assign unassigned payment (Admin only -> 403)
    const techAssign = await reqJson(
      "POST",
      `/api/tickets/${job10Id}/payments/${orphanPayId}/assign-invoice`,
      { invoice_id: inv11Id },
      techToken,
    );
    assert.equal(techAssign.status, 403);

    // Admin assigns orphan $1.00 payment to INV-0011 -> INV-0011 becomes Paid!
    const adminAssign = await reqJson(
      "POST",
      `/api/tickets/${job10Id}/payments/${orphanPayId}/assign-invoice`,
      { invoice_id: inv11Id },
      adminToken,
    );
    assert.equal(adminAssign.status, 200);
    const afterAssign = await reqJson("GET", `/api/tickets/${job10Id}/payments`, undefined, adminToken);
    assert.equal(afterAssign.data.unassigned_payments.length, 0);
    assert.equal(afterAssign.data.amount_paid_cents, 421);
    assert.equal(afterAssign.data.balance_due_cents, 80356);

    // =========================================================================
    // 2. PART 2, 3, 6 & 7: DRAFT EDITING, USED-PART LOCK, PARTS SYNC & DRAFT WALL
    // =========================================================================
    const jobPartsRes = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "Parts Sync & Draft Wall Ticket",
        price: 0,
        scheduled_date: "2026-12-24",
        scheduled_time: "11:00",
        status: "in_progress",
      },
      adminToken,
    );
    assert.equal(jobPartsRes.status, 201);
    const jobPartsId = jobPartsRes.data.id;

    // Create a catalog material
    const matRes = await reqJson(
      "POST",
      "/api/materials",
      {
        name: "Dual Run Capacitor 45/5",
        sku: "CAP-455",
        part_number: "MPN-455",
        unit: "ea",
        unit_cost: 18,
        retail_price: 85,
        in_stock: 10,
      },
      adminToken,
    );
    assert.equal(matRes.status, 201);
    const matId = matRes.data.material.id;

    // Create Draft invoice on this job
    const draftCreateRes = await reqJson("POST", `/api/jobs/${jobPartsId}/invoice`, {}, adminToken);
    assert.equal(draftCreateRes.status, 201);
    const draftInvId = draftCreateRes.data.id;
    assert.equal(draftCreateRes.data.status, "draft");

    // Log part used on the job -> MUST auto-sync to the open Draft with is_locked_used_part = 1
    const addMat1 = await reqJson(
      "POST",
      `/api/jobs/${jobPartsId}/materials`,
      { material_id: matId, quantity: 1 },
      adminToken,
    );
    assert.equal(addMat1.status, 201);
    const jmRow = await get("SELECT id FROM job_materials WHERE job_id = ? AND material_id = ? ORDER BY rowid DESC LIMIT 1", [jobPartsId, matId]);
    assert.ok(jmRow);
    const jobMatId = jmRow.id;

    const draftAfterPart = await reqJson("GET", `/api/invoices/${draftInvId}`, undefined, adminToken);
    assert.equal(draftAfterPart.status, 200);
    const lockedLine = draftAfterPart.data.invoice.lines.find((l) => l.source_part_id === matId);
    assert.ok(lockedLine, "Used part should auto-sync onto the open Draft invoice");
    assert.equal(lockedLine.is_locked_used_part, 1);
    assert.equal(Number(lockedLine.quantity), 1);

    // Technician CANNOT edit locked used part (403)
    const techEditLocked = await reqJson(
      "PUT",
      `/api/invoices/${draftInvId}/lines/${lockedLine.id}`,
      { unit_price: 95 },
      techToken,
    );
    assert.equal(techEditLocked.status, 403);

    // Admin CANNOT change quantity on locked used part (400), CANNOT delete locked used part (400)
    const adminEditQty = await reqJson(
      "PUT",
      `/api/invoices/${draftInvId}/lines/${lockedLine.id}`,
      { quantity: 3 },
      adminToken,
    );
    assert.equal(adminEditQty.status, 400);

    const adminDeleteLocked = await reqJson(
      "DELETE",
      `/api/invoices/${draftInvId}/lines/${lockedLine.id}`,
      undefined,
      adminToken,
    );
    assert.equal(adminDeleteLocked.status, 400);

    // Admin CAN override unit_price ONLY on locked used part (200)
    const adminOverridePrice = await reqJson(
      "PUT",
      `/api/invoices/${draftInvId}/lines/${lockedLine.id}`,
      { unit_price: 90 },
      adminToken,
    );
    assert.equal(adminOverridePrice.status, 200);

    // Add a custom editable labor line on Draft
    const addLaborRes = await reqJson(
      "POST",
      `/api/invoices/${draftInvId}/lines`,
      { description: "Diagnostic & Install Labor", quantity: 1, unit_price: 110, taxable: false },
      adminToken,
    );
    assert.equal(addLaborRes.status, 201);

    // HARD DRAFT WALL checks:
    // 1) Draft excluded from ticket balance_due_cents
    const draftTicketLedger = await reqJson("GET", `/api/tickets/${jobPartsId}/payments`, undefined, adminToken);
    assert.equal(draftTicketLedger.data.balance_due_cents, 0, "Draft invoice must NOT count toward Balance Due");
    assert.equal(draftTicketLedger.data.draft_invoices.length, 1);

    // 2) Draft hidden from Customer Portal
    const portalTokRes = await reqJson(
      "POST",
      "/api/portal/tokens",
      { customer_id: customerId, job_id: jobPartsId },
      adminToken,
    );
    assert.equal(portalTokRes.status, 201);
    const portalToken = portalTokRes.data.token;
    const portalBeforeIssue = await reqJson("GET", `/api/portal/${portalToken}`, undefined, null);
    assert.equal(portalBeforeIssue.status, 200);
    assert.equal(
      portalBeforeIssue.data.invoices.some((i) => i.id === draftInvId),
      false,
      "Draft invoice must be completely hidden from Customer Portal",
    );

    // 3) Recording payment on Draft is rejected (400)
    const payDraftLegacy = await reqJson(
      "POST",
      `/api/invoices/${draftInvId}/payments`,
      { amount: 50, method: "cash" },
      adminToken,
    );
    assert.equal(payDraftLegacy.status, 400);

    // 4) Bare manual status override PUT /api/invoices/:id { status: 'paid' } is blocked (400)
    const barePaid = await reqJson(
      "PUT",
      `/api/invoices/${draftInvId}`,
      { status: "paid" },
      adminToken,
    );
    assert.equal(barePaid.status, 400);

    // 5) Issue Draft -> becomes Sent, visible in Portal, included in Balance Due
    const issueRes = await reqJson("POST", `/api/invoices/${draftInvId}/issue`, { send_email: false }, adminToken);
    assert.equal(issueRes.status, 200);
    assert.equal(issueRes.data.invoice.status, "sent");

    const portalAfterIssue = await reqJson("GET", `/api/portal/${portalToken}`, undefined, null);
    assert.equal(
      portalAfterIssue.data.invoices.some((i) => i.id === draftInvId),
      true,
      "Issued invoice must appear in Customer Portal",
    );

    // Issued invoice blocks line additions (400)
    const addOnIssued = await reqJson(
      "POST",
      `/api/invoices/${draftInvId}/lines`,
      { description: "Late fee", quantity: 1, unit_price: 25 },
      adminToken,
    );
    assert.equal(addOnIssued.status, 400);

    // Removing a used part that is on an ISSUED invoice returns 409 warning!
    const delUsedIssued = await reqJson("DELETE", `/api/job-materials/${jobMatId}`, undefined, adminToken);
    assert.equal(delUsedIssued.status, 409);

    // Reopen to Draft succeeds because $0 paid
    const reopenRes = await reqJson("POST", `/api/invoices/${draftInvId}/reopen-draft`, {}, adminToken);
    assert.equal(reopenRes.status, 200);
    assert.equal(reopenRes.data.invoice.status, "draft");

    // Re-issue, then add a new part -> automatically spawns a NEW Draft invoice!
    await reqJson("POST", `/api/invoices/${draftInvId}/issue`, { send_email: false }, adminToken);
    const mat2Res = await reqJson(
      "POST",
      "/api/materials",
      { name: "Contactor 2-Pole", sku: "CNT-2P", unit: "ea", unit_cost: 12, retail_price: 65, in_stock: 5 },
      adminToken,
    );
    const addMat2 = await reqJson(
      "POST",
      `/api/jobs/${jobPartsId}/materials`,
      { material_id: mat2Res.data.material.id, quantity: 1 },
      adminToken,
    );
    assert.equal(addMat2.status, 201);
    const ledgerAfterNewPart = await reqJson("GET", `/api/tickets/${jobPartsId}/payments`, undefined, adminToken);
    assert.equal(ledgerAfterNewPart.data.draft_invoices.length, 1, "Adding a part when only issued invoices exist should spawn a fresh Draft");

    // =========================================================================
    // 3. PART 5: GOOD-BETTER-BEST QUOTE STATUS SYNC, PORTAL LOCK & CONVERSION
    // =========================================================================
    const quoteJobRes = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "GBB Conversion Ticket",
        price: 0,
        scheduled_date: "2026-12-24",
        scheduled_time: "14:00",
        status: "in_progress",
      },
      adminToken,
    );
    const quoteJobId = quoteJobRes.data.id;

    const createQuote = await reqJson(
      "POST",
      "/api/quotes",
      {
        customer_id: customerId,
        job_id: quoteJobId,
        title: "AC Repair Proposals",
        tax_rate: 7,
        options: [
          {
            tier: "good",
            name: "Good — Capacitor Swap",
            summary: "Replace failed dual run capacitor",
            recommended: false,
            items: [{ material_id: matId, description: "Capacitor 45/5", quantity: 1, unit_cost: 18, unit_price: 150, taxable: true }],
          },
          {
            tier: "better",
            name: "Better — Full Electrical Refresh",
            summary: "Capacitor + Contactor + Surge Protection",
            recommended: true,
            items: [
              { material_id: matId, description: "Capacitor 45/5", quantity: 1, unit_cost: 18, unit_price: 150, taxable: true },
              { description: "Hard-Start Kit & Surge Protector", quantity: 1, unit_cost: 40, unit_price: 250, taxable: true },
            ],
          },
        ],
      },
      adminToken,
    );
    assert.equal(createQuote.status, 201);
    const quoteId = createQuote.data.quote.id;
    const betterOptionId = createQuote.data.quote.options.find((o) => o.tier === "better").id;
    const goodOptionId = createQuote.data.quote.options.find((o) => o.tier === "good").id;

    const qPortalTokRes = await reqJson(
      "POST",
      "/api/portal/tokens",
      { customer_id: customerId, job_id: quoteJobId },
      adminToken,
    );
    const qPortalToken = qPortalTokRes.data.token;

    // Draft quote is hidden from Customer Portal and cannot be approved via portal (404)
    const portalDraftQ = await reqJson("GET", `/api/portal/${qPortalToken}`, undefined, null);
    assert.equal(portalDraftQ.data.quotes.some((q) => q.id === quoteId), false);
    const approveDraftPortal = await reqJson(
      "POST",
      `/api/portal/${qPortalToken}/quotes/${quoteId}/approve`,
      { option_id: betterOptionId },
      null,
    );
    assert.equal(approveDraftPortal.status, 404);

    // Send quote -> now visible in Portal -> customer approves Better option
    await reqJson("POST", `/api/quotes/${quoteId}/send`, {}, adminToken);
    const approvePortal1 = await reqJson(
      "POST",
      `/api/portal/${qPortalToken}/quotes/${quoteId}/approve`,
      { option_id: betterOptionId },
      null,
    );
    assert.equal(approvePortal1.status, 200);
    assert.equal(approvePortal1.data.ok, true);
    const quoteAfterPortalApprove = await reqJson("GET", `/api/quotes/${quoteId}`, undefined, adminToken);
    assert.equal(quoteAfterPortalApprove.data.quote.status, "approved");

    // Second approval attempt via Portal returns 409 (locked)
    const approvePortal2 = await reqJson(
      "POST",
      `/api/portal/${qPortalToken}/quotes/${quoteId}/approve`,
      { option_id: goodOptionId },
      null,
    );
    assert.equal(approvePortal2.status, 409);

    // Calling /send on an already-approved quote does NOT regress status to 'sent'
    await reqJson("POST", `/api/quotes/${quoteId}/send`, {}, adminToken);
    const quoteCheck = await reqJson("GET", `/api/quotes/${quoteId}`, undefined, adminToken);
    assert.equal(quoteCheck.data.quote.status, "approved");

    // Log the capacitor as already used on quoteJobId BEFORE converting -> must link without duplicating!
    await reqJson(
      "POST",
      `/api/jobs/${quoteJobId}/materials`,
      { material_id: matId, quantity: 1 },
      adminToken,
    );

    // Convert quote to Draft Invoice
    const conv1 = await reqJson(
      "POST",
      `/api/quotes/${quoteId}/convert`,
      { target: "invoice", option_id: betterOptionId },
      adminToken,
    );
    assert.equal(conv1.status, 201);
    const convInvId = conv1.data.invoice_id;
    const convInv = await reqJson("GET", `/api/invoices/${convInvId}`, undefined, adminToken);
    assert.equal(convInv.data.invoice.status, "draft");
    assert.equal(convInv.data.invoice.tax_rate, 7);
    assert.equal(
      convInv.data.invoice.lines.some((l) => l.description === "Standard Service"),
      false,
      "Quote conversion must copy exact option items, NEVER 'Standard Service'",
    );
    const capLines = convInv.data.invoice.lines.filter((l) => l.source_part_id === matId);
    assert.equal(capLines.length, 1, "Already-used matching part must link to quote line without duplicating");
    assert.equal(capLines[0].is_locked_used_part, 1);

    // Re-converting returns existing invoice idempotently
    const conv2 = await reqJson(
      "POST",
      `/api/quotes/${quoteId}/convert`,
      { target: "invoice", option_id: betterOptionId },
      adminToken,
    );
    assert.equal(conv2.status, 200);
    assert.equal(conv2.data.invoice_id, convInvId);
    assert.equal(conv2.data.already_converted, true);

    // =========================================================================
    // 4. PART 4 & SAFEGUARD #2: AUDITABLE CREDITS + CROSS-MECHANISM GUARD + RBAC
    // =========================================================================
    // Create a Paid $150.00 Diagnostic Fee invoice for Alex Mercer
    const diagInvId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes)
       VALUES (?, 'INV-0200', ?, ?, 'sent', 150, 0, 0, 150, 'Diagnostic visit')`,
      [diagInvId, quoteJobId, customerId],
    );
    const payDiag = await reqJson(
      "POST",
      `/api/tickets/${quoteJobId}/payments/offline`,
      {
        invoice_id: diagInvId,
        method: "cash",
        amount_cents: 15000,
        tendered_cents: 15000,
        idempotency_key: randomUUID(),
      },
      adminToken,
    );
    assert.equal(payDiag.status, 201);

    // Technician CANNOT apply fee credit (action.invoice.apply_credit defaults OFF for Tech -> 403)
    const techCreditAttempt = await reqJson(
      "POST",
      `/api/invoices/${convInvId}/apply-fee-credit`,
      { source_invoice_id: diagInvId, amount_cents: 10000, pre_tax: true },
      techToken,
    );
    assert.equal(techCreditAttempt.status, 403);

    // Admin applies $100.00 pre-tax credit from INV-0200 onto Draft convInvId ($400 subtotal @ 7% -> $300 taxable + $21 tax = $321)
    const applyFeeCredit = await reqJson(
      "POST",
      `/api/invoices/${convInvId}/apply-fee-credit`,
      { source_invoice_id: diagInvId, amount_cents: 10000, pre_tax: true },
      adminToken,
    );
    assert.equal(applyFeeCredit.status, 201);
    assert.equal(applyFeeCredit.data.invoice.subtotal_cents, 30000);
    assert.equal(applyFeeCredit.data.invoice.tax_cents, 2100);
    assert.equal(applyFeeCredit.data.invoice.total_cents, 32100);

    // SAFEGUARD #2 (Cross-Mechanism Double-Credit Guard):
    // $100 of INV-0200's $150 is already credited via prior_invoice_credit line -> only $50 remains!
    // Trying to issue a $60 customer_credits memo from INV-0200 MUST FAIL (400)!
    const overMemo = await reqJson(
      "POST",
      `/api/customers/${customerId}/credits`,
      { amount_cents: 6000, reason: "Over-credit attempt", source_invoice_id: diagInvId },
      adminToken,
    );
    assert.equal(overMemo.status, 400, "Safeguard #2 must block issuing customer credit exceeding remaining uncredited amount");

    // Issuing the exact remaining $50.00 memo succeeds (201)!
    const okMemo = await reqJson(
      "POST",
      `/api/customers/${customerId}/credits`,
      { amount_cents: 5000, reason: "Remaining diagnostic credit", source_invoice_id: diagInvId },
      adminToken,
    );
    assert.equal(okMemo.status, 201);
    const creditMemoId = okMemo.data.credit.id;

    // Now $0 remains on INV-0200 — trying to apply another $1 fee credit from INV-0200 MUST FAIL (400)!
    const overFeeLine = await reqJson(
      "POST",
      `/api/invoices/${convInvId}/apply-fee-credit`,
      { source_invoice_id: diagInvId, amount_cents: 100, pre_tax: true },
      adminToken,
    );
    assert.equal(overFeeLine.status, 400, "Safeguard #2 must block draft credit line when source invoice is exhausted by customer credit memo");

    // Issue convInvId ($321.00 total) and test Mechanism 2 (Prior/External) + Mechanism 3 (Account Credit)
    await reqJson("POST", `/api/invoices/${convInvId}/issue`, { send_email: false }, adminToken);

    // Mechanism 2: External payment — Tech gets 403, missing notes gets 400, Admin succeeds
    const techExt = await reqJson(
      "POST",
      `/api/tickets/${quoteJobId}/payments/external`,
      { invoice_id: convInvId, amount_cents: 10000, notes: "Zelle #123" },
      techToken,
    );
    assert.equal(techExt.status, 403);

    const noNotesExt = await reqJson(
      "POST",
      `/api/tickets/${quoteJobId}/payments/external`,
      { invoice_id: convInvId, amount_cents: 10000, notes: "" },
      adminToken,
    );
    assert.equal(noNotesExt.status, 400);

    const adminExt = await reqJson(
      "POST",
      `/api/tickets/${quoteJobId}/payments/external`,
      { invoice_id: convInvId, amount_cents: 10000, notes: "Zelle confirmation #9921" },
      adminToken,
    );
    assert.equal(adminExt.status, 201);

    // Mechanism 3: Apply $50.00 Customer Account Credit -> decrements remaining_cents to 0
    const applyPool = await reqJson(
      "POST",
      `/api/tickets/${quoteJobId}/payments/apply-credit`,
      { invoice_id: convInvId, credit_id: creditMemoId, amount_cents: 5000 },
      adminToken,
    );
    assert.equal(applyPool.status, 201);
    const creditPaymentId = applyPool.data.payment.id;

    const creditsAfterApply = await reqJson("GET", `/api/customers/${customerId}/credits`, undefined, adminToken);
    assert.equal(creditsAfterApply.data.total_remaining_cents, 0);

    // Void the customer_credit payment -> restores remaining_cents back to 5000!
    const voidCreditPay = await reqJson(
      "POST",
      `/api/tickets/${quoteJobId}/payments/${creditPaymentId}/void`,
      { void_reason: "Customer preferred card instead" },
      adminToken,
    );
    assert.equal(voidCreditPay.status, 200);
    const creditsAfterVoid = await reqJson("GET", `/api/customers/${customerId}/credits`, undefined, adminToken);
    assert.equal(creditsAfterVoid.data.total_remaining_cents, 5000, "Voiding a customer_credit payment must restore credit pool balance");

    // =========================================================================
    // 5. SAFEGUARD #3: CANCEL/DELETE PAYMENT & USED-PART GUARDS + DEMO ISOLATION
    // =========================================================================
    // Trying to cancel convInvId (which has succeeded external payment + locked used part) without confirmation returns 409
    const cancelUnconfirmed = await reqJson(
      "POST",
      `/api/invoices/${convInvId}/cancel`,
      { reason: "Customer cancelled job" },
      adminToken,
    );
    assert.equal(cancelUnconfirmed.status, 409);
    assert.equal(cancelUnconfirmed.data.requires_confirmation, true);
    assert.equal(cancelUnconfirmed.data.has_succeeded_payments, true);
    assert.equal(cancelUnconfirmed.data.locked_used_parts_count > 0, true);

    // Silent DELETE on invoice with succeeded payments also blocked (409)
    const silentDelete = await reqJson("DELETE", `/api/invoices/${convInvId}`, undefined, adminToken);
    assert.equal(silentDelete.status, 409);

    // Confirming cancel with explicit acknowledgements succeeds (200)
    const cancelConfirmed = await reqJson(
      "POST",
      `/api/invoices/${convInvId}/cancel`,
      {
        reason: "Customer rescheduled and refunded via office",
        confirm_with_warnings: true,
      },
      adminToken,
    );
    assert.equal(cancelConfirmed.status, 200);
    assert.equal(cancelConfirmed.data.invoice.status, "cancelled");

    // Demo Isolation Guard: is_demo = 1 ticket cannot redeem real customer_credits OR mint real customer_credits
    const demoJobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, notes, status, scheduled_date, is_demo)
       VALUES (?, 'JOB-DEMO', ?, 'Demo Walkthrough', 'in_progress', '2026-12-24', 1)`,
      [demoJobId, customerId],
    );
    const demoInvId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total)
       VALUES (?, 'INV-DEMO1', ?, ?, 'sent', 100, 0, 0, 100)`,
      [demoInvId, demoJobId, customerId],
    );
    const demoApplyCredit = await reqJson(
      "POST",
      `/api/tickets/${demoJobId}/payments/apply-credit`,
      { invoice_id: demoInvId, credit_id: creditMemoId, amount_cents: 5000 },
      adminToken,
    );
    assert.equal(demoApplyCredit.status, 400, "Demo ticket must NOT be allowed to consume real customer account credits");

    const demoMintCredit = await reqJson(
      "POST",
      `/api/customers/${customerId}/credits`,
      { amount_cents: 2500, reason: "Demo credit", source_invoice_id: demoInvId },
      adminToken,
    );
    assert.equal(demoMintCredit.status, 400, "Demo invoice must NOT be allowed to issue real customer account credits");

    // Verify Workspace Settings credit_before_tax_default persists cleanly
    const wsBefore = await reqJson("GET", "/api/settings/workspace", undefined, adminToken);
    assert.equal(wsBefore.data.credit_before_tax_default, true);
    const wsUpdate = await reqJson(
      "PUT",
      "/api/settings/workspace",
      { credit_before_tax_default: false },
      adminToken,
    );
    assert.equal(wsUpdate.status, 200);
    assert.equal(wsUpdate.data.credit_before_tax_default, false);

    closeLocalDatabase();
  } finally {
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevUploads === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = prevUploads;
    if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    if (prevAdminPw === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPw;
    if (prevAdminPin === undefined) delete process.env.ADMIN_PIN;
    else process.env.ADMIN_PIN = prevAdminPin;
    rmSync(dir, { recursive: true, force: true });
  }
});
