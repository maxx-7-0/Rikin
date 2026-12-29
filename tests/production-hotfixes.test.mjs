import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Starts a strict NestJS-like Bigcapital mock server that enforces:
 * - camelCase DTO properties (rejects missing currencyCode, non-3-letter currencyCode, non-integer customerId, snake_case fields)
 * - integer primary key responses ({ id: 101 }, { data: { id: 201 } }, etc.)
 * - /api/organization/current baseCurrency resolution
 */
function startStrictBigcapitalMock({ baseCurrency = "CAD" } = {}) {
  return new Promise((resolve, reject) => {
    const state = {
      requests: [],
      callOrder: [],
      nextCustomerId: 500,
      nextInvoiceId: 600,
      nextEstimateId: 700,
      nextPaymentId: 800,
    };

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let body = null;
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        const url = req.url || "/";
        state.requests.push({ method: req.method, url, body });

        if (url === "/api/organization/current" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ organization: { name: "Strict Org", baseCurrency } }));
          return;
        }

        if (url === "/api/customers" && req.method === "POST") {
          state.callOrder.push("customer");
          const errors = [];
          if (!body || typeof body.displayName !== "string" || !body.displayName.trim()) {
            errors.push("displayName should not be empty");
          }
          if (!body || typeof body.currencyCode !== "string" || !/^[A-Z]{3}$/.test(body.currencyCode)) {
            errors.push("currencyCode must be a 3-letter ISO currency code");
          }
          if (body && ("display_name" in body || "first_name" in body || "last_name" in body || "currency_code" in body)) {
            errors.push("snake_case properties are not allowed");
          }
          if (errors.length > 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ statusCode: 400, message: errors }));
            return;
          }
          state.nextCustomerId += 1;
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { id: state.nextCustomerId } }));
          return;
        }

        if (url === "/api/sale-invoices" && req.method === "POST") {
          state.callOrder.push("invoice");
          const errors = [];
          if (!body || !Number.isInteger(body.customerId) || body.customerId <= 0) {
            errors.push("customerId must be an integer number");
          }
          if (!body || typeof body.invoiceDate !== "string" || !body.invoiceDate) {
            errors.push("invoiceDate should not be empty");
          }
          if (!body || !Array.isArray(body.entries) || body.entries.length === 0) {
            errors.push("entries must contain at least 1 item");
          }
          if (body && ("customer_id" in body || "invoice_date" in body || "invoice_no" in body)) {
            errors.push("snake_case properties are not allowed");
          }
          if (errors.length > 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ statusCode: 400, message: errors }));
            return;
          }
          state.nextInvoiceId += 1;
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ invoice: { id: state.nextInvoiceId } }));
          return;
        }

        if (url === "/api/sale-estimates" && req.method === "POST") {
          state.callOrder.push("estimate");
          if (!body || !Number.isInteger(body.customerId) || body.customerId <= 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ statusCode: 400, message: ["customerId must be an integer number"] }));
            return;
          }
          state.nextEstimateId += 1;
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: state.nextEstimateId }));
          return;
        }

        if (url === "/api/payments-received" && req.method === "POST") {
          state.callOrder.push("payment");
          const errors = [];
          if (!body || !Number.isInteger(body.customerId) || body.customerId <= 0) {
            errors.push("customerId must be an integer number");
          }
          if (!body || !Array.isArray(body.entries) || !Number.isInteger(body.entries[0]?.invoiceId)) {
            errors.push("entries[0].invoiceId must be an integer number");
          }
          if (body && ("customer_id" in body || "payment_date" in body || "deposit_account_id" in body)) {
            errors.push("snake_case properties are not allowed");
          }
          if (errors.length > 0) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ statusCode: 400, message: errors }));
            return;
          }
          state.nextPaymentId += 1;
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ paymentReceive: { id: state.nextPaymentId } }));
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      });
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        state,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

