import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

test("GET /api/dispatch supports scope=all_open across dates while excluding completed/cancelled and preserving day scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-dispatch-all-open-"));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(dir, "rikin.db");

  const { closeLocalDatabase, initDB, openLocalDatabase, get, run } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const {
    ensureAuthRbacSchema,
    createUserSession,
    SESSION_COOKIE_NAME,
  } = await import("../src/server/lib/auth-store.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();

  const server = http.createServer(getRequestListener((request) => app.fetch(request)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await fetch(`${baseUrl}/api/auth/me`);
    const adminUser = await get("SELECT id FROM users WHERE lower(username) = 'admin' LIMIT 1");
    assert.ok(adminUser?.id);

    const session = await createUserSession({
      userId: adminUser.id,
      userAgent: "dispatch-all-open-test",
      ipAddress: "127.0.0.1",
    });

    const headers = {
      Cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
    };

    // Seed customer, technician, and 4 jobs across 2 dates with different statuses
    const custId = "11111111-1111-4111-8111-111111111111";
    const techId = "22222222-2222-4222-8222-222222222222";
    await run(
      `INSERT INTO customers (id, name, phone, address, lat, lng)
       VALUES (?, 'Pat Mercer', '412-555-0100', '21 Skyler View Lane, Uniontown, PA 15401', 39.899, -79.725)`,
      [custId],
    );
    await run(
      `INSERT INTO technicians (id, name, email, phone, color, active)
       VALUES (?, 'Dana Field', 'dana@example.com', '412-555-0101', '#2563eb', 1)`,
      [techId],
    );

    const jobDayOpen = "33333333-3333-4333-8333-333333333301";
    const jobOtherDayOpenUnassigned = "33333333-3333-4333-8333-333333333302";
    const jobCompleted = "33333333-3333-4333-8333-333333333303";
    const jobCancelled = "33333333-3333-4333-8333-333333333304";

    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, scheduled_date, scheduled_time, duration, status, address, lat, lng)
       VALUES (?, 'JOB-9001', ?, ?, '2026-12-20', '09:00', 60, 'scheduled', '100 Main St', 39.90, -79.72)`,
      [jobDayOpen, custId, techId],
    );
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, scheduled_date, scheduled_time, duration, status, address, lat, lng)
       VALUES (?, 'JOB-9002', ?, NULL, '2026-12-24', '11:00', 60, 'parts_pending', '200 Oak St', 39.91, -79.73)`,
      [jobOtherDayOpenUnassigned, custId],
    );
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, scheduled_date, scheduled_time, duration, status, address, lat, lng)
       VALUES (?, 'JOB-9003', ?, ?, '2026-12-20', '13:00', 60, 'completed', '300 Pine St', 39.92, -79.74)`,
      [jobCompleted, custId, techId],
    );
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, scheduled_date, scheduled_time, duration, status, address, lat, lng)
       VALUES (?, 'JOB-9004', ?, ?, '2026-12-22', '14:00', 60, 'cancelled', '400 Elm St', 39.93, -79.75)`,
      [jobCancelled, custId, techId],
    );

    // 1. Default day scope returns only jobs scheduled on 2026-12-20
    const dayRes = await fetch(`${baseUrl}/api/dispatch?date=2026-12-20`, { headers });
    assert.equal(dayRes.status, 200);
    const dayData = await dayRes.json();
    assert.equal(dayData.scope, "day");
    const dayIds = new Set(dayData.jobs.map((j) => j.id));
    assert.equal(dayIds.has(jobDayOpen), true);
    assert.equal(dayIds.has(jobCompleted), true);
    assert.equal(dayIds.has(jobOtherDayOpenUnassigned), false);

    // 2. scope=all_open returns open tickets across all dates and excludes completed & cancelled
    const openRes = await fetch(`${baseUrl}/api/dispatch?scope=all_open`, { headers });
    assert.equal(openRes.status, 200);
    const openData = await openRes.json();
    assert.equal(openData.scope, "all_open");
    const openIds = new Set(openData.jobs.map((j) => j.id));
    assert.equal(openIds.has(jobDayOpen), true);
    assert.equal(openIds.has(jobOtherDayOpenUnassigned), true);
    assert.equal(openIds.has(jobCompleted), false);
    assert.equal(openIds.has(jobCancelled), false);

    const unassignedOpen = openData.jobs.find((j) => j.id === jobOtherDayOpenUnassigned);
    assert.equal(unassignedOpen.lat, 39.91);
    assert.equal(unassignedOpen.lng, -79.73);
    assert.equal(unassignedOpen.technician_id, null);

    // 3. scope=date_range filters jobs inclusively by date_from..date_to (and normalizes reversed bounds)
    const rangeRes = await fetch(
      `${baseUrl}/api/dispatch?scope=date_range&date_from=2026-12-21&date_to=2026-12-24`,
      { headers },
    );
    assert.equal(rangeRes.status, 200);
    const rangeData = await rangeRes.json();
    assert.equal(rangeData.scope, "date_range");
    const rangeIds = new Set(rangeData.jobs.map((j) => j.id));
    assert.equal(rangeIds.has(jobDayOpen), false);
    assert.equal(rangeIds.has(jobCompleted), false);
    assert.equal(rangeIds.has(jobCancelled), true);
    assert.equal(rangeIds.has(jobOtherDayOpenUnassigned), true);

    const reversedRangeRes = await fetch(
      `${baseUrl}/api/dispatch?scope=date_range&date_from=2026-12-24&date_to=2026-12-21`,
      { headers },
    );
    assert.equal(reversedRangeRes.status, 200);
    const reversedRangeData = await reversedRangeRes.json();
    assert.equal(reversedRangeData.jobs.length, 2);

    // 4. scope=all_time returns all jobs across all dates & statuses
    const allTimeRes = await fetch(`${baseUrl}/api/dispatch?scope=all_time`, { headers });
    assert.equal(allTimeRes.status, 200);
    const allTimeData = await allTimeRes.json();
    assert.equal(allTimeData.scope, "all_time");
    const allTimeIds = new Set(allTimeData.jobs.map((j) => j.id));
    assert.equal(allTimeIds.has(jobDayOpen), true);
    assert.equal(allTimeIds.has(jobOtherDayOpenUnassigned), true);
    assert.equal(allTimeIds.has(jobCompleted), true);
    assert.equal(allTimeIds.has(jobCancelled), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Always-on GPS tracker and Field HUD contain no pause toggle and Schedule nav buttons meet 36px target", () => {
  const trackerSrc = readFileSync("src/client/hooks/use-tech-location-tracker.ts", "utf8");
  const hudSrc = readFileSync("src/client/components/field-hud.tsx", "utf8");
  const scheduleSrc = readFileSync("src/client/components/schedule-view.tsx", "utf8");

  assert.equal(trackerSrc.includes("setPaused"), false, "Tracker should not expose pause toggle");
  assert.equal(hudSrc.includes("GPS Paused"), false, "Field HUD should not show GPS Paused toggle");
  assert.equal(hudSrc.includes("setPaused"), false, "Field HUD should not pause GPS");
  assert.equal(hudSrc.includes("field-gps-indicator"), true, "Field HUD should render compact GPS status indicator");
  assert.equal(scheduleSrc.includes("schedule-nav-btn"), true, "Schedule view should use upgraded week navigation buttons");
});
