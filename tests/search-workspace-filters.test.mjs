import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

test("Search Workspace: warranty #, approval #, serial/model #, custom fields, filters, escaping, redaction, and edge cases", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-search-workspace-"));
  const prev = {
    db: process.env.DATABASE_PATH,
    uploads: process.env.UPLOADS_DIR,
    key: process.env.SETTINGS_ENCRYPTION_KEY,
    pw: process.env.ADMIN_PASSWORD,
    pin: process.env.ADMIN_PIN,
  };
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-search-workspace-key-256b";
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PIN;

  const { closeLocalDatabase, initDB, openLocalDatabase, get, run } = await import("../src/server/db.ts");
  try {
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema, createUserSession } = await import("../src/server/lib/auth-store.ts");
    const { ensureCustomizationSchema } = await import("../src/server/fsm-customization.ts");
    const { ensureInventoryPricingSchema } = await import("../src/server/lib/inventory-pricing.ts");
    const { ensureTicketWorkflowSchema } = await import("../src/server/routes/ticket-workflows.ts");

    const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(sqlite);
    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();
    await ensureCustomizationSchema();
    await ensureInventoryPricingSchema();
    await ensureTicketWorkflowSchema();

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

    // Admin login + step-up
    const login = await reqJson("POST", "/api/auth/login", { username: "admin", password: "admin1234" });
    assert.equal(login.status, 200);
    const adminToken = login.data.token;
    await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "1234" }, adminToken);

    // Create a restricted user WITHOUT action.view_part_cost (but WITH tab.inventory)
    const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician'");
    assert.ok(techRole);
    const restrictedUserId = randomUUID();
    await run(
      `INSERT INTO users (id, display_name, email, username, password_hash, role_id, is_active)
       VALUES (?, 'NoCost Staff', 'nocost@rikin.test', 'nocoststaff', 'x', ?, 1)`,
      [restrictedUserId, techRole.id],
    );
    await run(
      `INSERT OR REPLACE INTO user_permissions (user_id, permission_key, enabled) VALUES (?, 'tab.inventory', 1)`,
      [restrictedUserId],
    );
    await run(
      `INSERT OR REPLACE INTO user_permissions (user_id, permission_key, enabled) VALUES (?, 'action.view_part_cost', 0)`,
      [restrictedUserId],
    );
    const restrictedSess = await createUserSession({
      userId: restrictedUserId,
      ipAddress: "127.0.0.1",
      userAgent: "test-nocost",
    });
    const restrictedToken = restrictedSess.rawToken;

    // Seed custom field definitions so display_label is resolved on matchedField
    await run(
      `INSERT OR IGNORE INTO custom_field_definitions (id, entity_type, field_key, display_label, field_type, is_active, sort_order)
       VALUES (?, 'job', 'cf_gate_code', 'Gate Code', 'text', 1, 1)`,
      [randomUUID()],
    );
    await run(
      `INSERT OR IGNORE INTO custom_field_definitions (id, entity_type, field_key, display_label, field_type, is_active, sort_order)
       VALUES (?, 'customer', 'cf_vip_tier', 'VIP Tier', 'text', 1, 1)`,
      [randomUUID()],
    );
    await run(
      `INSERT OR IGNORE INTO custom_field_definitions (id, entity_type, field_key, display_label, field_type, is_active, sort_order)
       VALUES (?, 'asset', 'cf_refrigerant', 'Refrigerant', 'text', 1, 1)`,
      [randomUUID()],
    );
    await run(
      `INSERT OR IGNORE INTO custom_field_definitions (id, entity_type, field_key, display_label, field_type, is_active, sort_order)
       VALUES (?, 'material', 'cf_bin_loc', 'Shelf Bin', 'text', 1, 1)`,
      [randomUUID()],
    );

    // Seed customer, site, asset
    const customerId = randomUUID();
    await run(
      `INSERT INTO customers (id, name, email, phone, address, city, state, zip, custom_fields)
       VALUES (?, 'Morgan Ellis', 'morgan.ellis@example.com', '(412) 555-0199', '742 Evergreen Terrace', 'Pittsburgh', 'PA', '15213', ?)`,
      [customerId, JSON.stringify({ cf_vip_tier: "Platinum-99" })],
    );

    const siteId = randomUUID();
    await run(
      `INSERT INTO sites (id, customer_id, name, address) VALUES (?, ?, 'Main Residence', '742 Evergreen Terrace')`,
      [siteId, customerId],
    );

    const assetId = randomUUID();
    await run(
      `INSERT INTO assets (id, customer_id, site_id, name, serial_number, manufacturer, model, status, custom_fields)
       VALUES (?, ?, ?, 'Bosch Dishwasher', 'SN-9988-XY', 'Bosch', 'SHPM88Z75N', 'in_service', ?)`,
      [assetId, customerId, siteId, JSON.stringify({ cf_refrigerant: "R-410A" })],
    );

    // Seed active job + completed/cancelled warranty jobs + malformed JSON job
    const job1Id = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, asset_id, status, scheduled_date, address, notes, warranty_claim_number, approval_number, custom_fields)
       VALUES (?, 'JOB-9001', ?, ?, 'scheduled', '2026-06-15', '742 Evergreen Terrace', '100% covered_check', 'RNN-12345', 'APR-77889', ?)`,
      [job1Id, customerId, assetId, JSON.stringify({ dispatch_source: "ServicePower", cf_gate_code: "GATE#4421" })],
    );

    const completedJobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, status, scheduled_date, address, warranty_claim_number, approval_number, custom_fields)
       VALUES (?, 'JOB-9002', ?, 'completed', '2025-11-10', '100 Old Claim Rd', 'OLD-WARR-55', 'APR-OLD-22', ?)`,
      [completedJobId, customerId, JSON.stringify({ cf_dispatch_source: "AHS" })],
    );

    const cancelledJobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, status, scheduled_date, address, warranty_claim_number, custom_fields)
       VALUES (?, 'JOB-9003', ?, 'cancelled', '2025-09-01', '200 Cancel Way', 'CANC-WARR-88', 'NOT-VALID-JSON{{{')`,
      [cancelledJobId, customerId],
    );

    // Quote & Invoice linked to job1 (which has warranty_claim_number = RNN-12345)
    const quoteId = randomUUID();
    await run(
      `INSERT INTO quotes (id, identifier, customer_id, job_id, title, status)
       VALUES (?, 'Q-9001', ?, ?, 'Pump Replacement Estimate', 'sent')`,
      [quoteId, customerId, job1Id],
    );

    const invoiceId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date)
       VALUES (?, 'INV-9001', ?, ?, 'sent', 250, 0, 0, 250, '2026-07-01')`,
      [invoiceId, customerId, job1Id],
    );

    // Material with wholesale cost + alternate_mpns + custom_fields
    const matId = randomUUID();
    await run(
      `INSERT INTO materials (id, name, sku, part_number, part_code, alternate_mpns, supplier, unit, unit_cost, retail_price, markup_pct, in_stock, custom_fields)
       VALUES (?, 'Drain Pump Assembly', 'SKU-DP-44', 'WPW-10876537', 'PC-778', 'ALT-9981/B', 'Marcone', 'ea', 42.50, 129.00, 203.5, 4, ?)`,
      [matId, JSON.stringify({ cf_bin_loc: "AISLE-B12" })],
    );

    // 1. Warranty # search (exact, lowercase, stripped hyphens)
    for (const q of ["RNN-12345", "rnn-12345", "RNN12345", "rnn 12345"]) {
      const res = await reqJson("GET", `/api/search?q=${encodeURIComponent(q)}`, undefined, adminToken);
      assert.equal(res.status, 200);
      const hit = res.data.jobs.find((j) => j.id === job1Id);
      assert.ok(hit, `Expected JOB-9001 for query "${q}"`);
      assert.equal(hit.matchedField, "Warranty #");
      assert.equal(hit.matchedValue, "RNN-12345");
    }

    // 2. Approval # search
    const aprRes = await reqJson("GET", "/api/search?q=apr77889&field=approval_number", undefined, adminToken);
    assert.equal(aprRes.status, 200);
    assert.equal(aprRes.data.jobs.length, 1);
    assert.equal(aprRes.data.jobs[0].id, job1Id);
    assert.equal(aprRes.data.jobs[0].matchedField, "Approval #");

    // 3. Asset serial_number and model directly AND returning linked jobs
    const serialRes = await reqJson("GET", "/api/search?q=sn9988xy", undefined, adminToken);
    assert.equal(serialRes.status, 200);
    assert.ok(serialRes.data.assets.some((a) => a.id === assetId && a.matchedField === "Serial #"));
    assert.ok(serialRes.data.jobs.some((j) => j.id === job1Id && j.matchedField === "Serial #"));

    const modelRes = await reqJson("GET", "/api/search?q=SHPM88Z75N&field=model_number", undefined, adminToken);
    assert.equal(modelRes.status, 200);
    assert.ok(modelRes.data.assets.some((a) => a.id === assetId && a.matchedField === "Model #"));
    assert.ok(modelRes.data.jobs.some((j) => j.id === job1Id && j.matchedField === "Model #"));

    // 4. Custom field JSON values on jobs, customers, assets, materials + field=custom:<key>
    const cfJob = await reqJson("GET", "/api/search?q=GATE%234421&field=custom:cf_gate_code", undefined, adminToken);
    assert.equal(cfJob.status, 200);
    assert.ok(cfJob.data.jobs.some((j) => j.id === job1Id && j.matchedField === "Custom: Gate Code"));

    const cfCust = await reqJson("GET", "/api/search?q=Platinum-99", undefined, adminToken);
    assert.equal(cfCust.status, 200);
    assert.ok(cfCust.data.customers.some((c) => c.id === customerId && c.matchedField === "Custom: VIP Tier"));

    const cfAsset = await reqJson("GET", "/api/search?q=R410A&field=custom:cf_refrigerant", undefined, adminToken);
    assert.equal(cfAsset.status, 200);
    assert.ok(cfAsset.data.assets.some((a) => a.id === assetId && a.matchedField === "Custom: Refrigerant"));

    const cfMat = await reqJson("GET", "/api/search?q=AISLE-B12&field=custom:cf_bin_loc", undefined, adminToken);
    assert.equal(cfMat.status, 200);
    assert.ok(cfMat.data.materials.some((m) => m.id === matId && m.matchedField === "Custom: Shelf Bin"));

    // Safeguard: JSON key name itself must NOT match when searching field=any
    const cfKeyOnly = await reqJson("GET", "/api/search?q=cf_gate_code", undefined, adminToken);
    assert.equal(cfKeyOnly.status, 200);
    assert.equal(cfKeyOnly.data.jobs.length, 0, "Searching a custom field JSON key name must not match rows");

    // 5. Customer phone formatted vs digits-only, email, address
    const phoneDigits = await reqJson("GET", "/api/search?q=4125550199", undefined, adminToken);
    assert.equal(phoneDigits.status, 200);
    assert.ok(phoneDigits.data.customers.some((c) => c.id === customerId && c.matchedField === "Phone"));
    assert.ok(phoneDigits.data.jobs.some((j) => j.id === job1Id && j.matchedField === "Customer Phone"));

    const emailRes = await reqJson("GET", "/api/search?q=morgan.ellis%40example.com&field=email", undefined, adminToken);
    assert.equal(emailRes.status, 200);
    assert.ok(emailRes.data.customers.some((c) => c.id === customerId));

    const addrRes = await reqJson("GET", "/api/search?q=Evergreen&field=address", undefined, adminToken);
    assert.equal(addrRes.status, 200);
    assert.ok(addrRes.data.customers.some((c) => c.id === customerId));
    assert.ok(addrRes.data.jobs.some((j) => j.id === job1Id));

    // 6. Completed & cancelled tickets found by warranty # (and malformed custom_fields never 500s!)
    const compRes = await reqJson("GET", "/api/search?q=OLD-WARR-55", undefined, adminToken);
    assert.equal(compRes.status, 200);
    assert.ok(compRes.data.jobs.some((j) => j.id === completedJobId && j.status === "completed"));

    const cancRes = await reqJson("GET", "/api/search?q=CANC-WARR-88", undefined, adminToken);
    assert.equal(cancRes.status, 200);
    assert.ok(cancRes.data.jobs.some((j) => j.id === cancelledJobId && j.status === "cancelled"));

    // 7. Filtering by scope, status, dispatchSource (both dispatch_source and cf_dispatch_source), dateFrom/dateTo, empty q
    const filterBrowse = await reqJson(
      "GET",
      "/api/search?status=completed&dateFrom=2025-11-01&dateTo=2025-11-30",
      undefined,
      adminToken,
    );
    assert.equal(filterBrowse.status, 200);
    assert.equal(filterBrowse.data.jobs.length, 1);
    assert.equal(filterBrowse.data.jobs[0].id, completedJobId);

    const dsLegacy = await reqJson("GET", "/api/search?dispatchSource=ahs", undefined, adminToken);
    assert.equal(dsLegacy.status, 200);
    assert.equal(dsLegacy.data.jobs.length, 1);
    assert.equal(dsLegacy.data.jobs[0].id, completedJobId);

    // Scope narrowing keeps counts accurate across all scopes
    const scopeRes = await reqJson("GET", "/api/search?q=RNN12345&scope=quotes", undefined, adminToken);
    assert.equal(scopeRes.status, 200);
    assert.equal(scopeRes.data.jobs.length, 0, "scope=quotes returns empty jobs array");
    assert.equal(scopeRes.data.counts.jobs, 1, "counts.jobs still reflects total job matches");
    assert.equal(scopeRes.data.quotes.length, 1);
    assert.equal(scopeRes.data.counts.invoices, 1);

    // 8. Escaping of %, _, ', ", -, *, :, SQL injection strings, and punctuation-only "---"
    const pctRes = await reqJson("GET", `/api/search?q=${encodeURIComponent("100% covered_check")}`, undefined, adminToken);
    assert.equal(pctRes.status, 200);
    assert.equal(pctRes.data.jobs.length, 1);
    assert.equal(pctRes.data.jobs[0].id, job1Id);

    const punctOnly = await reqJson("GET", `/api/search?q=${encodeURIComponent("---")}`, undefined, adminToken);
    assert.equal(punctOnly.status, 200);
    assert.equal(punctOnly.data.jobs.length, 0, "Punctuation-only '---' must not match every row");

    const sqliRes = await reqJson(
      "GET",
      `/api/search?q=${encodeURIComponent("' OR 1=1 -- \" * : % _")}`,
      undefined,
      adminToken,
    );
    assert.equal(sqliRes.status, 200);
    assert.equal(sqliRes.data.jobs.length, 0);

    // 9. Materials search (alternate_mpns / part_number normalized) + wholesale redaction
    const matAdmin = await reqJson("GET", "/api/search?q=ALT9981B", undefined, adminToken);
    assert.equal(matAdmin.status, 200);
    const adminMatHit = matAdmin.data.materials.find((m) => m.id === matId);
    assert.ok(adminMatHit);
    assert.equal(adminMatHit.matchedField, "Alt MPN");
    assert.equal(adminMatHit.unit_cost, 42.5);

    const matRestricted = await reqJson("GET", "/api/search?q=ALT9981B", undefined, restrictedToken);
    assert.equal(matRestricted.status, 200);
    const restrictedMatHit = matRestricted.data.materials.find((m) => m.id === matId);
    assert.ok(restrictedMatHit);
    assert.equal("unit_cost" in restrictedMatHit, false, "unit_cost must be redacted without action.view_part_cost");
    assert.equal("markup_pct" in restrictedMatHit, false, "markup_pct must be redacted without action.view_part_cost");

    // 10. Quote and Invoice matched via parent job's warranty_claim_number
    const linkedRes = await reqJson("GET", "/api/search?q=RNN-12345", undefined, adminToken);
    assert.equal(linkedRes.status, 200);
    const qHit = linkedRes.data.quotes.find((q) => q.id === quoteId);
    const iHit = linkedRes.data.invoices.find((i) => i.id === invoiceId);
    assert.ok(qHit, "Quote must match via parent job warranty #");
    assert.equal(qHit.matchedField, "Job Warranty #");
    assert.ok(iHit, "Invoice must match via parent job warranty #");
    assert.equal(iHit.matchedField, "Job Warranty #");
  } finally {
    closeLocalDatabase();
    for (const [k, envKey] of [
      ["db", "DATABASE_PATH"],
      ["uploads", "UPLOADS_DIR"],
      ["key", "SETTINGS_ENCRYPTION_KEY"],
      ["pw", "ADMIN_PASSWORD"],
      ["pin", "ADMIN_PIN"],
    ]) {
      if (prev[k] === undefined) delete process.env[envKey];
      else process.env[envKey] = prev[k];
    }
  }
});
