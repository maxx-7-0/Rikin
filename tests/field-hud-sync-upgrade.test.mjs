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
  "vendor_bill_id",
  "bigcapital_bill_id",
  "bigcapital_bill_sync_status",
  "bigcapital_bill_sync_error",
  "bigcapital_bill_synced_at",
  "invoice_subtotal",
  "invoice_total",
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

test("Field HUD, Ticket Statuses, Parts Queue, Cost Redaction, Offline Sync Conflicts & SSE Upgrade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-hud-upgrade-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-hud-upgrade-encryption-key-256-bit";

  const { closeLocalDatabase, initDB, openLocalDatabase, get, query, run } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema, createUserSession } = await import("../src/server/lib/auth-store.ts");
  const { ensureReviewSchema } = await import("../src/server/routes/reviews.ts");
  const { ensureTicketWorkflowSchema } = await import("../src/server/routes/ticket-workflows.ts");
  const { ensureRealtimeSchema, pruneRealtimeEvents } = await import("../src/server/lib/realtime-bus.ts");
  const { normalizeVendorInvoiceKey, syncPartsQueueVendorBillToBigcapital } = await import(
    "../src/server/services/bigcapitalSync.ts"
  );

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();
  await ensureReviewSchema();
  await ensureRealtimeSchema();

  const custId = crypto.randomUUID();
  const techId = crypto.randomUUID();
  const jobId = crypto.randomUUID();

  // Seed a legacy job BEFORE ensureTicketWorkflowSchema runs to prove live DB backfill (Refinement #2)
  await run(
    `INSERT INTO customers (id, name, email, phone, address) VALUES (?, 'Acme Bakery', 'owner@acmebakery.test', '555-0101', '100 Main St')`,
    [custId],
  );
  await run(
    `INSERT INTO technicians (id, name, email, phone, color, active) VALUES (?, 'Sam Wrench', 'sam@rikin.test', '555-0199', '#2563eb', 1)`,
    [techId],
  );
  await run(
    `INSERT INTO jobs (id, identifier, customer_id, technician_id, scheduled_date, status, price, notes)
     VALUES (?, 'JOB-9001', ?, ?, '2026-12-17', 'in_progress', 150, 'Initial diag')`,
    [jobId, custId, techId],
  );

  await ensureTicketWorkflowSchema();

  // Verify live DB migration backfill on existing jobs row (Refinement #2)
  const backfilledJob = await get("SELECT status, status_id, version, has_sync_conflict FROM jobs WHERE id = ?", [jobId]);
  assert.ok(backfilledJob.status_id, "Legacy job should have status_id backfilled");
  assert.equal(Number(backfilledJob.version), 1, "Legacy job version should default to 1");
  assert.equal(Number(backfilledJob.has_sync_conflict), 0, "Legacy job has_sync_conflict should default to 0");

  // Create Admin session & Tech session (Tech does NOT have action.view_part_cost)
  const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin'");
  const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician' OR lower(name) = 'tech' LIMIT 1");
  assert.ok(adminRole, "Admin role should exist");
  assert.ok(techRole, "Technician role should exist");

  const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
  assert.ok(adminUser, "Admin user should exist");
  const adminSess = await createUserSession({ userId: adminUser.id });

  const techUserId = crypto.randomUUID();
  await run(
    `INSERT INTO users (id, username, display_name, role_id, technician_id, password_hash, is_active)
     VALUES (?, 'sam.wrench', 'Sam Wrench', ?, ?, 'scrypt:test:hash', 1)`,
    [techUserId, techRole.id, techId],
  );
  const techSess = await createUserSession({ userId: techUserId });

  // Enable Google Review Funnel in settings so review trigger tests can assert review_requests insertion
  await run(
    `UPDATE review_settings SET enabled = 1, google_review_url = 'https://g.page/r/test/review', trigger_event = 'work_order_completed', send_delay_minutes = 0 WHERE id = 1`,
  );

  const reqJson = async (method, path, body, token = adminSess.rawToken, extraHeaders = {}) => {
    const headers = {
      Authorization: `Bearer ${token}`,
      ...extraHeaders,
    };
    if (body !== undefined && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
    }
    const res = await app.fetch(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
      }),
    );
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, headers: res.headers, json };
  };

  try {
    // ── 1. Admin Ticket Statuses CRUD + Reorder + Last-Active Protection ──
    const listStatuses = await reqJson("GET", "/api/ticket-statuses");
    assert.equal(listStatuses.status, 200);
    assert.ok(listStatuses.json.statuses.length >= 6);

    const createStatus = await reqJson("POST", "/api/ticket-statuses", {
      key: "qa_inspection",
      label: "QA Inspection",
      color_hex: "#0ea5e9",
      system_effect: "in_progress",
      requires_note: true,
      triggers_review: false,
      prompts_invoice: false,
      tech_selectable: true,
    });
    assert.equal(createStatus.status, 201);
    const qaStatusId = createStatus.json.status.id;

    // Update & reorder
    const patchStatus = await reqJson("PATCH", `/api/ticket-statuses/${qaStatusId}`, {
      label: "QA Sign-Off",
    });
    assert.equal(patchStatus.status, 200);
    assert.equal(patchStatus.json.status.label, "QA Sign-Off");

    const reorderRes = await reqJson("PUT", "/api/ticket-statuses/reorder", {
      ordered_ids: [qaStatusId, ...listStatuses.json.statuses.map((s) => s.id)],
    });
    assert.equal(reorderRes.status, 200);

    // Try disabling the ONLY active completed status -> must return 400
    const completedStatus = listStatuses.json.statuses.find((s) => s.system_effect === "completed");
    assert.ok(completedStatus);
    const disableCompleted = await reqJson("DELETE", `/api/ticket-statuses/${completedStatus.id}`);
    assert.equal(disableCompleted.status, 400, "Must refuse disabling last active completed status");

    // Soft-delete QA status -> allowed
    const delQa = await reqJson("DELETE", `/api/ticket-statuses/${qaStatusId}`);
    assert.equal(delQa.status, 200);
    // Re-activate QA status to test requires_note validation
    await reqJson("PATCH", `/api/ticket-statuses/${qaStatusId}`, { is_active: true });

    // ── 2. Field HUD Status Transition + requires_note + Idempotency ──
    const missingNoteRes = await reqJson(
      "POST",
      `/api/tickets/${jobId}/status`,
      { status_id: qaStatusId, client_mutation_id: "mut-status-fail-1" },
      techSess.rawToken,
    );
    assert.equal(missingNoteRes.status, 400, "Status requiring note must reject empty note");

    const okStatusRes = await reqJson(
      "POST",
      `/api/tickets/${jobId}/status`,
      {
        status_id: qaStatusId,
        expected_status_id: backfilledJob.status_id,
        note: "Checked pressure valve",
        client_mutation_id: "mut-status-ok-1",
      },
      techSess.rawToken,
    );
    assert.equal(okStatusRes.status, 200);
    assert.equal(okStatusRes.json.sync_conflict, false);

    // Replay identical client_mutation_id -> idempotent 200, no duplicate history row
    const replayStatus = await reqJson(
      "POST",
      `/api/tickets/${jobId}/status`,
      {
        status_id: qaStatusId,
        expected_status_id: backfilledJob.status_id,
        note: "Checked pressure valve",
        client_mutation_id: "mut-status-ok-1",
      },
      techSess.rawToken,
    );
    assert.equal(replayStatus.status, 200);
    const histRows = await query(
      "SELECT id FROM ticket_status_history WHERE client_mutation_id = 'mut-status-ok-1'",
    );
    assert.equal(histRows.length, 1, "Idempotent status replay must not duplicate history");

    // ── 3. Retail Pricing, Van Stock, Atomic Add Part, Cost Redaction & Mass-Assignment Guard ──
    const createMat = await reqJson("POST", "/api/materials", {
      name: "Igniter Module",
      sku: "IGN-500",
      unit: "each",
      unit_cost: 40,
      markup_pct: 100,
      retail_price: 80,
      quantity_on_hand: 10,
    });
    assert.equal(createMat.status, 201);
    const matId = createMat.json.material.id;
    assert.equal(Number(createMat.json.material.unit_cost), 40);
    assert.equal(Number(createMat.json.material.retail_price), 80);

    // Tech attempting to write unit_cost/markup_pct -> rejected with 403 mass-assignment guard
    const massAssignPost = await reqJson(
      "POST",
      "/api/materials",
      { name: "Sneaky Part", sku: "SNK-1", unit_cost: 12, retail_price: 30 },
      techSess.rawToken,
    );
    assert.equal(massAssignPost.status, 403, "Unauthorized cost write on POST /api/materials must return 403");

    const massAssignPut = await reqJson(
      "PUT",
      `/api/materials/${matId}`,
      { markup_pct: 250 },
      techSess.rawToken,
    );
    assert.equal(massAssignPut.status, 403, "Unauthorized cost write on PUT /api/materials/:id must return 403");

    // Create Main Warehouse + Tech Van locations and stock 3 units in van, 5 in warehouse
    const locWhId = crypto.randomUUID();
    const locVanId = crypto.randomUUID();
    await run(
      `INSERT INTO locations (id, name, type, technician_id, active) VALUES (?, 'Main Warehouse', 'warehouse', NULL, 1)`,
      [locWhId],
    );
    await run(
      `INSERT INTO locations (id, name, type, technician_id, active) VALUES (?, 'Sam Van 1', 'van', ?, 1)`,
      [locVanId, techId],
    );
    await run(
      `INSERT INTO location_stock (location_id, material_id, quantity) VALUES (?, ?, 5)`,
      [locWhId, matId],
    );
    await run(
      `INSERT INTO location_stock (location_id, material_id, quantity) VALUES (?, ?, 3)`,
      [locVanId, matId],
    );

    // Add Part from assigned van stock -> decrements van atomically + snapshots retail_price = 80
    const addPartRes = await reqJson(
      "POST",
      `/api/tickets/${jobId}/parts`,
      {
        material_id: matId,
        quantity: 2,
        location_id: locVanId,
        client_mutation_id: "mut-add-part-1",
      },
      techSess.rawToken,
    );
    assert.equal(addPartRes.status, 201);
    assertNoCostKeys(addPartRes.json, "POST /api/tickets/:id/parts (tech)");
    const vanStockAfter = await get(
      "SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?",
      [locVanId, matId],
    );
    assert.equal(Number(vanStockAfter.quantity), 1, "Van stock must decrement atomically from 3 to 1");

    // Replay identical Add Part mutation -> idempotent 200, van stock MUST stay 1!
    const addPartReplay = await reqJson(
      "POST",
      `/api/tickets/${jobId}/parts`,
      {
        material_id: matId,
        quantity: 2,
        location_id: locVanId,
        client_mutation_id: "mut-add-part-1",
      },
      techSess.rawToken,
    );
    assert.equal(addPartReplay.status, 200);
    const vanStockReplay = await get(
      "SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?",
      [locVanId, matId],
    );
    assert.equal(Number(vanStockReplay.quantity), 1, "Idempotent Add Part replay must not double-decrement");

    // Offline Add Part when van stock (1) < requested (2) -> succeeds with stock_discrepancy = 1
    const offlineDiscrepancyPart = await reqJson(
      "POST",
      `/api/tickets/${jobId}/parts`,
      {
        material_id: matId,
        quantity: 2,
        location_id: locVanId,
        is_offline_sync: true,
        client_mutation_id: "mut-add-part-offline-2",
      },
      techSess.rawToken,
    );
    assert.equal(offlineDiscrepancyPart.status, 201);
    assert.equal(Boolean(offlineDiscrepancyPart.json.stock_discrepancy), true, "Offline shortfall must flag stock_discrepancy");
    const discRow = await get("SELECT stock_discrepancy FROM job_materials WHERE client_mutation_id = 'mut-add-part-offline-2'");
    assert.equal(Number(discRow.stock_discrepancy), 1, "DB job_materials row must persist stock_discrepancy = 1");

    // Invoice from job must bill customer at retail_price_snapshot ($80), NOT wholesale unit_cost ($40)
    const invFromJob = await reqJson("POST", `/api/jobs/${jobId}/invoice`, {});
    assert.equal(invFromJob.status, 201);
    const invDetail = await reqJson("GET", `/api/invoices/${invFromJob.json.invoice_id}`);
    const matLines = (invDetail.json.invoice?.lines || []).filter((l) => String(l.description).includes("Igniter Module"));
    assert.ok(matLines.length >= 1, "Invoice should include Igniter Module line");
    assert.equal(Number(matLines[0].unit_price), 80, "Customer invoice must bill at retail_price_snapshot ($80)");

    // Server-side cost redaction audit across GET endpoints for Tech user
    const techMaterials = await reqJson("GET", "/api/materials", undefined, techSess.rawToken);
    assert.equal(techMaterials.status, 200);
    assertNoCostKeys(techMaterials.json, "GET /api/materials (tech)");

    const techStock = await reqJson("GET", "/api/inventory/stock", undefined, techSess.rawToken);
    assert.equal(techStock.status, 200);
    assertNoCostKeys(techStock.json, "GET /api/inventory/stock (tech)");

    const techTicket = await reqJson("GET", `/api/tickets/${jobId}`, undefined, techSess.rawToken);
    assert.equal(techTicket.status, 200);
    assertNoCostKeys(techTicket.json, "GET /api/tickets/:id (tech)");

    // ── 4. Append-only Notes, Multipart Photos, Signatures & Timer ──
    const noteRes = await reqJson(
      "POST",
      `/api/tickets/${jobId}/notes`,
      { content: "Replaced igniter wiring", client_mutation_id: "mut-note-1" },
      techSess.rawToken,
    );
    assert.equal(noteRes.status, 201);
    const noteReplay = await reqJson(
      "POST",
      `/api/tickets/${jobId}/notes`,
      { content: "Replaced igniter wiring", client_mutation_id: "mut-note-1" },
      techSess.rawToken,
    );
    assert.equal(noteReplay.status, 200);
    const noteCount = await query("SELECT id FROM job_notes WHERE client_mutation_id = 'mut-note-1'");
    assert.equal(noteCount.length, 1);

    // Multipart binary photo upload
    const photoForm = new FormData();
    const fakeJpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])], { type: "image/jpeg" });
    photoForm.append("file", fakeJpeg, "before.jpg");
    photoForm.append("category", "before");
    photoForm.append("caption", "Burner assembly before");
    photoForm.append("client_mutation_id", "mut-photo-1");
    const photoRes = await reqJson("POST", `/api/tickets/${jobId}/photos`, photoForm, techSess.rawToken);
    assert.equal(photoRes.status, 201);

    const sigRes = await reqJson(
      "POST",
      `/api/tickets/${jobId}/signatures`,
      {
        signer_name: "Jane Owner",
        signature_data: "data:image/png;base64,iVBORw0KGgo=",
        client_mutation_id: "mut-sig-1",
      },
      techSess.rawToken,
    );
    assert.equal(sigRes.status, 201);

    const timerStart = await reqJson(
      "POST",
      `/api/tickets/${jobId}/timer`,
      { action: "start", client_mutation_id: "mut-timer-start-1" },
      techSess.rawToken,
    );
    assert.ok(
      timerStart.status === 200 || timerStart.status === 201,
      `Expected timer start 200 (already running) or 201, got ${timerStart.status}`,
    );
    assert.equal(timerStart.json.ok, true);
    const timerStop = await reqJson(
      "POST",
      `/api/tickets/${jobId}/timer`,
      { action: "stop", client_mutation_id: "mut-timer-stop-1" },
      techSess.rawToken,
    );
    assert.equal(timerStop.status, 201);

    // ── 5. Request Part & Parts Queue Workflows (Canonical parts_orders + /api/part-requests alias) ──
    const reqPartRes = await reqJson(
      "POST",
      `/api/tickets/${jobId}/part-requests`,
      {
        material_id: matId,
        part_name: "Igniter Module",
        part_number: "IGN-500",
        quantity: 1,
        urgency: "rush",
        set_waiting_parts: true,
        client_mutation_id: "mut-part-req-1",
      },
      techSess.rawToken,
    );
    assert.equal(reqPartRes.status, 201);
    const reqOrderId = reqPartRes.json.part_request.id;

    // Warehouse stock must NOT be decremented by Request Part
    const whBeforePull = await get(
      "SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?",
      [locWhId, matId],
    );
    assert.equal(Number(whBeforePull.quantity), 5, "Request Part must NOT decrement stock");

    // Pull from Stock via /api/part-requests/:id/pull-from-stock alias -> transfers from warehouse to van
    const pullRes = await reqJson("POST", `/api/part-requests/${reqOrderId}/pull-from-stock`, {
      material_id: matId,
      source_location_id: locWhId,
      action: "transfer_to_van",
      destination_location_id: locVanId,
      quantity: 1,
    });
    assert.equal(pullRes.status, 200);
    const whAfterPull = await get(
      "SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?",
      [locWhId, matId],
    );
    assert.equal(Number(whAfterPull.quantity), 4, "Pull from Stock must decrement warehouse stock");

    // Create free-text part request (qty 3) -> Mark Ordered (skip invoice -> invoice_pending = 1) -> Mark Received partial (2 of 3) + create SKU + mint QR
    const freeReq = await reqJson(
      "POST",
      `/api/tickets/${jobId}/part-requests`,
      {
        part_name: "Blower Relay 24V",
        part_number: "RLY-24V-NEW",
        quantity: 3,
        urgency: "normal",
        client_mutation_id: "mut-part-req-2",
      },
      techSess.rawToken,
    );
    assert.equal(freeReq.status, 201);
    const relayOrderId = freeReq.json.part_request.id;

    const markOrderedSkip = await reqJson("POST", `/api/parts-orders/${relayOrderId}/mark-ordered`, {
      vendor_name: "SupplyHouse",
      skip_invoice: true,
      unit_cost: 22.5,
    });
    assert.equal(markOrderedSkip.status, 200);
    assert.equal(Number(markOrderedSkip.json.order.invoice_pending), 1);

    // Tech reading /api/parts-orders must NOT see unit_cost or vendor bill fields
    const techPartsQueue = await reqJson("GET", "/api/parts-orders", undefined, techSess.rawToken);
    assert.equal(techPartsQueue.status, 200);
    assertNoCostKeys(techPartsQueue.json, "GET /api/parts-orders (tech)");

    // Mark Received partial (2 of 3) + create new SKU + mint P-xxxx QR labels + destination main_warehouse
    const markReceived = await reqJson("POST", `/api/parts-orders/${relayOrderId}/mark-received`, {
      received_qty: 2,
      vendor_name: "SupplyHouse",
      po_invoice_number: "SH-88421",
      unit_cost: 22.5,
      create_material: {
        name: "Blower Relay 24V",
        sku: "RLY-24V-NEW",
        part_number: "RLY-24V-NEW",
        unit_cost: 22.5,
        retail_price: 55,
      },
      destination_type: "main_warehouse",
      destination_location_id: locWhId,
      mint_qr: true,
    });
    assert.equal(markReceived.status, 200);
    assert.ok(markReceived.json.backorder, "Partial receive (2 of 3) must split remainder into backorder row");
    assert.equal(Number(markReceived.json.backorder.quantity), 1);
    assert.equal(markReceived.json.backorder.parent_order_id, relayOrderId);
    assert.equal((markReceived.json.minted_units || []).length, 2, "Must mint 2 serialized P-xxxx QR units");
    assert.match(markReceived.json.minted_units[0].unit_code, /^P-\d+/);

    // Refinement #3: Bigcapital vendor bill normalization & non-empty invoice # guard
    assert.equal(normalizeVendorInvoiceKey("  SupplyHouse  ", "sh-88421 "), "parts_bill:supplyhouse::sh-88421");
    assert.equal(normalizeVendorInvoiceKey("SupplyHouse", "   "), "");
    const emptyInvBill = await syncPartsQueueVendorBillToBigcapital({
      vendorName: "SupplyHouse",
      poInvoiceNumber: "",
    });
    assert.equal(emptyInvBill.ok, false);
    assert.equal(emptyInvBill.reason, "po_invoice_number_required");

    // ── 6. Field-Level PATCH /api/tickets/:id Auto-Merge vs Redacted 409 Conflict ──
    const beforePatch = await get("SELECT version, notes, model_number FROM jobs WHERE id = ?", [jobId]);
    const baseVer = Number(beforePatch.version);
    const baseSnap = { notes: beforePatch.notes, model_number: beforePatch.model_number };

    // Dispatcher edits `notes` on server -> bumps version
    const serverEdit = await reqJson("PATCH", `/api/tickets/${jobId}`, {
      base_version: baseVer,
      base_snapshot: baseSnap,
      fields: { notes: "Dispatcher updated gate code 4412" },
      client_mutation_id: "mut-patch-disp-1",
    });
    assert.equal(serverEdit.status, 200);
    assert.equal(Number(serverEdit.json.version), baseVer + 1);

    // Offline tech edits DIFFERENT field (`model_number`) from stale `baseVer` -> auto-merges cleanly!
    const autoMerge = await reqJson(
      "PATCH",
      `/api/tickets/${jobId}`,
      {
        base_version: baseVer,
        base_snapshot: baseSnap,
        fields: { model_number: "XR-9000" },
        client_mutation_id: "mut-patch-tech-merge",
      },
      techSess.rawToken,
    );
    assert.equal(autoMerge.status, 200, "Non-overlapping field edits must auto-merge");
    assert.ok((autoMerge.json.merged_fields || []).includes("model_number"));
    assert.equal(autoMerge.json.ticket.notes, "Dispatcher updated gate code 4412");
    assert.equal(autoMerge.json.ticket.model_number, "XR-9000");

    // Offline tech edits SAME field (`notes`) from stale `baseVer` -> returns redacted 409 Conflict!
    const conflictRes = await reqJson(
      "PATCH",
      `/api/tickets/${jobId}`,
      {
        base_version: baseVer,
        base_snapshot: baseSnap,
        fields: { notes: "Tech offline note collision" },
        client_mutation_id: "mut-patch-tech-conflict",
      },
      techSess.rawToken,
    );
    assert.equal(conflictRes.status, 409, "Same-field stale edit must return 409 Conflict");
    assert.equal(conflictRes.json.conflicting_fields[0].field, "notes");
    assertNoCostKeys(conflictRes.json, "409 Conflict payload (tech)");

    // ── 7. Offline Status Conflict Holds Review Funnel & Resolution Releases It ──
    const currentJobRow = await get("SELECT status_id FROM jobs WHERE id = ?", [jobId]);
    const wrongExpectedStatusId = listStatuses.json.statuses.find((s) => s.id !== currentJobRow.status_id).id;

    const statusConflictRes = await reqJson(
      "POST",
      `/api/tickets/${jobId}/status`,
      {
        status_id: completedStatus.id,
        expected_status_id: wrongExpectedStatusId,
        note: "Finished offline",
        client_mutation_id: "mut-status-conflict-1",
      },
      techSess.rawToken,
    );
    assert.equal(statusConflictRes.status, 200);
    assert.equal(statusConflictRes.json.sync_conflict, true);
    const conflictHistoryId = statusConflictRes.json.history_entry.id;

    const heldJob = await get("SELECT status_id, has_sync_conflict FROM jobs WHERE id = ?", [jobId]);
    assert.equal(Number(heldJob.has_sync_conflict), 1);
    assert.equal(heldJob.status_id, currentJobRow.status_id, "Server status must NOT be overwritten during conflict");

    const reviewsWhileHeld = await query("SELECT id FROM review_requests WHERE work_order_id = ?", [jobId]);
    assert.equal(reviewsWhileHeld.length, 0, "Review Funnel must be HELD while status has sync_conflict = 1");

    // Resolve conflict with apply_offline -> applies Completed status & releases Review Funnel
    const resolveRes = await reqJson("POST", `/api/tickets/${jobId}/conflicts/${conflictHistoryId}/resolve`, {
      action: "apply_offline",
    });
    assert.equal(resolveRes.status, 200);
    const resolvedJob = await get("SELECT status_id, has_sync_conflict FROM jobs WHERE id = ?", [jobId]);
    assert.equal(Number(resolvedJob.has_sync_conflict), 0);
    assert.equal(resolvedJob.status_id, completedStatus.id);

    const reviewsAfterResolve = await query("SELECT id FROM review_requests WHERE work_order_id = ?", [jobId]);
    assert.equal(reviewsAfterResolve.length, 1, "Resolving conflict with apply_offline must release Review Funnel");

    // ── 8. Real-Time SSE Endpoint + Catch-Up + Pruning & full_resync_required (Refinement #4) ──
    const sseRes = await app.fetch(
      new Request("http://127.0.0.1/api/events", {
        headers: { Authorization: `Bearer ${techSess.rawToken}` },
      }),
    );
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
    assert.equal(sseRes.headers.get("x-accel-buffering"), "no");
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    const firstText = new TextDecoder().decode(firstChunk.value);
    assert.match(firstText, /event: connected/);
    await reader.cancel();

    const catchUpRes = await reqJson("GET", "/api/events/catch-up?updated_since=0", undefined, techSess.rawToken);
    assert.equal(catchUpRes.status, 200);
    assert.ok(catchUpRes.json.events.length > 0, "Catch-up should return emitted invalidation events");
    assertNoCostKeys(catchUpRes.json, "GET /api/events/catch-up");

    // Prune older events so cursor seq=1 falls behind the retained window -> full_resync_required: true
    await pruneRealtimeEvents({ maxRows: 2, retentionDays: 7 });
    const staleCatchUp = await reqJson("GET", "/api/events/catch-up?updated_since=1", undefined, techSess.token);
    assert.equal(staleCatchUp.status, 200);
    assert.equal(staleCatchUp.json.full_resync_required, true, "Stale seq cursor must trigger full_resync_required");

    // ── 9. Pre-Deploy Audit: All 7 Idempotency UNIQUE Indexes + Legacy retail_price=0 Fallback ──
    const idxRows = await query(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%_mutation'",
    );
    const idxNames = new Set(idxRows.map((r) => r.name));
    for (const expectedIdx of [
      "idx_job_materials_mutation",
      "idx_parts_orders_mutation",
      "idx_ticket_timer_logs_mutation",
      "idx_ticket_status_history_mutation",
      "idx_job_notes_mutation",
      "idx_job_photos_mutation",
      "idx_job_signatures_mutation",
    ]) {
      assert.ok(idxNames.has(expectedIdx), `Expected UNIQUE idempotency index ${expectedIdx}`);
    }

    // Duplicate timer retry returns 200 OK without duplicating row (use `log` since jobId is completed)
    const timerFirst = await reqJson(
      "POST",
      `/api/tickets/${jobId}/timer`,
      { action: "log", duration_seconds: 120, client_mutation_id: "mut-timer-audit-1" },
      techSess.rawToken,
    );
    assert.equal(timerFirst.status, 201);
    const timerReplay = await reqJson(
      "POST",
      `/api/tickets/${jobId}/timer`,
      { action: "log", duration_seconds: 120, client_mutation_id: "mut-timer-audit-1" },
      techSess.rawToken,
    );
    assert.equal(timerReplay.status, 200);
    assert.equal(timerReplay.json.idempotent_replay, true);
    assert.equal(timerReplay.json.log.id, timerFirst.json.log.id);

    // Duplicate part-request retry returns 200 OK without duplicating row
    const partReqReplay = await reqJson(
      "POST",
      `/api/tickets/${jobId}/part-requests`,
      { part_name: "Blower Relay 24V", quantity: 3, client_mutation_id: "mut-part-req-2" },
      techSess.rawToken,
    );
    assert.equal(partReqReplay.status, 200);
    assert.equal(partReqReplay.json.idempotent_replay, true);
    assert.equal(partReqReplay.json.order.id, relayOrderId);

    // Legacy material with retail_price = 0 and unit_cost = 40 must NEVER bill $0.00
    const legacyMat = await get(
      `INSERT INTO materials (name, sku, unit, unit_cost, retail_price, in_stock)
       VALUES ('Legacy Run Cap', 'LEG-CAP-0', 'ea', 40, 0, 5) RETURNING id`,
    );
    const techMats = await reqJson("GET", "/api/materials", undefined, techSess.rawToken);
    assert.equal(techMats.status, 200);
    const legacyFromApi = (techMats.json.materials || []).find((m) => m.id === legacyMat.id);
    assert.equal(Number(legacyFromApi.retail_price), 40, "Legacy retail_price=0 must fall back to unit_cost on GET /api/materials");

    const addLegacyPart = await reqJson(
      "POST",
      `/api/tickets/${jobId}/parts`,
      { material_id: legacyMat.id, quantity: 1, retail_price: 0, client_mutation_id: "mut-legacy-retail-1" },
      techSess.rawToken,
    );
    assert.equal(addLegacyPart.status, 201);
    assert.equal(Number(addLegacyPart.json.part.retail_price_snapshot), 40, "Add Part must fall back to unit_cost instead of billing $0.00");

    const invGen = await reqJson("POST", `/api/jobs/${jobId}/invoice`, {});
    assert.equal(invGen.status, 201);
    const invLines = await query("SELECT description, unit_price, total FROM invoice_lines WHERE invoice_id = ?", [
      invGen.json.invoice_id,
    ]);
    const legacyInvLine = invLines.find((l) => l.description === "Legacy Run Cap");
    assert.ok(legacyInvLine, "Invoice must include Legacy Run Cap line");
    assert.equal(Number(legacyInvLine.unit_price), 40, "Customer invoice must NOT bill $0.00 for legacy material");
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
