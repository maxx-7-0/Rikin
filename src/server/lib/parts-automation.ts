import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getRawDatabase, query } from "../db.js";
import { ensurePartUnitsSchema, isBulkConsumableUnit } from "../fsm-part-units.js";
import { ensurePartsBoxesSchema } from "../fsm-parts-boxes.js";
import { ensureTicketWorkflowSchema } from "../routes/ticket-workflows.js";
import {
  normalizePricingMode,
  resolveMaterialPricingOnCreate,
  resolveMaterialPricingOnImport,
  sanitizeNullablePositivePrice,
  type MaterialPricingMode,
} from "./inventory-pricing.js";

// ── 1. MPN & Vendor Normalization ─────────────────────────────────────

/**
 * Normalizes an OEM Manufacturer Part Number (MPN) by uppercasing and stripping
 * spaces, hyphens, and slashes while STRICTLY PRESERVING leading zeros.
 */
export function normalizeMpn(raw: string | null | undefined): string {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[\s\-/]+/g, "");
}

export function parseAlternateMpns(raw: string | null | undefined): string[] {
  const s = String(raw || "").trim();
  if (!s) return [];
  if (s.startsWith("[")) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) {
        return Array.from(new Set(parsed.map((v) => String(v || "").trim()).filter(Boolean)));
      }
    } catch {
      // fall through to delimiter split
    }
  }
  return Array.from(
    new Set(
      s
        .split(/[,;\n]+/)
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  );
}

export function mergeAlternateMpns(existingRaw: string | null | undefined, ...additions: Array<string | null | undefined>): string {
  const list = parseAlternateMpns(existingRaw);
  const seenNorm = new Set(list.map((v) => normalizeMpn(v)).filter(Boolean));
  for (const add of additions) {
    for (const item of parseAlternateMpns(add)) {
      const norm = normalizeMpn(item);
      if (norm && !seenNorm.has(norm)) {
        seenNorm.add(norm);
        list.push(item.trim());
      }
    }
  }
  return list.join(", ");
}

export function collectNormalizedMpns(
  primary?: string | null,
  superseded?: string | null,
  alternates?: string | null,
  sku?: string | null,
): Set<string> {
  const set = new Set<string>();
  const add = (v?: string | null) => {
    const n = normalizeMpn(v);
    if (n) set.add(n);
  };
  add(primary);
  add(superseded);
  add(sku);
  for (const alt of parseAlternateMpns(alternates)) {
    add(alt);
  }
  return set;
}

const VENDOR_STOP_WORDS = new Set([
  "INC",
  "LLC",
  "LTD",
  "CORP",
  "CO",
  "COMPANY",
  "THE",
  "OF",
  "AND",
  "SUPPLY",
  "SUPPLIES",
  "DISTRIBUTOR",
  "DISTRIBUTORS",
  "DISTRIBUTION",
  "PARTS",
  "WHOLESALE",
  "WHOLESALERS",
  "HVAC",
  "APPLIANCE",
]);

export function tokenizeVendor(raw: string | null | undefined): string[] {
  const cleaned = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9&]+/g, " ")
    .trim();
  if (!cleaned) return [];
  const allTokens = cleaned.split(/\s+/).filter((t) => t.length >= 2);
  const significant = allTokens.filter((t) => !VENDOR_STOP_WORDS.has(t));
  return significant.length > 0 ? significant : allTokens;
}

/**
 * Case-insensitive token overlap for distributor matching (e.g. `V&V` matches `V&V PLEASANT HILLS`).
 */
export function vendorsOverlap(vendorA: string | null | undefined, vendorB: string | null | undefined): boolean {
  const a = tokenizeVendor(vendorA);
  const b = tokenizeVendor(vendorB);
  if (a.length === 0 || b.length === 0) return false;
  const setB = new Set(b);
  return a.some((tok) => setB.has(tok));
}

export function normalizeInvoiceNo(raw: string | null | undefined): string {
  return String(raw || "").trim().toUpperCase();
}

export function urgencyRank(raw: string | null | undefined): number {
  const u = String(raw || "normal").trim().toLowerCase();
  if (u === "urgent" || u === "emergency" || u === "rush") return 0;
  if (u === "high") return 1;
  if (u === "normal") return 2;
  if (u === "low") return 3;
  return 2;
}

export const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "complete",
  "cancelled",
  "canceled",
  "cancel",
  "closed",
  "archived",
  "void",
]);

export function isTerminalJobStatus(status: string | null | undefined, systemEffect?: string | null): boolean {
  const s = String(status || "").trim().toLowerCase();
  if (TERMINAL_JOB_STATUSES.has(s)) return true;
  const eff = String(systemEffect || "").trim().toLowerCase();
  return eff === "completed" || eff === "cancelled";
}

// ── 2. Synchronous SQLite Transaction Primitives ──────────────────────

export function nextPartUnitCodeSync(db: DatabaseSync): string {
  db.prepare("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_unit_counter', '0')").run();
  db.prepare("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_unit_prefix', 'P')").run();
  for (let attempts = 0; attempts < 50; attempts++) {
    const counter = db
      .prepare("UPDATE _meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'part_unit_counter' RETURNING value")
      .get() as { value: string } | undefined;
    const prefix = db.prepare("SELECT value FROM _meta WHERE key = 'part_unit_prefix'").get() as
      | { value: string }
      | undefined;
    const candidate = `${prefix?.value || "P"}-${String(parseInt(counter?.value || "1", 10)).padStart(4, "0")}`;
    const exists = db.prepare("SELECT id FROM part_units WHERE unit_code = ?").get(candidate) as
      | { id: string }
      | undefined;
    if (!exists) return candidate;
  }
  return `P-${Date.now().toString().slice(-6)}`;
}

