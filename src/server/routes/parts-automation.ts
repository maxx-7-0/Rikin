import { randomUUID } from "node:crypto";
import { OpenAPIHono } from "../app-factory.js";
import { get, runInTransactionSync } from "../db.js";
import {
  canViewPartCost,
  checkPermission,
  findUnauthorizedCostWriteFields,
  getActorAttribution,
  redactWholesaleFields,
} from "../middleware/permissions.js";
import { emitWebhookEvent } from "../fsm-auth-webhooks.js";
import { ensurePartUnitsSchema } from "../fsm-part-units.js";
import { ensurePartsBoxesSchema } from "../fsm-parts-boxes.js";
import { ensureTicketWorkflowSchema } from "./ticket-workflows.js";
import { createPartReceivedNotifications, ensureInAppNotificationsSchema } from "./in-app-notifications.js";
import { emitRealtimeEvent } from "../lib/realtime-bus.js";
import {
  ensureInventoryPricingSchema,
  sanitizeNullablePositivePrice,
} from "../lib/inventory-pricing.js";
import {
  applyMultiPartTicketGuardSync,
  checkDuplicateInvoiceForMpnSync,
  collectNormalizedMpns,
  getMainWarehouseIdSync,
  getOrCreateJobPartsBoxSync,
  isTerminalJobStatus,
  nextPartUnitCodeSync,
  normalizeInvoiceNo,
  normalizeMpn,
  packUnitIntoJobBoxSync,
  recordPartUnitEventSync,
  resolveOrCreateMaterialSync,
  syncLocationStockSync,
  urgencyRank,
  vendorsOverlap,
  type TicketGuardResult,
} from "../lib/parts-automation.js";

export const partsAutomationApp = new OpenAPIHono();

interface MatchCandidate {
  part_request_id: string;
  job_id: string;
  job_identifier: string;
  customer_name: string;
  part_name: string;
  part_number: string;
  superseded_part_number: string;
  status: string;
  urgency: string;
  urgency_rank: number;
  requested_at: string;
  vendor_name: string;
  po_invoice_number: string;
  quantity: number;
  received_qty: number;
  remaining_qty: number;
  in_transit_unit_count: number;
  match_tier: 1 | 2 | 3;
  match_reason: string;
}

interface ProposedAllocation {
  destination: "job_box" | "main_warehouse";
  part_request_id: string | null;
  job_id: string | null;
  job_identifier: string | null;
  customer_name: string | null;
  quantity: number;
  match_tier: 1 | 2 | 3 | 4;
  match_reason: string;
}

// ════════════════════════════════════════════════════════════════════
// 1. POST /api/inventory/match-incoming (Unified 4-Tier Auto-Matcher)
// ════════════════════════════════════════════════════════════════════

