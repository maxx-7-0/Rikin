import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

test("Sidebar and branding rename Technicians nav item to Team & Fleet while preserving route and sub-tabs", () => {
  const sidebarSrc = readFileSync(new URL("../src/client/components/sidebar.tsx", import.meta.url), "utf8");
  assert.match(
    sidebarSrc,
    /view:\s*"technicians",\s*path:\s*"\/technicians",\s*label:\s*"Team & Fleet"/,
    "Sidebar nav item must be labeled 'Team & Fleet' while keeping view 'technicians' and path '/technicians'",
  );

  const brandingSrc = readFileSync(new URL("../src/client/branding.ts", import.meta.url), "utf8");
  assert.match(brandingSrc, /technicians:\s*"Team & Fleet"/);

  const techListSrc = readFileSync(new URL("../src/client/components/technician-list.tsx", import.meta.url), "utf8");
  assert.ok(techListSrc.includes("<h1>Team &amp; Fleet</h1>"), "Page heading should be Team & Fleet");
  assert.ok(techListSrc.includes("<span>Technicians</span>"), "First sub-tab should stay named Technicians");
  assert.ok(techListSrc.includes("<span>Vans</span>"), "Second sub-tab should be Vans");
  assert.ok(techListSrc.includes("<span>Warehouses</span>"), "Third sub-tab should be Warehouses");
  assert.ok(techListSrc.includes('hasPermission("action.fleet.manage_technicians")'));
  assert.ok(techListSrc.includes('hasPermission("action.fleet.manage_vans")'));
  assert.ok(techListSrc.includes('hasPermission("action.fleet.manage_warehouses")'));

  const fleetTabsSrc = readFileSync(new URL("../src/client/components/fleet-locations-tabs.tsx", import.meta.url), "utf8");
  assert.ok(fleetTabsSrc.includes("/api/inventory/locations"), "Team & Fleet must manage van and warehouse creation");
  assert.ok(!techListSrc.includes("Materials &amp; Vans"), "Team & Fleet subtitle should use Inventory copy");
  assert.ok(!fleetTabsSrc.includes("Materials &amp; Vans"), "Team & Fleet stock link should use Inventory copy");

  const materialListSrc = readFileSync(new URL("../src/client/components/material-list.tsx", import.meta.url), "utf8");
  assert.ok(!materialListSrc.includes("Add Van / Warehouse"), "Inventory must not render redundant Add Van / Warehouse button");
  assert.ok(!materialListSrc.includes("Add Warehouse or Service Van"), "Inventory must not render redundant Add Location modal");
});

