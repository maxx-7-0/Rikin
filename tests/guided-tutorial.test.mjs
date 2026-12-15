import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

test("Guided Tutorial & Isolated Demo Sandbox: PIN gating, role tracks, active-learner isolation, KPI/Analytics/CSV/stock exclusion, and clean teardown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofs-guided-tutorial-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.DATABASE_PATH = join(dir, "test-tutorial.db");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-settings-encryption-key-256-bit-secret";

  const { initDB, openLocalDatabase, get, run } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema, createUserSession, unlockAdminSudoWindow } = await import(
    "../src/server/lib/auth-store.ts"
  );
  const { getPartUnitSummaryMap } = await import("../src/server/fsm-part-units.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();

  const server = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseHttp = `http://127.0.0.1:${addr.port}`;

  // Trigger startup migrations
  await fetch(`${baseHttp}/api/auth/me`);

  try {
    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin'");
    const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician'");
    assert.ok(adminRole?.id, "Admin role exists");
    assert.ok(techRole?.id, "Technician role exists");

    const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
    assert.ok(adminUser?.id, "Admin user exists");

    // Create a linked Technician record + Technician user
    const techRow = await get(
      "INSERT INTO technicians (name, email, phone, color, active) VALUES ('Sam Tech', 'sam@example.com', '555-0199', '#0891b2', 1) RETURNING id",
    );
    const techUser = await get(
      `INSERT INTO users (username, display_name, password_hash, role_id, technician_id, is_active)
       VALUES ('samtech', 'Sam Tech', 'salt:hash', ?, ?, 1) RETURNING id`,
      [techRole.id, techRow.id],
    );

    const adminSess = await createUserSession({
      userId: adminUser.id,
      ipAddress: "127.0.0.1",
      userAgent: "tutorial-test-admin",
    });
    const techSess = await createUserSession({
      userId: techUser.id,
      ipAddress: "127.0.0.1",
      userAgent: "tutorial-test-tech",
    });

    const req = async (path, { method = "GET", token = adminSess.rawToken, body } = {}) => {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(`${baseHttp}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = {};
      try {
        json = JSON.parse(text);
      } catch {
        // CSV or non-JSON response
      }
      return { status: res.status, json, text };
    };

    // Seed one real customer & one real job so we can verify real data is NEVER deleted or polluted
    const realCustRes = await req("/api/customers", {
      method: "POST",
      body: { name: "Real Customer Corp", phone: "555-1000", address: "100 Main St" },
    });
    assert.equal(realCustRes.status, 201);
    const today = new Date().toISOString().split("T")[0];
    const realJobRes = await req("/api/jobs", {
      method: "POST",
      body: {
        customer_id: realCustRes.json.id,
        scheduled_date: today,
        scheduled_time: "08:00",
        status: "completed",
        price: 350,
      },
    });
    assert.equal(realJobRes.status, 201);

    // Record baseline counters, stats, and analytics BEFORE any demo seeding
    const baselineJobCounter = (await get("SELECT value FROM _meta WHERE key = 'job_counter'"))?.value;
    const baselineUnitCounter = (await get("SELECT value FROM _meta WHERE key = 'part_unit_counter'"))?.value ?? null;
    const baselineStats = (await req("/api/stats")).json;
    const baselineAnalytics = (await req(`/api/analytics?start=${today}&end=${today}`)).json;

    // 1. Admin settings endpoint must require Step-Up PIN
    const lockedAdminSettings = await req("/api/settings/tutorial");
    assert.equal(lockedAdminSettings.status, 403, "Locked admin cannot read /api/settings/tutorial");
    const techAdminSettings = await req("/api/settings/tutorial", { token: techSess.rawToken });
    assert.equal(techAdminSettings.status, 403, "Technician cannot access /api/settings/tutorial");

    await unlockAdminSudoWindow(adminSess.sessionId);
    const unlockedAdminSettings = await req("/api/settings/tutorial");
    assert.equal(unlockedAdminSettings.status, 200);
    assert.equal(unlockedAdminSettings.json.tutorial_mode_enabled, true);

    // 2. Role track enforcement
    const techState = await req("/api/tutorial/state", { token: techSess.rawToken });
    assert.equal(techState.status, 200);
    assert.equal(techState.json.default_track, "technician");
    assert.deepEqual(techState.json.allowed_tracks, ["technician"]);

    const forbiddenTrack = await req("/api/tutorial/start", {
      method: "POST",
      token: techSess.rawToken,
      body: { track: "admin" },
    });
    assert.equal(forbiddenTrack.status, 403, "Technician cannot launch Admin walkthrough track");

    // 3. Technician starts Technician walkthrough -> seeds isolated demo sandbox without touching counters
    const techStart = await req("/api/tutorial/start", {
      method: "POST",
      token: techSess.rawToken,
      body: { track: "technician" },
    });
    assert.equal(techStart.status, 201);
    assert.equal(techStart.json.ok, true);
    assert.equal(techStart.json.track, "technician");
    const demo = techStart.json.demo_records;
    assert.ok(demo.customer_id);
    assert.ok(demo.asset_id);
    assert.ok(demo.job_id);
    assert.ok(demo.job_identifier.startsWith("DEMO-JOB-"));
    assert.ok(demo.part_unit_id);
    assert.equal(demo.part_unit_code, "DEMO-P-0001");

    // Counters MUST NOT have changed
    const afterSeedJobCounter = (await get("SELECT value FROM _meta WHERE key = 'job_counter'"))?.value;
    const afterSeedUnitCounter = (await get("SELECT value FROM _meta WHERE key = 'part_unit_counter'"))?.value ?? null;
    assert.equal(afterSeedJobCounter, baselineJobCounter, "_meta.job_counter must remain untouched");
    assert.equal(afterSeedUnitCounter, baselineUnitCounter, "_meta.part_unit_counter must remain untouched");

    // 4. Active-learner isolation: Technician SEES demo records; Admin does NOT see Technician's demo records!
    const techJobs = await req("/api/jobs", { token: techSess.rawToken });
    assert.ok(techJobs.json.jobs.some((j) => j.id === demo.job_id), "Active learner sees demo job in /api/jobs");

    const techPartUnits = await req("/api/part-units", { token: techSess.rawToken });
    assert.ok(
      techPartUnits.json.units.some((u) => u.unit_code === "DEMO-P-0001"),
      "Active learner sees DEMO-P-0001 in /api/part-units",
    );

    const adminJobs = await req("/api/jobs", { token: adminSess.rawToken });
    assert.equal(
      adminJobs.json.jobs.some((j) => j.id === demo.job_id),
      false,
      "Other staff must NOT see another learner's demo job in /api/jobs",
    );

    const adminCustomers = await req("/api/customers", { token: adminSess.rawToken });
    assert.equal(
      adminCustomers.json.customers.some((c) => c.id === demo.customer_id),
      false,
      "Other staff must NOT see another learner's demo customer in /api/customers",
    );

    const adminDispatch = await req(`/api/dispatch?date=${today}`, { token: adminSess.rawToken });
    assert.equal(
      adminDispatch.json.jobs.some((j) => j.id === demo.job_id),
      false,
      "Other staff must NOT see another learner's demo job in /api/dispatch",
    );

    const adminPartUnits = await req("/api/part-units", { token: adminSess.rawToken });
    assert.equal(
      adminPartUnits.json.units.some((u) => u.id === demo.part_unit_id),
      false,
      "Other staff must NOT see another learner's DEMO-P-0001 in /api/part-units",
    );

    // Direct ID fetch by another user returns 404
    const adminDirectDemoJob = await req(`/api/jobs/${demo.job_id}`, { token: adminSess.rawToken });
    assert.equal(adminDirectDemoJob.status, 404, "Direct fetch of another learner's demo job returns 404");

    // 5. KPIs, Analytics, Inventory stock summary, and CSV export MUST exclude all demo records!
    const statsWithDemo = (await req("/api/stats")).json;
    assert.deepEqual(statsWithDemo, baselineStats, "/api/stats must completely exclude is_demo = 1 rows");

    const analyticsWithDemo = (await req(`/api/analytics?start=${today}&end=${today}`)).json;
    assert.equal(
      analyticsWithDemo.kpis.total_jobs,
      baselineAnalytics.kpis.total_jobs,
      "/api/analytics total_jobs must exclude demo jobs",
    );
    assert.equal(
      analyticsWithDemo.kpis.completed_revenue,
      baselineAnalytics.kpis.completed_revenue,
      "/api/analytics revenue must exclude demo jobs",
    );

    const csvRes = await req(`/api/analytics/export.csv?start=${today}&end=${today}`);
    assert.equal(csvRes.status, 200);
    assert.equal(csvRes.text.includes("DEMO-JOB-"), false, "CSV export must not contain DEMO jobs");
    assert.equal(csvRes.text.includes("Avery Brooks"), false, "CSV export must not contain demo customers");

    const unitSummaryMap = await getPartUnitSummaryMap();
    assert.equal(
      unitSummaryMap.has(demo.material_id),
      false,
      "getPartUnitSummaryMap() must exclude is_demo = 1 part_units",
    );

    // 6. Technician scans DEMO-P-0001 onto DEMO-JOB-01
    const scanUse = await req(`/api/part-units/${demo.part_unit_id}/use`, {
      method: "POST",
      token: techSess.rawToken,
      body: { job_id: demo.job_id, notes: "Tutorial test scan" },
    });
    assert.equal(scanUse.status, 200, "Scanning DEMO-P-0001 onto DEMO-JOB-01 succeeds");

    // 7. Technician completes walkthrough with cleanup_demo: true -> removes demo rows, keeps real rows
    const completeRes = await req("/api/tutorial/complete", {
      method: "POST",
      token: techSess.rawToken,
      body: { track: "technician", cleanup_demo: true },
    });
    assert.equal(completeRes.status, 200);
    assert.deepEqual(completeRes.json.progress.completed_tracks, ["technician"]);

    const demoJobsLeft = await get("SELECT COUNT(*) AS n FROM jobs WHERE is_demo = 1");
    const demoCustLeft = await get("SELECT COUNT(*) AS n FROM customers WHERE is_demo = 1");
    const demoUnitsLeft = await get("SELECT COUNT(*) AS n FROM part_units WHERE is_demo = 1");
    assert.equal(demoJobsLeft.n, 0);
    assert.equal(demoCustLeft.n, 0);
    assert.equal(demoUnitsLeft.n, 0);

    // Real customer & job are completely untouched
    const realJobStill = await get("SELECT id FROM jobs WHERE id = ?", [realJobRes.json.id]);
    assert.ok(realJobStill?.id, "Real job preserved after demo cleanup");

    // 8. Admin can preview Dispatcher track, and turning Workspace Tutorial Mode OFF purges all demo rows & blocks starts
    const adminStartDisp = await req("/api/tutorial/start", {
      method: "POST",
      token: adminSess.rawToken,
      body: { track: "dispatcher" },
    });
    assert.equal(adminStartDisp.status, 201);
    assert.equal(adminStartDisp.json.track, "dispatcher");

    const disableRes = await req("/api/settings/tutorial", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { tutorial_mode_enabled: false },
    });
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.json.tutorial_mode_enabled, false);
    assert.equal(disableRes.json.demo_counts.jobs, 0);
    assert.equal(disableRes.json.demo_counts.part_units, 0);
    assert.equal(disableRes.json.demo_counts.customers, 0);

    // Starting tutorial while workspace toggle is OFF returns 403
    const blockedStart = await req("/api/tutorial/start", {
      method: "POST",
      token: techSess.rawToken,
      body: { track: "technician" },
    });
    assert.equal(blockedStart.status, 403, "Cannot start walkthrough when Workspace Tutorial Mode is OFF");
  } finally {
    await new Promise((r) => server.close(r));
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
  }
});
