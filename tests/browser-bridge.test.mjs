import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

test("Browser Bridge schema, PIN-gated admin settings, constant-time Bearer auth, intake dedupe, OEM closeout, and ZIP export", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofs-browser-bridge-"));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(dir, "test-bridge.db");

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
    assert.ok(bridgeToken.startsWith("ofs_br_"));

    // 5. Missing or wrong Bearer token rejected (401)
    assert.equal((await req("/api/bridge/config")).status, 401);
    assert.equal((await req("/api/bridge/config", { token: "ofs_br_wrong_token" })).status, 401);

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

    // 9. Download Extension ZIP — valid PK zip header, contains all 4 files, pre-filled server URL, NO Bridge Token
    const zipRes = await req("/api/settings/bridge/extension.zip", {
      token: adminSess.rawToken,
      headers: { Origin: "https://ofs.company.example" },
    });
    assert.equal(zipRes.status, 200);
    assert.ok(zipRes.buffer && zipRes.buffer.length > 500);
    assert.equal(zipRes.buffer.subarray(0, 4).toString("hex"), "504b0304");
    const zipText = zipRes.buffer.toString("utf8");
    assert.ok(zipText.includes("openfieldservice-bridge/manifest.json"));
    assert.ok(zipText.includes("openfieldservice-bridge/background.js"));
    assert.ok(zipText.includes("openfieldservice-bridge/popup.html"));
    assert.ok(zipText.includes("openfieldservice-bridge/popup.js"));
    assert.ok(zipText.includes("https://ofs.company.example"));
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