partsAutomationApp.post("/api/inventory/match-incoming", async (c) => {
  const { errorResponse } = await checkPermission(c, [
    "action.inventory.receive_mint",
    "action.inventory.manage_boxes",
    "action.jobs.assign_dispatch",
  ]);
  if (errorResponse) return errorResponse;

  await ensureTicketWorkflowSchema();
  await ensurePartUnitsSchema();
  await ensurePartsBoxesSchema();
  await ensureInventoryPricingSchema();

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload." }, 400);

  const allowCosts = await canViewPartCost(c);
  const headerDistributor = String(body.distributor_name ?? body.vendor_name ?? "").trim();
  const headerInvoice = String(body.distributor_invoice_number ?? body.invoice_number ?? "").trim();
  const headerPoRef = String(body.po_reference ?? body.po_number ?? "").trim();

  const rawLines = Array.isArray(body.lines)
    ? (body.lines as Array<Record<string, unknown>>)
    : body.mpn || body.scanned_unit_code || body.part_unit_id
      ? [body]
      : [];

  if (rawLines.length === 0) {
    return c.json({ error: "Provide at least one incoming line or scanned unit to match." }, 400);
  }
  if (rawLines.length > 200) {
    return c.json({ error: "Maximum 200 lines per match request." }, 400);
  }

  const result = runInTransactionSync((db) => {
    const openOrders = db
      .prepare(
        `SELECT po.*,
                j.identifier AS job_identifier,
                j.status AS job_status,
                COALESCE(ts.system_effect, 'open') AS job_system_effect,
                COALESCE(c.name, '') AS customer_name,
                COALESCE(m.part_number, '') AS mat_part_number,
                COALESCE(m.alternate_mpns, '') AS mat_alternate_mpns,
                COALESCE(m.sku, '') AS mat_sku
         FROM parts_orders po
         JOIN jobs j ON j.id = po.job_id
         LEFT JOIN ticket_statuses ts ON ts.id = j.status_id
         LEFT JOIN customers c ON c.id = j.customer_id
         LEFT JOIN materials m ON m.id = po.material_id
         WHERE po.status IN ('requested', 'ordered', 'partially_received')`,
      )
      .all() as Array<Record<string, unknown>>;

    const activeOpenOrders = openOrders.filter(
      (o) =>
        !isTerminalJobStatus(String(o.job_status || ""), String(o.job_system_effect || "")) &&
        Math.max(0, Number(o.quantity || 0) - Number(o.received_qty || 0)) > 0,
    );

    const inTransitCounts = db
      .prepare(
        "SELECT part_request_id, COUNT(*) AS cnt FROM part_units WHERE status = 'in_transit' AND part_request_id IS NOT NULL GROUP BY part_request_id",
      )
      .all() as Array<{ part_request_id: string; cnt: number }>;
    const inTransitByReq = new Map(inTransitCounts.map((r) => [r.part_request_id, Number(r.cnt || 0)]));

    const allMaterials = db
      .prepare(
        `SELECT id, name, COALESCE(part_number, '') AS part_number, COALESCE(sku, '') AS sku,
                COALESCE(alternate_mpns, '') AS alternate_mpns, COALESCE(unit, 'ea') AS unit,
                COALESCE(unit_cost, 0) AS unit_cost, list_price,
                COALESCE(retail_price, 0) AS retail_price,
                COALESCE(pricing_mode, 'msrp') AS pricing_mode
         FROM materials`,
      )
      .all() as Array<{
      id: string;
      name: string;
      part_number: string;
      sku: string;
      alternate_mpns: string;
      unit: string;
      unit_cost: number;
      list_price: number | null;
      retail_price: number;
      pricing_mode: string;
    }>;

    // Track remaining demand across multiple lines in the same batch so two identical lines don't double-allocate
    const remainingDemandByOrderId = new Map<string, number>();
    for (const o of activeOpenOrders) {
      remainingDemandByOrderId.set(
        String(o.id),
        Math.max(0, Math.round((Number(o.quantity || 0) - Number(o.received_qty || 0)) * 1000) / 1000),
      );
    }

    const matchedLines = rawLines.map((line, idx) => {
      let mpn = String(line.mpn ?? line.part_number ?? "").trim();
      let description = String(line.description ?? line.part_name ?? "").trim();
      let qty = Number(line.quantity ?? 1);
      let unitCost = Number(line.unit_cost ?? 0);
      let listPrice = sanitizeNullablePositivePrice(line.list_price);
      let lineDistributor = String(line.distributor_name ?? line.vendor_name ?? headerDistributor).trim();
      let lineInvoice = String(line.distributor_invoice_number ?? line.invoice_number ?? headerInvoice).trim();
      const linePoRef = String(line.po_reference ?? line.po_number ?? headerPoRef).trim();
      let scannedUnit: Record<string, unknown> | null = null;
      let directRequestId: string | null = null;

      // Support scanning an In Transit P-xxxx unit directly
      const scannedCode = String(line.scanned_unit_code || "").trim();
      const scannedUnitId = String(line.part_unit_id || "").trim();
      if (scannedCode || scannedUnitId) {
        const u = (
          scannedUnitId
            ? db.prepare("SELECT * FROM part_units WHERE id = ?").get(scannedUnitId)
            : db.prepare("SELECT * FROM part_units WHERE upper(unit_code) = upper(?)").get(scannedCode)
        ) as Record<string, unknown> | undefined;
        if (u) {
          scannedUnit = u;
          if (!mpn) mpn = String(u.part_number || "");
          if (!lineDistributor) lineDistributor = String(u.distributor_name || "");
          if (!lineInvoice) lineInvoice = String(u.distributor_invoice_number || "");
          if (!line.quantity) qty = Number(u.quantity || 1);
          if (line.unit_cost === undefined) unitCost = Number(u.unit_cost || 0);
          if (u.part_request_id) directRequestId = String(u.part_request_id);
        }
      }

      if (!Number.isFinite(qty) || qty <= 0) qty = 1;
      const normMpn = normalizeMpn(mpn);
      const normInv = normalizeInvoiceNo(lineInvoice);
      const normPo = normalizeInvoiceNo(linePoRef);

      // Catalog resolution via normalized MPN / alternate_mpns
      const matchedCatalog = normMpn
        ? allMaterials.find((m) => collectNormalizedMpns(m.part_number, null, m.alternate_mpns, m.sku).has(normMpn)) ||
          null
        : null;

      if (!description && matchedCatalog) description = matchedCatalog.name;

      // Evaluate all open waiting orders against Tiers 1–3
      const candidates: MatchCandidate[] = [];
      for (const o of activeOpenOrders) {
        const orderId = String(o.id);
        const rem = remainingDemandByOrderId.get(orderId) ?? 0;
        if (rem <= 0) continue;

        const orderMpnSet = collectNormalizedMpns(
          String(o.part_number || o.mat_part_number || ""),
          String(o.superseded_part_number || ""),
          String(o.mat_alternate_mpns || ""),
          String(o.mat_sku || ""),
        );
        const isDirectScanMatch = Boolean(directRequestId && orderId === directRequestId);
        const isMpnMatch = Boolean(normMpn && orderMpnSet.has(normMpn));
        if (!isDirectScanMatch && !isMpnMatch) continue;

        const status = String(o.status || "");
        const orderVendor = String(o.vendor_name || o.supplier || "").trim();
        const orderInv = normalizeInvoiceNo(String(o.po_invoice_number || ""));
        const orderConf = normalizeInvoiceNo(String(o.order_confirmation_number || ""));

        let tier: 1 | 2 | 3 = 3;
        let reason = "Normalized MPN match on open part request";

        const isOrderedState = status === "ordered" || status === "partially_received";
        const invoiceMatches =
          isOrderedState &&
          ((normInv && (orderInv === normInv || orderConf === normInv)) ||
            (normPo && (orderInv === normPo || orderConf === normPo)));

        if (isDirectScanMatch || invoiceMatches) {
          tier = 1;
          reason = isDirectScanMatch
            ? "Direct In Transit unit scan match"
            : `Exact Invoice/PO # (${lineInvoice || linePoRef}) + MPN match`;
        } else if (isOrderedState && lineDistributor && orderVendor && vendorsOverlap(lineDistributor, orderVendor)) {
          tier = 2;
          reason = `Normalized MPN + vendor match (${orderVendor})`;
        } else {
          tier = 3;
          reason =
            status === "requested"
              ? "Normalized MPN match on Requested queue item"
              : "Normalized MPN match on open Ordered item";
        }

        candidates.push({
          part_request_id: orderId,
          job_id: String(o.job_id),
          job_identifier: String(o.job_identifier || ""),
          customer_name: String(o.customer_name || ""),
          part_name: String(o.part_name || ""),
          part_number: String(o.part_number || ""),
          superseded_part_number: String(o.superseded_part_number || ""),
          status,
          urgency: String(o.urgency || "normal"),
          urgency_rank: urgencyRank(String(o.urgency || "normal")),
          requested_at: String(o.requested_at || ""),
          vendor_name: orderVendor,
          po_invoice_number: String(o.po_invoice_number || ""),
          quantity: Number(o.quantity || 1),
          received_qty: Number(o.received_qty || 0),
          remaining_qty: rem,
          in_transit_unit_count: inTransitByReq.get(orderId) || 0,
          match_tier: tier,
          match_reason: reason,
        });
      }

      // Sort strictly by Tier ASC, then Urgency (urgent > high > normal > low), then FIFO (oldest requested_at ASC)
      candidates.sort((a, b) => {
        if (a.match_tier !== b.match_tier) return a.match_tier - b.match_tier;
        if (a.urgency_rank !== b.urgency_rank) return a.urgency_rank - b.urgency_rank;
        return a.requested_at.localeCompare(b.requested_at);
      });

      const totalOpenDemand = candidates.reduce((sum, cand) => sum + cand.remaining_qty, 0);
      const hasCollision = candidates.length >= 2 && qty < totalOpenDemand;

      // Build default proposed allocations (handling partial shipments & over-shipments automatically)
      const allocations: ProposedAllocation[] = [];
      let unallocated = qty;

      for (const cand of candidates) {
        if (unallocated <= 0) break;
        const take = Math.min(unallocated, cand.remaining_qty);
        if (take <= 0) continue;
        allocations.push({
          destination: "job_box",
          part_request_id: cand.part_request_id,
          job_id: cand.job_id,
          job_identifier: cand.job_identifier,
          customer_name: cand.customer_name,
          quantity: Math.round(take * 1000) / 1000,
          match_tier: cand.match_tier,
          match_reason: cand.match_reason,
        });
        remainingDemandByOrderId.set(
          cand.part_request_id,
          Math.max(0, Math.round((cand.remaining_qty - take) * 1000) / 1000),
        );
        unallocated = Math.max(0, Math.round((unallocated - take) * 1000) / 1000);
      }

      // Tier 4 or over-shipment remainder -> Main Warehouse shelf stock
      if (unallocated > 0) {
        allocations.push({
          destination: "main_warehouse",
          part_request_id: null,
          job_id: null,
          job_identifier: null,
          customer_name: null,
          quantity: unallocated,
          match_tier: 4,
          match_reason:
            candidates.length > 0
              ? "Over-shipment surplus routed to Main Warehouse shelf stock"
              : "No open part requests — routed to Main Warehouse shelf stock",
        });
      }

      // Safeguard #1: Duplicate Invoice Guard strictly excludes in_transit units
      const duplicateCheck = checkDuplicateInvoiceForMpnSync(db, {
        mpn,
        distributorName: lineDistributor,
        invoiceNumber: lineInvoice,
        incomingQty: qty,
      });

      const primaryTier: 1 | 2 | 3 | 4 = candidates[0]?.match_tier ?? 4;

      return {
        line_id: String(line.line_id || `line-${idx + 1}`),
        mpn,
        normalized_mpn: normMpn,
        description,
        quantity: qty,
        unit_cost: unitCost,
        list_price: listPrice ?? sanitizeNullablePositivePrice(matchedCatalog?.list_price),
        distributor_name: lineDistributor,
        distributor_invoice_number: lineInvoice,
        catalog_material: matchedCatalog,
        scanned_unit: scannedUnit
          ? {
              id: scannedUnit.id,
              unit_code: scannedUnit.unit_code,
              status: scannedUnit.status,
              part_request_id: scannedUnit.part_request_id,
              job_id: scannedUnit.job_id,
            }
          : null,
        match_tier: primaryTier,
        has_collision: hasCollision,
        total_open_demand: totalOpenDemand,
        candidates,
        allocations,
        duplicate_warning: duplicateCheck.isDuplicate,
        duplicate_details: duplicateCheck.isDuplicate ? duplicateCheck : null,
      };
    });

    return {
      ok: true,
      has_any_duplicate_warning: matchedLines.some((l) => l.duplicate_warning),
      has_any_collision: matchedLines.some((l) => l.has_collision),
      lines: matchedLines,
    };
  });

  return c.json(redactWholesaleFields(result, allowCosts), 200);
});

