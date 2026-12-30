import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { get, getRawDatabase, query, run, runInTransactionSync } from "./db.js";
import { syncUsedPartToDraftInvoice } from "./lib/billing-pipeline.js";
import { recordJobAudit, resolveActorFromContext } from "./fsm-intake-audit.js";
import { ensureAiSchema } from "./lib/ai-provider.js";
import { canViewWholesaleCosts, checkPermission, redactWholesaleFields } from "./middleware/permissions.js";
import {
  applyIncomingPricingToMaterial,
  ensureInventoryPricingSchema,
  resolveMaterialPricingOnCreate,
  sanitizeNullablePositivePrice,
} from "./lib/inventory-pricing.js";
import {
  defaultPartBillingModeForJob,
  ensureMultiPayerSchema,
  maybeStageOemAutoRmaForPartUnit,
} from "./lib/multi-payer-billing.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export const fsmPartUnitsApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

const ErrorSchema = z.object({ error: z.string() });
const IdParam = z.object({ id: z.string().uuid() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

let partUnitsSchemaDbRef: unknown = null;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function isBulkConsumableUnit(unit?: string | null): boolean {
  const u = (unit || "ea").trim().toLowerCase();
  return ["lb", "lbs", "ft", "feet", "oz", "gal", "gallon", "l", "liter", "m", "meter", "roll", "yd"].includes(u);
}

export async function nextPartUnitCode(): Promise<string> {
  await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_unit_counter', '0')");
  await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_unit_prefix', 'P')");
  for (let attempts = 0; attempts < 50; attempts++) {
    const counter = await get<{ value: string }>(
      "UPDATE _meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'part_unit_counter' RETURNING value",
    );
    const prefix = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'part_unit_prefix'");
    const candidate = `${prefix?.value || "P"}-${String(parseInt(counter?.value || "1", 10)).padStart(4, "0")}`;
    const exists = await get<{ id: string }>("SELECT id FROM part_units WHERE unit_code = ?", [candidate]);
    if (!exists) return candidate;
  }
  return `P-${Date.now().toString().slice(-6)}`;
}

export async function recordPartUnitEvent(params: {
  partUnitId: string;
  eventType: string;
  actorName?: string;
  locationId?: string | null;
  boxId?: string | null;
  jobId?: string | null;
  assetId?: string | null;
  summary: string;
  details?: string;
}): Promise<void> {
  await run(
    `INSERT INTO part_unit_events (part_unit_id, event_type, actor_name, location_id, box_id, job_id, asset_id, summary, details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      params.partUnitId,
      params.eventType,
      params.actorName || "Staff",
      params.locationId ?? null,
      params.boxId ?? null,
      params.jobId ?? null,
      params.assetId ?? null,
      params.summary,
      params.details || "",
    ],
  );
}

export async function syncLocationAndMaterialStock(
  materialId: string,
  locationId: string | null,
  delta: number,
): Promise<void> {
  let locId = locationId;
  if (!locId) {
    const wh = await get<{ id: string }>(
      "SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1",
    );
    locId = wh?.id || null;
  }
  if (locId && delta !== 0) {
    const cur = await get<{ quantity: number }>(
      "SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?",
      [locId, materialId],
    );
    const nextQty = Math.max(0, Math.round((Number(cur?.quantity || 0) + delta) * 100) / 100);
    await run(
      `INSERT INTO location_stock (location_id, material_id, quantity, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')`,
      [locId, materialId, nextQty],
    );
    const sumRow = await get<{ total: number }>(
      "SELECT COALESCE(SUM(quantity), 0) AS total FROM location_stock WHERE material_id = ?",
      [materialId],
    );
    await run("UPDATE materials SET in_stock = ? WHERE id = ?", [sumRow?.total ?? 0, materialId]);
  } else if (delta !== 0) {
    await run("UPDATE materials SET in_stock = MAX(0, in_stock + ?) WHERE id = ?", [delta, materialId]);
  }
}

export async function ensurePartUnitsSchema(): Promise<void> {
  const db = getRawDatabase();
  if (partUnitsSchemaDbRef === db) return;
  try {
    await run(`
      CREATE TABLE IF NOT EXISTS part_units (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        unit_code TEXT NOT NULL UNIQUE,
        material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
        part_number TEXT NOT NULL DEFAULT '',
        distributor_name TEXT NOT NULL DEFAULT '',
        distributor_invoice_number TEXT NOT NULL DEFAULT '',
        purchase_order_id TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
        part_request_id TEXT REFERENCES parts_orders(id) ON DELETE SET NULL,
        attachment_id TEXT,
        expected_eta TEXT NOT NULL DEFAULT '',
        tracking_number TEXT NOT NULL DEFAULT '',
        unit_cost REAL NOT NULL DEFAULT 0,
        quantity REAL NOT NULL DEFAULT 1,
        location_id TEXT REFERENCES locations(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'in_stock' CHECK(status IN (
          'in_transit', 'in_stock', 'with_tech', 'awaiting_return', 'used', 'rma_pending', 'rma_returned', 'rma_credited'
        )),
        current_box_id TEXT REFERENCES parts_boxes(id) ON DELETE SET NULL,
        job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
        asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
        received_at TEXT NOT NULL DEFAULT (datetime('now')),
        used_at TEXT NOT NULL DEFAULT '',
        rma_number TEXT NOT NULL DEFAULT '',
        rma_reason TEXT NOT NULL DEFAULT '',
        rma_credit_amount REAL NOT NULL DEFAULT 0,
        rma_credit_memo TEXT NOT NULL DEFAULT '',
        rma_requested_at TEXT NOT NULL DEFAULT '',
        rma_shipped_at TEXT NOT NULL DEFAULT '',
        rma_credited_at TEXT NOT NULL DEFAULT '',
        rma_closed_at TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    // Safeguard 2: Rebuild legacy part_units table if its CHECK constraint does not allow 'in_transit'.
    // PRAGMA foreign_keys MUST be toggled strictly OUTSIDE the transaction and restored in finally.
    const existingDdl = await get<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'part_units'",
    );
    if (existingDdl?.sql && !existingDdl.sql.includes("'in_transit'")) {
      const existingCols = (
        await query<{ name: string }>("PRAGMA table_info(part_units)")
      ).map((col) => col.name);

      db.exec("PRAGMA foreign_keys = OFF");
      try {
        runInTransactionSync((tx) => {
          tx.exec("DROP TABLE IF EXISTS part_units__rebuild");
          tx.exec(`
            CREATE TABLE part_units__rebuild (
              id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
              unit_code TEXT NOT NULL UNIQUE,
              material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
              part_number TEXT NOT NULL DEFAULT '',
              distributor_name TEXT NOT NULL DEFAULT '',
              distributor_invoice_number TEXT NOT NULL DEFAULT '',
              purchase_order_id TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
              part_request_id TEXT REFERENCES parts_orders(id) ON DELETE SET NULL,
              attachment_id TEXT,
              expected_eta TEXT NOT NULL DEFAULT '',
              tracking_number TEXT NOT NULL DEFAULT '',
              unit_cost REAL NOT NULL DEFAULT 0,
              quantity REAL NOT NULL DEFAULT 1,
              location_id TEXT REFERENCES locations(id) ON DELETE SET NULL,
              status TEXT NOT NULL DEFAULT 'in_stock' CHECK(status IN (
                'in_transit', 'in_stock', 'with_tech', 'awaiting_return', 'used', 'rma_pending', 'rma_returned', 'rma_credited'
              )),
              current_box_id TEXT REFERENCES parts_boxes(id) ON DELETE SET NULL,
              job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
              asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
              received_at TEXT NOT NULL DEFAULT (datetime('now')),
              used_at TEXT NOT NULL DEFAULT '',
              rma_number TEXT NOT NULL DEFAULT '',
              rma_reason TEXT NOT NULL DEFAULT '',
              rma_credit_amount REAL NOT NULL DEFAULT 0,
              rma_credit_memo TEXT NOT NULL DEFAULT '',
              rma_requested_at TEXT NOT NULL DEFAULT '',
              rma_shipped_at TEXT NOT NULL DEFAULT '',
              rma_credited_at TEXT NOT NULL DEFAULT '',
              rma_closed_at TEXT NOT NULL DEFAULT '',
              notes TEXT NOT NULL DEFAULT '',
              created_at TEXT NOT NULL DEFAULT (datetime('now')),
              updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
          `);
          const targetColInfo = tx.prepare("PRAGMA table_info(part_units__rebuild)").all() as Array<{
            name: string;
            notnull: number;
            dflt_value: string | null;
          }>;
          const sharedCols = targetColInfo.filter((col) => existingCols.includes(col.name));
          if (sharedCols.length > 0) {
            const insertCols = sharedCols.map((c) => `"${c.name}"`).join(", ");
            const selectExprs = sharedCols
              .map((c) => (c.notnull && c.dflt_value !== null ? `COALESCE("${c.name}", ${c.dflt_value})` : `"${c.name}"`))
              .join(", ");
            tx.exec(`INSERT INTO part_units__rebuild (${insertCols}) SELECT ${selectExprs} FROM part_units`);
          }
          tx.exec("DROP TABLE part_units");
          tx.exec("ALTER TABLE part_units__rebuild RENAME TO part_units");
        });
      } finally {
        db.exec("PRAGMA foreign_keys = ON");
      }
    }

    await ensureColumn("part_units", "part_request_id", "TEXT REFERENCES parts_orders(id) ON DELETE SET NULL");
    await ensureColumn("part_units", "attachment_id", "TEXT");
    await ensureColumn("part_units", "expected_eta", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("part_units", "tracking_number", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("part_units", "rma_shipped_at", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("part_units", "rma_credited_at", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("part_units", "rma_closed_at", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("part_units", "list_price", "REAL");
    await ensureColumn("materials", "alternate_mpns", "TEXT NOT NULL DEFAULT ''");
    await ensureInventoryPricingSchema();
    await ensureColumn("purchase_orders", "vendor_invoice_number", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("parts_box_items", "part_unit_id", "TEXT");
    await ensureColumn("parts_box_items", "unit_code", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("parts_box_items", "distributor_invoice_number", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("job_materials", "part_unit_id", "TEXT");
    await ensureColumn("job_materials", "unit_code", "TEXT NOT NULL DEFAULT ''");

    await run("CREATE INDEX IF NOT EXISTS idx_part_units_material ON part_units(material_id, status)");
    await run("CREATE INDEX IF NOT EXISTS idx_part_units_code ON part_units(unit_code)");
    await run("CREATE INDEX IF NOT EXISTS idx_part_units_mpn ON part_units(part_number)");
    await run("CREATE INDEX IF NOT EXISTS idx_part_units_invoice ON part_units(distributor_invoice_number)");
    await run("CREATE INDEX IF NOT EXISTS idx_part_units_box ON part_units(current_box_id)");
    await run("CREATE INDEX IF NOT EXISTS idx_part_units_job ON part_units(job_id)");
    await run("CREATE INDEX IF NOT EXISTS idx_part_units_request ON part_units(part_request_id, status)");

    await run(`
      CREATE TABLE IF NOT EXISTS part_unit_events (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        part_unit_id TEXT NOT NULL REFERENCES part_units(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        actor_name TEXT NOT NULL DEFAULT 'Staff',
        location_id TEXT,
        box_id TEXT,
        job_id TEXT,
        asset_id TEXT,
        summary TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_part_unit_events_unit ON part_unit_events(part_unit_id, created_at DESC)");

    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_unit_counter', '0')");
    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_unit_prefix', 'P')");

    // Ensure seeded / legacy materials have a real MPN (part_number) rather than empty string
    const starterMpns: Array<[string, string, string]> = [
      ["c0e9d6ae-cac3-4b10-955e-fb0c9f459f1e", "HCCY1XU02AA", "Johnstone Supply"],
      ["7fafaeef-2f0b-4706-8185-a88786aeff5b", "TRCFD455", "Ferguson HVAC"],
      ["278ff03f-8d20-4e0e-ba7c-93da37fdff60", "R410A-25CYL", "Grainger Industrial"],
    ];
    for (const [matId, mpn, supplier] of starterMpns) {
      await run(
        `UPDATE materials
         SET part_number = CASE WHEN COALESCE(part_number, '') = '' THEN ? ELSE part_number END,
             supplier = CASE WHEN COALESCE(supplier, '') = '' THEN ? ELSE supplier END
         WHERE id = ?`,
        [mpn, supplier, matId],
      );
    }
    await run(
      "UPDATE materials SET part_number = sku WHERE COALESCE(part_number, '') = '' AND COALESCE(sku, '') != ''",
    );

    // Backfill legacy on-hand stock into traceable P-xxxx units once (only for materials with 0 units so far)
    const wh = await get<{ id: string }>(
      "SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1",
    );
    const mats = await query<{
      id: string;
      name: string;
      part_number: string;
      sku: string;
      supplier: string;
      unit: string;
      unit_cost: number;
      in_stock: number;
    }>("SELECT id, name, COALESCE(part_number, '') AS part_number, COALESCE(sku, '') AS sku, COALESCE(supplier, '') AS supplier, unit, unit_cost, in_stock FROM materials ORDER BY created_at ASC, name ASC");

    for (const m of mats) {
      const existingCount = await get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM part_units WHERE material_id = ?",
        [m.id],
      );
      if ((existingCount?.n || 0) > 0 || Number(m.in_stock || 0) <= 0) continue;

      const locStocks = await query<{ location_id: string; quantity: number }>(
        "SELECT location_id, quantity FROM location_stock WHERE material_id = ? AND quantity > 0",
        [m.id],
      );
      const buckets =
        locStocks.length > 0
          ? locStocks
          : [{ location_id: wh?.id || "", quantity: Number(m.in_stock || 0) }];

      const mpn = m.part_number || m.sku || m.name;
      const distName = m.supplier || "Initial Warehouse Stock";

      for (const b of buckets) {
        const locId = b.location_id || null;
        if (isBulkConsumableUnit(m.unit) || !Number.isInteger(b.quantity) || b.quantity > 25) {
          const code = await nextPartUnitCode();
          const created = await get<{ id: string }>(
            `INSERT INTO part_units (unit_code, material_id, part_number, distributor_name, distributor_invoice_number, unit_cost, quantity, location_id, status, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in_stock', ?) RETURNING id`,
            [code, m.id, mpn, distName, "OPENING-BAL", Number(m.unit_cost || 0), b.quantity, locId, "Initial inventory stock lot"],
          );
          if (created?.id) {
            await recordPartUnitEvent({
              partUnitId: created.id,
              eventType: "received",
              actorName: "System",
              locationId: locId,
              summary: `Initial stock lot (${b.quantity} ${m.unit}) recorded`,
              details: `${distName} · Opening Balance`,
            });
          }
        } else {
          const count = Math.max(1, Math.round(b.quantity));
          for (let i = 0; i < count; i++) {
            const code = await nextPartUnitCode();
            const created = await get<{ id: string }>(
              `INSERT INTO part_units (unit_code, material_id, part_number, distributor_name, distributor_invoice_number, unit_cost, quantity, location_id, status, notes)
               VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'in_stock', ?) RETURNING id`,
              [code, m.id, mpn, distName, "OPENING-BAL", Number(m.unit_cost || 0), locId, "Initial inventory stock"],
            );
            if (created?.id) {
              await recordPartUnitEvent({
                partUnitId: created.id,
                eventType: "received",
                actorName: "System",
                locationId: locId,
                summary: "Initial shelf stock registered",
                details: `${distName} · Opening Balance`,
              });
            }
          }
        }
      }
    }
    partUnitsSchemaDbRef = db;
  } catch (err) {
    console.error("Part units migration error:", err);
    partUnitsSchemaDbRef = null;
  }
}

export async function hydratePartUnits(rows: Array<Record<string, unknown>>) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => String(r.id));
  const placeholders = ids.map(() => "?").join(",");
  const eventCounts = await query<{ part_unit_id: string; n: number }>(
    `SELECT part_unit_id, COUNT(*) AS n FROM part_unit_events WHERE part_unit_id IN (${placeholders}) GROUP BY part_unit_id`,
    ids,
  );
  const countMap = new Map(eventCounts.map((e) => [e.part_unit_id, Number(e.n || 0)]));
  return rows.map((r) => ({
    ...r,
    unit_cost: Number(r.unit_cost || 0),
    list_price: r.list_price != null && Number(r.list_price) > 0 ? Number(r.list_price) : null,
    quantity: Number(r.quantity || 1),
    rma_credit_amount: Number(r.rma_credit_amount || 0),
    event_count: countMap.get(String(r.id)) ?? 0,
  }));
}

export async function loadPartUnitById(id: string) {
  await ensurePartUnitsSchema();
  await ensureAiSchema();
  const row = await get<Record<string, unknown>>(
    `SELECT pu.*,
       m.name AS material_name,
       m.unit AS material_unit,
       COALESCE(NULLIF(pu.part_number, ''), NULLIF(m.part_number, ''), m.sku, '') AS resolved_part_number,
       l.name AS location_name,
       po.identifier AS purchase_order_identifier,
       pb.identifier AS box_identifier,
       j.identifier AS job_identifier,
       c.name AS customer_name,
       a.name AS asset_name,
       a.serial_number AS asset_serial_number,
       da.filename AS attachment_filename,
       da.mime_type AS attachment_mime_type
     FROM part_units pu
     JOIN materials m ON m.id = pu.material_id
     LEFT JOIN locations l ON l.id = pu.location_id
     LEFT JOIN purchase_orders po ON po.id = pu.purchase_order_id
     LEFT JOIN parts_boxes pb ON pb.id = pu.current_box_id
     LEFT JOIN jobs j ON j.id = pu.job_id
     LEFT JOIN customers c ON c.id = j.customer_id
     LEFT JOIN assets a ON a.id = pu.asset_id
     LEFT JOIN document_attachments da ON da.id = pu.attachment_id
     WHERE pu.id = ?`,
    [id],
  );
  if (!row) return null;
  const events = await query<Record<string, unknown>>(
    `SELECT e.*,
       l.name AS location_name,
       pb.identifier AS box_identifier,
       j.identifier AS job_identifier
     FROM part_unit_events e
     LEFT JOIN locations l ON l.id = e.location_id
     LEFT JOIN parts_boxes pb ON pb.id = e.box_id
     LEFT JOIN jobs j ON j.id = e.job_id
     WHERE e.part_unit_id = ?
     ORDER BY e.created_at DESC, e.rowid DESC`,
    [id],
  );
  return {
    ...row,
    part_number: String(row.resolved_part_number || row.part_number || ""),
    unit_cost: Number(row.unit_cost || 0),
    list_price: row.list_price != null && Number(row.list_price) > 0 ? Number(row.list_price) : null,
    quantity: Number(row.quantity || 1),
    rma_credit_amount: Number(row.rma_credit_amount || 0),
    events,
  };
}

export async function mintPartUnits(params: {
  materialId: string;
  qty: number;
  distributorName?: string;
  distributorInvoiceNumber?: string;
  purchaseOrderId?: string | null;
  purchaseOrderIdentifier?: string | null;
  unitCost?: number;
  listPrice?: number | null;
  locationId?: string | null;
  actorName?: string;
  notes?: string;
  attachmentId?: string | null;
}): Promise<Array<Record<string, unknown>>> {
  await ensurePartUnitsSchema();
  await ensureAiSchema();
  const mat = await get<{
    id: string;
    name: string;
    part_number: string;
    sku: string;
    supplier: string;
    unit: string;
    unit_cost: number;
    list_price: number | null;
  }>(
    "SELECT id, name, COALESCE(part_number, '') AS part_number, COALESCE(sku, '') AS sku, COALESCE(supplier, '') AS supplier, unit, unit_cost, list_price FROM materials WHERE id = ?",
    [params.materialId],
  );
  if (!mat) return [];

  let locId = params.locationId ?? null;
  if (!locId) {
    const wh = await get<{ id: string }>(
      "SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1",
    );
    locId = wh?.id || null;
  }
  const loc = locId ? await get<{ name: string }>("SELECT name FROM locations WHERE id = ?", [locId]) : null;

  const mpn = mat.part_number || mat.sku || mat.name;
  const distName = (params.distributorName || mat.supplier || "").trim();
  const distInv = (params.distributorInvoiceNumber || "").trim();
  const cost = params.unitCost !== undefined && params.unitCost >= 0 ? params.unitCost : Number(mat.unit_cost || 0);
  const unitListPrice =
    sanitizeNullablePositivePrice(params.listPrice) ?? sanitizeNullablePositivePrice(mat.list_price);
  const attachmentId = params.attachmentId ?? null;
  const mintedIds: string[] = [];

  const isBulk = isBulkConsumableUnit(mat.unit) || !Number.isInteger(params.qty);
  const createCount = isBulk ? 1 : Math.min(100, Math.max(1, Math.round(params.qty)));
  const perUnitQty = isBulk ? params.qty : 1;

  const summaryParts = [
    params.purchaseOrderIdentifier ? `Received via ${params.purchaseOrderIdentifier}` : "Received into inventory",
    loc?.name ? `at ${loc.name}` : "",
  ].filter(Boolean);
  const detailParts = [
    distName ? `Distributor: ${distName}` : "",
    distInv ? `Invoice #${distInv}` : "",
    cost > 0 ? `$${cost.toFixed(2)}/${mat.unit}` : "",
    params.notes || "",
  ].filter(Boolean);

  for (let i = 0; i < createCount; i++) {
    const unitCode = await nextPartUnitCode();
    const created = await get<{ id: string }>(
      `INSERT INTO part_units (
         unit_code, material_id, part_number, distributor_name, distributor_invoice_number,
         purchase_order_id, unit_cost, list_price, quantity, location_id, status, notes, attachment_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_stock', ?, ?) RETURNING id`,
      [
        unitCode,
        mat.id,
        mpn,
        distName,
        distInv,
        params.purchaseOrderId ?? null,
        cost,
        unitListPrice,
        perUnitQty,
        locId,
        params.notes || "",
        attachmentId,
      ],
    );
    if (created?.id) {
      mintedIds.push(created.id);
      await recordPartUnitEvent({
        partUnitId: created.id,
        eventType: "received",
        actorName: params.actorName || "Staff",
        locationId: locId,
        summary: summaryParts.join(" "),
        details: detailParts.join(" · "),
      });
    }
  }

  if (mintedIds.length === 0) return [];
  const placeholders = mintedIds.map(() => "?").join(",");
  const rows = await query<Record<string, unknown>>(
    `SELECT pu.*,
       m.name AS material_name,
       m.unit AS material_unit,
       l.name AS location_name,
       po.identifier AS purchase_order_identifier,
       da.filename AS attachment_filename,
       da.mime_type AS attachment_mime_type
     FROM part_units pu
     JOIN materials m ON m.id = pu.material_id
     LEFT JOIN locations l ON l.id = pu.location_id
     LEFT JOIN purchase_orders po ON po.id = pu.purchase_order_id
     LEFT JOIN document_attachments da ON da.id = pu.attachment_id
     WHERE pu.id IN (${placeholders})
     ORDER BY pu.unit_code ASC`,
    mintedIds,
  );
  return hydratePartUnits(rows);
}

export interface PartUnitMaterialSummary {
  total_units: number;
  in_transit_units: number;
  in_stock_units: number;
  with_tech_units: number;
  awaiting_return_units: number;
  used_units: number;
  rma_open_units: number;
  rma_credited_units: number;
}

export async function getPartUnitSummaryMap(): Promise<Map<string, PartUnitMaterialSummary>> {
  await ensurePartUnitsSchema();
  // Guardrail #1: Exclude any unit packed inside an active BO-xxxx Parts Box from in_stock_units availability.
  const rows = await query<{
    material_id: string;
    status: string;
    is_boxed_active: number;
    cnt: number;
    qty_sum: number;
  }>(
    `SELECT pu.material_id,
            pu.status,
            CASE
              WHEN pu.current_box_id IS NOT NULL
                   AND pu.current_box_id != ''
                   AND COALESCE(pb.status, 'packed') NOT IN ('returned', 'closed')
              THEN 1 ELSE 0
            END AS is_boxed_active,
            COUNT(*) AS cnt,
            COALESCE(SUM(pu.quantity), 0) AS qty_sum
     FROM part_units pu
     LEFT JOIN parts_boxes pb ON pb.id = pu.current_box_id
     GROUP BY pu.material_id, pu.status, is_boxed_active`,
  );
  const map = new Map<string, PartUnitMaterialSummary>();
  for (const r of rows) {
    const entry = map.get(r.material_id) || {
      total_units: 0,
      in_transit_units: 0,
      in_stock_units: 0,
      with_tech_units: 0,
      awaiting_return_units: 0,
      used_units: 0,
      rma_open_units: 0,
      rma_credited_units: 0,
    };
    const q = Number(r.qty_sum || 0);
    entry.total_units += Number(r.cnt || 0);
    if (r.status === "in_transit") entry.in_transit_units += q;
    else if (r.status === "in_stock" && Number(r.is_boxed_active) === 0) entry.in_stock_units += q;
    else if (r.status === "in_stock" && Number(r.is_boxed_active) === 1) entry.with_tech_units += q;
    else if (r.status === "with_tech") entry.with_tech_units += q;
    else if (r.status === "awaiting_return") entry.awaiting_return_units += q;
    else if (r.status === "used") entry.used_units += q;
    else if (r.status === "rma_pending" || r.status === "rma_returned") entry.rma_open_units += q;
    else if (r.status === "rma_credited") entry.rma_credited_units += q;
    map.set(r.material_id, entry);
  }
  return map;
}

// ── Routes ────────────────────────────────────────────────────────────

fsmPartUnitsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/part-units",
    request: {
      query: z.object({
        material_id: z.string().optional(),
        status: z.string().optional(),
        search: z.string().optional(),
        rma_only: z.string().optional(),
        location_id: z.string().optional(),
        box_id: z.string().optional(),
        job_id: z.string().optional(),
      }),
    },
    responses: {
      200: { description: "List serialized P-xxxx part units", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["tab.inventory", "tab.boxes", "tab.rmas", "tab.jobs"]);
    if (errorResponse) return errorResponse as never;
    const allowCosts = await canViewWholesaleCosts(c);
    await ensurePartUnitsSchema();
    await ensureAiSchema();
    const q = c.req.valid("query");
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (q.material_id) {
      clauses.push("pu.material_id = ?");
      params.push(q.material_id);
    }
    if (q.status && q.status !== "all") {
      if (q.status === "on_hand") {
        // Guardrail #1: exclude in_transit and exclude units locked in active BO-xxxx boxes from available shelf stock
        clauses.push(
          "pu.status = 'in_stock' AND (pu.current_box_id IS NULL OR pu.current_box_id = '' OR COALESCE(pb.status, '') IN ('returned', 'closed'))",
        );
      } else if (q.status === "in_transit") {
        clauses.push("pu.status = 'in_transit'");
      } else if (q.status === "out_with_tech") {
        clauses.push("pu.status IN ('with_tech', 'awaiting_return')");
      } else if (q.status === "rma") {
        clauses.push("pu.status IN ('rma_pending', 'rma_returned', 'rma_credited')");
      } else {
        clauses.push("pu.status = ?");
        params.push(q.status);
      }
    }
    if (q.rma_only === "1" || q.rma_only === "true") {
      clauses.push("pu.status IN ('rma_pending', 'rma_returned', 'rma_credited')");
    }
    if (q.location_id) {
      clauses.push("pu.location_id = ?");
      params.push(q.location_id);
    }
    if (q.box_id) {
      clauses.push("pu.current_box_id = ?");
      params.push(q.box_id);
    }
    if (q.job_id) {
      clauses.push("pu.job_id = ?");
      params.push(q.job_id);
    }
    if (q.search?.trim()) {
      const like = `%${q.search.trim()}%`;
      clauses.push(
        "(pu.unit_code LIKE ? OR pu.part_number LIKE ? OR pu.distributor_name LIKE ? OR pu.distributor_invoice_number LIKE ? OR pu.rma_number LIKE ? OR m.name LIKE ?)",
      );
      params.push(like, like, like, like, like, like);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await query<Record<string, unknown>>(
      `SELECT pu.*,
         m.name AS material_name,
         m.unit AS material_unit,
         COALESCE(NULLIF(pu.part_number, ''), NULLIF(m.part_number, ''), m.sku, '') AS resolved_part_number,
         l.name AS location_name,
         po.identifier AS purchase_order_identifier,
         pb.identifier AS box_identifier,
         j.identifier AS job_identifier,
         c.name AS customer_name,
         a.name AS asset_name,
         a.serial_number AS asset_serial_number,
         da.filename AS attachment_filename,
         da.mime_type AS attachment_mime_type
       FROM part_units pu
       JOIN materials m ON m.id = pu.material_id
       LEFT JOIN locations l ON l.id = pu.location_id
       LEFT JOIN purchase_orders po ON po.id = pu.purchase_order_id
       LEFT JOIN parts_boxes pb ON pb.id = pu.current_box_id
       LEFT JOIN jobs j ON j.id = pu.job_id
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN assets a ON a.id = pu.asset_id
       LEFT JOIN document_attachments da ON da.id = pu.attachment_id
       ${where}
       ORDER BY
         CASE pu.status
           WHEN 'in_transit' THEN 0
           WHEN 'awaiting_return' THEN 1
           WHEN 'with_tech' THEN 2
           WHEN 'rma_pending' THEN 3
           WHEN 'rma_returned' THEN 4
           WHEN 'in_stock' THEN 5
           WHEN 'used' THEN 6
           ELSE 7
         END,
         pu.created_at DESC,
         pu.unit_code DESC
       LIMIT 400`,
      params,
    );
    const units = await hydratePartUnits(
      rows.map((r) => ({ ...r, part_number: String(r.resolved_part_number || r.part_number || "") })),
    );
    return c.json({ units: redactWholesaleFields(units, allowCosts) }, 200);
  },
);

fsmPartUnitsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/part-units/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Part unit detail with provenance history", content: json(z.any()) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["tab.inventory", "tab.boxes", "tab.rmas", "tab.jobs"]);
    if (errorResponse) return errorResponse as never;
    const allowCosts = await canViewWholesaleCosts(c);
    const { id } = c.req.valid("param");
    const unit = await loadPartUnitById(id);
    if (!unit) return c.json({ error: "Part unit not found" }, 404);
    return c.json({ unit: redactWholesaleFields(unit, allowCosts) }, 200);
  },
);

fsmPartUnitsApp.openapi(
  createRoute({
    method: "post",
    path: "/api/part-units/receive",
    request: {
      body: {
        content: json(
          z.object({
            material_id: z.string().uuid().optional(),
            part_number: z.string().trim().max(120).optional(),
            name: z.string().trim().max(180).optional(),
            sku: z.string().trim().max(120).optional(),
            unit: z.string().trim().max(24).optional(),
            quantity: z.number().positive().max(500),
            unit_cost: z.number().min(0).optional(),
            list_price: z.number().min(0).nullable().optional(),
            distributor_name: z.string().trim().max(160).optional(),
            distributor_invoice_number: z.string().trim().max(120).optional(),
            location_id: z.string().uuid().nullable().optional(),
            notes: z.string().trim().max(400).optional(),
            attachment_id: z.string().uuid().nullable().optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Stock received and individual P-xxxx units minted", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
      404: { description: "Catalog part not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
    if (errorResponse) return errorResponse as never;
    await ensurePartUnitsSchema();
    const b = c.req.valid("json");
    const allowCosts = await canViewWholesaleCosts(c);
    const actor = await resolveActorFromContext(c);

    let materialId = b.material_id || null;
    let createdNewMaterial = false;
    if (!materialId) {
      const mpn = (b.part_number || "").trim();
      if (!mpn && !b.name?.trim()) {
        return c.json({ error: "Choose an existing part or provide a Manufacturer Part Number and Name." }, 400);
      }
      if (mpn) {
        const existing = await get<{ id: string }>(
          "SELECT id FROM materials WHERE lower(COALESCE(part_number, '')) = lower(?) LIMIT 1",
          [mpn],
        );
        if (existing?.id) materialId = existing.id;
      }
      if (!materialId) {
        const initialPricing = resolveMaterialPricingOnCreate({
          unitCost: b.unit_cost,
          listPrice: b.list_price,
          allowCostWrite: allowCosts,
        });
        const created = await get<{ id: string }>(
          `INSERT INTO materials (part_code, name, sku, part_number, supplier, reorder_point, unit, unit_cost, list_price, retail_price, markup_pct, pricing_mode, in_stock)
           VALUES ('', ?, ?, ?, ?, 2, ?, ?, ?, ?, ?, ?, 0) RETURNING id`,
          [
            b.name?.trim() || mpn,
            b.sku?.trim() || "",
            mpn,
            b.distributor_name?.trim() || "",
            b.unit?.trim() || "ea",
            initialPricing.unit_cost,
            initialPricing.list_price,
            initialPricing.retail_price,
            initialPricing.markup_pct,
            initialPricing.pricing_mode,
          ],
        );
        materialId = created!.id;
        createdNewMaterial = true;
      }
    }

    const mat = await get<{ id: string }>("SELECT id FROM materials WHERE id = ?", [materialId]);
    if (!mat) return c.json({ error: "Catalog part not found" }, 404);

    if (!createdNewMaterial) {
      await applyIncomingPricingToMaterial(materialId, {
        unitCost: allowCosts ? b.unit_cost : undefined,
        listPrice: b.list_price,
        distributorName: b.distributor_name,
        allowCostWrite: allowCosts,
      });
    }

    await syncLocationAndMaterialStock(materialId, b.location_id ?? null, b.quantity);

    const units = await mintPartUnits({
      materialId,
      qty: b.quantity,
      distributorName: b.distributor_name,
      distributorInvoiceNumber: b.distributor_invoice_number,
      unitCost: allowCosts ? b.unit_cost : undefined,
      listPrice: b.list_price,
      locationId: b.location_id ?? null,
      actorName: actor.actorName,
      notes: b.notes,
      attachmentId: b.attachment_id ?? null,
    });

    if (b.attachment_id && units[0]?.id) {
      await run(
        "UPDATE document_attachments SET record_type = 'part_unit_batch', record_id = ? WHERE id = ?",
        [b.distributor_invoice_number?.trim() || String(units[0].id), b.attachment_id],
      );
    }

    const updatedMat = await get<Record<string, unknown>>("SELECT * FROM materials WHERE id = ?", [materialId]);
    return c.json(
      {
        ok: true,
        units: redactWholesaleFields(units, allowCosts),
        material: redactWholesaleFields(updatedMat, allowCosts),
      },
      201,
    );
  },
);

fsmPartUnitsApp.openapi(
  createRoute({
    method: "post",
    path: "/api/part-units/{id}/use",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            job_id: z.string().uuid(),
            notes: z.string().trim().max(300).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Unit marked used on job", content: json(z.any()) },
      400: { description: "Invalid status", content: json(ErrorSchema) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.inventory.scan_use");
    if (errorResponse) return errorResponse as never;
    await ensurePartUnitsSchema();
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const actor = await resolveActorFromContext(c);

    const unit = await get<{
      id: string;
      unit_code: string;
      material_id: string;
      part_number: string;
      unit_cost: number;
      quantity: number;
      location_id: string | null;
      status: string;
      current_box_id: string | null;
    }>("SELECT * FROM part_units WHERE id = ?", [id]);
    if (!unit) return c.json({ error: "Part unit not found" }, 404);
    if (!["in_stock", "with_tech", "awaiting_return"].includes(unit.status)) {
      return c.json({ error: `Unit ${unit.unit_code} is already ${unit.status.replaceAll("_", " ")}.` }, 400);
    }

    await ensureMultiPayerSchema();
    const job = await get<{ id: string; identifier: string; asset_id: string | null; billing_mode: string }>(
      "SELECT id, identifier, asset_id, COALESCE(billing_mode, 'cod') AS billing_mode FROM jobs WHERE id = ?",
      [b.job_id],
    );
    if (!job) return c.json({ error: "Job not found" }, 404);

    const mat = await get<{ name: string; unit_cost: number; retail_price: number }>(
      "SELECT name, unit_cost, COALESCE(retail_price, 0) AS retail_price FROM materials WHERE id = ?",
      [unit.material_id],
    );
    const cost = Number(unit.unit_cost || mat?.unit_cost || 0);
    const retail = Number(mat?.retail_price || 0) > 0 ? Number(mat?.retail_price) : cost;
    const partBillingMode = defaultPartBillingModeForJob(job.billing_mode);

    await run(
      `UPDATE part_units
       SET status = 'used', job_id = ?, asset_id = ?, current_box_id = NULL, used_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ?`,
      [job.id, job.asset_id ?? null, unit.id],
    );

    // If this unit was inside a parts box, update its box item row as used too
    if (unit.current_box_id) {
      await run(
        `UPDATE parts_box_items
         SET qty_used = qty_packed, qty_unused = 0, item_status = 'used'
         WHERE box_id = ? AND part_unit_id = ?`,
        [unit.current_box_id, unit.id],
      );
    }

    const jmRow = await get<{ id: string }>(
      `INSERT INTO job_materials (job_id, material_id, quantity, unit_cost, unit_cost_snapshot, retail_price_snapshot, part_unit_id, unit_code, part_billing_mode, occurred_at, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now')) RETURNING id`,
      [job.id, unit.material_id, unit.quantity || 1, cost, cost, retail, unit.id, unit.unit_code, partBillingMode],
    );

    await syncLocationAndMaterialStock(unit.material_id, unit.location_id, -(unit.quantity || 1));

    await syncUsedPartToDraftInvoice({
      jobId: job.id,
      materialId: unit.material_id,
      description: mat?.name || unit.part_number || "Used Part",
      quantity: unit.quantity || 1,
      unitPrice: retail,
      unitCost: cost,
      partBillingMode,
      sourcePartLogId: jmRow?.id ?? null,
      sourceBoxId: unit.current_box_id ?? null,
    });

    await recordPartUnitEvent({
      partUnitId: unit.id,
      eventType: "used_on_job",
      actorName: actor.actorName,
      locationId: unit.location_id,
      boxId: unit.current_box_id,
      jobId: job.id,
      assetId: job.asset_id,
      summary: `Installed / used on ${job.identifier}`,
      details: b.notes || `${unit.part_number} (${mat?.name || "Part"})`,
    });

    const autoRma = await maybeStageOemAutoRmaForPartUnit({
      partUnitId: unit.id,
      jobId: job.id,
      partBillingMode,
      actorName: actor.actorName,
    });

    await recordJobAudit({
      jobId: job.id,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      action: "part_unit_used",
      summary: `Installed unit ${unit.unit_code} (${unit.part_number})`,
      changes: [
        {
          field: "job_materials",
          label: `${unit.unit_code} · ${unit.part_number}`,
          before: unit.status.replaceAll("_", " "),
          after: autoRma.staged ? "Used on job (OEM Auto-RMA staged)" : "Used on job",
        },
      ],
    });

    return c.json({ ok: true, unit: await loadPartUnitById(unit.id), oem_auto_rma: autoRma }, 200);
  },
);

fsmPartUnitsApp.openapi(
  createRoute({
    method: "post",
    path: "/api/part-units/{id}/rma",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            action: z.enum(["request", "mark_shipped", "mark_credited", "cancel"]),
            rma_number: z.string().trim().max(120).optional(),
            rma_reason: z.string().trim().max(160).optional(),
            rma_credit_amount: z.number().min(0).optional(),
            rma_credit_memo: z.string().trim().max(120).optional(),
            return_location_id: z.string().uuid().nullable().optional(),
            notes: z.string().trim().max(400).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "RMA status updated", content: json(z.any()) },
      400: { description: "Invalid RMA transition", content: json(ErrorSchema) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.inventory.manage_rmas");
    if (errorResponse) return errorResponse as never;
    await ensurePartUnitsSchema();
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const actor = await resolveActorFromContext(c);

    const unit = await get<{
      id: string;
      unit_code: string;
      material_id: string;
      distributor_name: string;
      distributor_invoice_number: string;
      unit_cost: number;
      quantity: number;
      location_id: string | null;
      status: string;
      current_box_id: string | null;
      rma_number: string;
      rma_reason: string;
      rma_credit_amount: number;
      rma_credit_memo: string;
    }>("SELECT * FROM part_units WHERE id = ?", [id]);
    if (!unit) return c.json({ error: "Part unit not found" }, 404);

    if (b.action === "request") {
      const wasInInventory = ["in_stock", "with_tech", "awaiting_return"].includes(unit.status);
      if (unit.status === "rma_credited") {
        return c.json({ error: "This unit has already been credited by the distributor." }, 400);
      }
      const rmaNum = b.rma_number ?? unit.rma_number ?? "";
      const rmaReason = b.rma_reason || unit.rma_reason || "Unused — Return for Credit";
      const creditAmt = b.rma_credit_amount ?? (Number(unit.rma_credit_amount || 0) || Number(unit.unit_cost || 0));

      await run(
        `UPDATE part_units
         SET status = 'rma_pending',
             current_box_id = NULL,
             rma_number = ?,
             rma_reason = ?,
             rma_credit_amount = ?,
             rma_requested_at = CASE WHEN rma_requested_at = '' THEN datetime('now') ELSE rma_requested_at END,
             notes = CASE WHEN ? != '' THEN ? ELSE notes END,
             updated_at = datetime('now')
         WHERE id = ?`,
        [rmaNum, rmaReason, creditAmt, b.notes || "", b.notes || "", unit.id],
      );

      if (wasInInventory) {
        await syncLocationAndMaterialStock(unit.material_id, unit.location_id, -(unit.quantity || 1));
      }
      if (unit.current_box_id) {
        await run(
          `UPDATE parts_box_items
           SET qty_returned = MAX(qty_returned, qty_packed - qty_used), item_status = 'returned', returned_at = datetime('now')
           WHERE box_id = ? AND part_unit_id = ?`,
          [unit.current_box_id, unit.id],
        );
      }

      await recordPartUnitEvent({
        partUnitId: unit.id,
        eventType: "rma_requested",
        actorName: actor.actorName,
        locationId: unit.location_id,
        summary: `Distributor RMA opened (${rmaReason})`,
        details: [
          unit.distributor_name ? `Distributor: ${unit.distributor_name}` : "",
          unit.distributor_invoice_number ? `Orig. Invoice #${unit.distributor_invoice_number}` : "",
          rmaNum ? `RMA #${rmaNum}` : "",
          b.notes || "",
        ]
          .filter(Boolean)
          .join(" · "),
      });
    } else if (b.action === "mark_shipped") {
      if (!["rma_pending", "rma_returned"].includes(unit.status)) {
        return c.json({ error: "Open an RMA request before marking shipped." }, 400);
      }
      const rmaNum = b.rma_number ?? unit.rma_number ?? "";
      await run(
        `UPDATE part_units
         SET status = 'rma_returned',
             rma_number = ?,
             rma_shipped_at = datetime('now'),
             notes = CASE WHEN ? != '' THEN ? ELSE notes END,
             updated_at = datetime('now')
         WHERE id = ?`,
        [rmaNum, b.notes || "", b.notes || "", unit.id],
      );
      await recordPartUnitEvent({
        partUnitId: unit.id,
        eventType: "rma_shipped",
        actorName: actor.actorName,
        summary: `Shipped back to ${unit.distributor_name || "distributor"}`,
        details: [rmaNum ? `RMA #${rmaNum}` : "", b.notes || ""].filter(Boolean).join(" · "),
      });
    } else if (b.action === "mark_credited") {
      if (!["rma_pending", "rma_returned"].includes(unit.status)) {
        return c.json({ error: "Unit must be in an open RMA state to record distributor credit." }, 400);
      }
      const rmaNum = b.rma_number ?? unit.rma_number ?? "";
      const creditAmt = b.rma_credit_amount ?? (Number(unit.rma_credit_amount || 0) || Number(unit.unit_cost || 0));
      const creditMemo = b.rma_credit_memo ?? unit.rma_credit_memo ?? "";
      await run(
        `UPDATE part_units
         SET status = 'rma_credited',
             rma_number = ?,
             rma_credit_amount = ?,
             rma_credit_memo = ?,
             rma_credited_at = datetime('now'),
             rma_closed_at = datetime('now'),
             notes = CASE WHEN ? != '' THEN ? ELSE notes END,
             updated_at = datetime('now')
         WHERE id = ?`,
        [rmaNum, creditAmt, creditMemo, b.notes || "", b.notes || "", unit.id],
      );
      await recordPartUnitEvent({
        partUnitId: unit.id,
        eventType: "rma_credited",
        actorName: actor.actorName,
        summary: `Distributor credit recorded ($${creditAmt.toFixed(2)})`,
        details: [
          creditMemo ? `Credit Memo #${creditMemo}` : "",
          rmaNum ? `RMA #${rmaNum}` : "",
          unit.distributor_invoice_number ? `Orig. Invoice #${unit.distributor_invoice_number}` : "",
          b.notes || "",
        ]
          .filter(Boolean)
          .join(" · "),
      });
    } else if (b.action === "cancel") {
      if (!["rma_pending", "rma_returned"].includes(unit.status)) {
        return c.json({ error: "Only open RMAs can be cancelled back to shelf stock." }, 400);
      }
      const restoreLocId = b.return_location_id ?? unit.location_id;
      await run(
        `UPDATE part_units
         SET status = 'in_stock',
             location_id = ?,
             rma_number = '',
             rma_reason = '',
             updated_at = datetime('now')
         WHERE id = ?`,
        [restoreLocId, unit.id],
      );
      await syncLocationAndMaterialStock(unit.material_id, restoreLocId, unit.quantity || 1);
      await recordPartUnitEvent({
        partUnitId: unit.id,
        eventType: "rma_cancelled",
        actorName: actor.actorName,
        locationId: restoreLocId,
        summary: "Distributor RMA cancelled — unit returned to shelf stock",
        details: b.notes || "",
      });
    }

    return c.json({ ok: true, unit: await loadPartUnitById(unit.id) }, 200);
  },
);
