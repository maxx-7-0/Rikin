import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

test("Multi-payer removal: native Warranty #/Approval # persist, no payer schema, standard billing + manual RMAs work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-native-warranty-"));
  const prev = {
    db: process.env.DATABASE_PATH,
    uploads: process.env.UPLOADS_DIR,
    key: process.env.SETTINGS_ENCRYPTION_KEY,
    pw: process.env.ADMIN_PASSWORD,
    pin: process.env.ADMIN_PIN,
  };
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-native-warranty-key-256bit";
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PIN;

  const { closeLocalDatabase, initDB, openLocalDatabase, get, query, run } = await import("../src/server/db.ts");
  try {
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema } = await import("../src/server/lib/auth-store.ts");
    const { ensureTicketPaymentsSchema } = await import("../src/server/lib/ticket-payments-ledger.ts");
    const { ensureBillingPipelineSchema } = await import("../src/server/lib/billing-pipeline.ts");

    const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(sqlite);
    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();
    await ensureTicketPaymentsSchema();
    await ensureBillingPipelineSchema();

    const reqJson = async (method, path, body, token) => {
      const headers = { "X-Requested-With": "Rikin" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const init = { method, headers };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await app.request(new Request(`http://localhost${path}`, init));
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    };

    // ── (a) Fresh DB: no billing_payers, native columns + index present ──
    const payerTable = await get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", ["billing_" + "payers"]);
    assert.equal(payerTable, undefined, "fresh DB must not create the legacy payer table");
    const jobCols = (await query("PRAGMA table_info(jobs)")).map((r) => r.name);
    assert.ok(jobCols.includes("warranty_claim_number"));
    assert.ok(jobCols.includes("approval_number"));
    for (const retired of ["billing_mode", "payer_id", "diagnostic_total_fee", "customer_copay_amount", "payer_diagnostic_share"]) {
      assert.ok(!jobCols.includes(retired), `jobs.${retired} must not be created on fresh DBs`);
    }
    const idx = await get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_jobs_warranty_claim'");
    assert.ok(idx, "idx_jobs_warranty_claim must exist");

    const login = await reqJson("POST", "/api/auth/login", { username: "admin", password: "admin1234" });
    assert.equal(login.status, 200);
    const token = login.data.token;
    await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "1234" }, token);

    // ── (b) Core Field Labels, Job CRUD, workspace settings ──
    const adminCustomization = await reqJson("GET", "/api/admin/customization", undefined, token);
    assert.equal(adminCustomization.status, 200);
    const registryJson = JSON.stringify(adminCustomization.data.coreRegistry);
    assert.ok(registryJson.includes("warranty_claim_number"), "Warranty # is a core field");
    assert.ok(registryJson.includes("approval_number"), "Approval # is a core field");

    const customer = await reqJson("POST", "/api/customers", { name: "Pat Warranty", email: "pat@example.com", phone: "555-0100" }, token);
    assert.equal(customer.status, 201);
    const customerId = customer.data.id;

    const jobRes = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "Warranty compressor swap",
        price: 0,
        scheduled_date: "2026-12-24",
        scheduled_time: "09:00",
        status: "in_progress",
        warranty_claim_number: "WC-1001",
        approval_number: "AP-2002",
      },
      token,
    );
    assert.equal(jobRes.status, 201);
    const jobId = jobRes.data.id;
    const row = await get("SELECT warranty_claim_number, approval_number FROM jobs WHERE id = ?", [jobId]);
    assert.equal(row.warranty_claim_number, "WC-1001");
    assert.equal(row.approval_number, "AP-2002");

    const upd = await reqJson("PUT", `/api/jobs/${jobId}`, { warranty_claim_number: "WC-9999", approval_number: "AP-8888" }, token);
    assert.equal(upd.status, 200);
    const got = await reqJson("GET", `/api/jobs/${jobId}`, undefined, token);
    assert.equal(got.status, 200);
    const gotJob = got.data.job ?? got.data;
    assert.equal(gotJob.warranty_claim_number, "WC-9999");
    assert.equal(gotJob.approval_number, "AP-8888");

    const ws = await reqJson("GET", "/api/settings/workspace", undefined, token);
    assert.ok(!JSON.stringify(ws.data).includes("warranty_billing_enabled"), "no payer/warranty billing toggle in workspace settings");

    // Field HUD packet (ticket list) carries the native numbers
    const hud = await reqJson("GET", "/api/jobs", undefined, token);
    const hudJobs = hud.data.jobs ?? hud.data;
    const hudJob = (Array.isArray(hudJobs) ? hudJobs : []).find((j) => j.id === jobId);
    assert.ok(hudJob, "job appears in the job list feeding the Field HUD");
    assert.equal(hudJob.warranty_claim_number, "WC-9999");
    assert.equal(hudJob.approval_number, "AP-8888");

    // ── Legacy FK guard: a pre-existing billing_payers row must not block customer deletion ──
    const legacyCustomer = await reqJson("POST", "/api/customers", { name: "Legacy Payer Customer", email: "legacy@example.com", phone: "555-0111" }, token);
    assert.equal(legacyCustomer.status, 201);
    const legacyId = legacyCustomer.data.id;
    const legacyTable = "billing_" + "payers";
    sqlite.exec(`CREATE TABLE ${legacyTable} (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', linked_customer_id TEXT REFERENCES customers(id) ON DELETE RESTRICT)`);
    sqlite.prepare(`INSERT INTO ${legacyTable} (id, name, linked_customer_id) VALUES (?, 'Old Payer', ?)`).run(randomUUID(), legacyId);
    const delLegacy = await reqJson("DELETE", `/api/customers/${legacyId}`, undefined, token);
    assert.equal(delLegacy.status, 200, "customer delete must clear legacy payer FK rows, never 500");
    assert.equal(await get("SELECT id FROM customers WHERE id = ?", [legacyId]), undefined);

    // ── (c) Standard job-to-invoice + fee credit ──
    const invRes = await reqJson("POST", `/api/jobs/${jobId}/invoice`, {}, token);
    assert.equal(invRes.status, 201);
    assert.equal(invRes.data.status, "draft");
    const invCols = (await query("PRAGMA table_info(invoices)")).map((r) => r.name);
    for (const retired of ["bill_to_type", "payer_id", "auth_status", "claim_number"]) {
      assert.ok(!invCols.includes(retired), `invoices.${retired} must not be created on fresh DBs`);
    }

    const diagInvId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, job_id, customer_id, status, subtotal, tax_rate, tax_amount, total, notes)
       VALUES (?, 'INV-0900', ?, ?, 'sent', 150, 0, 0, 150, 'Diagnostic visit')`,
      [diagInvId, jobId, customerId],
    );
    const pay = await reqJson(
      "POST",
      `/api/tickets/${jobId}/payments/offline`,
      { invoice_id: diagInvId, method: "cash", amount_cents: 15000, tendered_cents: 15000, idempotency_key: randomUUID() },
      token,
    );
    assert.equal(pay.status, 201);
    const line = await reqJson(
      "POST",
      `/api/invoices/${invRes.data.id}/lines`,
      { description: "Labor", quantity: 1, unit_price: 400, line_type: "labor" },
      token,
    );
    assert.ok([200, 201].includes(line.status), `add line status ${line.status}`);
    const credit = await reqJson(
      "POST",
      `/api/invoices/${invRes.data.id}/apply-fee-credit`,
      { source_invoice_id: diagInvId, amount_cents: 10000, pre_tax: true },
      token,
    );
    assert.equal(credit.status, 201);

    // ── Manual Distributor RMA ──
    const mat = await reqJson(
      "POST",
      "/api/materials",
      { name: "Igniter", sku: "IG-500", unit: "ea", unit_cost: 20, retail_price: 40, in_stock: 5 },
      token,
    );
    assert.equal(mat.status, 201);
    const unitId = randomUUID();
    await run(
      `INSERT INTO part_units (id, unit_code, material_id, part_number, distributor_name, unit_cost, quantity, status)
       VALUES (?, 'P-RMA-1', ?, 'IG-500', 'V&V', 20, 1, 'in_stock')`,
      [unitId, mat.data.material.id],
    );
    const rma = await reqJson("POST", `/api/part-units/${unitId}/rma`, { action: "request", rma_number: "RMA-77", rma_reason: "DOA" }, token);
    assert.equal(rma.status, 200);
    const unitAfter = await get("SELECT status, rma_number FROM part_units WHERE id = ?", [unitId]);
    assert.equal(unitAfter.status, "rma_pending");
    assert.equal(unitAfter.rma_number, "RMA-77");
  } finally {
    closeLocalDatabase();
    for (const [k, envKey] of [["db", "DATABASE_PATH"], ["uploads", "UPLOADS_DIR"], ["key", "SETTINGS_ENCRYPTION_KEY"], ["pw", "ADMIN_PASSWORD"], ["pin", "ADMIN_PIN"]]) {
      if (prev[k] === undefined) delete process.env[envKey];
      else process.env[envKey] = prev[k];
    }
  }
});
