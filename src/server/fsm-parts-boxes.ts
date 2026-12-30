import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { get, query, run } from "./db.js";
import { syncUsedPartToDraftInvoice } from "./lib/billing-pipeline.js";
import { deductTechnicianVanStock } from "./fsm-auth-webhooks.js";
import { canViewWholesaleCosts, checkPermission, redactWholesaleFields } from "./middleware/permissions.js";
import { isFieldScopedSession } from "../shared/permissions.js";
import { recordJobAudit, resolveActorFromContext } from "./fsm-intake-audit.js";
import {
  ensurePartUnitsSchema,
  recordPartUnitEvent,
  syncLocationAndMaterialStock,
} from "./fsm-part-units.js";
import {
  defaultPartBillingModeForJob,
  ensureMultiPayerSchema,
  maybeStageOemAutoRmaForPartUnit,
} from "./lib/multi-payer-billing.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export const fsmPartsBoxesApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

const ErrorSchema = z.object({ error: z.string() });
const OkSchema = z.object({ ok: z.boolean() });
const IdParam = z.object({ id: z.string().uuid() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

let partsBoxesMigrated = false;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function nextPartCode(): Promise<string> {
  await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_counter', '0')");
  await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_prefix', 'P')");
  const counter = await get<{ value: string }>(
    "UPDATE _meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'part_counter' RETURNING value",
  );
  const prefix = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'part_prefix'");
  return `${prefix?.value || "P"}-${String(parseInt(counter?.value || "1", 10)).padStart(4, "0")}`;
}

export async function nextBoxIdentifier(): Promise<string> {
  await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('box_counter', '0')");
  await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('box_prefix', 'BO')");
  const counter = await get<{ value: string }>(
    "UPDATE _meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'box_counter' RETURNING value",
  );
  const prefix = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'box_prefix'");
  return `${prefix?.value || "BO"}-${String(parseInt(counter?.value || "1", 10)).padStart(4, "0")}`;
}

export async function ensurePartsBoxesSchema(): Promise<void> {
  if (partsBoxesMigrated) return;
  partsBoxesMigrated = true;
  try {
    await ensureColumn("materials", "part_code", "TEXT DEFAULT ''");
    await ensureColumn("materials", "supplier", "TEXT DEFAULT ''");
    await run("CREATE INDEX IF NOT EXISTS idx_materials_part_code ON materials(part_code)");

    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_counter', '0')");
    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('part_prefix', 'P')");
    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('box_counter', '0')");
    await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('box_prefix', 'BO')");

    await run(`
      CREATE TABLE IF NOT EXISTS parts_boxes (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        identifier TEXT NOT NULL UNIQUE,
        job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
        technician_id TEXT REFERENCES technicians(id) ON DELETE SET NULL,
        source_location_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'packed' CHECK(status IN ('packed', 'checked_out', 'tech_confirmed', 'returned', 'closed')),
        packed_by TEXT NOT NULL DEFAULT '',
        packed_at TEXT NOT NULL DEFAULT (datetime('now')),
        tech_confirmed_at TEXT NOT NULL DEFAULT '',
        returned_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_parts_boxes_code ON parts_boxes(identifier)");
    await run("CREATE INDEX IF NOT EXISTS idx_parts_boxes_tech ON parts_boxes(technician_id)");
    await run("CREATE INDEX IF NOT EXISTS idx_parts_boxes_job ON parts_boxes(job_id, created_at DESC)");
    await run("CREATE INDEX IF NOT EXISTS idx_parts_boxes_status ON parts_boxes(status, created_at DESC)");

    await run(`
      CREATE TABLE IF NOT EXISTS parts_box_items (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        box_id TEXT NOT NULL REFERENCES parts_boxes(id) ON DELETE CASCADE,
        material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
        part_code TEXT NOT NULL DEFAULT '',
        part_name TEXT NOT NULL,
        part_number TEXT NOT NULL DEFAULT '',
        supplier TEXT NOT NULL DEFAULT '',
        qty_packed REAL NOT NULL DEFAULT 1,
        qty_used REAL NOT NULL DEFAULT 0,
        qty_unused REAL NOT NULL DEFAULT 0,
        qty_returned REAL NOT NULL DEFAULT 0,
        item_status TEXT NOT NULL DEFAULT 'with_tech' CHECK(item_status IN ('with_tech', 'used', 'awaiting_return', 'returned')),
        return_location_id TEXT,
        returned_at TEXT NOT NULL DEFAULT ''
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_parts_box_items_box ON parts_box_items(box_id)");
    await run("CREATE INDEX IF NOT EXISTS idx_parts_box_items_mat ON parts_box_items(material_id, item_status)");

    // Backfill P-xxxx part codes & starter supplier tags for existing materials if missing
    const missingCodeMats = await query<{ id: string; sku: string; supplier: string }>(
      "SELECT id, COALESCE(sku, '') as sku, COALESCE(supplier, '') as supplier FROM materials WHERE part_code IS NULL OR part_code = '' ORDER BY created_at ASC, name ASC",
    );
    for (const m of missingCodeMats) {
      const code = await nextPartCode();
      await run("UPDATE materials SET part_code = ? WHERE id = ?", [code, m.id]);
    }
    const defaultSuppliers: Array<[string, string]> = [
      ["c0e9d6ae-cac3-4b10-955e-fb0c9f459f1e", "Johnstone Supply"],
      ["7fafaeef-2f0b-4706-8185-a88786aeff5b", "Ferguson HVAC"],
      ["278ff03f-8d20-4e0e-ba7c-93da37fdff60", "Grainger Industrial"],
    ];
    for (const [matId, supplierName] of defaultSuppliers) {
      await run("UPDATE materials SET supplier = ? WHERE id = ? AND (supplier IS NULL OR supplier = '')", [
        supplierName,
        matId,
      ]);
    }
  } catch (err) {
    console.error("Parts boxes migration error:", err);
    partsBoxesMigrated = false;
  }
}

export interface MaterialBoxSummary {
  with_tech_qty: number;
  awaiting_return_qty: number;
  active_boxes: Array<{
    box_id: string;
    identifier: string;
    job_id: string | null;
    job_identifier: string | null;
    qty: number;
    item_status: string;
  }>;
}

export async function getUnconfirmedBoxQuantitiesMap(): Promise<Map<string, MaterialBoxSummary>> {
  await ensurePartsBoxesSchema();
  const rows = await query<{
    material_id: string;
    box_id: string;
    box_identifier: string;
    job_id: string | null;
    job_identifier: string | null;
    qty_packed: number;
    qty_used: number;
    qty_unused: number;
    qty_returned: number;
    item_status: string;
    box_status: string;
  }>(
    `SELECT pbi.material_id, pb.id AS box_id, pb.identifier AS box_identifier,
       pb.job_id, j.identifier AS job_identifier,
       pbi.qty_packed, pbi.qty_used, pbi.qty_unused, pbi.qty_returned, pbi.item_status,
       pb.status AS box_status
     FROM parts_box_items pbi
     JOIN parts_boxes pb ON pb.id = pbi.box_id
     LEFT JOIN jobs j ON j.id = pb.job_id
     WHERE pb.status NOT IN ('returned', 'closed')
       AND pbi.item_status IN ('with_tech', 'awaiting_return')`,
  );

  const map = new Map<string, MaterialBoxSummary>();
  for (const r of rows) {
    const unconfirmedQty = Math.max(0, Number(r.qty_packed || 0) - Number(r.qty_used || 0) - Number(r.qty_returned || 0));
    const awaitingQty =
      r.item_status === "awaiting_return"
        ? Math.max(0, Number(r.qty_unused || 0) - Number(r.qty_returned || 0))
        : 0;
    if (unconfirmedQty <= 0 && awaitingQty <= 0) continue;

    const current = map.get(r.material_id) || {
      with_tech_qty: 0,
      awaiting_return_qty: 0,
      active_boxes: [],
    };
    current.with_tech_qty += unconfirmedQty;
    current.awaiting_return_qty += awaitingQty;
    current.active_boxes.push({
      box_id: r.box_id,
      identifier: r.box_identifier,
      job_id: r.job_id,
      job_identifier: r.job_identifier,
      qty: unconfirmedQty,
      item_status: r.item_status,
    });
    map.set(r.material_id, current);
  }
  return map;
}

async function hydratePartsBoxes(rows: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  if (rows.length === 0) return [];
  const boxIds = rows.map((r) => String(r.id));
  const placeholders = boxIds.map(() => "?").join(", ");
  const items = await query<Record<string, unknown>>(
    `SELECT pbi.*,
       COALESCE(NULLIF(pbi.unit_code, ''), pu.unit_code, '') AS unit_code,
       COALESCE(NULLIF(pbi.part_code, ''), pu.unit_code, m.part_code, '') AS part_code,
       COALESCE(NULLIF(pbi.part_name, ''), m.name, '') AS part_name,
       COALESCE(NULLIF(pbi.part_number, ''), pu.part_number, m.part_number, '') AS part_number,
       COALESCE(NULLIF(pbi.supplier, ''), pu.distributor_name, m.supplier, '') AS supplier,
       COALESCE(NULLIF(pbi.distributor_invoice_number, ''), pu.distributor_invoice_number, '') AS distributor_invoice_number,
       COALESCE(pu.status, '') AS unit_status,
       COALESCE(m.sku, '') AS sku,
       COALESCE(m.unit, 'ea') AS unit,
       COALESCE(pu.unit_cost, m.unit_cost, 0) AS unit_cost,
       rl.name AS return_location_name
     FROM parts_box_items pbi
     LEFT JOIN part_units pu ON pu.id = pbi.part_unit_id
     LEFT JOIN materials m ON m.id = pbi.material_id
     LEFT JOIN locations rl ON rl.id = pbi.return_location_id
     WHERE pbi.box_id IN (${placeholders})
     ORDER BY pbi.rowid ASC`,
    boxIds,
  );

  const byBox = new Map<string, Array<Record<string, unknown>>>();
  for (const item of items) {
    const key = String(item.box_id);
    const list = byBox.get(key) || [];
    list.push(item);
    byBox.set(key, list);
  }

  return rows.map((box) => {
    const boxItems = byBox.get(String(box.id)) || [];
    let packedTotal = 0;
    let usedTotal = 0;
    let unconfirmedTotal = 0;
    let awaitingReturnTotal = 0;
    for (const it of boxItems) {
      const packed = Number(it.qty_packed || 0);
      const used = Number(it.qty_used || 0);
      const unused = Number(it.qty_unused || 0);
      const returned = Number(it.qty_returned || 0);
      packedTotal += packed;
      usedTotal += used;
      if (it.item_status === "with_tech" || it.item_status === "awaiting_return") {
        unconfirmedTotal += Math.max(0, packed - used - returned);
      }
      if (it.item_status === "awaiting_return") {
        awaitingReturnTotal += Math.max(0, unused - returned);
      }
    }
    return {
      ...box,
      items: boxItems,
      packed_total: packedTotal,
      used_total: usedTotal,
      unconfirmed_total: unconfirmedTotal,
      awaiting_return_total: awaitingReturnTotal,
    };
  });
}

export async function listPartsBoxesForJob(jobId: string): Promise<Array<Record<string, unknown>>> {
  await ensurePartsBoxesSchema();
  const rows = await query<Record<string, unknown>>(
    `SELECT pb.*,
       j.identifier AS job_identifier,
       c.name AS customer_name,
       t.name AS technician_name,
       sl.name AS source_location_name
     FROM parts_boxes pb
     LEFT JOIN jobs j ON j.id = pb.job_id
     LEFT JOIN customers c ON c.id = j.customer_id
     LEFT JOIN technicians t ON t.id = COALESCE(pb.technician_id, j.technician_id)
     LEFT JOIN locations sl ON sl.id = pb.source_location_id
     WHERE pb.job_id = ?
     ORDER BY pb.created_at DESC`,
    [jobId],
  );
  return hydratePartsBoxes(rows);
}

// ── Parts Boxes REST Routes ─────────────────────────────────────────

fsmPartsBoxesApp.openapi(
  createRoute({
    method: "get",
    path: "/api/parts-boxes",
    request: {
      query: z.object({
        job_id: z.string().uuid().optional(),
        technician_id: z.string().uuid().optional(),
        status: z.string().optional(),
        code: z.string().optional(),
      }),
    },
    responses: { 200: { description: "Parts boxes list", content: json(z.any()) } },
  }),
  async (c) => {
    await ensurePartsBoxesSchema();
    const { session, errorResponse } = await checkPermission(c, ["tab.boxes", "tab.inventory", "tab.jobs"]);
    if (errorResponse) return errorResponse as never;
    const allowCosts = await canViewWholesaleCosts(c);
    const q = c.req.valid("query");
    let where = "WHERE 1=1";
    const params: unknown[] = [];
    if (q.job_id) {
      where += " AND pb.job_id = ?";
      params.push(q.job_id);
    }
    const effectiveTechId =
      isFieldScopedSession(session) ? session!.technicianId || "" : q.technician_id || "";
    if (effectiveTechId) {
      where += " AND COALESCE(pb.technician_id, j.technician_id) = ?";
      params.push(effectiveTechId);
    }
    if (q.status) {
      where += " AND pb.status = ?";
      params.push(q.status);
    }
    if (q.code) {
      where += " AND (lower(pb.identifier) = lower(?) OR pb.identifier LIKE ?)";
      params.push(q.code.trim(), `%${q.code.trim()}%`);
    }
    const rows = await query<Record<string, unknown>>(
      `SELECT pb.*,
         j.identifier AS job_identifier,
         c.name AS customer_name,
         t.name AS technician_name,
         sl.name AS source_location_name
       FROM parts_boxes pb
       LEFT JOIN jobs j ON j.id = pb.job_id
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN technicians t ON t.id = COALESCE(pb.technician_id, j.technician_id)
       LEFT JOIN locations sl ON sl.id = pb.source_location_id
       ${where}
       ORDER BY CASE pb.status WHEN 'tech_confirmed' THEN 0 WHEN 'packed' THEN 1 WHEN 'checked_out' THEN 2 WHEN 'returned' THEN 3 ELSE 4 END,
                pb.created_at DESC`,
      params,
    );
    const boxes = await hydratePartsBoxes(rows);
    return c.json({ boxes: redactWholesaleFields(boxes, allowCosts) }, 200);
  },
);

fsmPartsBoxesApp.openapi(
  createRoute({
    method: "get",
    path: "/api/parts-boxes/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Parts box detail", content: json(z.any()) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensurePartsBoxesSchema();
    const { errorResponse } = await checkPermission(c, ["tab.boxes", "tab.inventory", "tab.jobs"]);
    if (errorResponse) return errorResponse as never;
    const allowCosts = await canViewWholesaleCosts(c);
    const { id } = c.req.valid("param");
    const row = await get<Record<string, unknown>>(
      `SELECT pb.*,
         j.identifier AS job_identifier,
         c.name AS customer_name,
         t.name AS technician_name,
         sl.name AS source_location_name
       FROM parts_boxes pb
       LEFT JOIN jobs j ON j.id = pb.job_id
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN technicians t ON t.id = COALESCE(pb.technician_id, j.technician_id)
       LEFT JOIN locations sl ON sl.id = pb.source_location_id
       WHERE pb.id = ?`,
      [id],
    );
    if (!row) return c.json({ error: "Parts box not found" }, 404);
    const [box] = await hydratePartsBoxes([row]);
    return c.json({ box: redactWholesaleFields(box, allowCosts) }, 200);
  },
);

fsmPartsBoxesApp.openapi(
  createRoute({
    method: "post",
    path: "/api/parts-boxes",
    request: {
      body: {
        content: json(
          z.object({
            job_id: z.string().uuid().nullable().optional(),
            technician_id: z.string().uuid().nullable().optional(),
            source_location_id: z.string().uuid().nullable().optional(),
            title: z.string().trim().max(140).optional(),
            notes: z.string().trim().max(500).optional(),
            unit_ids: z.array(z.string().uuid()).optional(),
            items: z
              .array(
                z.object({
                  material_id: z.string().uuid(),
                  qty_packed: z.number().positive(),
                }),
              )
              .optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Parts box created (stock counts unchanged until confirmed used)", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.inventory.manage_boxes");
    if (errorResponse) return errorResponse as never;
    await ensurePartsBoxesSchema();
    await ensurePartUnitsSchema();
    const b = c.req.valid("json");

    const unitIds = Array.from(new Set(b.unit_ids || []));
    const catalogLines = b.items || [];
    if (unitIds.length === 0 && catalogLines.length === 0) {
      return c.json({ error: "Pick at least one P-xxxx part unit or catalog item to pack into the box." }, 400);
    }

    let resolvedTechId = b.technician_id ?? null;
    let jobIdentifier = "";
    if (b.job_id) {
      const job = await get<{ id: string; identifier: string; technician_id: string | null }>(
        "SELECT id, identifier, technician_id FROM jobs WHERE id = ?",
        [b.job_id],
      );
      if (!job) return c.json({ error: "Target job not found" }, 400);
      jobIdentifier = job.identifier;
      if (!resolvedTechId) resolvedTechId = job.technician_id ?? null;
    }

    // Validate selected serialized units upfront before creating the box
    const validatedUnits: Array<{
      id: string;
      unit_code: string;
      material_id: string;
      part_number: string;
      distributor_name: string;
      distributor_invoice_number: string;
      quantity: number;
      location_id: string | null;
      material_name: string;
    }> = [];
    for (const uid of unitIds) {
      const u = await get<{
        id: string;
        unit_code: string;
        material_id: string;
        part_number: string;
        distributor_name: string;
        distributor_invoice_number: string;
        quantity: number;
        location_id: string | null;
        status: string;
        current_box_id: string | null;
        material_name: string;
      }>(
        `SELECT pu.*, m.name AS material_name
         FROM part_units pu
         JOIN materials m ON m.id = pu.material_id
         WHERE pu.id = ?`,
        [uid],
      );
      if (!u) return c.json({ error: `Part unit not found (${uid})` }, 400);
      if (u.status !== "in_stock" || u.current_box_id) {
        return c.json(
          { error: `Unit ${u.unit_code} is not available on shelf (currently ${u.status.replaceAll("_", " ")}).` },
          400,
        );
      }
      validatedUnits.push(u);
    }

    let sourceLocationId = b.source_location_id ?? null;
    if (!sourceLocationId && validatedUnits[0]?.location_id) {
      sourceLocationId = validatedUnits[0].location_id;
    }
    if (!sourceLocationId) {
      const wh = await get<{ id: string }>(
        "SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1",
      );
      sourceLocationId = wh?.id ?? null;
    }

    const actor = await resolveActorFromContext(c);
    const identifier = await nextBoxIdentifier();
    const boxTitle = b.title?.trim() || (jobIdentifier ? `Job Kit · ${jobIdentifier}` : `Parts Box ${identifier}`);

    const created = await get<{ id: string }>(
      `INSERT INTO parts_boxes (identifier, job_id, technician_id, source_location_id, title, notes, status, packed_by)
       VALUES (?, ?, ?, ?, ?, ?, 'packed', ?) RETURNING id`,
      [identifier, b.job_id ?? null, resolvedTechId, sourceLocationId, boxTitle, b.notes || "", actor.actorName],
    );

    const packedSummary: string[] = [];
    // Pack exact P-xxxx serialized units (does NOT deduct warehouse/van stock counts)
    for (const u of validatedUnits) {
      await run(
        `INSERT INTO parts_box_items (
           box_id, material_id, part_unit_id, unit_code, part_code, part_name, part_number,
           supplier, distributor_invoice_number, qty_packed, item_status
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'with_tech')`,
        [
          created!.id,
          u.material_id,
          u.id,
          u.unit_code,
          u.unit_code,
          u.material_name,
          u.part_number,
          u.distributor_name,
          u.distributor_invoice_number,
          u.quantity || 1,
        ],
      );
      await run(
        "UPDATE part_units SET status = 'with_tech', current_box_id = ?, updated_at = datetime('now') WHERE id = ?",
        [created!.id, u.id],
      );
      await recordPartUnitEvent({
        partUnitId: u.id,
        eventType: "packed_in_box",
        actorName: actor.actorName,
        locationId: u.location_id,
        boxId: created!.id,
        jobId: b.job_id ?? null,
        summary: `Packed in Parts Box ${identifier}${jobIdentifier ? ` for ${jobIdentifier}` : ""}`,
        details: `${u.part_number || u.material_name}${u.distributor_invoice_number ? ` · Inv #${u.distributor_invoice_number}` : ""}`,
      });
      packedSummary.push(`${u.unit_code} (${u.part_number || u.material_name})`);
    }

    // Legacy / bulk catalog items without explicit serialized unit_ids
    for (const line of catalogLines) {
      const mat = await get<{
        id: string;
        part_code: string;
        name: string;
        part_number: string;
        supplier: string;
      }>(
        "SELECT id, COALESCE(part_code, '') as part_code, name, COALESCE(part_number, '') as part_number, COALESCE(supplier, '') as supplier FROM materials WHERE id = ?",
        [line.material_id],
      );
      if (!mat) continue;
      let partCode = mat.part_code;
      if (!partCode) {
        partCode = await nextPartCode();
        await run("UPDATE materials SET part_code = ? WHERE id = ?", [partCode, mat.id]);
      }
      await run(
        `INSERT INTO parts_box_items (box_id, material_id, part_code, part_name, part_number, supplier, qty_packed, item_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'with_tech')`,
        [created!.id, mat.id, partCode, mat.name, mat.part_number, mat.supplier, line.qty_packed],
      );
      packedSummary.push(`${line.qty_packed}× ${mat.name} (${mat.part_number || partCode})`);
    }

    if (b.job_id && packedSummary.length > 0) {
      await recordJobAudit({
        jobId: b.job_id,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: "parts_box_packed",
        summary: `Packed Parts Box ${identifier} (${packedSummary.length} item${packedSummary.length === 1 ? "" : "s"})`,
        changes: [
          {
            field: "parts_box",
            label: `Box ${identifier}`,
            before: "Not packed",
            after: packedSummary.join(", "),
          },
        ],
      });
    }

    const row = await get<Record<string, unknown>>(
      `SELECT pb.*,
         j.identifier AS job_identifier,
         c.name AS customer_name,
         t.name AS technician_name,
         sl.name AS source_location_name
       FROM parts_boxes pb
       LEFT JOIN jobs j ON j.id = pb.job_id
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN technicians t ON t.id = COALESCE(pb.technician_id, j.technician_id)
       LEFT JOIN locations sl ON sl.id = pb.source_location_id
       WHERE pb.id = ?`,
      [created!.id],
    );
    const [box] = await hydratePartsBoxes(row ? [row] : []);
    return c.json({ ok: true, box }, 201);
  },
);

fsmPartsBoxesApp.openapi(
  createRoute({
    method: "post",
    path: "/api/parts-boxes/{id}/tech-confirm",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            items: z
              .array(
                z.object({
                  item_id: z.string().uuid(),
                  qty_used: z.number().min(0),
                  qty_unused: z.number().min(0).optional(),
                }),
              )
              .min(1),
            notes: z.string().trim().max(500).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Technician checkoff recorded", content: json(z.any()) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["action.inventory.scan_use", "action.inventory.manage_boxes"]);
    if (errorResponse) return errorResponse as never;
    await ensurePartsBoxesSchema();
    await ensurePartUnitsSchema();
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const actor = await resolveActorFromContext(c);

    const box = await get<{
      id: string;
      identifier: string;
      job_id: string | null;
      source_location_id: string | null;
      notes: string;
    }>("SELECT id, identifier, job_id, source_location_id, notes FROM parts_boxes WHERE id = ?", [id]);
    if (!box) return c.json({ error: "Parts box not found" }, 404);

    const linkedJob = box.job_id
      ? await get<{ id: string; identifier: string; asset_id: string | null }>(
          "SELECT id, identifier, asset_id FROM jobs WHERE id = ?",
          [box.job_id],
        )
      : null;

    const existingItems = await query<{
      id: string;
      material_id: string;
      part_unit_id: string | null;
      unit_code: string;
      part_code: string;
      part_name: string;
      part_number: string;
      qty_packed: number;
      qty_used: number;
      qty_unused: number;
      qty_returned: number;
    }>("SELECT * FROM parts_box_items WHERE box_id = ?", [id]);

    const itemMap = new Map(existingItems.map((it) => [it.id, it]));
    const auditChanges: Array<{ field: string; label: string; before: string; after: string }> = [];

    for (const input of body.items) {
      const current = itemMap.get(input.item_id);
      if (!current) continue;
      const maxRemaining = Math.max(0, Number(current.qty_packed) - Number(current.qty_returned || 0));
      const nextUsed = Math.min(maxRemaining, Math.max(0, Number(input.qty_used || 0)));
      const nextUnused =
        input.qty_unused !== undefined
          ? Math.min(Math.max(0, maxRemaining - nextUsed), Math.max(0, input.qty_unused))
          : Math.max(0, maxRemaining - nextUsed);

      const deltaUsed = Math.max(0, nextUsed - Number(current.qty_used || 0));
      const labelCode = current.unit_code || current.part_code || "";

      await ensureMultiPayerSchema();
      const boxJobBilling = box.job_id
        ? await get<{ billing_mode: string }>(
            "SELECT COALESCE(billing_mode, 'cod') AS billing_mode FROM jobs WHERE id = ?",
            [box.job_id],
          )
        : null;
      const defaultPartMode = defaultPartBillingModeForJob(boxJobBilling?.billing_mode || "cod");

      if (current.part_unit_id) {
        const pu = await get<{ id: string; unit_code: string; unit_cost: number; location_id: string | null }>(
          "SELECT id, unit_code, unit_cost, location_id FROM part_units WHERE id = ?",
          [current.part_unit_id],
        );
        if (deltaUsed > 0) {
          const mat = await get<{ name: string; unit_cost: number; retail_price: number }>(
            "SELECT name, unit_cost, COALESCE(retail_price, 0) AS retail_price FROM materials WHERE id = ?",
            [current.material_id],
          );
          const unitCost = Number(pu?.unit_cost || mat?.unit_cost || 0);
          const retailPrice = Number(mat?.retail_price || 0) > 0 ? Number(mat?.retail_price) : unitCost;
          if (box.job_id) {
            const jmRow = await get<{ id: string }>(
              "INSERT INTO job_materials (job_id, material_id, quantity, unit_cost, unit_cost_snapshot, retail_price_snapshot, part_unit_id, unit_code, part_billing_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
              [box.job_id, current.material_id, deltaUsed, unitCost, unitCost, retailPrice, current.part_unit_id, pu?.unit_code || labelCode, defaultPartMode],
            );
            await syncUsedPartToDraftInvoice({
              jobId: box.job_id,
              materialId: current.material_id,
              description: mat?.name || current.part_name || "Used Part",
              quantity: deltaUsed,
              unitPrice: retailPrice,
              unitCost,
              partBillingMode: defaultPartMode,
              sourcePartLogId: jmRow?.id ?? null,
              sourceBoxId: box.id,
            });
          }
          await syncLocationAndMaterialStock(current.material_id, pu?.location_id ?? box.source_location_id, -deltaUsed);
        }
        if (nextUsed > 0 && nextUnused === 0) {
          await run(
            `UPDATE part_units
             SET status = 'used',
                 job_id = ?,
                 asset_id = ?,
                 current_box_id = NULL,
                 used_at = datetime('now'),
                 updated_at = datetime('now')
             WHERE id = ?`,
            [box.job_id ?? null, linkedJob?.asset_id ?? null, current.part_unit_id],
          );
          await recordPartUnitEvent({
            partUnitId: current.part_unit_id,
            eventType: "used_on_job",
            actorName: actor.actorName,
            locationId: pu?.location_id ?? box.source_location_id,
            boxId: box.id,
            jobId: box.job_id,
            assetId: linkedJob?.asset_id ?? null,
            summary: `Confirmed USED from Box ${box.identifier}${linkedJob ? ` on ${linkedJob.identifier}` : ""}`,
            details: current.part_number ? `${current.part_number} · ${current.part_name}` : current.part_name,
          });
          if (box.job_id) {
            await maybeStageOemAutoRmaForPartUnit({
              partUnitId: current.part_unit_id,
              jobId: box.job_id,
              partBillingMode: defaultPartMode,
              actorName: actor.actorName,
            });
          }
        } else if (nextUnused > 0) {
          await run(
            "UPDATE part_units SET status = 'awaiting_return', updated_at = datetime('now') WHERE id = ?",
            [current.part_unit_id],
          );
          await recordPartUnitEvent({
            partUnitId: current.part_unit_id,
            eventType: "marked_unused",
            actorName: actor.actorName,
            locationId: pu?.location_id ?? box.source_location_id,
            boxId: box.id,
            jobId: box.job_id,
            summary: `Marked UNUSED in Box ${box.identifier} — awaiting warehouse return scan`,
            details: current.part_number || current.part_name,
          });
        }
      } else if (deltaUsed > 0) {
        const mat = await get<{ name: string; unit_cost: number; retail_price: number }>(
          "SELECT name, unit_cost, COALESCE(retail_price, 0) AS retail_price FROM materials WHERE id = ?",
          [current.material_id],
        );
        const unitCost = Number(mat?.unit_cost ?? 0);
        const retailPrice = Number(mat?.retail_price || 0) > 0 ? Number(mat?.retail_price) : unitCost;
        if (box.job_id) {
          const jmRow = await get<{ id: string }>(
            "INSERT INTO job_materials (job_id, material_id, quantity, unit_cost, unit_cost_snapshot, retail_price_snapshot, part_billing_mode) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
            [box.job_id, current.material_id, deltaUsed, unitCost, unitCost, retailPrice, defaultPartMode],
          );
          await deductTechnicianVanStock(box.job_id, current.material_id, deltaUsed);
          await syncUsedPartToDraftInvoice({
            jobId: box.job_id,
            materialId: current.material_id,
            description: mat?.name || current.part_name || "Used Part",
            quantity: deltaUsed,
            unitPrice: retailPrice,
            unitCost,
            partBillingMode: defaultPartMode,
            sourcePartLogId: jmRow?.id ?? null,
            sourceBoxId: box.id,
          });
        } else if (box.source_location_id) {
          await syncLocationAndMaterialStock(current.material_id, box.source_location_id, -deltaUsed);
        }
      }

      const nextStatus = nextUnused > 0 ? "awaiting_return" : "used";
      await run(
        "UPDATE parts_box_items SET qty_used = ?, qty_unused = ?, item_status = ? WHERE id = ?",
        [nextUsed, nextUnused, nextStatus, current.id],
      );

      auditChanges.push({
        field: `box_${box.identifier}_${labelCode || current.id}`,
        label: `${labelCode ? `${labelCode} · ` : ""}${current.part_number || current.part_name}`,
        before: `${current.qty_packed} packed (unconfirmed)`,
        after: `${nextUsed} used · ${nextUnused} unused${nextUnused > 0 ? " (awaiting warehouse scan)" : ""}`,
      });
    }

    const updatedItems = await query<{ item_status: string }>(
      "SELECT item_status FROM parts_box_items WHERE box_id = ?",
      [id],
    );
    const hasPendingReturn = updatedItems.some(
      (i) => i.item_status === "awaiting_return" || i.item_status === "with_tech",
    );
    const nextBoxStatus = hasPendingReturn ? "tech_confirmed" : "closed";
    await run(
      `UPDATE parts_boxes
       SET status = ?,
           notes = CASE WHEN ? != '' THEN ? ELSE notes END,
           tech_confirmed_at = datetime('now'),
           updated_at = datetime('now')
       WHERE id = ?`,
      [nextBoxStatus, body.notes || "", body.notes || box.notes, id],
    );

    if (box.job_id && auditChanges.length > 0) {
      await recordJobAudit({
        jobId: box.job_id,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: "parts_box_tech_confirm",
        summary: `Tech confirmed parts in ${box.identifier}${hasPendingReturn ? " (unused queued for warehouse return)" : ""}`,
        changes: auditChanges,
      });
    }

    const refreshed = await get<Record<string, unknown>>(
      `SELECT pb.*,
         j.identifier AS job_identifier,
         c.name AS customer_name,
         t.name AS technician_name,
         sl.name AS source_location_name
       FROM parts_boxes pb
       LEFT JOIN jobs j ON j.id = pb.job_id
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN technicians t ON t.id = COALESCE(pb.technician_id, j.technician_id)
       LEFT JOIN locations sl ON sl.id = pb.source_location_id
       WHERE pb.id = ?`,
      [id],
    );
    const [hydrated] = await hydratePartsBoxes(refreshed ? [refreshed] : []);
    return c.json({ ok: true, box: hydrated }, 200);
  },
);

fsmPartsBoxesApp.openapi(
  createRoute({
    method: "post",
    path: "/api/parts-boxes/{id}/warehouse-return",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            destination_location_id: z.string().uuid(),
            adjust_stock: z.boolean().optional(),
            items: z
              .array(
                z.object({
                  item_id: z.string().uuid(),
                  qty_returned: z.number().min(0),
                }),
              )
              .optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Warehouse return scan processed", content: json(z.any()) },
      400: { description: "Invalid destination location", content: json(ErrorSchema) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.inventory.manage_boxes");
    if (errorResponse) return errorResponse as never;
    await ensurePartsBoxesSchema();
    await ensurePartUnitsSchema();
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const actor = await resolveActorFromContext(c);

    const box = await get<{ id: string; identifier: string; job_id: string | null }>(
      "SELECT id, identifier, job_id FROM parts_boxes WHERE id = ?",
      [id],
    );
    if (!box) return c.json({ error: "Parts box not found" }, 404);

    const loc = await get<{ id: string; name: string }>(
      "SELECT id, name FROM locations WHERE id = ?",
      [body.destination_location_id],
    );
    if (!loc) return c.json({ error: "Destination warehouse/location not found" }, 400);

    const items = await query<{
      id: string;
      material_id: string;
      part_unit_id: string | null;
      unit_code: string;
      part_code: string;
      part_name: string;
      qty_packed: number;
      qty_used: number;
      qty_unused: number;
      qty_returned: number;
      item_status: string;
    }>("SELECT * FROM parts_box_items WHERE box_id = ?", [id]);

    const reqQtyMap = new Map((body.items || []).map((it) => [it.item_id, it.qty_returned]));
    const auditChanges: Array<{ field: string; label: string; before: string; after: string }> = [];

    for (const item of items) {
      const pendingReturn = Math.max(
        0,
        Number(item.qty_packed || 0) - Number(item.qty_used || 0) - Number(item.qty_returned || 0),
      );
      if (pendingReturn <= 0) continue;

      const returnNow = reqQtyMap.has(item.id)
        ? Math.min(pendingReturn, Math.max(0, Number(reqQtyMap.get(item.id) || 0)))
        : pendingReturn;
      if (returnNow <= 0) continue;

      const nextReturned = Number(item.qty_returned || 0) + returnNow;
      const remainingAfter = Math.max(0, Number(item.qty_packed || 0) - Number(item.qty_used || 0) - nextReturned);
      const nextStatus = remainingAfter === 0 ? "returned" : "awaiting_return";
      const nextUnused = Math.max(Number(item.qty_unused || 0), nextReturned + remainingAfter);

      await run(
        `UPDATE parts_box_items
         SET qty_returned = ?, qty_unused = ?, item_status = ?, return_location_id = ?, returned_at = datetime('now')
         WHERE id = ?`,
        [nextReturned, nextUnused, nextStatus, loc.id, item.id],
      );

      if (item.part_unit_id && remainingAfter === 0) {
        await run(
          `UPDATE part_units
           SET status = 'in_stock', current_box_id = NULL, location_id = ?, updated_at = datetime('now')
           WHERE id = ?`,
          [loc.id, item.part_unit_id],
        );
        await recordPartUnitEvent({
          partUnitId: item.part_unit_id,
          eventType: "returned_to_warehouse",
          actorName: actor.actorName,
          locationId: loc.id,
          boxId: box.id,
          jobId: box.job_id,
          summary: `Scanned back & re-shelved at ${loc.name} from Box ${box.identifier}`,
          details: item.part_name,
        });
      }

      if (body.adjust_stock) {
        await syncLocationAndMaterialStock(item.material_id, loc.id, returnNow);
      }

      const labelCode = item.unit_code || item.part_code || "";
      auditChanges.push({
        field: `return_${box.identifier}_${labelCode || item.id}`,
        label: `${labelCode ? `${labelCode} · ` : ""}${item.part_name}`,
        before: `${pendingReturn} awaiting re-shelf`,
        after: `Re-shelved ${returnNow} at ${loc.name}${body.adjust_stock ? " (+stock added)" : ""}`,
      });
    }

    const updatedItems = await query<{ item_status: string }>(
      "SELECT item_status FROM parts_box_items WHERE box_id = ?",
      [id],
    );
    const stillOpen = updatedItems.some(
      (i) => i.item_status === "awaiting_return" || i.item_status === "with_tech",
    );
    const nextBoxStatus = stillOpen ? "tech_confirmed" : "returned";

    await run(
      `UPDATE parts_boxes
       SET status = ?,
           returned_at = CASE WHEN ? = 'returned' THEN datetime('now') ELSE returned_at END,
           updated_at = datetime('now')
       WHERE id = ?`,
      [nextBoxStatus, nextBoxStatus, id],
    );

    if (box.job_id && auditChanges.length > 0) {
      const actor = await resolveActorFromContext(c);
      await recordJobAudit({
        jobId: box.job_id,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: "parts_box_warehouse_return",
        summary: `Warehouse scan returned unused parts from ${box.identifier} to ${loc.name}`,
        changes: auditChanges,
      });
    }

    const refreshed = await get<Record<string, unknown>>(
      `SELECT pb.*,
         j.identifier AS job_identifier,
         c.name AS customer_name,
         t.name AS technician_name,
         sl.name AS source_location_name
       FROM parts_boxes pb
       LEFT JOIN jobs j ON j.id = pb.job_id
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN technicians t ON t.id = COALESCE(pb.technician_id, j.technician_id)
       LEFT JOIN locations sl ON sl.id = pb.source_location_id
       WHERE pb.id = ?`,
      [id],
    );
    const [hydrated] = await hydratePartsBoxes(refreshed ? [refreshed] : []);
    return c.json({ ok: true, box: hydrated }, 200);
  },
);

fsmPartsBoxesApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/parts-boxes/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Parts box deleted", content: json(OkSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.inventory.manage_boxes");
    if (errorResponse) return errorResponse as never;
    await ensurePartUnitsSchema();
    const { id } = c.req.valid("param");
    await run(
      `UPDATE part_units
       SET status = 'in_stock', current_box_id = NULL, updated_at = datetime('now')
       WHERE current_box_id = ? AND status IN ('with_tech', 'awaiting_return')`,
      [id],
    );
    await run("DELETE FROM parts_boxes WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);