test("Bigcapital camelCase DTO builders, currency normalization, and safe COA integer parsing", async () => {
  const {
    normalizeIsoCurrencyCode,
    toPositiveIntAccountId,
    extractExternalIntegerId,
    buildBigcapitalCustomerPayload,
    buildBigcapitalSaleInvoicePayload,
    buildBigcapitalSaleEstimatePayload,
    buildBigcapitalPaymentReceivedPayload,
  } = await import("../src/server/services/bigcapitalSync.ts");

  // Currency symbol & ISO normalization (never empty, never "$")
  assert.equal(normalizeIsoCurrencyCode("$"), "USD");
  assert.equal(normalizeIsoCurrencyCode("US$"), "USD");
  assert.equal(normalizeIsoCurrencyCode("€"), "EUR");
  assert.equal(normalizeIsoCurrencyCode("£"), "GBP");
  assert.equal(normalizeIsoCurrencyCode("cad"), "CAD");
  assert.equal(normalizeIsoCurrencyCode(""), "USD");
  assert.equal(normalizeIsoCurrencyCode(null), "USD");

  // Guardrail #2: safe positive integer COA account parsing (never NaN or text labels)
  assert.equal(toPositiveIntAccountId({ id: "4000", name: "Labor Revenue" }), 4000);
  assert.equal(toPositiveIntAccountId({ id: "Sales Revenue", name: "Sales Revenue" }), undefined);
  assert.equal(toPositiveIntAccountId({ id: "0", name: "Zero" }), undefined);
  assert.equal(toPositiveIntAccountId({ id: "-5", name: "Neg" }), undefined);
  assert.equal(toPositiveIntAccountId({ id: "NaN", name: "Bad" }), undefined);
  assert.equal(toPositiveIntAccountId({ id: "", name: "Empty" }), undefined);
  assert.equal(toPositiveIntAccountId(undefined), undefined);

  // Integer ID extraction from nested Bigcapital responses
  assert.equal(extractExternalIntegerId({ id: 101 }), 101);
  assert.equal(extractExternalIntegerId({ data: { id: "202" } }), 202);
  assert.equal(extractExternalIntegerId({ customer: { id: 303 } }), 303);
  assert.equal(extractExternalIntegerId({ id: "bc-cust-fake" }), null);
  assert.equal(extractExternalIntegerId({}), null);

  // Customer payload: strict camelCase + valid 3-letter currencyCode
  const custPayload = buildBigcapitalCustomerPayload(
    {
      id: "11111111-1111-1111-1111-111111111111",
      name: "Apex Mechanical",
      email: "billing@apex.example",
      phone: "555-0100",
      address: "42 Elm St",
      city: "Austin",
      state: "TX",
      zip: "78701",
    },
    "$",
  );
  assert.equal(custPayload.displayName, "Apex Mechanical");
  assert.equal(custPayload.firstName, "Apex");
  assert.equal(custPayload.lastName, "Mechanical");
  assert.equal(custPayload.currencyCode, "USD");
  assert.equal(custPayload.customerType, "individual");
  assert.equal("currency_code" in custPayload, false);

  // Sale Invoice payload: integer customerId, camelCase fields, omits non-integer COA labels
  const invPayloadWithBadCoa = buildBigcapitalSaleInvoicePayload({
    customerId: 501,
    invoice: {
      id: "inv-uuid-1",
      identifier: "INV-0042",
      paid_date: "2026-12-28",
      due_date: "2027-01-12",
      notes: "Service visit",
      total: 250,
    },
    lines: [{ description: "HVAC Repair", quantity: 1, unit_price: 250, total: 250 }],
    mappings: {
      labor_revenue: { id: "Unmapped Label", name: "Unmapped Label" },
      sales_tax_liability: { id: "NaN", name: "Tax" },
    },
    currencyCode: "$",
  });
  assert.equal(invPayloadWithBadCoa.customerId, 501);
  assert.equal(invPayloadWithBadCoa.invoiceNo, "INV-0042");
  assert.equal(invPayloadWithBadCoa.invoiceDate, "2026-12-28");
  assert.equal(invPayloadWithBadCoa.delivered, true);
  assert.equal(invPayloadWithBadCoa.currencyCode, "USD");
  assert.equal("incomeAccountId" in invPayloadWithBadCoa.entries[0], false);
  assert.equal("taxAccountId" in invPayloadWithBadCoa, false);
  assert.equal("customer_id" in invPayloadWithBadCoa, false);

  const invPayloadWithIntCoa = buildBigcapitalSaleInvoicePayload({
    customerId: 501,
    invoice: {
      id: "inv-uuid-2",
      identifier: "INV-0043",
      paid_date: "2026-12-28",
      due_date: "2027-01-12",
      total: 250,
    },
    lines: [{ description: "HVAC Repair", quantity: 2, unit_price: 125, total: 250 }],
    mappings: {
      labor_revenue: { id: "4100", name: "Labor Revenue" },
      sales_tax_liability: { id: "2200", name: "Sales Tax" },
    },
  });
  assert.equal(invPayloadWithIntCoa.entries[0].incomeAccountId, 4100);
  assert.equal(invPayloadWithIntCoa.taxAccountId, 2200);

  // Sale Estimate payload
  const estPayload = buildBigcapitalSaleEstimatePayload({
    customerId: 501,
    estimate: {
      id: "est-uuid-1",
      identifier: "EST-001",
      estimate_date: "2026-12-28",
      expiration_date: "2027-01-28",
      total: 1800,
    },
    lines: [{ description: "Condenser Replacement", quantity: 1, unit_price: 1800, total: 1800 }],
    mappings: {
      labor_revenue: { id: "4100", name: "Labor Revenue" },
    },
  });
  assert.equal(estPayload.customerId, 501);
  assert.equal(estPayload.estimateNumber, "EST-001");
  assert.equal(estPayload.entries[0].incomeAccountId, 4100);

  // Payment Received payload: integer customerId & invoiceId, omits non-integer depositAccountId
  const payPayload = buildBigcapitalPaymentReceivedPayload({
    customerId: 501,
    invoiceId: 601,
    payment: {
      localId: "pay-uuid-1",
      amount: 250,
      method: "check",
      reference: "CHK-99",
      paidDate: "2026-12-28",
      invoiceIdentifier: "INV-0042",
    },
    mappings: {
      clearing_check: { id: "Checking Account Label", name: "Checking" },
    },
  });
  assert.equal(payPayload.customerId, 501);
  assert.equal(payPayload.amount, 250);
  assert.equal(payPayload.entries[0].invoiceId, 601);
  assert.equal("depositAccountId" in payPayload, false);

  const payPayloadInt = buildBigcapitalPaymentReceivedPayload({
    customerId: 501,
    invoiceId: 601,
    payment: {
      localId: "pay-uuid-2",
      amount: 250,
      method: "card",
      paidDate: "2026-12-28",
      invoiceIdentifier: "INV-0042",
    },
    mappings: {
      clearing_stripe: { id: "1010", name: "Stripe Clearing" },
    },
  });
  assert.equal(payPayloadInt.depositAccountId, 1010);
});

