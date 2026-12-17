import { randomUUID } from "node:crypto";
import { OpenAPIHono } from "../app-factory.js";
import { get, query, run, runInTransactionSync } from "../db.js";
import {
  canViewPartCost,
  checkPermission,
  findUnauthorizedCostWriteFields,
  getActorAttribution,
  redactWholesaleFields,
} from "../middleware/permissions.js";
import { emitWebhookEvent } from "../fsm-auth-webhooks.js";
import { nextPartCode } from "../fsm-parts-boxes.js";
import { mintPartUnits } from "../fsm-part-units.js";
import { emitRealtimeEvent } from "../lib/realtime-bus.js";
import {
  ensureTicketWorkflowSchema,
  mapSystemEffectToLegacyStatus,
  resolveStatusByIdOrKey,
} from "./ticket-workflows.js";
import { syncPartsQueueVendorBillToBigcapital } from "../services/bigcapitalSync.js";

export const partsQueueUpgradeApp = new OpenAPIHono();

async function checkPartsQueueMutationReplay(
  clientMutationId: string,
  allowCosts: boolean,
): Promise<Record<string, unknown> | null> {
  if (!clientMutationId) return null;
  const row = await get<{ response_json: string }>(
    "SELECT response_json FROM processed_mutations WHERE mutation_id = ?",
    [clientMutationId],
  );
  if (!row?.response_json) return null;
  try {
    const parsed = JSON.parse(row.response_json) as Record<string, unknown>;
    return redactWholesaleFields({ ...parsed, idempotent_replay: true }, allowCosts);
  } catch {
    return { ok: true, idempotent_replay: true };
  }
}

async function storePartsQueueMutationResult(
  clientMutationId: string,
  userId: string,
  path: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!clientMutationId) return;
  await run(
    `INSERT OR IGNORE INTO processed_mutations (mutation_id, user_id, method, path, status_code, response_json)
     VALUES (?, ?, 'POST', ?, 200, ?)`,
    [clientMutationId, userId, path, JSON.stringify(payload).slice(0, 65000)],
  ).catch(() => undefined);
}

// ════════════════════════════════════════════════════════════════════
// 1. PULL FROM STOCK (Reserve for Ticket or Transfer to Tech Van)
// ════════════════════════════════════════════════════════════════════

