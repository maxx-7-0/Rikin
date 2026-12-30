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

async function createTestHarness(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.DATABASE_PATH = join(dir, "test.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-ops-improvements-key-32byte";

  const dbMod = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const authStore = await import("../src/server/lib/auth-store.ts");
  const customMod = await import("../src/server/fsm-customization.ts");
  const authWebhooksMod = await import("../src/server/fsm-auth-webhooks.ts");
  const extMod = await import("../src/server/fsm-extensions.ts");
  const tplMod = await import("../src/server/fsm-templates-sla.ts");
  const partsBoxesMod = await import("../src/server/fsm-parts-boxes.ts");
  const partUnitsMod = await import("../src/server/fsm-part-units.ts");
  const aiProviderMod = await import("../src/server/lib/ai-provider.ts");
  const pricingMod = await import("../src/server/lib/inventory-pricing.ts");
  const dispatchNotesMod = await import("../src/server/lib/dispatch-notes.ts");

  const db = dbMod.openLocalDatabase(process.env.DATABASE_PATH);
  dbMod.initDB(db);
  await authWebhooksMod.ensureSuiteMigrations();
  await extMod.ensureFsmMigrations();
  await tplMod.ensureJobTemplatesSchema();
  await authStore.ensureAuthRbacSchema();
  await customMod.ensureCustomizationSchema();
  await partsBoxesMod.ensurePartsBoxesSchema();
  await partUnitsMod.ensurePartUnitsSchema();
  await aiProviderMod.ensureAiSchema();
  await pricingMod.ensureInventoryPricingSchema();
  await dispatchNotesMod.ensureDispatchNotesSchema();

  const adminRole = await dbMod.get("SELECT id FROM roles WHERE lower(name) = 'admin' LIMIT 1");
  const dispatcherRole = await dbMod.get("SELECT id FROM roles WHERE lower(name) = 'dispatcher' LIMIT 1");
  const techRole = await dbMod.get("SELECT id FROM roles WHERE lower(name) IN ('technician','tech') LIMIT 1");
  const warehouseRole = await dbMod.get("SELECT id FROM roles WHERE lower(name) = 'warehouse' LIMIT 1");
  const adminUser = await dbMod.get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);

  // Unlock Admin Step-Up PIN on the admin session for /api/admin/* endpoints
  const adminSess = await authStore.createUserSession({ userId: adminUser.id });
  await dbMod.run(
    "UPDATE user_sessions SET admin_unlocked_until = datetime('now', '+2 hours') WHERE id = ?",
    [adminSess.sessionId],
  );

  const dispatcherUserId = crypto.randomUUID();
  await dbMod.run(
    "INSERT INTO users (id, username, display_name, role_id, password_hash, is_active) VALUES (?, 'disp.ops', 'Ops Dispatcher', ?, 'scrypt:test:1', 1)",
    [dispatcherUserId, dispatcherRole.id],
  );
  const dispatcherSess = await authStore.createUserSession({ userId: dispatcherUserId });

  const techId = crypto.randomUUID();
  const techUserId = crypto.randomUUID();
  await dbMod.run(
    "INSERT INTO technicians (id, name, email, phone, color, active) VALUES (?, 'Field Tech Ops', 'techops@rikin.test', '555-8801', '#2563eb', 1)",
    [techId],
  );
  await dbMod.run(
    "INSERT INTO users (id, username, display_name, role_id, technician_id, password_hash, is_active) VALUES (?, 'tech.ops', 'Field Tech Ops', ?, ?, 'scrypt:test:1', 1)",
    [techUserId, techRole.id, techId],
  );
  const techSess = await authStore.createUserSession({ userId: techUserId });

  const warehouseUserId = crypto.randomUUID();
  await dbMod.run(
    "INSERT INTO users (id, username, display_name, role_id, password_hash, is_active) VALUES (?, 'wh.ops', 'Warehouse Staff', ?, 'scrypt:test:1', 1)",
    [warehouseUserId, warehouseRole.id],
  );
  const warehouseSess = await authStore.createUserSession({ userId: warehouseUserId });

  const req = async (method, path, body, token = adminSess.rawToken) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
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
    return { status: res.status, json, headers: res.headers, text };
  };

  const cleanup = () => {
    dbMod.closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevUploads === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = prevUploads;
    if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    dbMod,
    customMod,
    pricingMod,
    app,
    req,
    adminSess,
    dispatcherSess,
    techSess,
    warehouseSess,
    techId,
    cleanup,
  };
}

