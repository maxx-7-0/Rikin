import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FORBIDDEN_COST_KEYS = new Set([
  "unit_cost",
  "unit_cost_snapshot",
  "cost",
  "wholesale_cost",
  "wholesale_price",
  "markup_pct",
  "margin_pct",
  "margin_amount",
  "total_cost",
  "vendor_unit_cost",
  "vendor_bill_total",
]);

function assertNoCostKeys(obj, path = "root") {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => assertNoCostKeys(item, `${path}[${idx}]`));
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    assert.ok(!FORBIDDEN_COST_KEYS.has(k), `Forbidden wholesale cost key "${k}" leaked at ${path}.${k}`);
    if (v && typeof v === "object") {
      assertNoCostKeys(v, `${path}.${k}`);
    }
  }
}

function isoDaysFromNow(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ════════════════════════════════════════════════════════════════════
// Test 1: Safeguard #2 — Safe SQLite CHECK Constraint Table Rebuilds
// ════════════════════════════════════════════════════════════════════

test("Safeguard #2: Legacy part_units and parts_orders CHECK rebuilds preserve FKs and rows safely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-rebuild-safe-"));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(dir, "legacy.db");

  const { closeLocalDatabase, openLocalDatabase, initDB, get, run, getRawDatabase } = await import(
    "../src/server/db.ts"
  );
  const { ensurePartUnitsSchema } = await import("../src/server/fsm-part-units.ts");
  const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
  const { ensureTicketWorkflowSchema } = await import("../src/server/routes/ticket-workflows.ts");

  try {
    const db = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(db);
    await ensureSuiteMigrations();

    // Seed base customer, job, material, location
    const custId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const matId = crypto.randomUUID();
    const locId = crypto.randomUUID();
    await run("INSERT INTO customers (id, name, phone) VALUES (?, 'Legacy Bakery', '555-0100')", [custId]);
    await run(
      "INSERT INTO jobs (id, identifier, customer_id, status, price) VALUES (?, 'JOB-LEG1', ?, 'in_progress', 100)",
      [jobId, custId],
    );
    await run("INSERT INTO materials (id, name, part_number, sku, unit, in_stock) VALUES (?, 'Valve', '0042-V', '0042-V', 'ea', 1)", [matId]);
    await run("INSERT INTO locations (id, name, type, active) VALUES (?, 'Main Warehouse', 'warehouse', 1)", [locId]);

    // Simulate pre-upgrade legacy DDL lacking 'in_transit' on part_units & lacking 'partially_received'/'fulfilled_from_stock' on parts_orders
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("DROP TABLE IF EXISTS part_unit_events");
    db.exec("DROP TABLE IF EXISTS part_units");
    db.exec("DROP TABLE IF EXISTS parts_orders");
    db.exec(`
      CREATE TABLE part_units (
        id TEXT PRIMARY KEY NOT NULL,
        unit_code TEXT NOT NULL UNIQUE,
        material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
        part_number TEXT NOT NULL DEFAULT '',
        distributor_name TEXT NOT NULL DEFAULT '',
        distributor_invoice_number TEXT NOT NULL DEFAULT '',
        unit_cost REAL NOT NULL DEFAULT 0,
        quantity REAL NOT NULL DEFAULT 1,
        location_id TEXT REFERENCES locations(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'in_stock' CHECK(status IN ('in_stock','with_tech','used_on_job','returned_to_stock','rma_pending','rma_shipped','rma_credited','scrapped')),
        current_box_id TEXT,
        job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
        received_at TEXT NOT NULL DEFAULT (datetime('now')),
        rma_number TEXT NOT NULL DEFAULT '',
        rma_reason TEXT NOT NULL DEFAULT '',
        rma_credit_amount REAL NOT NULL DEFAULT 0,
        rma_requested_at TEXT,
        rma_credited_at TEXT,
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE part_unit_events (
        id TEXT PRIMARY KEY NOT NULL,
        part_unit_id TEXT NOT NULL REFERENCES part_units(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        actor_name TEXT NOT NULL DEFAULT '',
        location_id TEXT,
        box_id TEXT,
        job_id TEXT,
        summary TEXT NOT NULL DEFAULT '',
        details TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE parts_orders (
        id TEXT PRIMARY KEY NOT NULL,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        material_id TEXT REFERENCES materials(id) ON DELETE SET NULL,
        part_name TEXT NOT NULL,
        part_number TEXT NOT NULL DEFAULT '',
        quantity REAL NOT NULL DEFAULT 1,
        supplier TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','ordered','received','cancelled')),
        eta_date TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        requested_at TEXT NOT NULL DEFAULT (datetime('now')),
        ordered_at TEXT,
        received_at TEXT,
        dispatch_notified INTEGER NOT NULL DEFAULT 0
      );
    `);
    db.exec("PRAGMA foreign_keys = ON");

    const legacyUnitId = crypto.randomUUID();
    const legacyEventId = crypto.randomUUID();
    const legacyOrderId = crypto.randomUUID();
    await run(
      "INSERT INTO part_units (id, unit_code, material_id, part_number, location_id, status) VALUES (?, 'P-0001', ?, '0042-V', ?, 'in_stock')",
      [legacyUnitId, matId, locId],
    );
    await run(
      "INSERT INTO part_unit_events (id, part_unit_id, event_type, summary) VALUES (?, ?, 'received', 'Legacy row')",
      [legacyEventId, legacyUnitId],
    );
    await run(
      "INSERT INTO parts_orders (id, job_id, material_id, part_name, part_number, quantity, status) VALUES (?, ?, ?, 'Valve', '0042-V', 2, 'ordered')",
      [legacyOrderId, jobId, matId],
    );

    // Run both schema migrations
    await ensurePartUnitsSchema();
    await ensureTicketWorkflowSchema();

    // Verify PRAGMA foreign_keys was restored to ON
    const fkRow = getRawDatabase().prepare("PRAGMA foreign_keys").get();
    assert.equal(Number(fkRow.foreign_keys), 1, "PRAGMA foreign_keys must remain ON after table rebuild");

    // Verify legacy rows and FK child events survived intact
    const unitAfter = await get("SELECT id, unit_code, status FROM part_units WHERE id = ?", [legacyUnitId]);
    assert.equal(unitAfter?.unit_code, "P-0001");
    const eventAfter = await get("SELECT id FROM part_unit_events WHERE id = ?", [legacyEventId]);
    assert.equal(eventAfter?.id, legacyEventId);
    const orderAfter = await get("SELECT id, status FROM parts_orders WHERE id = ?", [legacyOrderId]);
    assert.equal(orderAfter?.id, legacyOrderId);

    // Verify new CHECK values are accepted without constraint failure
    const inTransitId = crypto.randomUUID();
    await run(
      "INSERT INTO part_units (id, unit_code, material_id, part_number, part_request_id, status) VALUES (?, 'P-0002', ?, '0042-V', ?, 'in_transit')",
      [inTransitId, matId, legacyOrderId],
    );
    await run("UPDATE parts_orders SET status = 'partially_received' WHERE id = ?", [legacyOrderId]);
    await run("UPDATE parts_orders SET status = 'fulfilled_from_stock' WHERE id = ?", [legacyOrderId]);

    const verifiedUnit = await get("SELECT status, part_request_id FROM part_units WHERE id = ?", [inTransitId]);
    assert.equal(verifiedUnit?.status, "in_transit");
    assert.equal(verifiedUnit?.part_request_id, legacyOrderId);
  } finally {
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ════════════════════════════════════════════════════════════════════
// Test 2: Full End-to-End Parts Queue <-> Serialized Inventory Bridge
// ════════════════════════════════════════════════════════════════════

test("Parts Queue <-> Serialized Inventory Automation Bridge (Pass 1A Full Coverage)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-parts-bridge-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-parts-bridge-encryption-key-256-bit";

  const { closeLocalDatabase, initDB, openLocalDatabase, get, query, run } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema, createUserSession } = await import("../src/server/lib/auth-store.ts");
  const { ensureTicketWorkflowSchema } = await import("../src/server/routes/ticket-workflows.ts");
  const { ensurePartUnitsSchema } = await import("../src/server/fsm-part-units.ts");
  const { ensurePartsBoxesSchema } = await import("../src/server/fsm-parts-boxes.ts");
  const { ensureRealtimeSchema } = await import("../src/server/lib/realtime-bus.ts");
  const { ensureInAppNotificationsSchema } = await import("../src/server/routes/in-app-notifications.ts");

  try {
    const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(sqlite);
    await ensureAuthRbacSchema();
    await ensureTicketWorkflowSchema();
    await ensurePartUnitsSchema();
    await ensurePartsBoxesSchema();
    await ensureRealtimeSchema();
    await ensureInAppNotificationsSchema();

    // Seed Main Warehouse + Van
    const whId = crypto.randomUUID();
    const tech1Id = crypto.randomUUID();
    const tech2Id = crypto.randomUUID();
    await run("INSERT INTO technicians (id, name, email, phone, color, active) VALUES (?, 'Alice Tech', 'alice@rikin.test', '555-0111', '#2563eb', 1)", [tech1Id]);
    await run("INSERT INTO technicians (id, name, email, phone, color, active) VALUES (?, 'Bob Tech', 'bob@rikin.test', '555-0222', '#16a34a', 1)", [tech2Id]);
    await run("INSERT INTO locations (id, name, type, active) VALUES (?, 'Main Warehouse', 'warehouse', 1)", [whId]);

    // Users: Admin, Dispatcher, Assigned Tech (Alice), Unassigned Tech (Bob)
    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin' LIMIT 1");
    const techRole = await get("SELECT id FROM roles WHERE lower(name) IN ('technician','tech') LIMIT 1");
    const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
    const adminSess = await createUserSession({ userId: adminUser.id });

    const aliceUserId = crypto.randomUUID();
    const bobUserId = crypto.randomUUID();
    await run(
      "INSERT INTO users (id, username, display_name, role_id, technician_id, password_hash, is_active) VALUES (?, 'alice.tech', 'Alice Tech', ?, ?, 'scrypt:test:1', 1)",
      [aliceUserId, techRole.id, tech1Id],
    );
    await run(
      "INSERT INTO users (id, username, display_name, role_id, technician_id, password_hash, is_active) VALUES (?, 'bob.tech', 'Bob Tech', ?, ?, 'scrypt:test:2', 1)",
      [bobUserId, techRole.id, tech2Id],
    );
    const aliceSess = await createUserSession({ userId: aliceUserId });
    const bobSess = await createUserSession({ userId: bobUserId });

    const reqJson = async (method, path, body, token = adminSess.rawToken, extraHeaders = {}) => {
      const headers = {
        Authorization: `Bearer ${token}`,
        ...extraHeaders,
      };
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
      return { status: res.status, headers: res.headers, json };
    };

    // Seed Customer + Jobs
    const custId = crypto.randomUUID();
    await run("INSERT INTO customers (id, name, phone, address) VALUES (?, 'Apex Kitchen', '555-0190', '42 Oak Ave')", [custId]);

    const partsPendingStatus = await get("SELECT id FROM ticket_statuses WHERE key = 'parts_ordered'");
    const partsReceivedStatus = await get("SELECT id FROM ticket_statuses WHERE key = 'parts_received'");
    assert.ok(partsPendingStatus?.id, "parts_ordered ticket status must exist");
    assert.ok(partsReceivedStatus?.id, "parts_received ticket status must be seeded");

    // Job A (Assigned to Alice, Multi-Part job: needs 2 different parts)
    const jobAId = crypto.randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, scheduled_date, status, status_id, price)
       VALUES (?, 'JOB-A100', ?, ?, ?, 'parts_pending', ?, 250)`,
      [jobAId, custId, tech1Id, isoDaysFromNow(-1), partsPendingStatus.id],
    );

    // ── 1. Mark Part Ordered -> Catalog MPN + Superseded MPN + In-Transit Slots (No Shelf Inflation!) ──
    const reqA1 = await reqJson("POST", `/api/tickets/${jobAId}/part-requests`, {
      part_name: "Thermostat Assembly",
      part_number: "0063-1200",
      quantity: 2,
      urgency: "high",
      set_ticket_parts_pending: true,
    });
    assert.equal(reqA1.status, 201);
    const orderA1Id = reqA1.json.order.id;

    const reqA2 = await reqJson("POST", `/api/tickets/${jobAId}/part-requests`, {
      part_name: "Door Gasket",
      part_number: "DG-770",
      quantity: 1,
      urgency: "normal",
      set_ticket_parts_pending: true,
    });
    assert.equal(reqA2.status, 201);
    const orderA2Id = reqA2.json.order.id;

    const markOrdA1 = await reqJson("POST", `/api/parts-orders/${orderA1Id}/mark-ordered`, {
      mpn: "0063-1200",
      superseded_part_number: "SUP-0063",
      vendor_name: "V&V Pleasant Hills",
      po_invoice_number: "INV-900",
      unit_cost: 42.5,
      expected_eta: isoDaysFromNow(3),
      tracking_number: "1Z999AA101",
    });
    assert.equal(markOrdA1.status, 200);
    assert.equal(markOrdA1.json.in_transit_units.length, 2, "Should create 2 In Transit P-xxxx unit slots");
    const matThermostatId = markOrdA1.json.order.material_id;
    assert.ok(matThermostatId, "Mark Ordered must link/create catalog material");

    const matRow = await get("SELECT part_number, alternate_mpns, in_stock FROM materials WHERE id = ?", [matThermostatId]);
    assert.equal(matRow.part_number, "0063-1200", "Leading zeros must be preserved in MPN");
    assert.ok(matRow.alternate_mpns.includes("SUP-0063"), "Superseded MPN must be stored in materials.alternate_mpns");
    assert.equal(Number(matRow.in_stock), 0, "In Transit slots must NOT inflate physical shelf stock");

    const stockRes = await reqJson("GET", "/api/inventory/stock");
    assert.equal(stockRes.status, 200);
    const thermStock = stockRes.json.items.find((m) => m.id === matThermostatId);
    assert.equal(Number(thermStock.in_stock_units), 0, "On Hand unit count must remain 0 while In Transit");
    assert.equal(Number(thermStock.in_transit_units), 2, "In Transit count must be 2");

    // ── 2. Cancellation cleanly voids unreceived In Transit slots ──
    const reqCancel1 = await reqJson("POST", `/api/tickets/${jobAId}/part-requests`, {
      part_name: "Temp Sensor",
      part_number: "TS-99",
      quantity: 2,
      set_ticket_parts_pending: false,
    });
    const orderCancel1Id = reqCancel1.json.order.id;
    const ordCancel1 = await reqJson("POST", `/api/parts-orders/${orderCancel1Id}/mark-ordered`, {
      mpn: "TS-99",
      vendor_name: "PartsTown",
      po_invoice_number: "PT-CANCEL-1",
    });
    assert.equal(ordCancel1.json.in_transit_units.length, 2);

    const cancelResp = await reqJson("POST", `/api/parts-orders/${orderCancel1Id}/cancel`, {});
    assert.equal(cancelResp.status, 200);
    assert.equal(cancelResp.json.voided_in_transit_units, 2, "Cancel endpoint must void all 2 unreceived In Transit slots");
    const leftTransit1 = await query("SELECT id FROM part_units WHERE part_request_id = ?", [orderCancel1Id]);
    assert.equal(leftTransit1.length, 0);

    // Also test legacy PUT /api/parts-orders/:id cancellation
    const reqCancel2 = await reqJson("POST", `/api/tickets/${jobAId}/part-requests`, {
      part_name: "Temp Sensor 2",
      part_number: "TS-99",
      quantity: 1,
      set_ticket_parts_pending: false,
    });
    const orderCancel2Id = reqCancel2.json.order.id;
    await reqJson("POST", `/api/parts-orders/${orderCancel2Id}/mark-ordered`, {
      mpn: "TS-99",
      vendor_name: "PartsTown",
      po_invoice_number: "PT-CANCEL-2",
    });
    const putCancel = await reqJson("PUT", `/api/parts-orders/${orderCancel2Id}`, { status: "cancelled" });
    assert.equal(putCancel.status, 200);
    const leftTransit2 = await query("SELECT id FROM part_units WHERE part_request_id = ?", [orderCancel2Id]);
    assert.equal(leftTransit2.length, 0, "PUT cancel must also void unreceived In Transit slots");

    // ── 3. Safeguard #1 + Partial Shipment + In-Place Promotion + Multi-Part Guard (1/2) ──
    // Match incoming qty 1 on INV-900 (leading zeros stripped punctuation '00631200' -> Tier 1!)
    const matchPartial1 = await reqJson("POST", "/api/inventory/match-incoming", {
      distributor_name: "V&V Pleasant Hills",
      distributor_invoice_number: "INV-900",
      lines: [{ mpn: "00631200", quantity: 1, unit_cost: 42.5 }],
    });
    assert.equal(matchPartial1.status, 200);
    assert.equal(matchPartial1.json.lines[0].match_tier, 1, "Exact Invoice # + leading-zero MPN must hit Tier 1");
    assert.equal(
      matchPartial1.json.lines[0].duplicate_warning,
      false,
      "Safeguard #1: In Transit slots on INV-900 must NEVER trigger false duplicate warning",
    );

    // Confirm qty 1 -> promotes 1st In Transit unit in-place, leaves 2nd In Transit, status -> partially_received
    const confirm1 = await reqJson("POST", "/api/inventory/confirm-incoming", {
      distributor_name: "V&V Pleasant Hills",
      distributor_invoice_number: "INV-900",
      lines: [
        {
          mpn: "0063-1200",
          quantity: 1,
          unit_cost: 42.5,
          allocations: [{ destination: "job_box", part_request_id: orderA1Id, quantity: 1 }],
        },
      ],
    });
    assert.equal(confirm1.status, 200);
    assert.equal(confirm1.json.units.length, 1);
    assert.equal(confirm1.json.units[0].promoted_from_in_transit, true, "Must promote existing In Transit unit in-place");
    assert.equal(confirm1.json.updated_orders[0].status, "partially_received");
    assert.equal(Number(confirm1.json.updated_orders[0].received_qty), 1);

    // Verify NO duplicate unit was minted (total units for orderA1Id must still be 2: 1 with_tech, 1 in_transit)
    const a1UnitsAfter1 = await query("SELECT status FROM part_units WHERE part_request_id = ?", [orderA1Id]);
    assert.equal(a1UnitsAfter1.length, 2, "Promoting In Transit slot must NOT mint duplicate units");
    assert.equal(a1UnitsAfter1.filter((u) => u.status === "with_tech").length, 1);
    assert.equal(a1UnitsAfter1.filter((u) => u.status === "in_transit").length, 1);

    // Match remaining backorder qty 1 on SAME INV-900 -> Safeguard #1 must still allow remainder without duplicate flag!
    const matchPartial2 = await reqJson("POST", "/api/inventory/match-incoming", {
      distributor_name: "V&V Pleasant Hills",
      distributor_invoice_number: "INV-900",
      lines: [{ mpn: "0063-1200", quantity: 1, unit_cost: 42.5 }],
    });
    assert.equal(matchPartial2.status, 200);
    assert.equal(
      matchPartial2.json.lines[0].duplicate_warning,
      false,
      "Safeguard #1: Remaining unreceived backorder qty on same invoice must NOT trigger duplicate warning",
    );

    // Confirm remaining qty 1 -> promotes 2nd In Transit unit, orderA1Id -> 'received'
    const confirm2 = await reqJson("POST", "/api/inventory/confirm-incoming", {
      distributor_name: "V&V Pleasant Hills",
      distributor_invoice_number: "INV-900",
      lines: [
        {
          mpn: "0063-1200",
          quantity: 1,
          unit_cost: 42.5,
          allocations: [{ destination: "job_box", part_request_id: orderA1Id, quantity: 1 }],
        },
      ],
    });
    assert.equal(confirm2.status, 200);
    assert.equal(confirm2.json.units[0].promoted_from_in_transit, true);
    assert.equal(confirm2.json.updated_orders[0].status, "received");
    assert.equal(Number(confirm2.json.updated_orders[0].received_qty), 2);

    // Guardrail #1: Re-submitting already-received orderA1Id must fail cleanly with 409 ALREADY_FULFILLED
    const doubleConfirm = await reqJson("POST", "/api/inventory/confirm-incoming", {
      distributor_name: "V&V Pleasant Hills",
      distributor_invoice_number: "INV-900-EXTRA",
      allow_duplicate_override: true,
      lines: [
        {
          mpn: "0063-1200",
          quantity: 1,
          allocations: [{ destination: "job_box", part_request_id: orderA1Id, quantity: 1 }],
        },
      ],
    });
    assert.equal(doubleConfirm.status, 409);
    assert.equal(doubleConfirm.json.code, "ALREADY_FULFILLED");

    // Safeguard #1: Now that ALL 2 units on INV-900 are physically received, a 3rd submission on INV-900 MUST flag duplicate!
    const matchDup = await reqJson("POST", "/api/inventory/match-incoming", {
      distributor_name: "V&V Pleasant Hills",
      distributor_invoice_number: "INV-900",
      lines: [{ mpn: "0063-1200", quantity: 1 }],
    });
    assert.equal(matchDup.status, 200);
    assert.equal(matchDup.json.lines[0].duplicate_warning, true, "Already-received invoice must trigger duplicate warning");

    const confirmDupBlocked = await reqJson("POST", "/api/inventory/confirm-incoming", {
      distributor_name: "V&V Pleasant Hills",
      distributor_invoice_number: "INV-900",
      lines: [{ mpn: "0063-1200", quantity: 1, allocations: [{ destination: "main_warehouse", quantity: 1 }] }],
    });
    assert.equal(confirmDupBlocked.status, 409);
    assert.equal(confirmDupBlocked.json.code, "DUPLICATE_INVOICE");

    const confirmDupOverride = await reqJson("POST", "/api/inventory/confirm-incoming", {
      distributor_name: "V&V Pleasant Hills",
      distributor_invoice_number: "INV-900",
      allow_duplicate_override: true,
      lines: [{ mpn: "0063-1200", quantity: 1, allocations: [{ destination: "main_warehouse", quantity: 1 }] }],
    });
    assert.equal(confirmDupOverride.status, 200, "Explicit allow_duplicate_override must permit override");

    // Multi-Part Ticket Guard check after 1 of 2 parts received on Job A:
    const jobAAfter1 = await get("SELECT status, status_id FROM jobs WHERE id = ?", [jobAId]);
    assert.equal(jobAAfter1.status, "parts_pending", "Job A must STAY Parts Ordered when only 1 of 2 parts arrived");
    const jobANotes1 = await query("SELECT content FROM job_notes WHERE job_id = ?", [jobAId]);
    assert.ok(
      jobANotes1.some((n) => n.content.includes("Parts update: 1 of 2 parts arrived")),
      "Timeline note must record 1 of 2 parts arrived",
    );

    // ── 4. Over-Shipment Split + Multi-Part Ticket Guard (2/2 -> Parts Received) ──
    // Qty 3 of DG-770 arrives while Job A only needs 1 (Tier 3 match on 'requested' row -> 1 to BO-xxxx, 2 to Main Warehouse!)
    const matchOvership = await reqJson("POST", "/api/inventory/match-incoming", {
      distributor_name: "AnyVendor",
      distributor_invoice_number: "OV-300",
      lines: [{ mpn: "DG-770", description: "Door Gasket", quantity: 3, unit_cost: 18 }],
    });
    assert.equal(matchOvership.status, 200);
    assert.equal(matchOvership.json.lines[0].match_tier, 3);
    assert.equal(matchOvership.json.lines[0].allocations.length, 2, "Over-shipment must propose split: job_box + main_warehouse");
    assert.equal(matchOvership.json.lines[0].allocations[0].destination, "job_box");
    assert.equal(matchOvership.json.lines[0].allocations[0].quantity, 1);
    assert.equal(matchOvership.json.lines[0].allocations[1].destination, "main_warehouse");
    assert.equal(matchOvership.json.lines[0].allocations[1].quantity, 2);

    const confirmOvership = await reqJson("POST", "/api/inventory/confirm-incoming", {
      distributor_name: "AnyVendor",
      distributor_invoice_number: "OV-300",
      lines: [
        {
          mpn: "DG-770",
          description: "Door Gasket",
          quantity: 3,
          unit_cost: 18,
          allocations: matchOvership.json.lines[0].allocations,
        },
      ],
    });
    assert.equal(confirmOvership.status, 200);
    assert.equal(confirmOvership.json.units.length, 3);
    const boxedUnitsOvership = confirmOvership.json.units.filter((u) => u.box_identifier);
    const shelfUnitsOvership = confirmOvership.json.units.filter((u) => !u.box_identifier && u.status === "in_stock");
    assert.equal(boxedUnitsOvership.length, 1, "1 unit packed into Job A's BO-xxxx box");
    assert.equal(shelfUnitsOvership.length, 2, "2 surplus units routed to Main Warehouse shelf stock");

    // Job A now has 2 of 2 parts received -> must auto-transition to Parts Received!
    const jobAAfter2 = await get("SELECT status, status_id FROM jobs WHERE id = ?", [jobAId]);
    assert.equal(jobAAfter2.status, "parts_received", "Job A must auto-transition to parts_received when 2/2 parts arrive");
    assert.equal(jobAAfter2.status_id, partsReceivedStatus.id);
    const statusHistory = await query("SELECT * FROM ticket_status_history WHERE ticket_id = ?", [jobAId]);
    assert.ok(
      statusHistory.some((h) => h.status_id === partsReceivedStatus.id),
      "Ticket status history must record transition to Parts Received",
    );

    // ── 5. Live Stock Visibility + Guardrail #1 (Boxed-Unit Exclusion) + Pull from Stock (FIFO & Manual Pick) ──
    const jobBId = crypto.randomUUID();
    const jobCId = crypto.randomUUID();
    await run("INSERT INTO jobs (id, identifier, customer_id, technician_id, status, status_id, price) VALUES (?, 'JOB-B200', ?, ?, 'parts_pending', ?, 100)", [
      jobBId,
      custId,
      tech1Id,
      partsPendingStatus.id,
    ]);
    await run("INSERT INTO jobs (id, identifier, customer_id, technician_id, status, status_id, price) VALUES (?, 'JOB-C300', ?, ?, 'parts_pending', ?, 100)", [
      jobCId,
      custId,
      tech2Id,
      partsPendingStatus.id,
    ]);

    const reqB = await reqJson("POST", `/api/tickets/${jobBId}/part-requests`, {
      part_name: "Door Gasket",
      part_number: "DG-770",
      quantity: 1,
      set_ticket_parts_pending: true,
    });
    const reqC = await reqJson("POST", `/api/tickets/${jobCId}/part-requests`, {
      part_name: "Door Gasket",
      part_number: "DG-770",
      quantity: 1,
      set_ticket_parts_pending: true,
    });
    const orderBId = reqB.json.order.id;
    const orderCId = reqC.json.order.id;

    // Live stock visibility on GET /api/parts-orders should show 2 available unboxed units in Main Warehouse (excluding the 1 packed in Job A's BO-xxxx!)
    const queueList = await reqJson("GET", "/api/parts-orders");
    assert.equal(queueList.status, 200);
    const rowB = queueList.json.orders.find((r) => r.id === orderBId);
    assert.ok(rowB?.live_stock, "Requested row must include live_stock");
    assert.equal(rowB.live_stock.main_warehouse_qty, 2, "Guardrail #1: Live stock must exclude unit packed in Job A's active BO-xxxx");
    assert.equal(rowB.live_stock.available_units.length, 2);

    const oldestShelfUnitId = rowB.live_stock.available_units[0].id;
    const secondShelfUnitId = rowB.live_stock.available_units[1].id;

    // Auto-pick FIFO on Job B
    const pullB = await reqJson("POST", `/api/parts-orders/${orderBId}/pull-from-stock`, {
      quantity: 1,
      action: "reserve_for_ticket",
    });
    assert.equal(pullB.status, 200);
    assert.equal(pullB.json.order.status, "fulfilled_from_stock");
    assert.ok(pullB.json.box?.identifier?.startsWith("BO-"), "Pull from stock must pack into BO-xxxx box");
    assert.equal(pullB.json.packed_units[0].id, oldestShelfUnitId, "FIFO auto-pick must pick oldest available P-xxxx unit");

    // Guardrail #1: Attempt manual unit_ids override on the already-boxed unit -> MUST fail with 409 UNIT_UNAVAILABLE!
    const pullBadManual = await reqJson("POST", `/api/parts-orders/${orderCId}/pull-from-stock`, {
      quantity: 1,
      action: "reserve_for_ticket",
      unit_ids: [oldestShelfUnitId],
    });
    assert.equal(pullBadManual.status, 409);
    assert.equal(pullBadManual.json.code, "UNIT_UNAVAILABLE");

    // Check GET /api/part-units?status=on_hand excludes boxed units
    const onHandUnits = await reqJson("GET", "/api/part-units?status=on_hand");
    assert.equal(onHandUnits.status, 200);
    assert.ok(
      !onHandUnits.json.units.some((u) => u.id === oldestShelfUnitId),
      "GET /api/part-units?status=on_hand must exclude boxed units",
    );

    // Manual unit_ids pick on remaining unboxed unit succeeds!
    const pullManualOk = await reqJson("POST", `/api/parts-orders/${orderCId}/pull-from-stock`, {
      quantity: 1,
      action: "reserve_for_ticket",
      unit_ids: [secondShelfUnitId],
    });
    assert.equal(pullManualOk.status, 200);
    assert.equal(pullManualOk.json.packed_units[0].id, secondShelfUnitId);
    assert.equal(pullManualOk.json.order.status, "fulfilled_from_stock");

    // ── 6. Tier 2 (Superseded MPN + Fuzzy Vendor) + Multi-Job Collision Ranking (Urgent > FIFO) + Tier 4 ──
    const jobNormOldId = crypto.randomUUID();
    const jobUrgentNewId = crypto.randomUUID();
    const jobNormNewId = crypto.randomUUID();
    await run("INSERT INTO jobs (id, identifier, customer_id, status, price) VALUES (?, 'JOB-COLL-1', ?, 'parts_pending', 100)", [jobNormOldId, custId]);
    await run("INSERT INTO jobs (id, identifier, customer_id, status, price) VALUES (?, 'JOB-COLL-2', ?, 'parts_pending', 100)", [jobUrgentNewId, custId]);
    await run("INSERT INTO jobs (id, identifier, customer_id, status, price) VALUES (?, 'JOB-COLL-3', ?, 'parts_pending', 100)", [jobNormNewId, custId]);

    const rNormOld = await reqJson("POST", `/api/tickets/${jobNormOldId}/part-requests`, {
      part_name: "Igniter",
      part_number: "IG-500",
      quantity: 1,
      urgency: "normal",
    });
    const rUrgentNew = await reqJson("POST", `/api/tickets/${jobUrgentNewId}/part-requests`, {
      part_name: "Igniter",
      part_number: "IG-500",
      quantity: 1,
      urgency: "urgent",
    });
    const rNormNew = await reqJson("POST", `/api/tickets/${jobNormNewId}/part-requests`, {
      part_name: "Igniter",
      part_number: "IG-500",
      quantity: 1,
      urgency: "normal",
    });

    // Make timestamps unambiguous
    await run("UPDATE parts_orders SET requested_at = '2026-01-01T10:00:00Z' WHERE id = ?", [rNormOld.json.order.id]);
    await run("UPDATE parts_orders SET requested_at = '2026-01-02T10:00:00Z' WHERE id = ?", [rUrgentNew.json.order.id]);
    await run("UPDATE parts_orders SET requested_at = '2026-01-03T10:00:00Z' WHERE id = ?", [rNormNew.json.order.id]);

    // Mark all 3 ordered with superseded MPN 'SUP-IG500' and vendor 'V&V PLEASANT HILLS'
    for (const oid of [rNormOld.json.order.id, rUrgentNew.json.order.id, rNormNew.json.order.id]) {
      await reqJson("POST", `/api/parts-orders/${oid}/mark-ordered`, {
        mpn: "IG-500",
        superseded_part_number: "SUP-IG500",
        vendor_name: "V&V PLEASANT HILLS",
        po_invoice_number: "PO-DIFF-" + oid.slice(0, 4),
      });
    }

    // Incoming qty 2 with superseded MPN 'SUP-IG500' & short vendor 'V&V' -> Tier 2 + Collision!
    const matchCollision = await reqJson("POST", "/api/inventory/match-incoming", {
      distributor_name: "V&V",
      distributor_invoice_number: "NEW-INV-77",
      lines: [
        { mpn: "SUP-IG500", quantity: 2 },
        { mpn: "UNKNOWN-STOCK-999", description: "Shelf Stock Fuse", quantity: 1 },
      ],
    });
    assert.equal(matchCollision.status, 200);
    const collLine = matchCollision.json.lines[0];
    assert.equal(collLine.match_tier, 2, "Superseded MPN + fuzzy vendor overlap ('V&V' vs 'V&V PLEASANT HILLS') must hit Tier 2");
    assert.equal(collLine.has_collision, true, "Incoming qty 2 < open demand 3 must flag has_collision");
    assert.equal(collLine.candidates[0].part_request_id, rUrgentNew.json.order.id, "Urgent job must rank #1");
    assert.equal(collLine.candidates[1].part_request_id, rNormOld.json.order.id, "Older Normal job must rank #2 (FIFO)");
    assert.equal(collLine.candidates[2].part_request_id, rNormNew.json.order.id, "Newer Normal job must rank #3");

    const tier4Line = matchCollision.json.lines[1];
    assert.equal(tier4Line.match_tier, 4, "Unmatched MPN must default to Tier 4");
    assert.equal(tier4Line.allocations[0].destination, "main_warehouse");

    // ── 7. Safeguard #4 — Reject to Distributor RMA (No received_qty increment; request stays open) ──
    const rmaTargetOrderId = rNormNew.json.order.id;
    const beforeRmaOrder = await get("SELECT status, received_qty FROM parts_orders WHERE id = ?", [rmaTargetOrderId]);
    assert.equal(Number(beforeRmaOrder.received_qty), 0);

    const rmaResp = await reqJson("POST", "/api/inventory/reject-rma", {
      part_request_id: rmaTargetOrderId,
      mpn: "IG-500",
      distributor_name: "V&V PLEASANT HILLS",
      distributor_invoice_number: "NEW-INV-77",
      rma_reason: "Cracked ceramic igniter on arrival",
      unit_cost: 29.99,
      quantity: 1,
    });
    assert.equal(rmaResp.status, 201);
    assert.equal(rmaResp.json.rma_units[0].status, "rma_pending");
    assert.equal(Number(rmaResp.json.part_request.received_qty), 0, "Safeguard #4: Reject to RMA must NOT increment received_qty");
    assert.equal(rmaResp.json.part_request.status, "ordered", "Safeguard #4: Waiting Parts Queue row must remain open for reorder");

    // ── 8. In-App Notifications + Cache-Control: no-store + Guardrail #2 (User-Scoped SSE) + Cost Redaction ──
    // Job A was assigned to Alice (NOT Bob). Both Admin and Alice must have unread notifications; Bob must NOT have Job A's notification!
    const adminNotifRes = await reqJson("GET", "/api/notifications", undefined, adminSess.rawToken);
    assert.equal(adminNotifRes.status, 200);
    assert.ok(
      String(adminNotifRes.headers.get("cache-control") || "").includes("no-store"),
      "GET /api/notifications must set Cache-Control: no-store",
    );
    assert.ok(adminNotifRes.json.unread_count >= 1, "Admin must receive Part Received notification");
    assert.ok(
      adminNotifRes.json.notifications.some((n) => n.job_id === jobAId),
      "Admin must receive notification for Job A",
    );

    const aliceNotifRes = await reqJson("GET", "/api/notifications", undefined, aliceSess.rawToken);
    assert.equal(aliceNotifRes.status, 200);
    assert.ok(String(aliceNotifRes.headers.get("cache-control") || "").includes("no-store"));
    assert.ok(
      aliceNotifRes.json.notifications.some((n) => n.job_id === jobAId),
      "Assigned Tech (Alice) must receive notification for Job A",
    );

    const bobNotifRes = await reqJson("GET", "/api/notifications", undefined, bobSess.rawToken);
    assert.equal(bobNotifRes.status, 200);
    assert.ok(
      !bobNotifRes.json.notifications.some((n) => n.job_id === jobAId),
      "Unassigned Tech (Bob) must NOT receive Job A notification",
    );
    assert.ok(
      bobNotifRes.json.notifications.some((n) => n.job_id === jobCId),
      "Bob must receive notification for his own Job C",
    );

    // Cross-user ownership enforcement on PATCH /api/notifications/:id/read
    const aliceFirstNotifId = aliceNotifRes.json.notifications[0].id;
    const crossRead = await reqJson("PATCH", `/api/notifications/${aliceFirstNotifId}/read`, {}, bobSess.rawToken);
    assert.equal(crossRead.status, 404, "Bob must NOT be able to mark Alice's notification read");
    assert.ok(String(crossRead.headers.get("cache-control") || "").includes("no-store"));

    const aliceRead = await reqJson("PATCH", `/api/notifications/${aliceFirstNotifId}/read`, {}, aliceSess.rawToken);
    assert.equal(aliceRead.status, 200);
    assert.ok(String(aliceRead.headers.get("cache-control") || "").includes("no-store"));

    const adminReadAll = await reqJson("POST", "/api/notifications/read-all", {}, adminSess.rawToken);
    assert.equal(adminReadAll.status, 200);
    assert.ok(String(adminReadAll.headers.get("cache-control") || "").includes("no-store"));
    assert.equal(adminReadAll.json.unread_count, 0);

    // Guardrail #2: Verify SSE catch-up strictly scopes notification.created to the authenticated viewer with opaque id='inbox'
    const bobCatchUp = await reqJson("GET", "/api/events/catch-up?since=0", undefined, bobSess.rawToken);
    assert.equal(bobCatchUp.status, 200);
    const bobNotifEvents = bobCatchUp.json.events.filter((e) => e.type === "notification.created");
    assert.ok(bobNotifEvents.length >= 1, "Bob should see his own notification.created ping");
    for (const ev of bobNotifEvents) {
      assert.equal(ev.id, "inbox", "Guardrail #2: notification.created wire id must be opaque 'inbox' (no leaked user IDs)");
    }
    const aliceCatchUp = await reqJson("GET", "/api/events/catch-up?since=0", undefined, aliceSess.rawToken);
    const aliceNotifEvents = aliceCatchUp.json.events.filter((e) => e.type === "notification.created");
    assert.ok(
      aliceNotifEvents.length !== bobNotifEvents.length,
      "Guardrail #2: Alice and Bob must only receive their own scoped notification.created events",
    );

    // Cost Redaction & Cost-Write Denial for Technician role
    const techQueueRes = await reqJson("GET", "/api/parts-orders", undefined, aliceSess.rawToken);
    assert.equal(techQueueRes.status, 200);
    assertNoCostKeys(techQueueRes.json, "tech:/api/parts-orders");

    const techPartReqsRes = await reqJson("GET", "/api/part-requests", undefined, aliceSess.rawToken);
    assert.equal(techPartReqsRes.status, 200);
    assertNoCostKeys(techPartReqsRes.json, "tech:/api/part-requests");

    // Auth & Role Enforcement: unauthenticated requests get 401; unauthorized tech gets 403 on receiving/RMA endpoints
    const unauthNotif = await app.request("/api/notifications", { method: "GET" });
    assert.equal(unauthNotif.status, 401, "Unauthenticated GET /api/notifications must return 401");
    assert.ok(String(unauthNotif.headers.get("cache-control") || "").includes("no-store"));

    const techConfirmDenied = await reqJson(
      "POST",
      "/api/inventory/confirm-incoming",
      { lines: [{ mpn: "DG-770", quantity: 1, unit_cost: 99 }] },
      aliceSess.rawToken,
    );
    assert.equal(techConfirmDenied.status, 403, "Technician must be denied confirm-incoming with 403");

    const techRmaDenied = await reqJson(
      "POST",
      "/api/inventory/reject-rma",
      { mpn: "DG-770", unit_cost: 99 },
      aliceSess.rawToken,
    );
    assert.equal(techRmaDenied.status, 403, "Technician must be denied reject-rma with 403");

    // ── 9. Safeguard #3 — Active-Ticket Watchdog Filtering (overdue_in_transit & ready_unscheduled) ──
    const jobCompletedId = crypto.randomUUID();
    const jobActiveOverdueId = crypto.randomUUID();
    const jobReadyUnschedId = crypto.randomUUID();
    const jobReadyScheduledId = crypto.randomUUID();
    const completedStatus = await get("SELECT id FROM ticket_statuses WHERE key = 'complete'");

    await run(
      "INSERT INTO jobs (id, identifier, customer_id, status, status_id, price) VALUES (?, 'JOB-COMP', ?, 'completed', ?, 100)",
      [jobCompletedId, custId, completedStatus.id],
    );
    await run(
      "INSERT INTO jobs (id, identifier, customer_id, status, status_id, price) VALUES (?, 'JOB-OVR', ?, 'parts_pending', ?, 100)",
      [jobActiveOverdueId, custId, partsPendingStatus.id],
    );
    await run(
      "INSERT INTO jobs (id, identifier, customer_id, scheduled_date, status, status_id, price) VALUES (?, 'JOB-RDY-UNSCHED', ?, ?, 'parts_received', ?, 100)",
      [jobReadyUnschedId, custId, isoDaysFromNow(-5), partsReceivedStatus.id],
    );
    await run(
      "INSERT INTO jobs (id, identifier, customer_id, scheduled_date, status, status_id, price) VALUES (?, 'JOB-RDY-SCHED', ?, ?, 'parts_received', ?, 100)",
      [jobReadyScheduledId, custId, isoDaysFromNow(5), partsReceivedStatus.id],
    );

    // Seed overdue ordered part on ACTIVE job vs COMPLETED job vs CANCELLED request
    const overdueActiveId = crypto.randomUUID();
    const overdueCompletedId = crypto.randomUUID();
    const overdueCancelledId = crypto.randomUUID();
    const pastEta = isoDaysFromNow(-4);
    await run(
      "INSERT INTO parts_orders (id, job_id, part_name, part_number, quantity, status, eta_date, ordered_at) VALUES (?, ?, 'Fan Motor', 'FM-1', 1, 'ordered', ?, datetime('now', '-10 days'))",
      [overdueActiveId, jobActiveOverdueId, pastEta],
    );
    await run(
      "INSERT INTO parts_orders (id, job_id, part_name, part_number, quantity, status, eta_date, ordered_at) VALUES (?, ?, 'Old Fan', 'FM-2', 1, 'ordered', ?, datetime('now', '-10 days'))",
      [overdueCompletedId, jobCompletedId, pastEta],
    );
    await run(
      "INSERT INTO parts_orders (id, job_id, part_name, part_number, quantity, status, eta_date, ordered_at) VALUES (?, ?, 'Cancelled Fan', 'FM-3', 1, 'cancelled', ?, datetime('now', '-10 days'))",
      [overdueCancelledId, jobActiveOverdueId, pastEta],
    );

    const overdueRes = await reqJson("GET", "/api/parts-orders?watchdog=overdue_in_transit");
    assert.equal(overdueRes.status, 200);
    const overdueIds = new Set(overdueRes.json.orders.map((o) => o.id));
    assert.ok(overdueIds.has(overdueActiveId), "Active overdue ordered request must appear in overdue_in_transit");
    assert.ok(!overdueIds.has(overdueCompletedId), "Safeguard #3: Completed job's request must NOT appear in overdue_in_transit");
    assert.ok(!overdueIds.has(overdueCancelledId), "Safeguard #3: Cancelled request must NOT appear in overdue_in_transit");

    // Seed Ready, Unscheduled (>48h received + active BO-xxxx) on ACTIVE job vs COMPLETED job vs SCHEDULED job
    const rdyActiveOrderId = crypto.randomUUID();
    const rdyCompOrderId = crypto.randomUUID();
    const rdySchedOrderId = crypto.randomUUID();
    const threeDaysAgoIso = new Date(Date.now() - 72 * 3600 * 1000).toISOString();

    await run(
      "INSERT INTO parts_orders (id, job_id, part_name, part_number, quantity, received_qty, status, received_at) VALUES (?, ?, 'Board', 'BD-1', 1, 1, 'received', ?)",
      [rdyActiveOrderId, jobReadyUnschedId, threeDaysAgoIso],
    );
    await run(
      "INSERT INTO parts_boxes (id, identifier, job_id, title, status, packed_at) VALUES (?, 'BO-9901', ?, 'Ready Unsched Box', 'packed', ?)",
      [crypto.randomUUID(), jobReadyUnschedId, threeDaysAgoIso],
    );

    await run(
      "INSERT INTO parts_orders (id, job_id, part_name, part_number, quantity, received_qty, status, received_at) VALUES (?, ?, 'Done Board', 'BD-2', 1, 1, 'received', ?)",
      [rdyCompOrderId, jobCompletedId, threeDaysAgoIso],
    );
    await run(
      "INSERT INTO parts_boxes (id, identifier, job_id, title, status, packed_at) VALUES (?, 'BO-9902', ?, 'Completed Box', 'packed', ?)",
      [crypto.randomUUID(), jobCompletedId, threeDaysAgoIso],
    );

    await run(
      "INSERT INTO parts_orders (id, job_id, part_name, part_number, quantity, received_qty, status, received_at) VALUES (?, ?, 'Sched Board', 'BD-3', 1, 1, 'received', ?)",
      [rdySchedOrderId, jobReadyScheduledId, threeDaysAgoIso],
    );
    await run(
      "INSERT INTO parts_boxes (id, identifier, job_id, title, status, packed_at) VALUES (?, 'BO-9903', ?, 'Scheduled Box', 'packed', ?)",
      [crypto.randomUUID(), jobReadyScheduledId, threeDaysAgoIso],
    );

    const readyRes = await reqJson("GET", "/api/parts-orders?watchdog=ready_unscheduled");
    assert.equal(readyRes.status, 200);
    const readyJobIds = new Set(readyRes.json.orders.map((o) => o.job_id));
    assert.ok(readyJobIds.has(jobReadyUnschedId), "Active job with >48h received parts in BO-xxxx & no upcoming visit must appear");
    assert.ok(!readyJobIds.has(jobCompletedId), "Safeguard #3: Completed job must NEVER pollute ready_unscheduled");
    assert.ok(!readyJobIds.has(jobReadyScheduledId), "Job with upcoming scheduled visit must NOT appear in ready_unscheduled");

    // Verify /api/part-requests watchdog parity as well
    const reqsReadyRes = await reqJson("GET", "/api/part-requests?watchdog=ready_unscheduled");
    assert.equal(reqsReadyRes.status, 200);
    const reqsReadyJobIds = new Set(reqsReadyRes.json.orders.map((o) => o.job_id));
    assert.ok(reqsReadyJobIds.has(jobReadyUnschedId));
    assert.ok(!reqsReadyJobIds.has(jobCompletedId));
    assert.ok(!reqsReadyJobIds.has(jobReadyScheduledId));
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
