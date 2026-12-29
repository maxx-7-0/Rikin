import { randomUUID } from "node:crypto";
import { OpenAPIHono } from "../app-factory.js";
import { get, run, runInTransactionSync } from "../db.js";
import {
  canViewPartCost,
  checkPermission,
  findUnauthorizedCostWriteFields,
  getActorAttribution,
  redactWholesaleFields,
} from "../middleware/permissions.js";
import { emitWebhookEvent } from "../fsm-auth-webhooks.js";
import { ensurePartsBoxesSchema, nextPartCode } from "../fsm-parts-boxes.js";
import { ensurePartUnitsSchema, mintPartUnits } from "../fsm-part-units.js";
import { emitRealtimeEvent } from "../lib/realtime-bus.js";
import {
  ensureTicketWorkflowSchema,
  mapTicketStatusToLegacyJobStatus,
  resolveStatusByIdOrKey,
} from "./ticket-workflows.js";
import { createPartReceivedNotifications, ensureInAppNotificationsSchema } from "./in-app-notifications.js";
import { syncPartsQueueVendorBillToBigcapital } from "../services/bigcapitalSync.js";
import {
  applyMultiPartTicketGuardSync,
  getMainWarehouseIdSync,
  getOrCreateJobPartsBoxSync,
  mintInTransitUnitsForOrderSync,
  packUnitIntoJobBoxSync,
  recordPartUnitEventSync,
  resolveOrCreateMaterialSync,
  voidInTransitUnitsForOrderSync,
  type TicketGuardResult,
} from "../lib/parts-automation.js";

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
// 1. PULL FROM STOCK (FIFO Auto-Pick + Optional Manual unit_ids -> BO-xxxx)
// ════════════════════════════════════════════════════════════════════