export function nextBoxIdentifierSync(db: DatabaseSync): string {
  db.prepare("INSERT OR IGNORE INTO _meta (key, value) VALUES ('box_counter', '0')").run();
  db.prepare("INSERT OR IGNORE INTO _meta (key, value) VALUES ('box_prefix', 'BO')").run();
  for (let attempts = 0; attempts < 50; attempts++) {
    const counter = db
      .prepare("UPDATE _meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'box_counter' RETURNING value")
      .get() as { value: string } | undefined;
    const prefix = db.prepare("SELECT value FROM _meta WHERE key = 'box_prefix'").get() as
      | { value: string }
      | undefined;
    const candidate = `${prefix?.value || "BO"}-${String(parseInt(counter?.value || "1", 10)).padStart(4, "0")}`;
    const exists = db.prepare("SELECT id FROM parts_boxes WHERE identifier = ?").get(candidate) as
      | { id: string }
      | undefined;
    if (!exists) return candidate;
  }
  return `BO-${Date.now().toString().slice(-6)}`;
}

export function nextPartCodeSync(db: DatabaseSync): string {
  db.prepare("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_counter', '0')").run();
  db.prepare("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_prefix', 'P')").run();
  const counter = db
    .prepare("UPDATE _meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'part_counter' RETURNING value")
    .get() as { value: string } | undefined;
  const prefix = db.prepare("SELECT value FROM _meta WHERE key = 'part_prefix'").get() as
    | { value: string }
    | undefined;
  return `${prefix?.value || "P"}-${String(parseInt(counter?.value || "1", 10)).padStart(4, "0")}`;
}

export function getMainWarehouseIdSync(db: DatabaseSync): string | null {
  const wh = db
    .prepare("SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1")
    .get() as { id: string } | undefined;
  return wh?.id || null;
}

export function syncLocationStockSync(
  db: DatabaseSync,
  materialId: string,
  locationId: string | null,
  delta: number,
): void {
  if (!delta) return;
  const locId = locationId || getMainWarehouseIdSync(db);
  if (locId) {
    const cur = db
      .prepare("SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?")
      .get(locId, materialId) as { quantity: number } | undefined;
    const nextQty = Math.max(0, Math.round((Number(cur?.quantity ?? 0) + delta) * 1000) / 1000);
    db.prepare(
      `INSERT INTO location_stock (location_id, material_id, quantity, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')`,
    ).run(locId, materialId, nextQty);

    const sumRow = db
      .prepare("SELECT COALESCE(SUM(quantity), 0) AS total FROM location_stock WHERE material_id = ?")
      .get(materialId) as { total: number };
    db.prepare("UPDATE materials SET in_stock = ? WHERE id = ?").run(Number(sumRow?.total ?? 0), materialId);
  } else {
    db.prepare("UPDATE materials SET in_stock = MAX(0, in_stock + ?) WHERE id = ?").run(delta, materialId);
  }
}

