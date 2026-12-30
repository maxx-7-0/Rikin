import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function isoDaysFromNow(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ════════════════════════════════════════════════════════════════════
// Test 1: Full Multi-Payer End-to-End (Master Toggle, Presets, Customer
// Isolation, Auto-Trigger Precedence, Home Warranty Split/Cap/COD,
// OEM Warranty Direct Claim & Auto-RMA, Privacy, Bigcapital, Recall & RBAC)
// ════════════════════════════════════════════════════════════════════

test("Pattern 3 Multi-Payer & Split-Billing full backend verification (Toggle, Home Warranty, OEM Auto-RMA, Privacy, Bigcapital, Recall, RBAC)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-mp-e2e-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-mp-e2e-enc-key-256-bit";

  const { closeLocalDatabase, initDB, openLocalDatabase, get, query, run } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema, createUserSession } = await import("../src/server/lib/auth-store.ts");
  const {
    ensureMultiPayerSchema,
    isInvoiceEligibleForBigcapitalSync,
    isWarrantyBillingEnabled,
    maybeStageOemAutoRmaForPartUnit,
  } = await import("../src/server/lib/multi-payer-billing.ts");
  const { resolveTargetInvoiceForCollection } = await import("../src/server/lib/ticket-payments-ledger.ts");
  const { scheduleReviewRequestForInvoice, scheduleReviewRequestForWorkOrder } = await import(
    "../src/server/routes/reviews.ts"
  );
  const { normalizeRapidIntakeExtraction } = await import("../src/server/lib/rapid-intake-extractor.ts");
  const { ensurePartUnitsSchema } = await import("../src/server/fsm-part-units.ts");

  try {
    const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(sqlite);
    await ensureAuthRbacSchema();
    await ensureMultiPayerSchema();
    await ensurePartUnitsSchema();

    // ── 0. Master Feature Toggle defaults to false on fresh DB & guards payer endpoints ──
    assert.equal(await isWarrantyBillingEnabled(), false, "Fresh workspace must default warranty_billing_enabled = false");

    // Set a known workspace tax rate of 10% and enable Google Reviews so math & review guards are exact
    await run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('default_tax_rate', '10', datetime('now')) ON CONFLICT(key) DO UPDATE SET value = '10'",
    );
    await run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('review_requests_enabled', '1', datetime('now')) ON CONFLICT(key) DO UPDATE SET value = '1'",
    );
    await run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('review_google_url', 'https://g.page/r/test-review', datetime('now')) ON CONFLICT(key) DO UPDATE SET value = 'https://g.page/r/test-review'",
    );

    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin' LIMIT 1");
    const techRole = await get("SELECT id FROM roles WHERE lower(name) IN ('technician','tech') LIMIT 1");
    const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
    const adminSess = await createUserSession({ userId: adminUser.id });

    const techId = crypto.randomUUID();
    const techUserId = crypto.randomUUID();
    await run(
      "INSERT INTO technicians (id, name, email, phone, color, active) VALUES (?, 'Sam Field', 'sam@rikin.test', '555-3000', '#2563eb', 1)",
      [techId],
    );
    await run(
      "INSERT INTO users (id, username, display_name, role_id, technician_id, password_hash, is_active) VALUES (?, 'sam.tech', 'Sam Field', ?, ?, 'scrypt:test:1', 1)",
      [techUserId, techRole.id, techId],
    );
    const techSess = await createUserSession({ userId: techUserId });

    const req = async (method, path, body, token = adminSess.rawToken) => {
      const headers = { Authorization: `Bearer ${token}` };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await app.request(path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text };
      }
      return { status: res.status, json };
    };

    const wsRes = await req("GET", "/api/settings/workspace");
    assert.equal(wsRes.status, 200);
    assert.equal(wsRes.json.warranty_billing_enabled, false);

    const bootRes = await req("GET", "/api/customization/bootstrap");
    assert.equal(bootRes.status, 200);
    assert.equal(bootRes.json.warranty_billing_enabled, false);

    const homeCustId = crypto.randomUUID();
    await run(
      "INSERT INTO customers (id, name, email, phone, address, email_opt_in, sms_opt_in) VALUES (?, 'Jane Homeowner', 'jane@home.test', '555-4000', '100 Maple St', 1, 1)",
      [homeCustId],
    );

    // While toggle is OFF: tickets remain pure COD, payer mutations return 409, OEM Auto-RMA skipped
    const disabledJobRes = await req("POST", "/api/jobs", {
      customer_id: homeCustId,
      scheduled_date: isoDaysFromNow(1),
      dispatch_source: "ServicePower",
      warranty_claim_number: "SP-DISABLED-1",
    });
    assert.equal(disabledJobRes.status, 201);
    assert.equal(disabledJobRes.json.billing_mode, "cod");
    assert.equal(disabledJobRes.json.warranty_claim_number, "SP-DISABLED-1");

    const blockedDiag = await req("POST", `/api/jobs/${disabledJobRes.json.id}/billing/diagnostic-split`, {
      diagnostic_total_fee: 100,
      customer_copay_amount: 75,
    });
    assert.equal(blockedDiag.status, 409, "Diagnostic split must return 409 when warranty_billing_enabled is false");

    const blockedConfig = await req("PATCH", `/api/jobs/${disabledJobRes.json.id}/billing/config`, {
      billing_mode: "home_warranty",
    });
    assert.equal(blockedConfig.status, 409, "Non-COD mode switch must return 409 when toggle is false");

    const skippedRma = await maybeStageOemAutoRmaForPartUnit({
      partUnitId: crypto.randomUUID(),
      jobId: disabledJobRes.json.id,
    });
    assert.equal(skippedRma.staged, false);
    assert.equal(skippedRma.reason, "warranty_billing_disabled");

    // ── 1. Enable warranty_billing_enabled & seed starter presets (append-only) ──
    const enableRes = await req("PATCH", "/api/settings/billing/payers/config", {
      warranty_billing_enabled: true,
    });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.json.warranty_billing_enabled, true);

    const presets1 = await req("POST", "/api/settings/billing/payers/presets", {});
    assert.ok(presets1.status === 200 || presets1.status === 201, `Unexpected presets status ${presets1.status}`);
    assert.equal(presets1.json.created_count, 3);

    // Calling presets a second time is strictly append-only (0 duplicates)
    const presets2 = await req("POST", "/api/settings/billing/payers/presets", {});
    assert.ok(presets2.status === 200 || presets2.status === 201, `Unexpected presets2 status ${presets2.status}`);
    assert.equal(presets2.json.created_count, 0);

    const listPayersRes = await req("GET", "/api/settings/billing/payers");
    assert.equal(listPayersRes.status, 200);
    const hwPayer = listPayersRes.json.payers.find((p) => p.payer_type === "home_warranty");
    const oemPayer = listPayersRes.json.payers.find((p) => p.payer_type === "oem_warranty");
    assert.ok(hwPayer?.linked_customer_id, "Home Warranty preset must create linked billing_payer customer");
    assert.ok(oemPayer?.linked_customer_id, "ServicePower preset must create linked billing_payer customer");

    // ── 2. Corporate Customer Isolation on GET /api/customers & /api/customers/all ──
    const defaultCustomers = await req("GET", "/api/customers");
    assert.equal(defaultCustomers.status, 200);
    assert.ok(
      defaultCustomers.json.customers.every((c) => c.customer_kind !== "billing_payer"),
      "Default GET /api/customers must exclude billing_payer corporate rows",
    );
    assert.ok(defaultCustomers.json.customers.some((c) => c.id === homeCustId));

    const defaultAllCustomers = await req("GET", "/api/customers/all");
    assert.equal(defaultAllCustomers.status, 200);
    assert.ok(
      !defaultAllCustomers.json.customers.some((c) => c.id === hwPayer.linked_customer_id),
      "Default GET /api/customers/all must exclude billing_payer rows",
    );

    const onlyPayersCust = await req("GET", "/api/customers?customer_kind=billing_payer");
    assert.equal(onlyPayersCust.status, 200);
    assert.ok(onlyPayersCust.json.customers.some((c) => c.id === hwPayer.linked_customer_id));
    assert.ok(!onlyPayersCust.json.customers.some((c) => c.id === homeCustId));

    // ── 3. Auto-Trigger Precedence (Dispatch Source First, Warranty # Second) & Legacy Fallback ──
    await req("PATCH", `/api/settings/billing/payers/${hwPayer.id}`, {
      match_dispatch_sources: ["Home Warranty", "AHS"],
      match_when_warranty_number_present: true,
    });

    // Job with BOTH dispatch_source='ServicePower' (OEM) AND warranty_claim_number='SP-1001':
    // Dispatch source MUST win over warranty_claim_number!
    const precedenceJob = await req("POST", "/api/jobs", {
      customer_id: homeCustId,
      technician_id: techId,
      scheduled_date: isoDaysFromNow(1),
      dispatch_source: "ServicePower",
      warranty_claim_number: "SP-1001",
    });
    assert.equal(precedenceJob.status, 201);
    assert.equal(precedenceJob.json.billing_mode, "oem_warranty", "Dispatch source must match before warranty number");
    assert.equal(precedenceJob.json.payer_id, oemPayer.id);
    assert.equal(precedenceJob.json.warranty_claim_number, "SP-1001");
    assert.ok(
      precedenceJob.json.tags.some((t) => t.name === "OEM Warranty"),
      "Auto-applied OEM Warranty tag must attach",
    );

    // Job with unknown dispatch_source but legacy custom_fields { "Warranty #": "HW-909", "Approval #": "AUTH-42" }
    // -> fallback extracts native fields AND matches Home Warranty by warranty number!
    const hwJobRes = await req("POST", "/api/jobs", {
      customer_id: homeCustId,
      technician_id: techId,
      scheduled_date: isoDaysFromNow(1),
      custom_fields: { "Warranty #": "HW-909", "Approval #": "AUTH-42" },
    });
    assert.equal(hwJobRes.status, 201);
    assert.equal(hwJobRes.json.billing_mode, "home_warranty", "Fallback warranty # must auto-match Home Warranty");
    assert.equal(hwJobRes.json.payer_id, hwPayer.id);
    assert.equal(hwJobRes.json.warranty_claim_number, "HW-909");
    assert.equal(hwJobRes.json.approval_number, "AUTH-42");
    assert.ok(hwJobRes.json.tags.some((t) => t.name === "Home Warranty"));

    // Rapid Intake normalizer natively exposes warranty_claim_number & approval_number
    const rapidNorm = normalizeRapidIntakeExtraction({
      dispatch: {
        dispatch_warranty_number: "WO-7788",
        approval_number: "PREAUTH-55",
        work_order_source: "ServicePower",
      },
    });
    assert.equal(rapidNorm.structured.warranty_claim_number, "WO-7788");
    assert.equal(rapidNorm.structured.approval_number, "PREAUTH-55");
    assert.equal(rapidNorm.nested.dispatch.warranty_claim_number, "WO-7788");
    assert.equal(rapidNorm.nested.dispatch.approval_number, "PREAUTH-55");

    // Browser Bridge import natively sets warranty_claim_number, approval_number & auto-triggers ServicePower
    const bridgeToken = "test-bridge-secret-token-123456";
    const { setEncryptedAppSetting } = await import("../src/server/fsm-auth-webhooks.ts");
    const { sha256Hex } = await import("../src/server/lib/crypto.ts");
    await run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('bridge_enabled', '1')");
    await setEncryptedAppSetting("bridge_token_hash", sha256Hex(bridgeToken));
    const bridgeRes = await app.request("/api/bridge/import-dispatch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bridgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        dispatchNumber: "BR-SP-4410",
        approvalNumber: "BR-AUTH-9",
        dispatchSource: "ServicePower",
        customerName: "Bridge Customer",
        phone: "555-7777",
      }),
    });
    assert.equal(bridgeRes.status, 200);
    const bridgeJson = await bridgeRes.json();
    assert.equal(bridgeJson.warranty_claim_number, "BR-SP-4410");
    assert.equal(bridgeJson.approval_number, "BR-AUTH-9");
    assert.equal(bridgeJson.billing_mode, "oem_warranty");
    assert.equal(bridgeJson.payer_id, oemPayer.id);

    // ── 4. Home Warranty Split ($75/$25), Visit 1 Paid, Partial Cap -> Visit 2 Invoice, Submit Claim ──
    const hwJobId = hwJobRes.json.id;
    const splitRes = await req("POST", `/api/jobs/${hwJobId}/billing/diagnostic-split`, {
      diagnostic_total_fee: 100,
      customer_copay_amount: 75,
    });
    assert.equal(splitRes.status, 200);
    assert.equal(splitRes.json.customer_copay_amount, 75);
    assert.equal(splitRes.json.payer_diagnostic_share, 25);

    const visit1CustInv = splitRes.json.customer_invoice;
    const payerDraftInv = splitRes.json.payer_invoice;
    assert.equal(visit1CustInv.bill_to_type, "customer");
    assert.equal(Number(visit1CustInv.total), 75);
    assert.equal(payerDraftInv.bill_to_type, "payer");
    assert.equal(payerDraftInv.status, "draft");
    assert.equal(Number(payerDraftInv.tax_rate), 0, "Tax-inclusive payer invoice must charge 0% tax");
    assert.equal(Number(payerDraftInv.tax_amount), 0);
    assert.equal(Number(payerDraftInv.total), 25);
    assert.equal(payerDraftInv.customer_id, hwPayer.linked_customer_id);
    assert.ok(splitRes.json.estimated_contractor_tax_hint?.applicable, "Tax-inclusive payer must return contractor tax hint");

    // Bigcapital MUST NOT sync a draft payer invoice
    assert.equal(isInvoiceEligibleForBigcapitalSync(payerDraftInv), false);

    // Pay Visit 1 Customer Copay ($75 cash)
    const payV1 = await req("POST", `/api/tickets/${hwJobId}/payments/offline`, {
      invoice_id: visit1CustInv.id,
      method: "cash",
      amount_cents: 7500,
      tendered_cents: 7500,
      idempotency_key: crypto.randomUUID(),
    });
    assert.equal(payV1.status, 201, `payV1 failed (${payV1.status}): ${JSON.stringify(payV1.json)}`);
    const v1AfterPay = await get("SELECT status, total FROM invoices WHERE id = ?", [visit1CustInv.id]);
    assert.equal(v1AfterPay.status, "paid");

    // Log a Home Warranty repair part ($200 retail / $80 cost) -> defaults to payer_billable & lands on Draft Payer Invoice
    const matId = crypto.randomUUID();
    await run(
      "INSERT INTO materials (id, name, part_number, sku, unit, unit_cost, retail_price, in_stock) VALUES (?, 'Main Control Board', 'MCB-500', 'MCB-500', 'ea', 80, 200, 5)",
      [matId],
    );
    const addMatHw = await req("POST", `/api/jobs/${hwJobId}/materials`, {
      material_id: matId,
      quantity: 1,
    });
    assert.equal(addMatHw.status, 201);

    const payerAfterPart = await get("SELECT total, tax_amount, status FROM invoices WHERE id = ?", [payerDraftInv.id]);
    assert.equal(Number(payerAfterPart.total), 225, "Payer draft should now be $25 diag share + $200 part = $225");
    assert.equal(Number(payerAfterPart.tax_amount), 0);
    assert.equal(payerAfterPart.status, "draft");

    // Submit pre-auth -> stays draft
    const subAuth = await req("POST", `/api/jobs/${hwJobId}/billing/payer-auth`, {
      action: "submit",
      submitted_estimate_total: 225,
    });
    assert.equal(subAuth.status, 200);
    assert.equal(subAuth.json.payer_invoice.status, "draft");
    assert.equal(subAuth.json.payer_invoice.auth_status, "submitted");

    // Approve Partial Cap ($150 approved on $225 total) -> Payer stays DRAFT (confirmed choice #1)
    // and spawns a NEW Visit 2 Customer Invoice for exact $75 over-cap (confirmed choice #2)!
    const partialRes = await req("POST", `/api/jobs/${hwJobId}/billing/payer-auth`, {
      action: "approve_partial",
      approved_payout_amount: 150,
      approval_number: "AUTH-CAP-150",
    });
    assert.equal(partialRes.status, 200);
    assert.equal(partialRes.json.payer_invoice.status, "draft", "Payer invoice must remain draft on approve_partial");
    assert.equal(partialRes.json.payer_invoice.auth_status, "approved_partial");
    assert.equal(Number(partialRes.json.payer_invoice.total), 150);
    assert.equal(partialRes.json.overcap_amount, 75);

    const visit2OvercapInv = partialRes.json.customer_invoice;
    assert.ok(visit2OvercapInv, "Over-cap must create a Visit 2 customer invoice");
    assert.notEqual(visit2OvercapInv.id, visit1CustInv.id, "Must NOT mutate paid Visit 1 copay invoice");
    assert.equal(visit2OvercapInv.bill_to_type, "customer");
    assert.equal(Number(visit2OvercapInv.subtotal), 75);

    // Visit 1 paid invoice remains untouched
    const v1StillPaid = await get("SELECT status, total FROM invoices WHERE id = ?", [visit1CustInv.id]);
    assert.equal(v1StillPaid.status, "paid");
    assert.equal(Number(v1StillPaid.total), 75);

    // Submit Claim -> transitions Payer Invoice to status='sent', auth_status='claim_submitted'
    // Verify ZERO outbound comms (no outbound_messages, no job_messages, no review_requests)
    const notifBefore = await get("SELECT COUNT(*) AS n FROM outbound_messages WHERE job_id = ?", [hwJobId]);
    const portalMsgBefore = await get("SELECT COUNT(*) AS n FROM job_messages WHERE job_id = ?", [hwJobId]);
    const reviewBefore = await get("SELECT COUNT(*) AS n FROM review_requests WHERE work_order_id = ?", [hwJobId]);

    const submitClaimRes = await req("POST", `/api/jobs/${hwJobId}/billing/payer-auth`, {
      action: "submit_claim",
    });
    assert.equal(submitClaimRes.status, 200);
    assert.equal(submitClaimRes.json.payer_invoice.status, "sent");
    assert.equal(submitClaimRes.json.payer_invoice.auth_status, "claim_submitted");
    assert.equal(
      isInvoiceEligibleForBigcapitalSync(submitClaimRes.json.payer_invoice),
      true,
      "Submitted payer invoice must be eligible for Bigcapital sync",
    );

    const notifAfter = await get("SELECT COUNT(*) AS n FROM outbound_messages WHERE job_id = ?", [hwJobId]);
    const portalMsgAfter = await get("SELECT COUNT(*) AS n FROM job_messages WHERE job_id = ?", [hwJobId]);
    const reviewAfter = await get("SELECT COUNT(*) AS n FROM review_requests WHERE work_order_id = ?", [hwJobId]);
    assert.equal(notifAfter.n, notifBefore.n, "Zero outbound email/SMS messages on submit_claim");
    assert.equal(portalMsgAfter.n, portalMsgBefore.n, "Zero portal/job messages on submit_claim");
    assert.equal(reviewAfter.n, reviewBefore.n, "Zero review requests scheduled on payer submit_claim");

    // ── 5. Convert to COD: Void Payer Draft, Visit 2 COD Invoice with Non-Taxable Copay Credit & Tax Clamped >= $0 ──
    const codConvJobRes = await req("POST", "/api/jobs", {
      customer_id: homeCustId,
      technician_id: techId,
      scheduled_date: isoDaysFromNow(1),
      dispatch_source: "AHS",
      warranty_claim_number: "AHS-DENY-1",
    });
    assert.equal(codConvJobRes.status, 201);
    const codJobId = codConvJobRes.json.id;
    const codSplit = await req("POST", `/api/jobs/${codJobId}/billing/diagnostic-split`, {
      diagnostic_total_fee: 100,
      customer_copay_amount: 75,
    });
    assert.equal(codSplit.status, 200);
    const codPayV1 = await req("POST", `/api/tickets/${codJobId}/payments/offline`, {
      invoice_id: codSplit.json.customer_invoice.id,
      method: "cash",
      amount_cents: 7500,
      tendered_cents: 7500,
      idempotency_key: crypto.randomUUID(),
    });
    assert.equal(codPayV1.status, 201);

    // Convert to COD with $200 repair total (10% tax on $200 = $20; -$75 non-taxable copay credit => $145 total!)
    const convRes = await req("POST", `/api/jobs/${codJobId}/billing/payer-auth`, {
      action: "convert_to_cod",
      cod_repair_total: 200,
      credit_paid_copay: true,
    });
    assert.equal(convRes.status, 200);
    assert.equal(convRes.json.billing_mode, "cod");
    assert.equal(convRes.json.payer_invoice.status, "cancelled");
    assert.equal(convRes.json.payer_invoice.auth_status, "denied");
    assert.equal(convRes.json.credited_copay, 75);

    const v2CodInv = convRes.json.customer_invoice;
    assert.notEqual(v2CodInv.id, codSplit.json.customer_invoice.id, "Convert to COD must create a Visit 2 customer invoice");
    const creditLine = v2CodInv.lines.find((l) => l.source_type === "prior_invoice_credit");
    assert.ok(creditLine, "Visit 2 COD invoice must contain prior_invoice_credit line");
    assert.equal(Number(creditLine.is_taxable), 0, "Diagnostic Copay Credit MUST be non-taxable (is_taxable = 0)");
    assert.equal(Number(creditLine.total), -75);
    assert.equal(Number(v2CodInv.tax_amount), 20, "10% tax applies cleanly to $200 taxable repair ($20), unaffected by -$75 non-taxable credit");
    assert.equal(Number(v2CodInv.total), 145, "Total = $200 + $20 tax - $75 copay credit = $145.00");

    // Verify tax clamps cleanly >= $0.00 even when credit exceeds taxable charges
    const codZeroTaxJobRes = await req("POST", "/api/jobs", {
      customer_id: homeCustId,
      scheduled_date: isoDaysFromNow(1),
      dispatch_source: "AHS",
      warranty_claim_number: "AHS-SMALL-2",
    });
    const smallSplit = await req("POST", `/api/jobs/${codZeroTaxJobRes.json.id}/billing/diagnostic-split`, {
      diagnostic_total_fee: 100,
      customer_copay_amount: 75,
    });
    await req("POST", `/api/tickets/${codZeroTaxJobRes.json.id}/payments/offline`, {
      invoice_id: smallSplit.json.customer_invoice.id,
      method: "cash",
      amount_cents: 7500,
      tendered_cents: 7500,
      idempotency_key: crypto.randomUUID(),
    });
    const smallConv = await req("POST", `/api/jobs/${codZeroTaxJobRes.json.id}/billing/payer-auth`, {
      action: "convert_to_cod",
      cod_repair_total: 50,
      credit_paid_copay: true,
    });
    assert.equal(smallConv.status, 200);
    assert.ok(Number(smallConv.json.customer_invoice.tax_amount) >= 0, "Invoice tax must never go negative");
    assert.equal(Number(smallConv.json.customer_invoice.tax_amount), 5, "10% tax on $50 taxable charge = $5");

    // ── 6. OEM Warranty Direct submit_claim (no pre-auth, blank Approval #) + OEM Auto-RMA + Line Toggle ──
    const oemJobId = precedenceJob.json.id;

    const oemDiag = await req("POST", `/api/jobs/${oemJobId}/billing/diagnostic-split`, {
      diagnostic_total_fee: 100,
      customer_copay_amount: 0,
    });
    assert.equal(oemDiag.status, 200);
    assert.equal(oemDiag.json.customer_invoice, null, "No $0 customer invoice when customer_copay_amount is 0");
    assert.equal(oemDiag.json.payer_invoice.status, "draft");

    const directClaim = await req("POST", `/api/jobs/${oemJobId}/billing/payer-auth`, {
      action: "submit_claim",
      approval_number: "",
    });
    assert.equal(directClaim.status, 200, "OEM Warranty must allow direct submit_claim with blank Approval # and no prior pre-auth");
    assert.equal(directClaim.json.payer_invoice.status, "sent");
    assert.equal(directClaim.json.payer_invoice.auth_status, "claim_submitted");
    assert.equal(directClaim.json.payer_invoice.auth_number, "");

    // Mint serialized P-xxxx unit with distributor cost, invoice #, and attachment_id
    const whId = crypto.randomUUID();
    const attId = crypto.randomUUID();
    await run("INSERT INTO locations (id, name, type, active) VALUES (?, 'Main Warehouse', 'warehouse', 1)", [whId]);
    await run(
      "INSERT INTO document_attachments (id, record_type, record_id, filename, mime_type, byte_size, storage_key) VALUES (?, 'part_unit', '', 'marcone-inv.pdf', 'application/pdf', 1200, 'uploads/marcone-inv.pdf')",
      [attId],
    );
    const unitId = crypto.randomUUID();
    await run(
      `INSERT INTO part_units (id, unit_code, material_id, part_number, distributor_name, distributor_invoice_number, attachment_id, unit_cost, quantity, location_id, status)
       VALUES (?, 'P-8801', ?, 'MCB-500', 'Marcone', 'INV-MAR-998', ?, 42.5, 1, ?, 'in_stock')`,
      [unitId, matId, attId, whId],
    );

    // Mark P-8801 used on OEM job -> defaults part_billing_mode='distributor_rma', bills $0 to customer & payer, auto-stages RMA!
    const useUnitRes = await req("POST", `/api/part-units/${unitId}/use`, { job_id: oemJobId });
    assert.equal(useUnitRes.status, 200);
    assert.equal(useUnitRes.json.oem_auto_rma.staged, true);

    const stagedUnit = await get(
      "SELECT status, rma_reason, rma_credit_amount, unit_cost, distributor_name, distributor_invoice_number, attachment_id FROM part_units WHERE id = ?",
      [unitId],
    );
    assert.equal(stagedUnit.status, "rma_pending");
    assert.equal(stagedUnit.rma_reason, "Warranty Refund");
    assert.equal(stagedUnit.distributor_name, "Marcone");
    assert.equal(Number(stagedUnit.unit_cost), 42.5);
    assert.equal(Number(stagedUnit.rma_credit_amount), 42.5);
    assert.equal(stagedUnit.distributor_invoice_number, "INV-MAR-998");
    assert.equal(stagedUnit.attachment_id, attId);

    // Idempotency check: second call must not duplicate or overwrite
    const repeatAutoRma = await maybeStageOemAutoRmaForPartUnit({ partUnitId: unitId, jobId: oemJobId });
    assert.equal(repeatAutoRma.staged, false);
    assert.equal(repeatAutoRma.already_staged, true);

    const oemCustInvsBeforeToggle = await query(
      "SELECT id FROM invoices WHERE job_id = ? AND COALESCE(bill_to_type, 'customer') = 'customer'",
      [oemJobId],
    );
    assert.equal(oemCustInvsBeforeToggle.length, 0);

    // Toggle material line to customer_billable -> bills retail ($200) + 10% customer tax ($20) = $220 on Customer Draft
    const oemJm = await get("SELECT id, part_billing_mode FROM job_materials WHERE job_id = ? AND part_unit_id = ?", [
      oemJobId,
      unitId,
    ]);
    assert.equal(oemJm.part_billing_mode, "distributor_rma");

    const toggleCustRes = await req("PATCH", `/api/jobs/${oemJobId}/materials/${oemJm.id}/billing-mode`, {
      part_billing_mode: "customer_billable",
    });
    assert.equal(toggleCustRes.status, 200);
    assert.equal(toggleCustRes.json.part_billing_mode, "customer_billable");
    const oemCustInv = await get(
      "SELECT total, tax_amount, bill_to_type FROM invoices WHERE job_id = ? AND COALESCE(bill_to_type, 'customer') = 'customer' LIMIT 1",
      [oemJobId],
    );
    assert.ok(oemCustInv, "Toggling part to customer_billable must spawn Customer Draft invoice");
    assert.equal(Number(oemCustInv.tax_amount), 20);
    assert.equal(Number(oemCustInv.total), 220);

    // ── 7. Airtight Customer Privacy, Portal, Stripe, Reminders, Recall Review Exclusion & Tech RBAC ──
    const badPortalTok = await req("POST", "/api/portal/tokens", { customer_id: hwPayer.linked_customer_id });
    assert.equal(badPortalTok.status, 400, "Portal tokens must be blocked for billing_payer accounts");

    const goodPortalTok = await req("POST", "/api/portal/tokens", { customer_id: homeCustId, job_id: hwJobId });
    assert.equal(goodPortalTok.status, 201);
    const portalViewRes = await app.request(`/api/portal/${goodPortalTok.json.token}`);
    assert.equal(portalViewRes.status, 200);
    const portalView = await portalViewRes.json();
    assert.ok(
      !portalView.invoices.some((i) => i.id === payerDraftInv.id || i.bill_to_type === "payer"),
      "Customer portal MUST NEVER expose bill_to_type='payer' invoices",
    );

    const payerPortalCheckout = await app.request(
      `/api/portal/${goodPortalTok.json.token}/invoices/${payerDraftInv.id}/checkout`,
      { method: "POST" },
    );
    assert.equal(payerPortalCheckout.status, 404, "Customer portal checkout must reject payer invoice");

    const remindPayer = await req("POST", `/api/invoices/${payerDraftInv.id}/remind`, {});
    assert.equal(remindPayer.status, 400, "Payment reminders must be blocked on payer invoices");

    const stripeTarget = await resolveTargetInvoiceForCollection(hwJobId, payerDraftInv.id);
    assert.ok("error" in stripeTarget, "Stripe collection resolver must reject bill_to_type='payer' invoice");

    // Recall review exclusion vs Home Warranty review eligibility
    const recallJobRes = await req("POST", "/api/jobs", {
      customer_id: homeCustId,
      scheduled_date: isoDaysFromNow(0),
      billing_mode: "recall",
    });
    assert.equal(recallJobRes.status, 201);
    assert.equal(recallJobRes.json.billing_mode, "recall");

    await run("UPDATE review_settings SET enabled = 1, trigger_event = 'work_order_completed' WHERE id = 1");

    const recallReview = await scheduleReviewRequestForWorkOrder({
      workOrderId: recallJobRes.json.id,
      triggerEvent: "work_order_completed",
      origin: "https://rikin.test",
    });
    assert.equal(recallReview.queued, false);
    assert.equal(recallReview.reason, "recall_excluded");

    const hwReview = await scheduleReviewRequestForWorkOrder({
      workOrderId: hwJobId,
      triggerEvent: "work_order_completed",
      origin: "https://rikin.test",
    });
    assert.equal(hwReview.queued, true, "Home Warranty tickets must remain eligible for Google Review requests");

    await run("UPDATE review_settings SET enabled = 1, trigger_event = 'invoice_sent' WHERE id = 1");
    const payerInvReview = await scheduleReviewRequestForInvoice({
      invoiceId: payerDraftInv.id,
      triggerEvent: "invoice_sent",
      origin: "https://rikin.test",
    });
    assert.equal(payerInvReview.queued, false);
    assert.equal(payerInvReview.reason, "payer_invoice_excluded");

    // Technician RBAC: blocked (403) on all payer endpoints & omitted from GET /api/tickets/:id/payments
    const techSummary = await req("GET", `/api/jobs/${hwJobId}/billing/summary`, undefined, techSess.rawToken);
    assert.equal(techSummary.status, 403);

    const techAuth = await req(
      "POST",
      `/api/jobs/${hwJobId}/billing/payer-auth`,
      { action: "submit_claim" },
      techSess.rawToken,
    );
    assert.equal(techAuth.status, 403);

    const techGetPayerInv = await req("GET", `/api/invoices/${payerDraftInv.id}`, undefined, techSess.rawToken);
    assert.equal(techGetPayerInv.status, 403);

    const techPayPayerInv = await req(
      "POST",
      `/api/invoices/${payerDraftInv.id}/payments`,
      { amount: 50, method: "check" },
      techSess.rawToken,
    );
    assert.equal(techPayPayerInv.status, 403);

    const techListInvs = await req("GET", "/api/invoices?bill_to_type=payer", undefined, techSess.rawToken);
    assert.equal(techListInvs.status, 200);
    assert.ok(
      techListInvs.json.invoices.every((i) => i.bill_to_type !== "payer"),
      "Technicians must never see payer invoices even when querying ?bill_to_type=payer",
    );

    const techTicketPayments = await req("GET", `/api/tickets/${hwJobId}/payments`, undefined, techSess.rawToken);
    assert.equal(techTicketPayments.status, 200);
    assert.equal(techTicketPayments.json.payer_invoices, undefined, "Technician ticket payments must omit payer_invoices");

    const adminTicketPayments = await req("GET", `/api/tickets/${hwJobId}/payments`, undefined, adminSess.rawToken);
    assert.equal(adminTicketPayments.status, 200);
    assert.ok(Array.isArray(adminTicketPayments.json.payer_invoices), "Admin ticket payments must include separate payer_invoices");
    assert.ok(adminTicketPayments.json.payer_invoices.some((p) => p.id === payerDraftInv.id));

    // Admin recording payer settlement marks payer invoice paid + auth_status='paid'
    const settlePayer = await req("POST", `/api/invoices/${payerDraftInv.id}/payments`, {
      amount: 150,
      method: "ach",
      reference: "ACH-HW-9901",
    });
    assert.equal(settlePayer.status, 201);
    const settledPayerRow = await get("SELECT status, auth_status FROM invoices WHERE id = ?", [payerDraftInv.id]);
    assert.equal(settledPayerRow.status, "paid");
    assert.equal(settledPayerRow.auth_status, "paid");
  } finally {
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevUploads === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = prevUploads;
    if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ════════════════════════════════════════════════════════════════════
// Test 2: One-Time Idempotent Startup Backfill for Legacy Warranty # / approval # Custom Fields
// ════════════════════════════════════════════════════════════════════

test("One-time idempotent startup backfill promotes legacy Warranty # and approval # custom fields and auto-enables toggle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-mp-legacy-"));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(dir, "legacy.db");

  const { closeLocalDatabase, initDB, openLocalDatabase, get, run } = await import("../src/server/db.ts");
  const { ensureCustomizationSchema } = await import("../src/server/fsm-customization.ts");
  const { ensureMultiPayerSchema, isWarrantyBillingEnabled } = await import(
    "../src/server/lib/multi-payer-billing.ts"
  );

  try {
    const legacyDb = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(legacyDb);
    await ensureCustomizationSchema();

    const legCustId = crypto.randomUUID();
    const legJobId = crypto.randomUUID();
    await run("INSERT INTO customers (id, name, phone) VALUES (?, 'Legacy Warranty Client', '555-2000')", [legCustId]);
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, status, scheduled_date, custom_fields)
       VALUES (?, 'JOB-LEG9', ?, 'scheduled', ?, ?)`,
      [
        legJobId,
        legCustId,
        isoDaysFromNow(2),
        JSON.stringify({ "Warranty #": "SP-LEGACY-99", "approval #": "AUTH-LEG-7", dispatch_source: "ServicePower" }),
      ],
    );

    await ensureMultiPayerSchema();
    const promoted = await get("SELECT warranty_claim_number, approval_number FROM jobs WHERE id = ?", [legJobId]);
    assert.equal(promoted.warranty_claim_number, "SP-LEGACY-99");
    assert.equal(promoted.approval_number, "AUTH-LEG-7");
    assert.equal(
      await isWarrantyBillingEnabled(),
      true,
      "Legacy workspace with existing Warranty # custom fields must auto-enable warranty_billing_enabled = true",
    );

    // Repeat call is strictly idempotent
    await ensureMultiPayerSchema();
    const promotedAgain = await get("SELECT warranty_claim_number, approval_number FROM jobs WHERE id = ?", [legJobId]);
    assert.equal(promotedAgain.warranty_claim_number, "SP-LEGACY-99");
    assert.equal(promotedAgain.approval_number, "AUTH-LEG-7");
  } finally {
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