async function handlePullFromStock(c: import("hono").Context) {
  const { session, errorResponse } = await checkPermission(c, [
    "action.inventory.receive_mint",
    "action.inventory.manage_boxes",
    "action.jobs.assign_dispatch",
  ]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();
  await ensurePartUnitsSchema();
  await ensurePartsBoxesSchema();
  await ensureInAppNotificationsSchema();

  const orderId = c.req.param("id") || "";
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload." }, 400);

  const allowCosts = await canViewPartCost(c);
  const clientMutationId = String(
    body.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();

  const replay = await checkPartsQueueMutationReplay(clientMutationId, allowCosts);
  if (replay) return c.json(replay, 200);

  const explicitMaterialId = String(body.material_id || "").trim();
  const explicitSourceLocId = String(body.source_location_id || "").trim();
  const rawAction = String(body.action || body.mode || "reserve_for_ticket").trim();
  const action = rawAction === "transfer_to_van" ? "transfer_to_van" : "reserve_for_ticket";
  const explicitDestLocId = body.destination_location_id || body.target_location_id
    ? String(body.destination_location_id || body.target_location_id).trim()
    : null;
  const qty = Number(body.quantity || 0);
  const explicitUnitIds = Array.isArray(body.unit_ids)
    ? (body.unit_ids as unknown[]).map((v) => String(v || "").trim()).filter(Boolean)
    : [];

  const actor = await getActorAttribution(c);
  const nowIso = new Date().toISOString();

  const txResult = runInTransactionSync((db) => {
    // Guardrail #1: Re-verify parts_orders status & received_qty INSIDE the transaction
    const order = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(orderId) as
      | Record<string, unknown>
      | undefined;
    if (!order) return { error: "Parts queue item not found.", status: 404 as const };
    const orderStatus = String(order.status || "");
    if (orderStatus === "received" || orderStatus === "fulfilled_from_stock" || orderStatus === "cancelled") {
      return {
        error: `Parts queue item is already ${orderStatus}.`,
        code: "ALREADY_FULFILLED",
        status: 409 as const,
      };
    }

    const pullQty = Number.isFinite(qty) && qty > 0 ? qty : Math.max(0.01, Number(order.quantity || 1) - Number(order.received_qty || 0));

    // Resolve material by explicit ID, order's material_id, explicit unit_ids, or normalized MPN
    let resolvedMat = resolveOrCreateMaterialSync(db, {
      materialId: explicitMaterialId || (order.material_id as string | null) || null,
      mpn: String(order.part_number || ""),
      supersededMpn: String(order.superseded_part_number || ""),
      createIfMissing: false,
    });
    if (!resolvedMat && explicitUnitIds.length > 0) {
      const firstUnit = db.prepare("SELECT material_id FROM part_units WHERE id = ?").get(explicitUnitIds[0]) as
        | { material_id: string }
        | undefined;
      if (firstUnit?.material_id) {
        resolvedMat = resolveOrCreateMaterialSync(db, { materialId: firstUnit.material_id, createIfMissing: false });
      }
    }
    if (!resolvedMat) {
      return { error: "Select a catalog material to pull from stock.", status: 400 as const };
    }
    const materialId = resolvedMat.id;

    // Resolve source location (defaults to Main Warehouse if omitted)
    let sourceLocationId = explicitSourceLocId || getMainWarehouseIdSync(db) || "";
    if (!sourceLocationId) {
      const anyLoc = db
        .prepare("SELECT location_id FROM location_stock WHERE material_id = ? AND quantity > 0 LIMIT 1")
        .get(materialId) as { location_id: string } | undefined;
      sourceLocationId = anyLoc?.location_id || "";
    }
    if (!sourceLocationId) {
      return { error: "Select a source warehouse or van location.", status: 400 as const };
    }

    // Check serialized part_units for this material (Guardrail #1: exclude units packed in active BO-xxxx boxes!)
    const totalSerializedCount = db
      .prepare("SELECT COUNT(*) AS n FROM part_units WHERE material_id = ?")
      .get(materialId) as { n: number };
    const hasSerializedUnits = Number(totalSerializedCount?.n ?? 0) > 0;

    const pickedUnits: Array<Record<string, unknown>> = [];

    if (explicitUnitIds.length > 0) {
      // Guardrail #1: Verify every manually picked P-xxxx unit is in_stock and NOT locked in an active BO-xxxx box
      for (const uid of explicitUnitIds) {
        const u = db
          .prepare(
            `SELECT pu.*, COALESCE(pb.status, '') AS active_box_status
             FROM part_units pu
             LEFT JOIN parts_boxes pb ON pb.id = pu.current_box_id
             WHERE pu.id = ?`,
          )
          .get(uid) as Record<string, unknown> | undefined;
        if (!u) {
          return { error: `Selected unit ${uid} was not found.`, status: 404 as const };
        }
        if (String(u.material_id) !== materialId) {
          return { error: `Selected unit ${u.unit_code} does not match catalog material ${resolvedMat.name}.`, status: 400 as const };
        }
        const isBoxedActive =
          Boolean(u.current_box_id) &&
          !["returned", "closed"].includes(String(u.active_box_status || "packed"));
        if (String(u.status) !== "in_stock" || isBoxedActive) {
          return {
            error: `Unit ${u.unit_code} is unavailable (status: ${u.status}${isBoxedActive ? ", packed in an active Parts Box" : ""}).`,
            code: "UNIT_UNAVAILABLE",
            status: 409 as const,
          };
        }
        pickedUnits.push(u);
      }
      if (pickedUnits.length < Math.ceil(pullQty) && Number.isInteger(pullQty)) {
        const sumPicked = pickedUnits.reduce((s, u) => s + Number(u.quantity || 1), 0);
        if (sumPicked < pullQty) {
          return {
            error: `Selected units total ${sumPicked}, which is less than requested quantity ${pullQty}.`,
            status: 400 as const,
          };
        }
      }
    } else if (hasSerializedUnits) {
      // Auto-pick oldest FIFO available unboxed in_stock P-xxxx units from sourceLocationId
      const fifoCandidates = db
        .prepare(
          `SELECT pu.*
           FROM part_units pu
           LEFT JOIN parts_boxes pb ON pb.id = pu.current_box_id
           WHERE pu.material_id = ?
             AND pu.status = 'in_stock'
             AND (pu.location_id = ? OR pu.location_id IS NULL)
             AND (pu.current_box_id IS NULL OR pu.current_box_id = '' OR COALESCE(pb.status, '') IN ('returned', 'closed'))
           ORDER BY pu.received_at ASC, pu.created_at ASC, pu.unit_code ASC`,
        )
        .all(materialId, sourceLocationId) as Array<Record<string, unknown>>;

      let accQty = 0;
      for (const cand of fifoCandidates) {
        if (accQty >= pullQty) break;
        pickedUnits.push(cand);
        accQty += Number(cand.quantity || 1);
      }

      // If serialized units exist at this location, verify enough unboxed units exist
      const availableUnboxedQty = fifoCandidates.reduce((s, u) => s + Number(u.quantity || 1), 0);
      const srcStockRow = db
        .prepare("SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?")
        .get(sourceLocationId, materialId) as { quantity: number } | undefined;
      const locStockQty = Number(srcStockRow?.quantity ?? 0);

      if (availableUnboxedQty < pullQty) {
        // Only fall back to legacy location_stock when zero serialized units are tracked at that location
        if (fifoCandidates.length > 0 || locStockQty < pullQty) {
          return {
            error: `Insufficient available unboxed stock at selected location (available: ${availableUnboxedQty}, requested: ${pullQty}).`,
            status: 400 as const,
          };
        }
      }
    }

    // Validate & decrement source location_stock cleanly
    const srcStock = db
      .prepare("SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?")
      .get(sourceLocationId, materialId) as { quantity: number } | undefined;
    const availableLocStock = Number(srcStock?.quantity ?? 0);
    if (!hasSerializedUnits && availableLocStock < pullQty) {
      return {
        error: `Insufficient stock at selected location (available: ${availableLocStock}, requested: ${pullQty}).`,
        status: 400 as const,
      };
    }

    const effectiveLocDecrement = Math.min(availableLocStock, pullQty);
    if (effectiveLocDecrement > 0 || srcStock) {
      const newSrcQty = Math.max(0, Math.round((availableLocStock - pullQty) * 1000) / 1000);
      db.prepare(
        `INSERT INTO location_stock (location_id, material_id, quantity, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')`,
      ).run(sourceLocationId, materialId, newSrcQty);
    }

    let destLocId: string | null = explicitDestLocId;
    let ticketLineId: string | null = null;
    let packedBox: { id: string; identifier: string; created: boolean } | null = null;
    const packedUnitsOut: Array<Record<string, unknown>> = [];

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
        return {
          error: "No assigned technician van found for transfer. Choose a destination van or reserve for ticket.",
          status: 400 as const,
        };
      }

      const dstStock = db
        .prepare("SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?")
        .get(destLocId, materialId) as { quantity: number } | undefined;
      const newDstQty = Math.round((Number(dstStock?.quantity ?? 0) + pullQty) * 1000) / 1000;
      db.prepare(
        `INSERT INTO location_stock (location_id, material_id, quantity, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')`,
      ).run(destLocId, materialId, newDstQty);

      for (const u of pickedUnits) {
        const uid = String(u.id);
        db.prepare(
          "UPDATE part_units SET location_id = ?, part_request_id = ?, job_id = ?, updated_at = datetime('now') WHERE id = ? AND status = 'in_stock'",
        ).run(destLocId, orderId, String(order.job_id), uid);
        recordPartUnitEventSync(db, {
          partUnitId: uid,
          eventType: "transferred",
          actorName: actor.actorName,
          locationId: destLocId,
          jobId: String(order.job_id),
          summary: "Pulled from stock and transferred to technician van",
          details: resolvedMat.part_number || resolvedMat.name,
        });
        const fresh = db.prepare("SELECT * FROM part_units WHERE id = ?").get(uid) as Record<string, unknown>;
        packedUnitsOut.push(fresh);
      }
    } else {
      // Reserve for Ticket -> Pack FIFO / picked P-xxxx unit(s) directly into job's BO-xxxx Parts Box!
      packedBox = getOrCreateJobPartsBoxSync(db, {
        jobId: String(order.job_id),
        actorName: actor.actorName,
        sourceLocationId,
      });

      for (const u of pickedUnits) {
        const uid = String(u.id);
        // Guardrail #1: Re-check unit status inside transaction before locking to box
        const lockCheck = db
          .prepare(
            "UPDATE part_units SET part_request_id = ?, updated_at = datetime('now') WHERE id = ? AND status = 'in_stock' AND (current_box_id IS NULL OR current_box_id = '')",
          )
          .run(orderId, uid);
        if (Number(lockCheck.changes ?? 0) === 0) {
          return {
            error: `Unit ${u.unit_code} was concurrently reserved by another operation.`,
            code: "UNIT_UNAVAILABLE",
            status: 409 as const,
          };
        }

        packUnitIntoJobBoxSync(db, {
          unitId: uid,
          unitCode: String(u.unit_code),
          materialId,
          partName: resolvedMat.name,
          partNumber: String(u.part_number || resolvedMat.part_number || ""),
          distributorName: String(u.distributor_name || resolvedMat.supplier || ""),
          distributorInvoiceNumber: String(u.distributor_invoice_number || ""),
          quantity: Number(u.quantity || 1),
          jobId: String(order.job_id),
          boxId: packedBox.id,
          boxIdentifier: packedBox.identifier,
          locationId: sourceLocationId,
          actorName: actor.actorName,
          summary: `Pulled from stock and packed into ${packedBox.identifier}`,
        });
        const fresh = db.prepare("SELECT * FROM part_units WHERE id = ?").get(uid) as Record<string, unknown>;
        packedUnitsOut.push({ ...fresh, box_identifier: packedBox.identifier });
      }

      // Attach ticket part line item snapshot cleanly
      const retailSnap =
        Number(resolvedMat.retail_price || 0) > 0
          ? Number(resolvedMat.retail_price)
          : Number(resolvedMat.unit_cost || 0);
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
        Number(resolvedMat.unit_cost || 0),
        Number(resolvedMat.unit_cost || 0),
        retailSnap,
        nowIso,
        nowIso,
      );
    }

    const sumRow = db
      .prepare("SELECT COALESCE(SUM(quantity), 0) AS total FROM location_stock WHERE material_id = ?")
      .get(materialId) as { total: number };
    db.prepare("UPDATE materials SET in_stock = ? WHERE id = ?").run(Number(sumRow?.total ?? 0), materialId);

    // Void any unreceived in_transit slots if this order happened to be ordered earlier before pulling from stock
    voidInTransitUnitsForOrderSync(db, orderId);

    db.prepare(
      `UPDATE parts_orders
       SET status = 'fulfilled_from_stock',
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
      resolvedMat.part_number || resolvedMat.sku || "",
      pullQty,
      action === "transfer_to_van" ? "direct_to_van" : "reserve_for_ticket",
      destLocId,
      nowIso,
      `Pulled ${pullQty}x from stock${packedBox ? ` into ${packedBox.identifier}` : ""}`,
      `Pulled ${pullQty}x from stock${packedBox ? ` (${packedBox.identifier})` : ""}`,
      orderId,
    );

    // Multi-Part Ticket Guard (handles 1 of N vs N of N -> Parts Received)
    const ticketGuard: TicketGuardResult = applyMultiPartTicketGuardSync(db, {
      jobId: String(order.job_id),
      partLabel: `${pullQty}× ${resolvedMat.name} (pulled from stock)`,
      boxIdentifier: packedBox?.identifier,
      actorName: actor.actorName,
      nowIso,
    });

    const updatedOrder = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(orderId) as Record<string, unknown>;
    return {
      status: 200 as const,
      order: updatedOrder,
      ticketLineId,
      jobId: String(order.job_id),
      materialId,
      partName: resolvedMat.name,
      partNumber: resolvedMat.part_number || String(order.part_number || ""),
      packedBox,
      packedUnits: packedUnitsOut,
      ticketGuard,
    };
  });

  if ("error" in txResult) {
    return c.json(
      { error: txResult.error, ...("code" in txResult && txResult.code ? { code: txResult.code } : {}) },
      txResult.status,
    );
  }

  // Trigger in-app notifications + part.received webhook
  await createPartReceivedNotifications({
    jobId: txResult.jobId,
    jobIdentifier: txResult.ticketGuard.jobIdentifier,
    boxCode: txResult.packedBox?.identifier || "",
    customerName: txResult.ticketGuard.customerName,
    mpn: txResult.partNumber,
    partName: txResult.partName,
    assignedTechnicianId: txResult.ticketGuard.assignedTechnicianId,
    actorMutationId: clientMutationId || null,
  });

  void emitWebhookEvent("part.received", {
    parts_order_id: orderId,
    job_id: txResult.jobId,
    job_identifier: txResult.ticketGuard.jobIdentifier,
    box_code: txResult.packedBox?.identifier || "",
    customer_name: txResult.ticketGuard.customerName,
    part_name: txResult.partName,
    part_number: txResult.partNumber,
    fulfilled_from_stock: true,
  });

  const responsePayload = {
    ok: true,
    action,
    order: redactWholesaleFields(txResult.order, allowCosts),
    ticket_line_id: txResult.ticketLineId,
    box: txResult.packedBox,
    packed_units: redactWholesaleFields(txResult.packedUnits, allowCosts),
    ticket_guard: txResult.ticketGuard,
  };
  await storePartsQueueMutationResult(clientMutationId, session?.userId || "agent", c.req.path, responsePayload);

  await Promise.all([
    emitRealtimeEvent({ type: "parts_queue.updated", id: orderId, actor_mutation_id: clientMutationId || null }),
    emitRealtimeEvent({ type: "inventory.updated", id: txResult.materialId, actor_mutation_id: clientMutationId || null }),
    emitRealtimeEvent({ type: "ticket.part_added", id: txResult.jobId, actor_mutation_id: clientMutationId || null }),
    ...(txResult.ticketGuard.transitionedToPartsReceived
      ? [emitRealtimeEvent({ type: "ticket.status_changed", id: txResult.jobId, actor_mutation_id: clientMutationId || null })]
      : []),
  ]);

  return c.json(responsePayload, 200);
}

partsQueueUpgradeApp.post("/api/parts-orders/:id/pull-from-stock", handlePullFromStock);
partsQueueUpgradeApp.post("/api/part-requests/:id/pull-from-stock", handlePullFromStock);

// ════════════════════════════════════════════════════════════════════
// 2. MARK ORDERED (Catalog Link/Create + Superseded MPN + In-Transit P-xxxx)
// ════════════════════════════════════════════════════════════════════

async function handleMarkOrdered(c: import("hono").Context) {
  const { session, errorResponse } = await checkPermission(c, [
    "action.inventory.receive_mint",
    "action.jobs.assign_dispatch",
  ]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();
  await ensurePartUnitsSchema();
  await ensurePartsBoxesSchema();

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

  const actor = await getActorAttribution(c);

  const txResult = runInTransactionSync((db) => {
    const existing = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(orderId) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return { error: "Parts queue item not found.", status: 404 as const };

    const invoiceMode = String(body.invoice_mode || (body.skip_invoice ? "skip_invoice" : "manual_invoice")).trim();
    const skipInvoice = invoiceMode === "skip_invoice" || body.skip_invoice === true;

    const explicitMatId =
      body.material_id !== undefined
        ? body.material_id
          ? String(body.material_id).trim()
          : null
        : (existing.material_id as string | null);

    const rawMpn =
      body.mpn !== undefined
        ? String(body.mpn).trim()
        : body.part_number !== undefined
          ? String(body.part_number).trim()
          : String(existing.part_number || "").trim();
    const supersededPartNumber = String(
      body.superseded_part_number ?? body.superseded_mpn ?? existing.superseded_part_number ?? "",
    ).trim();

    const vendorName = String(
      body.vendor_name ?? body.vendor ?? body.supplier ?? existing.vendor_name ?? existing.supplier ?? "",
    ).trim();
    const poInvoiceNumber = skipInvoice
      ? ""
      : String(body.po_invoice_number ?? body.invoice_number ?? existing.po_invoice_number ?? "").trim();
    const orderConfirmationNumber = String(
      body.order_confirmation_number ?? existing.order_confirmation_number ?? "",
    ).trim();
    const carrier = String(body.carrier ?? existing.carrier ?? "").trim();
    const trackingNumber = String(body.tracking_number ?? existing.tracking_number ?? "").trim();
    const etaDate = String(body.expected_eta ?? body.eta_date ?? existing.eta_date ?? "").trim();
    const notes = body.notes !== undefined ? String(body.notes).trim().slice(0, 500) : String(existing.notes || "");
    const attachmentId =
      body.attachment_id || body.invoice_attachment_id
        ? String(body.attachment_id || body.invoice_attachment_id).trim()
        : (existing.attachment_id as string | null) || null;
    const unitCost =
      allowCosts && body.unit_cost !== undefined && body.unit_cost !== null && body.unit_cost !== ""
        ? Math.max(0, Number(body.unit_cost))
        : Number(existing.unit_cost || 0);
    const retailOverride =
      body.retail_price_override !== undefined &&
      body.retail_price_override !== null &&
      body.retail_price_override !== ""
        ? Math.max(0, Number(body.retail_price_override))
        : existing.retail_price_override != null
          ? Number(existing.retail_price_override)
          : null;

    // Ensure catalog MPN exists (link or create cleanly) & record superseded MPN into materials.alternate_mpns
    const resolvedMat =
      explicitMatId || rawMpn || supersededPartNumber
        ? resolveOrCreateMaterialSync(db, {
            materialId: explicitMatId,
            mpn: rawMpn,
            supersededMpn: supersededPartNumber,
            name: String(existing.part_name || rawMpn || "Ordered Part"),
            supplier: vendorName,
            unitCost,
            retailPrice: retailOverride,
            createIfMissing: Boolean(rawMpn || explicitMatId),
          })
        : null;

    const finalMaterialId = resolvedMat?.id ?? explicitMatId ?? null;
    const finalPartNumber = rawMpn || resolvedMat?.part_number || resolvedMat?.sku || "";

    const invoicePending = skipInvoice || !poInvoiceNumber ? 1 : 0;
    const orderedAt = existing.ordered_at ? String(existing.ordered_at) : new Date().toISOString();

    db.prepare(
      `UPDATE parts_orders
       SET status = 'ordered',
           material_id = ?,
           part_number = ?,
           superseded_part_number = ?,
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
       WHERE id = ?`,
    ).run(
      finalMaterialId,
      finalPartNumber,
      supersededPartNumber,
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
    );

    // Create corresponding In Transit P-xxxx unit slot(s) linked via part_request_id & job_id
    // (strictly without modifying location_stock or materials.in_stock!)
    let inTransitUnits: Array<{ id: string; unit_code: string }> = [];
    if (finalMaterialId) {
      inTransitUnits = mintInTransitUnitsForOrderSync(db, {
        partRequestId: orderId,
        jobId: String(existing.job_id),
        materialId: finalMaterialId,
        partNumber: finalPartNumber,
        quantity: Number(existing.quantity || 1),
        distributorName: vendorName,
        invoiceNumber: poInvoiceNumber,
        unitCost,
        expectedEta: etaDate,
        trackingNumber,
        attachmentId,
        actorName: actor.actorName,
        notes,
      });
    }

    db.prepare("INSERT INTO job_notes (job_id, content) VALUES (?, ?)").run(
      String(existing.job_id),
      `Part Ordered: ${existing.quantity}x ${existing.part_name}${vendorName ? ` via ${vendorName}` : ""}${etaDate ? ` (ETA ${etaDate})` : ""}${inTransitUnits.length > 0 ? ` · In Transit: ${inTransitUnits.map((u) => u.unit_code).join(", ")}` : ""}${invoicePending ? " · Invoice Pending" : ""}.`,
    );

    const updated = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(orderId) as Record<string, unknown>;
    return {
      status: 200 as const,
      order: updated,
      materialId: finalMaterialId,
      inTransitUnits,
    };
  });

  if ("error" in txResult) {
    return c.json({ error: txResult.error }, txResult.status);
  }

  const responsePayload = {
    ok: true,
    order: redactWholesaleFields(txResult.order, allowCosts),
    in_transit_units: txResult.inTransitUnits,
  };
  await storePartsQueueMutationResult(clientMutationId, session?.userId || "agent", c.req.path, responsePayload);
  await Promise.all([
    emitRealtimeEvent({ type: "parts_queue.updated", id: orderId, actor_mutation_id: clientMutationId || null }),
    ...(txResult.materialId
      ? [emitRealtimeEvent({ type: "inventory.updated", id: txResult.materialId, actor_mutation_id: clientMutationId || null })]
      : []),
  ]);

  return c.json(responsePayload, 200);
}

partsQueueUpgradeApp.post("/api/parts-orders/:id/mark-ordered", handleMarkOrdered);
partsQueueUpgradeApp.post("/api/part-requests/:id/mark-ordered", handleMarkOrdered);

// ════════════════════════════════════════════════════════════════════
// 2b. CANCEL PART REQUEST (Voids Unreceived In-Transit Unit Slots)
// ════════════════════════════════════════════════════════════════════

async function handleCancelPartOrder(c: import("hono").Context) {
  const { errorResponse } = await checkPermission(c, [
    "action.inventory.receive_mint",
    "action.jobs.assign_dispatch",
  ]);
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();
  await ensurePartUnitsSchema();

  const orderId = c.req.param("id") || "";
  const txResult = runInTransactionSync((db) => {
    const existing = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(orderId) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return { error: "Parts queue item not found.", status: 404 as const };
    if (existing.status === "received" || existing.status === "fulfilled_from_stock") {
      return { error: `Cannot cancel a part order already ${existing.status}.`, status: 400 as const };
    }

    const voidedCount = voidInTransitUnitsForOrderSync(db, orderId);
    db.prepare("UPDATE parts_orders SET status = 'cancelled' WHERE id = ?").run(orderId);
    const updated = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(orderId) as Record<string, unknown>;
    return { status: 200 as const, order: updated, voidedCount };
  });

  if ("error" in txResult) return c.json({ error: txResult.error }, txResult.status);
  await Promise.all([
    emitRealtimeEvent({ type: "parts_queue.updated", id: orderId }),
    emitRealtimeEvent({ type: "inventory.updated", id: orderId }),
  ]);
  const allowCosts = await canViewPartCost(c);
  return c.json(
    {
      ok: true,
      order: redactWholesaleFields(txResult.order, allowCosts),
      voided_in_transit_units: txResult.voidedCount,
    },
    200,
  );
}

partsQueueUpgradeApp.post("/api/parts-orders/:id/cancel", handleCancelPartOrder);
partsQueueUpgradeApp.post("/api/part-requests/:id/cancel", handleCancelPartOrder);

// ════════════════════════════════════════════════════════════════════
// 3. MARK RECEIVED (Legacy Compatible + In-Transit Promotion Without Duplicates)
// ════════════════════════════════════════════════════════════════════

async function handleMarkReceived(c: import("hono").Context) {
  const { session, errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
  if (errorResponse) return errorResponse;
  await ensureTicketWorkflowSchema();
  await ensurePartUnitsSchema();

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
    } else if (resolvedMaterialId && createMatObj) {
      // Update pricing if caller provided create_material metadata on a material already auto-created on Mark Ordered
      const matRetail =
        createMatObj.retail_price !== undefined && createMatObj.retail_price !== null && createMatObj.retail_price !== ""
          ? Math.max(0, Number(createMatObj.retail_price))
          : null;
      if (matRetail !== null) {
        db.prepare("UPDATE materials SET retail_price = ? WHERE id = ?").run(matRetail, resolvedMaterialId);
      }
      createdMaterial = db.prepare("SELECT * FROM materials WHERE id = ?").get(resolvedMaterialId) as Record<string, unknown>;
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

    // Promote existing In-Transit P-xxxx units tied to this order without minting duplicates
    const promotedUnits: Array<Record<string, unknown>> = [];
    const existingInTransit = db
      .prepare("SELECT * FROM part_units WHERE part_request_id = ? AND status = 'in_transit' ORDER BY created_at ASC, unit_code ASC")
      .all(orderId) as Array<Record<string, unknown>>;

    let toPromoteCount = Math.min(25, Math.max(0, Math.round(receivedQty)));
    for (const u of existingInTransit) {
      if (toPromoteCount <= 0) break;
      const uid = String(u.id);
      const upd = db
        .prepare(
          `UPDATE part_units
           SET status = 'in_stock',
               material_id = COALESCE(?, material_id),
               distributor_name = CASE WHEN ? != '' THEN ? ELSE distributor_name END,
               distributor_invoice_number = CASE WHEN ? != '' THEN ? ELSE distributor_invoice_number END,
               unit_cost = ?,
               location_id = COALESCE(?, location_id),
               attachment_id = COALESCE(?, attachment_id),
               received_at = ?,
               updated_at = datetime('now')
           WHERE id = ? AND status = 'in_transit'`,
        )
        .run(
          resolvedMaterialId,
          vendorName,
          vendorName,
          poInvoiceNumber,
          poInvoiceNumber,
          unitCost,
          destLocationId,
          attachmentId,
          nowIso,
          uid,
        );
      if (Number(upd.changes ?? 0) > 0) {
        recordPartUnitEventSync(db, {
          partUnitId: uid,
          eventType: "received",
          actorName: actor.actorName,
          locationId: destLocationId,
          jobId: String(freshOrder.job_id),
          summary: "Received at warehouse (promoted from In Transit)",
          details: [vendorName, poInvoiceNumber ? `Inv #${poInvoiceNumber}` : ""].filter(Boolean).join(" · "),
        });
        const freshUnit = db.prepare("SELECT * FROM part_units WHERE id = ?").get(uid) as Record<string, unknown>;
        promotedUnits.push(freshUnit);
        toPromoteCount -= 1;
      }
    }

    // Handle partial receipt backorder split (preserving existing API contract for backorder callers)
    let backorder: Record<string, unknown> | null = null;
    const isPartial = receivedQty < orderedQty;
    if (isPartial) {
      const remainingQty = Math.round((orderedQty - receivedQty) * 1000) / 1000;
      const backorderId = randomUUID();
      db.prepare(
        `INSERT INTO parts_orders
          (id, job_id, material_id, part_name, part_number, superseded_part_number, quantity, requested_by_technician_id, destination_location_id,
           status, supplier, vendor_name, po_invoice_number, order_confirmation_number, carrier, tracking_number, eta_date,
           unit_cost, retail_price_override, invoice_pending, urgency, equipment_model, equipment_serial, notes, ordered_at, parent_order_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ordered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        backorderId,
        String(freshOrder.job_id),
        resolvedMaterialId,
        String(freshOrder.part_name),
        linkedMat?.part_number || String(freshOrder.part_number || ""),
        String(freshOrder.superseded_part_number || ""),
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
      // Reassign any remaining unpromoted in_transit units onto the backorder row
      db.prepare("UPDATE part_units SET part_request_id = ? WHERE part_request_id = ? AND status = 'in_transit'").run(
        backorderId,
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
      const legacy = mapTicketStatusToLegacyJobStatus(explicitTicketStatus.key, explicitTicketStatus.system_effect);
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
      promotedUnits,
      remainingToMint: toPromoteCount,
    };
  });

  if ("error" in txResult) {
    return c.json({ error: txResult.error }, txResult.status);
  }

  // Only mint new serialized P-xxxx QR labels if no in_transit slots already covered the received quantity
  let mintedUnits: Array<Record<string, unknown>> = [...txResult.promotedUnits];
  if (txResult.resolvedMaterialId && body.mint_qr_labels !== false && txResult.remainingToMint > 0) {
    try {
      const newlyMinted = await mintPartUnits({
        materialId: txResult.resolvedMaterialId,
        qty: txResult.remainingToMint,
        distributorName: vendorName,
        distributorInvoiceNumber: poInvoiceNumber,
        unitCost,
        locationId: txResult.destLocationId,
        actorName: actor.actorName,
      });
      mintedUnits = [...mintedUnits, ...newlyMinted];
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