export function recordPartUnitEventSync(
  db: DatabaseSync,
  params: {
    partUnitId: string;
    eventType: string;
    actorName?: string;
    locationId?: string | null;
    boxId?: string | null;
    jobId?: string | null;
    assetId?: string | null;
    summary: string;
    details?: string;
  },
): void {
  db.prepare(
    `INSERT INTO part_unit_events (part_unit_id, event_type, actor_name, location_id, box_id, job_id, asset_id, summary, details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    params.partUnitId,
    params.eventType,
    params.actorName || "Staff",
    params.locationId ?? null,
    params.boxId ?? null,
    params.jobId ?? null,
    params.assetId ?? null,
    params.summary,
    params.details || "",
  );
}

export interface ResolvedMaterialSync {
  id: string;
  name: string;
  part_number: string;
  sku: string;
  alternate_mpns: string;
  supplier: string;
  unit: string;
  unit_cost: number;
  list_price: number | null;
  retail_price: number;
  pricing_mode: MaterialPricingMode;
  created: boolean;
}

export function resolveOrCreateMaterialSync(
  db: DatabaseSync,
  params: {
    materialId?: string | null;
    mpn?: string | null;
    supersededMpn?: string | null;
    name?: string | null;
    supplier?: string | null;
    unit?: string | null;
    unitCost?: number;
    listPrice?: number | null;
    retailPrice?: number | null;
    allowCostWrite?: boolean;
    createIfMissing?: boolean;
  },
): ResolvedMaterialSync | null {
  type MatRow = {
    id: string;
    name: string;
    part_number: string;
    sku: string;
    alternate_mpns: string;
    supplier: string;
    unit: string;
    unit_cost: number;
    list_price: number | null;
    retail_price: number;
    markup_pct: number | null;
    pricing_mode: string | null;
  };
  let row: MatRow | undefined;

  if (params.materialId) {
    row = db
      .prepare(
        `SELECT id, name, COALESCE(part_number, '') AS part_number, COALESCE(sku, '') AS sku,
                COALESCE(alternate_mpns, '') AS alternate_mpns, COALESCE(supplier, '') AS supplier,
                COALESCE(unit, 'ea') AS unit, COALESCE(unit_cost, 0) AS unit_cost,
                list_price, COALESCE(retail_price, 0) AS retail_price,
                markup_pct, COALESCE(pricing_mode, 'msrp') AS pricing_mode
         FROM materials WHERE id = ?`,
      )
      .get(params.materialId) as MatRow | undefined;
  }

  const targetNorm = normalizeMpn(params.mpn);
  const superNorm = normalizeMpn(params.supersededMpn);

  if (!row && (targetNorm || superNorm)) {
    const allMats = db
      .prepare(
        `SELECT id, name, COALESCE(part_number, '') AS part_number, COALESCE(sku, '') AS sku,
                COALESCE(alternate_mpns, '') AS alternate_mpns, COALESCE(supplier, '') AS supplier,
                COALESCE(unit, 'ea') AS unit, COALESCE(unit_cost, 0) AS unit_cost,
                list_price, COALESCE(retail_price, 0) AS retail_price,
                markup_pct, COALESCE(pricing_mode, 'msrp') AS pricing_mode
         FROM materials`,
      )
      .all() as MatRow[];
    for (const m of allMats) {
      const mSet = collectNormalizedMpns(m.part_number, null, m.alternate_mpns, m.sku);
      if ((targetNorm && mSet.has(targetNorm)) || (superNorm && mSet.has(superNorm))) {
        row = m;
        break;
      }
    }
  }

  if (row) {
    const extraAlts: string[] = [];
    if (params.supersededMpn && normalizeMpn(params.supersededMpn) !== normalizeMpn(row.part_number)) {
      extraAlts.push(params.supersededMpn.trim());
    }
    if (params.mpn && normalizeMpn(params.mpn) && normalizeMpn(params.mpn) !== normalizeMpn(row.part_number)) {
      extraAlts.push(params.mpn.trim());
    }
    const mergedAlts = extraAlts.length > 0 ? mergeAlternateMpns(row.alternate_mpns, ...extraAlts) : row.alternate_mpns;
    const nextPartNo = !row.part_number && params.mpn?.trim() ? params.mpn.trim() : row.part_number;
    const nextSupplier = !row.supplier && params.supplier?.trim() ? params.supplier.trim() : row.supplier;

    const pricingResolved = resolveMaterialPricingOnImport(
      {
        unit_cost: Number(row.unit_cost || 0),
        retail_price: Number(row.retail_price || 0),
        list_price: sanitizeNullablePositivePrice(row.list_price),
        markup_pct: row.markup_pct !== null && row.markup_pct !== undefined ? Number(row.markup_pct) : null,
        pricing_mode: normalizePricingMode(row.pricing_mode),
      },
      {
        unitCost: params.unitCost,
        listPrice: params.listPrice,
        allowCostWrite: params.allowCostWrite,
      },
    );

    if (
      mergedAlts !== row.alternate_mpns ||
      nextPartNo !== row.part_number ||
      nextSupplier !== row.supplier ||
      pricingResolved.unit_cost !== Number(row.unit_cost || 0) ||
      pricingResolved.list_price !== sanitizeNullablePositivePrice(row.list_price) ||
      pricingResolved.retail_price !== Number(row.retail_price || 0) ||
      pricingResolved.pricing_mode !== normalizePricingMode(row.pricing_mode)
    ) {
      db.prepare(
        `UPDATE materials
         SET part_number = ?, alternate_mpns = ?, supplier = ?,
             unit_cost = ?, list_price = ?, retail_price = ?, pricing_mode = ?
         WHERE id = ?`,
      ).run(
        nextPartNo,
        mergedAlts,
        nextSupplier,
        pricingResolved.unit_cost,
        pricingResolved.list_price,
        pricingResolved.retail_price,
        pricingResolved.pricing_mode,
        row.id,
      );
    }

    return {
      ...row,
      part_number: nextPartNo,
      alternate_mpns: mergedAlts,
      supplier: nextSupplier,
      unit_cost: pricingResolved.unit_cost,
      list_price: pricingResolved.list_price,
      retail_price: pricingResolved.retail_price,
      pricing_mode: pricingResolved.pricing_mode,
      created: false,
    };
  }

  if (!params.createIfMissing) return null;

  const cleanMpn = String(params.mpn || "").trim();
  const cleanName = String(params.name || cleanMpn || "Part").trim();
  const cleanSuperseded = String(params.supersededMpn || "").trim();
  const cleanSupplier = String(params.supplier || "").trim();
  const cleanUnit = String(params.unit || "ea").trim() || "ea";
  const resolvedCreate = resolveMaterialPricingOnCreate({
    unitCost: params.unitCost ?? 0,
    listPrice: params.listPrice ?? null,
    retailPrice: params.retailPrice ?? null,
    pricingMode: params.retailPrice !== undefined && params.retailPrice !== null ? undefined : "msrp",
    allowCostWrite: params.allowCostWrite,
  });
  const partCode = nextPartCodeSync(db);
  const matId = randomUUID();
  const alts = cleanSuperseded && normalizeMpn(cleanSuperseded) !== normalizeMpn(cleanMpn) ? cleanSuperseded : "";

  db.prepare(
    `INSERT INTO materials
      (id, part_code, name, sku, part_number, alternate_mpns, supplier, reorder_point, unit, unit_cost, list_price, retail_price, markup_pct, pricing_mode, in_stock)
     VALUES (?, ?, ?, ?, ?, ?, ?, 2, ?, ?, ?, ?, ?, ?, 0)`,
  ).run(
    matId,
    partCode,
    cleanName,
    cleanMpn,
    cleanMpn,
    alts,
    cleanSupplier,
    cleanUnit,
    resolvedCreate.unit_cost,
    resolvedCreate.list_price,
    resolvedCreate.retail_price,
    resolvedCreate.markup_pct,
    resolvedCreate.pricing_mode,
  );

  return {
    id: matId,
    name: cleanName,
    part_number: cleanMpn,
    sku: cleanMpn,
    alternate_mpns: alts,
    supplier: cleanSupplier,
    unit: cleanUnit,
    unit_cost: resolvedCreate.unit_cost,
    list_price: resolvedCreate.list_price,
    retail_price: resolvedCreate.retail_price,
    pricing_mode: resolvedCreate.pricing_mode,
    created: true,
  };
}

export function getOrCreateJobPartsBoxSync(
  db: DatabaseSync,
  params: {
    jobId: string;
    actorName?: string;
    sourceLocationId?: string | null;
  },
): { id: string; identifier: string; created: boolean } {
  const existing = db
    .prepare(
      `SELECT id, identifier FROM parts_boxes
       WHERE job_id = ? AND status IN ('packed', 'checked_out')
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(params.jobId) as { id: string; identifier: string } | undefined;
  if (existing) {
    return { id: existing.id, identifier: existing.identifier, created: false };
  }

  const job = db
    .prepare(
      `SELECT j.id, j.identifier, j.technician_id, c.name AS customer_name
       FROM jobs j
       LEFT JOIN customers c ON c.id = j.customer_id
       WHERE j.id = ?`,
    )
    .get(params.jobId) as
    | { id: string; identifier: string; technician_id: string | null; customer_name: string | null }
    | undefined;

  const boxId = randomUUID();
  const identifier = nextBoxIdentifierSync(db);
  const title = job
    ? `${job.identifier}${job.customer_name ? ` — ${job.customer_name}` : ""} Parts Box`
    : `Job Parts Box ${identifier}`;
  const srcLoc = params.sourceLocationId ?? getMainWarehouseIdSync(db);

  db.prepare(
    `INSERT INTO parts_boxes
      (id, identifier, job_id, technician_id, source_location_id, title, notes, status, packed_by, packed_at)
     VALUES (?, ?, ?, ?, ?, ?, '', 'packed', ?, datetime('now'))`,
  ).run(boxId, identifier, params.jobId, job?.technician_id ?? null, srcLoc, title, params.actorName || "Warehouse");

  return { id: boxId, identifier, created: true };
}

export function packUnitIntoJobBoxSync(
  db: DatabaseSync,
  params: {
    unitId: string;
    unitCode: string;
    materialId: string;
    partName: string;
    partNumber: string;
    distributorName: string;
    distributorInvoiceNumber: string;
    quantity: number;
    jobId: string;
    boxId: string;
    boxIdentifier: string;
    locationId: string | null;
    actorName: string;
    summary?: string;
    details?: string;
  },
): void {
  db.prepare(
    `UPDATE part_units
     SET status = 'with_tech',
         current_box_id = ?,
         job_id = ?,
         updated_at = datetime('now')
     WHERE id = ?`,
  ).run(params.boxId, params.jobId, params.unitId);

  const existingItem = db
    .prepare("SELECT id FROM parts_box_items WHERE box_id = ? AND part_unit_id = ?")
    .get(params.boxId, params.unitId) as { id: string } | undefined;

  if (!existingItem) {
    db.prepare(
      `INSERT INTO parts_box_items
        (id, box_id, material_id, part_unit_id, unit_code, part_code, part_name, part_number, supplier, distributor_invoice_number,
         qty_packed, qty_used, qty_unused, qty_returned, item_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'with_tech')`,
    ).run(
      randomUUID(),
      params.boxId,
      params.materialId,
      params.unitId,
      params.unitCode,
      params.unitCode,
      params.partName,
      params.partNumber,
      params.distributorName,
      params.distributorInvoiceNumber,
      params.quantity || 1,
    );
  }

  recordPartUnitEventSync(db, {
    partUnitId: params.unitId,
    eventType: "packed_in_box",
    actorName: params.actorName,
    locationId: params.locationId,
    boxId: params.boxId,
    jobId: params.jobId,
    summary: params.summary || `Packed into ${params.boxIdentifier}`,
    details: params.details || [params.distributorName, params.distributorInvoiceNumber ? `Inv #${params.distributorInvoiceNumber}` : ""].filter(Boolean).join(" · "),
  });
}

// ── 3. Multi-Part Ticket Guard (Sync inside Transaction) ──────────────

export interface TicketGuardResult {
  jobId: string;
  jobIdentifier: string;
  customerName: string;
  assignedTechnicianId: string | null;
  totalParts: number;
  completedParts: number;
  transitionedToPartsReceived: boolean;
  statusId: string | null;
}

export function applyMultiPartTicketGuardSync(
  db: DatabaseSync,
  params: {
    jobId: string;
    partLabel: string;
    boxIdentifier?: string;
    actorName: string;
    nowIso: string;
  },
): TicketGuardResult {
  const job = db
    .prepare(
      `SELECT j.id, j.identifier, j.status, j.status_id, j.technician_id, COALESCE(c.name, '') AS customer_name
       FROM jobs j
       LEFT JOIN customers c ON c.id = j.customer_id
       WHERE j.id = ?`,
    )
    .get(params.jobId) as
    | {
        id: string;
        identifier: string;
        status: string;
        status_id: string | null;
        technician_id: string | null;
        customer_name: string;
      }
    | undefined;

  if (!job) {
    return {
      jobId: params.jobId,
      jobIdentifier: "",
      customerName: "",
      assignedTechnicianId: null,
      totalParts: 0,
      completedParts: 0,
      transitionedToPartsReceived: false,
      statusId: null,
    };
  }

  const activeRequests = db
    .prepare("SELECT id, status, quantity, received_qty FROM parts_orders WHERE job_id = ? AND status != 'cancelled'")
    .all(params.jobId) as Array<{ id: string; status: string; quantity: number; received_qty: number }>;

  const totalParts = activeRequests.length;
  const completedParts = activeRequests.filter(
    (r) => r.status === "received" || r.status === "fulfilled_from_stock",
  ).length;

  const boxSuffix = params.boxIdentifier ? ` (packed in ${params.boxIdentifier})` : "";

  if (totalParts === 0) {
    return {
      jobId: job.id,
      jobIdentifier: job.identifier,
      customerName: job.customer_name,
      assignedTechnicianId: job.technician_id,
      totalParts: 0,
      completedParts: 0,
      transitionedToPartsReceived: false,
      statusId: job.status_id,
    };
  }

  if (completedParts < totalParts) {
    // Keep ticket in Parts Ordered — append timeline note only
    db.prepare(
      "INSERT INTO job_notes (job_id, content, created_by, occurred_at, synced_at) VALUES (?, ?, ?, ?, ?)",
    ).run(
      job.id,
      `Parts update: ${completedParts} of ${totalParts} parts arrived — ${params.partLabel}${boxSuffix}.`,
      params.actorName,
      params.nowIso,
      params.nowIso,
    );
    return {
      jobId: job.id,
      jobIdentifier: job.identifier,
      customerName: job.customer_name,
      assignedTechnicianId: job.technician_id,
      totalParts,
      completedParts,
      transitionedToPartsReceived: false,
      statusId: job.status_id,
    };
  }

  // 100% of non-cancelled parts for this job are received/fulfilled -> transition to Parts Received
  let partsReceivedStatus = db
    .prepare("SELECT id, key, label FROM ticket_statuses WHERE lower(key) = 'parts_received' LIMIT 1")
    .get() as { id: string; key: string; label: string } | undefined;

  if (!partsReceivedStatus) {
    const newId = randomUUID();
    db.prepare(
      `INSERT OR IGNORE INTO ticket_statuses
        (id, key, label, color_hex, sort_order, is_active, system_effect, triggers_review, requires_note, prompts_invoice, tech_selectable)
       VALUES (?, 'parts_received', 'Parts Received', '#059669', 35, 1, 'open', 0, 0, 0, 1)`,
    ).run(newId);
    partsReceivedStatus = db
      .prepare("SELECT id, key, label FROM ticket_statuses WHERE lower(key) = 'parts_received' LIMIT 1")
      .get() as { id: string; key: string; label: string } | undefined;
  }

  const shouldTransition = !isTerminalJobStatus(job.status);
  if (shouldTransition && partsReceivedStatus) {
    db.prepare(
      "UPDATE jobs SET status_id = ?, status = 'parts_received', version = COALESCE(version, 1) + 1, updated_at = datetime('now') WHERE id = ?",
    ).run(partsReceivedStatus.id, job.id);

    db.prepare(
      `INSERT INTO ticket_status_history
        (id, ticket_id, status_id, from_status_id, note, changed_by, occurred_at, synced_at, sync_conflict)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      randomUUID(),
      job.id,
      partsReceivedStatus.id,
      job.status_id || null,
      `All parts received (${completedParts} of ${totalParts}): ${params.partLabel}${boxSuffix}`,
      params.actorName,
      params.nowIso,
      params.nowIso,
    );
  }

  db.prepare(
    "INSERT INTO job_notes (job_id, content, created_by, occurred_at, synced_at) VALUES (?, ?, ?, ?, ?)",
  ).run(
    job.id,
    `Parts Received (${completedParts} of ${totalParts}): ${params.partLabel}${boxSuffix}. Ready to schedule return visit.`,
    params.actorName,
    params.nowIso,
    params.nowIso,
  );

  return {
    jobId: job.id,
    jobIdentifier: job.identifier,
    customerName: job.customer_name,
    assignedTechnicianId: job.technician_id,
    totalParts,
    completedParts,
    transitionedToPartsReceived: shouldTransition && Boolean(partsReceivedStatus),
    statusId: partsReceivedStatus?.id ?? job.status_id,
  };
}

// ── 4. Duplicate Invoice Guard (Safeguard #1: Excludes In Transit) ────

export interface DuplicateInvoiceCheckResult {
  isDuplicate: boolean;
  previouslyReceivedQty: number;
  remainingExpectedQty: number;
  matchedUnitCodes: string[];
  message: string;
}

export function checkDuplicateInvoiceForMpnSync(
  db: DatabaseSync,
  params: {
    mpn: string;
    distributorName?: string | null;
    invoiceNumber?: string | null;
    incomingQty: number;
  },
): DuplicateInvoiceCheckResult {
  const normMpn = normalizeMpn(params.mpn);
  const normInv = normalizeInvoiceNo(params.invoiceNumber);
  const distName = String(params.distributorName || "").trim();

  if (!normMpn || !normInv) {
    return {
      isDuplicate: false,
      previouslyReceivedQty: 0,
      remainingExpectedQty: 0,
      matchedUnitCodes: [],
      message: "",
    };
  }

  // Strictly EXCLUDE `in_transit` slots when counting physically received units
  const receivedRows = db
    .prepare(
      `SELECT pu.id, pu.unit_code, pu.part_number, pu.distributor_name, pu.quantity,
              COALESCE(m.part_number, '') AS mat_mpn, COALESCE(m.alternate_mpns, '') AS mat_alt_mpns,
              COALESCE(m.sku, '') AS mat_sku
       FROM part_units pu
       JOIN materials m ON m.id = pu.material_id
       WHERE pu.status != 'in_transit'
         AND upper(trim(pu.distributor_invoice_number)) = ?`,
    )
    .all(normInv) as Array<{
    id: string;
    unit_code: string;
    part_number: string;
    distributor_name: string;
    quantity: number;
    mat_mpn: string;
    mat_alt_mpns: string;
    mat_sku: string;
  }>;

  let previouslyReceivedQty = 0;
  const matchedUnitCodes: string[] = [];

  for (const r of receivedRows) {
    const mpnSet = collectNormalizedMpns(r.part_number, r.mat_mpn, r.mat_alt_mpns, r.mat_sku);
    if (!mpnSet.has(normMpn)) continue;
    if (distName && r.distributor_name && !vendorsOverlap(distName, r.distributor_name)) continue;
    previouslyReceivedQty += Number(r.quantity || 1);
    matchedUnitCodes.push(r.unit_code);
  }

  if (previouslyReceivedQty <= 0) {
    return {
      isDuplicate: false,
      previouslyReceivedQty: 0,
      remainingExpectedQty: 0,
      matchedUnitCodes: [],
      message: "",
    };
  }

  // Check if there are remaining unreceived in_transit slots or open backordered parts_orders on this SAME invoice+MPN
  const inTransitRows = db
    .prepare(
      `SELECT pu.part_number, pu.distributor_name, pu.quantity,
              COALESCE(m.part_number, '') AS mat_mpn, COALESCE(m.alternate_mpns, '') AS mat_alt_mpns,
              COALESCE(m.sku, '') AS mat_sku
       FROM part_units pu
       JOIN materials m ON m.id = pu.material_id
       WHERE pu.status = 'in_transit'
         AND upper(trim(pu.distributor_invoice_number)) = ?`,
    )
    .all(normInv) as Array<{
    part_number: string;
    distributor_name: string;
    quantity: number;
    mat_mpn: string;
    mat_alt_mpns: string;
    mat_sku: string;
  }>;

  let inTransitQty = 0;
  for (const r of inTransitRows) {
    const mpnSet = collectNormalizedMpns(r.part_number, r.mat_mpn, r.mat_alt_mpns, r.mat_sku);
    if (!mpnSet.has(normMpn)) continue;
    if (distName && r.distributor_name && !vendorsOverlap(distName, r.distributor_name)) continue;
    inTransitQty += Number(r.quantity || 1);
  }

  const openOrderRows = db
    .prepare(
      `SELECT po.part_number, COALESCE(po.superseded_part_number, '') AS superseded_part_number,
              po.vendor_name, po.supplier, po.quantity, po.received_qty,
              COALESCE(m.part_number, '') AS mat_mpn, COALESCE(m.alternate_mpns, '') AS mat_alt_mpns,
              COALESCE(m.sku, '') AS mat_sku
       FROM parts_orders po
       LEFT JOIN materials m ON m.id = po.material_id
       WHERE po.status IN ('ordered', 'partially_received')
         AND upper(trim(po.po_invoice_number)) = ?`,
    )
    .all(normInv) as Array<{
    part_number: string;
    superseded_part_number: string;
    vendor_name: string;
    supplier: string;
    quantity: number;
    received_qty: number;
    mat_mpn: string;
    mat_alt_mpns: string;
    mat_sku: string;
  }>;

  let openOrderRemainingQty = 0;
  for (const o of openOrderRows) {
    const mpnSet = collectNormalizedMpns(
      o.part_number || o.mat_mpn,
      o.superseded_part_number,
      o.mat_alt_mpns,
      o.mat_sku,
    );
    if (!mpnSet.has(normMpn)) continue;
    const orderVendor = o.vendor_name || o.supplier || "";
    if (distName && orderVendor && !vendorsOverlap(distName, orderVendor)) continue;
    openOrderRemainingQty += Math.max(0, Number(o.quantity || 0) - Number(o.received_qty || 0));
  }

  const remainingExpectedQty = Math.max(inTransitQty, openOrderRemainingQty);
  const incomingQty = Math.max(0, Number(params.incomingQty || 0));

  // Allow receiving remaining unreceived backordered quantities cleanly without a false warning
  if (remainingExpectedQty > 0 && incomingQty <= remainingExpectedQty) {
    return {
      isDuplicate: false,
      previouslyReceivedQty,
      remainingExpectedQty,
      matchedUnitCodes,
      message: "",
    };
  }

  return {
    isDuplicate: true,
    previouslyReceivedQty,
    remainingExpectedQty,
    matchedUnitCodes,
    message: `Duplicate invoice warning: ${previouslyReceivedQty}× ${params.mpn} on ${distName || "distributor"} invoice #${params.invoiceNumber} was already physically received (${matchedUnitCodes.slice(0, 5).join(", ")}). Confirm override to receive again.`,
  };
}

// ── 5. Mint In-Transit Units Helper (for Mark Part Ordered) ──────────

export function mintInTransitUnitsForOrderSync(
  db: DatabaseSync,
  params: {
    partRequestId: string;
    jobId: string;
    materialId: string;
    partNumber: string;
    quantity: number;
    distributorName: string;
    invoiceNumber: string;
    unitCost: number;
    expectedEta: string;
    trackingNumber: string;
    attachmentId: string | null;
    actorName: string;
    notes?: string;
  },
): Array<{ id: string; unit_code: string }> {
  const mat = db
    .prepare("SELECT id, unit, name FROM materials WHERE id = ?")
    .get(params.materialId) as { id: string; unit: string; name: string } | undefined;
  if (!mat) return [];

  // Re-check existing in_transit units for this part_request_id so repeated Mark Ordered calls don't double-mint
  const existingInTransit = db
    .prepare("SELECT id, unit_code, quantity FROM part_units WHERE part_request_id = ? AND status = 'in_transit'")
    .all(params.partRequestId) as Array<{ id: string; unit_code: string; quantity: number }>;

  if (existingInTransit.length > 0) {
    // Update provenance on existing in_transit slots
    for (const u of existingInTransit) {
      db.prepare(
        `UPDATE part_units
         SET material_id = ?, part_number = ?, distributor_name = ?, distributor_invoice_number = ?,
             unit_cost = ?, expected_eta = ?, tracking_number = ?, attachment_id = COALESCE(?, attachment_id),
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(
        params.materialId,
        params.partNumber,
        params.distributorName,
        params.invoiceNumber,
        params.unitCost,
        params.expectedEta,
        params.trackingNumber,
        params.attachmentId,
        u.id,
      );
    }
    return existingInTransit.map((u) => ({ id: u.id, unit_code: u.unit_code }));
  }

  const isBulk = isBulkConsumableUnit(mat.unit) || !Number.isInteger(params.quantity);
  const createCount = isBulk ? 1 : Math.min(100, Math.max(1, Math.round(params.quantity)));
  const perUnitQty = isBulk ? params.quantity : 1;
  const whId = getMainWarehouseIdSync(db);

  const created: Array<{ id: string; unit_code: string }> = [];
  for (let i = 0; i < createCount; i++) {
    const unitId = randomUUID();
    const unitCode = nextPartUnitCodeSync(db);
    db.prepare(
      `INSERT INTO part_units
        (id, unit_code, material_id, part_number, distributor_name, distributor_invoice_number,
         part_request_id, attachment_id, expected_eta, tracking_number, unit_cost, quantity,
         location_id, status, job_id, received_at, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_transit', ?, '', ?)`,
    ).run(
      unitId,
      unitCode,
      params.materialId,
      params.partNumber,
      params.distributorName,
      params.invoiceNumber,
      params.partRequestId,
      params.attachmentId,
      params.expectedEta,
      params.trackingNumber,
      params.unitCost,
      perUnitQty,
      whId,
      params.jobId,
      params.notes || "",
    );

    recordPartUnitEventSync(db, {
      partUnitId: unitId,
      eventType: "ordered_in_transit",
      actorName: params.actorName,
      locationId: whId,
      jobId: params.jobId,
      summary: `Ordered (In Transit)${params.distributorName ? ` from ${params.distributorName}` : ""}`,
      details: [
        params.invoiceNumber ? `PO/Inv #${params.invoiceNumber}` : "",
        params.expectedEta ? `ETA ${params.expectedEta}` : "",
        params.trackingNumber ? `Tracking ${params.trackingNumber}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    });

    created.push({ id: unitId, unit_code: unitCode });
  }

  return created;
}

/**
 * Cleanly removes any unreceived `in_transit` unit slots when a part request is cancelled.
 */
export function voidInTransitUnitsForOrderSync(db: DatabaseSync, partRequestId: string): number {
  const res = db
    .prepare("DELETE FROM part_units WHERE part_request_id = ? AND status = 'in_transit'")
    .run(partRequestId);
  return Number(res.changes ?? 0);
}

// ── 6. Live Normalized Stock Availability (Guardrail #1) ──────────────

export interface LiveStockAvailability {
  main_warehouse_qty: number;
  vans_qty: number;
  total_available_qty: number;
  by_location: Array<{
    location_id: string;
    location_name: string;
    location_type: string;
    available_qty: number;
  }>;
  matched_material_ids: string[];
  available_units: Array<{
    id: string;
    unit_code: string;
    material_id: string;
    location_id: string | null;
    location_name: string;
    quantity: number;
    received_at: string;
  }>;
}

export async function getLiveStockAvailabilityByMpn(): Promise<{
  byNormMpn: Map<string, LiveStockAvailability>;
  byMaterialId: Map<string, LiveStockAvailability>;
}> {
  await ensurePartUnitsSchema();
  await ensurePartsBoxesSchema();

  const [locations, materials, locStocks, unitCounts, availableUnits] = await Promise.all([
    query<{ id: string; name: string; type: string }>(
      "SELECT id, name, type FROM locations WHERE active = 1 ORDER BY CASE WHEN type = 'warehouse' THEN 0 ELSE 1 END, created_at ASC",
    ),
    query<{ id: string; part_number: string; sku: string; alternate_mpns: string; in_stock: number }>(
      "SELECT id, COALESCE(part_number, '') AS part_number, COALESCE(sku, '') AS sku, COALESCE(alternate_mpns, '') AS alternate_mpns, COALESCE(in_stock, 0) AS in_stock FROM materials",
    ),
    query<{ location_id: string; material_id: string; quantity: number }>(
      "SELECT location_id, material_id, quantity FROM location_stock WHERE quantity > 0",
    ),
    query<{ material_id: string; total_cnt: number }>(
      "SELECT material_id, COUNT(*) AS total_cnt FROM part_units GROUP BY material_id",
    ),
    // Guardrail #1: strictly status = 'in_stock' AND NOT packed inside an active BO-xxxx box
    query<{
      id: string;
      unit_code: string;
      material_id: string;
      location_id: string | null;
      quantity: number;
      received_at: string;
      created_at: string;
    }>(
      `SELECT pu.id, pu.unit_code, pu.material_id, pu.location_id, pu.quantity, pu.received_at, pu.created_at
       FROM part_units pu
       LEFT JOIN parts_boxes pb ON pb.id = pu.current_box_id
       WHERE pu.status = 'in_stock'
         AND (pu.current_box_id IS NULL OR pu.current_box_id = '' OR COALESCE(pb.status, '') IN ('returned', 'closed'))
       ORDER BY pu.received_at ASC, pu.created_at ASC, pu.unit_code ASC`,
    ),
  ]);

  const locMap = new Map(locations.map((l) => [l.id, l]));
  const mainWarehouseId = locations.find((l) => l.type === "warehouse")?.id || null;
  const serializedMatSet = new Set(unitCounts.filter((u) => Number(u.total_cnt) > 0).map((u) => u.material_id));

  const unitsByMat = new Map<string, typeof availableUnits>();
  for (const u of availableUnits) {
    const arr = unitsByMat.get(u.material_id) || [];
    arr.push(u);
    unitsByMat.set(u.material_id, arr);
  }

  const locStockByMat = new Map<string, Array<{ location_id: string; quantity: number }>>();
  for (const ls of locStocks) {
    const arr = locStockByMat.get(ls.material_id) || [];
    arr.push({ location_id: ls.location_id, quantity: Number(ls.quantity || 0) });
    locStockByMat.set(ls.material_id, arr);
  }

  const byMaterialId = new Map<string, LiveStockAvailability>();
  const byNormMpn = new Map<string, LiveStockAvailability>();

  const mergeIntoAvailability = (
    target: LiveStockAvailability,
    matId: string,
    locQtyMap: Map<string, number>,
    units: typeof availableUnits,
  ) => {
    if (!target.matched_material_ids.includes(matId)) {
      target.matched_material_ids.push(matId);
    }
    for (const [locId, qty] of locQtyMap.entries()) {
      if (qty <= 0) continue;
      const loc = locMap.get(locId);
      const locType = loc?.type || "warehouse";
      const locName = loc?.name || "Main Warehouse";
      if (locType === "warehouse") target.main_warehouse_qty += qty;
      else target.vans_qty += qty;
      target.total_available_qty += qty;

      const existingLoc = target.by_location.find((l) => l.location_id === locId);
      if (existingLoc) {
        existingLoc.available_qty += qty;
      } else {
        target.by_location.push({
          location_id: locId,
          location_name: locName,
          location_type: locType,
          available_qty: qty,
        });
      }
    }
    for (const u of units) {
      const effLocId = u.location_id || mainWarehouseId;
      const loc = effLocId ? locMap.get(effLocId) : undefined;
      target.available_units.push({
        id: u.id,
        unit_code: u.unit_code,
        material_id: u.material_id,
        location_id: effLocId,
        location_name: loc?.name || "Main Warehouse",
        quantity: Number(u.quantity || 1),
        received_at: u.received_at || u.created_at,
      });
    }
  };

  for (const m of materials) {
    const locQtyMap = new Map<string, number>();
    const matUnits = unitsByMat.get(m.id) || [];

    if (serializedMatSet.has(m.id)) {
      // Strictly count unboxed in_stock part_units (Guardrail #1)
      for (const u of matUnits) {
        const locId = u.location_id || mainWarehouseId || "unassigned";
        locQtyMap.set(locId, (locQtyMap.get(locId) || 0) + Number(u.quantity || 1));
      }
    } else {
      // Legacy non-serialized material: fall back to location_stock
      for (const ls of locStockByMat.get(m.id) || []) {
        locQtyMap.set(ls.location_id, (locQtyMap.get(ls.location_id) || 0) + ls.quantity);
      }
    }

    const matAvail: LiveStockAvailability = {
      main_warehouse_qty: 0,
      vans_qty: 0,
      total_available_qty: 0,
      by_location: [],
      matched_material_ids: [],
      available_units: [],
    };
    mergeIntoAvailability(matAvail, m.id, locQtyMap, matUnits);
    byMaterialId.set(m.id, matAvail);

    const mpnSet = collectNormalizedMpns(m.part_number, null, m.alternate_mpns, m.sku);
    for (const norm of mpnSet) {
      let bucket = byNormMpn.get(norm);
      if (!bucket) {
        bucket = {
          main_warehouse_qty: 0,
          vans_qty: 0,
          total_available_qty: 0,
          by_location: [],
          matched_material_ids: [],
          available_units: [],
        };
        byNormMpn.set(norm, bucket);
      }
      mergeIntoAvailability(bucket, m.id, locQtyMap, matUnits);
    }
  }

  return { byNormMpn, byMaterialId };
}

// ── 7. Watchdog Filters (Safeguard #3: Active-Ticket Scoping) ─────────

export function subtractBusinessDays(fromDate: Date, businessDays: number): Date {
  const result = new Date(fromDate.getTime());
  let remaining = Math.max(0, Math.floor(businessDays));
  while (remaining > 0) {
    result.setUTCDate(result.getUTCDate() - 1);
    const day = result.getUTCDay();
    if (day !== 0 && day !== 6) {
      remaining -= 1;
    }
  }
  return result;
}

function parseSqlTimestampMs(raw: string | null | undefined): number {
  const s = String(raw || "").trim();
  if (!s) return NaN;
  const iso = s.includes("T") ? s : s.replace(" ", "T") + (s.endsWith("Z") ? "" : "Z");
  return Date.parse(iso);
}

export function isOverdueInTransitOrder(
  order: {
    status: string;
    job_status?: string | null;
    job_system_effect?: string | null;
    eta_date?: string | null;
    ordered_at?: string | null;
    requested_at?: string | null;
  },
  now = new Date(),
): boolean {
  // Safeguard #3: strictly active non-cancelled ordered / partially_received requests on active jobs
  if (order.status !== "ordered" && order.status !== "partially_received") return false;
  if (isTerminalJobStatus(order.job_status, order.job_system_effect)) return false;

  const todayIso = now.toISOString().slice(0, 10);
  const eta = String(order.eta_date || "").trim().slice(0, 10);
  if (eta && /^\d{4}-\d{2}-\d{2}$/.test(eta) && eta < todayIso) {
    return true;
  }

  const businessCutoffMs = subtractBusinessDays(now, 5).getTime();
  const openedAtMs = parseSqlTimestampMs(order.ordered_at || order.requested_at);
  if (Number.isFinite(openedAtMs) && openedAtMs < businessCutoffMs) {
    return true;
  }

  return false;
}

/**
 * Safeguard #3: Returns active, non-terminal job IDs whose non-cancelled parts are 100% received/fulfilled
 * and packed in an active BO-xxxx box for > 48 hours without an upcoming scheduled return visit.
 */
export async function getReadyUnscheduledJobIds(now = new Date()): Promise<Set<string>> {
  await ensureTicketWorkflowSchema();
  await ensurePartsBoxesSchema();

  const db = getRawDatabase();
  const todayIso = now.toISOString().slice(0, 10);
  const cutoff48hMs = now.getTime() - 48 * 60 * 60 * 1000;

  const jobs = db
    .prepare(
      `SELECT j.id, j.status, COALESCE(j.scheduled_date, '') AS scheduled_date,
              COALESCE(j.reschedule_date, '') AS reschedule_date,
              COALESCE(ts.system_effect, 'open') AS system_effect
       FROM jobs j
       LEFT JOIN ticket_statuses ts ON ts.id = j.status_id`,
    )
    .all() as Array<{
    id: string;
    status: string;
    scheduled_date: string;
    reschedule_date: string;
    system_effect: string;
  }>;

  const readyJobIds = new Set<string>();

  for (const job of jobs) {
    // Strictly exclude terminal jobs (completed, cancelled, closed)
    if (isTerminalJobStatus(job.status, job.system_effect)) continue;

    // Exclude jobs that already have an upcoming scheduled return visit (today or future)
    const sched = String(job.scheduled_date || "").slice(0, 10);
    const resched = String(job.reschedule_date || "").slice(0, 10);
    const hasUpcomingReturn =
      (resched && /^\d{4}-\d{2}-\d{2}$/.test(resched) && resched >= todayIso) ||
      (sched && /^\d{4}-\d{2}-\d{2}$/.test(sched) && sched >= todayIso);
    if (hasUpcomingReturn) continue;

    const orders = db
      .prepare(
        "SELECT status, received_at FROM parts_orders WHERE job_id = ? AND status != 'cancelled'",
      )
      .all(job.id) as Array<{ status: string; received_at: string }>;

    if (orders.length === 0) continue;
    const allComplete = orders.every((o) => o.status === "received" || o.status === "fulfilled_from_stock");
    if (!allComplete) continue;

    // Must have an active BO-xxxx Parts Box packed for this job
    const box = db
      .prepare(
        `SELECT id, packed_at, created_at FROM parts_boxes
         WHERE job_id = ? AND status NOT IN ('returned', 'closed')
         ORDER BY packed_at DESC LIMIT 1`,
      )
      .get(job.id) as { id: string; packed_at: string; created_at: string } | undefined;
    if (!box) continue;

    // Check that all parts have been received/packed for > 48 hours
    let readySinceMs = parseSqlTimestampMs(box.packed_at || box.created_at);
    for (const o of orders) {
      const rMs = parseSqlTimestampMs(o.received_at);
      if (Number.isFinite(rMs) && (!Number.isFinite(readySinceMs) || rMs > readySinceMs)) {
        readySinceMs = rMs;
      }
    }
    if (Number.isFinite(readySinceMs) && readySinceMs < cutoff48hMs) {
      readyJobIds.add(job.id);
    }
  }

  return readyJobIds;
}
