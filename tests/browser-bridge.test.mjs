import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

test("Browser Bridge schema, PIN-gated admin settings, constant-time Bearer auth, intake dedupe, OEM closeout, and ZIP export", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-browser-bridge-"));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(dir, "rikin.db");

  const { initDB, openLocalDatabase, get, run, query } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema, createUserSession, unlockAdminSudoWindow } = await import(
    "../src/server/lib/auth-store.ts"
  );
  const { ensureBridgeSchema, stripInternalPartCodeToOemMpn } = await import("../src/server/routes/bridge.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();
  await ensureBridgeSchema();

  const server = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseHttp = `http://127.0.0.1:${addr.port}`;

  // Trigger full lazy migration chain once
  await fetch(`${baseHttp}/api/auth/me`);

  try {
    // Unit-check OEM MPN stripping helper
    assert.equal(stripInternalPartCodeToOemMpn("P-1042"), "");
    assert.equal(stripInternalPartCodeToOemMpn("P-1042 / W10876600"), "W10876600");
    assert.equal(stripInternalPartCodeToOemMpn("WPW10348269 (P-0098)"), "WPW10348269");
    assert.equal(stripInternalPartCodeToOemMpn("BO-0004 - 5304505040"), "5304505040");

    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin'");
    const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
    assert.ok(adminUser);

    const adminSess = await createUserSession({
      userId: adminUser.id,
      ipAddress: "127.0.0.1",
      userAgent: "bridge-test",
    });

    const req = async (path, { method = "GET", token, body, headers: extraHeaders = {} } = {}) => {
      const headers = { ...extraHeaders };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(`${baseHttp}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const contentType = res.headers.get("content-type") || "";
      if (contentType.includes("application/zip")) {
        const buf = Buffer.from(await res.arrayBuffer());
        return { status: res.status, buffer: buf, headers: res.headers };
      }
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json, headers: res.headers };
    };

    // 1. Admin settings routes MUST fail when Admin Step-Up PIN is locked (403)
    const lockedRes = await req("/api/settings/bridge", { token: adminSess.rawToken });
    assert.equal(lockedRes.status, 403);

    // Unlock Admin Step-Up PIN window
    await unlockAdminSudoWindow(adminSess.sessionId);

    // 2. Verify initial state: bridge_enabled = false, seeded ServicePower profile disabled
    const initSettings = await req("/api/settings/bridge", { token: adminSess.rawToken });
    assert.equal(initSettings.status, 200);
    assert.equal(initSettings.json.bridge_enabled, false);
    assert.equal(initSettings.json.has_token, false);
    const spProfile = initSettings.json.profiles.find((p) => p.name === "ServicePower");
    assert.ok(spProfile, "Default ServicePower profile should be seeded");
    assert.equal(spProfile.is_enabled, false, "Seeded ServicePower profile should start disabled");

    // 3. Bridge API rejected when disabled (403)
    const disabledCfg = await req("/api/bridge/config");
    assert.equal(disabledCfg.status, 403);

    // 4. Enable bridge & generate token
    const enableRes = await req("/api/settings/bridge/toggle", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { enabled: true },
    });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.json.bridge_enabled, true);

    const tokenGen = await req("/api/settings/bridge/token", {
      method: "POST",
      token: adminSess.rawToken,
      body: {},
    });
    assert.equal(tokenGen.status, 200);
    const bridgeToken = tokenGen.json.token;
    assert.ok(bridgeToken.startsWith("rikin_br_"));

    // 5. Missing or wrong Bearer token rejected (401)
    assert.equal((await req("/api/bridge/config")).status, 401);
    assert.equal((await req("/api/bridge/config", { token: "rikin_br_wrong_token" })).status, 401);

    // 6. Valid Bearer token returns only enabled profiles (0 before enabling ServicePower)
    const emptyCfg = await req("/api/bridge/config", { token: bridgeToken });
    assert.equal(emptyCfg.status, 200);
    assert.equal(emptyCfg.json.profiles.length, 0);

    // Enable ServicePower profile via PATCH
    const patchSp = await req(`/api/settings/bridge/profiles/${spProfile.id}`, {
      method: "PATCH",
      token: adminSess.rawToken,
      body: { is_enabled: true },
    });
    assert.equal(patchSp.status, 200);
    assert.equal(patchSp.json.profile.is_enabled, true);

    // Create + delete custom profile CRUD check
    const createdProf = await req("/api/settings/bridge/profiles", {
      method: "POST",
      token: adminSess.rawToken,
      body: {
        name: "TempPortal",
        url_pattern: "*://*.temp-portal.test/*",
        default_tag: "TempPortal",
        dispatch_selectors_json: JSON.stringify({ dispatchNumber: "#d" }),
        claim_selectors_json: JSON.stringify({ resolutionSummary: "#r" }),
      },
    });
    assert.equal(createdProf.status, 201);
    const delProf = await req(`/api/settings/bridge/profiles/${createdProf.json.profile.id}`, {
      method: "DELETE",
      token: adminSess.rawToken,
    });
    assert.equal(delProf.status, 200);

    // Dynamic config now returns enabled ServicePower profile
    const liveCfg = await req("/api/bridge/config", { token: bridgeToken });
    assert.equal(liveCfg.status, 200);
    assert.equal(liveCfg.json.profiles.length, 1);
    assert.equal(liveCfg.json.profiles[0].name, "ServicePower");
    assert.ok(liveCfg.json.profiles[0].dispatch_selectors.dispatchNumber);

    // 7. Import dispatch -> creates customer, ticket, auto-creates & attaches ServicePower tag
    const imp1 = await req("/api/bridge/import-dispatch", {
      method: "POST",
      token: bridgeToken,
      body: {
        dispatchNumber: "SP-884210",
        profileId: spProfile.id,
        customerName: "Elena Vance",
        phone: "512-555-0199",
        email: "elena@example.com",
        address: "400 Congress Ave",
        city: "Austin",
        state: "TX",
        zip: "78701",
        brand: "Whirlpool",
        model: "WRX735SDHZ",
        serial: "SN-99441122",
        issueDescription: "Ice maker not dispensing",
      },
    });
    assert.equal(imp1.status, 200);
    assert.equal(imp1.json.ok, true);
    assert.equal(imp1.json.deduplicated, false);
    assert.equal(imp1.json.tagApplied, "ServicePower");
    const jobId = imp1.json.jobId;
    assert.ok(jobId);

    // Verify tag attached in entity_tags
    const attachedTags = await query(
      `SELECT t.name FROM entity_tags et JOIN tags t ON t.id = et.tag_id
       WHERE et.entity_type = 'job' AND et.entity_id = ?`,
      [jobId],
    );
    assert.ok(attachedTags.some((t) => t.name === "ServicePower"));

    // Modify job notes, then re-import same dispatchNumber -> deduplicated without overwriting
    await run("UPDATE jobs SET completion_notes = ? WHERE id = ?", [
      "Replaced inlet water valve and verified ice harvest cycle.",
      jobId,
    ]);
    await run("INSERT INTO job_notes (job_id, content) VALUES (?, ?)", [
      jobId,
      "Tested solenoid continuity; confirmed failed dual valve.",
    ]);

    const imp2 = await req("/api/bridge/import-dispatch", {
      method: "POST",
      token: bridgeToken,
      body: {
        dispatchNumber: "sp-884210",
        customerName: "OVERWRITTEN NAME",
        issueDescription: "OVERWRITTEN ISSUE",
      },
    });
    assert.equal(imp2.status, 200);
    assert.equal(imp2.json.deduplicated, true);
    assert.equal(imp2.json.jobId, jobId);

    const jobAfterDedupe = await get("SELECT completion_notes FROM jobs WHERE id = ?", [jobId]);
    assert.equal(
      jobAfterDedupe.completion_notes,
      "Replaced inlet water valve and verified ice harvest cycle.",
    );

    // Attach serialized part unit (P-xxxx) and job_material with OEM MPNs
    const mat = await get(
      `INSERT INTO materials (part_code, name, sku, part_number, unit, unit_cost, in_stock)
       VALUES ('P-0041', 'Dual Water Inlet Valve', 'SKU-VALVE', 'P-0041 / W10876600', 'ea', 42, 4)
       RETURNING id`,
    );
    await run(
      `INSERT INTO part_units (unit_code, material_id, part_number, status, job_id)
       VALUES ('P-0999', ?, 'W10876600', 'used', ?)`,
      [mat.id, jobId],
    );
    const mat2 = await get(
      `INSERT INTO materials (part_code, name, sku, part_number, unit, unit_cost, in_stock)
       VALUES ('P-0042', 'Thermistor Assembly', 'WPW10384183', 'WPW10384183 (P-0042)', 'ea', 18, 6)
       RETURNING id`,
    );
    await run(
      `INSERT INTO job_materials (job_id, material_id, quantity, unit_cost)
       VALUES (?, ?, 1, 18)`,
      [jobId, mat2.id],
    );

    // 8. Closeout lookup by dispatchNumber AND by jobId returns stripped OEM MPNs
    for (const key of ["SP-884210", jobId]) {
      const closeoutRes = await req(`/api/bridge/sp-closeout/${encodeURIComponent(key)}`, {
        token: bridgeToken,
      });
      assert.equal(closeoutRes.status, 200);
      assert.equal(closeoutRes.json.dispatchNumber, "SP-884210");
      assert.equal(closeoutRes.json.customerName, "Elena Vance");
      assert.equal(closeoutRes.json.brand, "Whirlpool");
      assert.equal(closeoutRes.json.model, "WRX735SDHZ");
      assert.equal(closeoutRes.json.serial, "SN-99441122");
      assert.match(closeoutRes.json.techNotes, /solenoid continuity/);
      assert.match(closeoutRes.json.resolutionSummary, /Replaced inlet water valve/);
      assert.deepEqual(closeoutRes.json.oemPartNumbers, ["W10876600", "WPW10384183"]);
    }

    // 8b. Structured Custom Fields, Equipment Upsert/Linking, Clean Notes, Arrival Window & Dedupe Backfill
    // Create an Admin "Warranty #" custom field (matching tenant setup)
    const warrantyFieldRes = await req("/api/admin/fields/custom", {
      method: "POST",
      token: adminSess.rawToken,
      body: {
        entity_type: "job",
        display_label: "Warranty #",
        field_type: "text",
        placeholder: "Enter warranty or dispatch number",
      },
    });
    assert.equal(warrantyFieldRes.status, 201);
    const warrantyFieldKey = warrantyFieldRes.json.field.field_key;

    // Import ServicePower LG Dryer dispatch with arrival window 08:00-17:00
    const spImport = await req("/api/bridge/import-dispatch", {
      method: "POST",
      token: bridgeToken,
      body: {
        dispatchNumber: "RNN261216055699",
        profileName: "ServicePower",
        defaultTag: "ServicePower",
        customerName: "Marcus Sterling",
        phone: "512-555-0144",
        address: "801 Brazos St",
        city: "Austin",
        state: "TX",
        zip: "78701",
        scheduledDate: "2026-12-21",
        scheduledTime: "08:00-17:00",
        brand: "Lg",
        model: "DLE8400BE.AEBEUUS",
        serial: "608TNFA4R043",
        product: "Dryer",
        issueDescription: "Dryer tumbles but produces no heat",
      },
    });
    assert.equal(spImport.status, 200);
    assert.equal(spImport.json.ok, true);
    assert.equal(spImport.json.deduplicated, false);

    const spJob = await get(
      `SELECT id, customer_id, asset_id, scheduled_date, scheduled_time, notes, custom_fields
       FROM jobs WHERE id = ?`,
      [spImport.json.jobId],
    );
    assert.ok(spJob);
    assert.equal(spJob.scheduled_date, "2026-12-21");
    assert.equal(spJob.scheduled_time, "08:00");
    assert.ok(spJob.asset_id, "Equipment should be created and linked to job.asset_id");

    // Verify clean notes (no repeated Dispatch # / Portal / Brand / Model / Serial headers)
    assert.ok(spJob.notes.includes("Dryer tumbles but produces no heat"));
    assert.ok(spJob.notes.includes("Arrival window: 08:00-17:00"));
    assert.equal(spJob.notes.includes("Dispatch #:"), false);
    assert.equal(spJob.notes.includes("Portal:"), false);
    assert.equal(spJob.notes.includes("Brand:"), false);
    assert.equal(spJob.notes.includes("Model:"), false);
    assert.equal(spJob.notes.includes("Serial:"), false);

    // Verify structured Custom Fields populated cleanly
    const spCf = JSON.parse(spJob.custom_fields || "{}");
    assert.equal(spCf[warrantyFieldKey], "RNN261216055699");
    assert.equal(spCf.cf_brand, "LG");
    assert.equal(spCf.cf_dispatch_source, "ServicePower");
    assert.equal(spCf.cf_appliance_type, "Dryer");

    // Verify "ServicePower" was auto-added to cf_dispatch_source dropdown options
    const sourceDefRow = await get(
      "SELECT options_json FROM custom_field_definitions WHERE entity_type = 'job' AND field_key = 'cf_dispatch_source'",
    );
    const sourceOptions = JSON.parse(sourceDefRow.options_json || "[]");
    assert.ok(sourceOptions.includes("ServicePower"), "ServicePower should be auto-added to Dispatch Source options");

    // Verify linked Equipment record has normalized brand, model, serial, and auto-created site
    const linkedAsset = await get(
      "SELECT id, customer_id, site_id, name, manufacturer, model, serial_number FROM assets WHERE id = ?",
      [spJob.asset_id],
    );
    assert.ok(linkedAsset);
    assert.equal(linkedAsset.customer_id, spJob.customer_id);
    assert.ok(linkedAsset.site_id);
    assert.equal(linkedAsset.manufacturer, "LG");
    assert.equal(linkedAsset.model, "DLE8400BE.AEBEUUS");
    assert.equal(linkedAsset.serial_number, "608TNFA4R043");

    // Rename cf_appliance_type display_label to "Product" (matching tenant setup) and verify
    // unmatched product values are normalized, auto-appended to options_json, assigned to the job,
    // and included in the newly created equipment name; missing serial creates PENDING-<dispatchNumber>.
    await run(
      "UPDATE custom_field_definitions SET display_label = 'Product' WHERE entity_type = 'job' AND field_key = 'cf_appliance_type'",
    );
    const noSerialImport = await req("/api/bridge/import-dispatch", {
      method: "POST",
      token: bridgeToken,
      body: {
        dispatchNumber: "RNN261216000001",
        profileName: "ServicePower",
        customerName: "Nadia Brooks",
        phone: "512-555-0177",
        address: "1200 Lamar Blvd",
        brand: "samsung",
        model: "RF28R7351SG",
        product: "  french   door   fridge  ",
        issueDescription: "Fresh food compartment warm",
      },
    });
    assert.equal(noSerialImport.status, 200);
    const noSerialJob = await get("SELECT customer_id, asset_id, custom_fields FROM jobs WHERE id = ?", [
      noSerialImport.json.jobId,
    ]);
    const noSerialCf = JSON.parse(noSerialJob.custom_fields || "{}");
    assert.equal(noSerialCf.cf_brand, "Samsung");
    assert.equal(noSerialCf.cf_appliance_type, "French Door Fridge");
    const productDefRow = await get(
      "SELECT options_json FROM custom_field_definitions WHERE entity_type = 'job' AND field_key = 'cf_appliance_type'",
    );
    const productOptions = JSON.parse(productDefRow.options_json || "[]");
    assert.ok(
      productOptions.includes("French Door Fridge"),
      "New normalized product should be auto-appended to Product dropdown options",
    );
    const pendingAsset = await get("SELECT id, name, serial_number, manufacturer, model FROM assets WHERE id = ?", [
      noSerialJob.asset_id,
    ]);
    assert.equal(pendingAsset.serial_number, "PENDING-RNN261216000001");
    assert.equal(pendingAsset.manufacturer, "Samsung");
    assert.equal(pendingAsset.model, "RF28R7351SG");
    assert.equal(pendingAsset.name, "Samsung French Door Fridge RF28R7351SG");

    // Follow-up dispatch for same customer + brand + model without serial reuses existing equipment
    const repeatUnitImport = await req("/api/bridge/import-dispatch", {
      method: "POST",
      token: bridgeToken,
      body: {
        dispatchNumber: "RNN261216000002",
        profileName: "ServicePower",
        customerName: "Nadia Brooks",
        phone: "512-555-0177",
        brand: "SAMSUNG",
        model: "RF28R7351SG",
        issueDescription: "Follow-up damper check",
      },
    });
    assert.equal(repeatUnitImport.status, 200);
    const repeatJob = await get("SELECT asset_id FROM jobs WHERE id = ?", [repeatUnitImport.json.jobId]);
    assert.equal(repeatJob.asset_id, pendingAsset.id, "Should reuse existing customer equipment by brand + model");

    // Deduplicated re-import backfills missing custom fields & equipment without touching existing notes or populated fields
    const partialImport = await req("/api/bridge/import-dispatch", {
      method: "POST",
      token: bridgeToken,
      body: {
        dispatchNumber: "RNN261216000099",
        profileName: "ServicePower",
        customerName: "Owen Patel",
        phone: "512-555-0188",
        issueDescription: "Original dispatcher issue note",
      },
    });
    assert.equal(partialImport.status, 200);
    const partialBefore = await get("SELECT asset_id, notes, custom_fields FROM jobs WHERE id = ?", [
      partialImport.json.jobId,
    ]);
    assert.equal(partialBefore.asset_id, null);
    assert.equal(partialBefore.notes, "Original dispatcher issue note");

    const backfillImport = await req("/api/bridge/import-dispatch", {
      method: "POST",
      token: bridgeToken,
      body: {
        dispatchNumber: "RNN261216000099",
        profileName: "OtherPortalShouldNotOverwrite",
        brand: "bosch",
        model: "SHPM88Z75N",
        serial: "FD0102030405",
        product: "Dishwasher",
        issueDescription: "SHOULD NOT OVERWRITE NOTES",
      },
    });
    assert.equal(backfillImport.status, 200);
    assert.equal(backfillImport.json.deduplicated, true);
    const partialAfter = await get("SELECT asset_id, notes, custom_fields FROM jobs WHERE id = ?", [
      partialImport.json.jobId,
    ]);
    assert.equal(partialAfter.notes, "Original dispatcher issue note", "Dedupe backfill must leave notes intact");
    assert.ok(partialAfter.asset_id, "Dedupe backfill should link missing equipment");
    const backfilledCf = JSON.parse(partialAfter.custom_fields || "{}");
    assert.equal(backfilledCf.cf_dispatch_source, "ServicePower", "Already-populated custom fields must not be overwritten");
    assert.equal(backfilledCf.cf_brand, "Bosch");
    assert.equal(backfilledCf.cf_appliance_type, "Dishwasher");
    assert.equal(backfilledCf[warrantyFieldKey], "RNN261216000099");
    const sourceDefAfterBackfill = await get(
      "SELECT options_json FROM custom_field_definitions WHERE entity_type = 'job' AND field_key = 'cf_dispatch_source'",
    );
    const sourceOptionsAfterBackfill = JSON.parse(sourceDefAfterBackfill.options_json || "[]");
    assert.equal(
      sourceOptionsAfterBackfill.includes("OtherPortalShouldNotOverwrite"),
      false,
      "Dedupe backfill must not add unused Dispatch Source options",
    );

    // 9. Download Extension ZIP — valid PK zip header, contains all 4 files, pre-filled server URL, NO Bridge Token
    const zipRes = await req("/api/settings/bridge/extension.zip", {
      token: adminSess.rawToken,
      headers: { Origin: "https://rikin.company.example" },
    });
    assert.equal(zipRes.status, 200);
    assert.ok(zipRes.buffer && zipRes.buffer.length > 500);
    assert.equal(zipRes.buffer.subarray(0, 4).toString("hex"), "504b0304");
    const zipText = zipRes.buffer.toString("utf8");
    assert.ok(zipText.includes("rikin-bridge/manifest.json"));
    assert.ok(zipText.includes("rikin-bridge/background.js"));
    assert.ok(zipText.includes("rikin-bridge/popup.html"));
    assert.ok(zipText.includes("rikin-bridge/popup.js"));
    assert.ok(zipText.includes("https://rikin.company.example"));
    assert.equal(zipText.includes(bridgeToken), false, "ZIP package must never include secret Bridge Token");

    // 10. Revoke Bridge Token -> immediately invalidates extension Bearer requests (401)
    const revokeRes = await req("/api/settings/bridge/token", {
      method: "DELETE",
      token: adminSess.rawToken,
    });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await req("/api/bridge/config", { token: bridgeToken });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    try {
      sqlite.close();
    } catch {
      // ignore
    }
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