test("Bigcapital strict parent-first sync order, org currency resolution, legacy non-integer customer re-sync, and zero-invoice Ticket Payments 200", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-hotfix-e2e-"));
  const dbPath = join(dir, "hotfix-e2e.db");
  const prevDb = process.env.DATABASE_PATH;
  const prevMaster = process.env.RIKIN_MASTER_KEY;
  const prevAdminPw = process.env.ADMIN_PASSWORD;
  process.env.DATABASE_PATH = dbPath;
  process.env.RIKIN_MASTER_KEY = "hotfix-test-master-key-32bytes-ok";
  process.env.ADMIN_PASSWORD = "HotfixAdminPassword123!";

  const mock = await startStrictBigcapitalMock({ baseCurrency: "CAD" });
  const { closeLocalDatabase, get, run } = await import("../src/server/db.ts");
  const { resetRuntimeConfigCacheForTests } = await import("../src/server/config.ts");
  const { resetFirstBootProvisionStateForTests } = await import("../src/server/lib/first-boot-provision.ts");
  const { default: app } = await import("../src/server/index.ts");
  const {
    clearBigcapitalCurrencyCache,
    retryFailedAccountingSyncs,
    syncEstimateToBigcapital,
  } = await import("../src/server/services/bigcapitalSync.ts");
  const { ensureTicketInvoice } = await import("../src/server/lib/ticket-payments-ledger.ts");

  try {
    closeLocalDatabase();
    resetRuntimeConfigCacheForTests();
    resetFirstBootProvisionStateForTests();
    clearBigcapitalCurrencyCache();

    const healthRes = await app.request("/api/health");
    assert.equal(healthRes.status, 200);

    const loginRes = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin" },
      body: JSON.stringify({ username: "admin", password: "HotfixAdminPassword123!" }),
    });
    const loginBody = await loginRes.json();
    assert.equal(loginRes.status, 200, `Admin login failed: ${JSON.stringify(loginBody)}`);
    const headers = {
      Authorization: `Bearer ${loginBody.token}`,
      "Content-Type": "application/json",
      "X-Requested-With": "Rikin",
    };

    // ── Part 1: Bigcapital strict parent-first sync order & legacy non-integer customer re-sync ──
    await run(
      `UPDATE accounting_settings
       SET enabled = 1,
           bigcapital_url = ?,
           api_key = 'bc-test-token',
           auto_sync_customers = 1,
           auto_sync_invoices = 1,
           auto_sync_bills = 1,
           account_mappings_json = ?
       WHERE id = 1`,
      [
        mock.baseUrl,
        JSON.stringify({
          labor_revenue: { id: "4100", name: "Labor Revenue" },
          clearing_stripe: { id: "1050", name: "Stripe Clearing" },
          sales_tax_liability: { id: "NotAnInt", name: "Unmapped Tax" },
        }),
      ],
    );

    const cust = await get(
      `INSERT INTO customers (name, email, phone, address)
       VALUES ('Legacy Customer LLC', 'legacy@example.com', '555-2222', '10 Main St') RETURNING *`,
    );
    const inv = await get(
      `INSERT INTO invoices (identifier, customer_id, status, subtotal, tax_rate, tax_amount, total, due_date)
       VALUES ('INV-HOTFIX-1', ?, 'paid', 300, 0, 0, 300, '2026-12-31') RETURNING *`,
      [cust.id],
    );
    await run(
      `INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total)
       VALUES (?, 'Emergency Service', 1, 300, 300)`,
      [inv.id],
    );
    const pay = await get(
      `INSERT INTO invoice_payments (invoice_id, amount, method, reference)
       VALUES (?, 300, 'card', 'REF-300') RETURNING *`,
      [inv.id],
    );

    const nowIso = new Date().toISOString();
    await run(
      `INSERT INTO accounting_sync_map (id, entity_type, local_id, external_id, sync_status, last_synced_at)
       VALUES ('11111111-1111-4111-8111-111111111111', 'customer', ?, 'bc-cust-legacy99', 'synced', ?)`,
      [cust.id, nowIso],
    );
    await run(
      `INSERT INTO accounting_sync_map (id, entity_type, local_id, external_id, sync_status, last_synced_at, error_message)
       VALUES ('22222222-2222-4222-8222-222222222222', 'invoice', ?, '', 'failed', ?, 'customerId must be an integer number')`,
      [inv.id, nowIso],
    );
    await run(
      `INSERT INTO accounting_sync_map (id, entity_type, local_id, external_id, sync_status, last_synced_at, error_message)
       VALUES ('33333333-3333-4333-8333-333333333333', 'payment', ?, '', 'failed', ?, 'customerId must be an integer number')`,
      [pay.id, nowIso],
    );

    const retryResult = await retryFailedAccountingSyncs();
    assert.equal(retryResult.failed, 0, `Expected 0 failures on retry, got: ${JSON.stringify(retryResult)}`);

    // Strict call order: customer MUST be re-synced BEFORE invoice, and invoice BEFORE payment
    assert.deepEqual(mock.state.callOrder.slice(0, 3), ["customer", "invoice", "payment"]);

    // Verify customer was re-synced with CAD resolved from /api/organization/current and replaced bc-cust-legacy99 with integer 501
    const custReq = mock.state.requests.find((r) => r.method === "POST" && r.url === "/api/customers");
    assert.equal(custReq.body.currencyCode, "CAD");
    const custMap = await get("SELECT * FROM accounting_sync_map WHERE entity_type = 'customer' AND local_id = ?", [
      cust.id,
    ]);
    assert.equal(custMap.external_id, "501");

    // Verify invoice received integer customerId 501 and integer incomeAccountId 4100 (and omitted invalid taxAccountId)
    const invReq = mock.state.requests.find((r) => r.method === "POST" && r.url === "/api/sale-invoices");
    assert.equal(invReq.body.customerId, 501);
    assert.equal(invReq.body.entries[0].incomeAccountId, 4100);
    assert.equal("taxAccountId" in invReq.body, false);

    // Verify payment received integer customerId 501, invoiceId 601, depositAccountId 1050
    const payReq = mock.state.requests.find((r) => r.method === "POST" && r.url === "/api/payments-received");
    assert.equal(payReq.body.customerId, 501);
    assert.equal(payReq.body.entries[0].invoiceId, 601);
    assert.equal(payReq.body.depositAccountId, 1050);

    // Estimate sync uses camelCase /api/sale-estimates with integer customerId
    const est = await get(
      `INSERT INTO quotes (identifier, customer_id, title, status, tax_rate, notes)
       VALUES ('QUO-HOTFIX-1', ?, 'Pump Replacement', 'sent', 0, 'Estimate test') RETURNING *`,
      [cust.id],
    );
    const estOpt = await get(
      `INSERT INTO quote_options (quote_id, tier, name, recommended, subtotal, tax_amount, total)
       VALUES (?, 'good', 'Standard', 1, 950, 0, 950) RETURNING *`,
      [est.id],
    );
    await run(
      `INSERT INTO quote_option_items (option_id, description, quantity, unit_price, total)
       VALUES (?, 'Replacement Pump', 1, 950, 950)`,
      [estOpt.id],
    );
    const estOk = await syncEstimateToBigcapital(est.id);
    assert.equal(estOk, true);
    const estMap = await get("SELECT * FROM accounting_sync_map WHERE entity_type = 'estimate' AND local_id = ?", [
      est.id,
    ]);
    assert.equal(estMap.sync_status, "synced");
    assert.equal(estMap.external_id, "701");

    // ── Part 2: Ticket Detail Payments on brand-new zero-invoice $0 ticket (production 500 regression) ──
    const zeroCust = await get(
      "INSERT INTO customers (name, email, phone, address) VALUES ('Zero Balance Customer', 'zero@example.com', '555-0000', '1 Zero Way') RETURNING *",
    );
    const mat = await get(
      "INSERT INTO materials (name, sku, unit_cost, retail_price) VALUES ('Capacitor 45uF', 'CAP-45', 12.5, 45) RETURNING *",
    );
    const job = await get(
      `INSERT INTO jobs (identifier, customer_id, status, price, scheduled_date, notes)
       VALUES ('WO-ZERO-001', ?, 'scheduled', 0, '2026-12-29', 'Brand new ticket') RETURNING *`,
      [zeroCust.id],
    );
    await run(
      "INSERT INTO job_materials (job_id, material_id, quantity, unit_cost, retail_price_snapshot) VALUES (?, ?, 1, 12.5, 45)",
      [job.id, mat.id],
    );

    const payGetRes = await app.request(`/api/tickets/${job.id}/payments`, { headers });
    const payBody = await payGetRes.json();
    assert.equal(
      payGetRes.status,
      200,
      `Expected 200 on zero-invoice ticket payments, got ${payGetRes.status}: ${JSON.stringify(payBody)}`,
    );
    assert.equal(payBody.invoice_total_cents, 0);
    assert.equal(payBody.amount_paid_cents, 0);
    assert.equal(payBody.balance_due_cents, 0);
    assert.equal(payBody.payment_status, "unpaid");
    assert.deepEqual(payBody.invoices, []);
    assert.deepEqual(payBody.payments, []);

    // Verify ensureTicketInvoice also works without referencing non-existent m.unit_price
    const autoInv = await ensureTicketInvoice(job.id);
    assert.ok(autoInv, "Expected ensureTicketInvoice to succeed");
    assert.ok(
      Number(autoInv.total) >= 45,
      `Expected auto-created invoice to use retail_price_snapshot (45), got ${autoInv.total}`,
    );
  } finally {
    closeLocalDatabase();
    clearBigcapitalCurrencyCache();
    await mock.close();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevMaster === undefined) delete process.env.RIKIN_MASTER_KEY;
    else process.env.RIKIN_MASTER_KEY = prevMaster;
    if (prevAdminPw === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPw;
    resetRuntimeConfigCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Legacy SQLite DB upgrade: pre-v3 ticket_payments with existing child allocations migrates cleanly without FK error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-hotfix-legacy-"));
  const legacyDbPath = join(dir, "legacy-payments.db");
  const prevDb = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = legacyDbPath;

  const { closeLocalDatabase, get, getRawDatabase, run } = await import("../src/server/db.ts");
  const { computeTicketPaymentState, ensureTicketPaymentsSchema } = await import(
    "../src/server/lib/ticket-payments-ledger.ts"
  );

  try {
    closeLocalDatabase();
    const raw = getRawDatabase();
    // Simulate a legacy SQLite database created before v3 ticket_payments CHECK constraint & newer columns
    raw.exec(`
      CREATE TABLE IF NOT EXISTS invoices (
        id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)),2) || '-' || substr('89ab',abs(random())%4+1,1) || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6)))),
        identifier TEXT UNIQUE NOT NULL,
        customer_id TEXT NOT NULL,
        job_id TEXT,
        status TEXT NOT NULL DEFAULT 'sent',
        subtotal REAL NOT NULL DEFAULT 0,
        tax_rate REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total REAL NOT NULL DEFAULT 0,
        due_date TEXT DEFAULT '',
        paid_date TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS invoice_payments (
        id TEXT PRIMARY KEY NOT NULL,
        invoice_id TEXT NOT NULL,
        amount REAL NOT NULL,
        method TEXT NOT NULL,
        reference TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        paid_date TEXT DEFAULT '',
        created_by TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now')),
        external_payment_id TEXT DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS quotes (
        id TEXT PRIMARY KEY NOT NULL,
        identifier TEXT NOT NULL UNIQUE,
        customer_id TEXT NOT NULL,
        job_id TEXT,
        asset_id TEXT,
        title TEXT NOT NULL DEFAULT 'Service Estimate',
        status TEXT NOT NULL DEFAULT 'draft',
        approved_option_id TEXT,
        converted_job_id TEXT,
        converted_invoice_id TEXT,
        tax_rate REAL NOT NULL DEFAULT 8.25,
        notes TEXT NOT NULL DEFAULT '',
        sent_at TEXT NOT NULL DEFAULT '',
        approved_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        username TEXT NOT NULL DEFAULT ''
      );
      DROP TABLE IF EXISTS ticket_payment_allocations;
      DROP TABLE IF EXISTS ticket_payments;
      CREATE TABLE ticket_payments (
        id TEXT PRIMARY KEY NOT NULL,
        ticket_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        method TEXT NOT NULL CHECK(method IN ('cash', 'check', 'stripe_card', 'stripe_qr', 'customer_portal')),
        amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
        status TEXT NOT NULL DEFAULT 'succeeded' CHECK(status IN ('pending', 'succeeded', 'failed', 'voided', 'refunded')),
        collected_by_name TEXT NOT NULL DEFAULT '',
        collected_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE ticket_payment_allocations (
        id TEXT PRIMARY KEY NOT NULL,
        payment_id TEXT NOT NULL REFERENCES ticket_payments(id) ON DELETE CASCADE,
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    const legacyCust = await get(
      "INSERT INTO customers (name, email) VALUES ('Legacy DB Customer', 'legacydb@example.com') RETURNING *",
    );
    const legacyJob = await get(
      "INSERT INTO jobs (identifier, customer_id, status, price) VALUES ('WO-LEG-1', ?, 'scheduled', 100) RETURNING *",
      [legacyCust.id],
    );
    const legacyInv = await get(
      `INSERT INTO invoices (identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date)
       VALUES ('INV-LEG-1', ?, ?, 'sent', 100, 0, 0, 100, '2026-12-31') RETURNING *`,
      [legacyCust.id, legacyJob.id],
    );
    await run(
      `INSERT INTO ticket_payments (id, ticket_id, invoice_id, method, amount_cents, status, collected_by_name)
       VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ?, ?, 'cash', 5000, 'succeeded', 'Legacy Tech')`,
      [legacyJob.id, legacyInv.id],
    );
    await run(
      `INSERT INTO ticket_payment_allocations (id, payment_id, invoice_id, amount_cents)
       VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ?, 5000)`,
      [legacyInv.id],
    );

    // Reopen fresh so ensureTicketPaymentsSchema() executes its full v3 rebuild against the legacy DB
    closeLocalDatabase();
    await ensureTicketPaymentsSchema();
    const state = await computeTicketPaymentState(legacyJob.id);
    assert.ok(state, "Expected payment state after legacy DB upgrade");
    assert.equal(state.invoice_total_cents, 10000);
    assert.equal(state.amount_paid_cents, 5000);
    assert.equal(state.balance_due_cents, 5000);
    assert.equal(state.payment_status, "partial");

    // Verify upgraded CHECK constraint now accepts 'stripe_terminal' & 'expired'
    const ddl = await get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ticket_payments'");
    assert.ok(ddl.sql.includes("'stripe_terminal'") && ddl.sql.includes("'expired'"));
  } finally {
    closeLocalDatabase();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Sync Activity & Failed Queue CSS defines styled rounded buttons and wrapped error containers", () => {
  const css = readFileSync(join(process.cwd(), "src/client/styles.css"), "utf8");
  const tsx = readFileSync(join(process.cwd(), "src/client/components/accounting-settings-tab.tsx"), "utf8");

  assert.ok(tsx.includes("accounting-id-copy-btn"), "Expected copy button class in accounting-settings-tab.tsx");
  assert.ok(tsx.includes("accounting-error-expand-btn"), "Expected expand button class in accounting-settings-tab.tsx");
  assert.ok(tsx.includes("accounting-error-detail-box"), "Expected expanded detail box class in accounting-settings-tab.tsx");

  assert.ok(css.includes(".accounting-id-copy-btn"), "Expected .accounting-id-copy-btn styles in styles.css");
  assert.ok(css.includes(".accounting-error-expand-btn"), "Expected .accounting-error-expand-btn styles in styles.css");
  assert.ok(css.includes(".accounting-details-cell"), "Expected .accounting-details-cell styles in styles.css");
  assert.ok(css.includes(".accounting-error-detail-box"), "Expected .accounting-error-detail-box styles in styles.css");
  assert.ok(css.includes("overflow-wrap: anywhere"), "Expected overflow-wrap: anywhere in styles.css");
});