test("Operational improvements: Inventory MSRP, role-gated dispatch notes & Dispatch Map, and custom field lifecycle", async (t) => {
  const h = await createTestHarness("rikin-ops-improvements-");
  try {
    await t.test("Inventory MSRP backfill precedence (Guardrail #1), auto-pricing on AI invoice approve, and technician cost redaction", async () => {
    const { dbMod, pricingMod, req, techSess } = h;

    // 1. Verify Guardrail #1 against the ACTUAL SQL backfill by resetting the backfill sentinel
    //    and seeding 4 pre-migration rows covering every precedence branch.
    const bfZeroMarginWithMarkupId = crypto.randomUUID();
    const bfZeroRetailWithMarkupId = crypto.randomUUID();
    const bfPositiveMarkupId = crypto.randomUUID();
    const bfCustomPriceId = crypto.randomUUID();

    await dbMod.run(
      `INSERT INTO materials (id, name, part_number, unit, unit_cost, retail_price, markup_pct, pricing_mode)
       VALUES (?, 'BF Zero Margin', 'BF-ZM-1', 'ea', 42.00, 42.00, 50, 'custom_price')`,
      [bfZeroMarginWithMarkupId],
    );
    await dbMod.run(
      `INSERT INTO materials (id, name, part_number, unit, unit_cost, retail_price, markup_pct, pricing_mode)
       VALUES (?, 'BF Zero Retail', 'BF-ZR-2', 'ea', 42.00, 0, 35, 'custom_markup')`,
      [bfZeroRetailWithMarkupId],
    );
    await dbMod.run(
      `INSERT INTO materials (id, name, part_number, unit, unit_cost, retail_price, markup_pct, pricing_mode)
       VALUES (?, 'BF Markup', 'BF-MK-3', 'ea', 40.00, 60.00, 50, 'msrp')`,
      [bfPositiveMarkupId],
    );
    await dbMod.run(
      `INSERT INTO materials (id, name, part_number, unit, unit_cost, retail_price, markup_pct, pricing_mode)
       VALUES (?, 'BF Custom', 'BF-CP-4', 'ea', 40.00, 95.00, 0, 'msrp')`,
      [bfCustomPriceId],
    );

    // Re-open the DB handle & clear the backfill sentinel so ensureInventoryPricingSchema executes its exact backfill SQL
    await dbMod.run("DELETE FROM _meta WHERE key = 'inventory_pricing_mode_backfill_v1'");
    dbMod.closeLocalDatabase();
    dbMod.openLocalDatabase(process.env.DATABASE_PATH);
    await pricingMod.ensureInventoryPricingSchema();

    const bfZm = await dbMod.get("SELECT pricing_mode FROM materials WHERE id = ?", [bfZeroMarginWithMarkupId]);
    const bfZr = await dbMod.get("SELECT pricing_mode FROM materials WHERE id = ?", [bfZeroRetailWithMarkupId]);
    const bfMk = await dbMod.get("SELECT pricing_mode FROM materials WHERE id = ?", [bfPositiveMarkupId]);
    const bfCp = await dbMod.get("SELECT pricing_mode FROM materials WHERE id = ?", [bfCustomPriceId]);

    assert.equal(
      bfZm.pricing_mode,
      "msrp",
      "Zero-margin row (retail_price == unit_cost) MUST backfill to msrp even when markup_pct > 0",
    );
    assert.equal(
      bfZr.pricing_mode,
      "msrp",
      "Zero retail_price row MUST backfill to msrp even when markup_pct > 0",
    );
    assert.equal(
      bfMk.pricing_mode,
      "custom_markup",
      "Positive margin row with markup_pct > 0 classifies as custom_markup",
    );
    assert.equal(
      bfCp.pricing_mode,
      "custom_price",
      "Positive margin row without markup classifies as custom_price",
    );

    // Seed three catalog items directly to test AI invoice receiving auto-pricing
    const msrpMatId = crypto.randomUUID();
    const customMatId = crypto.randomUUID();
    const markupMatId = crypto.randomUUID();
    await dbMod.run(
      `INSERT INTO materials (id, name, part_number, supplier, unit, unit_cost, list_price, retail_price, markup_pct, pricing_mode, in_stock)
       VALUES (?, 'Igniter MSRP', 'IGN-MSRP-1', 'Marcone', 'ea', 25.00, 60.00, 60.00, NULL, 'msrp', 2)`,
      [msrpMatId],
    );
    await dbMod.run(
      `INSERT INTO materials (id, name, part_number, supplier, unit, unit_cost, list_price, retail_price, markup_pct, pricing_mode, in_stock)
       VALUES (?, 'Thermostat Custom', 'THM-CUST-2', 'Marcone', 'ea', 20.00, 50.00, 89.00, NULL, 'custom_price', 2)`,
      [customMatId],
    );
    await dbMod.run(
      `INSERT INTO materials (id, name, part_number, supplier, unit, unit_cost, list_price, retail_price, markup_pct, pricing_mode, in_stock)
       VALUES (?, 'Relay Markup', 'RLY-MKP-3', 'Marcone', 'ea', 10.00, 25.00, 15.00, 50, 'custom_markup', 2)`,
      [markupMatId],
    );

    // Ensure a warehouse location exists for AI invoice receiving
    const loc = await dbMod.get("SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 LIMIT 1");
    assert.ok(loc?.id, "Expected an active warehouse location");

    // 2. Receive distributor invoice via AI invoice approval endpoint with new per-line list_price & unit_cost
    const approveRes = await req("POST", "/api/part-units/approve-invoice", {
      distributor_name: "Marcone",
      distributor_invoice_number: "MAR-MSRP-1001",
      destination_type: "location",
      location_id: loc.id,
      items: [
        { material_id: msrpMatId, mpn: "IGN-MSRP-1", description: "Igniter MSRP", quantity: 1, unit_cost: 28.0, list_price: 74.5 },
        { material_id: customMatId, mpn: "THM-CUST-2", description: "Thermostat Custom", quantity: 1, unit_cost: 22.0, list_price: 68.0 },
        { material_id: markupMatId, mpn: "RLY-MKP-3", description: "Relay Markup", quantity: 1, unit_cost: 14.0, list_price: 39.0 },
        { mpn: "NEW-PART-4", description: "Brand New Drain Pump", quantity: 2, unit_cost: 30.0, list_price: 88.0, create_if_missing: true },
      ],
    });
    assert.equal(approveRes.status, 201, `Expected 201 on AI invoice approve, got ${approveRes.status}: ${approveRes.text}`);

    const msrpAfter = await dbMod.get("SELECT unit_cost, list_price, retail_price, pricing_mode FROM materials WHERE id = ?", [msrpMatId]);
    assert.equal(Number(msrpAfter.unit_cost), 28);
    assert.equal(Number(msrpAfter.list_price), 74.5);
    assert.equal(Number(msrpAfter.retail_price), 74.5, "MSRP-mode item auto-updates retail_price to new list_price");
    assert.equal(msrpAfter.pricing_mode, "msrp");

    const customAfter = await dbMod.get("SELECT unit_cost, list_price, retail_price, pricing_mode FROM materials WHERE id = ?", [customMatId]);
    assert.equal(Number(customAfter.unit_cost), 22);
    assert.equal(Number(customAfter.list_price), 68);
    assert.equal(Number(customAfter.retail_price), 89, "custom_price item MUST preserve manual retail_price");
    assert.equal(customAfter.pricing_mode, "custom_price");

    const markupAfter = await dbMod.get("SELECT unit_cost, list_price, retail_price, markup_pct, pricing_mode FROM materials WHERE id = ?", [markupMatId]);
    assert.equal(Number(markupAfter.unit_cost), 14);
    assert.equal(Number(markupAfter.list_price), 39);
    assert.equal(Number(markupAfter.retail_price), 21, "custom_markup item recalculates retail_price = 14 * 1.50 = 21");
    assert.equal(markupAfter.pricing_mode, "custom_markup");

    const newAfter = await dbMod.get("SELECT unit_cost, list_price, retail_price, pricing_mode FROM materials WHERE part_number = 'NEW-PART-4'");
    assert.ok(newAfter, "New part should be created from AI invoice");
    assert.equal(Number(newAfter.list_price), 88);
    assert.equal(Number(newAfter.retail_price), 88, "New part defaults to MSRP auto-pricing");
    assert.equal(newAfter.pricing_mode, "msrp");

    // 3. Verify Technician sees retail_price & list_price while unit_cost and markup_pct are strictly redacted
    const techMats = await req("GET", "/api/materials", undefined, techSess.rawToken);
    assert.equal(techMats.status, 200);
    const techNewPart = techMats.json.materials.find((m) => m.part_number === "NEW-PART-4");
    assert.ok(techNewPart);
    assert.equal(Number(techNewPart.retail_price), 88);
    assert.equal(Number(techNewPart.list_price), 88);
    assert.equal(techNewPart.unit_cost, undefined, "unit_cost must remain redacted for Technician");
    assert.equal(techNewPart.markup_pct, undefined, "markup_pct must remain redacted for Technician");

    const techStock = await req("GET", "/api/inventory/stock", undefined, techSess.rawToken);
    assert.equal(techStock.status, 200);
    const techStockItem = techStock.json.items.find((m) => m.part_number === "IGN-MSRP-1");
    assert.ok(techStockItem);
    assert.equal(Number(techStockItem.retail_price), 74.5);
    assert.equal(Number(techStockItem.list_price), 74.5);
    assert.equal(techStockItem.unit_cost, undefined, "unit_cost must remain redacted on /api/inventory/stock for Technician");
    assert.equal(techStockItem.markup_pct, undefined, "markup_pct must remain redacted on /api/inventory/stock for Technician");
    });

    await t.test("Role-gated Internal Dispatch Notes (action.jobs.dispatch_notes), enriched Dispatch Map API, and zero leakage to Tech/Portal/PDF", async () => {
    const { dbMod, req, adminSess, dispatcherSess, techSess, warehouseSess, techId } = h;

    // 1. Verify /api/auth/me exposes can_manage_dispatch_notes correctly per role
    const adminMe = await req("GET", "/api/auth/me", undefined, adminSess.rawToken);
    const dispMe = await req("GET", "/api/auth/me", undefined, dispatcherSess.rawToken);
    const techMe = await req("GET", "/api/auth/me", undefined, techSess.rawToken);
    const whMe = await req("GET", "/api/auth/me", undefined, warehouseSess.rawToken);
    assert.equal(adminMe.json.can_manage_dispatch_notes, true);
    assert.equal(dispMe.json.can_manage_dispatch_notes, true);
    assert.equal(techMe.json.can_manage_dispatch_notes, false);
    assert.equal(whMe.json.can_manage_dispatch_notes, false);

    // 2. Seed customer, site, equipment asset, and job
    const custId = crypto.randomUUID();
    await dbMod.run(
      "INSERT INTO customers (id, name, phone, email, address) VALUES (?, 'Alice Homeowner', '(555) 222-3344', 'alice@example.com', '100 Main St')",
      [custId],
    );
    const siteId = crypto.randomUUID();
    await dbMod.run(
      "INSERT INTO sites (id, customer_id, name, address) VALUES (?, ?, 'Primary Residence', '100 Main St')",
      [siteId, custId],
    );
    const assetId = crypto.randomUUID();
    await dbMod.run(
      "INSERT INTO assets (id, customer_id, site_id, name, manufacturer, model, serial_number, status) VALUES (?, ?, ?, 'Refrigerator', 'Sub-Zero', 'BI-36U/S', 'SZ-9988', 'in_service')",
      [assetId, custId, siteId],
    );

    const today = isoDaysFromNow(0);

    // Technician attempting to create job with dispatch_notes -> HTTP 403
    const techCreateBlocked = await req(
      "POST",
      "/api/jobs",
      {
        customer_id: custId,
        scheduled_date: today,
        notes: "Fridge warm",
        dispatch_notes: "Secret tech injection",
      },
      techSess.rawToken,
    );
    assert.equal(techCreateBlocked.status, 403, "Unauthorized user creating job with dispatch_notes must get 403");

    // Dispatcher creates job with BOTH Customer Issue & Job Notes and Internal Dispatch Notes -> 201
    const jobCreate = await req(
      "POST",
      "/api/jobs",
      {
        customer_id: custId,
        asset_id: assetId,
        technician_id: techId,
        scheduled_date: today,
        scheduled_time: "10:30",
        notes: "Fresh food section at 52F, clicking near compressor.",
        dispatch_notes: "VIP repeat caller — confirm arrival window with office before rolling.",
      },
      dispatcherSess.rawToken,
    );
    assert.equal(jobCreate.status, 201);
    const jobId = jobCreate.json.id;

    // Stage a packed Parts Box (BO-xxxx) linked to this job to verify parts_readiness on /api/dispatch
    const boxId = crypto.randomUUID();
    await dbMod.run(
      `INSERT INTO parts_boxes (id, identifier, job_id, status, technician_id, created_at)
       VALUES (?, 'BO-4201', ?, 'packed', ?, datetime('now'))`,
      [boxId, jobId, techId],
    );

    // 3. Dispatcher updates dispatch_notes via PATCH /api/jobs/:id -> 200
    const dispPatch = await req(
      "PATCH",
      `/api/jobs/${jobId}`,
      { dispatch_notes: "Updated office scheduling note: park on side street." },
      dispatcherSess.rawToken,
    );
    assert.equal(dispPatch.status, 200);
    assert.equal(dispPatch.json.ticket.dispatch_notes, "Updated office scheduling note: park on side street.");

    // 4. Technician & Warehouse attempting to write dispatch_notes via PATCH or PUT -> 403
    const techPatchBlocked = await req(
      "PATCH",
      `/api/jobs/${jobId}`,
      { dispatch_notes: "Tech overwrite attempt" },
      techSess.rawToken,
    );
    assert.equal(techPatchBlocked.status, 403, "Tech PATCH dispatch_notes must return 403");

    const whPutBlocked = await req(
      "PUT",
      `/api/jobs/${jobId}`,
      { dispatch_notes: "Warehouse overwrite attempt" },
      warehouseSess.rawToken,
    );
    assert.equal(whPutBlocked.status, 403, "Warehouse PUT dispatch_notes must return 403");

    // 5. GET /api/dispatch for Dispatcher includes enriched card metadata + parts_readiness + dispatch_notes
    const dispBoard = await req("GET", `/api/dispatch?date=${today}`, undefined, dispatcherSess.rawToken);
    assert.equal(dispBoard.status, 200);
    assert.equal(dispBoard.json.can_manage_dispatch_notes, true);
    const dispJob = dispBoard.json.jobs.find((j) => j.id === jobId);
    assert.ok(dispJob, "Job must appear on dispatch board");
    assert.equal(dispJob.asset_manufacturer, "Sub-Zero");
    assert.equal(dispJob.asset_model, "BI-36U/S");
    assert.equal(dispJob.customer_phone, "(555) 222-3344");
    assert.equal(dispJob.notes, "Fresh food section at 52F, clicking near compressor.");
    assert.equal(dispJob.dispatch_notes, "Updated office scheduling note: park on side street.");
    assert.ok(dispJob.parts_readiness, "Expected parts_readiness summary on dispatch job");
    assert.equal(dispJob.parts_readiness.state, "box_packed");
    assert.match(dispJob.parts_readiness.label, /BO-4201/);

    // 6. Technician reads GET /api/jobs/:id, /api/jobs, /api/dispatch, /api/schedule -> notes visible, dispatch_notes strictly stripped!
    const techDetail = await req("GET", `/api/jobs/${jobId}`, undefined, techSess.rawToken);
    assert.equal(techDetail.status, 200);
    assert.equal(techDetail.json.job.notes, "Fresh food section at 52F, clicking near compressor.");
    assert.equal(techDetail.json.job.dispatch_notes, undefined, "dispatch_notes MUST be stripped from GET /api/jobs/:id for Tech");
    const techAuditLeak = (techDetail.json.job.edit_history || []).some((entry) =>
      JSON.stringify(entry).includes("dispatch_notes"),
    );
    assert.equal(techAuditLeak, false, "edit_history MUST NOT leak dispatch_notes to unauthorized users");

    const techList = await req("GET", "/api/jobs", undefined, techSess.rawToken);
    const techListJob = techList.json.jobs.find((j) => j.id === jobId);
    assert.equal(techListJob.dispatch_notes, undefined, "dispatch_notes MUST be stripped from GET /api/jobs for Tech");

    const techDispatch = await req("GET", `/api/dispatch?date=${today}`, undefined, techSess.rawToken);
    assert.equal(techDispatch.json.can_manage_dispatch_notes, false);
    const techDispatchJob = techDispatch.json.jobs.find((j) => j.id === jobId);
    assert.equal(techDispatchJob.dispatch_notes, undefined, "dispatch_notes MUST be stripped from GET /api/dispatch for Tech");

    const techSchedule = await req("GET", `/api/schedule?start=${today}&end=${today}`, undefined, techSess.rawToken);
    const techSchedJob = techSchedule.json.jobs.find((j) => j.id === jobId);
    assert.equal(techSchedJob.dispatch_notes, undefined, "dispatch_notes MUST be stripped from GET /api/schedule for Tech");

    // 7. Customer Portal MUST NEVER expose dispatch_notes
    const portalLinkRes = await req("POST", "/api/portal/tokens", { customer_id: custId, job_id: jobId }, adminSess.rawToken);
    assert.equal(portalLinkRes.status, 201);
    const portalData = await req("GET", `/api/portal/${portalLinkRes.json.token}`, undefined, null);
    assert.equal(portalData.status, 200);
    assert.equal(
      portalData.text.includes("Updated office scheduling note"),
      false,
      "Customer Portal payload MUST NEVER contain dispatch_notes",
    );
    });

    await t.test("Archived custom fields excluded from active bootstrap/AI context, full-scope usage counts, active delete 400 guard, and transactional purge (Guardrail #3)", async () => {
    const { dbMod, customMod, req } = h;

    // 1. Create one custom field per entity scope
    const jobCfRes = await req("POST", "/api/admin/fields/custom", {
      entity_type: "job",
      display_label: "Legacy Dispatch Tag",
      field_type: "text",
    });
    assert.equal(jobCfRes.status, 201);
    const jobCf = jobCfRes.json.field;

    const keepJobCfRes = await req("POST", "/api/admin/fields/custom", {
      entity_type: "job",
      display_label: "Active Gate Code",
      field_type: "text",
    });
    assert.equal(keepJobCfRes.status, 201);
    const keepJobCf = keepJobCfRes.json.field;

    const custCfRes = await req("POST", "/api/admin/fields/custom", {
      entity_type: "customer",
      display_label: "Old Account Tier",
      field_type: "text",
    });
    assert.equal(custCfRes.status, 201);
    const custCf = custCfRes.json.field;

    const equipCfRes = await req("POST", "/api/admin/fields/custom", {
      entity_type: "equipment",
      display_label: "Old Refrigerant Note",
      field_type: "text",
    });
    assert.equal(equipCfRes.status, 201);
    const equipCf = equipCfRes.json.field;

    const invCfRes = await req("POST", "/api/admin/fields/custom", {
      entity_type: "inventory",
      display_label: "Old Bin Shelf",
      field_type: "text",
    });
    assert.equal(invCfRes.status, 201);
    const invCf = invCfRes.json.field;

    // 2. Store values across jobs, job_templates, customers, assets, and materials
    const custId = crypto.randomUUID();
    await dbMod.run(
      "INSERT INTO customers (id, name, custom_fields) VALUES (?, 'CF Customer', ?)",
      [custId, JSON.stringify({ [custCf.field_key]: "Gold Legacy" })],
    );
    const siteId = crypto.randomUUID();
    await dbMod.run(
      "INSERT INTO sites (id, customer_id, name, address) VALUES (?, ?, 'Site 1', '123 Way')",
      [siteId, custId],
    );
    const assetId = crypto.randomUUID();
    await dbMod.run(
      "INSERT INTO assets (id, customer_id, site_id, name, serial_number, custom_fields) VALUES (?, ?, ?, 'Dryer', 'SN-CF-1', ?)",
      [assetId, custId, siteId, JSON.stringify({ [equipCf.field_key]: "R-410A" })],
    );
    const matId = crypto.randomUUID();
    await dbMod.run(
      "INSERT INTO materials (id, name, part_number, custom_fields) VALUES (?, 'Belt', 'BLT-CF-1', ?)",
      [matId, JSON.stringify({ [invCf.field_key]: "Aisle 4B" })],
    );
    const jobId = crypto.randomUUID();
    await dbMod.run(
      "INSERT INTO jobs (id, identifier, customer_id, scheduled_date, custom_fields) VALUES (?, 'J-CF-9001', ?, ?, ?)",
      [
        jobId,
        custId,
        isoDaysFromNow(1),
        JSON.stringify({
          [jobCf.field_key]: "OLD-VALUE-123",
          [keepJobCf.field_key]: "9876#",
        }),
      ],
    );
    const tplId = crypto.randomUUID();
    await dbMod.run(
      "INSERT INTO job_templates (id, name, custom_fields_json) VALUES (?, 'Spring PM Template', ?)",
      [
        tplId,
        JSON.stringify({
          [jobCf.field_key]: "TEMPLATE-OLD-VAL",
          [keepJobCf.field_key]: "0000#",
        }),
      ],
    );

    // 3. Guardrail #3: Attempting to permanently delete an ACTIVE field MUST return HTTP 400
    const deleteActiveRes = await req("DELETE", `/api/admin/fields/custom/${jobCf.id}`);
    assert.equal(deleteActiveRes.status, 400, "Deleting an active custom field MUST be rejected with HTTP 400");
    assert.match(deleteActiveRes.json.error, /archive/i);

    // 4. Archive the 4 legacy fields
    for (const cf of [jobCf, custCf, equipCf, invCf]) {
      const archRes = await req("PUT", `/api/admin/fields/custom/${cf.id}`, { is_active: false });
      assert.equal(archRes.status, 200);
      assert.equal(archRes.json.field.is_active, false);
    }

    // 5. Verify GET /api/customization/bootstrap has Cache-Control: no-store, excludes archived from customFields, exposes them in archivedCustomFields
    const bootRes = await req("GET", "/api/customization/bootstrap");
    assert.equal(bootRes.status, 200);
    assert.ok(String(bootRes.headers.get("cache-control") || "").includes("no-store"));
    const activeKeys = new Set(bootRes.json.customFields.map((f) => f.field_key));
    const archivedKeys = new Set((bootRes.json.archivedCustomFields || []).map((f) => f.field_key));
    assert.equal(activeKeys.has(keepJobCf.field_key), true, "Active field must be in bootstrap customFields");
    for (const cf of [jobCf, custCf, equipCf, invCf]) {
      assert.equal(activeKeys.has(cf.field_key), false, `Archived field ${cf.field_key} must NOT be in bootstrap customFields`);
      assert.equal(archivedKeys.has(cf.field_key), true, `Archived field ${cf.field_key} should be in archivedCustomFields`);
    }

    // 6. Verify AI prompt context strictly excludes archived fields
    const aiJobCtx = await customMod.buildAiCustomizationPromptContext("job");
    assert.equal(aiJobCtx.customFields.some((f) => f.field_key === jobCf.field_key), false);
    assert.equal(aiJobCtx.customFields.some((f) => f.field_key === keepJobCf.field_key), true);

    // 7. Verify GET /api/admin/customization returns accurate fieldUsageCounts across ALL scopes (including job_templates!)
    const adminCustRes = await req("GET", "/api/admin/customization");
    assert.equal(adminCustRes.status, 200);
    const counts = adminCustRes.json.fieldUsageCounts;
    assert.equal(counts[jobCf.id], 2, "Job custom field usage must count BOTH jobs (1) and job_templates (1)");
    assert.equal(counts[custCf.id], 1, "Customer custom field usage must count customers (1)");
    assert.equal(counts[equipCf.id], 1, "Equipment custom field usage must count assets (1)");
    assert.equal(counts[invCf.id], 1, "Inventory custom field usage must count materials (1)");

    // 8. Permanently delete each archived field and confirm full transactional purge while preserving sibling keys!
    const delJobRes = await req("DELETE", `/api/admin/fields/custom/${jobCf.id}`);
    assert.equal(delJobRes.status, 200);
    assert.equal(delJobRes.json.ok, true);
    assert.equal(delJobRes.json.purged_records, 2, "Should purge both job row and job_template row");

    const jobRowAfter = await dbMod.get("SELECT custom_fields FROM jobs WHERE id = ?", [jobId]);
    const parsedJobAfter = JSON.parse(jobRowAfter.custom_fields);
    assert.equal(jobCf.field_key in parsedJobAfter, false, "Deleted key must be purged from jobs.custom_fields");
    assert.equal(parsedJobAfter[keepJobCf.field_key], "9876#", "Sibling active custom field value must be preserved");

    const tplRowAfter = await dbMod.get("SELECT custom_fields_json FROM job_templates WHERE id = ?", [tplId]);
    const parsedTplAfter = JSON.parse(tplRowAfter.custom_fields_json);
    assert.equal(jobCf.field_key in parsedTplAfter, false, "Deleted key must be purged from job_templates.custom_fields_json");
    assert.equal(parsedTplAfter[keepJobCf.field_key], "0000#", "Sibling template custom field value must be preserved");

    for (const [cf, table, id] of [
      [custCf, "customers", custId],
      [equipCf, "assets", assetId],
      [invCf, "materials", matId],
    ]) {
      const delRes = await req("DELETE", `/api/admin/fields/custom/${cf.id}`);
      assert.equal(delRes.status, 200);
      assert.equal(delRes.json.purged_records, 1);
      const rowAfter = await dbMod.get(`SELECT custom_fields FROM ${table} WHERE id = ?`, [id]);
      const parsedAfter = JSON.parse(rowAfter.custom_fields);
      assert.equal(cf.field_key in parsedAfter, false, `Deleted key must be purged from ${table}.custom_fields`);
    }

    // Confirm deleted definition is completely gone from custom_field_definitions
    const defStillExists = await dbMod.get("SELECT id FROM custom_field_definitions WHERE id = ?", [jobCf.id]);
    assert.equal(defStillExists, undefined);
    });
  } finally {
    h.cleanup();
  }
});