// ════════════════════════════════════════════════════════════════════
// 2. POST /api/inventory/confirm-incoming (Single-Transaction Atomic Commit)
// ════════════════════════════════════════════════════════════════════

partsAutomationApp.post("/api/inventory/confirm-incoming", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
  if (errorResponse) return errorResponse;

  await ensureTicketWorkflowSchema();
  await ensurePartUnitsSchema();
  await ensurePartsBoxesSchema();
  await ensureInAppNotificationsSchema();
  await ensureInventoryPricingSchema();

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: "Invalid JSON payload." }, 400);

  const allowCosts = await canViewPartCost(c);
  const badHeaderCost = findUnauthorizedCostWriteFields(body, allowCosts);
  if (badHeaderCost.length > 0) {
    return c.json(
      { error: `Permission denied: cannot modify restricted cost field(s): ${badHeaderCost.join(", ")}`, code: "FORBIDDEN" },
      403,
    );
  }

  const rawLines = Array.isArray(body.lines) ? (body.lines as Array<Record<string, unknown>>) : [];
  if (rawLines.length === 0) {
    return c.json({ error: "Provide at least one confirmed line item." }, 400);
  }
  if (rawLines.length > 200) {
    return c.json({ error: "Maximum 200 lines per confirmation." }, 400);
  }
  for (const line of rawLines) {
    const badLineCost = findUnauthorizedCostWriteFields(line, allowCosts);
    if (badLineCost.length > 0) {
      return c.json(
        { error: `Permission denied: cannot modify restricted cost field(s): ${badLineCost.join(", ")}`, code: "FORBIDDEN" },
        403,
      );
    }
  }

  const headerDistributor = String(body.distributor_name ?? body.vendor_name ?? "").trim();
  const headerInvoice = String(body.distributor_invoice_number ?? body.invoice_number ?? "").trim();
  const headerAttachmentId = body.attachment_id ? String(body.attachment_id).trim() : null;
  const headerLocationId = body.location_id ? String(body.location_id).trim() : null;
  const allowDuplicateOverride = body.allow_duplicate_override === true;
  const clientMutationId = String(
    body.client_mutation_id || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();

  const actor = await getActorAttribution(c);
  const nowIso = new Date().toISOString();

  const txResult = runInTransactionSync((db) => {
    const warehouseId = headerLocationId || getMainWarehouseIdSync(db);

    // ── Pre-flight Duplicate Invoice Check inside Transaction (Safeguard #1) ──
    if (!allowDuplicateOverride) {
      for (const line of rawLines) {
        const lineMpn = String(line.mpn ?? line.part_number ?? "").trim();
        const lineDist = String(line.distributor_name ?? line.vendor_name ?? headerDistributor).trim();
        const lineInv = String(line.distributor_invoice_number ?? line.invoice_number ?? headerInvoice).trim();
        const lineQty = Number(line.quantity ?? 0);
        if (!lineMpn || lineQty <= 0) continue;

        const dup = checkDuplicateInvoiceForMpnSync(db, {
          mpn: lineMpn,
          distributorName: lineDist,
          invoiceNumber: lineInv,
          incomingQty: lineQty,
        });
        if (dup.isDuplicate) {
          return {
            error: dup.message,
            code: "DUPLICATE_INVOICE",
            duplicate: dup,
            status: 409 as const,
          };
        }
      }
    }

    const processedUnits: Array<Record<string, unknown>> = [];
    const updatedOrders: Array<Record<string, unknown>> = [];
    const boxesTouched = new Map<string, { id: string; identifier: string; job_id: string }>();
    const notificationQueue: Array<{
      jobId: string;
      jobIdentifier: string;
      customerName: string;
      assignedTechnicianId: string | null;
      boxCode: string;
      mpn: string;
      partName: string;
      partsOrderId: string;
      receivedQty: number;
    }> = [];
    const ticketGuards = new Map<string, TicketGuardResult>();
    const materialIdsTouched = new Set<string>();

    for (const line of rawLines) {
      const mpn = String(line.mpn ?? line.part_number ?? "").trim();
      const description = String(line.description ?? line.part_name ?? mpn).trim();
      const lineQty = Number(line.quantity ?? 0);
      if (!mpn || !Number.isFinite(lineQty) || lineQty <= 0 || lineQty > 500) {
        return { error: `Invalid MPN or quantity for incoming line (${mpn || "empty"}).`, status: 400 as const };
      }

      const lineDistributor = String(line.distributor_name ?? line.vendor_name ?? headerDistributor).trim();
      const lineInvoice = String(line.distributor_invoice_number ?? line.invoice_number ?? headerInvoice).trim();
      const lineAttachmentId = line.attachment_id ? String(line.attachment_id).trim() : headerAttachmentId;
      const lineUnitCost = allowCosts && line.unit_cost !== undefined ? Math.max(0, Number(line.unit_cost) || 0) : 0;
      const lineListPrice = sanitizeNullablePositivePrice(line.list_price);
      const lineNotes = String(line.notes || "").trim();
      const preferredScannedUnitId = line.part_unit_id ? String(line.part_unit_id).trim() : null;

      const resolvedMat = resolveOrCreateMaterialSync(db, {
        materialId: line.material_id ? String(line.material_id).trim() : null,
        mpn,
        name: description || mpn,
        supplier: lineDistributor,
        unit: line.unit ? String(line.unit).trim() : "ea",
        unitCost: lineUnitCost,
        listPrice: lineListPrice,
        allowCostWrite: allowCosts,
        createIfMissing: true,
      });
      if (!resolvedMat) {
        return { error: `Could not resolve catalog material for ${mpn}.`, status: 400 as const };
      }
      materialIdsTouched.add(resolvedMat.id);

      const rawAllocations = Array.isArray(line.allocations)
        ? (line.allocations as Array<Record<string, unknown>>)
        : [
            {
              destination: line.part_request_id ? "job_box" : "main_warehouse",
              part_request_id: line.part_request_id || null,
              quantity: lineQty,
            },
          ];

      for (const alloc of rawAllocations) {
        const allocQty = Number(alloc.quantity ?? 0);
        if (!Number.isFinite(allocQty) || allocQty <= 0) continue;

        const dest = String(alloc.destination || (alloc.part_request_id ? "job_box" : "main_warehouse"));
        const partRequestId = alloc.part_request_id ? String(alloc.part_request_id).trim() : null;

        if (dest === "job_box" && partRequestId) {
          // Guardrail #1: Re-verify current parts_orders status & received_qty INSIDE the transaction
          const order = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(partRequestId) as
            | Record<string, unknown>
            | undefined;
          if (!order) {
            return { error: `Matched part request ${partRequestId} no longer exists.`, status: 404 as const };
          }
          const orderStatus = String(order.status || "");
          if (orderStatus === "received" || orderStatus === "fulfilled_from_stock" || orderStatus === "cancelled") {
            return {
              error: `Part request ${partRequestId} is already ${orderStatus} (concurrent update prevented).`,
              code: "ALREADY_FULFILLED",
              status: 409 as const,
            };
          }
          const orderQty = Number(order.quantity || 1);
          const currentReceivedQty = Number(order.received_qty || 0);
          const remainingQty = Math.max(0, Math.round((orderQty - currentReceivedQty) * 1000) / 1000);
          if (remainingQty <= 0) {
            return {
              error: `Part request ${partRequestId} has 0 remaining quantity to receive.`,
              code: "ALREADY_FULFILLED",
              status: 409 as const,
            };
          }

          const effectiveJobQty = Math.min(allocQty, remainingQty);
          const overflowShelfQty = Math.max(0, Math.round((allocQty - effectiveJobQty) * 1000) / 1000);
          const jobId = String(order.job_id);
          const effectiveCost = lineUnitCost > 0 ? lineUnitCost : Number(order.unit_cost || resolvedMat.unit_cost || 0);

          // Auto-create or reuse active BO-xxxx Parts Box for this job
          const box = getOrCreateJobPartsBoxSync(db, {
            jobId,
            actorName: actor.actorName,
            sourceLocationId: warehouseId,
          });
          boxesTouched.set(box.id, { id: box.id, identifier: box.identifier, job_id: jobId });

          // Guardrail #1: Re-query in_transit P-xxxx units INSIDE transaction to promote in-place (zero duplicates!)
          const inTransitUnits = db
            .prepare(
              `SELECT * FROM part_units
               WHERE part_request_id = ? AND status = 'in_transit'
               ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, created_at ASC, unit_code ASC`,
            )
            .all(partRequestId, preferredScannedUnitId || "") as Array<Record<string, unknown>>;

          let remainingToPack = effectiveJobQty;
          for (const unit of inTransitUnits) {
            if (remainingToPack <= 0) break;
            const unitQty = Number(unit.quantity || 1);
            // Guardrail #1: Atomic conditional update verifying status is still 'in_transit'
            const upd = db
              .prepare(
                `UPDATE part_units
                 SET material_id = ?,
                     part_number = ?,
                     distributor_name = ?,
                     distributor_invoice_number = ?,
                     unit_cost = ?,
                     list_price = COALESCE(?, list_price),
                     location_id = COALESCE(?, location_id),
                     attachment_id = COALESCE(?, attachment_id),
                     received_at = ?,
                     notes = CASE WHEN ? != '' THEN ? ELSE notes END,
                     updated_at = datetime('now')
                 WHERE id = ? AND status = 'in_transit'`,
              )
              .run(
                resolvedMat.id,
                mpn || String(unit.part_number || resolvedMat.part_number),
                lineDistributor || String(unit.distributor_name || ""),
                lineInvoice || String(unit.distributor_invoice_number || ""),
                effectiveCost,
                lineListPrice ?? resolvedMat.list_price,
                warehouseId,
                lineAttachmentId,
                nowIso,
                lineNotes,
                lineNotes,
                String(unit.id),
              );
            if (Number(upd.changes ?? 0) === 0) continue;

            recordPartUnitEventSync(db, {
              partUnitId: String(unit.id),
              eventType: "received",
              actorName: actor.actorName,
              locationId: warehouseId,
              jobId,
              summary: `Received at warehouse (promoted from In Transit)`,
              details: [
                lineDistributor ? `Distributor: ${lineDistributor}` : "",
                lineInvoice ? `Inv #${lineInvoice}` : "",
              ]
                .filter(Boolean)
                .join(" · "),
            });

            packUnitIntoJobBoxSync(db, {
              unitId: String(unit.id),
              unitCode: String(unit.unit_code),
              materialId: resolvedMat.id,
              partName: resolvedMat.name,
              partNumber: mpn || resolvedMat.part_number,
              distributorName: lineDistributor || String(unit.distributor_name || ""),
              distributorInvoiceNumber: lineInvoice || String(unit.distributor_invoice_number || ""),
              quantity: unitQty,
              jobId,
              boxId: box.id,
              boxIdentifier: box.identifier,
              locationId: warehouseId,
              actorName: actor.actorName,
            });

            const freshUnit = db.prepare("SELECT * FROM part_units WHERE id = ?").get(String(unit.id)) as Record<
              string,
              unknown
            >;
            processedUnits.push({ ...freshUnit, box_identifier: box.identifier, promoted_from_in_transit: true });
            remainingToPack = Math.max(0, Math.round((remainingToPack - unitQty) * 1000) / 1000);
          }

          // If request had no In Transit slots (e.g. direct receipt against Requested row), mint & pack remaining
          if (remainingToPack > 0) {
            const mintCount = Math.min(100, Math.max(1, Math.round(remainingToPack)));
            const perUnitQty = Number.isInteger(remainingToPack) ? 1 : remainingToPack;
            const actualCount = Number.isInteger(remainingToPack) ? mintCount : 1;
            for (let i = 0; i < actualCount; i++) {
              const unitId = randomUUID();
              const unitCode = nextPartUnitCodeSync(db);
              db.prepare(
                `INSERT INTO part_units
                  (id, unit_code, material_id, part_number, distributor_name, distributor_invoice_number,
                   part_request_id, attachment_id, unit_cost, list_price, quantity, location_id, status, current_box_id, job_id, received_at, notes)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'with_tech', ?, ?, ?, ?)`,
              ).run(
                unitId,
                unitCode,
                resolvedMat.id,
                mpn || resolvedMat.part_number,
                lineDistributor,
                lineInvoice,
                partRequestId,
                lineAttachmentId,
                effectiveCost,
                lineListPrice ?? resolvedMat.list_price,
                perUnitQty,
                warehouseId,
                box.id,
                jobId,
                nowIso,
                lineNotes,
              );

              recordPartUnitEventSync(db, {
                partUnitId: unitId,
                eventType: "received",
                actorName: actor.actorName,
                locationId: warehouseId,
                boxId: box.id,
                jobId,
                summary: `Received and packed into ${box.identifier}`,
                details: [lineDistributor, lineInvoice ? `Inv #${lineInvoice}` : ""].filter(Boolean).join(" · "),
              });

              packUnitIntoJobBoxSync(db, {
                unitId,
                unitCode,
                materialId: resolvedMat.id,
                partName: resolvedMat.name,
                partNumber: mpn || resolvedMat.part_number,
                distributorName: lineDistributor,
                distributorInvoiceNumber: lineInvoice,
                quantity: perUnitQty,
                jobId,
                boxId: box.id,
                boxIdentifier: box.identifier,
                locationId: warehouseId,
                actorName: actor.actorName,
              });

              const freshUnit = db.prepare("SELECT * FROM part_units WHERE id = ?").get(unitId) as Record<
                string,
                unknown
              >;
              processedUnits.push({ ...freshUnit, box_identifier: box.identifier, promoted_from_in_transit: false });
            }
          }

          // Update parts_orders in-place: 'received' or 'partially_received'
          const nextReceivedQty = Math.round((currentReceivedQty + effectiveJobQty) * 1000) / 1000;
          const nextOrderStatus = nextReceivedQty >= orderQty ? "received" : "partially_received";
          db.prepare(
            `UPDATE parts_orders
             SET status = ?,
                 material_id = COALESCE(material_id, ?),
                 received_qty = ?,
                 vendor_name = CASE WHEN ? != '' THEN ? ELSE vendor_name END,
                 supplier = CASE WHEN ? != '' THEN ? ELSE supplier END,
                 po_invoice_number = CASE WHEN ? != '' THEN ? ELSE po_invoice_number END,
                 unit_cost = CASE WHEN ? > 0 THEN ? ELSE unit_cost END,
                 attachment_id = COALESCE(?, attachment_id),
                 invoice_pending = CASE WHEN ? != '' THEN 0 ELSE invoice_pending END,
                 destination_type = 'reserve_for_ticket',
                 received_at = ?,
                 dispatch_notified = 1
             WHERE id = ?`,
          ).run(
            nextOrderStatus,
            resolvedMat.id,
            nextReceivedQty,
            lineDistributor,
            lineDistributor,
            lineDistributor,
            lineDistributor,
            lineInvoice,
            lineInvoice,
            effectiveCost,
            effectiveCost,
            lineAttachmentId,
            lineInvoice,
            nowIso,
            partRequestId,
          );

          const freshOrder = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(partRequestId) as Record<
            string,
            unknown
          >;
          updatedOrders.push(freshOrder);

          // Multi-Part Ticket Guard
          const guard = applyMultiPartTicketGuardSync(db, {
            jobId,
            partLabel: `${effectiveJobQty}× ${resolvedMat.name} (${mpn})`,
            boxIdentifier: box.identifier,
            actorName: actor.actorName,
            nowIso,
          });
          ticketGuards.set(jobId, guard);

          notificationQueue.push({
            jobId,
            jobIdentifier: guard.jobIdentifier,
            customerName: guard.customerName,
            assignedTechnicianId: guard.assignedTechnicianId,
            boxCode: box.identifier,
            mpn,
            partName: resolvedMat.name,
            partsOrderId: partRequestId,
            receivedQty: effectiveJobQty,
          });

          // If this allocation had overflow beyond remaining order qty, route surplus to Main Warehouse shelf stock
          if (overflowShelfQty > 0) {
            const count = Number.isInteger(overflowShelfQty) ? Math.min(100, Math.round(overflowShelfQty)) : 1;
            const perQty = Number.isInteger(overflowShelfQty) ? 1 : overflowShelfQty;
            for (let i = 0; i < count; i++) {
              const unitId = randomUUID();
              const unitCode = nextPartUnitCodeSync(db);
              db.prepare(
                `INSERT INTO part_units
                  (id, unit_code, material_id, part_number, distributor_name, distributor_invoice_number,
                   attachment_id, unit_cost, list_price, quantity, location_id, status, received_at, notes)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_stock', ?, ?)`,
              ).run(
                unitId,
                unitCode,
                resolvedMat.id,
                mpn || resolvedMat.part_number,
                lineDistributor,
                lineInvoice,
                lineAttachmentId,
                effectiveCost,
                lineListPrice ?? resolvedMat.list_price,
                perQty,
                warehouseId,
                nowIso,
                lineNotes || "Over-shipment surplus routed to Main Warehouse",
              );
              recordPartUnitEventSync(db, {
                partUnitId: unitId,
                eventType: "received",
                actorName: actor.actorName,
                locationId: warehouseId,
                summary: "Received into Main Warehouse shelf stock (over-shipment surplus)",
                details: [lineDistributor, lineInvoice ? `Inv #${lineInvoice}` : ""].filter(Boolean).join(" · "),
              });
              const freshUnit = db.prepare("SELECT * FROM part_units WHERE id = ?").get(unitId) as Record<
                string,
                unknown
              >;
              processedUnits.push({ ...freshUnit, box_identifier: null, promoted_from_in_transit: false });
            }
            syncLocationStockSync(db, resolvedMat.id, warehouseId, overflowShelfQty);
          }
        } else {
          // Main Warehouse shelf stock allocation
          const targetLocId = (alloc.location_id ? String(alloc.location_id).trim() : null) || warehouseId;
          const count = Number.isInteger(allocQty) ? Math.min(100, Math.round(allocQty)) : 1;
          const perQty = Number.isInteger(allocQty) ? 1 : allocQty;
          const effectiveCost = lineUnitCost > 0 ? lineUnitCost : Number(resolvedMat.unit_cost || 0);

          for (let i = 0; i < count; i++) {
            const unitId = randomUUID();
            const unitCode = nextPartUnitCodeSync(db);
            db.prepare(
              `INSERT INTO part_units
                (id, unit_code, material_id, part_number, distributor_name, distributor_invoice_number,
                 attachment_id, unit_cost, list_price, quantity, location_id, status, received_at, notes)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_stock', ?, ?)`,
            ).run(
              unitId,
              unitCode,
              resolvedMat.id,
              mpn || resolvedMat.part_number,
              lineDistributor,
              lineInvoice,
              lineAttachmentId,
              effectiveCost,
              lineListPrice ?? resolvedMat.list_price,
              perQty,
              targetLocId,
              nowIso,
              lineNotes || "Received into Main Warehouse shelf stock",
            );

            recordPartUnitEventSync(db, {
              partUnitId: unitId,
              eventType: "received",
              actorName: actor.actorName,
              locationId: targetLocId,
              summary: "Received into Main Warehouse shelf stock",
              details: [lineDistributor, lineInvoice ? `Inv #${lineInvoice}` : ""].filter(Boolean).join(" · "),
            });

            const freshUnit = db.prepare("SELECT * FROM part_units WHERE id = ?").get(unitId) as Record<
              string,
              unknown
            >;
            processedUnits.push({ ...freshUnit, box_identifier: null, promoted_from_in_transit: false });
          }
          syncLocationStockSync(db, resolvedMat.id, targetLocId, allocQty);
        }
      }
    }

    return {
      status: 200 as const,
      units: processedUnits,
      updatedOrders,
      boxes: Array.from(boxesTouched.values()),
      ticketGuards: Array.from(ticketGuards.values()),
      notificationQueue,
      materialIds: Array.from(materialIdsTouched),
    };
  });

  if ("error" in txResult) {
    return c.json(
      {
        error: txResult.error,
        ...(txResult.code ? { code: txResult.code } : {}),
        ...("duplicate" in txResult && txResult.duplicate ? { duplicate: txResult.duplicate } : {}),
      },
      txResult.status,
    );
  }

  // Post-commit notifications, SSE invalidation pings, and part.received webhook
  for (const n of txResult.notificationQueue) {
    await createPartReceivedNotifications({
      jobId: n.jobId,
      jobIdentifier: n.jobIdentifier,
      boxCode: n.boxCode,
      customerName: n.customerName,
      mpn: n.mpn,
      partName: n.partName,
      assignedTechnicianId: n.assignedTechnicianId,
      actorMutationId: clientMutationId || null,
    });

    void emitWebhookEvent("part.received", {
      parts_order_id: n.partsOrderId,
      job_id: n.jobId,
      job_identifier: n.jobIdentifier,
      box_code: n.boxCode,
      customer_name: n.customerName,
      part_name: n.partName,
      part_number: n.mpn,
      received_qty: n.receivedQty,
    });
  }

  await Promise.all([
    ...txResult.updatedOrders.map((o) =>
      emitRealtimeEvent({ type: "parts_queue.updated", id: String(o.id), actor_mutation_id: clientMutationId || null }),
    ),
    ...txResult.materialIds.map((mid) =>
      emitRealtimeEvent({ type: "inventory.updated", id: mid, actor_mutation_id: clientMutationId || null }),
    ),
    ...txResult.ticketGuards
      .filter((g) => g.transitionedToPartsReceived)
      .map((g) =>
        emitRealtimeEvent({ type: "ticket.status_changed", id: g.jobId, actor_mutation_id: clientMutationId || null }),
      ),
  ]);

  return c.json(
    redactWholesaleFields(
      {
        ok: true,
        units: txResult.units,
        updated_orders: txResult.updatedOrders,
        boxes: txResult.boxes,
        ticket_guards: txResult.ticketGuards,
        actor: session?.username || actor.username,
      },
      allowCosts,
    ),
    200,
  );
});

