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
// Technician Add-On Toggle Guardrails, Zero Leakage & no-store Cache Headers
// ════════════════════════════════════════════════════════════════════

test("Assigned technician can toggle add-on billing with zero payer/cost leakage; unassigned tech blocked 403; payer endpoints return Cache-Control: no-store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-mp-tech-guard-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.DATABASE_PATH = join(dir, "tech-guard.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-mp-tech-guard-key-32-bytes!";

  const { closeLocalDatabase, initDB, openLocalDatabase, get, run } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema, createUserSession } = await import("../src/server/lib/auth-store.ts");
  const { ensureCustomizationSchema } = await import("../src/server/fsm-customization.ts");
  const { ensureMultiPayerSchema } = await import("../src/server/lib/multi-payer-billing.ts");
  const { ensurePartUnitsSchema } = await import("../src/server/fsm-part-units.ts");

  try {
    const db = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(db);
    await ensureAuthRbacSchema();
    await ensureCustomizationSchema();
    await ensureMultiPayerSchema();
    await ensurePartUnitsSchema();

    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin' LIMIT 1");
    const techRole = await get("SELECT id FROM roles WHERE lower(name) IN ('technician','tech') LIMIT 1");
    const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
    const adminSess = await createUserSession({ userId: adminUser.id });

    // Create two technicians: Assigned Tech A and Unassigned Tech B
    const techAId = crypto.randomUUID();
    const techAUserId = crypto.randomUUID();
    const techBId = crypto.randomUUID();
    const techBUserId = crypto.randomUUID();

    await run(
      "INSERT INTO technicians (id, name, email, phone, color, active) VALUES (?, 'Assigned Tech A', 'techa@rikin.test', '555-3101', '#2563eb', 1)",
      [techAId],
    );
    await run(
      "INSERT INTO users (id, username, display_name, role_id, technician_id, password_hash, is_active) VALUES (?, 'tech.a', 'Assigned Tech A', ?, ?, 'scrypt:test:1', 1)",
      [techAUserId, techRole.id, techAId],
    );
    await run(
      "INSERT INTO technicians (id, name, email, phone, color, active) VALUES (?, 'Unassigned Tech B', 'techb@rikin.test', '555-3102', '#059669', 1)",
      [techBId],
    );
    await run(
      "INSERT INTO users (id, username, display_name, role_id, technician_id, password_hash, is_active) VALUES (?, 'tech.b', 'Unassigned Tech B', ?, ?, 'scrypt:test:1', 1)",
      [techBUserId, techRole.id, techBId],
    );

    const techASess = await createUserSession({ userId: techAUserId });
    const techBSess = await createUserSession({ userId: techBUserId });

    const reqFull = async (method, path, body, token = adminSess.rawToken) => {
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
      return { status: res.status, json, headers: res.headers };
    };

    // Enable warranty billing & create a Home Warranty payer profile
    const enableRes = await reqFull("PATCH", "/api/settings/billing/payers/config", {
      warranty_billing_enabled: true,
    });
    assert.equal(enableRes.status, 200);
    assert.ok(String(enableRes.headers.get("cache-control") || "").includes("no-store"));

    const payerRes = await reqFull("POST", "/api/settings/billing/payers", {
      name: "American Home Shield",
      payer_type: "home_warranty",
      parts_pricing_mode: "cost_plus_percent",
      cost_markup_percent: 25,
      default_diagnostic_fee: 100,
    });
    assert.equal(payerRes.status, 201);
    const payerId = payerRes.json.payer.id;

    // Create customer, job assigned to Tech A, and a material with wholesale unit_cost
    const custId = crypto.randomUUID();
    await run(
      "INSERT INTO customers (id, name, phone, email) VALUES (?, 'Bob Homeowner', '555-7700', 'bob@home.test')",
      [custId],
    );
    const matId = crypto.randomUUID();
    await run(
      "INSERT INTO materials (id, name, part_number, unit, unit_cost, retail_price, in_stock) VALUES (?, 'Water Filter Cartridge', 'WF-900', 'each', 18.50, 65.00, 10)",
      [matId],
    );

    const jobCreate = await reqFull("POST", "/api/jobs", {
      customer_id: custId,
      technician_id: techAId,
      scheduled_date: isoDaysFromNow(1),
      price: 120,
      billing_mode: "home_warranty",
      payer_id: payerId,
      warranty_claim_number: "AHS-TECH-55",
    });
    assert.equal(jobCreate.status, 201);
    const jobId = jobCreate.json.id;

    // Log material on the job (defaults to payer_billable on home_warranty)
    const jmId = crypto.randomUUID();
    await run(
      `INSERT INTO job_materials (id, job_id, material_id, quantity, unit_cost, unit_cost_snapshot, retail_price_snapshot, part_billing_mode)
       VALUES (?, ?, ?, 1, 18.50, 18.50, 65.00, 'payer_billable')`,
      [jmId, jobId, matId],
    );

    // Verify GET /api/jobs/:id/billing/summary returns Cache-Control: no-store for Admin
    const adminSummary = await reqFull("GET", `/api/jobs/${jobId}/billing/summary`);
    assert.equal(adminSummary.status, 200);
    assert.ok(String(adminSummary.headers.get("cache-control") || "").includes("no-store"));

    // Verify GET /api/jobs/:id returns safe payer_name to assigned Tech A, with wholesale costs redacted
    const techJobGet = await reqFull("GET", `/api/jobs/${jobId}`, undefined, techASess.rawToken);
    assert.equal(techJobGet.status, 200);
    assert.equal(techJobGet.json.job.payer_name, "American Home Shield");
    assert.equal(techJobGet.json.job.billing_mode, "home_warranty");
    assert.equal(techJobGet.json.job.warranty_claim_number, "AHS-TECH-55");
    assert.equal(techJobGet.json.job.job_materials[0].unit_cost, undefined, "Wholesale unit_cost must be redacted for tech");
    assert.equal(
      techJobGet.json.job.job_materials[0].unit_cost_snapshot,
      undefined,
      "Wholesale unit_cost_snapshot must be redacted for tech",
    );

    // 1. Assigned Tech A toggles material to customer_billable -> 200 + zero payer/cost leakage
    const techToggleToCust = await reqFull(
      "PATCH",
      `/api/jobs/${jobId}/materials/${jmId}/billing-mode`,
      { part_billing_mode: "customer_billable", unit_price: 999 },
      techASess.rawToken,
    );
    assert.equal(techToggleToCust.status, 200);
    assert.ok(String(techToggleToCust.headers.get("cache-control") || "").includes("no-store"));
    assert.deepEqual(techToggleToCust.json, {
      ok: true,
      job_material_id: jmId,
      part_billing_mode: "customer_billable",
    });
    assert.equal(techToggleToCust.json.routed_invoice, undefined, "Tech response must strip routed_invoice & totals");
    assert.equal(techToggleToCust.json.unit_cost, undefined, "Tech response must strip wholesale unit_cost");

    // Verify tech's unit_price override (999) was ignored and retail_price_snapshot (65.00) was used on customer draft
    const custDraftLine = await get(
      `SELECT il.unit_price FROM invoice_lines il
       JOIN invoices i ON i.id = il.invoice_id
       WHERE i.job_id = ? AND COALESCE(i.bill_to_type, 'customer') = 'customer' AND il.source_part_log_id = ?`,
      [jobId, jmId],
    );
    assert.equal(Number(custDraftLine.unit_price), 65, "Tech unit_price override must be ignored");

    // 2. Assigned Tech A toggles material back to job's default covered mode (payer_billable) -> 200 + zero payer leakage
    const techToggleBack = await reqFull(
      "PATCH",
      `/api/jobs/${jobId}/materials/${jmId}/billing-mode`,
      { part_billing_mode: "payer_billable" },
      techASess.rawToken,
    );
    assert.equal(techToggleBack.status, 200);
    assert.deepEqual(techToggleBack.json, {
      ok: true,
      job_material_id: jmId,
      part_billing_mode: "payer_billable",
    });

    // 3. Assigned Tech A cannot switch to non-default covered modes like distributor_rma on a home_warranty job -> 403
    const techBadMode = await reqFull(
      "PATCH",
      `/api/jobs/${jobId}/materials/${jmId}/billing-mode`,
      { part_billing_mode: "distributor_rma" },
      techASess.rawToken,
    );
    assert.equal(techBadMode.status, 403);

    // 4. Unassigned Tech B attempting toggle on Tech A's job -> 403
    const unassignedToggle = await reqFull(
      "PATCH",
      `/api/jobs/${jobId}/materials/${jmId}/billing-mode`,
      { part_billing_mode: "customer_billable" },
      techBSess.rawToken,
    );
    assert.equal(unassignedToggle.status, 403);

    // 5. Assigned Tech A toggling labor add-on -> 200 redacted; Unassigned Tech B -> 403
    const techLaborOn = await reqFull(
      "PATCH",
      `/api/jobs/${jobId}/labor-billing-mode`,
      { billing_mode: "customer_billable" },
      techASess.rawToken,
    );
    assert.equal(techLaborOn.status, 200);
    assert.deepEqual(techLaborOn.json, {
      ok: true,
      job_id: jobId,
      labor_billing_mode: "customer_billable",
    });
    assert.equal(techLaborOn.json.routed_invoice, undefined);

    const unassignedLabor = await reqFull(
      "PATCH",
      `/api/jobs/${jobId}/labor-billing-mode`,
      { billing_mode: "covered" },
      techBSess.rawToken,
    );
    assert.equal(unassignedLabor.status, 403);

    const techLaborOff = await reqFull(
      "PATCH",
      `/api/jobs/${jobId}/labor-billing-mode`,
      { billing_mode: "covered" },
      techASess.rawToken,
    );
    assert.equal(techLaborOff.status, 200);
    assert.deepEqual(techLaborOff.json, {
      ok: true,
      job_id: jobId,
      labor_billing_mode: "covered",
    });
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
