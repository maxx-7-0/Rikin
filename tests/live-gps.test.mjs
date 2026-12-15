import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { WebSocket } from "ws";

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    let settled = false;
    ws.on("message", (raw) => {
      try {
        const parsed = JSON.parse(String(raw));
        messages.push(parsed);
        if (!settled && parsed.type === "connected") {
          settled = true;
          resolve({ ws, messages });
        }
      } catch {
        // ignore non-json
      }
    });
    ws.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("WebSocket connect timeout"));
      }
    }, 5000);
  });
}

test("live technician GPS reporting, RBAC toggles, 24h pruning, WebSocket gating, and Customer Portal isolation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofs-live-gps-"));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(dir, "test-ofs.db");

  const { initDB, openLocalDatabase, run, get, query } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { attachRealtimeWebSocket } = await import("../src/server/lib/realtime-hub.ts");
  const { ensureAuthRbacSchema, createUserSession } = await import("../src/server/lib/auth-store.ts");
  const { ensureLiveGpsSchema } = await import("../src/server/fsm-live-gps.ts");
  const { getOrCreatePortalToken } = await import("../src/server/fsm-suite.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();
  await ensureLiveGpsSchema();

  const server = http.createServer(getRequestListener(app.fetch));
  attachRealtimeWebSocket(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseHttp = `http://127.0.0.1:${addr.port}`;
  const baseWs = `ws://127.0.0.1:${addr.port}/api/ws`;

  // Run full app migration chain once via /api/health
  await fetch(`${baseHttp}/api/health`);

  try {
    // Seed 2 technicians, 1 customer, 1 job for today
    const tech1 = await get(
      "INSERT INTO technicians (name, email, phone, color, active) VALUES ('GPS Tech One', 't1@example.com', '555-0101', '#2563eb', 1) RETURNING id",
    );
    const tech2 = await get(
      "INSERT INTO technicians (name, email, phone, color, active) VALUES ('GPS Tech Two', 't2@example.com', '555-0102', '#16a34a', 1) RETURNING id",
    );
    const customer = await get(
      "INSERT INTO customers (name, email, phone, address) VALUES ('Acme HVAC', 'acme@example.com', '555-0200', '100 Main St') RETURNING id",
    );
    const today = new Date().toISOString().split("T")[0];
    const job = await get(
      "INSERT INTO jobs (identifier, customer_id, technician_id, status, scheduled_date, scheduled_time, duration) VALUES ('JOB-9901', ?, ?, 'en_route', ?, '09:00', 60) RETURNING id",
      [customer.id, tech1.id, today],
    );

    const portalToken = await getOrCreatePortalToken(customer.id, job.id);

    // Look up seeded Admin, Dispatcher, and Technician roles
    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin'");
    const dispatcherRole = await get("SELECT id FROM roles WHERE lower(name) = 'dispatcher'");
    const technicianRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician'");
    assert.ok(adminRole && dispatcherRole && technicianRole);

    const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
    assert.ok(adminUser);

    const dispUser = await get(
      `INSERT INTO users (username, display_name, role_id, password_hash, is_active, must_change_password)
       VALUES ('disp.gps', 'Dispatcher GPS', ?, 'hash', 1, 0) RETURNING id`,
      [dispatcherRole.id],
    );
    const techUser = await get(
      `INSERT INTO users (username, display_name, role_id, technician_id, password_hash, is_active, must_change_password)
       VALUES ('tech.gps', 'Tech GPS', ?, ?, 'hash', 1, 0) RETURNING id`,
      [technicianRole.id, tech1.id],
    );

    const adminSess = await createUserSession({ userId: adminUser.id, ipAddress: "127.0.0.1", userAgent: "test" });
    const dispSess = await createUserSession({ userId: dispUser.id, ipAddress: "127.0.0.1", userAgent: "test" });
    const techSess = await createUserSession({ userId: techUser.id, ipAddress: "127.0.0.1", userAgent: "test" });

    const req = async (path, { method = "GET", token, body } = {}) => {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(`${baseHttp}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json };
    };

    // 1. Invalid coordinates rejected (400)
    const badCoord = await req("/api/technicians/location", {
      method: "POST",
      token: techSess.rawToken,
      body: { lat: 120, lng: -97.74 },
    });
    assert.equal(badCoord.status, 400);

    // 2. Technician cannot spoof another technician's ID (403)
    const spoofRes = await req("/api/technicians/location", {
      method: "POST",
      token: techSess.rawToken,
      body: { technician_id: tech2.id, lat: 30.27, lng: -97.74 },
    });
    assert.equal(spoofRes.status, 403);

    // 3. Technician cannot read dispatch live locations (403)
    const techRead = await req("/api/technicians/locations", { token: techSess.rawToken });
    assert.equal(techRead.status, 403);

    // 4. Connect Admin, Dispatcher, and Customer Portal WebSockets
    const adminWsConn = await connectWs(`${baseWs}?token=${encodeURIComponent(adminSess.rawToken)}`);
    const dispWsConn = await connectWs(`${baseWs}?token=${encodeURIComponent(dispSess.rawToken)}`);
    const portalWsConn = await connectWs(`${baseWs}?portal_token=${encodeURIComponent(portalToken)}`);

    try {
      // 5. Technician reports own live GPS location -> 200 & broadcasts to Admin + Dispatcher, NOT Portal
      const okPost = await req("/api/technicians/location", {
        method: "POST",
        token: techSess.rawToken,
        body: { lat: 30.2672, lng: -97.7431, accuracy_m: 12, heading: 90, speed_mps: 11.2 },
      });
      assert.equal(okPost.status, 200);
      assert.equal(okPost.json.technician_id, tech1.id);
      assert.equal(okPost.json.stored_breadcrumb, true);

      await new Promise((r) => setTimeout(r, 150));

      assert.ok(adminWsConn.messages.some((m) => m.type === "technician:location" && m.location?.technician_id === tech1.id));
      assert.ok(dispWsConn.messages.some((m) => m.type === "technician:location" && m.location?.technician_id === tech1.id));
      assert.equal(
        portalWsConn.messages.some((m) => m.type === "technician:location"),
        false,
        "Customer portal WS must never receive technician GPS coordinates",
      );

      // 6. Dispatcher can view live locations & 24h breadcrumbs
      const dispLocs = await req("/api/technicians/locations", { token: dispSess.rawToken });
      assert.equal(dispLocs.status, 200);
      const t1 = dispLocs.json.technicians.find((t) => t.id === tech1.id);
      assert.equal(t1.last_lat, 30.2672);
      assert.equal(t1.last_lng, -97.7431);

      const dispTrail = await req(`/api/technicians/${tech1.id}/locations?hours=24`, { token: dispSess.rawToken });
      assert.equal(dispTrail.status, 200);
      assert.equal(dispTrail.json.breadcrumbs.length, 1);

      const dispDispatch = await req(`/api/dispatch?date=${today}`, { token: dispSess.rawToken });
      assert.equal(dispDispatch.status, 200);
      assert.equal(dispDispatch.json.can_view_live_location, true);
      assert.equal(dispDispatch.json.technicians.find((t) => t.id === tech1.id).last_lat, 30.2672);

      // 7. Customer Portal endpoint must NEVER expose technician GPS coordinates
      const portalRes = await req(`/api/portal/${portalToken}`);
      assert.equal(portalRes.status, 200);
      const portalJsonStr = JSON.stringify(portalRes.json);
      assert.equal(portalJsonStr.includes("30.2672"), false);
      assert.equal(portalJsonStr.includes("last_lat"), false);

      // 8. Admin toggles OFF `action.dispatch.view_live_location` on Dispatcher role -> immediate REST + WS revocation
      await run(
        `INSERT INTO role_permissions (role_id, permission_key, enabled)
         VALUES (?, 'action.dispatch.view_live_location', 0)
         ON CONFLICT(role_id, permission_key) DO UPDATE SET enabled = 0`,
        [dispatcherRole.id],
      );

      const revokedLocs = await req("/api/technicians/locations", { token: dispSess.rawToken });
      assert.equal(revokedLocs.status, 403);

      const revokedTrail = await req(`/api/technicians/${tech1.id}/locations?hours=24`, { token: dispSess.rawToken });
      assert.equal(revokedTrail.status, 403);

      const revokedDispatch = await req(`/api/dispatch?date=${today}`, { token: dispSess.rawToken });
      assert.equal(revokedDispatch.status, 200);
      assert.equal(revokedDispatch.json.can_view_live_location, false);
      assert.equal(revokedDispatch.json.technicians.find((t) => t.id === tech1.id).last_lat, undefined);

      // Next GPS update must go to Admin WS ONLY, NOT Dispatcher WS
      const adminCountBefore = adminWsConn.messages.filter((m) => m.type === "technician:location").length;
      const dispCountBefore = dispWsConn.messages.filter((m) => m.type === "technician:location").length;

      const okPost2 = await req("/api/technicians/location", {
        method: "POST",
        token: techSess.rawToken,
        body: { lat: 30.275, lng: -97.75 },
      });
      assert.equal(okPost2.status, 200);
      assert.equal(okPost2.json.stored_breadcrumb, true);

      await new Promise((r) => setTimeout(r, 150));

      const adminCountAfter = adminWsConn.messages.filter((m) => m.type === "technician:location").length;
      const dispCountAfter = dispWsConn.messages.filter((m) => m.type === "technician:location").length;
      assert.equal(adminCountAfter, adminCountBefore + 1);
      assert.equal(dispCountAfter, dispCountBefore, "Revoked dispatcher WS must not receive live GPS pings");

      // 9. Stale breadcrumbs older than 24h are pruned
      await run(
        `INSERT INTO technician_location_history (technician_id, lat, lng, captured_at)
         VALUES (?, 29.0, -98.0, datetime('now', '-26 hours'))`,
        [tech1.id],
      );
      const adminTrail = await req(`/api/technicians/${tech1.id}/locations?hours=24`, { token: adminSess.rawToken });
      assert.equal(adminTrail.status, 200);
      assert.equal(adminTrail.json.breadcrumbs.length, 2);
      const remainingRows = await query("SELECT lat FROM technician_location_history WHERE technician_id = ?", [tech1.id]);
      assert.equal(remainingRows.every((r) => r.lat !== 29.0), true);
    } finally {
      adminWsConn.ws.close();
      dispWsConn.ws.close();
      portalWsConn.ws.close();
    }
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