async function handlePullFromStock(c: import("hono").Context) {
  const { session, errorResponse } = await checkPermission(c, [
    "action.inventory.receive_mint",
    "action.inventory.manage_boxes",
    "action.jobs.assign_dispatch",
  ]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const orderId = c.req.param("id") || "";
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload." }, 400);

  const allowCosts = await canViewPartCost(c);
  const clientMutationId = String(
    body.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();

  const replay = await checkPartsQueueMutationReplay(clientMutationId, allowCosts);
  if (replay) return c.json(replay, 200);

  const materialId = String(body.material_id || "").trim();
  const sourceLocationId = String(body.source_location_id || "").trim();
  const action = body.action === "transfer_to_van" ? "transfer_to_van" : "reserve_for_ticket";
  const explicitDestLocId = body.destination_location_id ? String(body.destination_location_id).trim() : null;
  const qty = Number(body.quantity || 0);

  if (!materialId) return c.json({ error: "Select a catalog material to pull from stock." }, 400);
  if (!sourceLocationId) return c.json({ error: "Select a source warehouse or van location." }, 400);

  const actor = await getActorAttribution(c);
  const nowIso = new Date().toISOString();

  const txResult = runInTransactionSync((db) => {
    const order = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(orderId) as
      | Record<string, unknown>
      | undefined;
    if (!order) return { error: "Parts queue item not found.", status: 404 as const };
    if (order.status === "received" || order.status === "cancelled") {
      return { error: `Parts queue item is already ${order.status}.`, status: 400 as const };
    }

    const pullQty = Number.isFinite(qty) && qty > 0 ? qty : Number(order.quantity || 1);

    const mat = db
      .prepare("SELECT id, name, unit, part_number, sku, unit_cost, retail_price FROM materials WHERE id = ?")
      .get(materialId) as
      | {
          id: string;
          name: string;
          unit: string;
          part_number: string;
          sku: string;
          unit_cost: number;
          retail_price: number;
        }
      | undefined;
    if (!mat) return { error: "Selected catalog material not found.", status: 404 as const };

    const srcStock = db
      .prepare("SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?")
      .get(sourceLocationId, materialId) as { quantity: number } | undefined;
    const available = Number(srcStock?.quantity ?? 0);
    if (available < pullQty) {
      return {
        error: `Insufficient stock at selected location (available: ${available}, requested: ${pullQty}).`,
        status: 400 as const,
      };
    }

    const newSrcQty = available - pullQty;
    db.prepare(
      `INSERT INTO location_stock (location_id, material_id, quantity, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')`,
    ).run(sourceLocationId, materialId, newSrcQty);

    let destLocId: string | null = explicitDestLocId;
    let ticketLineId: string | null = null;

    if (action === "transfer_to_van") {
      if (!destLocId) {
        const job = db
          .prepare("SELECT technician_id FROM jobs WHERE id = ?")
          .get(String(order.job_id)) as { technician_id: string | null } | undefined;
        const techId = (order.requested_by_technician_id as string | null) || job?.technician_id || null;
        if (techId) {
          const van = db
            .prepare("SELECT id FROM locations WHERE technician_id = ? AND type = 'van' AND active = 1 LIMIT 1")
            .get(techId) as { id: string } | undefined;
          destLocId = van?.id || null;
        }
      }
      if (!destLocId) {
        return { error: "No assigned technician van found for transfer. Choose a destination van or reserve for ticket.", status: 400 as const };
      }

      const dstStock = db
        .prepare("SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?")
        .get(destLocId, materialId) as { quantity: number } | undefined;
      const newDstQty = Number(dstStock?.quantity ?? 0) + pullQty;
      db.prepare(
        `INSERT INTO location_stock (location_id, material_id, quantity, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')`,
      ).run(destLocId, materialId, newDstQty);
    } else {
      // Reserve for ticket: attach part line item to job with cost/retail snapshots
      const retailSnap = Number(mat.retail_price || 0) > 0 ? Number(mat.retail_price) : Number(mat.unit_cost || 0);
      ticketLineId = randomUUID();
      db.prepare(
        `INSERT INTO job_materials
          (id, job_id, material_id, quantity, unit_cost, unit_cost_snapshot, retail_price_snapshot, stock_discrepancy, occurred_at, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        ticketLineId,
        String(order.job_id),
        materialId,
        pullQty,
        Number(mat.unit_cost || 0),
        Number(mat.unit_cost || 0),
        retailSnap,
        nowIso,
        nowIso,
      );
    }

    const sumRow = db
      .prepare("SELECT COALESCE(SUM(quantity), 0) AS total FROM location_stock WHERE material_id = ?")
      .get(materialId) as { total: number };
    db.prepare("UPDATE materials SET in_stock = ? WHERE id = ?").run(Number(sumRow?.total ?? 0), materialId);

    db.prepare(
      `UPDATE parts_orders
       SET status = 'received',
           material_id = ?,
           part_number = CASE WHEN part_number = '' THEN ? ELSE part_number END,
           received_qty = ?,
           destination_type = ?,
           destination_location_id = COALESCE(?, destination_location_id),
           received_at = ?,
           dispatch_notified = 1,
           notes = CASE WHEN notes = '' THEN ? ELSE notes || ' · ' || ? END
       WHERE id = ?`,
    ).run(
      materialId,
      mat.part_number || mat.sku || "",
      pullQty,
      action === "transfer_to_van" ? "direct_to_van" : "reserve_for_ticket",
      destLocId,
      nowIso,
      `Pulled ${pullQty}x from stock (${action === "transfer_to_van" ? "transferred to van" : "reserved for ticket"})`,
      `Pulled ${pullQty}x from stock`,
      orderId,
    );

    db.prepare(
      "INSERT INTO job_notes (job_id, content, created_by, occurred_at, synced_at) VALUES (?, ?, ?, ?, ?)",
    ).run(
      String(order.job_id),
      `Pulled ${pullQty}x ${mat.name} from existing stock (${action === "transfer_to_van" ? "transferred to tech van" : "reserved directly for ticket"}).`,
      actor.username,
      nowIso,
      nowIso,
    );

    const updatedOrder = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(orderId) as Record<string, unknown>;
    return {
      status: 200 as const,
      order: updatedOrder,
      ticketLineId,
      jobId: String(order.job_id),
    };
  });

  if ("error" in txResult) {
    return c.json({ error: txResult.error }, txResult.status);
  }

  const responsePayload = {
    ok: true,
    action,
    order: redactWholesaleFields(txResult.order, allowCosts),
    ticket_line_id: txResult.ticketLineId,
  };
  await storePartsQueueMutationResult(clientMutationId, session?.userId || "agent", c.req.path, responsePayload);

  await Promise.all([
    emitRealtimeEvent({ type: "parts_queue.updated", id: orderId, actor_mutation_id: clientMutationId || null }),
    emitRealtimeEvent({ type: "inventory.updated", id: materialId, actor_mutation_id: clientMutationId || null }),
    emitRealtimeEvent({ type: "ticket.part_added", id: txResult.jobId, actor_mutation_id: clientMutationId || null }),
  ]);

  return c.json(responsePayload, 200);
}

partsQueueUpgradeApp.post("/api/parts-orders/:id/pull-from-stock", handlePullFromStock);
partsQueueUpgradeApp.post("/api/part-requests/:id/pull-from-stock", handlePullFromStock);

// ════════════════════════════════════════════════════════════════════
// 2. MARK ORDERED (Catalog Match + Invoice Upload / Manual / Skip)
// ════════════════════════════════════════════════════════════════════

async function handleMarkOrdered(c: import("hono").Context) {
  const { session, errorResponse } = await checkPermission(c, [
    "action.inventory.receive_mint",
    "action.jobs.assign_dispatch",
  ]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const orderId = c.req.param("id") || "";
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload." }, 400);

  const allowCosts = await canViewPartCost(c);
  const badCostFields = findUnauthorizedCostWriteFields(body, allowCosts);
  if (badCostFields.length > 0) {
    return c.json(
      { error: `Permission denied: cannot modify restricted cost field(s): ${badCostFields.join(", ")}`, code: "FORBIDDEN" },
      403,
    );
  }

  const clientMutationId = String(
    body.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();
  const replay = await checkPartsQueueMutationReplay(clientMutationId, allowCosts);
  if (replay) return c.json(replay, 200);

  const existing = await get<Record<string, unknown>>("SELECT * FROM parts_orders WHERE id = ?", [orderId]);
  if (!existing) return c.json({ error: "Parts queue item not found." }, 404);

  const invoiceMode = String(body.invoice_mode || (body.skip_invoice ? "skip_invoice" : "manual_invoice")).trim();
  const skipInvoice = invoiceMode === "skip_invoice" || body.skip_invoice === true;

  const materialId = body.material_id !== undefined ? (body.material_id ? String(body.material_id).trim() : null) : (existing.material_id as string | null);
  let partNumber = body.part_number !== undefined ? String(body.part_number).trim() : String(existing.part_number || "");
  if (materialId && !partNumber) {
    const mat = await get<{ part_number: string; sku: string }>(
      "SELECT COALESCE(part_number, '') AS part_number, COALESCE(sku, '') AS sku FROM materials WHERE id = ?",
      [materialId],
    );
    partNumber = mat?.part_number || mat?.sku || "";
  }

  const vendorName = String(body.vendor_name ?? body.supplier ?? existing.vendor_name ?? existing.supplier ?? "").trim();
  const poInvoiceNumber = skipInvoice ? "" : String(body.po_invoice_number ?? existing.po_invoice_number ?? "").trim();
  const orderConfirmationNumber = String(
    body.order_confirmation_number ?? existing.order_confirmation_number ?? "",
  ).trim();
  const carrier = String(body.carrier ?? existing.carrier ?? "").trim();
  const trackingNumber = String(body.tracking_number ?? existing.tracking_number ?? "").trim();
  const etaDate = String(body.eta_date ?? existing.eta_date ?? "").trim();
  const notes = body.notes !== undefined ? String(body.notes).trim().slice(0, 500) : String(existing.notes || "");
  const attachmentId = body.attachment_id ? String(body.attachment_id).trim() : (existing.attachment_id as string | null) || null;
  const unitCost =
    allowCosts && body.unit_cost !== undefined && body.unit_cost !== null && body.unit_cost !== ""
      ? Math.max(0, Number(body.unit_cost))
      : Number(existing.unit_cost || 0);
  const retailOverride =
    body.retail_price_override !== undefined && body.retail_price_override !== null && body.retail_price_override !== ""
      ? Math.max(0, Number(body.retail_price_override))
      : existing.retail_price_override != null
        ? Number(existing.retail_price_override)
        : null;

  const invoicePending = skipInvoice || !poInvoiceNumber ? 1 : 0;
  const orderedAt = existing.ordered_at ? String(existing.ordered_at) : new Date().toISOString();

  const updated = await get<Record<string, unknown>>(
    `UPDATE parts_orders
     SET status = 'ordered',
         material_id = ?,
         part_number = ?,
         supplier = ?,
         vendor_name = ?,
         po_invoice_number = ?,
         order_confirmation_number = ?,
         carrier = ?,
         tracking_number = ?,
         eta_date = ?,
         unit_cost = ?,
         retail_price_override = ?,
         invoice_pending = ?,
         attachment_id = ?,
         notes = ?,
         ordered_at = ?
     WHERE id = ?
     RETURNING *`,
    [
      materialId,
      partNumber,
      vendorName,
      vendorName,
      poInvoiceNumber,
      orderConfirmationNumber,
      carrier,
      trackingNumber,
      etaDate,
      unitCost,
      retailOverride,
      invoicePending,
      attachmentId,
      notes,
      orderedAt,
      orderId,
    ],
  );

  await run("INSERT INTO job_notes (job_id, content) VALUES (?, ?)", [
    String(existing.job_id),
    `Part Ordered: ${existing.quantity}x ${existing.part_name}${vendorName ? ` via ${vendorName}` : ""}${etaDate ? ` (ETA ${etaDate})` : ""}${invoicePending ? " · Invoice Pending" : ""}.`,
  ]);

  const responsePayload = {
    ok: true,
    order: redactWholesaleFields(updated!, allowCosts),
  };
  await storePartsQueueMutationResult(clientMutationId, session?.userId || "agent", c.req.path, responsePayload);
  await emitRealtimeEvent({ type: "parts_queue.updated", id: orderId, actor_mutation_id: clientMutationId || null });

  return c.json(responsePayload, 200);
}

partsQueueUpgradeApp.post("/api/parts-orders/:id/mark-ordered", handleMarkOrdered);
partsQueueUpgradeApp.post("/api/part-requests/:id/mark-ordered", handleMarkOrdered);

// ════════════════════════════════════════════════════════════════════
// 3. MARK RECEIVED (Invoice Capture, Catalog Link/Create, Partial
//    Backorder Split, 3 Destinations, Atomic Inventory, Idempotent Bill)
// ════════════════════════════════════════════════════════════════════

async function handleMarkReceived(c: import("hono").Context) {
  const { session, errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();

  const orderId = c.req.param("id") || "";
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload." }, 400);

  const allowCosts = await canViewPartCost(c);
  const badCostFields = findUnauthorizedCostWriteFields(body, allowCosts);
  if (badCostFields.length > 0) {
    return c.json(
      { error: `Permission denied: cannot supply restricted cost field(s): ${badCostFields.join(", ")}`, code: "FORBIDDEN" },
      403,
    );
  }
  const createMatObj =
    body.create_material && typeof body.create_material === "object"
      ? (body.create_material as Record<string, unknown>)
      : null;
  if (createMatObj) {
    const badCreateMatFields = findUnauthorizedCostWriteFields(createMatObj, allowCosts);
    if (badCreateMatFields.length > 0) {
      return c.json(
        { error: `Permission denied: cannot set restricted cost field(s) on new catalog item: ${badCreateMatFields.join(", ")}`, code: "FORBIDDEN" },
        403,
      );
    }
  }

  const clientMutationId = String(
    body.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();
  const replay = await checkPartsQueueMutationReplay(clientMutationId, allowCosts);
  if (replay) return c.json(replay, 200);

  const existing = await get<Record<string, unknown>>("SELECT * FROM parts_orders WHERE id = ?", [orderId]);
  if (!existing) return c.json({ error: "Parts queue item not found." }, 404);
  if (existing.status === "received") {
    return c.json({ ok: true, idempotent_replay: true, order: redactWholesaleFields(existing, allowCosts) }, 200);
  }

  const orderedQty = Number(existing.quantity || 1);
  const receivedQty = body.received_qty !== undefined ? Number(body.received_qty) : orderedQty;
  if (!Number.isFinite(receivedQty) || receivedQty <= 0) {
    return c.json({ error: "Received quantity must be greater than 0." }, 400);
  }

  const rawDest = String(body.destination_type || "reserve_for_ticket").trim();
  const destinationType = ["reserve_for_ticket", "direct_to_van", "main_warehouse"].includes(rawDest)
    ? (rawDest as "reserve_for_ticket" | "direct_to_van" | "main_warehouse")
    : "reserve_for_ticket";

  const vendorName = String(body.vendor_name ?? body.supplier ?? existing.vendor_name ?? existing.supplier ?? "").trim();
  const poInvoiceNumber = String(body.po_invoice_number ?? existing.po_invoice_number ?? "").trim();
  const orderConfirmationNumber = String(
    body.order_confirmation_number ?? existing.order_confirmation_number ?? "",
  ).trim();
  const carrier = String(body.carrier ?? existing.carrier ?? "").trim();
  const trackingNumber = String(body.tracking_number ?? existing.tracking_number ?? "").trim();
  const attachmentId = body.attachment_id ? String(body.attachment_id).trim() : (existing.attachment_id as string | null) || null;
  const unitCost =
    allowCosts && body.unit_cost !== undefined && body.unit_cost !== null && body.unit_cost !== ""
      ? Math.max(0, Number(body.unit_cost))
      : Number(existing.unit_cost || 0);
  const retailOverride =
    body.retail_price_override !== undefined && body.retail_price_override !== null && body.retail_price_override !== ""
      ? Math.max(0, Number(body.retail_price_override))
      : existing.retail_price_override != null
        ? Number(existing.retail_price_override)
        : null;

  const actor = await getActorAttribution(c);
  const nowIso = new Date().toISOString();

  // Pre-generate part_code if creating a new catalog material
  const generatedPartCode = createMatObj ? await nextPartCode() : "";
  const explicitTicketStatus = body.update_ticket_status_id || body.update_ticket_status_key
    ? await resolveStatusByIdOrKey(String(body.update_ticket_status_id || body.update_ticket_status_key))
    : undefined;

  const txResult = runInTransactionSync((db) => {
    const freshOrder = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(orderId) as
      | Record<string, unknown>
      | undefined;
    if (!freshOrder) return { error: "Parts queue item not found.", status: 404 as const };

    let resolvedMaterialId: string | null =
      body.material_id ? String(body.material_id).trim() : (freshOrder.material_id as string | null) || null;
    let createdMaterial: Record<string, unknown> | null = null;

    if (!resolvedMaterialId && createMatObj) {
      const matId = randomUUID();
      const matName = String(createMatObj.name || freshOrder.part_name || "New Part").trim();
      const matSku = String(createMatObj.sku || "").trim();
      const matPartNo = String(createMatObj.part_number || freshOrder.part_number || "").trim();
      const matUnit = String(createMatObj.unit || "ea").trim();
      const matCost = allowCosts && createMatObj.unit_cost !== undefined ? Math.max(0, Number(createMatObj.unit_cost)) : unitCost;
      const matMarkup =
        allowCosts && createMatObj.markup_pct !== undefined && createMatObj.markup_pct !== null && createMatObj.markup_pct !== ""
          ? Number(createMatObj.markup_pct)
          : null;
      const matRetail =
        createMatObj.retail_price !== undefined && createMatObj.retail_price !== null && createMatObj.retail_price !== ""
          ? Math.max(0, Number(createMatObj.retail_price))
          : retailOverride !== null
            ? retailOverride
            : matMarkup !== null
              ? Math.round(matCost * (1 + matMarkup / 100) * 100) / 100
              : Math.round(matCost * 1.5 * 100) / 100;

      db.prepare(
        `INSERT INTO materials (id, part_code, name, sku, part_number, supplier, reorder_point, unit, unit_cost, retail_price, markup_pct, in_stock)
         VALUES (?, ?, ?, ?, ?, ?, 5, ?, ?, ?, ?, 0)`,
      ).run(matId, generatedPartCode, matName, matSku, matPartNo, vendorName, matUnit, matCost, matRetail, matMarkup);

      createdMaterial = db.prepare("SELECT * FROM materials WHERE id = ?").get(matId) as Record<string, unknown>;
      resolvedMaterialId = matId;
    }

    const linkedMat = resolvedMaterialId
      ? (db
          .prepare("SELECT id, name, unit, sku, part_number, unit_cost, retail_price FROM materials WHERE id = ?")
          .get(resolvedMaterialId) as
          | {
              id: string;
              name: string;
              unit: string;
              sku: string;
              part_number: string;
              unit_cost: number;
              retail_price: number;
            }
          | undefined)
      : undefined;

    // Resolve destination location
    let destLocationId: string | null = body.destination_location_id ? String(body.destination_location_id).trim() : null;
    if (destinationType === "direct_to_van") {
      if (!destLocationId) {
        const job = db
          .prepare("SELECT technician_id FROM jobs WHERE id = ?")
          .get(String(freshOrder.job_id)) as { technician_id: string | null } | undefined;
        const techId = (freshOrder.requested_by_technician_id as string | null) || job?.technician_id || null;
        if (techId) {
          const van = db
            .prepare("SELECT id FROM locations WHERE technician_id = ? AND type = 'van' AND active = 1 LIMIT 1")
            .get(techId) as { id: string } | undefined;
          destLocationId = van?.id || null;
        }
      }
    } else if (destinationType === "main_warehouse") {
      if (!destLocationId) {
        const wh = db
          .prepare("SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1")
          .get() as { id: string } | undefined;
        destLocationId = wh?.id || null;
      }
    }

    // Apply atomic inventory / ticket line update based on destination_type
    if (destinationType === "reserve_for_ticket") {
      if (resolvedMaterialId && linkedMat) {
        const costSnap = unitCost > 0 ? unitCost : Number(linkedMat.unit_cost || 0);
        const retailSnap =
          retailOverride !== null
            ? retailOverride
            : Number(linkedMat.retail_price || 0) > 0
              ? Number(linkedMat.retail_price)
              : costSnap;
        db.prepare(
          `INSERT INTO job_materials
            (id, job_id, material_id, quantity, unit_cost, unit_cost_snapshot, retail_price_snapshot, stock_discrepancy, occurred_at, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        ).run(randomUUID(), String(freshOrder.job_id), resolvedMaterialId, receivedQty, costSnap, costSnap, retailSnap, nowIso, nowIso);
      }
    } else if (resolvedMaterialId && destLocationId) {
      const cur = db
        .prepare("SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?")
        .get(destLocationId, resolvedMaterialId) as { quantity: number } | undefined;
      const nextQty = Number(cur?.quantity ?? 0) + receivedQty;
      db.prepare(
        `INSERT INTO location_stock (location_id, material_id, quantity, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')`,
      ).run(destLocationId, resolvedMaterialId, nextQty);

      const sumRow = db
        .prepare("SELECT COALESCE(SUM(quantity), 0) AS total FROM location_stock WHERE material_id = ?")
        .get(resolvedMaterialId) as { total: number };
      db.prepare("UPDATE materials SET in_stock = ? WHERE id = ?").run(Number(sumRow?.total ?? 0), resolvedMaterialId);
    }

    // Handle partial receipt backorder split
    let backorder: Record<string, unknown> | null = null;
    const isPartial = receivedQty < orderedQty;
    if (isPartial) {
      const remainingQty = Math.round((orderedQty - receivedQty) * 1000) / 1000;
      const backorderId = randomUUID();
      db.prepare(
        `INSERT INTO parts_orders
          (id, job_id, material_id, part_name, part_number, quantity, requested_by_technician_id, destination_location_id,
           status, supplier, vendor_name, po_invoice_number, order_confirmation_number, carrier, tracking_number, eta_date,
           unit_cost, retail_price_override, invoice_pending, urgency, equipment_model, equipment_serial, notes, ordered_at, parent_order_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ordered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        backorderId,
        String(freshOrder.job_id),
        resolvedMaterialId,
        String(freshOrder.part_name),
        linkedMat?.part_number || String(freshOrder.part_number || ""),
        remainingQty,
        (freshOrder.requested_by_technician_id as string | null) ?? null,
        destLocationId || (freshOrder.destination_location_id as string | null) || null,
        vendorName,
        vendorName,
        poInvoiceNumber,
        orderConfirmationNumber,
        carrier,
        trackingNumber,
        String(freshOrder.eta_date || ""),
        unitCost,
        retailOverride,
        poInvoiceNumber ? 0 : 1,
        String(freshOrder.urgency || "normal"),
        String(freshOrder.equipment_model || ""),
        String(freshOrder.equipment_serial || ""),
        `Backorder (${remainingQty} remaining from partial receipt)`,
        String(freshOrder.ordered_at || nowIso),
        orderId,
      );
      backorder = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(backorderId) as Record<string, unknown>;
    }

    // Update current parts_order row to received (and adjust its quantity to receivedQty if split)
    const invoicePending = poInvoiceNumber ? 0 : 1;
    db.prepare(
      `UPDATE parts_orders
       SET status = 'received',
           material_id = ?,
           part_number = COALESCE(NULLIF(?, ''), part_number),
           quantity = ?,
           received_qty = ?,
           supplier = ?,
           vendor_name = ?,
           po_invoice_number = ?,
           order_confirmation_number = ?,
           carrier = ?,
           tracking_number = ?,
           unit_cost = ?,
           retail_price_override = ?,
           invoice_pending = ?,
           attachment_id = ?,
           destination_type = ?,
           destination_location_id = COALESCE(?, destination_location_id),
           received_at = ?,
           dispatch_notified = 1
       WHERE id = ?`,
    ).run(
      resolvedMaterialId,
      linkedMat?.part_number || linkedMat?.sku || "",
      isPartial ? receivedQty : orderedQty,
      receivedQty,
      vendorName,
      vendorName,
      poInvoiceNumber,
      orderConfirmationNumber,
      carrier,
      trackingNumber,
      unitCost,
      retailOverride,
      invoicePending,
      attachmentId,
      destinationType,
      destLocationId,
      nowIso,
      orderId,
    );

    // Optional prompt-driven ticket status update (e.g. Ready to Schedule / Open)
    if (explicitTicketStatus) {
      const legacy = mapSystemEffectToLegacyStatus(explicitTicketStatus.system_effect);
      db.prepare(
        "UPDATE jobs SET status_id = ?, status = ?, version = COALESCE(version, 1) + 1, updated_at = datetime('now') WHERE id = ?",
      ).run(explicitTicketStatus.id, legacy, String(freshOrder.job_id));
      db.prepare(
        `INSERT INTO ticket_status_history (id, ticket_id, status_id, note, changed_by, occurred_at, synced_at, sync_conflict)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
      ).run(
        randomUUID(),
        String(freshOrder.job_id),
        explicitTicketStatus.id,
        `Updated on parts receipt (${receivedQty}x ${freshOrder.part_name})`,
        actor.username,
        nowIso,
        nowIso,
      );
    }

    db.prepare(
      "INSERT INTO job_notes (job_id, content, created_by, occurred_at, synced_at) VALUES (?, ?, ?, ?, ?)",
    ).run(
      String(freshOrder.job_id),
      `Part Received: ${receivedQty}x ${freshOrder.part_name} (${destinationType.replace(/_/g, " ")})${isPartial ? ` · ${orderedQty - receivedQty} backordered` : ""}.`,
      actor.username,
      nowIso,
      nowIso,
    );

    const updatedOrder = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(orderId) as Record<string, unknown>;
    return {
      status: 200 as const,
      order: updatedOrder,
      backorder,
      createdMaterial,
      resolvedMaterialId,
      destLocationId,
      jobId: String(freshOrder.job_id),
    };
  });

  if ("error" in txResult) {
    return c.json({ error: txResult.error }, txResult.status);
  }

  // Mint serialized P-xxxx QR tracking labels when linked to a catalog material
  let mintedUnits: Array<Record<string, unknown>> = [];
  if (txResult.resolvedMaterialId && body.mint_qr_labels !== false) {
    try {
      mintedUnits = await mintPartUnits({
        materialId: txResult.resolvedMaterialId,
        qty: Math.min(25, Math.max(1, Math.round(receivedQty))),
        distributorName: vendorName,
        distributorInvoiceNumber: poInvoiceNumber,
        unitCost,
        locationId: txResult.destLocationId,
        actorName: actor.actorName,
      });
    } catch {
      // non-fatal if unit minting hits constraints
    }
  }

  // Push at most one idempotent grouped Bigcapital Vendor Bill when po_invoice_number is non-empty
  let vendorBillSync: Record<string, unknown> = { ok: false, skipped: true, reason: "no_invoice_number" };
  if (poInvoiceNumber) {
    vendorBillSync = await syncPartsQueueVendorBillToBigcapital({
      vendorName: vendorName || "Vendor",
      poInvoiceNumber,
    });
  }

  // Refresh order in case external_accounting_id was stamped
  const finalOrder = (await get<Record<string, unknown>>("SELECT * FROM parts_orders WHERE id = ?", [orderId])) || txResult.order;

  void emitWebhookEvent("part.received", {
    parts_order_id: orderId,
    job_id: txResult.jobId,
    part_name: finalOrder.part_name,
    part_number: finalOrder.part_number,
    received_qty: receivedQty,
    destination_type: destinationType,
  });

  await Promise.all([
    emitRealtimeEvent({ type: "parts_queue.updated", id: orderId, actor_mutation_id: clientMutationId || null }),
    ...(txResult.resolvedMaterialId
      ? [emitRealtimeEvent({ type: "inventory.updated", id: txResult.resolvedMaterialId, actor_mutation_id: clientMutationId || null })]
      : []),
    ...(explicitTicketStatus
      ? [emitRealtimeEvent({ type: "ticket.status_changed", id: txResult.jobId, actor_mutation_id: clientMutationId || null })]
      : []),
  ]);

  const responsePayload = {
    ok: true,
    order: redactWholesaleFields(finalOrder, allowCosts),
    backorder: txResult.backorder ? redactWholesaleFields(txResult.backorder, allowCosts) : null,
    created_material: txResult.createdMaterial ? redactWholesaleFields(txResult.createdMaterial, allowCosts) : null,
    minted_units: redactWholesaleFields(mintedUnits, allowCosts),
    vendor_bill_sync: vendorBillSync,
  };
  await storePartsQueueMutationResult(clientMutationId, session?.userId || "agent", c.req.path, responsePayload);

  return c.json(responsePayload, 200);
}

partsQueueUpgradeApp.post("/api/parts-orders/:id/mark-received", handleMarkReceived);
partsQueueUpgradeApp.post("/api/part-requests/:id/mark-received", handleMarkReceived);