test("Team & Fleet unified Vans & Warehouses API and granular RBAC permissions (Admin default, non-Admin default deny, per-section grants, user override, no Admin PIN required)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-team-fleet-"));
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
    // Trigger startup migrations
    await fetch(`${baseUrl}/api/auth/me`);

    const adminUser = await get("SELECT id FROM users WHERE lower(username) = 'admin' LIMIT 1");
    assert.ok(adminUser?.id);

    // Intentionally DO NOT set admin_unlocked_until — verifying Admin works without Admin PIN step-up!
    const adminSession = await createUserSession({
      userId: adminUser.id,
      userAgent: "team-fleet-test-admin",
      ipAddress: "127.0.0.1",
    });
    const adminHeaders = {
      Cookie: `${SESSION_COOKIE_NAME}=${adminSession.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
    };

    // Create Dispatcher, Warehouse, and Technician users to verify granular RBAC defaults
    const dispatcherRole = await get("SELECT id FROM roles WHERE lower(name) = 'dispatcher' LIMIT 1");
    const warehouseRole = await get("SELECT id FROM roles WHERE lower(name) = 'warehouse' LIMIT 1");
    const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician' LIMIT 1");
    assert.ok(dispatcherRole?.id);
    assert.ok(warehouseRole?.id);
    assert.ok(techRole?.id);

    const dispUserRow = await get(
      `INSERT INTO users (username, display_name, password_hash, role_id, is_active)
       VALUES ('fleet_disp', 'Fleet Dispatcher', 'hash', ?, 1) RETURNING id`,
      [dispatcherRole.id],
    );
    const dispSession = await createUserSession({
      userId: dispUserRow.id,
      userAgent: "team-fleet-test-dispatcher",
      ipAddress: "127.0.0.1",
    });
    const dispatcherHeaders = {
      Cookie: `${SESSION_COOKIE_NAME}=${dispSession.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
    };

    const whUserRow = await get(
      `INSERT INTO users (username, display_name, password_hash, role_id, is_active)
       VALUES ('fleet_wh', 'Warehouse Lead', 'hash', ?, 1) RETURNING id`,
      [warehouseRole.id],
    );
    const whSession = await createUserSession({
      userId: whUserRow.id,
      userAgent: "team-fleet-test-wh",
      ipAddress: "127.0.0.1",
    });
    const warehouseHeaders = {
      Cookie: `${SESSION_COOKIE_NAME}=${whSession.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
    };

    const techUserRow = await get(
      `INSERT INTO users (username, display_name, password_hash, role_id, is_active)
       VALUES ('fleet_tech', 'Field Tech', 'hash', ?, 1) RETURNING id`,
      [techRole.id],
    );
    const techSession = await createUserSession({
      userId: techUserRow.id,
      userAgent: "team-fleet-test-tech",
      ipAddress: "127.0.0.1",
    });
    const techHeaders = {
      Cookie: `${SESSION_COOKIE_NAME}=${techSession.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
    };

    // 1. Admin has all 3 fleet permissions ON by default and needs NO Admin PIN step-up
    const adminMe = await (await fetch(`${baseUrl}/api/auth/me`, { headers: adminHeaders })).json();
    assert.equal(adminMe.user.effectivePermissions["action.fleet.manage_technicians"], true);
    assert.equal(adminMe.user.effectivePermissions["action.fleet.manage_vans"], true);
    assert.equal(adminMe.user.effectivePermissions["action.fleet.manage_warehouses"], true);
    assert.equal(adminMe.user.adminUnlocked, false, "Admin PIN is NOT unlocked");

    const t1Res = await fetch(`${baseUrl}/api/technicians`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Alex Rivera", email: "alex@example.com", phone: "555-0101", color: "#2563eb" }),
    });
    assert.equal(t1Res.status, 201, "Admin can add technician without Admin PIN");
    const tech1 = await t1Res.json();

    const t2Res = await fetch(`${baseUrl}/api/technicians`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Jordan Kim", email: "jordan@example.com", phone: "555-0102", color: "#059669" }),
    });
    assert.equal(t2Res.status, 201);
    const tech2 = await t2Res.json();

    // 2. Non-Admin roles (Dispatcher, Warehouse, Technician) have all 3 permissions OFF by default -> 403
    for (const [roleLabel, headers] of [
      ["Dispatcher", dispatcherHeaders],
      ["Warehouse", warehouseHeaders],
      ["Technician", techHeaders],
    ]) {
      const me = await (await fetch(`${baseUrl}/api/auth/me`, { headers })).json();
      assert.equal(me.user.effectivePermissions["action.fleet.manage_technicians"], false, `${roleLabel} manage_technicians default off`);
      assert.equal(me.user.effectivePermissions["action.fleet.manage_vans"], false, `${roleLabel} manage_vans default off`);
      assert.equal(me.user.effectivePermissions["action.fleet.manage_warehouses"], false, `${roleLabel} manage_warehouses default off`);

      const denyTech = await fetch(`${baseUrl}/api/technicians`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Unauthorized Tech" }),
      });
      assert.equal(denyTech.status, 403, `${roleLabel} denied creating tech by default`);

      const denyVan = await fetch(`${baseUrl}/api/inventory/locations`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Unauthorized Van", type: "van" }),
      });
      assert.equal(denyVan.status, 403, `${roleLabel} denied creating van by default`);

      const denyWh = await fetch(`${baseUrl}/api/inventory/locations`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Unauthorized Warehouse", type: "warehouse" }),
      });
      assert.equal(denyWh.status, 403, `${roleLabel} denied creating warehouse by default`);
    }

    // 3. Admin creates Warehouses & Vans cleanly without Admin PIN
    const whRes = await fetch(`${baseUrl}/api/inventory/locations`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "North Metro Depot",
        type: "warehouse",
        address: "420 Industrial Pkwy, Austin, TX 78701",
        notes: "Dock B receiving",
      }),
    });
    assert.equal(whRes.status, 201);
    const wh1 = await whRes.json();
    assert.equal(wh1.type, "warehouse");
    assert.equal(wh1.address, "420 Industrial Pkwy, Austin, TX 78701");

    const wh2Res = await fetch(`${baseUrl}/api/inventory/locations`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "South Overflow Hub",
        type: "warehouse",
        address: "900 South Congress, Austin, TX 78704",
      }),
    });
    assert.equal(wh2Res.status, 201);
    const wh2 = await wh2Res.json();

    const vanARes = await fetch(`${baseUrl}/api/inventory/locations`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "Van 101",
        type: "van",
        warehouse_id: wh1.id,
        technician_id: tech1.id,
        notes: "Sprinter 2500",
      }),
    });
    assert.equal(vanARes.status, 201);
    const vanA = await vanARes.json();
    assert.equal(vanA.warehouse_id, wh1.id);
    assert.equal(vanA.warehouse_name, "North Metro Depot");
    assert.equal(vanA.technician_id, tech1.id);

    const vanBRes = await fetch(`${baseUrl}/api/inventory/locations`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "Van 102",
        type: "van",
        warehouse_id: wh2.id,
      }),
    });
    assert.equal(vanBRes.status, 201);
    const vanB = await vanBRes.json();

    // 4. Granular role toggle test:
    //    Enable ONLY `action.fleet.manage_vans` on Dispatcher -> can edit Van B, STILL gets 403 on Warehouse & Technician!
    await run(
      "UPDATE role_permissions SET enabled = 1 WHERE role_id = ? AND permission_key = 'action.fleet.manage_vans'",
      [dispatcherRole.id],
    );

    const dispStillDeniedWhEdit = await fetch(`${baseUrl}/api/inventory/locations/${wh1.id}`, {
      method: "PUT",
      headers: dispatcherHeaders,
      body: JSON.stringify({ name: "Hijacked Depot" }),
    });
    assert.equal(dispStillDeniedWhEdit.status, 403, "Manage Vans must NOT grant warehouse edit access");

    const dispStillDeniedTechEdit = await fetch(`${baseUrl}/api/technicians/${tech2.id}`, {
      method: "PUT",
      headers: dispatcherHeaders,
      body: JSON.stringify({ warehouse_id: wh2.id }),
    });
    assert.equal(dispStillDeniedTechEdit.status, 403, "Manage Vans must NOT grant technician edit access");

    // Dispatcher WITH Manage Vans performs 1:1 van swap on Van B -> auto-unassigns Van A
    const swapRes = await fetch(`${baseUrl}/api/inventory/locations/${vanB.id}`, {
      method: "PUT",
      headers: dispatcherHeaders,
      body: JSON.stringify({ technician_id: tech1.id }),
    });
    assert.equal(swapRes.status, 200);

    // Enable ONLY `action.fleet.manage_warehouses` on Warehouse role -> can edit wh2, STILL gets 403 on Van A
    await run(
      "UPDATE role_permissions SET enabled = 1 WHERE role_id = ? AND permission_key = 'action.fleet.manage_warehouses'",
      [warehouseRole.id],
    );
    const whLeadEditsWh = await fetch(`${baseUrl}/api/inventory/locations/${wh2.id}`, {
      method: "PUT",
      headers: warehouseHeaders,
      body: JSON.stringify({ notes: "Updated by warehouse lead" }),
    });
    assert.equal(whLeadEditsWh.status, 200);

    const whLeadDeniedVan = await fetch(`${baseUrl}/api/inventory/locations/${vanA.id}`, {
      method: "PUT",
      headers: warehouseHeaders,
      body: JSON.stringify({ notes: "Should be blocked" }),
    });
    assert.equal(whLeadDeniedVan.status, 403, "Manage Warehouses must NOT grant van edit access");

    // Enable `action.fleet.manage_technicians` on Dispatcher -> can edit Tech 2 without Admin PIN
    await run(
      "UPDATE role_permissions SET enabled = 1 WHERE role_id = ? AND permission_key = 'action.fleet.manage_technicians'",
      [dispatcherRole.id],
    );
    const tech2FallbackRes = await fetch(`${baseUrl}/api/technicians/${tech2.id}`, {
      method: "PUT",
      headers: dispatcherHeaders,
      body: JSON.stringify({ warehouse_id: wh2.id }),
    });
    assert.equal(tech2FallbackRes.status, 200);

    // Per-user override OFF revokes Dispatcher's `action.fleet.manage_vans` cleanly
    await run(
      "INSERT OR REPLACE INTO user_permissions (user_id, permission_key, enabled) VALUES (?, 'action.fleet.manage_vans', 0)",
      [dispUserRow.id],
    );
    const revokedVanEdit = await fetch(`${baseUrl}/api/inventory/locations/${vanB.id}`, {
      method: "PUT",
      headers: dispatcherHeaders,
      body: JSON.stringify({ notes: "Should fail after user override OFF" }),
    });
    assert.equal(revokedVanEdit.status, 403, "Per-user override OFF must revoke van management");

    // 5. Verify immediate sync in Materials & Vans (/api/inventory/stock)
    const stockRes = await fetch(`${baseUrl}/api/inventory/stock`, { headers: adminHeaders });
    assert.equal(stockRes.status, 200);
    const stockData = await stockRes.json();
    assert.ok(stockData.locations.some((l) => l.id === wh1.id && l.address === "420 Industrial Pkwy, Austin, TX 78701"));
    assert.ok(stockData.locations.some((l) => l.id === vanA.id && l.warehouse_id === wh1.id));
    assert.ok(stockData.locations.some((l) => l.id === vanB.id && l.warehouse_id === wh2.id));

    // 6. Verify 1:1 van swap result + resolved home warehouses
    const locsAfterSwapRes = await fetch(`${baseUrl}/api/inventory/locations?include_inactive=1`, {
      headers: adminHeaders,
    });
    const locsAfterSwap = (await locsAfterSwapRes.json()).locations;
    const vanAAfter = locsAfterSwap.find((l) => l.id === vanA.id);
    const vanBAfter = locsAfterSwap.find((l) => l.id === vanB.id);
    assert.equal(vanAAfter.technician_id, null, "Previous van must be automatically unassigned on swap");
    assert.equal(vanBAfter.technician_id, tech1.id, "New van must be assigned to technician");

    const techsAfterSwap = (await (await fetch(`${baseUrl}/api/technicians`, { headers: adminHeaders })).json()).technicians;
    const t1AfterSwap = techsAfterSwap.find((t) => t.id === tech1.id);
    const t2AfterSwap = techsAfterSwap.find((t) => t.id === tech2.id);
    assert.equal(t1AfterSwap.assigned_van_id, vanB.id);
    assert.equal(t1AfterSwap.home_warehouse_id, wh2.id);
    assert.equal(t1AfterSwap.home_warehouse_source, "van");
    assert.equal(t2AfterSwap.home_warehouse_id, wh2.id);
    assert.equal(t2AfterSwap.home_warehouse_source, "direct");

    const wh2Enriched = locsAfterSwap.find((l) => l.id === wh2.id);
    assert.equal(wh2Enriched.van_count, 1);
    assert.equal(wh2Enriched.technician_count, 2);

    // 7. Safe Deletion Rules:
    const mat = await get("SELECT id FROM materials LIMIT 1");
    let matId = mat?.id;
    if (!matId) {
      const insertedMat = await get(
        "INSERT INTO materials (name, sku, unit, unit_cost, in_stock) VALUES ('Capacitor 45/5', 'CAP-45', 'ea', 12.5, 5) RETURNING id",
      );
      matId = insertedMat.id;
    }
    await run(
      "INSERT OR REPLACE INTO location_stock (location_id, material_id, quantity) VALUES (?, ?, 3)",
      [vanA.id, matId],
    );

    const blockedVanDel = await fetch(`${baseUrl}/api/inventory/locations/${vanA.id}`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    assert.equal(blockedVanDel.status, 409);
    const blockedVanJson = await blockedVanDel.json();
    assert.equal(blockedVanJson.code, "LOCATION_HAS_DEPENDENCIES");
    assert.equal(blockedVanJson.dependencies.stock_total_qty, 3);

    const blockedWhDel = await fetch(`${baseUrl}/api/inventory/locations/${wh1.id}`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    assert.equal(blockedWhDel.status, 409);
    assert.equal((await blockedWhDel.json()).dependencies.linked_van_count, 1);

    // 8. Archive & Restore behavior
    const archiveRes = await fetch(`${baseUrl}/api/inventory/locations/${vanB.id}`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ active: 0 }),
    });
    assert.equal(archiveRes.status, 200);
    assert.equal((await archiveRes.json()).active, 0);

    const defaultLocs = (await (await fetch(`${baseUrl}/api/inventory/locations`, { headers: adminHeaders })).json()).locations;
    assert.equal(defaultLocs.some((l) => l.id === vanB.id), false);

    const restoreRes = await fetch(`${baseUrl}/api/inventory/locations/${vanB.id}`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ active: 1 }),
    });
    assert.equal(restoreRes.status, 200);

    // 9. Clean hard delete succeeds for permitted user (and Admin deletes temp tech without Admin PIN)
    const emptyVanRes = await fetch(`${baseUrl}/api/inventory/locations`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Spare Empty Van", type: "van" }),
    });
    const emptyVan = await emptyVanRes.json();
    const cleanDeleteRes = await fetch(`${baseUrl}/api/inventory/locations/${emptyVan.id}`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    assert.equal(cleanDeleteRes.status, 200);

    const deleteTechRes = await fetch(`${baseUrl}/api/technicians/${tech2.id}`, {
      method: "DELETE",
      headers: dispatcherHeaders,
    });
    assert.equal(deleteTechRes.status, 200, "Dispatcher with Manage Technicians toggled ON can remove tech without Admin PIN");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