// ════════════════════════════════════════════════════════════════════
// 3. POST /api/inventory/reject-rma (Safeguard #4: Damaged Arrival RMA)
// ════════════════════════════════════════════════════════════════════

partsAutomationApp.post("/api/inventory/reject-rma", async (c) => {
  const { errorResponse } = await checkPermission(c, [
    "action.inventory.manage_rmas",
    "action.inventory.receive_mint",
  ]);
  if (errorResponse) return errorResponse;

  await ensureTicketWorkflowSchema();
  await ensurePartUnitsSchema();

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

  const partUnitId = body.part_unit_id ? String(body.part_unit_id).trim() : null;
  const partRequestId = body.part_request_id ? String(body.part_request_id).trim() : null;
  const mpn = String(body.mpn ?? body.part_number ?? "").trim();
  const description = String(body.description ?? body.part_name ?? mpn).trim();
  const distributorName = String(body.distributor_name ?? body.vendor_name ?? "").trim();
  const invoiceNumber = String(body.distributor_invoice_number ?? body.invoice_number ?? "").trim();
  const rmaReason = String(body.rma_reason ?? body.reason ?? "Damaged / Wrong Part on Arrival").trim();
  const rmaNumber = String(body.rma_number ?? "").trim();
  const notes = String(body.notes ?? "").trim();
  const quantity = Math.max(1, Math.min(50, Math.round(Number(body.quantity ?? 1) || 1)));
  const unitCost = allowCosts && body.unit_cost !== undefined ? Math.max(0, Number(body.unit_cost) || 0) : 0;
  const attachmentId = body.attachment_id ? String(body.attachment_id).trim() : null;

  if (!partUnitId && !mpn && !partRequestId) {
    return c.json({ error: "Provide a part_unit_id, part_request_id, or mpn to reject to Distributor RMA." }, 400);
  }

  const actor = await getActorAttribution(c);
  const nowIso = new Date().toISOString();

  const txResult = runInTransactionSync((db) => {
    const rmaUnits: Array<Record<string, unknown>> = [];
    let linkedRequestId = partRequestId;
    let linkedJobId: string | null = body.job_id ? String(body.job_id).trim() : null;

    if (partUnitId) {
      const unit = db.prepare("SELECT * FROM part_units WHERE id = ?").get(partUnitId) as
        | Record<string, unknown>
        | undefined;
      if (!unit) return { error: "Part unit not found.", status: 404 as const };
      if (unit.status === "rma_credited") {
        return { error: "Unit is already credited on RMA.", status: 400 as const };
      }

      if (!linkedRequestId && unit.part_request_id) linkedRequestId = String(unit.part_request_id);
      if (!linkedJobId && unit.job_id) linkedJobId = String(unit.job_id);
      const effCost = unitCost > 0 ? unitCost : Number(unit.unit_cost || 0);

      // Safeguard #4: Convert damaged physical unit to rma_pending WITHOUT incrementing parts_orders.received_qty
      db.prepare(
        `UPDATE part_units
         SET status = 'rma_pending',
             current_box_id = NULL,
             distributor_name = CASE WHEN ? != '' THEN ? ELSE distributor_name END,
             distributor_invoice_number = CASE WHEN ? != '' THEN ? ELSE distributor_invoice_number END,
             unit_cost = ?,
             rma_number = ?,
             rma_reason = ?,
             rma_credit_amount = ?,
             rma_requested_at = ?,
             attachment_id = COALESCE(?, attachment_id),
             notes = CASE WHEN ? != '' THEN ? ELSE notes END,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(
        distributorName,
        distributorName,
        invoiceNumber,
        invoiceNumber,
        effCost,
        rmaNumber,
        rmaReason,
        effCost,
        nowIso,
        attachmentId,
        notes,
        notes,
        partUnitId,
      );

      recordPartUnitEventSync(db, {
        partUnitId,
        eventType: "rma_requested",
        actorName: actor.actorName,
        jobId: linkedJobId,
        summary: `Rejected on arrival to Distributor RMA (${rmaReason})`,
        details: [
          distributorName || String(unit.distributor_name || ""),
          invoiceNumber || String(unit.distributor_invoice_number || "") ? `Inv #${invoiceNumber || unit.distributor_invoice_number}` : "",
          notes,
        ]
          .filter(Boolean)
          .join(" · "),
      });

      const updated = db.prepare("SELECT * FROM part_units WHERE id = ?").get(partUnitId) as Record<string, unknown>;
      rmaUnits.push(updated);
    } else {
      let orderRow: Record<string, unknown> | undefined;
      if (linkedRequestId) {
        orderRow = db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(linkedRequestId) as
          | Record<string, unknown>
          | undefined;
        if (orderRow && !linkedJobId) linkedJobId = String(orderRow.job_id);
      }

      const resolvedMpn = mpn || String(orderRow?.part_number || "").trim();
      const resolvedName = description || String(orderRow?.part_name || resolvedMpn || "Damaged Part");
      const resolvedDist = distributorName || String(orderRow?.vendor_name || orderRow?.supplier || "");
      const resolvedInv = invoiceNumber || String(orderRow?.po_invoice_number || "");
      const effCost = unitCost > 0 ? unitCost : Number(orderRow?.unit_cost || 0);

      const mat = resolveOrCreateMaterialSync(db, {
        materialId: (orderRow?.material_id as string | null) || (body.material_id ? String(body.material_id) : null),
        mpn: resolvedMpn,
        name: resolvedName,
        supplier: resolvedDist,
        unitCost: effCost,
        createIfMissing: true,
      });
      if (!mat) return { error: "Could not resolve catalog part for RMA rejection.", status: 400 as const };

      // Check if there are in_transit slots for this linkedRequestId to convert cleanly (preserving traceability while keeping demand open)
      const inTransitToConvert = linkedRequestId
        ? (db
            .prepare("SELECT * FROM part_units WHERE part_request_id = ? AND status = 'in_transit' ORDER BY created_at ASC LIMIT ?")
            .all(linkedRequestId, quantity) as Array<Record<string, unknown>>)
        : [];

      let remainingToLog = quantity;
      for (const u of inTransitToConvert) {
        const uid = String(u.id);
        db.prepare(
          `UPDATE part_units
           SET status = 'rma_pending',
               current_box_id = NULL,
               distributor_name = CASE WHEN ? != '' THEN ? ELSE distributor_name END,
               distributor_invoice_number = CASE WHEN ? != '' THEN ? ELSE distributor_invoice_number END,
               unit_cost = ?,
               rma_number = ?,
               rma_reason = ?,
               rma_credit_amount = ?,
               rma_requested_at = ?,
               attachment_id = COALESCE(?, attachment_id),
               notes = CASE WHEN ? != '' THEN ? ELSE notes END,
               updated_at = datetime('now')
           WHERE id = ? AND status = 'in_transit'`,
        ).run(
          resolvedDist,
          resolvedDist,
          resolvedInv,
          resolvedInv,
          effCost,
          rmaNumber,
          rmaReason,
          effCost,
          nowIso,
          attachmentId,
          notes,
          notes,
          uid,
        );
        recordPartUnitEventSync(db, {
          partUnitId: uid,
          eventType: "rma_requested",
          actorName: actor.actorName,
          jobId: linkedJobId,
          summary: `Rejected on arrival to Distributor RMA (${rmaReason})`,
          details: [resolvedDist, resolvedInv ? `Inv #${resolvedInv}` : "", notes].filter(Boolean).join(" · "),
        });
        const fresh = db.prepare("SELECT * FROM part_units WHERE id = ?").get(uid) as Record<string, unknown>;
        rmaUnits.push(fresh);
        remainingToLog -= 1;
      }

      const whId = getMainWarehouseIdSync(db);
      for (let i = 0; i < remainingToLog; i++) {
        const unitId = randomUUID();
        const unitCode = nextPartUnitCodeSync(db);
        db.prepare(
          `INSERT INTO part_units
            (id, unit_code, material_id, part_number, distributor_name, distributor_invoice_number,
             part_request_id, attachment_id, unit_cost, quantity, location_id, status, job_id,
             received_at, rma_number, rma_reason, rma_credit_amount, rma_requested_at, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'rma_pending', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          unitId,
          unitCode,
          mat.id,
          resolvedMpn || mat.part_number,
          resolvedDist,
          resolvedInv,
          linkedRequestId,
          attachmentId,
          effCost,
          whId,
          linkedJobId,
          nowIso,
          rmaNumber,
          rmaReason,
          effCost,
          nowIso,
          notes || "Rejected on arrival — damaged/wrong part",
        );
        recordPartUnitEventSync(db, {
          partUnitId: unitId,
          eventType: "rma_requested",
          actorName: actor.actorName,
          locationId: whId,
          jobId: linkedJobId,
          summary: `Rejected on arrival to Distributor RMA (${rmaReason})`,
          details: [resolvedDist, resolvedInv ? `Inv #${resolvedInv}` : "", notes].filter(Boolean).join(" · "),
        });
        const fresh = db.prepare("SELECT * FROM part_units WHERE id = ?").get(unitId) as Record<string, unknown>;
        rmaUnits.push(fresh);
      }
    }

    // Explicitly log note on waiting job/request WITHOUT touching received_qty or closing parts_orders
    let openOrderAfter: Record<string, unknown> | null = null;
    if (linkedRequestId) {
      openOrderAfter =
        (db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(linkedRequestId) as Record<string, unknown>) || null;
      if (openOrderAfter) {
        const existingNotes = String(openOrderAfter.notes || "");
        const rmaNote = `RMA rejected on arrival (${rmaReason}) — reorder required`;
        const nextNotes = existingNotes ? `${existingNotes} · ${rmaNote}` : rmaNote;
        db.prepare("UPDATE parts_orders SET notes = ? WHERE id = ?").run(nextNotes.slice(0, 500), linkedRequestId);
        openOrderAfter =
          (db.prepare("SELECT * FROM parts_orders WHERE id = ?").get(linkedRequestId) as Record<string, unknown>) ||
          null;
      }
    }
    if (linkedJobId) {
      db.prepare(
        "INSERT INTO job_notes (job_id, content, created_by, occurred_at, synced_at) VALUES (?, ?, ?, ?, ?)",
      ).run(
        linkedJobId,
        `Incoming part rejected to Distributor RMA (${rmaReason}): ${rmaUnits.map((u) => u.unit_code).join(", ")}. Part request remains open for reorder.`,
        actor.actorName,
        nowIso,
        nowIso,
      );
    }

    return {
      status: 201 as const,
      rmaUnits,
      partRequest: openOrderAfter,
    };
  });

  if ("error" in txResult) {
    return c.json({ error: txResult.error }, txResult.status);
  }

  await emitRealtimeEvent({ type: "inventory.updated", id: String(txResult.rmaUnits[0]?.id || "rma") });
  if (txResult.partRequest?.id) {
    await emitRealtimeEvent({ type: "parts_queue.updated", id: String(txResult.partRequest.id) });
  }

  return c.json(
    redactWholesaleFields(
      {
        ok: true,
        rma_units: txResult.rmaUnits,
        part_request: txResult.partRequest,
      },
      allowCosts,
    ),
    201,
  );
});
