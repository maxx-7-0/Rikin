import { randomBytes, randomUUID } from "node:crypto";
import Stripe from "stripe";
import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { query, get, run, runInTransactionSync } from "./db.js";
import {
  deleteAppSetting,
  emitWebhookEvent,
  getAllSequenceCounterStats,
  getEncryptedAppSetting,
  getEncryptedSettingStatus,
  getInvoicePaymentSummary,
  getWorkspaceSettings,
  hashPin,
  hasEncryptedAppSetting,
  listTaxZones,
  reconcileInvoiceBalance,
  resolveAuthSession,
  seedJobChecklistFromServiceType,
  setEncryptedAppSetting,
  sweepOverdueInvoices,
  validateWebhookUrl,
} from "./fsm-auth-webhooks.js";
import { recordJobAudit, resolveActorFromContext } from "./fsm-intake-audit.js";
import { getUnconfirmedBoxQuantitiesMap, nextBoxIdentifier } from "./fsm-parts-boxes.js";
import { ensurePartUnitsSchema, getPartUnitSummaryMap, mintPartUnits, recordPartUnitEvent } from "./fsm-part-units.js";
import {
  ensureInventoryPricingSchema,
  normalizePricingMode,
  sanitizeNullablePositivePrice,
} from "./lib/inventory-pricing.js";
import { ensureAiSchema } from "./lib/ai-provider.js";
import { canViewWholesaleCosts, checkPermission, getSessionFromContext, redactWholesaleFields } from "./middleware/permissions.js";
import { ensureCustomizationSchema, getEntityTagsMap } from "./fsm-customization.js";
import { ensureOpsUpgradeSchema } from "./fsm-ops-upgrade.js";
import { parseCustomFieldsJson } from "../shared/field-rules.js";
import { isFieldScopedSession } from "../shared/permissions.js";
import { computeEnhancedAnalytics, getKpiTargets, saveKpiTargets } from "./fsm-analytics.js";
import { resolveRequestPublicOrigin, scheduleReviewRequestForInvoice } from "./routes/reviews.js";
import { triggerPaidInvoiceSync, triggerVendorBillSync } from "./services/bigcapitalSync.js";
import { emitRealtimeEvent } from "./lib/realtime-bus.js";
import { ensureServiceReportSchema } from "./lib/service-report-pdf.js";
import { applyIndustryPresetPack, listIndustryPresets } from "./lib/industry-presets.js";
import {
  ensureBillingPipelineSchema,
  getAlreadyBilledPartRefsSync,
  nextPaddedInvoiceIdentifier,
  recalculateInvoiceTotals,
} from "./lib/billing-pipeline.js";
import {
  getLiveStockAvailabilityByMpn,
  getReadyUnscheduledJobIds,
  isOverdueInTransitOrder,
  normalizeMpn,
  voidInTransitUnitsForOrderSync,
} from "./lib/parts-automation.js";
import {
  getPaymentSettingsSummary,
  getPlatformStripeSecretKey,
  getPlatformStripeWebhookSecret,
  getStripeClientContext,
  getStripeConnectSettings,
  getStripeSecretKey,
  getStripeWebhookSecret,
  resolveSafeAppOrigin,
  resolveStripeCurrency,
  setStripeMode,
  setStripeTerminalLocationId,
  updateStripeConnectStatus,
} from "./lib/stripe-config.js";
import {
  ensureTicketPaymentsSchema,
  expireStalePendingStripePayments,
  finalizeVerifiedStripePayment,
} from "./lib/ticket-payments-ledger.js";

export const fsmSuiteApp = new OpenAPIHono({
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

async function nextMetaIdentifier(counterKey: string, prefixKey: string, fallbackPrefix: string): Promise<string> {
  await run("INSERT OR IGNORE INTO _meta (key, value) VALUES (?, '0')", [counterKey]);
  await run("INSERT OR IGNORE INTO _meta (key, value) VALUES (?, ?)", [prefixKey, fallbackPrefix]);
  const counter = await get<{ value: string }>("SELECT value FROM _meta WHERE key = ?", [counterKey]);
  const prefix = await get<{ value: string }>("SELECT value FROM _meta WHERE key = ?", [prefixKey]);
  const next = parseInt(counter?.value || "0", 10) + 1;
  await run("UPDATE _meta SET value = ? WHERE key = ?", [String(next), counterKey]);
  return `${prefix?.value || fallbackPrefix}-${String(next).padStart(4, "0")}`;
}

function advanceDateByInterval(dateStr: string, interval: "monthly" | "quarterly" | "biannual" | "annual"): string {
  const base = new Date(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(base.getTime())) {
    const today = new Date();
    return today.toISOString().split("T")[0];
  }
  const months = interval === "monthly" ? 1 : interval === "quarterly" ? 3 : interval === "biannual" ? 6 : 12;
  base.setUTCMonth(base.getUTCMonth() + months);
  return base.toISOString().split("T")[0];
}

function csvSafeCell(val: unknown): string {
  const raw = val == null ? "" : String(val);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function diffMinutesIso(startIso?: string | null, endIso?: string | null): number | null {
  if (!startIso || !endIso) return null;
  const parse = (s: string) => {
    const normalized = s.includes("T") ? s : s.replace(" ", "T");
    const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(normalized) ? normalized : `${normalized}Z`;
    return Date.parse(withTz);
  };
  const a = parse(startIso);
  const b = parse(endIso);
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return null;
  return Math.round((b - a) / 60000);
}

// ════════════════════════════════════════════════════════════════════
// 1. LEGACY STAFF ENDPOINTS (Gated by Admin Role + Step-Up PIN)
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/staff",
    responses: {
      200: { description: "Staff RBAC users", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const staff = await query<Record<string, unknown>>(
      `SELECT s.id, s.name, s.role, s.technician_id, s.active, s.created_at, t.name AS technician_name
       FROM staff_users s
       LEFT JOIN technicians t ON t.id = s.technician_id
       ORDER BY s.role ASC, s.name ASC`,
    );
    return c.json({ staff }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/staff",
    request: {
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(1).max(80),
            role: z.enum(["admin", "dispatcher", "technician"]),
            pin: z.string().trim().regex(/^\d{4,8}$/, "PIN must be 4 to 8 digits"),
            technician_id: z.string().uuid().nullable().optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Staff account created", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const body = c.req.valid("json");
    const created = await get<Record<string, unknown>>(
      "INSERT INTO staff_users (name, role, technician_id, pin_hash) VALUES (?, ?, ?, ?) RETURNING id, name, role, technician_id, active, created_at",
      [body.name, body.role, body.technician_id ?? null, hashPin(body.pin)],
    );
    return c.json(created!, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/staff/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Deleted", content: json(OkSchema) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    await run("DELETE FROM staff_sessions WHERE user_id = ?", [id]);
    await run("DELETE FROM staff_users WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 2. FLAT-RATE PRICEBOOK
// ════════════════════════════════════════════════════════════════════

async function hydratePricebookItems(rows: Array<Record<string, unknown>>, hideInternalCosts = false) {
  if (rows.length === 0) return [];
  await ensurePartUnitsSchema();
  const ids = rows.map((r) => String(r.id));
  const placeholders = ids.map(() => "?").join(",");
  const partRows = await query<{
    id: string;
    pricebook_item_id: string;
    material_id: string;
    part_unit_id: string | null;
    quantity: number;
    sort_order: number;
    material_name: string;
    material_part_number: string;
    material_sku: string;
    material_unit: string;
    material_unit_cost: number;
    material_in_stock: number;
    specific_unit_code: string | null;
    specific_unit_cost: number | null;
    specific_unit_status: string | null;
    specific_distributor_name: string | null;
    specific_distributor_invoice: string | null;
  }>(
    `SELECT pip.*,
       m.name AS material_name,
       COALESCE(NULLIF(m.part_number, ''), m.sku, '') AS material_part_number,
       COALESCE(m.sku, '') AS material_sku,
       COALESCE(m.unit, 'ea') AS material_unit,
       COALESCE(m.unit_cost, 0) AS material_unit_cost,
       COALESCE(m.in_stock, 0) AS material_in_stock,
       pu.unit_code AS specific_unit_code,
       pu.unit_cost AS specific_unit_cost,
       pu.status AS specific_unit_status,
       pu.distributor_name AS specific_distributor_name,
       pu.distributor_invoice_number AS specific_distributor_invoice
     FROM pricebook_item_parts pip
     JOIN materials m ON m.id = pip.material_id
     LEFT JOIN part_units pu ON pu.id = pip.part_unit_id
     WHERE pip.pricebook_item_id IN (${placeholders})
     ORDER BY pip.sort_order ASC, pip.rowid ASC`,
    ids,
  );

  // Lookup next available FIFO in-stock P-xxxx unit (or latest unit) per material_id
  const matIds = Array.from(new Set(partRows.map((p) => p.material_id)));
  const fifoUnitByMat = new Map<
    string,
    { id: string; unit_code: string; unit_cost: number; status: string; distributor_name: string; distributor_invoice_number: string }
  >();
  if (matIds.length > 0) {
    const matPlaceholders = matIds.map(() => "?").join(",");
    const unitCandidates = await query<{
      id: string;
      material_id: string;
      unit_code: string;
      unit_cost: number;
      status: string;
      distributor_name: string;
      distributor_invoice_number: string;
    }>(
      `SELECT id, material_id, unit_code, unit_cost, status,
         COALESCE(distributor_name, '') AS distributor_name,
         COALESCE(distributor_invoice_number, '') AS distributor_invoice_number
       FROM part_units
       WHERE material_id IN (${matPlaceholders})
         AND status IN ('in_stock', 'with_tech', 'awaiting_return')
       ORDER BY CASE status WHEN 'in_stock' THEN 0 WHEN 'with_tech' THEN 1 ELSE 2 END,
         received_at ASC, created_at ASC`,
      matIds,
    );
    for (const u of unitCandidates) {
      if (!fifoUnitByMat.has(u.material_id)) {
        fifoUnitByMat.set(u.material_id, u);
      }
    }
  }

  const partsByItem = new Map<string, Array<Record<string, unknown>>>();
  for (const p of partRows) {
    const fifo = fifoUnitByMat.get(p.material_id);
    const hasSpecific = Boolean(p.part_unit_id && p.specific_unit_code);
    const resolvedUnitCost = hasSpecific
      ? Number(p.specific_unit_cost ?? p.material_unit_cost ?? 0)
      : fifo
        ? Number(fifo.unit_cost ?? p.material_unit_cost ?? 0)
        : Number(p.material_unit_cost ?? 0);
    const costSource = hasSpecific || fifo ? "p_unit" : "mpn_default";
    const resolvedCode = hasSpecific ? p.specific_unit_code : fifo?.unit_code || null;
    const resolvedUnitId = hasSpecific ? p.part_unit_id : fifo?.id || null;

    const arr = partsByItem.get(p.pricebook_item_id) || [];
    arr.push({
      id: p.id,
      material_id: p.material_id,
      part_unit_id: p.part_unit_id,
      resolved_part_unit_id: resolvedUnitId,
      resolved_unit_code: resolvedCode,
      material_name: p.material_name,
      part_number: p.material_part_number,
      sku: p.material_sku,
      unit: p.material_unit,
      quantity: Number(p.quantity || 1),
      in_stock: Number(p.material_in_stock || 0),
      cost_source: costSource,
      ...(hideInternalCosts
        ? {}
        : {
            resolved_unit_cost: resolvedUnitCost,
            line_cost: Math.round(resolvedUnitCost * Number(p.quantity || 1) * 100) / 100,
            distributor_name: hasSpecific ? p.specific_distributor_name || "" : fifo?.distributor_name || "",
            distributor_invoice_number: hasSpecific
              ? p.specific_distributor_invoice || ""
              : fifo?.distributor_invoice_number || "",
          }),
    });
    partsByItem.set(p.pricebook_item_id, arr);
  }

  return rows.map((row) => {
    const linkedParts = partsByItem.get(String(row.id)) || [];
    const laborCost = Number(row.labor_cost ?? 0);
    const flatFee = Number(row.flat_fee ?? 0);
    const computedPartsCost =
      linkedParts.length > 0
        ? Math.round(linkedParts.reduce((s, p) => s + Number(p.line_cost ?? 0), 0) * 100) / 100
        : Number(row.parts_cost ?? 0);
    const partsCostSource =
      linkedParts.length === 0
        ? "manual"
        : linkedParts.some((p) => p.cost_source === "p_unit")
          ? "p_unit"
          : "mpn_default";
    const totalUnitCost =
      linkedParts.length > 0 || laborCost > 0 || flatFee > 0
        ? Math.round((laborCost + flatFee + computedPartsCost) * 100) / 100
        : Number(row.unit_cost ?? 0);
    const retailPrice = Number(row.retail_price ?? 0);
    const marginDollars = Math.round((retailPrice - totalUnitCost) * 100) / 100;
    const marginPercent = retailPrice > 0 ? Math.round((marginDollars / retailPrice) * 1000) / 10 : 0;

    if (hideInternalCosts) {
      return {
        ...row,
        labor_cost: null,
        parts_cost: null,
        unit_cost: null,
        margin_dollars: null,
        margin_percent: null,
        flat_fee: flatFee,
        retail_price: retailPrice,
        linked_parts: linkedParts.map((lp) => ({
          ...lp,
          resolved_unit_cost: null,
          line_cost: null,
          distributor_invoice_number: null,
        })),
      };
    }

    return {
      ...row,
      labor_cost: laborCost,
      flat_fee: flatFee,
      parts_cost: computedPartsCost,
      parts_cost_source: partsCostSource,
      unit_cost: totalUnitCost,
      retail_price: retailPrice,
      margin_dollars: marginDollars,
      margin_percent: marginPercent,
      linked_parts: linkedParts,
    };
  });
}

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/pricebook",
    request: {
      query: z.object({
        search: z.string().optional(),
        category: z.string().optional(),
      }),
    },
    responses: { 200: { description: "Flat-rate pricebook items", content: json(z.any()) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["tab.pricebook", "action.quotes.create_send"]);
    if (errorResponse) return errorResponse as never;
    const q = c.req.valid("query");
    const allowCosts = await canViewWholesaleCosts(c);
    const hideInternalCosts = !allowCosts;
    let where = "WHERE active = 1";
    const params: unknown[] = [];
    if (q.category) {
      where += " AND category = ?";
      params.push(q.category);
    }
    if (q.search) {
      where += " AND (name LIKE ? OR code LIKE ? OR description LIKE ?)";
      const like = `%${q.search}%`;
      params.push(like, like, like);
    }
    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM pricebook_items ${where} ORDER BY category ASC, name ASC`,
      params,
    );
    return c.json({ items: await hydratePricebookItems(rows, hideInternalCosts) }, 200);
  },
);

const PricebookLinkedPartSchema = z.object({
  material_id: z.string().uuid(),
  part_unit_id: z.string().uuid().nullable().optional(),
  quantity: z.number().positive().default(1),
});

const PricebookBodySchema = z.object({
  code: z.string().trim().max(40).optional(),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(600).optional(),
  category: z.string().trim().max(60).optional(),
  labor_minutes: z.number().int().min(0).max(2400).optional(),
  labor_cost: z.number().min(0).optional(),
  flat_fee: z.number().min(0).optional(),
  parts_cost: z.number().min(0).optional(),
  unit_cost: z.number().min(0).optional(),
  retail_price: z.number().min(0),
  taxable: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
  parts: z.array(PricebookLinkedPartSchema).optional(),
});

async function syncPricebookParts(
  pricebookItemId: string,
  parts: Array<z.infer<typeof PricebookLinkedPartSchema>>,
): Promise<number> {
  await run("DELETE FROM pricebook_item_parts WHERE pricebook_item_id = ?", [pricebookItemId]);
  let computedPartsCost = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    await run(
      `INSERT INTO pricebook_item_parts (pricebook_item_id, material_id, part_unit_id, quantity, sort_order)
       VALUES (?, ?, ?, ?, ?)`,
      [pricebookItemId, p.material_id, p.part_unit_id ?? null, p.quantity ?? 1, i + 1],
    );
    let unitCost = 0;
    if (p.part_unit_id) {
      const pu = await get<{ unit_cost: number }>("SELECT unit_cost FROM part_units WHERE id = ?", [p.part_unit_id]);
      if (pu) unitCost = Number(pu.unit_cost || 0);
    }
    if (!p.part_unit_id) {
      const fifo = await get<{ unit_cost: number }>(
        `SELECT unit_cost FROM part_units
         WHERE material_id = ? AND status IN ('in_stock', 'with_tech', 'awaiting_return')
         ORDER BY CASE status WHEN 'in_stock' THEN 0 ELSE 1 END, received_at ASC, created_at ASC LIMIT 1`,
        [p.material_id],
      );
      if (fifo) {
        unitCost = Number(fifo.unit_cost || 0);
      } else {
        const mat = await get<{ unit_cost: number }>("SELECT unit_cost FROM materials WHERE id = ?", [p.material_id]);
        unitCost = Number(mat?.unit_cost || 0);
      }
    }
    computedPartsCost += unitCost * Number(p.quantity || 1);
  }
  return Math.round(computedPartsCost * 100) / 100;
}

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/pricebook",
    request: { body: { content: json(PricebookBodySchema) } },
    responses: { 201: { description: "Created", content: json(z.any()) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.pricebook.edit");
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");
    const laborCost = b.labor_cost ?? 0;
    const flatFee = b.flat_fee ?? 0;
    const partsCost = b.parts_cost ?? 0;
    const unitCost = b.unit_cost !== undefined ? b.unit_cost : laborCost + flatFee + partsCost;
    const taxable = b.taxable === false || b.taxable === 0 ? 0 : 1;
    const created = await get<Record<string, unknown>>(
      `INSERT INTO pricebook_items (code, name, description, category, labor_minutes, labor_cost, flat_fee, parts_cost, unit_cost, retail_price, taxable)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [b.code || "", b.name, b.description || "", b.category || "Service", b.labor_minutes ?? 60, laborCost, flatFee, partsCost, unitCost, b.retail_price, taxable],
    );
    if (b.parts && created?.id) {
      const resolvedPartsCost = await syncPricebookParts(String(created.id), b.parts);
      const nextUnitCost = Math.round((laborCost + flatFee + resolvedPartsCost) * 100) / 100;
      await run("UPDATE pricebook_items SET parts_cost = ?, unit_cost = ? WHERE id = ?", [
        resolvedPartsCost,
        nextUnitCost,
        created.id,
      ]);
      const refreshed = await get<Record<string, unknown>>("SELECT * FROM pricebook_items WHERE id = ?", [created.id]);
      const [hydrated] = await hydratePricebookItems(refreshed ? [refreshed] : [created]);
      return c.json(hydrated, 201);
    }
    const [hydrated] = await hydratePricebookItems([created!]);
    return c.json(hydrated, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/pricebook/{id}",
    request: { params: IdParam, body: { content: json(PricebookBodySchema.partial()) } },
    responses: {
      200: { description: "Updated", content: json(z.any()) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.pricebook.edit");
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const existing = await get<Record<string, unknown>>("SELECT * FROM pricebook_items WHERE id = ?", [id]);
    if (!existing) return c.json({ error: "Pricebook item not found" }, 404);

    const laborCost = b.labor_cost !== undefined ? b.labor_cost : Number(existing.labor_cost || 0);
    const flatFee = b.flat_fee !== undefined ? b.flat_fee : Number(existing.flat_fee || 0);
    let partsCost = b.parts_cost !== undefined ? b.parts_cost : Number(existing.parts_cost || 0);
    if (b.parts !== undefined) {
      partsCost = await syncPricebookParts(id, b.parts);
    }
    const unitCost =
      b.unit_cost !== undefined
        ? b.unit_cost
        : laborCost + flatFee + partsCost;
    const taxable =
      b.taxable === undefined ? Number(existing.taxable ?? 1) : b.taxable === false || b.taxable === 0 ? 0 : 1;

    const updated = await get<Record<string, unknown>>(
      `UPDATE pricebook_items
       SET code = ?, name = ?, description = ?, category = ?, labor_minutes = ?,
           labor_cost = ?, flat_fee = ?, parts_cost = ?, unit_cost = ?, retail_price = ?, taxable = ?,
           updated_at = datetime('now')
       WHERE id = ? RETURNING *`,
      [
        b.code ?? existing.code,
        b.name ?? existing.name,
        b.description ?? existing.description,
        b.category ?? existing.category,
        b.labor_minutes ?? existing.labor_minutes,
        laborCost,
        flatFee,
        partsCost,
        unitCost,
        b.retail_price ?? existing.retail_price,
        taxable,
        id,
      ],
    );
    const [hydrated] = await hydratePricebookItems([updated!]);
    return c.json(hydrated, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/pricebook/{id}",
    request: { params: IdParam },
    responses: { 200: { description: "Deleted", content: json(OkSchema) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.pricebook.edit");
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    await run("UPDATE pricebook_items SET active = 0, updated_at = datetime('now') WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 3. GOOD-BETTER-BEST MULTI-OPTION QUOTES
// ════════════════════════════════════════════════════════════════════

async function loadQuoteWithOptions(
  quoteId: string,
  hideInternalCosts = false,
): Promise<(Record<string, unknown> & { options: Record<string, unknown>[] }) | null> {
  const quote = await get<Record<string, unknown>>(
    `SELECT q.*, c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone, c.address AS customer_address,
       j.identifier AS job_identifier, inv.identifier AS invoice_identifier
     FROM quotes q
     LEFT JOIN customers c ON c.id = q.customer_id
     LEFT JOIN jobs j ON j.id = q.job_id
     LEFT JOIN invoices inv ON inv.id = q.converted_invoice_id
     WHERE q.id = ?`,
    [quoteId],
  );
  if (!quote) return null;

  const options = await query<Record<string, unknown>>(
    "SELECT * FROM quote_options WHERE quote_id = ? ORDER BY sort_order ASC",
    [quoteId],
  );
  const fullOptions = [];
  for (const opt of options) {
    const items = await query<Record<string, unknown>>(
      "SELECT * FROM quote_option_items WHERE option_id = ? ORDER BY rowid ASC",
      [opt.id],
    );
    const totalCost = items.reduce((sum, it) => sum + Number(it.unit_cost || 0) * Number(it.quantity || 1), 0);
    const subtotal = Number(opt.subtotal || 0);
    const marginPercent = subtotal > 0 ? Math.round(((subtotal - totalCost) / subtotal) * 1000) / 10 : 0;
    fullOptions.push({
      ...opt,
      ...(hideInternalCosts
        ? { total_cost: null, margin_percent: null }
        : { total_cost: totalCost, margin_percent: marginPercent }),
      items: hideInternalCosts
        ? items.map((it) => ({ ...it, unit_cost: null }))
        : items,
    });
  }
  return { ...quote, options: fullOptions };
}

export async function getOrCreatePortalToken(customerId: string, jobId?: string | null): Promise<string> {
  const existing = jobId
    ? await get<{ token: string }>(
        "SELECT token FROM portal_tokens WHERE customer_id = ? AND job_id = ? AND revoked = 0 ORDER BY created_at DESC LIMIT 1",
        [customerId, jobId],
      )
    : await get<{ token: string }>(
        "SELECT token FROM portal_tokens WHERE customer_id = ? AND job_id IS NULL AND revoked = 0 ORDER BY created_at DESC LIMIT 1",
        [customerId],
      );
  if (existing?.token) return existing.token;
  const token = randomBytes(24).toString("base64url");
  await run(
    "INSERT INTO portal_tokens (token, customer_id, job_id) VALUES (?, ?, ?)",
    [token, customerId, jobId ?? null],
  );
  return token;
}

const QuoteOptionInputSchema = z.object({
  tier: z.enum(["good", "better", "best"]),
  name: z.string().trim().min(1).max(120),
  summary: z.string().trim().max(500).optional(),
  recommended: z.boolean().optional(),
  items: z
    .array(
      z.object({
        pricebook_item_id: z.string().uuid().nullable().optional(),
        material_id: z.string().uuid().nullable().optional(),
        part_unit_id: z.string().uuid().nullable().optional(),
        description: z.string().trim().min(1).max(240),
        quantity: z.number().positive(),
        unit_cost: z.number().min(0).optional(),
        unit_price: z.number().min(0),
        taxable: z.boolean().optional(),
      }),
    )
    .min(1),
});

async function writeQuoteOptions(
  quoteId: string,
  effectiveTaxRate: number,
  options: Array<z.infer<typeof QuoteOptionInputSchema>>,
): Promise<void> {
  const tierOrder = { good: 1, better: 2, best: 3 };
  for (let idx = 0; idx < options.length; idx++) {
    const opt = options[idx];
    let subtotal = 0;
    let taxableSubtotal = 0;
    for (const it of opt.items) {
      const lineTotal = it.quantity * it.unit_price;
      subtotal += lineTotal;
      if (it.taxable !== false) taxableSubtotal += lineTotal;
    }
    const taxAmount = Math.round(taxableSubtotal * (effectiveTaxRate / 100) * 100) / 100;
    const total = Math.round((subtotal + taxAmount) * 100) / 100;

    const createdOpt = await get<{ id: string }>(
      `INSERT INTO quote_options (quote_id, tier, name, summary, recommended, subtotal, tax_amount, total, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [quoteId, opt.tier, opt.name, opt.summary || "", opt.recommended ? 1 : 0, subtotal, taxAmount, total, tierOrder[opt.tier] || idx + 1],
    );

    for (const it of opt.items) {
      const lineTotal = Math.round(it.quantity * it.unit_price * 100) / 100;
      await run(
        `INSERT INTO quote_option_items (option_id, pricebook_item_id, material_id, part_unit_id, description, quantity, unit_cost, unit_price, taxable, total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          createdOpt!.id,
          it.pricebook_item_id ?? null,
          it.material_id ?? null,
          it.part_unit_id ?? null,
          it.description,
          it.quantity,
          it.unit_cost ?? 0,
          it.unit_price,
          it.taxable === false ? 0 : 1,
          lineTotal,
        ],
      );
    }
  }
}

async function canFieldSessionAccessQuote(
  session: Awaited<ReturnType<typeof resolveAuthSession>>,
  quote: Record<string, unknown> | { job_id?: unknown; converted_job_id?: unknown },
): Promise<boolean> {
  if (!session || !isFieldScopedSession(session)) return true;
  if (!session.technicianId) return false;
  const linkedJobIds = [quote.job_id, quote.converted_job_id]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean);
  if (linkedJobIds.length === 0) return false;
  await ensureOpsUpgradeSchema();
  for (const jobId of linkedJobIds) {
    const match = await get<{ id: string }>(
      `SELECT j.id FROM jobs j
       WHERE j.id = ?
         AND (
           j.technician_id = ?
           OR EXISTS (
             SELECT 1 FROM job_technicians jt_scope
             WHERE jt_scope.job_id = j.id AND jt_scope.technician_id = ?
           )
         )
       LIMIT 1`,
      [jobId, session.technicianId, session.technicianId],
    );
    if (match) return true;
  }
  return false;
}

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/quotes",
    request: {
      query: z.object({
        customer_id: z.string().uuid().optional(),
        job_id: z.string().uuid().optional(),
        status: z.string().optional(),
        search: z.string().trim().max(120).optional(),
      }),
    },
    responses: { 200: { description: "Quotes list", content: json(z.any()) } },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const session = await resolveAuthSession(c);
    const hideInternalCosts = !(await canViewWholesaleCosts(c));
    let where = "WHERE 1=1";
    const params: unknown[] = [];
    if (q.customer_id) {
      where += " AND q.customer_id = ?";
      params.push(q.customer_id);
    }
    if (q.job_id) {
      where += " AND (q.job_id = ? OR q.converted_job_id = ?)";
      params.push(q.job_id, q.job_id);
    }
    if (q.status) {
      where += " AND q.status = ?";
      params.push(q.status);
    }
    if (isFieldScopedSession(session)) {
      await ensureOpsUpgradeSchema();
      where += ` AND EXISTS (
        SELECT 1 FROM jobs j2
        WHERE (j2.id = q.job_id OR j2.id = q.converted_job_id)
          AND (
            j2.technician_id = ?
            OR EXISTS (
              SELECT 1 FROM job_technicians jt_scope
              WHERE jt_scope.job_id = j2.id AND jt_scope.technician_id = ?
            )
          )
      )`;
      params.push(session!.technicianId, session!.technicianId);
    }
    const search = (q.search || "").trim().toLowerCase();
    if (search) {
      const like = `%${escapeSearchLike(search)}%`;
      where += ` AND (
        lower(q.identifier) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(q.title, '')) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(c.name, '')) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(j.identifier, '')) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(j.warranty_claim_number, '')) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(j.approval_number, '')) LIKE ? ESCAPE '\\'
      )`;
      params.push(like, like, like, like, like, like);
    }
    const rows = await query<{ id: string }>(
      `SELECT q.id
       FROM quotes q
       LEFT JOIN customers c ON c.id = q.customer_id
       LEFT JOIN jobs j ON j.id = COALESCE(q.job_id, q.converted_job_id)
       ${where}
       ORDER BY q.created_at DESC
       LIMIT 100`,
      params,
    );
    const quotes = [];
    for (const r of rows) {
      const full = await loadQuoteWithOptions(r.id, hideInternalCosts);
      if (full) quotes.push(full);
    }
    return c.json({ quotes }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/quotes/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Quote detail", content: json(z.any()) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const session = await resolveAuthSession(c);
    const quote = await loadQuoteWithOptions(id, !(await canViewWholesaleCosts(c)));
    if (!quote) return c.json({ error: "Quote not found" }, 404);
    if (!(await canFieldSessionAccessQuote(session, quote))) {
      return c.json({ error: "Access denied: this quote is not assigned to your field schedule." }, 403);
    }
    const token = await getOrCreatePortalToken(String(quote.customer_id), (quote.job_id as string | null) ?? null);
    return c.json({ quote, portal_url: `/portal/${token}`, portal_token: token }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/quotes",
    request: {
      body: {
        content: json(
          z.object({
            customer_id: z.string().uuid(),
            job_id: z.string().uuid().nullable().optional(),
            asset_id: z.string().uuid().nullable().optional(),
            title: z.string().trim().min(1).max(160).default("Service Estimate"),
            tax_rate: z.number().min(0).max(30).optional(),
            notes: z.string().max(1000).optional(),
            options: z.array(QuoteOptionInputSchema).min(1).max(3),
          }),
        ),
      },
    },
    responses: { 201: { description: "Quote created", content: json(z.any()) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.quotes.create_send");
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");
    const ws = await getWorkspaceSettings();
    const effectiveTaxRate = b.tax_rate ?? ws.default_tax_rate;
    const identifier = await nextMetaIdentifier("quote_counter", "quote_prefix", "QUO");

    const quote = await get<{ id: string }>(
      `INSERT INTO quotes (identifier, customer_id, job_id, asset_id, title, tax_rate, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [identifier, b.customer_id, b.job_id ?? null, b.asset_id ?? null, b.title, effectiveTaxRate, b.notes || ""],
    );

    await writeQuoteOptions(quote!.id, effectiveTaxRate, b.options);

    const full = await loadQuoteWithOptions(quote!.id, !(await canViewWholesaleCosts(c)));
    const token = await getOrCreatePortalToken(b.customer_id, b.job_id ?? null);
    return c.json({ quote: full, portal_url: `/portal/${token}`, portal_token: token }, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/quotes/{id}",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            customer_id: z.string().uuid().optional(),
            job_id: z.string().uuid().nullable().optional(),
            asset_id: z.string().uuid().nullable().optional(),
            title: z.string().trim().min(1).max(160).optional(),
            tax_rate: z.number().min(0).max(30).optional(),
            notes: z.string().max(1000).optional(),
            status: z.enum(["draft", "sent", "declined"]).optional(),
            options: z.array(QuoteOptionInputSchema).min(1).max(3).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Quote updated", content: json(z.any()) },
      400: { description: "Quote already converted", content: json(ErrorSchema) },
      404: { description: "Quote not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.quotes.create_send");
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const existing = await get<{
      id: string;
      customer_id: string;
      job_id: string | null;
      converted_job_id: string | null;
      asset_id: string | null;
      title: string;
      tax_rate: number;
      notes: string;
      status: string;
    }>("SELECT * FROM quotes WHERE id = ?", [id]);
    if (!existing) return c.json({ error: "Quote not found" }, 404);
    if (!(await canFieldSessionAccessQuote(session, existing))) {
      return c.json({ error: "Access denied: this quote is not assigned to your field schedule." }, 403) as never;
    }
    if (existing.status === "converted") {
      return c.json({ error: "Converted quotes cannot be modified." }, 400);
    }

    const b = c.req.valid("json");
    const nextTaxRate = b.tax_rate ?? Number(existing.tax_rate || 0);
    // Keep status & approved_option_id synchronized: replacing options clears approval and reverts approved -> sent
    let nextStatus = b.status ?? existing.status;
    if (b.options && existing.status === "approved") {
      nextStatus = b.status ?? "sent";
    }
    if (!b.options && existing.status === "approved" && b.status === "sent") {
      nextStatus = "approved";
    }
    await run(
      `UPDATE quotes
       SET customer_id = ?, job_id = ?, asset_id = ?, title = ?, tax_rate = ?, notes = ?, status = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        b.customer_id ?? existing.customer_id,
        b.job_id !== undefined ? b.job_id : existing.job_id,
        b.asset_id !== undefined ? b.asset_id : existing.asset_id,
        b.title ?? existing.title,
        nextTaxRate,
        b.notes ?? existing.notes,
        nextStatus,
        id,
      ],
    );

    if (b.options) {
      await run("DELETE FROM quote_options WHERE quote_id = ?", [id]);
      await run("UPDATE quotes SET approved_option_id = NULL, approved_at = '', approved_by = '' WHERE id = ?", [id]);
      await writeQuoteOptions(id, nextTaxRate, b.options);
    }

    const full = await loadQuoteWithOptions(id, !(await canViewWholesaleCosts(c)));
    const token = await getOrCreatePortalToken(
      String(full?.customer_id || existing.customer_id),
      (full?.job_id as string | null) ?? null,
    );
    return c.json({ quote: full, portal_url: `/portal/${token}`, portal_token: token }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/quotes/{id}/send",
    request: { params: IdParam },
    responses: {
      200: { description: "Quote sent & webhook fired", content: json(z.any()) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.quotes.create_send");
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const quote = await loadQuoteWithOptions(id, true);
    if (!quote) return c.json({ error: "Quote not found" }, 404);
    if (!(await canFieldSessionAccessQuote(session, quote))) {
      return c.json({ error: "Access denied: this quote is not assigned to your field schedule." }, 403) as never;
    }

    // Never regress an already approved or converted quote back to 'sent'
    if (quote.status === "draft" || quote.status === "declined") {
      await run("UPDATE quotes SET status = 'sent', sent_at = datetime('now'), updated_at = datetime('now') WHERE id = ?", [id]);
    } else {
      await run("UPDATE quotes SET sent_at = COALESCE(NULLIF(sent_at,''), datetime('now')), updated_at = datetime('now') WHERE id = ?", [id]);
    }
    const token = await getOrCreatePortalToken(String(quote.customer_id), (quote.job_id as string | null) ?? null);
    const portalPath = `/portal/${token}`;

    void emitWebhookEvent("quote.sent", {
      quote_id: id,
      identifier: quote.identifier,
      customer_id: quote.customer_id,
      customer_name: quote.customer_name,
      customer_email: quote.customer_email,
      customer_phone: quote.customer_phone,
      title: quote.title,
      option_count: (quote.options as unknown[]).length,
      portal_path: portalPath,
    });

    if (quote.job_id) {
      const origin = new URL(c.req.url).origin;
      void import("./fsm-comms.js").then(({ triggerCustomerNotification }) =>
        triggerCustomerNotification({
          jobId: String(quote.job_id),
          templateKey: "quote_sent",
          origin,
          triggeredBy: "system",
          onlyIfAutoEnabled: true,
          postToPortalThread: true,
        }),
      );
    }

    return c.json({ ok: true, portal_url: portalPath, portal_token: token }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/quotes/{id}/approve",
    request: {
      params: IdParam,
      body: { content: json(z.object({ option_id: z.string().uuid() })) },
    },
    responses: {
      200: { description: "Option approved", content: json(z.any()) },
      404: { description: "Not found", content: json(ErrorSchema) },
      409: { description: "Already converted", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureBillingPipelineSchema();
    const { id } = c.req.valid("param");
    const { option_id } = c.req.valid("json");
    const session = await resolveAuthSession(c);
    const existingQuote = await get<{ id: string; status: string; job_id: string | null; converted_job_id: string | null }>(
      "SELECT id, status, job_id, converted_job_id FROM quotes WHERE id = ?",
      [id],
    );
    if (!existingQuote) return c.json({ error: "Quote not found" }, 404);
    if (!(await canFieldSessionAccessQuote(session, existingQuote))) {
      return c.json({ error: "Access denied: this quote is not assigned to your field schedule." }, 403) as never;
    }
    if (existingQuote.status === "converted") {
      return c.json({ error: "This estimate has already been converted." }, 409) as never;
    }
    const opt = await get<{ id: string; tier: string; name: string; total: number }>(
      "SELECT id, tier, name, total FROM quote_options WHERE id = ? AND quote_id = ?",
      [option_id, id],
    );
    if (!opt) return c.json({ error: "Quote option not found" }, 404);
    const actor = await resolveActorFromContext(c);
    await run(
      "UPDATE quotes SET status = 'approved', approved_option_id = ?, approved_at = datetime('now'), approved_by = ?, updated_at = datetime('now') WHERE id = ?",
      [option_id, actor.actorName || "Staff", id],
    );
    const quote = await loadQuoteWithOptions(id);
    if (quote) {
      void emitWebhookEvent("quote.approved", {
        quote_id: id,
        identifier: quote.identifier,
        customer_id: quote.customer_id,
        customer_name: quote.customer_name,
        approved_option_id: opt.id,
        option_tier: opt.tier,
        option_name: opt.name,
        total: opt.total,
        approved_via: "staff",
      });
    }
    return c.json({ ok: true, quote }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/quotes/{id}/convert",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            target: z.enum(["job", "invoice"]),
            option_id: z.string().uuid().optional(),
            scheduled_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
            scheduled_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
            technician_id: z.string().uuid().nullable().optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Converted to job or invoice", content: json(z.any()) },
      400: { description: "Invalid quote state", content: json(ErrorSchema) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.quotes.create_send");
    if (errorResponse) return errorResponse as never;
    await ensurePartUnitsSchema();
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const actor = await resolveActorFromContext(c);

    const quote = await get<Record<string, unknown>>("SELECT * FROM quotes WHERE id = ?", [id]);
    if (!quote) return c.json({ error: "Quote not found" }, 404);
    if (!(await canFieldSessionAccessQuote(session, quote))) {
      return c.json({ error: "Access denied: this quote is not assigned to your field schedule." }, 403) as never;
    }

    const chosenOptionId = body.option_id || (quote.approved_option_id as string | null);
    if (!chosenOptionId) {
      return c.json({ error: "Approve or specify a quote option before converting." }, 400);
    }

    const opt = await get<Record<string, unknown>>(
      "SELECT * FROM quote_options WHERE id = ? AND quote_id = ?",
      [chosenOptionId, id],
    );
    if (!opt) return c.json({ error: "Selected quote option not found" }, 404);

    const items = await query<{
      description: string;
      quantity: number;
      unit_price: number;
      taxable: number;
      total: number;
      pricebook_item_id: string | null;
      material_id: string | null;
      part_unit_id: string | null;
    }>(
      "SELECT description, quantity, unit_price, COALESCE(taxable, 1) AS taxable, total, pricebook_item_id, material_id, part_unit_id FROM quote_option_items WHERE option_id = ?",
      [chosenOptionId],
    );

    // Collect required MPN parts from explicit quote line links + linked pricebook bundles
    const partRequirements: Array<{ material_id: string; part_unit_id: string | null; quantity: number }> = [];
    for (const item of items) {
      if (item.material_id) {
        partRequirements.push({
          material_id: item.material_id,
          part_unit_id: item.part_unit_id ?? null,
          quantity: Number(item.quantity || 1),
        });
      }
      if (item.pricebook_item_id) {
        const pbParts = await query<{ material_id: string; part_unit_id: string | null; quantity: number }>(
          "SELECT material_id, part_unit_id, quantity FROM pricebook_item_parts WHERE pricebook_item_id = ? ORDER BY sort_order ASC",
          [item.pricebook_item_id],
        );
        for (const pp of pbParts) {
          partRequirements.push({
            material_id: pp.material_id,
            part_unit_id: pp.part_unit_id ?? null,
            quantity: Math.round(Number(pp.quantity || 1) * Number(item.quantity || 1) * 100) / 100,
          });
        }
      }
    }

    if (body.target === "job") {
      const jobIdent = await nextMetaIdentifier("job_counter", "identifier_prefix", "JOB");
      const cust = await get<{ address: string; city: string; state: string; zip: string; lat: number | null; lng: number | null; place_id: string }>(
        "SELECT address, city, state, zip, lat, lng, COALESCE(place_id, '') as place_id FROM customers WHERE id = ?",
        [quote.customer_id],
      );
      const addr = cust ? [cust.address, cust.city, cust.state, cust.zip].filter(Boolean).join(", ") : "";
      const schedDate = body.scheduled_date || new Date(Date.now() + 86400000).toISOString().split("T")[0];
      const schedTime = body.scheduled_time || "09:00";

      // Sum labor minutes from linked pricebook items if available
      let estDuration = 60;
      const pbIds = items.map((i) => i.pricebook_item_id).filter(Boolean) as string[];
      if (pbIds.length > 0) {
        const placeholders = pbIds.map(() => "?").join(",");
        const durRow = await get<{ total: number }>(
          `SELECT SUM(labor_minutes) AS total FROM pricebook_items WHERE id IN (${placeholders})`,
          pbIds,
        );
        if (durRow?.total && durRow.total > 0) estDuration = Math.min(480, Math.max(30, durRow.total));
      }

      const jobNotes = `Converted from ${quote.identifier} (${opt.name}): ${items.map((i) => `${i.quantity}x ${i.description}`).join("; ")}`;
      const createdJob = await get<{ id: string; identifier: string }>(
        `INSERT INTO jobs (identifier, customer_id, asset_id, technician_id, status, priority, scheduled_date, scheduled_time, duration, price, address, lat, lng, place_id, notes)
         VALUES (?, ?, ?, ?, 'scheduled', 'normal', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, identifier`,
        [
          jobIdent,
          quote.customer_id,
          quote.asset_id ?? null,
          body.technician_id ?? null,
          schedDate,
          schedTime,
          estDuration,
          Number(opt.total || 0),
          addr,
          cust?.lat ?? null,
          cust?.lng ?? null,
          cust?.place_id || "",
          jobNotes,
        ],
      );

      // Populate job checklist from quote line items
      for (let i = 0; i < items.length; i++) {
        await run("INSERT INTO job_checklist (job_id, label, checked, sort_order) VALUES (?, ?, 0, ?)", [
          createdJob!.id,
          items[i].description,
          i + 1,
        ]);
      }

      // Reserve available P-xxxx units into an auto-packed BO-xxxx Parts Box (without changing warehouse stock until confirmed used)
      let reservedBoxId: string | null = null;
      let reservedBoxIdentifier: string | null = null;
      let reservedUnitsCount = 0;
      let partsOrdersCreated = 0;

      if (partRequirements.length > 0) {
        const wh = await get<{ id: string }>(
          "SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1",
        );
        const reservedUnitIds = new Set<string>();
        const unitsToPack: Array<{
          unit_id: string;
          unit_code: string;
          material_id: string;
          part_name: string;
          part_number: string;
          supplier: string;
          distributor_invoice_number: string;
          qty: number;
          location_id: string | null;
        }> = [];
        const shortfalls: Array<{ material_id: string; part_name: string; part_number: string; supplier: string; qty: number }> = [];

        for (const req of partRequirements) {
          const mat = await get<{ id: string; name: string; part_number: string; sku: string; supplier: string }>(
            "SELECT id, name, COALESCE(part_number, '') AS part_number, COALESCE(sku, '') AS sku, COALESCE(supplier, '') AS supplier FROM materials WHERE id = ?",
            [req.material_id],
          );
          if (!mat) continue;
          const mpn = mat.part_number || mat.sku || "";
          let remaining = Number(req.quantity || 1);

          if (req.part_unit_id && !reservedUnitIds.has(req.part_unit_id)) {
            const pu = await get<{
              id: string;
              unit_code: string;
              part_number: string;
              distributor_name: string;
              distributor_invoice_number: string;
              quantity: number;
              location_id: string | null;
            }>(
              "SELECT id, unit_code, part_number, distributor_name, distributor_invoice_number, quantity, location_id FROM part_units WHERE id = ? AND status = 'in_stock'",
              [req.part_unit_id],
            );
            if (pu) {
              reservedUnitIds.add(pu.id);
              unitsToPack.push({
                unit_id: pu.id,
                unit_code: pu.unit_code,
                material_id: mat.id,
                part_name: mat.name,
                part_number: pu.part_number || mpn,
                supplier: pu.distributor_name || mat.supplier,
                distributor_invoice_number: pu.distributor_invoice_number || "",
                qty: Number(pu.quantity || 1),
                location_id: pu.location_id,
              });
              remaining = Math.max(0, remaining - Number(pu.quantity || 1));
            }
          }

          if (remaining > 0) {
            const neededUnits = Math.max(1, Math.ceil(remaining));
            const avail = await query<{
              id: string;
              unit_code: string;
              part_number: string;
              distributor_name: string;
              distributor_invoice_number: string;
              quantity: number;
              location_id: string | null;
            }>(
              `SELECT id, unit_code, part_number, distributor_name, distributor_invoice_number, quantity, location_id
               FROM part_units
               WHERE material_id = ? AND status = 'in_stock'
               ORDER BY received_at ASC, created_at ASC
               LIMIT ?`,
              [mat.id, neededUnits + 5],
            );
            for (const pu of avail) {
              if (remaining <= 0) break;
              if (reservedUnitIds.has(pu.id)) continue;
              reservedUnitIds.add(pu.id);
              unitsToPack.push({
                unit_id: pu.id,
                unit_code: pu.unit_code,
                material_id: mat.id,
                part_name: mat.name,
                part_number: pu.part_number || mpn,
                supplier: pu.distributor_name || mat.supplier,
                distributor_invoice_number: pu.distributor_invoice_number || "",
                qty: Math.min(remaining, Number(pu.quantity || 1)),
                location_id: pu.location_id,
              });
              remaining = Math.max(0, remaining - Number(pu.quantity || 1));
            }
          }

          if (remaining > 0.001) {
            shortfalls.push({
              material_id: mat.id,
              part_name: mat.name,
              part_number: mpn,
              supplier: mat.supplier,
              qty: Math.round(remaining * 100) / 100,
            });
          }
        }

        if (unitsToPack.length > 0) {
          reservedBoxIdentifier = await nextBoxIdentifier();
          const boxRow = await get<{ id: string }>(
            `INSERT INTO parts_boxes (identifier, job_id, technician_id, source_location_id, title, notes, status, packed_by)
             VALUES (?, ?, ?, ?, ?, ?, 'packed', ?) RETURNING id`,
            [
              reservedBoxIdentifier,
              createdJob!.id,
              body.technician_id ?? null,
              wh?.id ?? null,
              `Reserved Parts · ${quote.identifier}`,
              `Auto-reserved from ${quote.identifier} (${opt.name})`,
              actor.actorName,
            ],
          );
          reservedBoxId = boxRow!.id;
          for (const u of unitsToPack) {
            await run(
              `INSERT INTO parts_box_items (
                 box_id, material_id, part_unit_id, unit_code, part_code, part_name, part_number, supplier, distributor_invoice_number,
                 qty_packed, qty_used, qty_unused, qty_returned, item_status
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'with_tech')`,
              [
                reservedBoxId,
                u.material_id,
                u.unit_id,
                u.unit_code,
                u.unit_code,
                u.part_name,
                u.part_number,
                u.supplier,
                u.distributor_invoice_number,
                u.qty,
              ],
            );
            await run(
              `UPDATE part_units
               SET status = 'with_tech', current_box_id = ?, job_id = ?, updated_at = datetime('now')
               WHERE id = ?`,
              [reservedBoxId, createdJob!.id, u.unit_id],
            );
            await recordPartUnitEvent({
              partUnitId: u.unit_id,
              eventType: "packed_in_box",
              actorName: actor.actorName,
              locationId: u.location_id,
              boxId: reservedBoxId,
              jobId: createdJob!.id,
              summary: `Reserved into ${reservedBoxIdentifier} for ${createdJob!.identifier} from ${quote.identifier}`,
              details: `${u.part_number || u.part_name}`,
            });
            reservedUnitsCount++;
          }
        }

        for (const sf of shortfalls) {
          await run(
            `INSERT INTO parts_orders (job_id, material_id, part_name, part_number, quantity, requested_by_technician_id, supplier, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              createdJob!.id,
              sf.material_id,
              sf.part_name,
              sf.part_number,
              sf.qty,
              body.technician_id ?? null,
              sf.supplier,
              `Auto-queued from ${quote.identifier} (${opt.name}) stock shortfall`,
            ],
          );
          partsOrdersCreated++;
        }
      }

      await recordJobAudit({
        jobId: createdJob!.id,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: "created_from_quote",
        summary: `Work order created from ${quote.identifier} (${opt.name})${reservedBoxIdentifier ? ` · Reserved ${reservedUnitsCount} unit(s) in ${reservedBoxIdentifier}` : ""}`,
        changes: [
          { field: "quote_id", label: "Source Estimate", before: String(quote.identifier), after: createdJob!.identifier },
          ...(reservedBoxIdentifier
            ? [{ field: "parts_box", label: "Reserved Parts Box", before: "—", after: `${reservedBoxIdentifier} (${reservedUnitsCount} unit${reservedUnitsCount === 1 ? "" : "s"})` }]
            : []),
        ],
      });

      await run(
        "UPDATE quotes SET status = 'converted', approved_option_id = ?, converted_job_id = ?, approved_at = COALESCE(NULLIF(approved_at,''), datetime('now')), updated_at = datetime('now') WHERE id = ?",
        [chosenOptionId, createdJob!.id, id],
      );

      void emitWebhookEvent("job.scheduled", {
        job_id: createdJob!.id,
        identifier: createdJob!.identifier,
        customer_id: quote.customer_id,
        scheduled_date: schedDate,
        scheduled_time: schedTime,
        source_quote: quote.identifier,
        reserved_box_identifier: reservedBoxIdentifier,
      });

      return c.json(
        {
          ok: true,
          target: "job",
          job_id: createdJob!.id,
          identifier: createdJob!.identifier,
          reserved_box_id: reservedBoxId,
          reserved_box_identifier: reservedBoxIdentifier,
          reserved_units_count: reservedUnitsCount,
          parts_orders_created: partsOrdersCreated,
        },
        201,
      );
    }

    // Target === "invoice"
    await ensureBillingPipelineSchema();

    // Idempotency guard: if already converted to an existing non-cancelled invoice, return it instead of duplicating
    if (quote.converted_invoice_id) {
      const existingInv = await get<{ id: string; identifier: string; status: string }>(
        "SELECT id, identifier, status FROM invoices WHERE id = ? AND status != 'cancelled'",
        [quote.converted_invoice_id],
      );
      if (existingInv) {
        return c.json(
          {
            ok: true,
            target: "invoice",
            already_converted: true,
            invoice_id: existingInv.id,
            identifier: existingInv.identifier,
          },
          200,
        ) as never;
      }
    }

    const ws = await getWorkspaceSettings();
    const invIdent = await nextPaddedInvoiceIdentifier();
    const dueDate = new Date(Date.now() + ws.default_payment_terms_days * 86400000).toISOString().split("T")[0];
    const linkedJobId = (quote.converted_job_id as string | null) ?? (quote.job_id as string | null) ?? null;

    const optionTitle = String(opt.name || quote.title || "Service Estimate").trim();
    const optionSummary = String(opt.summary || "").trim();
    const invoiceNotes = optionSummary
      ? `Approved Estimate ${quote.identifier} — ${optionTitle}: ${optionSummary}`
      : `Approved Estimate ${quote.identifier} — ${optionTitle}`;

    const inv = await get<{ id: string; identifier: string }>(
      `INSERT INTO invoices
         (identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date, source_quote_id, source_option_id)
       VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, identifier`,
      [
        invIdent,
        quote.customer_id,
        linkedJobId,
        Number(opt.subtotal || 0),
        Number(quote.tax_rate || 0),
        Number(opt.tax_amount || 0),
        Number(opt.total || 0),
        invoiceNotes,
        dueDate,
        quote.id,
        chosenOptionId,
      ],
    );

    // Load any parts already marked Used on the linked job that are NOT already billed on another active invoice!
    const alreadyBilledOnJob = linkedJobId
      ? runInTransactionSync((db) => getAlreadyBilledPartRefsSync(db, linkedJobId, inv!.id))
      : null;

    const rawUsedJobMats = linkedJobId
      ? await query<{
          id: string;
          material_id: string;
          quantity: number;
          unit_cost: number;
          retail_price_snapshot: number;
          material_name: string;
          material_retail_price: number;
          part_number: string;
        }>(
          `SELECT jm.id, jm.material_id, jm.quantity, COALESCE(jm.unit_cost, 0) AS unit_cost,
                  COALESCE(jm.retail_price_snapshot, 0) AS retail_price_snapshot,
                  COALESCE(m.name, 'Part') AS material_name,
                  COALESCE(m.retail_price, 0) AS material_retail_price,
                  COALESCE(m.part_number, '') AS part_number
           FROM job_materials jm
           LEFT JOIN materials m ON m.id = jm.material_id
           WHERE jm.job_id = ? AND jm.quantity > 0`,
          [linkedJobId],
        )
      : [];
    const usedJobMats = rawUsedJobMats.filter((um) => {
      if (!alreadyBilledOnJob) return true;
      if (alreadyBilledOnJob.byLogId.has(um.id)) return false;
      const byPart = alreadyBilledOnJob.byPartId.get(um.material_id);
      if (byPart && byPart.total_qty >= Number(um.quantity || 0) - 0.001) return false;
      return true;
    });
    const matchedUsedMaterialIds = new Set<string>();

    if (items.length > 0) {
      for (const item of items) {
        let desc = String(item.description || "").trim() || optionTitle;
        if (item.material_id) {
          const mat = await get<{ part_number: string; sku: string }>(
            "SELECT COALESCE(part_number, '') AS part_number, COALESCE(sku, '') AS sku FROM materials WHERE id = ?",
            [item.material_id],
          );
          const mpn = mat?.part_number || mat?.sku;
          if (mpn && !desc.includes(mpn)) desc = `${desc} (${mpn})`;
        }

        const matchedUsed = item.material_id
          ? rawUsedJobMats.find((um) => {
              if (um.material_id !== item.material_id) return false;
              const byLog = alreadyBilledOnJob?.byLogId.get(um.id);
              if (byLog && byLog.status !== "draft") return false;
              const byPart = alreadyBilledOnJob?.byPartId.get(um.material_id);
              if (byPart && byPart.primary.status !== "draft" && byPart.total_qty >= Number(um.quantity || 0) - 0.001) {
                return false;
              }
              return true;
            })
          : undefined;
        if (matchedUsed && item.material_id) {
          matchedUsedMaterialIds.add(item.material_id);
        }

        const sourceType = matchedUsed
          ? "used_part"
          : item.pricebook_item_id
            ? "flat_rate"
            : "quote_line";
        const isLockedUsedPart = matchedUsed ? 1 : 0;
        const lineTotal = Math.round(Number(item.quantity || 1) * Number(item.unit_price || 0) * 100) / 100;

        await run(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total,
              source_type, source_part_id, source_part_log_id, source_quote_id, is_locked_used_part, is_taxable)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            inv!.id,
            desc,
            Number(item.quantity || 1),
            Number(item.unit_price || 0),
            lineTotal,
            sourceType,
            item.material_id ?? null,
            matchedUsed?.id ?? null,
            quote.id,
            isLockedUsedPart,
            Number(item.taxable ?? 1) ? 1 : 0,
          ],
        );
      }
    } else {
      // Option had no individual sub-items: preserve exact option name & subtotal (NEVER "Standard Service")
      const fallbackAmount = Math.round(Number(opt.subtotal || opt.total || 0) * 100) / 100;
      await run(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total, source_type, source_quote_id, is_locked_used_part, is_taxable)
         VALUES (?, ?, 1, ?, ?, 'quote_line', ?, 0, 1)`,
        [inv!.id, optionTitle, fallbackAmount, fallbackAmount, quote.id],
      );
    }

    // Append any already-used parts on the job that were NOT already included in the quote option or another active invoice
    for (const um of usedJobMats) {
      if (matchedUsedMaterialIds.has(um.material_id)) continue;
      const unitPrice =
        Number(um.retail_price_snapshot || 0) > 0
          ? Number(um.retail_price_snapshot)
          : Number(um.material_retail_price || 0) > 0
            ? Number(um.material_retail_price)
            : Number(um.unit_cost || 0);
      const lineTotal = Math.round(Number(um.quantity || 1) * unitPrice * 100) / 100;
      const desc =
        um.part_number && !um.material_name.includes(um.part_number)
          ? `${um.material_name} (${um.part_number})`
          : um.material_name;
      await run(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total,
            source_type, source_part_id, source_part_log_id, is_locked_used_part, is_taxable)
         VALUES (?, ?, ?, ?, ?, 'used_part', ?, ?, 1, 1)`,
        [inv!.id, desc, um.quantity, unitPrice, lineTotal, um.material_id, um.id],
      );
    }

    await recalculateInvoiceTotals(inv!.id);

    await run(
      "UPDATE quotes SET status = 'converted', approved_option_id = ?, converted_invoice_id = ?, approved_at = COALESCE(NULLIF(approved_at,''), datetime('now')), approved_by = COALESCE(NULLIF(approved_by,''), ?), updated_at = datetime('now') WHERE id = ?",
      [chosenOptionId, inv!.id, actor.actorName || "Staff", id],
    );

    return c.json({ ok: true, target: "invoice", invoice_id: inv!.id, identifier: inv!.identifier }, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/quotes/{id}",
    request: { params: IdParam },
    responses: { 200: { description: "Deleted", content: json(OkSchema) } },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, ["action.jobs.delete", "action.quotes.create_send"]);
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const existing = await get<{ id: string; job_id: string | null; converted_job_id: string | null }>(
      "SELECT id, job_id, converted_job_id FROM quotes WHERE id = ?",
      [id],
    );
    if (existing && !(await canFieldSessionAccessQuote(session, existing))) {
      return c.json({ error: "Access denied: this quote is not assigned to your field schedule." }, 403) as never;
    }
    await run("DELETE FROM quotes WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 4. ZERO-LOGIN CUSTOMER PORTAL & WEBHOOK SETTINGS
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/portal/tokens",
    request: {
      body: {
        content: json(
          z.object({
            customer_id: z.string().uuid(),
            job_id: z.string().uuid().nullable().optional(),
          }),
        ),
      },
    },
    responses: { 201: { description: "Portal link generated", content: json(z.any()) } },
  }),
  async (c) => {
    const { customer_id, job_id } = c.req.valid("json");
    const cust = await get<{ id: string }>(
      "SELECT id FROM customers WHERE id = ?",
      [customer_id],
    );
    if (!cust) return c.json({ error: "Customer not found." }, 404) as never;
    const token = await getOrCreatePortalToken(customer_id, job_id ?? null);
    return c.json({ token, portal_url: `/portal/${token}` }, 201);
  },
);

fsmSuiteApp.get("/api/portal/:token", async (c) => {
  const token = c.req.param("token");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
    return c.json({ error: "Invalid portal link" }, 400);
  }
  const link = await get<{ customer_id: string; job_id: string | null; revoked: number; expires_at: string }>(
    "SELECT customer_id, job_id, revoked, expires_at FROM portal_tokens WHERE token = ?",
    [token],
  );
  if (!link || link.revoked) return c.json({ error: "This customer link is no longer active." }, 404);
  if (link.expires_at && Date.parse(link.expires_at) < Date.now()) {
    return c.json({ error: "This customer link has expired." }, 410);
  }

  const customer = await get<{ id: string; name: string; address: string; city: string; state: string; zip: string }>(
    "SELECT id, name, address, city, state, zip FROM customers WHERE id = ?",
    [link.customer_id],
  );
  if (!customer) return c.json({ error: "Customer not found" }, 404);

  await ensureServiceReportSchema();
  await ensureCustomizationSchema();

  const jobs = await query<Record<string, unknown>>(
    `SELECT j.id, j.identifier, j.status, j.scheduled_date, j.scheduled_time, j.duration, j.address,
       j.en_route_at, j.started_at, j.completed_at, j.drive_minutes, j.notes, j.completion_notes,
       COALESCE(j.custom_fields, '{}') AS custom_fields_json,
       COALESCE(j.service_report_published, 0) AS service_report_published,
       j.service_report_published_at, j.service_report_sent_at,
       t.name AS technician_name, st.name AS service_type_name,
       a.name AS asset_name, a.serial_number AS asset_serial_number,
       a.manufacturer AS asset_manufacturer, a.model AS asset_model
     FROM jobs j
     LEFT JOIN technicians t ON t.id = j.technician_id
     LEFT JOIN service_types st ON st.id = j.service_type_id
     LEFT JOIN assets a ON a.id = j.asset_id
     WHERE j.customer_id = ?
     ORDER BY CASE WHEN j.id = ? THEN 0 ELSE 1 END, j.scheduled_date DESC, j.scheduled_time ASC
     LIMIT 12`,
    [link.customer_id, link.job_id || ""],
  );

  // Customer-visible custom field definitions (show_on_portal_pdf = 1 only; unchecked stay internal-only)
  const portalFieldDefs = await query<{ field_key: string; label: string; field_type: string }>(
    `SELECT field_key, display_label AS label, field_type
     FROM custom_field_definitions
     WHERE entity_type = 'job' AND is_active = 1 AND COALESCE(show_on_portal_pdf, 0) = 1
     ORDER BY sort_order ASC, display_label ASC`,
  ).catch(() => [] as Array<{ field_key: string; label: string; field_type: string }>);

  const jobsWithSignatures = [];
  for (const jobRow of jobs) {
    const reportPublished = Number(jobRow.service_report_published || 0) === 1;
    const sig = await get<{ signer_name: string; signature_data: string; signed_at: string }>(
      "SELECT signer_name, signature_data, signed_at FROM job_signatures WHERE job_id = ?",
      [jobRow.id],
    );
    let checklist: Record<string, unknown>[] = [];
    let jobMaterials: Record<string, unknown>[] = [];
    let photos: Array<Record<string, unknown>> = [];

    if (reportPublished) {
      checklist = await query<Record<string, unknown>>(
        "SELECT id, label, checked, sort_order FROM job_checklist WHERE job_id = ? ORDER BY sort_order ASC",
        [jobRow.id],
      );
      jobMaterials = await query<Record<string, unknown>>(
        `SELECT jm.id, jm.quantity, m.name AS material_name, m.unit AS material_unit, COALESCE(m.sku, '') AS material_sku
         FROM job_materials jm LEFT JOIN materials m ON jm.material_id = m.id
         WHERE jm.job_id = ? ORDER BY jm.rowid ASC`,
        [jobRow.id],
      );
      const rawPhotos = await query<Record<string, unknown>>(
        "SELECT id, job_id, category, caption, mime_type, created_at FROM job_photos WHERE job_id = ? ORDER BY created_at DESC",
        [jobRow.id],
      );
      photos = rawPhotos.map((p) => ({ ...p, url: `/api/photos/${p.id}/file` }));
    }

    const parsedCf = parseCustomFieldsJson(String(jobRow.custom_fields_json || "{}"));
    const portalCustomFields: Array<{ field_key: string; label: string; value: string }> = [];
    for (const def of portalFieldDefs) {
      const rawVal = parsedCf[def.field_key];
      if (rawVal === undefined || rawVal === null || rawVal === "") continue;
      const formatted =
        typeof rawVal === "boolean"
          ? rawVal
            ? "Yes"
            : "No"
          : String(rawVal).trim();
      if (formatted) {
        portalCustomFields.push({ field_key: def.field_key, label: def.label, value: formatted });
      }
    }

    const { custom_fields_json: _omitCf, ...safeJobRow } = jobRow;
    jobsWithSignatures.push({
      ...safeJobRow,
      notes: reportPublished ? jobRow.notes : "",
      completion_notes: reportPublished ? jobRow.completion_notes : "",
      service_report_published: reportPublished,
      service_report_pdf_url: reportPublished
        ? `/api/portal/${encodeURIComponent(token)}/jobs/${encodeURIComponent(String(jobRow.id))}/service-report.pdf`
        : null,
      portal_custom_fields: portalCustomFields,
      signature: sig ?? null,
      checklist,
      job_materials: jobMaterials,
      photos,
    });
  }

  const quoteRows = await query<{ id: string }>(
    "SELECT id FROM quotes WHERE customer_id = ? AND status IN ('sent','approved','converted') ORDER BY created_at DESC LIMIT 10",
    [link.customer_id],
  );
  const quotes = [];
  for (const qr of quoteRows) {
    // Strip internal unit costs / margins for customer-facing portal
    const full = await loadQuoteWithOptions(qr.id, true);
    if (full) quotes.push(full);
  }

  const invRows = await query<Record<string, unknown>>(
    `SELECT id, identifier, status, subtotal, tax_rate, tax_amount, total, notes, due_date, paid_date, created_at
     FROM invoices
     WHERE customer_id = ?
       AND status NOT IN ('draft', 'cancelled')
     ORDER BY created_at DESC LIMIT 15`,
    [link.customer_id],
  );
  const todayIso = new Date().toISOString().split("T")[0];
  const invoices = [];
  for (const inv of invRows) {
    const lines = await query<Record<string, unknown>>(
      "SELECT id, description, quantity, unit_price, total, source_type, is_taxable FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC",
      [inv.id],
    );
    const summary = await getInvoicePaymentSummary(
      String(inv.id),
      Number(inv.total || 0),
      String(inv.status || "sent"),
    );
    const dueDateStr = String(inv.due_date || "");
    const effectiveStatus =
      summary.balance_due_cents <= 0 && summary.amount_paid_cents > 0
        ? "paid"
        : summary.amount_paid_cents > 0 && summary.balance_due_cents > 0
          ? "partial"
          : dueDateStr && dueDateStr < todayIso
            ? "overdue"
            : String(inv.status || "sent");
    invoices.push({
      ...inv,
      status: effectiveStatus,
      subtotal_cents: Math.round(Number(inv.subtotal || 0) * 100),
      tax_cents: Math.round(Number(inv.tax_amount || 0) * 100),
      total_cents: Math.max(0, Math.round(Number(inv.total || 0) * 100)),
      ...summary,
      lines,
    });
  }

  const branding = await getWorkspaceSettings();
  const stripeCtx = await getStripeClientContext();
  return c.json(
    {
      stripe_enabled: Boolean(stripeCtx.stripe),
      branding: {
        company_name: branding.company_name,
        company_tagline: branding.company_tagline,
        support_phone: branding.support_phone,
        support_email: branding.support_email,
        company_address: branding.company_address,
        company_timezone: branding.company_timezone,
        company_business_hours: branding.company_business_hours,
        company_license_number: branding.company_license_number,
        company_epa_number: branding.company_epa_number,
        terms_estimate_authorization: branding.terms_estimate_authorization,
        terms_diagnostic_fee: branding.terms_diagnostic_fee,
        terms_invoice_warranty: branding.terms_invoice_warranty,
        currency_symbol: branding.currency_symbol,
        brand_accent_color: branding.brand_accent_color,
        browser_title_suffix: branding.browser_title_suffix,
        logo_light_url: branding.logo_light_url,
        logo_dark_url: branding.logo_dark_url,
        favicon_url: branding.favicon_url,
      },
      customer,
      focus_job_id: link.job_id,
      jobs: jobsWithSignatures,
      quotes,
      invoices,
    },
    200,
  );
});

fsmSuiteApp.post("/api/portal/:token/quotes/:quoteId/approve", async (c) => {
  await ensureBillingPipelineSchema();
  const token = c.req.param("token");
  const quoteId = c.req.param("quoteId");
  const link = await get<{ customer_id: string; revoked: number }>(
    "SELECT customer_id, revoked FROM portal_tokens WHERE token = ?",
    [token],
  );
  if (!link || link.revoked) return c.json({ error: "Invalid portal link" }, 404);

  const body = (await c.req.json().catch(() => ({}))) as { option_id?: string };
  if (!body.option_id) return c.json({ error: "option_id is required" }, 400);

  const quote = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    status: string;
    approved_option_id: string | null;
  }>(
    "SELECT id, identifier, customer_id, status, approved_option_id FROM quotes WHERE id = ? AND customer_id = ?",
    [quoteId, link.customer_id],
  );
  if (!quote || quote.status === "draft") return c.json({ error: "Estimate not found for this customer" }, 404);
  if (quote.status === "approved" || quote.status === "converted" || quote.approved_option_id) {
    return c.json({ error: "This estimate has already been approved and locked." }, 409);
  }

  const opt = await get<{ id: string; tier: string; name: string; total: number }>(
    "SELECT id, tier, name, total FROM quote_options WHERE id = ? AND quote_id = ?",
    [body.option_id, quoteId],
  );
  if (!opt) return c.json({ error: "Option not found" }, 404);

  const cust = await get<{ name: string }>("SELECT name FROM customers WHERE id = ?", [link.customer_id]);
  const approvedBy = cust?.name ? `${cust.name} (Customer Portal)` : "Customer Portal";

  await run(
    "UPDATE quotes SET status = 'approved', approved_option_id = ?, approved_at = datetime('now'), approved_by = ?, updated_at = datetime('now') WHERE id = ?",
    [opt.id, approvedBy, quoteId],
  );

  void emitWebhookEvent("quote.approved", {
    quote_id: quote.id,
    identifier: quote.identifier,
    customer_id: quote.customer_id,
    approved_option_id: opt.id,
    option_tier: opt.tier,
    option_name: opt.name,
    total: opt.total,
    approved_via: "customer_portal",
  });

  return c.json({ ok: true, approved_option_id: opt.id, option_name: opt.name, total: opt.total }, 200);
});

function redactStoredTargetUrl(rawUrl: string): string {
  if (!rawUrl) return "";
  if (rawUrl.endsWith("/••••")) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}/••••`;
  } catch {
    return "Configured endpoint";
  }
}

async function buildWebhookSettingsStatusPayload() {
  const [urlStatus, signingStatus] = await Promise.all([
    getEncryptedSettingStatus("webhook_url", {
      validator: (v) => validateWebhookUrl(v).valid,
      envValue: process.env.WEBHOOK_URL,
    }),
    getEncryptedSettingStatus("webhook_signing_secret", {
      validator: (v) => v.length >= 16,
      envValue: process.env.WEBHOOK_SIGNING_SECRET,
    }),
  ]);

  return {
    hasEnvWebhook: urlStatus.hasEnvFallback,
    hasSavedWebhook: urlStatus.hasStoredRow,
    activeConfigured: urlStatus.isValid || urlStatus.envValid,
    vaultStatus: urlStatus.vaultStatus,
    hasEnvSigningSecret: signingStatus.hasEnvFallback,
    hasSavedSigningSecret: signingStatus.hasStoredRow,
    signingActive: signingStatus.isValid || signingStatus.envValid,
    signingSecretStatus: signingStatus.vaultStatus,
  };
}

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/settings/webhooks",
    responses: {
      200: { description: "Webhook configuration status & recent deliveries (write-only, Admin only)", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const [statusPayload, deliveries] = await Promise.all([
      buildWebhookSettingsStatusPayload(),
      query<Record<string, unknown>>(
        "SELECT id, event_type, target_url, status, response_code, error_message, created_at FROM webhook_deliveries ORDER BY created_at DESC LIMIT 20",
      ),
    ]);
    return c.json(
      {
        ...statusPayload,
        deliveries: deliveries.map((d) => ({
          ...d,
          target_url: redactStoredTargetUrl(String(d.target_url || "")),
        })),
      },
      200,
    );
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/settings/webhooks",
    request: {
      body: {
        content: json(
          z.object({
            webhook_url: z.string().trim().max(500).optional(),
            clear_webhook: z.boolean().optional(),
            signing_secret: z.string().trim().max(256).optional(),
            generate_signing_secret: z.boolean().optional(),
            clear_signing_secret: z.boolean().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Updated encrypted webhook URL or signing secret", content: json(z.any()) },
      400: { description: "Invalid webhook URL or signing secret", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const {
      webhook_url,
      clear_webhook,
      signing_secret,
      generate_signing_secret,
      clear_signing_secret,
    } = c.req.valid("json");

    if (clear_webhook) {
      await deleteAppSetting("webhook_url");
    } else if (webhook_url !== undefined) {
      if (webhook_url) {
        const check = validateWebhookUrl(webhook_url);
        if (!check.valid) return c.json({ error: check.reason || "Invalid webhook URL" }, 400);
        await setEncryptedAppSetting("webhook_url", check.normalized!);
      } else {
        await deleteAppSetting("webhook_url");
      }
    }

    let generatedSigningSecret: string | undefined;
    if (clear_signing_secret) {
      await deleteAppSetting("webhook_signing_secret");
    } else if (generate_signing_secret) {
      generatedSigningSecret = `whsec_${randomBytes(24).toString("hex")}`;
      await setEncryptedAppSetting("webhook_signing_secret", generatedSigningSecret);
    } else if (signing_secret !== undefined) {
      if (signing_secret) {
        if (signing_secret.length < 16) {
          return c.json({ error: "Webhook signing secret must be at least 16 characters long." }, 400);
        }
        await setEncryptedAppSetting("webhook_signing_secret", signing_secret);
      } else {
        await deleteAppSetting("webhook_signing_secret");
      }
    }

    const statusPayload = await buildWebhookSettingsStatusPayload();
    return c.json(
      {
        ok: true,
        ...statusPayload,
        ...(generatedSigningSecret ? { generated_signing_secret: generatedSigningSecret } : {}),
      },
      200,
    );
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/settings/webhooks/test",
    responses: {
      200: { description: "Test event delivered", content: json(z.any()) },
      422: { description: "Webhook unconfigured or blocked", content: json(z.any()) },
      502: { description: "Webhook endpoint delivery failed", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const result = await emitWebhookEvent(
      "job.scheduled",
      {
        test: true,
        identifier: "JOB-TEST",
        message: "Test lifecycle webhook from Rikin",
      },
      { maxRetries: 0 },
    );

    if (result.status === "delivered") {
      return c.json(result, 200);
    }
    if (result.status === "logged" || result.status === "blocked") {
      return c.json(
        {
          ...result,
          error: result.error_message || "Webhook endpoint is not configured or was blocked.",
        },
        422,
      );
    }
    return c.json(
      {
        ...result,
        error: result.error_message || "Webhook test delivery failed.",
      },
      502,
    );
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/settings/workspace",
    responses: { 200: { description: "Workspace branding, numbering prefixes, and pricing defaults", content: json(z.any()) } },
  }),
  async (c) => {
    const workspace = await getWorkspaceSettings();
    return c.json(workspace, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/settings/workspace",
    request: {
      body: {
        content: json(
          z.object({
            company_name: z.string().trim().min(1).max(80).optional(),
            company_tagline: z.string().trim().max(120).optional(),
            support_phone: z.string().trim().max(40).optional(),
            support_email: z.string().trim().max(120).optional(),
            company_address: z.string().trim().max(240).optional(),
            company_timezone: z.string().trim().max(80).optional(),
            company_business_hours: z.string().trim().max(160).optional(),
            company_license_number: z.string().trim().max(80).optional(),
            company_epa_number: z.string().trim().max(80).optional(),
            default_tax_rate: z.number().min(0).max(30).optional(),
            credit_before_tax_default: z.boolean().optional(),
            tax_parts_default: z.boolean().optional(),
            tax_labor_default: z.boolean().optional(),
            default_payment_terms_days: z.number().int().min(0).max(365).optional(),
            currency_symbol: z.string().trim().min(1).max(4).optional(),
            job_prefix: z.string().trim().regex(/^[A-Z0-9]{2,8}$/, "Prefix must be 2-8 uppercase alphanumeric chars").optional(),
            invoice_prefix: z.string().trim().regex(/^[A-Z0-9]{2,8}$/, "Prefix must be 2-8 uppercase alphanumeric chars").optional(),
            quote_prefix: z.string().trim().regex(/^[A-Z0-9]{2,8}$/, "Prefix must be 2-8 uppercase alphanumeric chars").optional(),
            job_next_number: z.number().int().min(1).max(9_999_999).optional(),
            invoice_next_number: z.number().int().min(1).max(9_999_999).optional(),
            quote_next_number: z.number().int().min(1).max(9_999_999).optional(),
            terms_estimate_authorization: z.string().trim().max(4000).optional(),
            terms_diagnostic_fee: z.string().trim().max(4000).optional(),
            terms_invoice_warranty: z.string().trim().max(4000).optional(),
            field_photo_compression_enabled: z.boolean().optional(),
            field_gps_tracking_mode: z.enum(["always_on", "clocked_in_only", "en_route_only", "off"]).optional(),
            brand_accent_color: z
              .union([
                z.literal(""),
                z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Accent color must be a valid 6-digit hex color (e.g. #2563EB)"),
              ])
              .optional(),
            browser_title_suffix: z.string().trim().max(80).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Updated workspace customization settings", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");

    // Enforce strictly forward-only starting sequence numbers above highest existing record
    if (
      b.job_next_number !== undefined ||
      b.invoice_next_number !== undefined ||
      b.quote_next_number !== undefined
    ) {
      const stats = await getAllSequenceCounterStats();
      if (b.job_next_number !== undefined && b.job_next_number !== stats.job.next_number) {
        if (b.job_next_number < stats.job.next_number) {
          return c.json(
            {
              error: `Next Job sequence number can only advance forward (highest existing: ${stats.job.highest_existing}, minimum allowed: ${stats.job.next_number}).`,
            },
            400,
          );
        }
      }
      if (b.invoice_next_number !== undefined && b.invoice_next_number !== stats.invoice.next_number) {
        if (b.invoice_next_number < stats.invoice.next_number) {
          return c.json(
            {
              error: `Next Invoice sequence number can only advance forward (highest existing: ${stats.invoice.highest_existing}, minimum allowed: ${stats.invoice.next_number}).`,
            },
            400,
          );
        }
      }
      if (b.quote_next_number !== undefined && b.quote_next_number !== stats.quote.next_number) {
        if (b.quote_next_number < stats.quote.next_number) {
          return c.json(
            {
              error: `Next Quote sequence number can only advance forward (highest existing: ${stats.quote.highest_existing}, minimum allowed: ${stats.quote.next_number}).`,
            },
            400,
          );
        }
      }
    }

    const upsertSetting = async (key: string, val: string) => {
      await run(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
        [key, val],
      );
    };
    const upsertMeta = async (key: string, val: string) => {
      await run(
        "INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, val],
      );
    };

    if (b.company_name !== undefined) await upsertSetting("company_name", b.company_name);
    if (b.company_tagline !== undefined) await upsertSetting("company_tagline", b.company_tagline);
    if (b.support_phone !== undefined) await upsertSetting("support_phone", b.support_phone);
    if (b.support_email !== undefined) await upsertSetting("support_email", b.support_email);
    if (b.company_address !== undefined) await upsertSetting("company_address", b.company_address);
    if (b.company_timezone !== undefined) await upsertSetting("company_timezone", b.company_timezone);
    if (b.company_business_hours !== undefined) await upsertSetting("company_business_hours", b.company_business_hours);
    if (b.company_license_number !== undefined) await upsertSetting("company_license_number", b.company_license_number);
    if (b.company_epa_number !== undefined) await upsertSetting("company_epa_number", b.company_epa_number);
    if (b.default_tax_rate !== undefined) await upsertSetting("default_tax_rate", String(b.default_tax_rate));
    if (b.credit_before_tax_default !== undefined) {
      await upsertSetting("credit_before_tax_default", b.credit_before_tax_default ? "1" : "0");
    }
    if (b.tax_parts_default !== undefined) {
      await upsertSetting("tax_parts_default", b.tax_parts_default ? "1" : "0");
    }
    if (b.tax_labor_default !== undefined) {
      await upsertSetting("tax_labor_default", b.tax_labor_default ? "1" : "0");
    }
    if (b.default_payment_terms_days !== undefined) {
      await upsertSetting("default_payment_terms_days", String(b.default_payment_terms_days));
    }
    if (b.currency_symbol !== undefined) await upsertSetting("currency_symbol", b.currency_symbol);
    if (b.terms_estimate_authorization !== undefined) {
      await upsertSetting("terms_estimate_authorization", b.terms_estimate_authorization);
    }
    if (b.terms_diagnostic_fee !== undefined) {
      await upsertSetting("terms_diagnostic_fee", b.terms_diagnostic_fee);
    }
    if (b.terms_invoice_warranty !== undefined) {
      await upsertSetting("terms_invoice_warranty", b.terms_invoice_warranty);
    }
    if (b.field_photo_compression_enabled !== undefined) {
      await upsertSetting("field_photo_compression_enabled", b.field_photo_compression_enabled ? "1" : "0");
    }
    if (b.field_gps_tracking_mode !== undefined) {
      await upsertSetting("field_gps_tracking_mode", b.field_gps_tracking_mode);
    }
    if (b.brand_accent_color !== undefined) await upsertSetting("brand_accent_color", b.brand_accent_color.toLowerCase());
    if (b.browser_title_suffix !== undefined) await upsertSetting("browser_title_suffix", b.browser_title_suffix);
    if (b.job_prefix !== undefined) await upsertMeta("identifier_prefix", b.job_prefix);
    if (b.invoice_prefix !== undefined) await upsertMeta("invoice_prefix", b.invoice_prefix);
    if (b.quote_prefix !== undefined) await upsertMeta("quote_prefix", b.quote_prefix);
    if (b.job_next_number !== undefined) await upsertMeta("job_counter", String(b.job_next_number - 1));
    if (b.invoice_next_number !== undefined) await upsertMeta("invoice_counter", String(b.invoice_next_number - 1));
    if (b.quote_next_number !== undefined) await upsertMeta("quote_counter", String(b.quote_next_number - 1));

    const workspace = await getWorkspaceSettings();
    return c.json(workspace, 200);
  },
);

// ── Multi-Zone Tax Rates CRUD ──────────────────────────────────────

fsmSuiteApp.get("/api/settings/tax-zones", async (c) => {
  const zones = await listTaxZones(false);
  return c.json({ tax_zones: zones }, 200);
});

fsmSuiteApp.post("/api/settings/tax-zones", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;
  const parsed = z
    .object({
      name: z.string().trim().min(1, "Zone name is required").max(80),
      rate_percent: z.number().min(0).max(30),
      is_default: z.boolean().optional(),
    })
    .safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues.map((i) => i.message).join("; ") }, 400);
  }
  const { name, rate_percent, is_default } = parsed.data;
  if (is_default) {
    await run("UPDATE tax_zones SET is_default = 0");
    await run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('default_tax_rate', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
      [String(rate_percent)],
    );
  }
  const created = await get<{ id: string }>(
    "INSERT INTO tax_zones (name, rate_percent, is_default, active) VALUES (?, ?, ?, 1) RETURNING id",
    [name, rate_percent, is_default ? 1 : 0],
  );
  const zones = await listTaxZones(false);
  return c.json({ id: created?.id, tax_zones: zones }, 201);
});

fsmSuiteApp.put("/api/settings/tax-zones/:id", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;
  const id = c.req.param("id");
  const existing = await get<{ id: string }>("SELECT id FROM tax_zones WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Tax zone not found" }, 404);
  const parsed = z
    .object({
      name: z.string().trim().min(1).max(80).optional(),
      rate_percent: z.number().min(0).max(30).optional(),
      is_default: z.boolean().optional(),
    })
    .safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues.map((i) => i.message).join("; ") }, 400);
  }
  const { name, rate_percent, is_default } = parsed.data;
  if (is_default) {
    await run("UPDATE tax_zones SET is_default = 0 WHERE id != ?", [id]);
  }
  await run(
    `UPDATE tax_zones
     SET name = COALESCE(?, name),
         rate_percent = COALESCE(?, rate_percent),
         is_default = COALESCE(?, is_default),
         updated_at = datetime('now')
     WHERE id = ?`,
    [name ?? null, rate_percent ?? null, is_default === undefined ? null : is_default ? 1 : 0, id],
  );
  if (is_default && rate_percent !== undefined) {
    await run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('default_tax_rate', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
      [String(rate_percent)],
    );
  }
  const zones = await listTaxZones(false);
  return c.json({ tax_zones: zones }, 200);
});

fsmSuiteApp.delete("/api/settings/tax-zones/:id", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;
  const id = c.req.param("id");
  await run("DELETE FROM tax_zones WHERE id = ?", [id]);
  const zones = await listTaxZones(false);
  return c.json({ ok: true, tax_zones: zones }, 200);
});

// ════════════════════════════════════════════════════════════════════
// 5. MULTI-LOCATION INVENTORY & PARTS ORDER QUEUE
// ════════════════════════════════════════════════════════════════════

interface LocationDependencies {
  stock_sku_count: number;
  stock_total_qty: number;
  active_unit_count: number;
  open_parts_orders: number;
  open_parts_boxes: number;
  open_purchase_orders: number;
  open_jobs: number;
  linked_van_count: number;
  linked_technician_count: number;
  assigned_technician_id: string | null;
  assigned_technician_name: string | null;
  can_hard_delete: boolean;
}

async function tableExistsInSqlite(tableName: string): Promise<boolean> {
  const row = await get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    [tableName],
  );
  return Boolean(row?.name);
}

async function computeLocationDependencies(locationId: string): Promise<LocationDependencies | null> {
  const loc = await get<{
    id: string;
    name: string;
    type: string;
    technician_id: string | null;
    technician_name: string | null;
  }>(
    `SELECT l.id, l.name, l.type, l.technician_id, t.name AS technician_name
     FROM locations l
     LEFT JOIN technicians t ON t.id = l.technician_id
     WHERE l.id = ?`,
    [locationId],
  );
  if (!loc) return null;

  const stockAgg = await get<{ sku_cnt: number; total_qty: number }>(
    "SELECT COUNT(*) AS sku_cnt, COALESCE(SUM(quantity), 0) AS total_qty FROM location_stock WHERE location_id = ? AND quantity > 0",
    [locationId],
  );

  const hasPartUnits = await tableExistsInSqlite("part_units");
  const activeUnits = hasPartUnits
    ? await get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM part_units
         WHERE location_id = ?
           AND status IN ('in_stock','with_tech','awaiting_return','rma_pending','rma_returned')`,
        [locationId],
      )
    : { cnt: 0 };

  const openPartsOrders = await get<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM parts_orders WHERE destination_location_id = ? AND status IN ('requested','ordered')",
    [locationId],
  );

  const hasPartsBoxes = await tableExistsInSqlite("parts_boxes");
  const openPartsBoxes = hasPartsBoxes
    ? await get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM parts_boxes WHERE source_location_id = ? AND status NOT IN ('returned','closed')",
        [locationId],
      )
    : { cnt: 0 };

  const openPurchaseOrders = await get<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM purchase_orders WHERE destination_location_id = ? AND status NOT IN ('received','cancelled')",
    [locationId],
  );

  let linkedVanCount = 0;
  let linkedTechCount = 0;
  let openJobsCount = 0;

  if (loc.type === "warehouse") {
    const vansAgg = await get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM locations WHERE type = 'van' AND active = 1 AND warehouse_id = ?",
      [locationId],
    );
    linkedVanCount = Number(vansAgg?.cnt || 0);

    const techsAgg = await get<{ cnt: number }>(
      `SELECT COUNT(DISTINCT tech_id) AS cnt FROM (
         SELECT id AS tech_id FROM technicians WHERE active = 1 AND warehouse_id = ?
         UNION
         SELECT l.technician_id AS tech_id
         FROM locations l
         JOIN technicians t ON t.id = l.technician_id
         WHERE l.type = 'van' AND l.active = 1 AND l.warehouse_id = ? AND l.technician_id IS NOT NULL AND t.active = 1
       )`,
      [locationId, locationId],
    );
    linkedTechCount = Number(techsAgg?.cnt || 0);

    if (hasPartsBoxes) {
      const boxJobs = await get<{ cnt: number }>(
        `SELECT COUNT(DISTINCT b.job_id) AS cnt
         FROM parts_boxes b
         JOIN jobs j ON j.id = b.job_id
         WHERE b.source_location_id = ?
           AND b.status NOT IN ('returned','closed')
           AND j.status IN ('scheduled','confirmed','en_route','in_progress')`,
        [locationId],
      );
      openJobsCount = Number(boxJobs?.cnt || 0);
    }
  } else {
    if (loc.technician_id) {
      linkedTechCount = 1;
      const techJobs = await get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM jobs
         WHERE technician_id = ?
           AND status IN ('scheduled','confirmed','en_route','in_progress')`,
        [loc.technician_id],
      );
      openJobsCount = Number(techJobs?.cnt || 0);
    }
    if (hasPartsBoxes) {
      const boxJobs = await get<{ cnt: number }>(
        `SELECT COUNT(DISTINCT b.job_id) AS cnt
         FROM parts_boxes b
         JOIN jobs j ON j.id = b.job_id
         WHERE b.source_location_id = ?
           AND b.status NOT IN ('returned','closed')
           AND j.status IN ('scheduled','confirmed','en_route','in_progress')`,
        [locationId],
      );
      openJobsCount += Number(boxJobs?.cnt || 0);
    }
  }

  const stockSkuCount = Number(stockAgg?.sku_cnt || 0);
  const stockTotalQty = Number(stockAgg?.total_qty || 0);
  const activeUnitCount = Number(activeUnits?.cnt || 0);
  const openOrdersCount = Number(openPartsOrders?.cnt || 0);
  const openBoxesCount = Number(openPartsBoxes?.cnt || 0);
  const openPoCount = Number(openPurchaseOrders?.cnt || 0);

  const canHardDelete =
    stockSkuCount === 0 &&
    stockTotalQty <= 0 &&
    activeUnitCount === 0 &&
    openOrdersCount === 0 &&
    openBoxesCount === 0 &&
    openPoCount === 0 &&
    openJobsCount === 0 &&
    linkedVanCount === 0 &&
    linkedTechCount === 0 &&
    !loc.technician_id;

  return {
    stock_sku_count: stockSkuCount,
    stock_total_qty: stockTotalQty,
    active_unit_count: activeUnitCount,
    open_parts_orders: openOrdersCount,
    open_parts_boxes: openBoxesCount,
    open_purchase_orders: openPoCount,
    open_jobs: openJobsCount,
    linked_van_count: linkedVanCount,
    linked_technician_count: linkedTechCount,
    assigned_technician_id: loc.technician_id,
    assigned_technician_name: loc.technician_name || null,
    can_hard_delete: canHardDelete,
  };
}

function buildDependencyBlockMessage(name: string, type: string, deps: LocationDependencies): string {
  const reasons: string[] = [];
  if (deps.stock_total_qty > 0) {
    reasons.push(`${deps.stock_total_qty} part${deps.stock_total_qty === 1 ? "" : "s"} in stock across ${deps.stock_sku_count} SKU${deps.stock_sku_count === 1 ? "" : "s"}`);
  }
  if (deps.active_unit_count > 0) {
    reasons.push(`${deps.active_unit_count} active serialized unit${deps.active_unit_count === 1 ? "" : "s"}`);
  }
  if (deps.linked_van_count > 0) {
    reasons.push(`${deps.linked_van_count} active linked van${deps.linked_van_count === 1 ? "" : "s"}`);
  }
  if (type === "van" && deps.assigned_technician_name) {
    reasons.push(`assigned technician ${deps.assigned_technician_name}`);
  } else if (deps.linked_technician_count > 0) {
    reasons.push(`${deps.linked_technician_count} linked technician${deps.linked_technician_count === 1 ? "" : "s"}`);
  }
  if (deps.open_jobs > 0) {
    reasons.push(`${deps.open_jobs} open job${deps.open_jobs === 1 ? "" : "s"}`);
  }
  if (deps.open_parts_boxes > 0) {
    reasons.push(`${deps.open_parts_boxes} active parts box${deps.open_parts_boxes === 1 ? "" : "es"}`);
  }
  if (deps.open_parts_orders > 0) {
    reasons.push(`${deps.open_parts_orders} open parts order${deps.open_parts_orders === 1 ? "" : "s"}`);
  }
  if (deps.open_purchase_orders > 0) {
    reasons.push(`${deps.open_purchase_orders} open purchase order${deps.open_purchase_orders === 1 ? "" : "s"}`);
  }
  const detail = reasons.length > 0 ? reasons.join(", ") : "linked operational records";
  return `Cannot permanently delete ${name} because it still has ${detail}. Reassign or clear those items first, or archive it instead.`;
}

async function listEnrichedLocations(includeInactive: boolean): Promise<Array<Record<string, unknown>>> {
  const rows = await query<{
    id: string;
    name: string;
    type: string;
    technician_id: string | null;
    warehouse_id: string | null;
    address: string;
    notes: string;
    active: number;
    created_at: string;
    technician_name: string | null;
    technician_color: string | null;
    warehouse_name: string | null;
    warehouse_address: string | null;
  }>(
    `SELECT l.id, l.name, l.type, l.technician_id, l.warehouse_id,
       COALESCE(l.address, '') AS address, COALESCE(l.notes, '') AS notes,
       l.active, l.created_at,
       t.name AS technician_name, t.color AS technician_color,
       wh.name AS warehouse_name, COALESCE(wh.address, '') AS warehouse_address
     FROM locations l
     LEFT JOIN technicians t ON t.id = l.technician_id
     LEFT JOIN locations wh ON wh.id = l.warehouse_id
     ${includeInactive ? "" : "WHERE l.active = 1"}
     ORDER BY CASE WHEN l.type = 'warehouse' THEN 0 ELSE 1 END, l.active DESC, l.name ASC`,
  );

  // Stock aggregates by location
  const stockAggRows = await query<{ location_id: string; sku_cnt: number; total_qty: number }>(
    `SELECT location_id, COUNT(*) AS sku_cnt, COALESCE(SUM(quantity), 0) AS total_qty
     FROM location_stock
     WHERE quantity > 0
     GROUP BY location_id`,
  );
  const stockMap = new Map(
    stockAggRows.map((r) => [r.location_id, { sku_cnt: Number(r.sku_cnt || 0), total_qty: Number(r.total_qty || 0) }]),
  );

  const hasPartUnits = await tableExistsInSqlite("part_units");
  const unitAggRows = hasPartUnits
    ? await query<{ location_id: string; cnt: number }>(
        `SELECT location_id, COUNT(*) AS cnt
         FROM part_units
         WHERE location_id IS NOT NULL
           AND status IN ('in_stock','with_tech','awaiting_return','rma_pending','rma_returned')
         GROUP BY location_id`,
      )
    : [];
  const unitMap = new Map(unitAggRows.map((r) => [r.location_id, Number(r.cnt || 0)]));

  // Active vans grouped by warehouse_id
  const activeVans = await query<{
    id: string;
    name: string;
    warehouse_id: string | null;
    technician_id: string | null;
    technician_name: string | null;
    technician_color: string | null;
  }>(
    `SELECT l.id, l.name, l.warehouse_id, l.technician_id, t.name AS technician_name, t.color AS technician_color
     FROM locations l
     LEFT JOIN technicians t ON t.id = l.technician_id
     WHERE l.type = 'van' AND l.active = 1
     ORDER BY l.name ASC`,
  );
  const vansByWarehouse = new Map<string, Array<{ id: string; name: string; technician_id: string | null; technician_name: string | null }>>();
  for (const v of activeVans) {
    if (!v.warehouse_id) continue;
    const list = vansByWarehouse.get(v.warehouse_id) || [];
    list.push({
      id: v.id,
      name: v.name,
      technician_id: v.technician_id,
      technician_name: v.technician_name || null,
    });
    vansByWarehouse.set(v.warehouse_id, list);
  }

  // Technicians grouped by resolved home warehouse (van's warehouse_id OR direct technicians.warehouse_id)
  const techsForWarehouses = await query<{
    id: string;
    name: string;
    color: string;
    active: number;
    direct_wh_id: string | null;
    van_id: string | null;
    van_name: string | null;
    van_wh_id: string | null;
  }>(
    `SELECT t.id, t.name, t.color, t.active, t.warehouse_id AS direct_wh_id,
       v.id AS van_id, v.name AS van_name, v.warehouse_id AS van_wh_id
     FROM technicians t
     LEFT JOIN locations v ON v.technician_id = t.id AND v.type = 'van' AND v.active = 1
     WHERE t.active = 1
     ORDER BY t.name ASC`,
  );
  const techsByWarehouse = new Map<
    string,
    Array<{ id: string; name: string; color: string; van_id: string | null; van_name: string | null; source: "van" | "direct" }>
  >();
  for (const tech of techsForWarehouses) {
    const resolvedWhId = tech.van_wh_id || tech.direct_wh_id;
    if (!resolvedWhId) continue;
    const list = techsByWarehouse.get(resolvedWhId) || [];
    if (!list.some((item) => item.id === tech.id)) {
      list.push({
        id: tech.id,
        name: tech.name,
        color: tech.color,
        van_id: tech.van_id,
        van_name: tech.van_name,
        source: tech.van_wh_id ? "van" : "direct",
      });
      techsByWarehouse.set(resolvedWhId, list);
    }
  }

  const enriched: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    const st = stockMap.get(r.id) || { sku_cnt: 0, total_qty: 0 };
    const linkedVans = r.type === "warehouse" ? vansByWarehouse.get(r.id) || [] : [];
    const linkedTechs = r.type === "warehouse" ? techsByWarehouse.get(r.id) || [] : [];
    const deps = await computeLocationDependencies(r.id);
    enriched.push({
      ...r,
      assigned_technician_id: r.technician_id,
      stock_sku_count: st.sku_cnt,
      stock_total_qty: st.total_qty,
      active_unit_count: unitMap.get(r.id) || 0,
      linked_vans: linkedVans,
      van_count: linkedVans.length,
      linked_technicians: linkedTechs,
      technician_count: linkedTechs.length,
      dependencies: deps,
    });
  }
  return enriched;
}

async function getEnrichedLocationById(id: string): Promise<Record<string, unknown> | null> {
  const all = await listEnrichedLocations(true);
  return all.find((l) => l.id === id) || null;
}

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/inventory/locations",
    request: {
      query: z.object({
        include_inactive: z.string().optional(),
      }),
    },
    responses: { 200: { description: "Warehouses and technician vans", content: json(z.any()) } },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const includeInactive = q.include_inactive === "1" || q.include_inactive === "true";
    const locations = await listEnrichedLocations(includeInactive);
    return c.json({ locations }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/inventory/locations",
    request: {
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(1).max(80),
            type: z.enum(["warehouse", "van"]),
            technician_id: z.string().uuid().nullable().optional(),
            assigned_technician_id: z.string().uuid().nullable().optional(),
            warehouse_id: z.string().uuid().nullable().optional(),
            address: z.string().trim().max(240).optional(),
            notes: z.string().trim().max(240).optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Location created", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const b = c.req.valid("json");
    const requiredPerm = b.type === "van" ? "action.fleet.manage_vans" : "action.fleet.manage_warehouses";
    const { errorResponse } = await checkPermission(c, requiredPerm);
    if (errorResponse) return errorResponse as never;

    const techId = b.type === "van" ? (b.technician_id ?? b.assigned_technician_id ?? null) : null;
    const warehouseId = b.type === "van" ? (b.warehouse_id ?? null) : null;
    const address = b.type === "warehouse" ? (b.address ?? "").trim() : "";

    if (warehouseId) {
      const wh = await get<{ id: string; type: string }>(
        "SELECT id, type FROM locations WHERE id = ?",
        [warehouseId],
      );
      if (!wh || wh.type !== "warehouse") {
        return c.json({ error: "Selected home warehouse was not found." }, 400);
      }
    }

    if (techId) {
      const tech = await get<{ id: string }>("SELECT id FROM technicians WHERE id = ?", [techId]);
      if (!tech) {
        return c.json({ error: "Selected technician was not found." }, 400);
      }
      // Enforce 1 active van per technician (auto-reassign on swap)
      await run(
        "UPDATE locations SET technician_id = NULL WHERE type = 'van' AND active = 1 AND technician_id = ?",
        [techId],
      );
    }

    const created = await get<{ id: string }>(
      `INSERT INTO locations (name, type, technician_id, warehouse_id, address, notes, active)
       VALUES (?, ?, ?, ?, ?, ?, 1) RETURNING id`,
      [b.name, b.type, techId, warehouseId, address, b.notes || ""],
    );

    const mutationId = c.req.header("X-Mutation-Id") || null;
    if (created?.id) {
      void emitRealtimeEvent({ type: "inventory.updated", id: created.id, actor_mutation_id: mutationId });
      void emitRealtimeEvent({ type: "technician.updated", id: techId || created.id, actor_mutation_id: mutationId });
    }
    const enriched = created?.id ? await getEnrichedLocationById(created.id) : null;
    return c.json(enriched || created!, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/inventory/locations/{id}",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(1).max(80).optional(),
            technician_id: z.string().uuid().nullable().optional(),
            assigned_technician_id: z.string().uuid().nullable().optional(),
            warehouse_id: z.string().uuid().nullable().optional(),
            address: z.string().trim().max(240).optional(),
            notes: z.string().trim().max(240).optional(),
            active: z.union([z.number().int().min(0).max(1), z.boolean()]).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Location updated", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
      404: { description: "Location not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const preCheck = await checkPermission(c, [
      "action.fleet.manage_vans",
      "action.fleet.manage_warehouses",
    ]);
    if (preCheck.errorResponse) return preCheck.errorResponse as never;
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");

    const existing = await get<{
      id: string;
      name: string;
      type: string;
      technician_id: string | null;
      warehouse_id: string | null;
      address: string;
      notes: string;
      active: number;
    }>("SELECT * FROM locations WHERE id = ?", [id]);
    if (!existing) return c.json({ error: "Location not found" }, 404);

    const exactPerm = existing.type === "van" ? "action.fleet.manage_vans" : "action.fleet.manage_warehouses";
    const exactCheck = await checkPermission(c, exactPerm);
    if (exactCheck.errorResponse) return exactCheck.errorResponse as never;

    const nextActive =
      b.active === undefined ? Number(existing.active) : typeof b.active === "boolean" ? (b.active ? 1 : 0) : b.active;

    let nextTechId = existing.technician_id;
    const techFieldProvided = b.technician_id !== undefined || b.assigned_technician_id !== undefined;
    if (existing.type === "van" && techFieldProvided) {
      nextTechId = b.technician_id !== undefined ? b.technician_id : (b.assigned_technician_id ?? null);
    }
    // Archiving a van clears its active technician link so the technician can be assigned a replacement van cleanly
    if (existing.type === "van" && nextActive === 0) {
      nextTechId = null;
    }

    let nextWarehouseId = existing.warehouse_id;
    if (existing.type === "van" && b.warehouse_id !== undefined) {
      nextWarehouseId = b.warehouse_id;
    }

    if (nextWarehouseId) {
      if (nextWarehouseId === id) {
        return c.json({ error: "A location cannot reference itself as its home warehouse." }, 400);
      }
      const wh = await get<{ id: string; type: string }>("SELECT id, type FROM locations WHERE id = ?", [nextWarehouseId]);
      if (!wh || wh.type !== "warehouse") {
        return c.json({ error: "Selected home warehouse was not found." }, 400);
      }
    }

    if (nextTechId) {
      const tech = await get<{ id: string }>("SELECT id FROM technicians WHERE id = ?", [nextTechId]);
      if (!tech) {
        return c.json({ error: "Selected technician was not found." }, 400);
      }
      if (existing.type === "van" && nextActive === 1) {
        // Enforce 1 active van per technician (auto-reassign on swap)
        await run(
          "UPDATE locations SET technician_id = NULL WHERE type = 'van' AND active = 1 AND technician_id = ? AND id != ?",
          [nextTechId, id],
        );
      }
    }

    const nextName = b.name !== undefined ? b.name : existing.name;
    const nextNotes = b.notes !== undefined ? b.notes : existing.notes;
    const nextAddress =
      existing.type === "warehouse" ? (b.address !== undefined ? b.address : existing.address || "") : "";

    await run(
      `UPDATE locations
       SET name = ?, technician_id = ?, warehouse_id = ?, address = ?, notes = ?, active = ?
       WHERE id = ?`,
      [nextName, existing.type === "van" ? nextTechId : null, existing.type === "van" ? nextWarehouseId : null, nextAddress, nextNotes, nextActive, id],
    );

    const mutationId = c.req.header("X-Mutation-Id") || null;
    void emitRealtimeEvent({ type: "inventory.updated", id, actor_mutation_id: mutationId });
    void emitRealtimeEvent({ type: "technician.updated", id: nextTechId || id, actor_mutation_id: mutationId });

    const enriched = await getEnrichedLocationById(id);
    return c.json(enriched || { id }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/inventory/locations/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Location permanently deleted", content: json(OkSchema) },
      404: { description: "Location not found", content: json(ErrorSchema) },
      409: { description: "Location has active stock or linked records", content: json(z.any()) },
    },
  }),
  async (c) => {
    const preCheck = await checkPermission(c, [
      "action.fleet.manage_vans",
      "action.fleet.manage_warehouses",
    ]);
    if (preCheck.errorResponse) return preCheck.errorResponse as never;
    const { id } = c.req.valid("param");

    const loc = await get<{ id: string; name: string; type: string }>(
      "SELECT id, name, type FROM locations WHERE id = ?",
      [id],
    );
    if (!loc) return c.json({ error: "Location not found" }, 404);

    const exactPerm = loc.type === "van" ? "action.fleet.manage_vans" : "action.fleet.manage_warehouses";
    const exactCheck = await checkPermission(c, exactPerm);
    if (exactCheck.errorResponse) return exactCheck.errorResponse as never;

    const deps = await computeLocationDependencies(id);
    if (deps && !deps.can_hard_delete) {
      return c.json(
        {
          error: buildDependencyBlockMessage(loc.name, loc.type, deps),
          code: "LOCATION_HAS_DEPENDENCIES",
          dependencies: deps,
        },
        409,
      );
    }

    await run("DELETE FROM location_stock WHERE location_id = ? AND quantity <= 0", [id]);
    await run("DELETE FROM locations WHERE id = ?", [id]);

    const mutationId = c.req.header("X-Mutation-Id") || null;
    void emitRealtimeEvent({ type: "inventory.updated", id, actor_mutation_id: mutationId });
    void emitRealtimeEvent({ type: "technician.updated", id, actor_mutation_id: mutationId });

    return c.json({ ok: true }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/inventory/stock",
    request: {
      query: z.object({
        location_id: z.string().uuid().optional(),
      }),
    },
    responses: { 200: { description: "Multi-location stock matrix", content: json(z.any()) } },
  }),
  async (c) => {
    await ensureInventoryPricingSchema();
    const session = await resolveAuthSession(c);
    const locations = await query<{
      id: string;
      name: string;
      type: string;
      technician_id: string | null;
      technician_name: string | null;
      warehouse_id: string | null;
      warehouse_name: string | null;
      address: string;
    }>(
      `SELECT l.id, l.name, l.type, l.technician_id, t.name AS technician_name,
         l.warehouse_id, wh.name AS warehouse_name, COALESCE(l.address, '') AS address
       FROM locations l
       LEFT JOIN technicians t ON t.id = l.technician_id
       LEFT JOIN locations wh ON wh.id = l.warehouse_id
       WHERE l.active = 1
       ORDER BY CASE WHEN l.type = 'warehouse' THEN 0 ELSE 1 END, l.name ASC`,
    );
    const materials = await query<{
      id: string;
      part_code: string;
      name: string;
      sku: string;
      part_number: string;
      supplier: string;
      unit: string;
      unit_cost: number;
      list_price: number | null;
      retail_price: number;
      markup_pct: number | null;
      pricing_mode: string | null;
      in_stock: number;
      reorder_point: number;
      custom_fields: string;
    }>(
      `SELECT id, COALESCE(part_code, '') as part_code, name, COALESCE(sku, '') as sku,
         COALESCE(part_number, '') as part_number, COALESCE(supplier, '') as supplier,
         unit, unit_cost, list_price, COALESCE(retail_price, 0) as retail_price, markup_pct,
         COALESCE(pricing_mode, 'msrp') as pricing_mode,
         in_stock, COALESCE(reorder_point, 5) as reorder_point,
         COALESCE(custom_fields, '{}') as custom_fields
       FROM materials ORDER BY name ASC`,
    );
    const stockRows = await query<{ location_id: string; material_id: string; quantity: number }>(
      "SELECT location_id, material_id, quantity FROM location_stock",
    );
    const boxQtyMap = await getUnconfirmedBoxQuantitiesMap();
    const unitSummaryMap = await getPartUnitSummaryMap();
    const tagsMap = await getEntityTagsMap("inventory", materials.map((m) => m.id));

    const stockByMat = new Map<string, Record<string, number>>();
    for (const s of stockRows) {
      const map = stockByMat.get(s.material_id) || {};
      map[s.location_id] = Number(s.quantity || 0);
      stockByMat.set(s.material_id, map);
    }

    const assignedLocation =
      session?.technicianId
        ? locations.find((l) => l.technician_id === session.technicianId) || null
        : null;

    const items = materials.map((m) => {
      const byLocation = stockByMat.get(m.id) || {};
      const locSum = Object.values(byLocation).reduce((a, b) => a + b, 0);
      const totalStock = Object.keys(byLocation).length > 0 ? locSum : Number(m.in_stock || 0);
      const boxSummary = boxQtyMap.get(m.id);
      const unitSummary = unitSummaryMap.get(m.id);
      const rawRetail = Number(m.retail_price || 0);
      const rawCost = Number(m.unit_cost || 0);
      const pricingMode = normalizePricingMode(m.pricing_mode);
      const listPrice = sanitizeNullablePositivePrice(m.list_price);
      const effectiveRetail = rawRetail > 0 ? rawRetail : rawCost;
      const needsPricing =
        pricingMode === "msrp" &&
        listPrice === null &&
        (rawRetail <= 0 || Math.abs(rawRetail - rawCost) < 0.005);
      return {
        ...m,
        list_price: listPrice,
        pricing_mode: pricingMode,
        retail_price: effectiveRetail,
        needs_pricing: needsPricing,
        custom_fields: parseCustomFieldsJson(m.custom_fields),
        tags: tagsMap.get(m.id) || [],
        in_stock: totalStock,
        by_location: byLocation,
        low_stock: totalStock <= Number(m.reorder_point ?? 5),
        with_tech_qty: Math.max(
          boxSummary?.with_tech_qty ?? 0,
          (unitSummary?.with_tech_units ?? 0) + (unitSummary?.awaiting_return_units ?? 0),
        ),
        awaiting_return_qty: Math.max(boxSummary?.awaiting_return_qty ?? 0, unitSummary?.awaiting_return_units ?? 0),
        active_box_refs: boxSummary?.active_boxes ?? [],
        total_units: unitSummary?.total_units ?? 0,
        in_transit_units: unitSummary?.in_transit_units ?? 0,
        in_stock_units: unitSummary?.in_stock_units ?? 0,
        rma_open_units: unitSummary?.rma_open_units ?? 0,
        used_units: unitSummary?.used_units ?? 0,
      };
    });

    const allowCosts = await canViewWholesaleCosts(c);
    return c.json(
      {
        locations,
        items: redactWholesaleFields(items, allowCosts),
        assigned_location_id: assignedLocation?.id || null,
      },
      200,
    );
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/inventory/stock",
    request: {
      body: {
        content: json(
          z.object({
            material_id: z.string().uuid(),
            location_id: z.string().uuid(),
            quantity: z.number().min(0),
            transfer_to_location_id: z.string().uuid().optional(),
            transfer_qty: z.number().positive().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Stock updated", content: json(z.any()) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, [
      "action.inventory.receive_mint",
      "action.inventory.scan_use",
    ]);
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");

    // Field-scoped users (or users without inventory receive/mint capability) may only adjust their assigned van
    if (
      session &&
      (isFieldScopedSession(session) ||
        (!session.isSystemAdmin && session.effectivePermissions?.["action.inventory.receive_mint"] !== true))
    ) {
      const loc = await get<{ technician_id: string | null }>("SELECT technician_id FROM locations WHERE id = ?", [b.location_id]);
      if (!loc || !session.technicianId || loc.technician_id !== session.technicianId) {
        return c.json({ error: "You can only adjust stock in your assigned van." }, 403);
      }
    }

    if (b.transfer_to_location_id && b.transfer_qty) {
      const src = await get<{ quantity: number }>(
        "SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?",
        [b.location_id, b.material_id],
      );
      const srcQty = Math.max(0, Number(src?.quantity || 0) - b.transfer_qty);
      const dst = await get<{ quantity: number }>(
        "SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?",
        [b.transfer_to_location_id, b.material_id],
      );
      const dstQty = Number(dst?.quantity || 0) + b.transfer_qty;

      await run(
        "INSERT INTO location_stock (location_id, material_id, quantity, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')",
        [b.location_id, b.material_id, srcQty],
      );
      await run(
        "INSERT INTO location_stock (location_id, material_id, quantity, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')",
        [b.transfer_to_location_id, b.material_id, dstQty],
      );
    } else {
      await run(
        "INSERT INTO location_stock (location_id, material_id, quantity, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')",
        [b.location_id, b.material_id, b.quantity],
      );
    }

    const sumRow = await get<{ total: number }>(
      "SELECT COALESCE(SUM(quantity), 0) AS total FROM location_stock WHERE material_id = ?",
      [b.material_id],
    );
    await run("UPDATE materials SET in_stock = ? WHERE id = ?", [sumRow?.total ?? 0, b.material_id]);
    return c.json({ ok: true, total_in_stock: sumRow?.total ?? 0 }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/parts-orders",
    request: {
      query: z.object({
        status: z.string().optional(),
        watchdog: z.string().optional(),
        overdue_in_transit: z.string().optional(),
        ready_unscheduled: z.string().optional(),
      }),
    },
    responses: { 200: { description: "Parts order queue", content: json(z.any()) } },
  }),
  async (c) => {
    const q = c.req.valid("query");
    let where = "WHERE 1=1";
    const params: unknown[] = [];
    if (q.status && q.status !== "all" && q.status !== "overdue_in_transit" && q.status !== "ready_unscheduled") {
      where += " AND po.status = ?";
      params.push(q.status);
    }
    const allowCosts = await canViewWholesaleCosts(c);
    const [allRows, liveStockMaps, readyUnscheduledJobs] = await Promise.all([
      query<Record<string, unknown>>(
        `SELECT po.*, j.identifier AS job_identifier, j.status AS job_status, j.scheduled_date AS job_date,
           j.technician_id AS job_technician_id,
           COALESCE(ts.system_effect, 'open') AS job_system_effect,
           c.name AS customer_name, t.name AS technician_name, l.name AS destination_location_name,
           m.sku AS material_sku, COALESCE(m.retail_price, 0) AS material_retail_price
         FROM parts_orders po
         JOIN jobs j ON j.id = po.job_id
         LEFT JOIN ticket_statuses ts ON ts.id = j.status_id
         LEFT JOIN customers c ON c.id = j.customer_id
         LEFT JOIN technicians t ON t.id = COALESCE(po.requested_by_technician_id, j.technician_id)
         LEFT JOIN locations l ON l.id = po.destination_location_id
         LEFT JOIN materials m ON m.id = po.material_id
         ${where}
         ORDER BY CASE po.status WHEN 'requested' THEN 0 WHEN 'partially_received' THEN 1 WHEN 'ordered' THEN 2 WHEN 'received' THEN 3 WHEN 'fulfilled_from_stock' THEN 4 ELSE 5 END, po.requested_at DESC`,
        params,
      ),
      getLiveStockAvailabilityByMpn(),
      getReadyUnscheduledJobIds(),
    ]);

    const now = new Date();
    const enriched = allRows.map((o) => {
      const isOverdue = isOverdueInTransitOrder(
        {
          status: String(o.status || ""),
          job_status: String(o.job_status || ""),
          job_system_effect: String(o.job_system_effect || ""),
          eta_date: String(o.eta_date || ""),
          ordered_at: String(o.ordered_at || ""),
          requested_at: String(o.requested_at || ""),
        },
        now,
      );
      const isReadyUnscheduled = readyUnscheduledJobs.has(String(o.job_id));

      let liveStock = null;
      if (o.status === "requested") {
        const normMpn = normalizeMpn(String(o.part_number || ""));
        const normSuperseded = normalizeMpn(String(o.superseded_part_number || ""));
        const matched =
          (normMpn ? liveStockMaps.byNormMpn.get(normMpn) : undefined) ||
          (normSuperseded ? liveStockMaps.byNormMpn.get(normSuperseded) : undefined) ||
          (o.material_id ? liveStockMaps.byMaterialId.get(String(o.material_id)) : undefined);
        liveStock = matched || {
          main_warehouse_qty: 0,
          vans_qty: 0,
          total_available_qty: 0,
          by_location: [],
          matched_material_ids: [],
          available_units: [],
        };
      }

      return {
        ...o,
        overdue_in_transit: isOverdue,
        ready_unscheduled: isReadyUnscheduled,
        live_stock: liveStock,
      };
    });

    const overdueCount = enriched.filter((o) => o.overdue_in_transit).length;
    const readyUnscheduledJobCount = readyUnscheduledJobs.size;

    const filterOverdue =
      q.watchdog === "overdue_in_transit" ||
      q.status === "overdue_in_transit" ||
      q.overdue_in_transit === "1" ||
      q.overdue_in_transit === "true";
    const filterReady =
      q.watchdog === "ready_unscheduled" ||
      q.status === "ready_unscheduled" ||
      q.ready_unscheduled === "1" ||
      q.ready_unscheduled === "true";

    let filtered = enriched;
    if (filterOverdue) {
      filtered = enriched.filter((o) => o.overdue_in_transit);
    } else if (filterReady) {
      filtered = enriched.filter((o) => o.ready_unscheduled && String((o as Record<string, unknown>).status || "") !== "cancelled");
    }

    return c.json(
      {
        orders: redactWholesaleFields(filtered, allowCosts),
        watchdogs: {
          overdue_in_transit_count: overdueCount,
          ready_unscheduled_count: readyUnscheduledJobCount,
          ready_unscheduled_job_ids: Array.from(readyUnscheduledJobs),
        },
      },
      200,
    );
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/parts-orders",
    request: {
      body: {
        content: json(
          z.object({
            job_id: z.string().uuid(),
            material_id: z.string().uuid().nullable().optional(),
            part_name: z.string().trim().min(1).max(160),
            part_number: z.string().trim().max(80).optional(),
            quantity: z.number().positive().default(1),
            supplier: z.string().trim().max(120).optional(),
            notes: z.string().trim().max(500).optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Part requested and job set to Parts Pending", content: json(z.any()) },
      404: { description: "Job not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const b = c.req.valid("json");
    const job = await get<{ id: string; identifier: string; technician_id: string | null }>(
      "SELECT id, identifier, technician_id FROM jobs WHERE id = ?",
      [b.job_id],
    );
    if (!job) return c.json({ error: "Job not found" }, 404);

    let partNumber = b.part_number || "";
    if (b.material_id && !partNumber) {
      const mat = await get<{ part_number: string; sku: string }>(
        "SELECT COALESCE(part_number, '') as part_number, COALESCE(sku, '') as sku FROM materials WHERE id = ?",
        [b.material_id],
      );
      partNumber = mat?.part_number || mat?.sku || "";
    }

    let destLocId: string | null = null;
    if (job.technician_id) {
      const van = await get<{ id: string }>(
        "SELECT id FROM locations WHERE technician_id = ? AND type = 'van' AND active = 1 LIMIT 1",
        [job.technician_id],
      );
      destLocId = van?.id || null;
    }

    const order = await get<Record<string, unknown>>(
      `INSERT INTO parts_orders (job_id, material_id, part_name, part_number, quantity, requested_by_technician_id, destination_location_id, supplier, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [b.job_id, b.material_id ?? null, b.part_name, partNumber, b.quantity, job.technician_id, destLocId, b.supplier || "", b.notes || ""],
    );

    // Automatically place job into Parts Pending and log activity note
    await run("UPDATE jobs SET status = 'parts_pending', updated_at = datetime('now') WHERE id = ?", [b.job_id]);
    await run("INSERT INTO job_notes (job_id, content) VALUES (?, ?)", [
      b.job_id,
      `Parts Pending: requested ${b.quantity}x ${b.part_name}${partNumber ? ` (${partNumber})` : ""}.`,
    ]);

    return c.json({ ok: true, order }, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/parts-orders/{id}",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            status: z.enum(["requested", "ordered", "partially_received", "received", "fulfilled_from_stock", "cancelled"]).optional(),
            supplier: z.string().trim().max(120).optional(),
            notes: z.string().trim().max(500).optional(),
            acknowledge_dispatch: z.boolean().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Part order updated", content: json(z.any()) },
      404: { description: "Parts order not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const existing = await get<Record<string, unknown>>("SELECT * FROM parts_orders WHERE id = ?", [id]);
    if (!existing) return c.json({ error: "Parts order not found" }, 404);

    const nextStatus = b.status ?? (existing.status as string);
    const orderedAt = nextStatus === "ordered" && !existing.ordered_at ? new Date().toISOString() : existing.ordered_at;
    const receivedAt = nextStatus === "received" && !existing.received_at ? new Date().toISOString() : existing.received_at;
    const dispatchNotified =
      b.acknowledge_dispatch ? 0 : nextStatus === "received" && existing.status !== "received" ? 1 : Number(existing.dispatch_notified || 0);

    await run(
      `UPDATE parts_orders
       SET status = ?, supplier = ?, notes = ?, ordered_at = ?, received_at = ?, dispatch_notified = ?
       WHERE id = ?`,
      [nextStatus, b.supplier ?? existing.supplier, b.notes ?? existing.notes, orderedAt, receivedAt, dispatchNotified, id],
    );

    // Cancellation hygiene: void any unreceived In Transit unit slots tied to this request
    let voidedInTransitUnits = 0;
    if (nextStatus === "cancelled" && existing.status !== "cancelled") {
      await ensurePartUnitsSchema();
      const { getRawDatabase } = await import("./db.js");
      voidedInTransitUnits = voidInTransitUnitsForOrderSync(getRawDatabase(), id);
    }

    // On transition to received: restock destination (or warehouse), log job note, notify dispatch
    if (nextStatus === "received" && existing.status !== "received") {
      if (existing.material_id) {
        let locId = existing.destination_location_id as string | null;
        if (!locId) {
          const wh = await get<{ id: string }>("SELECT id FROM locations WHERE type = 'warehouse' ORDER BY created_at ASC LIMIT 1");
          locId = wh?.id || null;
        }
        if (locId) {
          const cur = await get<{ quantity: number }>(
            "SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?",
            [locId, existing.material_id],
          );
          const updatedQty = Number(cur?.quantity || 0) + Number(existing.quantity || 1);
          await run(
            "INSERT INTO location_stock (location_id, material_id, quantity, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')",
            [locId, existing.material_id, updatedQty],
          );
          const sumRow = await get<{ total: number }>(
            "SELECT COALESCE(SUM(quantity), 0) AS total FROM location_stock WHERE material_id = ?",
            [existing.material_id],
          );
          await run("UPDATE materials SET in_stock = ? WHERE id = ?", [sumRow?.total ?? 0, existing.material_id]);
        }
      }

      await run("INSERT INTO job_notes (job_id, content) VALUES (?, ?)", [
        existing.job_id,
        `Part received: ${existing.quantity}x ${existing.part_name}. Ready for dispatch to schedule return visit.`,
      ]);

      void emitWebhookEvent("part.received", {
        parts_order_id: id,
        job_id: existing.job_id,
        part_name: existing.part_name,
        part_number: existing.part_number,
        quantity: existing.quantity,
      });
    }

    return c.json({ ok: true, status: nextStatus, dispatch_notified: dispatchNotified, voided_in_transit_units: voidedInTransitUnits }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 6. RECURRING MAINTENANCE SCHEDULES
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/recurring",
    responses: { 200: { description: "Recurring service schedules", content: json(z.any()) } },
  }),
  async (c) => {
    await generateDueRecurringJobs();
    const schedules = await query<Record<string, unknown>>(
      `SELECT r.*, c.name AS customer_name, a.name AS asset_name, st.name AS service_type_name, t.name AS technician_name
       FROM recurring_schedules r
       LEFT JOIN customers c ON c.id = r.customer_id
       LEFT JOIN assets a ON a.id = r.asset_id
       LEFT JOIN service_types st ON st.id = r.service_type_id
       LEFT JOIN technicians t ON t.id = r.technician_id
       ORDER BY r.active DESC, r.next_due_date ASC`,
    );
    return c.json({ schedules }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/recurring",
    request: {
      body: {
        content: json(
          z.object({
            customer_id: z.string().uuid(),
            asset_id: z.string().uuid().nullable().optional(),
            service_type_id: z.string().uuid().nullable().optional(),
            technician_id: z.string().uuid().nullable().optional(),
            title: z.string().trim().min(1).max(160),
            interval: z.enum(["monthly", "quarterly", "biannual", "annual"]),
            next_due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            lead_days: z.number().int().min(0).max(90).default(14),
            duration: z.number().int().min(15).max(480).default(60),
            price: z.number().min(0).default(0),
            address: z.string().max(300).optional(),
            notes: z.string().max(800).optional(),
          }),
        ),
      },
    },
    responses: { 201: { description: "Schedule created", content: json(z.any()) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.jobs.create_edit");
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");
    let address = b.address || "";
    if (!address) {
      const cust = await get<{ address: string; city: string; state: string; zip: string }>(
        "SELECT address, city, state, zip FROM customers WHERE id = ?",
        [b.customer_id],
      );
      if (cust) address = [cust.address, cust.city, cust.state, cust.zip].filter(Boolean).join(", ");
    }
    const created = await get<Record<string, unknown>>(
      `INSERT INTO recurring_schedules (customer_id, asset_id, service_type_id, technician_id, title, interval, next_due_date, lead_days, duration, price, address, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [b.customer_id, b.asset_id ?? null, b.service_type_id ?? null, b.technician_id ?? null, b.title, b.interval, b.next_due_date, b.lead_days, b.duration, b.price, address, b.notes || ""],
    );
    return c.json(created!, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/recurring/{id}",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            active: z.number().int().min(0).max(1).optional(),
            interval: z.enum(["monthly", "quarterly", "biannual", "annual"]).optional(),
            next_due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
            lead_days: z.number().int().min(0).max(90).optional(),
            price: z.number().min(0).optional(),
          }),
        ),
      },
    },
    responses: { 200: { description: "Schedule updated", content: json(OkSchema) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.jobs.create_edit");
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const fields: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(b)) {
      if (v !== undefined) {
        fields.push(`${k} = ?`);
        vals.push(v);
      }
    }
    if (fields.length > 0) {
      fields.push("updated_at = datetime('now')");
      await run(`UPDATE recurring_schedules SET ${fields.join(", ")} WHERE id = ?`, [...vals, id]);
    }
    return c.json({ ok: true }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/recurring/{id}",
    request: { params: IdParam },
    responses: { 200: { description: "Schedule deleted", content: json(OkSchema) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["action.jobs.delete", "action.jobs.create_edit"]);
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    await run("DELETE FROM recurring_schedules WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);

let lastRecurringSweepAt = 0;

export async function generateDueRecurringJobs(horizonDays?: number, force = false) {
  const now = Date.now();
  if (!force && horizonDays === undefined && now - lastRecurringSweepAt < 120_000) {
    return [];
  }
  lastRecurringSweepAt = now;
  try {
    const schedules = await query<{
      id: string;
      customer_id: string;
      asset_id: string | null;
      service_type_id: string | null;
      technician_id: string | null;
      title: string;
      interval: "monthly" | "quarterly" | "biannual" | "annual";
      next_due_date: string;
      lead_days: number;
      duration: number;
      price: number;
      address: string;
      notes: string;
    }>("SELECT * FROM recurring_schedules WHERE active = 1 ORDER BY next_due_date ASC");

    const generated: Array<{ job_id: string; identifier: string; schedule_id: string; scheduled_date: string; title: string }> = [];

    for (const s of schedules) {
      const lead = horizonDays ?? s.lead_days ?? 14;
      const cutoffDate = new Date(now + lead * 86400000).toISOString().split("T")[0];
      if (s.next_due_date > cutoffDate) continue;

      const ident = await nextMetaIdentifier("job_counter", "identifier_prefix", "JOB");
      const cust = await get<{ lat: number | null; lng: number | null; place_id: string }>(
        "SELECT lat, lng, COALESCE(place_id, '') as place_id FROM customers WHERE id = ?",
        [s.customer_id],
      );
      const job = await get<{ id: string }>(
        `INSERT INTO jobs (identifier, customer_id, asset_id, technician_id, service_type_id, status, priority, scheduled_date, scheduled_time, duration, price, address, lat, lng, place_id, notes, is_recurring, recurrence_interval)
         VALUES (?, ?, ?, NULL, ?, 'scheduled', 'normal', ?, '09:00', ?, ?, ?, ?, ?, ?, ?, 1, ?) RETURNING id`,
        [
          ident,
          s.customer_id,
          s.asset_id,
          s.service_type_id,
          s.next_due_date,
          s.duration,
          s.price,
          s.address,
          cust?.lat ?? null,
          cust?.lng ?? null,
          cust?.place_id || "",
          `[Recurring ${s.interval}] ${s.title}${s.notes ? ` — ${s.notes}` : ""}`,
          s.interval,
        ],
      );

      if (job?.id) {
        await seedJobChecklistFromServiceType(job.id, s.service_type_id);
      }

      const nextDate = advanceDateByInterval(s.next_due_date, s.interval);
      await run(
        "UPDATE recurring_schedules SET next_due_date = ?, last_generated_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
        [nextDate, s.id],
      );

      generated.push({ job_id: job!.id, identifier: ident, schedule_id: s.id, scheduled_date: s.next_due_date, title: s.title });
      void emitWebhookEvent("job.scheduled", {
        job_id: job!.id,
        identifier: ident,
        customer_id: s.customer_id,
        scheduled_date: s.next_due_date,
        recurring_title: s.title,
      });
    }

    return generated;
  } catch {
    return [];
  }
}

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/recurring/generate",
    request: {
      body: {
        content: json(
          z.object({
            horizon_days: z.number().int().min(1).max(90).optional(),
          }).optional(),
        ),
      },
    },
    responses: { 200: { description: "Generated upcoming unscheduled maintenance jobs", content: json(z.any()) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.jobs.create_edit");
    if (errorResponse) return errorResponse as never;
    const body = (await c.req.json().catch(() => ({}))) as { horizon_days?: number };
    const generated = await generateDueRecurringJobs(body.horizon_days, true);
    return c.json({ ok: true, generated_count: generated.length, jobs: generated }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 7. RAPID INTAKE DUPLICATE PHONE / ADDRESS LOOKUP
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/intake/lookup",
    request: {
      query: z.object({
        q: z.string().trim().min(2).max(160),
      }),
    },
    responses: { 200: { description: "Matching repeat customers with equipment & history", content: json(z.any()) } },
  }),
  async (c) => {
    const { q } = c.req.valid("query");
    const like = `%${q}%`;
    const digits = q.replace(/\D/g, "");
    const digitLike = digits.length >= 4 ? `%${digits}%` : null;

    const customers = await query<Record<string, unknown>>(
      digitLike
        ? `SELECT * FROM customers
           WHERE phone LIKE ? OR replace(replace(replace(replace(phone, '-', ''), ' ', ''), '(', ''), ')', '') LIKE ?
              OR address LIKE ? OR name LIKE ? OR email LIKE ?
           ORDER BY updated_at DESC LIMIT 6`
        : `SELECT * FROM customers
           WHERE phone LIKE ? OR address LIKE ? OR name LIKE ? OR email LIKE ?
           ORDER BY updated_at DESC LIMIT 6`,
      digitLike ? [like, digitLike, like, like, like] : [like, like, like, like],
    );

    const enriched = [];
    for (const cust of customers) {
      const assets = await query<Record<string, unknown>>(
        `SELECT a.id, a.name, a.serial_number, a.manufacturer, a.model, a.status, s.name AS site_name, s.address AS site_address
         FROM assets a LEFT JOIN sites s ON s.id = a.site_id
         WHERE a.customer_id = ? AND a.status != 'retired' ORDER BY a.name ASC LIMIT 8`,
        [cust.id],
      );
      const recentJobs = await query<Record<string, unknown>>(
        `SELECT id, identifier, status, scheduled_date, price, notes
         FROM jobs WHERE customer_id = ? ORDER BY scheduled_date DESC LIMIT 3`,
        [cust.id],
      );
      enriched.push({ ...cust, assets, recent_jobs: recentJobs });
    }

    return c.json({ matches: enriched }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 8. EXECUTIVE KPI ANALYTICS & CSV EXPORT
// ════════════════════════════════════════════════════════════════════

async function computeAnalytics(start: string, end: string) {
  const jobs = await query<{
    id: string;
    identifier: string;
    customer_id: string;
    asset_id: string | null;
    status: string;
    scheduled_date: string;
    duration: number;
    price: number;
    en_route_at: string;
    started_at: string;
    completed_at: string;
    drive_minutes: number;
    technician_name: string | null;
    customer_name: string | null;
  }>(
    `SELECT j.id, j.identifier, j.customer_id, j.asset_id, j.status, j.scheduled_date, j.duration, j.price,
       COALESCE(j.en_route_at, '') as en_route_at,
       COALESCE(j.started_at, '') as started_at,
       COALESCE(j.completed_at, '') as completed_at,
       COALESCE(j.drive_minutes, 0) as drive_minutes,
       t.name as technician_name, c.name as customer_name
     FROM jobs j
     LEFT JOIN technicians t ON t.id = j.technician_id
     LEFT JOIN customers c ON c.id = j.customer_id
     WHERE j.scheduled_date >= ? AND j.scheduled_date <= ?
     ORDER BY j.scheduled_date ASC`,
    [start, end],
  );

  // First-Time Fix Rate: completed jobs that did not require a repeat visit for the same customer/asset within 30 days
  const completedJobs = jobs.filter((j) => j.status === "completed");
  let firstTimeFixes = 0;
  for (const cj of completedJobs) {
    const startMs = Date.parse(`${cj.scheduled_date}T00:00:00Z`);
    const hasCallback = jobs.some((other) => {
      if (other.id === cj.id || other.status === "cancelled") return false;
      if (cj.asset_id && other.asset_id ? other.asset_id !== cj.asset_id : other.customer_id !== cj.customer_id) {
        return false;
      }
      const otherMs = Date.parse(`${other.scheduled_date}T00:00:00Z`);
      const diffDays = (otherMs - startMs) / 86400000;
      return diffDays > 0 && diffDays <= 30;
    });
    if (!hasCallback) firstTimeFixes++;
  }
  const firstTimeFixRate =
    completedJobs.length > 0 ? Math.round((firstTimeFixes / completedJobs.length) * 1000) / 10 : 100;

  // Wrench Time vs Drive Time
  let totalWrenchMins = 0;
  let totalDriveMins = 0;
  for (const j of jobs) {
    const actualDrive = diffMinutesIso(j.en_route_at, j.started_at);
    const actualWrench = diffMinutesIso(j.started_at, j.completed_at);
    totalDriveMins += actualDrive ?? Number(j.drive_minutes || 0);
    totalWrenchMins += actualWrench ?? (j.status === "completed" ? Number(j.duration || 0) : 0);
  }
  const wrenchRatio =
    totalWrenchMins + totalDriveMins > 0
      ? Math.round((totalWrenchMins / (totalWrenchMins + totalDriveMins)) * 1000) / 10
      : 0;

  // Invoices & Revenue by Period + Aging Unpaid Invoices
  const invoices = await query<{
    id: string;
    identifier: string;
    status: string;
    total: number;
    subtotal: number;
    tax_amount: number;
    due_date: string;
    paid_date: string;
    created_at: string;
    customer_name: string | null;
  }>(
    `SELECT i.id, i.identifier, i.status, i.total, i.subtotal, i.tax_amount, i.due_date, i.paid_date, i.created_at, c.name AS customer_name
     FROM invoices i
     LEFT JOIN customers c ON c.id = i.customer_id
     WHERE i.status != 'cancelled'
     ORDER BY i.created_at DESC`,
  );

  const periodBuckets = new Map<string, { period: string; revenue: number; jobs_completed: number; invoiced: number }>();
  for (const cj of completedJobs) {
    const ym = cj.scheduled_date.slice(0, 7);
    const b = periodBuckets.get(ym) || { period: ym, revenue: 0, jobs_completed: 0, invoiced: 0 };
    b.revenue += Number(cj.price || 0);
    b.jobs_completed += 1;
    periodBuckets.set(ym, b);
  }
  for (const inv of invoices) {
    const dateRef = (inv.paid_date || inv.created_at || "").slice(0, 10);
    if (dateRef >= start && dateRef <= end) {
      const ym = dateRef.slice(0, 7);
      const b = periodBuckets.get(ym) || { period: ym, revenue: 0, jobs_completed: 0, invoiced: 0 };
      b.invoiced += Number(inv.total || 0);
      periodBuckets.set(ym, b);
    }
  }
  const revenueByPeriod = Array.from(periodBuckets.values()).sort((a, b) => a.period.localeCompare(b.period));

  const paidInvoicesInRange = invoices.filter(
    (i) => i.status === "paid" && ((i.paid_date || i.created_at.slice(0, 10)) >= start && (i.paid_date || i.created_at.slice(0, 10)) <= end),
  );
  const ticketSource = paidInvoicesInRange.length > 0 ? paidInvoicesInRange.map((i) => i.total) : completedJobs.map((j) => j.price);
  const averageTicketValue =
    ticketSource.length > 0
      ? Math.round((ticketSource.reduce((a, b) => a + Number(b || 0), 0) / ticketSource.length) * 100) / 100
      : 0;
  const totalRevenue =
    Math.round(
      (paidInvoicesInRange.length > 0
        ? paidInvoicesInRange.reduce((a, b) => a + Number(b.total || 0), 0)
        : completedJobs.reduce((a, b) => a + Number(b.price || 0), 0)) * 100,
    ) / 100;

  // Aging buckets for unpaid invoices (draft, sent, overdue)
  const todayMs = Date.now();
  const agingBuckets = [
    { key: "current", label: "Current / Not Yet Due", count: 0, total: 0 },
    { key: "1_30", label: "1–30 Days Overdue", count: 0, total: 0 },
    { key: "31_60", label: "31–60 Days Overdue", count: 0, total: 0 },
    { key: "61_90", label: "61–90 Days Overdue", count: 0, total: 0 },
    { key: "90_plus", label: "90+ Days Overdue", count: 0, total: 0 },
  ];
  const unpaidInvoices = invoices.filter(
    (i) => i.status === "sent" || i.status === "partial" || i.status === "overdue",
  );
  const unpaidDetails = [];
  let totalUnpaidBalance = 0;
  for (const inv of unpaidInvoices) {
    const dueRef = inv.due_date || inv.created_at.slice(0, 10);
    const dueMs = Date.parse(`${dueRef}T00:00:00Z`);
    const daysPastDue = Number.isNaN(dueMs) ? 0 : Math.floor((todayMs - dueMs) / 86400000);
    const summary = await getInvoicePaymentSummary(inv.id, Number(inv.total || 0), inv.status);
    const openAmt = summary.balance_due;
    totalUnpaidBalance += openAmt;
    const bucketIdx =
      daysPastDue <= 0 ? 0 : daysPastDue <= 30 ? 1 : daysPastDue <= 60 ? 2 : daysPastDue <= 90 ? 3 : 4;
    agingBuckets[bucketIdx].count += 1;
    agingBuckets[bucketIdx].total = Math.round((agingBuckets[bucketIdx].total + openAmt) * 100) / 100;
    unpaidDetails.push({
      ...inv,
      amount_paid: summary.amount_paid,
      balance_due: openAmt,
      days_past_due: Math.max(0, daysPastDue),
      bucket: agingBuckets[bucketIdx].label,
    });
  }

  const partsPendingCount = jobs.filter((j) => j.status === "parts_pending").length;
  const openPartsOrders = await get<{ n: number }>("SELECT COUNT(*) AS n FROM parts_orders WHERE status IN ('requested','ordered')");

  // Actual P-xxxx landed COGS & Gross Margin across jobs in range
  await ensurePartUnitsSchema();
  const jobIdsInRange = jobs.filter((j) => j.status !== "cancelled").map((j) => j.id);
  const cogsByJob = new Map<string, number>();
  let totalPartsCogs = 0;
  let pUnitPartsCogs = 0;
  let fallbackPartsCogs = 0;

  if (jobIdsInRange.length > 0) {
    const ph = jobIdsInRange.map(() => "?").join(",");
    const matUsage = await query<{
      job_id: string;
      quantity: number;
      jm_unit_cost: number;
      part_unit_id: string | null;
      pu_unit_cost: number | null;
      m_unit_cost: number | null;
    }>(
      `SELECT jm.job_id, jm.quantity, COALESCE(jm.unit_cost, 0) AS jm_unit_cost,
         jm.part_unit_id, pu.unit_cost AS pu_unit_cost, m.unit_cost AS m_unit_cost
       FROM job_materials jm
       LEFT JOIN part_units pu ON pu.id = jm.part_unit_id
       LEFT JOIN materials m ON m.id = jm.material_id
       WHERE jm.job_id IN (${ph})`,
      jobIdsInRange,
    );
    for (const row of matUsage) {
      const hasPUnit = Boolean(row.part_unit_id && row.pu_unit_cost != null);
      const unitCost = hasPUnit
        ? Number(row.pu_unit_cost || 0)
        : Number(row.jm_unit_cost || row.m_unit_cost || 0);
      const lineCost = Math.round(unitCost * Number(row.quantity || 1) * 100) / 100;
      totalPartsCogs += lineCost;
      if (hasPUnit) pUnitPartsCogs += lineCost;
      else fallbackPartsCogs += lineCost;
      cogsByJob.set(row.job_id, Math.round(((cogsByJob.get(row.job_id) || 0) + lineCost) * 100) / 100);
    }
  }
  totalPartsCogs = Math.round(totalPartsCogs * 100) / 100;
  pUnitPartsCogs = Math.round(pUnitPartsCogs * 100) / 100;
  fallbackPartsCogs = Math.round(fallbackPartsCogs * 100) / 100;
  const grossMarginDollars = Math.round((totalRevenue - totalPartsCogs) * 100) / 100;
  const grossMarginPercent =
    totalRevenue > 0 ? Math.round((grossMarginDollars / totalRevenue) * 1000) / 10 : 0;

  return {
    start,
    end,
    kpis: {
      first_time_fix_rate: firstTimeFixRate,
      average_ticket_value: averageTicketValue,
      total_revenue: totalRevenue,
      total_parts_cogs: totalPartsCogs,
      p_unit_parts_cogs: pUnitPartsCogs,
      fallback_parts_cogs: fallbackPartsCogs,
      gross_margin_dollars: grossMarginDollars,
      gross_margin_percent: grossMarginPercent,
      total_jobs: jobs.length,
      completed_jobs: completedJobs.length,
      parts_pending_jobs: partsPendingCount,
      open_parts_orders: openPartsOrders?.n ?? 0,
      total_wrench_minutes: totalWrenchMins,
      total_drive_minutes: totalDriveMins,
      wrench_ratio: wrenchRatio,
      unpaid_total: Math.round(totalUnpaidBalance * 100) / 100,
    },
    revenue_by_period: revenueByPeriod,
    aging_buckets: agingBuckets,
    unpaid_invoices: unpaidDetails.slice(0, 25),
    jobs: jobs.map((j) => {
      const cogs = cogsByJob.get(j.id) || 0;
      return {
        ...j,
        parts_cogs: cogs,
        gross_margin: Math.round((Number(j.price || 0) - cogs) * 100) / 100,
      };
    }),
  };
}

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/analytics",
    request: {
      query: z.object({
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        technician_id: z.string().max(80).optional(),
        tag_id: z.string().max(80).optional(),
        status: z.string().max(40).optional(),
        brand: z.string().max(120).optional(),
        appliance_type: z.string().max(120).optional(),
        dispatch_source: z.string().max(120).optional(),
        cf_key: z.string().max(80).optional(),
        cf_value: z.string().max(160).optional(),
        granularity: z.enum(["month", "week"]).optional(),
      }),
    },
    responses: {
      200: { description: "Executive operational and financial KPIs", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["action.accounting.executive_kpis", "tab.analytics"]);
    if (errorResponse) return errorResponse as never;
    await sweepOverdueInvoices();
    await generateDueRecurringJobs();
    const q = c.req.valid("query");
    const today = new Date();
    const defaultStart = new Date(today.getFullYear(), today.getMonth() - 5, 1).toISOString().split("T")[0];
    const defaultEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0).toISOString().split("T")[0];
    const data = await computeEnhancedAnalytics({
      start: q.start || defaultStart,
      end: q.end || defaultEnd,
      technicianId: q.technician_id,
      tagId: q.tag_id,
      status: q.status,
      brand: q.brand,
      applianceType: q.appliance_type,
      dispatchSource: q.dispatch_source,
      cfKey: q.cf_key,
      cfValue: q.cf_value,
      granularity: q.granularity,
    });
    return c.json(
      {
        start: data.start,
        end: data.end,
        granularity: data.granularity,
        filters: data.filters,
        kpis: data.kpis,
        previous_kpis: data.previous_kpis,
        deltas: data.deltas,
        targets: data.targets,
        revenue_by_period: data.revenue_by_period,
        donut_breakdowns: data.donut_breakdowns,
        custom_field_analytics: data.custom_field_analytics,
        technician_scorecard: data.technician_scorecard,
        quote_funnel: data.quote_funnel,
        tag_breakdown: data.tag_breakdown,
        source_breakdown: data.source_breakdown,
        parts_economics: data.parts_economics,
        aging_buckets: data.aging_buckets,
        unpaid_invoices: data.unpaid_invoices,
        filter_options: data.filter_options,
      },
      200,
    );
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/analytics/targets",
    responses: {
      200: { description: "Configured KPI target thresholds", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["action.accounting.executive_kpis", "tab.analytics"]);
    if (errorResponse) return errorResponse as never;
    const targets = await getKpiTargets();
    return c.json({ targets }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/analytics/targets",
    request: {
      body: {
        content: json(
          z.object({
            first_time_fix_rate: z.number().min(0).max(100).optional(),
            gross_margin_percent: z.number().min(0).max(100).optional(),
            wrench_ratio: z.number().min(0).max(100).optional(),
            average_ticket_value: z.number().min(0).max(100000).optional(),
            quote_approval_rate: z.number().min(0).max(100).optional(),
            max_parts_turnaround_days: z.number().min(0.5).max(60).optional(),
            max_repair_turnaround_days: z.number().min(0.25).max(60).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Updated KPI target thresholds", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Admin + PIN required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const body = c.req.valid("json");
    const targets = await saveKpiTargets(body);
    return c.json({ ok: true, targets }, 200);
  },
);

fsmSuiteApp.get("/api/analytics/export.csv", async (c) => {
  const { errorResponse: tabErr } = await checkPermission(c, ["action.accounting.executive_kpis", "tab.analytics"]);
  if (tabErr) return tabErr;
  const { errorResponse: expErr } = await checkPermission(c, "action.data.export");
  if (expErr) return expErr;
  await sweepOverdueInvoices();
  const today = new Date();
  const isoRe = /^\d{4}-\d{2}-\d{2}$/;
  const rawStart = c.req.query("start") || "";
  const rawEnd = c.req.query("end") || "";
  const start = isoRe.test(rawStart)
    ? rawStart
    : new Date(today.getFullYear(), today.getMonth() - 5, 1).toISOString().split("T")[0];
  const end = isoRe.test(rawEnd)
    ? rawEnd
    : new Date(today.getFullYear(), today.getMonth() + 1, 0).toISOString().split("T")[0];
  const technicianId = (c.req.query("technician_id") || "").slice(0, 80) || undefined;
  const tagId = (c.req.query("tag_id") || "").slice(0, 80) || undefined;
  const status = (c.req.query("status") || "").slice(0, 40) || undefined;
  const brand = (c.req.query("brand") || "").slice(0, 120) || undefined;
  const applianceType = (c.req.query("appliance_type") || "").slice(0, 120) || undefined;
  const dispatchSource = (c.req.query("dispatch_source") || "").slice(0, 120) || undefined;
  const cfKey = (c.req.query("cf_key") || "").slice(0, 80) || undefined;
  const cfValue = (c.req.query("cf_value") || "").slice(0, 160) || undefined;

  const data = await computeEnhancedAnalytics({
    start,
    end,
    technicianId,
    tagId,
    status,
    brand,
    applianceType,
    dispatchSource,
    cfKey,
    cfValue,
  });

  const lines: string[] = [];
  lines.push(
    [
      "RecordType",
      "Identifier",
      "Date",
      "Customer",
      "Technician",
      "Status",
      "Brand",
      "ApplianceType",
      "DispatchSource",
      "Amount",
      "PartsCOGS",
      "GrossMargin",
      "DriveMinutes",
      "WrenchMinutes",
      "TurnaroundHours",
      "DaysPastDue",
    ].join(","),
  );
  for (const j of data.jobs) {
    lines.push(
      [
        "JOB",
        j.identifier,
        j.scheduled_date,
        j.customer_name || "",
        j.technician_name || "Unassigned",
        j.status,
        j.brand,
        j.appliance_type,
        j.dispatch_source,
        Number(j.price || 0).toFixed(2),
        Number(j.parts_cogs || 0).toFixed(2),
        Number(j.gross_margin || 0).toFixed(2),
        j.computed_drive_minutes,
        j.computed_wrench_minutes,
        j.repair_turnaround_hours != null ? j.repair_turnaround_hours : "",
        "",
      ]
        .map(csvSafeCell)
        .join(","),
    );
  }
  for (const tech of data.technician_scorecard) {
    lines.push(
      [
        "TECH_SUMMARY",
        tech.technician_name,
        `${start}..${end}`,
        "",
        tech.technician_name,
        `${tech.completed_jobs}/${tech.total_jobs} completed (${tech.first_time_fix_rate}% FTF)`,
        "",
        "",
        "",
        Number(tech.revenue || 0).toFixed(2),
        Number(tech.parts_cogs || 0).toFixed(2),
        Number(tech.gross_margin_dollars || 0).toFixed(2),
        tech.drive_minutes,
        tech.wrench_minutes,
        tech.avg_turnaround_hours != null ? tech.avg_turnaround_hours : "",
        "",
      ]
        .map(csvSafeCell)
        .join(","),
    );
  }
  for (const inv of data.unpaid_invoices) {
    lines.push(
      [
        "UNPAID_INVOICE",
        inv.identifier,
        inv.due_date || inv.created_at.slice(0, 10),
        inv.customer_name || "",
        "",
        inv.status,
        "",
        "",
        "",
        Number(inv.balance_due ?? inv.total ?? 0).toFixed(2),
        "",
        "",
        "",
        "",
        "",
        inv.days_past_due,
      ]
        .map(csvSafeCell)
        .join(","),
    );
  }

  return new Response(lines.join("\r\n"), {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="rikin-accounting-${start}-to-${end}.csv"`,
      "Cache-Control": "no-store",
    },
  });
});

// ════════════════════════════════════════════════════════════════════
// 9. SERVICE TYPE AUTO-CHECKLIST TEMPLATES
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/service-types/{id}/checklist",
    request: { params: IdParam },
    responses: {
      200: { description: "Checklist template items", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const items = await query<{ id: string; service_type_id: string; label: string; sort_order: number }>(
      "SELECT id, service_type_id, label, sort_order FROM service_type_checklists WHERE service_type_id = ? ORDER BY sort_order ASC, created_at ASC",
      [id],
    );
    return c.json({ items }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/service-types/{id}/checklist",
    request: {
      params: IdParam,
      body: {
        content: json(z.object({ label: z.string().trim().min(1).max(200) })),
      },
    },
    responses: {
      201: { description: "Added checklist template item", content: json(z.any()) },
      404: { description: "Service type not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const st = await get<{ id: string }>("SELECT id FROM service_types WHERE id = ?", [id]);
    if (!st) return c.json({ error: "Service type not found" }, 404);
    const { label } = c.req.valid("json");
    const maxRow = await get<{ m: number }>(
      "SELECT COALESCE(MAX(sort_order), 0) AS m FROM service_type_checklists WHERE service_type_id = ?",
      [id],
    );
    const item = await get<Record<string, unknown>>(
      "INSERT INTO service_type_checklists (service_type_id, label, sort_order) VALUES (?, ?, ?) RETURNING *",
      [id, label, (maxRow?.m ?? 0) + 1],
    );
    return c.json({ item }, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/service-types/{id}/checklist/{itemId}",
    request: {
      params: z.object({ id: z.string().uuid(), itemId: z.string().uuid() }),
    },
    responses: {
      200: { description: "Removed checklist template item", content: json(OkSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const { id, itemId } = c.req.valid("param");
    await run("DELETE FROM service_type_checklists WHERE id = ? AND service_type_id = ?", [itemId, id]);
    return c.json({ ok: true }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/settings/industry-presets",
    responses: {
      200: { description: "Available append-only industry preset packs", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
    });
    if (errorResponse) return errorResponse as never;
    return c.json({ presets: listIndustryPresets() }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/settings/industry-presets/apply",
    request: {
      body: {
        content: json(
          z.object({
            pack_id: z.enum(["appliance_repair", "residential_hvac", "commercial_refrigeration", "multi_trade"]),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Appended missing preset items without overwriting existing records", content: json(z.any()) },
      400: { description: "Invalid preset pack", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const { pack_id } = c.req.valid("json");
    try {
      const result = await applyIndustryPresetPack(pack_id);
      return c.json({ ok: true, ...result }, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  },
);

// ════════════════════════════════════════════════════════════════════
// 10. CUSTOMER SIGNATURE CAPTURE ON JOB CLOSE
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/jobs/{id}/signature",
    request: { params: IdParam },
    responses: {
      200: { description: "Customer signature record", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const signature = await get<Record<string, unknown>>(
      "SELECT id, job_id, signer_name, signature_data, mime_type, signed_at FROM job_signatures WHERE job_id = ?",
      [id],
    );
    return c.json({ signature: signature ?? null }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/jobs/{id}/signature",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            signer_name: z.string().trim().min(1).max(120),
            signature_data: z.string().min(30).max(350000),
            signed_at: z.string().optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Saved customer signature", content: json(z.any()) },
      400: { description: "Invalid signature payload", content: json(ErrorSchema) },
      404: { description: "Job not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["tab.jobs", "action.jobs.create_edit"]);
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const job = await get<{ id: string }>("SELECT id FROM jobs WHERE id = ?", [id]);
    if (!job) return c.json({ error: "Job not found" }, 404);
    const body = c.req.valid("json");
    const validPng = body.signature_data.startsWith("data:image/png;base64,");
    const validWebp = body.signature_data.startsWith("data:image/webp;base64,");
    if (!validPng && !validWebp) {
      return c.json({ error: "Signature must be a PNG or WebP image payload" }, 400);
    }
    const mime = validWebp ? "image/webp" : "image/png";
    const signedAt = body.signed_at || new Date().toISOString();
    const signature = await get<Record<string, unknown>>(
      `INSERT INTO job_signatures (job_id, signer_name, signature_data, mime_type, signed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET
         signer_name = excluded.signer_name,
         signature_data = excluded.signature_data,
         mime_type = excluded.mime_type,
         signed_at = excluded.signed_at
       RETURNING id, job_id, signer_name, signature_data, mime_type, signed_at`,
      [id, body.signer_name, body.signature_data, mime, signedAt],
    );
    const actor = await resolveActorFromContext(c);
    await recordJobAudit({
      jobId: id,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      action: "signature_captured",
      summary: `Customer sign-off captured (${body.signer_name})`,
      changes: [{ field: "signature", label: "Customer Sign-Off", before: "Unsigned", after: body.signer_name }],
    });
    return c.json({ signature }, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/jobs/{id}/signature",
    request: { params: IdParam },
    responses: {
      200: { description: "Cleared signature", content: json(OkSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["tab.jobs", "action.jobs.create_edit"]);
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    await run("DELETE FROM job_signatures WHERE job_id = ?", [id]);
    const actor = await resolveActorFromContext(c);
    await recordJobAudit({
      jobId: id,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      action: "signature_cleared",
      summary: "Customer signature cleared",
      changes: [{ field: "signature", label: "Customer Sign-Off", before: "Signed", after: "Cleared" }],
    });
    return c.json({ ok: true }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 11. INVOICE PAYMENTS & BALANCE TRACKING
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/invoices/{id}/payments",
    request: { params: IdParam },
    responses: {
      200: { description: "Invoice payments and balances", content: json(z.any()) },
      404: { description: "Invoice not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const inv = await get<{ id: string; total: number; status: string }>(
      "SELECT id, total, status FROM invoices WHERE id = ?",
      [id],
    );
    if (!inv) return c.json({ error: "Invoice not found" }, 404);
    const payments = await query<Record<string, unknown>>(
      "SELECT * FROM invoice_payments WHERE invoice_id = ? ORDER BY paid_date DESC, created_at DESC",
      [id],
    );
    const summary = await getInvoicePaymentSummary(id, inv.total, inv.status);
    return c.json({ payments, ...summary }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/invoices/{id}/payments",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            amount: z.number().positive(),
            method: z.enum(["card", "ach", "check", "cash", "other"]).optional(),
            reference: z.string().max(120).optional(),
            notes: z.string().max(300).optional(),
            paid_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Recorded payment", content: json(z.any()) },
      404: { description: "Invoice not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.quotes.create_send");
    if (errorResponse) return errorResponse as never;
    await ensureTicketPaymentsSchema();
    const { id } = c.req.valid("param");
    const inv = await get<{ id: string; job_id: string | null; status: string }>(
      "SELECT id, job_id, status FROM invoices WHERE id = ?",
      [id],
    );
    if (!inv) return c.json({ error: "Invoice not found" }, 404);
    if (inv.status === "draft" || inv.status === "cancelled") {
      return c.json(
        { error: "Payments cannot be recorded on Draft or Cancelled invoices. Issue the invoice first." },
        400,
      ) as never;
    }
    const body = c.req.valid("json");
    const paidDate = body.paid_date || new Date().toISOString().split("T")[0];
    const amountRounded = Math.round(body.amount * 100) / 100;
    const amountCents = Math.max(1, Math.round(amountRounded * 100));
    const payment = await get<Record<string, unknown>>(
      `INSERT INTO invoice_payments (invoice_id, amount, method, reference, notes, paid_date, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [
        id,
        amountRounded,
        body.method || "card",
        body.reference?.trim() || "",
        body.notes?.trim() || "",
        paidDate,
        session?.username || "Office",
      ],
    );
    if (payment?.id) {
      const mappedMethod =
        body.method === "cash" ? "cash" : body.method === "check" ? "check" : "stripe_card";
      await run(
        `INSERT OR IGNORE INTO ticket_payments
          (ticket_id, invoice_id, method, amount_cents, status, check_number,
           collected_by_user_id, collected_by_name, collected_at, notes, is_demo, legacy_invoice_payment_id)
         VALUES (?, ?, ?, ?, 'succeeded', ?, ?, ?, datetime('now'), ?, 0, ?)`,
        [
          inv.job_id ?? null,
          id,
          mappedMethod,
          amountCents,
          mappedMethod === "check" ? body.reference?.trim() || null : null,
          session?.userId ?? null,
          session?.displayName || session?.username || "Office",
          body.notes?.trim() || null,
          String(payment.id),
        ],
      );
    }
    const summary = await reconcileInvoiceBalance(id, paidDate);
    if (summary?.status === "paid") {
      triggerPaidInvoiceSync(id);
      await scheduleReviewRequestForInvoice({
        invoiceId: id,
        triggerEvent: "invoice_paid",
        origin: resolveRequestPublicOrigin(c),
      });
    }
    return c.json({ payment, ...summary }, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/invoice-payments/{paymentId}",
    request: { params: z.object({ paymentId: z.string().uuid() }) },
    responses: {
      200: { description: "Removed payment", content: json(z.any()) },
      404: { description: "Payment not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.payments.void_refund");
    if (errorResponse) return errorResponse as never;
    await ensureTicketPaymentsSchema();
    const { paymentId } = c.req.valid("param");
    const row = await get<{ invoice_id: string }>("SELECT invoice_id FROM invoice_payments WHERE id = ?", [paymentId]);
    if (!row) return c.json({ error: "Payment not found" }, 404);
    await run("DELETE FROM invoice_payments WHERE id = ?", [paymentId]);
    await run(
      "UPDATE ticket_payments SET status = 'voided', voided_at = datetime('now'), void_reason = 'Removed from invoice' WHERE legacy_invoice_payment_id = ?",
      [paymentId],
    );
    const summary = await reconcileInvoiceBalance(row.invoice_id);
    return c.json({ ok: true, ...summary }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 12. GLOBAL SEARCH WORKSPACE (JOBS, CUSTOMERS, ASSETS, QUOTES, INVOICES & MATERIALS)
// ════════════════════════════════════════════════════════════════════

const SEARCH_SCOPES = ["all", "jobs", "customers", "assets", "quotes", "invoices", "materials"] as const;
type SearchScope = (typeof SEARCH_SCOPES)[number];

const STANDARD_SEARCH_FIELDS = new Set([
  "any",
  "identifier",
  "warranty_claim_number",
  "approval_number",
  "serial_number",
  "model_number",
  "phone",
  "email",
  "address",
]);

const SAFE_CUSTOM_FIELD_KEY_RE = /^[A-Za-z0-9_.-]{1,80}$/;

function escapeSearchLike(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function normalizeSearchCode(raw: string): string {
  return raw.toLowerCase().replace(/[\s\-()./]+/g, "");
}

function sqlNorm(expr: string): string {
  return `LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(${expr}, ''), ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '/', ''))`;
}

function truncateMatchValue(val: unknown, maxLen = 80): string {
  const str = String(val ?? "").replace(/\s+/g, " ").trim();
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen - 1)}…`;
}

function matchesTextOrCode(
  rawValue: unknown,
  qLower: string,
  normQ: string,
  useNormalized: boolean,
): boolean {
  const str = String(rawValue ?? "").trim();
  if (!str) return false;
  if (!qLower) return true;
  if (str.toLowerCase().includes(qLower)) return true;
  if (useNormalized && normQ.length >= 2 && normalizeSearchCode(str).includes(normQ)) return true;
  return false;
}

function parseSafeCustomFields(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    return parseCustomFieldsJson(raw);
  } catch {
    return {};
  }
}

function findCustomFieldMatch(
  rawJson: unknown,
  qLower: string,
  normQ: string,
  customKeyFilter: string | null,
  labelMap: Map<string, string>,
): { matchedField: string; matchedValue: string } | null {
  const cf = parseSafeCustomFields(rawJson);
  const entries = customKeyFilter
    ? (Object.prototype.hasOwnProperty.call(cf, customKeyFilter) ? [[customKeyFilter, cf[customKeyFilter]] as const] : [])
    : Object.entries(cf);

  for (const [key, val] of entries) {
    if (val === null || val === undefined || typeof val === "object") continue;
    const text = String(val).trim();
    if (!text) continue;
    if (!qLower || matchesTextOrCode(text, qLower, normQ, true)) {
      const label = labelMap.get(key) || key;
      return {
        matchedField: `Custom: ${label}`,
        matchedValue: truncateMatchValue(text),
      };
    }
  }
  return null;
}

function buildTextPredicate(
  expr: string,
  likePattern: string,
  normPattern: string | null,
  useNormalized: boolean,
): { sql: string; params: unknown[] } {
  if (useNormalized && normPattern) {
    return {
      sql: `(LOWER(COALESCE(${expr}, '')) LIKE ? ESCAPE '\\' OR ${sqlNorm(expr)} LIKE ? ESCAPE '\\')`,
      params: [likePattern, normPattern],
    };
  }
  return {
    sql: `LOWER(COALESCE(${expr}, '')) LIKE ? ESCAPE '\\'`,
    params: [likePattern],
  };
}

function buildAnyCustomFieldPredicate(
  colExpr: string,
  likePattern: string,
  normPattern: string | null,
): { sql: string; params: unknown[] } {
  if (normPattern) {
    return {
      sql: `(json_valid(COALESCE(${colExpr}, '')) = 1 AND EXISTS (SELECT 1 FROM json_each(${colExpr}) je WHERE je.type IN ('text', 'integer', 'real') AND (LOWER(CAST(je.value AS TEXT)) LIKE ? ESCAPE '\\' OR ${sqlNorm("CAST(je.value AS TEXT)")} LIKE ? ESCAPE '\\')))`,
      params: [likePattern, normPattern],
    };
  }
  return {
    sql: `(json_valid(COALESCE(${colExpr}, '')) = 1 AND EXISTS (SELECT 1 FROM json_each(${colExpr}) je WHERE je.type IN ('text', 'integer', 'real') AND LOWER(CAST(je.value AS TEXT)) LIKE ? ESCAPE '\\'))`,
    params: [likePattern],
  };
}

function buildSpecificCustomFieldPredicate(
  colExpr: string,
  customKey: string,
  qLower: string,
  likePattern: string,
  normPattern: string | null,
): { sql: string; params: unknown[] } {
  const jsonPath = `$."${customKey}"`;
  if (!qLower) {
    return {
      sql: `(json_valid(COALESCE(${colExpr}, '')) = 1 AND TRIM(CAST(COALESCE(json_extract(${colExpr}, ?), '') AS TEXT)) != '')`,
      params: [jsonPath],
    };
  }
  if (normPattern) {
    return {
      sql: `(json_valid(COALESCE(${colExpr}, '')) = 1 AND (LOWER(CAST(COALESCE(json_extract(${colExpr}, ?), '') AS TEXT)) LIKE ? ESCAPE '\\' OR ${sqlNorm(`CAST(COALESCE(json_extract(${colExpr}, ?), '') AS TEXT)`)} LIKE ? ESCAPE '\\'))`,
      params: [jsonPath, likePattern, jsonPath, normPattern],
    };
  }
  return {
    sql: `(json_valid(COALESCE(${colExpr}, '')) = 1 AND LOWER(CAST(COALESCE(json_extract(${colExpr}, ?), '') AS TEXT)) LIKE ? ESCAPE '\\')`,
    params: [jsonPath, likePattern],
  };
}

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/search",
    request: {
      query: z.object({
        q: z.string().trim().max(120).optional().default(""),
        scope: z.enum(SEARCH_SCOPES).optional().default("all"),
        field: z.string().trim().max(100).optional().default("any"),
        status: z.string().trim().max(60).optional().default(""),
        serviceTypeId: z.string().trim().max(80).optional().default(""),
        dispatchSource: z.string().trim().max(120).optional().default(""),
        techId: z.string().trim().max(80).optional().default(""),
        customerId: z.string().trim().max(80).optional().default(""),
        dateFrom: z.string().trim().max(32).optional().default(""),
        dateTo: z.string().trim().max(32).optional().default(""),
        limit: z.coerce.number().int().min(1).max(50).optional().default(12),
      }),
    },
    responses: {
      200: { description: "Grouped operational search results with match-reason metadata and counts", content: json(z.any()) },
      400: { description: "Invalid search parameters", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureCustomizationSchema();
    const params = c.req.valid("query");
    const q = params.q.trim();
    const scope: SearchScope = params.scope;
    const rawField = params.field || "any";

    let customKey: string | null = null;
    if (rawField.startsWith("custom:")) {
      const candidate = rawField.slice("custom:".length).trim();
      if (!SAFE_CUSTOM_FIELD_KEY_RE.test(candidate)) {
        return c.json({ error: "Invalid custom field key" }, 400);
      }
      customKey = candidate;
    } else if (!STANDARD_SEARCH_FIELDS.has(rawField)) {
      return c.json({ error: "Invalid search field target" }, 400);
    }

    const hasTicketFilters = Boolean(
      params.status ||
        params.serviceTypeId ||
        params.dispatchSource ||
        params.techId ||
        params.customerId ||
        params.dateFrom ||
        params.dateTo,
    );
    const hasStructuredFilter = hasTicketFilters || rawField !== "any";

    if (q.length === 0 && !hasStructuredFilter) {
      return c.json({ error: "Enter at least 2 characters or apply a filter." }, 400);
    }
    if (q.length === 1 && !hasStructuredFilter) {
      return c.json({ error: "Enter at least 2 characters or apply a filter." }, 400);
    }

    const session = await getSessionFromContext(c);
    const allowCosts = await canViewWholesaleCosts(c);
    const isAdminOrUnscoped = !session || session.isSystemAdmin;
    const perms = session?.effectivePermissions;

    const canReadJobs = isAdminOrUnscoped || Boolean(perms?.["tab.jobs"] || perms?.["tab.dispatch"]);
    const canReadCustomers = isAdminOrUnscoped || Boolean(perms?.["tab.customers"]);
    const canReadAssets = isAdminOrUnscoped || Boolean(perms?.["tab.customers"] || perms?.["tab.jobs"]);
    const canReadQuotes = isAdminOrUnscoped || Boolean(perms?.["tab.jobs"] || perms?.["action.quotes.create_send"]);
    const canReadInvoices = isAdminOrUnscoped || Boolean(perms?.["tab.jobs"] || perms?.["action.payments.collect"]);
    const canReadMaterials =
      isAdminOrUnscoped || Boolean(perms?.["tab.inventory"] || perms?.["tab.boxes"] || perms?.["tab.rmas"]);
    const fieldScopedTechId = session && isFieldScopedSession(session) ? session.technicianId : null;
    if (fieldScopedTechId || params.techId) {
      await ensureOpsUpgradeSchema();
    }

    const qLower = q.toLowerCase();
    const escapedLike = `%${escapeSearchLike(qLower)}%`;
    const normQ = normalizeSearchCode(q);
    const normLike = normQ.length >= 2 ? `%${escapeSearchLike(normQ)}%` : null;

    // Load custom field display labels for match-reason badges
    const cfDefs = await query<{ entity_type: string; field_key: string; display_label: string }>(
      "SELECT entity_type, field_key, display_label FROM custom_field_definitions",
    ).catch(() => []);
    const labelMaps: Record<string, Map<string, string>> = {
      job: new Map(),
      customer: new Map(),
      asset: new Map(),
      material: new Map(),
    };
    for (const def of cfDefs) {
      const normalizedEntity =
        def.entity_type === "equipment"
          ? "asset"
          : def.entity_type === "inventory"
            ? "material"
            : def.entity_type;
      if (labelMaps[normalizedEntity]) {
        labelMaps[normalizedEntity].set(def.field_key, def.display_label || def.field_key);
      }
    }

    const combineOr = (clauses: Array<{ sql: string; params: unknown[] }>) => ({
      sql: `(${clauses.map((cl) => cl.sql).join(" OR ")})`,
      params: clauses.flatMap((cl) => cl.params),
    });

    const jobAssignedToTechSql = (jobAlias: string): string =>
      `(${jobAlias}.technician_id = ? OR EXISTS (SELECT 1 FROM job_technicians jt_scope WHERE jt_scope.job_id = ${jobAlias}.id AND jt_scope.technician_id = ?))`;

    // ── 1. JOBS ───────────────────────────────────────────────────────
    const runJobsSearch = async () => {
      if (!canReadJobs) return { count: 0, rows: [] as Record<string, unknown>[] };
      if (fieldScopedTechId && params.techId && params.techId !== fieldScopedTechId) {
        return { count: 0, rows: [] as Record<string, unknown>[] };
      }

      const whereParts: string[] = [];
      const whereParams: unknown[] = [];

      if (fieldScopedTechId) {
        whereParts.push(jobAssignedToTechSql("j"));
        whereParams.push(fieldScopedTechId, fieldScopedTechId);
      }
      if (params.status) {
        whereParts.push("LOWER(j.status) = LOWER(?)");
        whereParams.push(params.status);
      }
      if (params.serviceTypeId) {
        whereParts.push("j.service_type_id = ?");
        whereParams.push(params.serviceTypeId);
      }
      if (params.techId && !fieldScopedTechId) {
        whereParts.push(jobAssignedToTechSql("j"));
        whereParams.push(params.techId, params.techId);
      }
      if (params.customerId) {
        whereParts.push("j.customer_id = ?");
        whereParams.push(params.customerId);
      }
      if (params.dispatchSource) {
        whereParts.push(
          `(json_valid(COALESCE(j.custom_fields, '')) = 1 AND (LOWER(TRIM(CAST(COALESCE(json_extract(j.custom_fields, '$.dispatch_source'), '') AS TEXT))) = LOWER(?) OR LOWER(TRIM(CAST(COALESCE(json_extract(j.custom_fields, '$.cf_dispatch_source'), '') AS TEXT))) = LOWER(?)))`,
        );
        whereParams.push(params.dispatchSource, params.dispatchSource);
      }
      const effectiveDateExpr = "substr(COALESCE(NULLIF(j.scheduled_date, ''), j.created_at), 1, 10)";
      if (params.dateFrom) {
        whereParts.push(`${effectiveDateExpr} >= ?`);
        whereParams.push(params.dateFrom);
      }
      if (params.dateTo) {
        whereParts.push(`${effectiveDateExpr} <= ?`);
        whereParams.push(params.dateTo);
      }

      // Field / text matching
      if (customKey) {
        const pred = buildSpecificCustomFieldPredicate("j.custom_fields", customKey, qLower, escapedLike, normLike);
        whereParts.push(pred.sql);
        whereParams.push(...pred.params);
      } else if (rawField !== "any") {
        const orList: Array<{ sql: string; params: unknown[] }> = [];
        if (!qLower) {
          switch (rawField) {
            case "identifier":
              orList.push({ sql: "TRIM(COALESCE(j.identifier, '')) != ''", params: [] });
              break;
            case "warranty_claim_number":
              orList.push({ sql: "TRIM(COALESCE(j.warranty_claim_number, '')) != ''", params: [] });
              break;
            case "approval_number":
              orList.push({ sql: "TRIM(COALESCE(j.approval_number, '')) != ''", params: [] });
              break;
            case "serial_number":
              orList.push({ sql: "TRIM(COALESCE(j.serial_number, '')) != ''", params: [] });
              orList.push({ sql: "TRIM(COALESCE(a.serial_number, '')) != ''", params: [] });
              break;
            case "model_number":
              orList.push({ sql: "TRIM(COALESCE(j.model_number, '')) != ''", params: [] });
              orList.push({ sql: "TRIM(COALESCE(a.model, '')) != ''", params: [] });
              break;
            case "phone":
              orList.push({ sql: "TRIM(COALESCE(c.phone, '')) != ''", params: [] });
              break;
            case "email":
              orList.push({ sql: "TRIM(COALESCE(c.email, '')) != ''", params: [] });
              break;
            case "address":
              orList.push({ sql: "TRIM(COALESCE(j.address, '')) != ''", params: [] });
              orList.push({ sql: "TRIM(COALESCE(c.address, '')) != ''", params: [] });
              break;
          }
        } else {
          switch (rawField) {
            case "identifier":
              orList.push(buildTextPredicate("j.identifier", escapedLike, normLike, true));
              break;
            case "warranty_claim_number":
              orList.push(buildTextPredicate("j.warranty_claim_number", escapedLike, normLike, true));
              break;
            case "approval_number":
              orList.push(buildTextPredicate("j.approval_number", escapedLike, normLike, true));
              break;
            case "serial_number":
              orList.push(buildTextPredicate("j.serial_number", escapedLike, normLike, true));
              orList.push(buildTextPredicate("a.serial_number", escapedLike, normLike, true));
              break;
            case "model_number":
              orList.push(buildTextPredicate("j.model_number", escapedLike, normLike, true));
              orList.push(buildTextPredicate("a.model", escapedLike, normLike, true));
              break;
            case "phone":
              orList.push(buildTextPredicate("c.phone", escapedLike, normLike, true));
              break;
            case "email":
              orList.push(buildTextPredicate("c.email", escapedLike, null, false));
              break;
            case "address":
              orList.push(buildTextPredicate("j.address", escapedLike, null, false));
              orList.push(buildTextPredicate("c.address", escapedLike, null, false));
              orList.push(buildTextPredicate("c.city", escapedLike, null, false));
              break;
          }
        }
        if (orList.length > 0) {
          const combined = combineOr(orList);
          whereParts.push(combined.sql);
          whereParams.push(...combined.params);
        }
      } else if (qLower) {
        const orList: Array<{ sql: string; params: unknown[] }> = [
          buildTextPredicate("j.identifier", escapedLike, normLike, true),
          buildTextPredicate("j.warranty_claim_number", escapedLike, normLike, true),
          buildTextPredicate("j.approval_number", escapedLike, normLike, true),
          buildTextPredicate("j.serial_number", escapedLike, normLike, true),
          buildTextPredicate("j.model_number", escapedLike, normLike, true),
          buildTextPredicate("j.address", escapedLike, null, false),
          buildTextPredicate("j.notes", escapedLike, null, false),
          buildTextPredicate("j.completion_notes", escapedLike, null, false),
          buildTextPredicate("j.status", escapedLike, null, false),
          buildTextPredicate("st.name", escapedLike, null, false),
          buildTextPredicate("c.name", escapedLike, null, false),
          buildTextPredicate("c.phone", escapedLike, normLike, true),
          buildTextPredicate("c.email", escapedLike, null, false),
          buildTextPredicate("c.address", escapedLike, null, false),
          buildTextPredicate("a.serial_number", escapedLike, normLike, true),
          buildTextPredicate("a.model", escapedLike, normLike, true),
          buildTextPredicate("a.manufacturer", escapedLike, null, false),
          buildTextPredicate("a.name", escapedLike, null, false),
          buildAnyCustomFieldPredicate("j.custom_fields", escapedLike, normLike),
        ];
        const combined = combineOr(orList);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      }

      const fromJoin = `
        FROM jobs j
        LEFT JOIN customers c ON c.id = j.customer_id
        LEFT JOIN service_types st ON st.id = j.service_type_id
        LEFT JOIN assets a ON a.id = j.asset_id
        LEFT JOIN technicians t ON t.id = j.technician_id
      `;
      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

      const countRow = await get<{ cnt: number }>(`SELECT COUNT(*) AS cnt ${fromJoin} ${whereSql}`, whereParams);
      const count = Number(countRow?.cnt || 0);
      if (count === 0 || (scope !== "all" && scope !== "jobs")) {
        return { count, rows: [] as Record<string, unknown>[] };
      }

      const rawRows = await query<Record<string, unknown>>(
        `SELECT j.id, j.identifier, j.status, j.scheduled_date, j.created_at, j.address,
                j.customer_id, j.technician_id, t.name AS technician_name,
                j.warranty_claim_number, j.approval_number, j.serial_number AS job_serial_number,
                j.model_number AS job_model_number, j.notes, j.completion_notes, j.custom_fields,
                c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
                c.address AS customer_address, c.city AS customer_city,
                st.name AS service_type_name,
                a.serial_number AS asset_serial_number, a.model AS asset_model,
                a.manufacturer AS asset_manufacturer, a.name AS asset_name
         ${fromJoin}
         ${whereSql}
         ORDER BY ${effectiveDateExpr} DESC, j.created_at DESC
         LIMIT ?`,
        [...whereParams, params.limit],
      );

      const rows = rawRows.map((r) => {
        let matchedField: string | undefined;
        let matchedValue: string | undefined;

        const pick = (label: string, val: unknown, useNorm = false): boolean => {
          if (matchesTextOrCode(val, qLower, normQ, useNorm)) {
            matchedField = label;
            matchedValue = truncateMatchValue(val);
            return true;
          }
          return false;
        };

        if (customKey) {
          const cfHit = findCustomFieldMatch(r.custom_fields, qLower, normQ, customKey, labelMaps.job);
          if (cfHit) {
            matchedField = cfHit.matchedField;
            matchedValue = cfHit.matchedValue;
          }
        } else if (rawField !== "any") {
          switch (rawField) {
            case "identifier":
              pick("Ticket #", r.identifier, true);
              break;
            case "warranty_claim_number":
              pick("Warranty #", r.warranty_claim_number, true);
              break;
            case "approval_number":
              pick("Approval #", r.approval_number, true);
              break;
            case "serial_number":
              pick("Serial #", r.asset_serial_number, true) || pick("Serial #", r.job_serial_number, true);
              break;
            case "model_number":
              pick("Model #", r.asset_model, true) || pick("Model #", r.job_model_number, true);
              break;
            case "phone":
              pick("Customer Phone", r.customer_phone, true);
              break;
            case "email":
              pick("Customer Email", r.customer_email, false);
              break;
            case "address":
              pick("Address", r.address, false) || pick("Customer Address", r.customer_address, false) || pick("City", r.customer_city, false);
              break;
          }
        } else if (qLower) {
          pick("Ticket #", r.identifier, true) ||
            pick("Warranty #", r.warranty_claim_number, true) ||
            pick("Approval #", r.approval_number, true) ||
            pick("Serial #", r.asset_serial_number, true) ||
            pick("Serial #", r.job_serial_number, true) ||
            pick("Model #", r.asset_model, true) ||
            pick("Model #", r.job_model_number, true) ||
            pick("Customer", r.customer_name, false) ||
            pick("Customer Phone", r.customer_phone, true) ||
            pick("Customer Email", r.customer_email, false) ||
            pick("Service Type", r.service_type_name, false) ||
            pick("Equipment", r.asset_name, false) ||
            pick("Manufacturer", r.asset_manufacturer, false) ||
            pick("Address", r.address, false) ||
            pick("Customer Address", r.customer_address, false) ||
            (() => {
              const cfHit = findCustomFieldMatch(r.custom_fields, qLower, normQ, null, labelMaps.job);
              if (cfHit) {
                matchedField = cfHit.matchedField;
                matchedValue = cfHit.matchedValue;
                return true;
              }
              return false;
            })() ||
            pick("Notes", r.notes, false) ||
            pick("Completion Notes", r.completion_notes, false) ||
            pick("Status", r.status, false);
        } else if (params.dispatchSource) {
          matchedField = "Dispatch Source";
          matchedValue = truncateMatchValue(params.dispatchSource);
        } else if (params.status) {
          matchedField = "Status";
          matchedValue = truncateMatchValue(r.status);
        }

        return {
          id: r.id,
          identifier: r.identifier,
          status: r.status,
          scheduled_date: r.scheduled_date,
          address: r.address,
          warranty_claim_number: r.warranty_claim_number || "",
          approval_number: r.approval_number || "",
          customer_id: r.customer_id || "",
          customer_name: r.customer_name || "",
          technician_id: r.technician_id ?? null,
          technician_name: r.technician_name || "",
          service_type_name: r.service_type_name || "",
          ...(matchedField ? { matchedField, matchedValue } : {}),
        };
      });

      return { count, rows };
    };

    // ── 2. CUSTOMERS ──────────────────────────────────────────────────
    const runCustomersSearch = async () => {
      if (!canReadCustomers || hasTicketFilters) return { count: 0, rows: [] as Record<string, unknown>[] };
      if (
        !customKey &&
        rawField !== "any" &&
        rawField !== "phone" &&
        rawField !== "email" &&
        rawField !== "address"
      ) {
        return { count: 0, rows: [] as Record<string, unknown>[] };
      }

      const whereParts: string[] = [];
      const whereParams: unknown[] = [];

      if (fieldScopedTechId) {
        whereParts.push(
          `EXISTS (SELECT 1 FROM jobs j_scope WHERE j_scope.customer_id = customers.id AND ${jobAssignedToTechSql("j_scope")})`,
        );
        whereParams.push(fieldScopedTechId, fieldScopedTechId);
      }

      if (customKey) {
        const pred = buildSpecificCustomFieldPredicate("custom_fields", customKey, qLower, escapedLike, normLike);
        whereParts.push(pred.sql);
        whereParams.push(...pred.params);
      } else if (rawField !== "any") {
        const orList: Array<{ sql: string; params: unknown[] }> = [];
        if (!qLower) {
          if (rawField === "phone") orList.push({ sql: "TRIM(COALESCE(phone, '')) != ''", params: [] });
          if (rawField === "email") orList.push({ sql: "TRIM(COALESCE(email, '')) != ''", params: [] });
          if (rawField === "address") {
            orList.push({ sql: "TRIM(COALESCE(address, '')) != ''", params: [] });
            orList.push({ sql: "TRIM(COALESCE(city, '')) != ''", params: [] });
          }
        } else {
          if (rawField === "phone") orList.push(buildTextPredicate("phone", escapedLike, normLike, true));
          if (rawField === "email") orList.push(buildTextPredicate("email", escapedLike, null, false));
          if (rawField === "address") {
            orList.push(buildTextPredicate("address", escapedLike, null, false));
            orList.push(buildTextPredicate("city", escapedLike, null, false));
            orList.push(buildTextPredicate("state", escapedLike, null, false));
            orList.push(buildTextPredicate("zip", escapedLike, normLike, true));
          }
        }
        const combined = combineOr(orList);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      } else if (qLower) {
        const combined = combineOr([
          buildTextPredicate("name", escapedLike, null, false),
          buildTextPredicate("phone", escapedLike, normLike, true),
          buildTextPredicate("email", escapedLike, null, false),
          buildTextPredicate("address", escapedLike, null, false),
          buildTextPredicate("city", escapedLike, null, false),
          buildTextPredicate("state", escapedLike, null, false),
          buildTextPredicate("zip", escapedLike, normLike, true),
          buildTextPredicate("notes", escapedLike, null, false),
          buildAnyCustomFieldPredicate("custom_fields", escapedLike, normLike),
        ]);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      }

      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
      const countRow = await get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM customers ${whereSql}`, whereParams);
      const count = Number(countRow?.cnt || 0);
      if (count === 0 || (scope !== "all" && scope !== "customers")) {
        return { count, rows: [] as Record<string, unknown>[] };
      }

      const rawRows = await query<Record<string, unknown>>(
        `SELECT id, name, phone, email, address, city, state, zip, notes, custom_fields
         FROM customers
         ${whereSql}
         ORDER BY name ASC
         LIMIT ?`,
        [...whereParams, params.limit],
      );

      const rows = rawRows.map((r) => {
        let matchedField: string | undefined;
        let matchedValue: string | undefined;
        const pick = (label: string, val: unknown, useNorm = false): boolean => {
          if (matchesTextOrCode(val, qLower, normQ, useNorm)) {
            matchedField = label;
            matchedValue = truncateMatchValue(val);
            return true;
          }
          return false;
        };

        if (customKey) {
          const cfHit = findCustomFieldMatch(r.custom_fields, qLower, normQ, customKey, labelMaps.customer);
          if (cfHit) {
            matchedField = cfHit.matchedField;
            matchedValue = cfHit.matchedValue;
          }
        } else if (rawField === "phone") {
          pick("Phone", r.phone, true);
        } else if (rawField === "email") {
          pick("Email", r.email, false);
        } else if (rawField === "address") {
          pick("Address", r.address, false) || pick("City", r.city, false) || pick("State", r.state, false) || pick("ZIP", r.zip, true);
        } else if (qLower) {
          pick("Name", r.name, false) ||
            pick("Phone", r.phone, true) ||
            pick("Email", r.email, false) ||
            pick("Address", r.address, false) ||
            pick("City", r.city, false) ||
            pick("State", r.state, false) ||
            pick("ZIP", r.zip, true) ||
            (() => {
              const cfHit = findCustomFieldMatch(r.custom_fields, qLower, normQ, null, labelMaps.customer);
              if (cfHit) {
                matchedField = cfHit.matchedField;
                matchedValue = cfHit.matchedValue;
                return true;
              }
              return false;
            })() ||
            pick("Notes", r.notes, false);
        }

        return {
          id: r.id,
          name: r.name,
          phone: r.phone || "",
          email: r.email || "",
          address: r.address || "",
          city: r.city || "",
          ...(matchedField ? { matchedField, matchedValue } : {}),
        };
      });

      return { count, rows };
    };

    // ── 3. ASSETS ─────────────────────────────────────────────────────
    const runAssetsSearch = async () => {
      if (!canReadAssets || hasTicketFilters) return { count: 0, rows: [] as Record<string, unknown>[] };
      if (
        !customKey &&
        rawField !== "any" &&
        rawField !== "serial_number" &&
        rawField !== "model_number" &&
        rawField !== "address"
      ) {
        return { count: 0, rows: [] as Record<string, unknown>[] };
      }

      const whereParts: string[] = [];
      const whereParams: unknown[] = [];

      if (fieldScopedTechId) {
        whereParts.push(
          `(EXISTS (SELECT 1 FROM jobs j_scope WHERE j_scope.asset_id = a.id AND ${jobAssignedToTechSql("j_scope")}) OR (NOT EXISTS (SELECT 1 FROM jobs j_other WHERE j_other.asset_id = a.id) AND EXISTS (SELECT 1 FROM jobs j_cust WHERE j_cust.customer_id = a.customer_id AND ${jobAssignedToTechSql("j_cust")})))`,
        );
        whereParams.push(fieldScopedTechId, fieldScopedTechId, fieldScopedTechId, fieldScopedTechId);
      }

      if (customKey) {
        const pred = buildSpecificCustomFieldPredicate("a.custom_fields", customKey, qLower, escapedLike, normLike);
        whereParts.push(pred.sql);
        whereParams.push(...pred.params);
      } else if (rawField !== "any") {
        const orList: Array<{ sql: string; params: unknown[] }> = [];
        if (!qLower) {
          if (rawField === "serial_number") orList.push({ sql: "TRIM(COALESCE(a.serial_number, '')) != ''", params: [] });
          if (rawField === "model_number") orList.push({ sql: "TRIM(COALESCE(a.model, '')) != ''", params: [] });
          if (rawField === "address") {
            orList.push({ sql: "TRIM(COALESCE(s.address, '')) != ''", params: [] });
            orList.push({ sql: "TRIM(COALESCE(s.name, '')) != ''", params: [] });
          }
        } else {
          if (rawField === "serial_number") orList.push(buildTextPredicate("a.serial_number", escapedLike, normLike, true));
          if (rawField === "model_number") orList.push(buildTextPredicate("a.model", escapedLike, normLike, true));
          if (rawField === "address") {
            orList.push(buildTextPredicate("s.address", escapedLike, null, false));
            orList.push(buildTextPredicate("s.name", escapedLike, null, false));
          }
        }
        const combined = combineOr(orList);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      } else if (qLower) {
        const combined = combineOr([
          buildTextPredicate("a.name", escapedLike, null, false),
          buildTextPredicate("a.serial_number", escapedLike, normLike, true),
          buildTextPredicate("a.manufacturer", escapedLike, null, false),
          buildTextPredicate("a.model", escapedLike, normLike, true),
          buildTextPredicate("a.status", escapedLike, null, false),
          buildTextPredicate("a.notes", escapedLike, null, false),
          buildTextPredicate("c.name", escapedLike, null, false),
          buildTextPredicate("s.name", escapedLike, null, false),
          buildTextPredicate("s.address", escapedLike, null, false),
          buildAnyCustomFieldPredicate("a.custom_fields", escapedLike, normLike),
        ]);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      }

      const fromJoin = `
        FROM assets a
        LEFT JOIN customers c ON c.id = a.customer_id
        LEFT JOIN sites s ON s.id = a.site_id
      `;
      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
      const countRow = await get<{ cnt: number }>(`SELECT COUNT(*) AS cnt ${fromJoin} ${whereSql}`, whereParams);
      const count = Number(countRow?.cnt || 0);
      if (count === 0 || (scope !== "all" && scope !== "assets")) {
        return { count, rows: [] as Record<string, unknown>[] };
      }

      const rawRows = await query<Record<string, unknown>>(
        `SELECT a.id, a.name, a.serial_number, a.manufacturer, a.model, a.status, a.notes, a.custom_fields,
                c.name AS customer_name, s.name AS site_name, s.address AS site_address
         ${fromJoin}
         ${whereSql}
         ORDER BY a.name ASC
         LIMIT ?`,
        [...whereParams, params.limit],
      );

      const rows = rawRows.map((r) => {
        let matchedField: string | undefined;
        let matchedValue: string | undefined;
        const pick = (label: string, val: unknown, useNorm = false): boolean => {
          if (matchesTextOrCode(val, qLower, normQ, useNorm)) {
            matchedField = label;
            matchedValue = truncateMatchValue(val);
            return true;
          }
          return false;
        };

        if (customKey) {
          const cfHit = findCustomFieldMatch(r.custom_fields, qLower, normQ, customKey, labelMaps.asset);
          if (cfHit) {
            matchedField = cfHit.matchedField;
            matchedValue = cfHit.matchedValue;
          }
        } else if (rawField === "serial_number") {
          pick("Serial #", r.serial_number, true);
        } else if (rawField === "model_number") {
          pick("Model #", r.model, true);
        } else if (rawField === "address") {
          pick("Site Address", r.site_address, false) || pick("Site", r.site_name, false);
        } else if (qLower) {
          pick("Serial #", r.serial_number, true) ||
            pick("Model #", r.model, true) ||
            pick("Equipment", r.name, false) ||
            pick("Manufacturer", r.manufacturer, false) ||
            pick("Customer", r.customer_name, false) ||
            pick("Site", r.site_name, false) ||
            pick("Site Address", r.site_address, false) ||
            (() => {
              const cfHit = findCustomFieldMatch(r.custom_fields, qLower, normQ, null, labelMaps.asset);
              if (cfHit) {
                matchedField = cfHit.matchedField;
                matchedValue = cfHit.matchedValue;
                return true;
              }
              return false;
            })() ||
            pick("Notes", r.notes, false) ||
            pick("Status", r.status, false);
        }

        return {
          id: r.id,
          name: r.name,
          serial_number: r.serial_number || "",
          manufacturer: r.manufacturer || "",
          model: r.model || "",
          status: r.status,
          customer_name: r.customer_name || "",
          site_name: r.site_name || "",
          ...(matchedField ? { matchedField, matchedValue } : {}),
        };
      });

      return { count, rows };
    };

    // ── 4. QUOTES ─────────────────────────────────────────────────────
    const runQuotesSearch = async () => {
      if (!canReadQuotes || hasTicketFilters) return { count: 0, rows: [] as Record<string, unknown>[] };
      if (
        customKey ||
        (rawField !== "any" &&
          rawField !== "identifier" &&
          rawField !== "warranty_claim_number" &&
          rawField !== "approval_number")
      ) {
        return { count: 0, rows: [] as Record<string, unknown>[] };
      }

      const whereParts: string[] = [];
      const whereParams: unknown[] = [];

      if (fieldScopedTechId) {
        whereParts.push(
          `((q.job_id IS NOT NULL AND EXISTS (SELECT 1 FROM jobs j_scope WHERE j_scope.id = q.job_id AND ${jobAssignedToTechSql("j_scope")})) OR (q.converted_job_id IS NOT NULL AND EXISTS (SELECT 1 FROM jobs j_scope WHERE j_scope.id = q.converted_job_id AND ${jobAssignedToTechSql("j_scope")})) OR (q.job_id IS NULL AND q.converted_job_id IS NULL AND EXISTS (SELECT 1 FROM jobs j_scope WHERE j_scope.customer_id = q.customer_id AND ${jobAssignedToTechSql("j_scope")})))`,
        );
        whereParams.push(
          fieldScopedTechId,
          fieldScopedTechId,
          fieldScopedTechId,
          fieldScopedTechId,
          fieldScopedTechId,
          fieldScopedTechId,
        );
      }

      if (rawField !== "any") {
        const orList: Array<{ sql: string; params: unknown[] }> = [];
        if (!qLower) {
          if (rawField === "identifier") orList.push({ sql: "TRIM(COALESCE(q.identifier, '')) != ''", params: [] });
          if (rawField === "warranty_claim_number") orList.push({ sql: "TRIM(COALESCE(j.warranty_claim_number, '')) != ''", params: [] });
          if (rawField === "approval_number") orList.push({ sql: "TRIM(COALESCE(j.approval_number, '')) != ''", params: [] });
        } else {
          if (rawField === "identifier") {
            orList.push(buildTextPredicate("q.identifier", escapedLike, normLike, true));
            orList.push(buildTextPredicate("j.identifier", escapedLike, normLike, true));
          }
          if (rawField === "warranty_claim_number") {
            orList.push(buildTextPredicate("j.warranty_claim_number", escapedLike, normLike, true));
          }
          if (rawField === "approval_number") {
            orList.push(buildTextPredicate("j.approval_number", escapedLike, normLike, true));
          }
        }
        const combined = combineOr(orList);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      } else if (qLower) {
        const combined = combineOr([
          buildTextPredicate("q.identifier", escapedLike, normLike, true),
          buildTextPredicate("q.title", escapedLike, null, false),
          buildTextPredicate("c.name", escapedLike, null, false),
          buildTextPredicate("j.identifier", escapedLike, normLike, true),
          buildTextPredicate("j.warranty_claim_number", escapedLike, normLike, true),
          buildTextPredicate("j.approval_number", escapedLike, normLike, true),
        ]);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      }

      const fromJoin = `
        FROM quotes q
        LEFT JOIN customers c ON c.id = q.customer_id
        LEFT JOIN jobs j ON j.id = q.job_id
      `;
      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
      const countRow = await get<{ cnt: number }>(`SELECT COUNT(*) AS cnt ${fromJoin} ${whereSql}`, whereParams);
      const count = Number(countRow?.cnt || 0);
      if (count === 0 || (scope !== "all" && scope !== "quotes")) {
        return { count, rows: [] as Record<string, unknown>[] };
      }

      const rawRows = await query<Record<string, unknown>>(
        `SELECT q.id, q.identifier, q.title, q.status, c.name AS customer_name,
                j.identifier AS job_identifier, j.warranty_claim_number AS job_warranty_claim_number,
                j.approval_number AS job_approval_number
         ${fromJoin}
         ${whereSql}
         ORDER BY q.created_at DESC
         LIMIT ?`,
        [...whereParams, params.limit],
      );

      const rows = rawRows.map((r) => {
        let matchedField: string | undefined;
        let matchedValue: string | undefined;
        const pick = (label: string, val: unknown, useNorm = false): boolean => {
          if (matchesTextOrCode(val, qLower, normQ, useNorm)) {
            matchedField = label;
            matchedValue = truncateMatchValue(val);
            return true;
          }
          return false;
        };

        if (rawField === "warranty_claim_number") {
          pick("Job Warranty #", r.job_warranty_claim_number, true);
        } else if (rawField === "approval_number") {
          pick("Job Approval #", r.job_approval_number, true);
        } else if (rawField === "identifier") {
          pick("Quote #", r.identifier, true) || pick("Ticket #", r.job_identifier, true);
        } else if (qLower) {
          pick("Quote #", r.identifier, true) ||
            pick("Job Warranty #", r.job_warranty_claim_number, true) ||
            pick("Job Approval #", r.job_approval_number, true) ||
            pick("Ticket #", r.job_identifier, true) ||
            pick("Title", r.title, false) ||
            pick("Customer", r.customer_name, false);
        }

        return {
          id: r.id,
          identifier: r.identifier,
          title: r.title,
          status: r.status,
          customer_name: r.customer_name || "",
          ...(matchedField ? { matchedField, matchedValue } : {}),
        };
      });

      return { count, rows };
    };

    // ── 5. INVOICES ───────────────────────────────────────────────────
    const runInvoicesSearch = async () => {
      if (!canReadInvoices || hasTicketFilters) return { count: 0, rows: [] as Record<string, unknown>[] };
      if (
        customKey ||
        (rawField !== "any" &&
          rawField !== "identifier" &&
          rawField !== "warranty_claim_number" &&
          rawField !== "approval_number")
      ) {
        return { count: 0, rows: [] as Record<string, unknown>[] };
      }

      const whereParts: string[] = [];
      const whereParams: unknown[] = [];

      if (fieldScopedTechId) {
        whereParts.push(
          `EXISTS (SELECT 1 FROM jobs j_scope WHERE j_scope.id = i.job_id AND ${jobAssignedToTechSql("j_scope")})`,
        );
        whereParams.push(fieldScopedTechId, fieldScopedTechId);
      }

      if (rawField !== "any") {
        const orList: Array<{ sql: string; params: unknown[] }> = [];
        if (!qLower) {
          if (rawField === "identifier") orList.push({ sql: "TRIM(COALESCE(i.identifier, '')) != ''", params: [] });
          if (rawField === "warranty_claim_number") orList.push({ sql: "TRIM(COALESCE(j.warranty_claim_number, '')) != ''", params: [] });
          if (rawField === "approval_number") orList.push({ sql: "TRIM(COALESCE(j.approval_number, '')) != ''", params: [] });
        } else {
          if (rawField === "identifier") {
            orList.push(buildTextPredicate("i.identifier", escapedLike, normLike, true));
            orList.push(buildTextPredicate("j.identifier", escapedLike, normLike, true));
          }
          if (rawField === "warranty_claim_number") {
            orList.push(buildTextPredicate("j.warranty_claim_number", escapedLike, normLike, true));
          }
          if (rawField === "approval_number") {
            orList.push(buildTextPredicate("j.approval_number", escapedLike, normLike, true));
          }
        }
        const combined = combineOr(orList);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      } else if (qLower) {
        const combined = combineOr([
          buildTextPredicate("i.identifier", escapedLike, normLike, true),
          buildTextPredicate("c.name", escapedLike, null, false),
          buildTextPredicate("j.identifier", escapedLike, normLike, true),
          buildTextPredicate("j.warranty_claim_number", escapedLike, normLike, true),
          buildTextPredicate("j.approval_number", escapedLike, normLike, true),
        ]);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      }

      const fromJoin = `
        FROM invoices i
        LEFT JOIN customers c ON c.id = i.customer_id
        LEFT JOIN jobs j ON j.id = i.job_id
      `;
      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
      const countRow = await get<{ cnt: number }>(`SELECT COUNT(*) AS cnt ${fromJoin} ${whereSql}`, whereParams);
      const count = Number(countRow?.cnt || 0);
      if (count === 0 || (scope !== "all" && scope !== "invoices")) {
        return { count, rows: [] as Record<string, unknown>[] };
      }

      const rawRows = await query<Record<string, unknown>>(
        `SELECT i.id, i.identifier, i.status, i.total, i.due_date, c.name AS customer_name,
                j.identifier AS job_identifier, j.warranty_claim_number AS job_warranty_claim_number,
                j.approval_number AS job_approval_number
         ${fromJoin}
         ${whereSql}
         ORDER BY i.created_at DESC
         LIMIT ?`,
        [...whereParams, params.limit],
      );

      const rows = rawRows.map((r) => {
        let matchedField: string | undefined;
        let matchedValue: string | undefined;
        const pick = (label: string, val: unknown, useNorm = false): boolean => {
          if (matchesTextOrCode(val, qLower, normQ, useNorm)) {
            matchedField = label;
            matchedValue = truncateMatchValue(val);
            return true;
          }
          return false;
        };

        if (rawField === "warranty_claim_number") {
          pick("Job Warranty #", r.job_warranty_claim_number, true);
        } else if (rawField === "approval_number") {
          pick("Job Approval #", r.job_approval_number, true);
        } else if (rawField === "identifier") {
          pick("Invoice #", r.identifier, true) || pick("Ticket #", r.job_identifier, true);
        } else if (qLower) {
          pick("Invoice #", r.identifier, true) ||
            pick("Job Warranty #", r.job_warranty_claim_number, true) ||
            pick("Job Approval #", r.job_approval_number, true) ||
            pick("Ticket #", r.job_identifier, true) ||
            pick("Customer", r.customer_name, false);
        }

        return {
          id: r.id,
          identifier: r.identifier,
          status: r.status,
          total: r.total,
          due_date: r.due_date || "",
          customer_name: r.customer_name || "",
          ...(matchedField ? { matchedField, matchedValue } : {}),
        };
      });

      return { count, rows };
    };

    // ── 6. MATERIALS ──────────────────────────────────────────────────
    const runMaterialsSearch = async () => {
      if (!canReadMaterials || hasTicketFilters) return { count: 0, rows: [] as Record<string, unknown>[] };
      if (!customKey && rawField !== "any" && rawField !== "identifier" && rawField !== "model_number") {
        return { count: 0, rows: [] as Record<string, unknown>[] };
      }

      const whereParts: string[] = [];
      const whereParams: unknown[] = [];

      if (customKey) {
        const pred = buildSpecificCustomFieldPredicate("custom_fields", customKey, qLower, escapedLike, normLike);
        whereParts.push(pred.sql);
        whereParams.push(...pred.params);
      } else if (rawField !== "any") {
        const orList: Array<{ sql: string; params: unknown[] }> = [];
        if (!qLower) {
          orList.push({ sql: "TRIM(COALESCE(sku, '')) != ''", params: [] });
          orList.push({ sql: "TRIM(COALESCE(part_number, '')) != ''", params: [] });
          orList.push({ sql: "TRIM(COALESCE(part_code, '')) != ''", params: [] });
        } else {
          orList.push(buildTextPredicate("sku", escapedLike, normLike, true));
          orList.push(buildTextPredicate("part_number", escapedLike, normLike, true));
          orList.push(buildTextPredicate("part_code", escapedLike, normLike, true));
          orList.push(buildTextPredicate("alternate_mpns", escapedLike, normLike, true));
        }
        const combined = combineOr(orList);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      } else if (qLower) {
        const combined = combineOr([
          buildTextPredicate("name", escapedLike, null, false),
          buildTextPredicate("sku", escapedLike, normLike, true),
          buildTextPredicate("part_number", escapedLike, normLike, true),
          buildTextPredicate("part_code", escapedLike, normLike, true),
          buildTextPredicate("alternate_mpns", escapedLike, normLike, true),
          buildTextPredicate("supplier", escapedLike, null, false),
          buildAnyCustomFieldPredicate("custom_fields", escapedLike, normLike),
        ]);
        whereParts.push(combined.sql);
        whereParams.push(...combined.params);
      }

      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
      const countRow = await get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM materials ${whereSql}`, whereParams);
      const count = Number(countRow?.cnt || 0);
      if (count === 0 || (scope !== "all" && scope !== "materials")) {
        return { count, rows: [] as Record<string, unknown>[] };
      }

      const rawRows = await query<Record<string, unknown>>(
        `SELECT id, name, sku, part_number, part_code, alternate_mpns, supplier, in_stock, unit,
                retail_price, unit_cost, markup_pct, custom_fields
         FROM materials
         ${whereSql}
         ORDER BY name ASC
         LIMIT ?`,
        [...whereParams, params.limit],
      );

      const rows = rawRows.map((r) => {
        let matchedField: string | undefined;
        let matchedValue: string | undefined;
        const pick = (label: string, val: unknown, useNorm = false): boolean => {
          if (matchesTextOrCode(val, qLower, normQ, useNorm)) {
            matchedField = label;
            matchedValue = truncateMatchValue(val);
            return true;
          }
          return false;
        };

        if (customKey) {
          const cfHit = findCustomFieldMatch(r.custom_fields, qLower, normQ, customKey, labelMaps.material);
          if (cfHit) {
            matchedField = cfHit.matchedField;
            matchedValue = cfHit.matchedValue;
          }
        } else if (rawField !== "any") {
          pick("Part #", r.part_number, true) ||
            pick("SKU", r.sku, true) ||
            pick("Part Code", r.part_code, true) ||
            pick("Alt MPN", r.alternate_mpns, true);
        } else if (qLower) {
          pick("Part #", r.part_number, true) ||
            pick("SKU", r.sku, true) ||
            pick("Part Code", r.part_code, true) ||
            pick("Alt MPN", r.alternate_mpns, true) ||
            pick("Part Name", r.name, false) ||
            pick("Supplier", r.supplier, false) ||
            (() => {
              const cfHit = findCustomFieldMatch(r.custom_fields, qLower, normQ, null, labelMaps.material);
              if (cfHit) {
                matchedField = cfHit.matchedField;
                matchedValue = cfHit.matchedValue;
                return true;
              }
              return false;
            })();
        }

        return {
          id: r.id,
          name: r.name,
          sku: r.sku || "",
          part_number: r.part_number || "",
          part_code: r.part_code || "",
          supplier: r.supplier || "",
          in_stock: Number(r.in_stock || 0),
          unit: r.unit || "ea",
          retail_price: Number(r.retail_price || 0),
          unit_cost: Number(r.unit_cost || 0),
          markup_pct: r.markup_pct ?? null,
          ...(matchedField ? { matchedField, matchedValue } : {}),
        };
      });

      return { count, rows };
    };

    const [jobsRes, customersRes, assetsRes, quotesRes, invoicesRes, materialsRes] = await Promise.all([
      runJobsSearch(),
      runCustomersSearch(),
      runAssetsSearch(),
      runQuotesSearch(),
      runInvoicesSearch(),
      runMaterialsSearch(),
    ]);

    const payload = {
      jobs: jobsRes.rows,
      customers: customersRes.rows,
      assets: assetsRes.rows,
      quotes: quotesRes.rows,
      invoices: invoicesRes.rows,
      materials: materialsRes.rows,
      counts: {
        jobs: jobsRes.count,
        customers: customersRes.count,
        assets: assetsRes.count,
        quotes: quotesRes.count,
        invoices: invoicesRes.count,
        materials: materialsRes.count,
      },
    };

    return c.json(redactWholesaleFields(payload, allowCosts), 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 13. STRIPE ONLINE PORTAL PAYMENTS & WEBHOOK RECONCILIATION
// ════════════════════════════════════════════════════════════════════

async function recordVerifiedStripePayment(params: {
  paymentId?: string | null;
  invoiceId: string;
  amountDollars: number;
  sessionId: string;
  paymentIntentId?: string | null;
}) {
  const inv = await get<{ id: string; job_id: string | null; total: number; status: string }>(
    "SELECT id, job_id, total, status FROM invoices WHERE id = ?",
    [params.invoiceId],
  );
  if (!inv || inv.status === "cancelled") return null;

  const amountCents = Math.round(params.amountDollars * 100);
  if (amountCents <= 0) return null;

  await finalizeVerifiedStripePayment({
    paymentId: params.paymentId ?? null,
    ticketId: inv.job_id,
    invoiceId: inv.id,
    amountCents,
    method: "customer_portal",
    checkoutSessionId: params.sessionId,
    paymentIntentId: params.paymentIntentId ?? null,
    collectedByName: "Customer Portal (Stripe)",
    notes: "Online balance payment via Customer Portal",
  });

  return getInvoicePaymentSummary(inv.id, Number(inv.total || 0), inv.status);
}

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/settings/payments",
    responses: {
      200: { description: "Stripe configuration status (write-only, Admin only)", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    return c.json(await getPaymentSettingsSummary(), 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/settings/payments",
    request: {
      body: {
        content: json(
          z.object({
            stripe_secret_key: z.string().trim().max(256).optional(),
            stripe_publishable_key: z.string().trim().max(256).optional(),
            stripe_webhook_secret: z.string().trim().max(256).optional(),
            clear_stripe_key: z.boolean().optional(),
            clear_publishable_key: z.boolean().optional(),
            clear_webhook_secret: z.boolean().optional(),
            stripe_mode: z.enum(["byok", "connect"]).optional(),
            stripe_terminal_location_id: z.string().trim().max(128).nullable().optional(),
            clear_terminal_location_id: z.boolean().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Encrypted Stripe payment settings saved", content: json(z.any()) },
      400: { description: "Invalid key format or mode switch", content: json(ErrorSchema) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");

    if (b.clear_stripe_key) {
      await deleteAppSetting("stripe_secret_key");
    } else if (b.stripe_secret_key !== undefined && b.stripe_secret_key.length > 0) {
      if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/.test(b.stripe_secret_key)) {
        return c.json({ error: "Stripe secret key must start with sk_test_, sk_live_, rk_test_, or rk_live_." }, 400);
      }
      await setEncryptedAppSetting("stripe_secret_key", b.stripe_secret_key);
    }

    if (b.clear_publishable_key) {
      await deleteAppSetting("stripe_publishable_key");
    } else if (b.stripe_publishable_key !== undefined && b.stripe_publishable_key.length > 0) {
      if (!/^pk_(test|live)_[A-Za-z0-9]+$/.test(b.stripe_publishable_key)) {
        return c.json({ error: "Stripe publishable key must start with pk_test_ or pk_live_." }, 400);
      }
      await setEncryptedAppSetting("stripe_publishable_key", b.stripe_publishable_key);
    }

    if (b.clear_webhook_secret) {
      await deleteAppSetting("stripe_webhook_secret");
    } else if (b.stripe_webhook_secret !== undefined && b.stripe_webhook_secret.length > 0) {
      if (!/^whsec_[A-Za-z0-9_]+$/.test(b.stripe_webhook_secret)) {
        return c.json({ error: "Stripe webhook secret must start with whsec_." }, 400);
      }
      await setEncryptedAppSetting("stripe_webhook_secret", b.stripe_webhook_secret);
    }

    if (b.clear_terminal_location_id) {
      await setStripeTerminalLocationId(null);
    } else if (b.stripe_terminal_location_id !== undefined) {
      const locId = (b.stripe_terminal_location_id || "").trim();
      if (!locId) {
        await setStripeTerminalLocationId(null);
      } else {
        if (!/^tml_[A-Za-z0-9_]+$/.test(locId)) {
          return c.json({ error: "Stripe Terminal Location ID must start with tml_." }, 400);
        }
        await setStripeTerminalLocationId(locId);
      }
    }

    if (b.stripe_mode === "connect") {
      const connect = await getStripeConnectSettings();
      if (!connect.connectAccountId) {
        return c.json({ error: "Complete Stripe Connect onboarding before switching to Connect mode." }, 400);
      }
      if (!getPlatformStripeSecretKey()) {
        return c.json({ error: "Platform Stripe Connect key (RIKIN_STRIPE_SECRET_KEY) is not configured on the server." }, 400);
      }
      await setStripeMode("connect");
    } else if (b.stripe_mode === "byok") {
      const byokKey = await getStripeSecretKey();
      if (!byokKey) {
        return c.json({ error: "Save a manual Stripe Secret Key before switching to Manual API Keys (BYOK) mode." }, 400);
      }
      await setStripeMode("byok");
    }

    return c.json({ ok: true, ...(await getPaymentSettingsSummary()) }, 200);
  },
);

fsmSuiteApp.post("/api/portal/:token/invoices/:invoiceId/checkout", async (c) => {
  const token = c.req.param("token");
  const invoiceId = c.req.param("invoiceId");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
    return c.json({ error: "Invalid portal link" }, 400);
  }
  const link = await get<{ customer_id: string; revoked: number; expires_at: string }>(
    "SELECT customer_id, revoked, expires_at FROM portal_tokens WHERE token = ?",
    [token],
  );
  if (!link || link.revoked) return c.json({ error: "This customer link is no longer active." }, 404);
  if (link.expires_at && Date.parse(link.expires_at) < Date.now()) {
    return c.json({ error: "This customer link has expired." }, 410);
  }

  const inv = await get<{
    id: string;
    identifier: string;
    status: string;
    total: number;
    customer_id: string;
    job_id: string | null;
  }>(
    `SELECT id, identifier, status, total, customer_id, job_id
     FROM invoices
     WHERE id = ?
       AND customer_id = ?`,
    [invoiceId, link.customer_id],
  );
  if (!inv || inv.status === "cancelled" || inv.status === "draft") {
    return c.json({ error: "Invoice not found for this customer" }, 404);
  }

  const stripeCtx = await getStripeClientContext();
  const stripe = stripeCtx.stripe;
  const stripeReqOpts = stripeCtx.requestOptions;
  if (!stripe) {
    return c.json({ error: "Online card payments are not configured on the server yet." }, 503);
  }

  await ensureTicketPaymentsSchema();
  await expireStalePendingStripePayments({ invoiceId: inv.id });

  const summary = await getInvoicePaymentSummary(inv.id, Number(inv.total || 0), inv.status);
  if (summary.balance_due <= 0.005) {
    return c.json({ error: "This invoice is already paid in full." }, 400);
  }

  const customer = await get<{ name: string; email: string }>(
    "SELECT name, email FROM customers WHERE id = ?",
    [link.customer_id],
  );
  const branding = await getWorkspaceSettings();
  const currency = resolveStripeCurrency(branding.currency_symbol);
  const unitAmountCents = Math.round(summary.balance_due * 100);
  const origin = resolveSafeAppOrigin(c);

  // Check for an existing pending Customer Portal Checkout Session matching this invoice & exact amount
  const existingPortalPendings = await query<{
    id: string;
    stripe_checkout_session_id: string | null;
    amount_cents: number;
  }>(
    `SELECT id, stripe_checkout_session_id, amount_cents
     FROM ticket_payments
     WHERE invoice_id = ?
       AND method = 'customer_portal'
       AND status = 'pending'
       AND amount_cents = ?
       AND COALESCE(allocation_mode, 'single') = 'single'
       AND stripe_checkout_session_id IS NOT NULL
     ORDER BY collected_at DESC, rowid DESC`,
    [inv.id, unitAmountCents],
  );

  for (const p of existingPortalPendings) {
    if (!p.stripe_checkout_session_id) continue;
    try {
      const liveSession = stripeReqOpts
        ? await stripe.checkout.sessions.retrieve(p.stripe_checkout_session_id, {}, stripeReqOpts)
        : await stripe.checkout.sessions.retrieve(p.stripe_checkout_session_id);
      if (liveSession.payment_status === "paid") {
        const updatedSummary = await recordVerifiedStripePayment({
          paymentId: p.id,
          invoiceId: inv.id,
          amountDollars: Number(liveSession.amount_total || unitAmountCents) / 100,
          sessionId: liveSession.id,
          paymentIntentId:
            typeof liveSession.payment_intent === "string" ? liveSession.payment_intent : null,
        });
        if (inv.job_id) await emitRealtimeEvent({ type: "ticket.updated", id: inv.job_id });
        return c.json(
          {
            already_succeeded: true,
            paid: true,
            payment_id: p.id,
            session_id: liveSession.id,
            amount: summary.balance_due,
            summary: updatedSummary,
          },
          200,
        );
      }
      const isNotExpired = !liveSession.expires_at || liveSession.expires_at * 1000 > Date.now();
      if (liveSession.status === "open" && isNotExpired && liveSession.url) {
        return c.json(
          {
            checkout_url: liveSession.url,
            session_id: liveSession.id,
            payment_id: p.id,
            amount: summary.balance_due,
            reused: true,
          },
          200,
        );
      }
      if (liveSession.status === "expired" || !isNotExpired) {
        await run("UPDATE ticket_payments SET status = 'expired' WHERE id = ? AND status = 'pending'", [
          p.id,
        ]);
      }
    } catch {
      // Proceed to next candidate or create a fresh Checkout Session if retrieval fails
    }
  }

  let isDemo = 0;
  if (inv.job_id) {
    const jRow = await get<{ is_demo: number }>("SELECT COALESCE(is_demo, 0) AS is_demo FROM jobs WHERE id = ?", [
      inv.job_id,
    ]);
    isDemo = Number(jRow?.is_demo || 0) ? 1 : 0;
  }

  const paymentId = randomUUID();
  const portalMeta = {
    payment_id: paymentId,
    ticket_id: inv.job_id || "",
    invoice_id: inv.id,
    invoice_identifier: inv.identifier,
    customer_id: link.customer_id,
    portal_token: token,
    source: "customer_portal",
  };

  try {
    const portalSessionParams = {
      mode: "payment" as const,
      customer_email: customer?.email && customer.email.includes("@") ? customer.email : undefined,
      client_reference_id: inv.id,
      line_items: [
        {
          price_data: {
            currency,
            unit_amount: unitAmountCents,
            product_data: {
              name: `${branding.company_name} — Invoice ${inv.identifier}`,
              description: `Remaining balance for ${customer?.name || "Customer"}`,
            },
          },
          quantity: 1,
        },
      ],
      metadata: portalMeta,
      payment_intent_data: { metadata: portalMeta },
      success_url: `${origin}/portal/${encodeURIComponent(token)}?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/portal/${encodeURIComponent(token)}?payment=cancelled`,
    };
    const session = stripeReqOpts
      ? await stripe.checkout.sessions.create(portalSessionParams, stripeReqOpts)
      : await stripe.checkout.sessions.create(portalSessionParams);

    runInTransactionSync((db) => {
      db.prepare(
        `INSERT INTO ticket_payments
          (id, ticket_id, invoice_id, method, amount_cents, status,
           stripe_checkout_session_id, idempotency_key,
           collected_by_name, collected_at, notes, is_demo, allocation_mode)
         VALUES (?, ?, ?, 'customer_portal', ?, 'pending', ?, ?, 'Customer Portal (Stripe)', datetime('now'), 'Online balance payment via Customer Portal', ?, 'single')`,
      ).run(
        paymentId,
        inv.job_id || null,
        inv.id,
        unitAmountCents,
        session.id,
        `portal_${session.id}`,
        isDemo,
      );
      db.prepare(
        "INSERT OR IGNORE INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)",
      ).run(paymentId, inv.id, unitAmountCents);
    });

    return c.json(
      {
        checkout_url: session.url,
        session_id: session.id,
        payment_id: paymentId,
        amount: summary.balance_due,
      },
      200,
    );
  } catch (err) {
    return c.json({ error: (err as Error).message || "Unable to initialize Stripe Checkout." }, 502);
  }
});

fsmSuiteApp.get("/api/portal/:token/checkout-status", async (c) => {
  const token = c.req.param("token");
  const sessionId = (c.req.query("session_id") || "").trim();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token) || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
    return c.json({ error: "Invalid verification parameters" }, 400);
  }
  const link = await get<{ customer_id: string; revoked: number }>(
    "SELECT customer_id, revoked FROM portal_tokens WHERE token = ?",
    [token],
  );
  if (!link || link.revoked) return c.json({ error: "Invalid portal link" }, 404);

  const stripeCtx = await getStripeClientContext();
  const stripe = stripeCtx.stripe;
  if (!stripe) return c.json({ error: "Stripe is not configured" }, 503);

  try {
    const session = stripeCtx.requestOptions
      ? await stripe.checkout.sessions.retrieve(sessionId, {}, stripeCtx.requestOptions)
      : await stripe.checkout.sessions.retrieve(sessionId);
    if (session.metadata?.portal_token !== token || session.metadata?.customer_id !== link.customer_id) {
      return c.json({ error: "Session does not belong to this portal link" }, 403);
    }
    if (session.payment_status === "paid" && session.metadata?.invoice_id) {
      const amountDollars = Number(session.amount_total || 0) / 100;
      const summary = await recordVerifiedStripePayment({
        paymentId: session.metadata?.payment_id || null,
        invoiceId: session.metadata.invoice_id,
        amountDollars,
        sessionId: session.id,
        paymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null,
      });
      return c.json({ paid: true, invoice_id: session.metadata.invoice_id, summary }, 200);
    }
    return c.json({ paid: false, status: session.payment_status }, 200);
  } catch (err) {
    return c.json({ error: (err as Error).message || "Unable to verify Stripe payment" }, 502);
  }
});

fsmSuiteApp.post("/api/webhooks/stripe", async (c) => {
  const [byokWebhookSecret, connectSettings] = await Promise.all([
    getStripeWebhookSecret(),
    getStripeConnectSettings(),
  ]);
  const connectWebhookSecret = getPlatformStripeWebhookSecret();
  if (!byokWebhookSecret && !connectWebhookSecret) {
    return c.json({ error: "Stripe webhook secret not configured" }, 503);
  }
  const sig = c.req.header("stripe-signature");
  if (!sig) {
    return c.json({ error: "Missing Stripe-Signature header" }, 400);
  }

  const rawBody = await c.req.text();
  let event: Stripe.Event | null = null;
  let verifiedVia: "connect" | "byok" | null = null;
  let lastError: Error | null = null;

  // Determine verification order: if Connect webhook secret is configured and payload indicates a Connect account event, try Connect secret first.
  const looksLikeConnectEvent = /"account"\s*:\s*"acct_/.test(rawBody);
  const verificationOrder: Array<{ kind: "connect" | "byok"; secret: string }> = [];
  if (looksLikeConnectEvent) {
    if (connectWebhookSecret) verificationOrder.push({ kind: "connect", secret: connectWebhookSecret });
    if (byokWebhookSecret) verificationOrder.push({ kind: "byok", secret: byokWebhookSecret });
  } else {
    if (byokWebhookSecret) verificationOrder.push({ kind: "byok", secret: byokWebhookSecret });
    if (connectWebhookSecret) verificationOrder.push({ kind: "connect", secret: connectWebhookSecret });
  }

  for (const candidate of verificationOrder) {
    try {
      event = Stripe.webhooks.constructEvent(rawBody, sig, candidate.secret);
      verifiedVia = candidate.kind;
      break;
    } catch (err) {
      lastError = err as Error;
    }
  }

  if (!event || !verifiedVia) {
    return c.json(
      { error: `Webhook signature verification failed: ${lastError?.message || "Invalid signature"}` },
      400,
    );
  }

  // Enforce strict connected-account isolation on Connect webhook events
  if (verifiedVia === "connect") {
    if (!event.account || !connectSettings.connectAccountId || event.account !== connectSettings.connectAccountId) {
      return c.json({ error: "Connected Stripe account mismatch for this workspace." }, 400);
    }
  } else if (event.account && event.account !== connectSettings.connectAccountId) {
    return c.json({ error: "Unexpected connected account header on direct BYOK webhook." }, 400);
  }

  if (event.type === "account.updated" && verifiedVia === "connect") {
    const acct = event.data.object as Stripe.Account;
    if (acct?.id && acct.id === connectSettings.connectAccountId) {
      await updateStripeConnectStatus({
        detailsSubmitted: Boolean(acct.details_submitted),
        chargesEnabled: Boolean(acct.charges_enabled),
      });
    }
  } else if (event.type === "payment_intent.succeeded") {
    const pi = event.data.object as Stripe.PaymentIntent;
    const amountCents = Number(pi.amount_received || pi.amount || 0);
    if (amountCents > 0) {
      const source = pi.metadata?.source || "";
      const mappedMethod =
        source === "in_app_terminal"
          ? "stripe_terminal"
          : source === "in_app_qr"
            ? "stripe_qr"
            : "stripe_card";
      const defaultCollector =
        source === "in_app_terminal" ? "Tap to Pay" : source === "in_app_qr" ? "Scan QR" : "Stripe Card";
      const result = await finalizeVerifiedStripePayment({
        paymentId: pi.metadata?.payment_id || null,
        ticketId: pi.metadata?.ticket_id || null,
        invoiceId: pi.metadata?.invoice_id || null,
        amountCents,
        method: mappedMethod,
        paymentIntentId: pi.id,
        collectedByUserId: pi.metadata?.collected_by_user_id || null,
        collectedByName: pi.metadata?.collected_by_name || defaultCollector,
        origin: resolveSafeAppOrigin(c),
      });
      const tid = result.state?.ticket_id || pi.metadata?.ticket_id;
      if (tid) await emitRealtimeEvent({ type: "ticket.updated", id: tid });
    }
  } else if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.payment_status === "paid") {
      const amountCents = Number(session.amount_total || 0);
      if (amountCents > 0) {
        const isInAppQr = session.metadata?.source === "in_app_qr";
        const result = await finalizeVerifiedStripePayment({
          paymentId: session.metadata?.payment_id || null,
          ticketId: session.metadata?.ticket_id || null,
          invoiceId: session.metadata?.invoice_id || null,
          amountCents,
          method: isInAppQr ? "stripe_qr" : "customer_portal",
          checkoutSessionId: session.id,
          paymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null,
          collectedByUserId: session.metadata?.collected_by_user_id || null,
          collectedByName:
            session.metadata?.collected_by_name || (isInAppQr ? "Scan QR" : "Portal"),
          notes: isInAppQr ? "Paid via Scan QR" : "Online balance payment via Customer Portal",
          origin: resolveSafeAppOrigin(c),
        });
        const tid = result.state?.ticket_id || session.metadata?.ticket_id;
        if (tid) await emitRealtimeEvent({ type: "ticket.updated", id: tid });
      }
    }
  }

  return c.json({ received: true }, 200);
});

// ════════════════════════════════════════════════════════════════════
// 14. VENDOR PURCHASE ORDERS & PARTS RECEIVING
// ════════════════════════════════════════════════════════════════════

async function loadPurchaseOrderDetail(poId: string) {
  await ensureAiSchema();
  const po = await get<Record<string, unknown>>(
    `SELECT po.*, l.name AS destination_location_name,
       da.filename AS attachment_filename, da.mime_type AS attachment_mime_type
     FROM purchase_orders po
     LEFT JOIN locations l ON l.id = po.destination_location_id
     LEFT JOIN document_attachments da ON da.id = po.attachment_id
     WHERE po.id = ?`,
    [poId],
  );
  if (!po) return null;
  const items = await query<Record<string, unknown>>(
    `SELECT poi.*, m.sku AS material_sku, m.unit AS material_unit, j.identifier AS job_identifier, j.id AS job_id
     FROM purchase_order_items poi
     LEFT JOIN materials m ON m.id = poi.material_id
     LEFT JOIN parts_orders pord ON pord.id = poi.parts_order_id
     LEFT JOIN jobs j ON j.id = pord.job_id
     WHERE poi.purchase_order_id = ?
     ORDER BY poi.rowid ASC`,
    [poId],
  );
  return { ...po, items };
}

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/purchase-orders",
    request: {
      query: z.object({ status: z.string().optional() }),
    },
    responses: { 200: { description: "Vendor purchase orders", content: json(z.any()) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.inventory");
    if (errorResponse) return errorResponse as never;
    const q = c.req.valid("query");
    let where = "WHERE 1=1";
    const params: unknown[] = [];
    if (q.status) {
      where += " AND po.status = ?";
      params.push(q.status);
    }
    const rows = await query<{ id: string }>(
      `SELECT po.id FROM purchase_orders po ${where}
       ORDER BY CASE po.status WHEN 'draft' THEN 0 WHEN 'submitted' THEN 1 WHEN 'partial' THEN 2 WHEN 'received' THEN 3 ELSE 4 END, po.created_at DESC`,
      params,
    );
    const purchase_orders = [];
    for (const r of rows) {
      const full = await loadPurchaseOrderDetail(r.id);
      if (full) purchase_orders.push(full);
    }
    const allowCosts = await canViewWholesaleCosts(c);
    return c.json({ purchase_orders: redactWholesaleFields(purchase_orders, allowCosts) }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/purchase-orders",
    request: {
      body: {
        content: json(
          z.object({
            vendor_name: z.string().trim().min(1).max(120),
            vendor_contact: z.string().trim().max(120).optional(),
            vendor_email: z.string().trim().max(160).optional(),
            destination_location_id: z.string().uuid().nullable().optional(),
            expected_date: z.string().max(20).optional(),
            tax_amount: z.number().min(0).default(0),
            shipping_cost: z.number().min(0).default(0),
            notes: z.string().max(1000).optional(),
            submit_now: z.boolean().default(true),
            items: z
              .array(
                z.object({
                  material_id: z.string().uuid().nullable().optional(),
                  parts_order_id: z.string().uuid().nullable().optional(),
                  part_name: z.string().trim().min(1).max(160),
                  part_number: z.string().trim().max(80).optional(),
                  qty_ordered: z.number().positive(),
                  unit_cost: z.number().min(0).default(0),
                }),
              )
              .min(1),
          }),
        ),
      },
    },
    responses: { 201: { description: "Purchase order created", content: json(z.any()) } },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");
    const identifier = await nextMetaIdentifier("po_counter", "po_prefix", "PO");

    let destId = b.destination_location_id ?? null;
    if (!destId) {
      const wh = await get<{ id: string }>(
        "SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1",
      );
      destId = wh?.id || null;
    }

    const subtotal = Math.round(b.items.reduce((sum, it) => sum + it.qty_ordered * it.unit_cost, 0) * 100) / 100;
    const taxAmt = Math.round(b.tax_amount * 100) / 100;
    const shipAmt = Math.round(b.shipping_cost * 100) / 100;
    const total = Math.round((subtotal + taxAmt + shipAmt) * 100) / 100;
    const status = b.submit_now ? "submitted" : "draft";
    const orderedAt = b.submit_now ? new Date().toISOString() : "";

    const po = await get<{ id: string }>(
      `INSERT INTO purchase_orders (identifier, vendor_name, vendor_contact, vendor_email, destination_location_id, status, expected_date, subtotal, tax_amount, shipping_cost, total, notes, created_by, ordered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [
        identifier,
        b.vendor_name,
        b.vendor_contact || "",
        b.vendor_email || "",
        destId,
        status,
        b.expected_date || "",
        subtotal,
        taxAmt,
        shipAmt,
        total,
        b.notes || "",
        session?.username || "Office",
        orderedAt,
      ],
    );

    for (const it of b.items) {
      const lineTotal = Math.round(it.qty_ordered * it.unit_cost * 100) / 100;
      await run(
        `INSERT INTO purchase_order_items (purchase_order_id, material_id, parts_order_id, part_name, part_number, qty_ordered, qty_received, unit_cost, total)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [
          po!.id,
          it.material_id ?? null,
          it.parts_order_id ?? null,
          it.part_name,
          it.part_number || "",
          it.qty_ordered,
          it.unit_cost,
          lineTotal,
        ],
      );
      if (b.submit_now && it.parts_order_id) {
        await run(
          `UPDATE parts_orders
           SET status = 'ordered',
               supplier = CASE WHEN supplier = '' THEN ? ELSE supplier END,
               ordered_at = CASE WHEN ordered_at = '' THEN ? ELSE ordered_at END
           WHERE id = ? AND status = 'requested'`,
          [b.vendor_name, orderedAt, it.parts_order_id],
        );
      }
    }

    const detail = await loadPurchaseOrderDetail(po!.id);
    return c.json({ purchase_order: detail }, 201);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "put",
    path: "/api/purchase-orders/{id}",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            vendor_name: z.string().trim().min(1).max(120).optional(),
            vendor_contact: z.string().trim().max(120).optional(),
            vendor_email: z.string().trim().max(160).optional(),
            vendor_invoice_number: z.string().trim().max(120).optional(),
            expected_date: z.string().max(20).optional(),
            notes: z.string().max(1000).optional(),
            status: z.enum(["draft", "submitted", "cancelled"]).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Purchase order updated", content: json(z.any()) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
    if (errorResponse) return errorResponse as never;
    await ensurePartUnitsSchema();
    const { id } = c.req.valid("param");
    const existing = await get<Record<string, unknown>>("SELECT * FROM purchase_orders WHERE id = ?", [id]);
    if (!existing) return c.json({ error: "Purchase order not found" }, 404);

    const b = c.req.valid("json");
    const nextStatus = b.status ?? (existing.status as string);
    const nowIso = new Date().toISOString();
    const orderedAt = nextStatus === "submitted" && !existing.ordered_at ? nowIso : existing.ordered_at;
    const nextVendor = b.vendor_name ?? (existing.vendor_name as string);

    await run(
      `UPDATE purchase_orders
       SET vendor_name = ?, vendor_contact = ?, vendor_email = ?, vendor_invoice_number = ?, expected_date = ?, notes = ?, status = ?, ordered_at = ?, updated_at = datetime('now')
       WHERE id = ?`,
      [
        nextVendor,
        b.vendor_contact ?? existing.vendor_contact,
        b.vendor_email ?? existing.vendor_email,
        b.vendor_invoice_number ?? existing.vendor_invoice_number ?? "",
        b.expected_date ?? existing.expected_date,
        b.notes ?? existing.notes,
        nextStatus,
        orderedAt,
        id,
      ],
    );

    if (nextStatus === "submitted" && existing.status === "draft") {
      const items = await query<{ parts_order_id: string | null }>(
        "SELECT parts_order_id FROM purchase_order_items WHERE purchase_order_id = ? AND parts_order_id IS NOT NULL",
        [id],
      );
      for (const it of items) {
        if (it.parts_order_id) {
          await run(
            `UPDATE parts_orders
             SET status = 'ordered',
                 supplier = CASE WHEN supplier = '' THEN ? ELSE supplier END,
                 ordered_at = CASE WHEN ordered_at = '' THEN ? ELSE ordered_at END
             WHERE id = ? AND status = 'requested'`,
            [nextVendor, nowIso, it.parts_order_id],
          );
        }
      }
    }

    if (nextStatus === "submitted" || nextStatus === "received") {
      triggerVendorBillSync(id);
    }

    return c.json({ purchase_order: await loadPurchaseOrderDetail(id) }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/purchase-orders/{id}/receive",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            receive_all: z.boolean().optional(),
            location_id: z.string().uuid().nullable().optional(),
            vendor_invoice_number: z.string().trim().max(120).optional(),
            attachment_id: z.string().uuid().nullable().optional(),
            lines: z
              .array(
                z.object({
                  item_id: z.string().uuid(),
                  receive_qty: z.number().min(0),
                }),
              )
              .optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Stock received and individual P-xxxx units minted", content: json(z.any()) },
      400: { description: "Invalid receive request", content: json(ErrorSchema) },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
    if (errorResponse) return errorResponse as never;
    await ensurePartUnitsSchema();
    await ensureAiSchema();
    const { id } = c.req.valid("param");
    const po = await get<{
      id: string;
      identifier: string;
      vendor_name: string;
      vendor_invoice_number: string;
      status: string;
      destination_location_id: string | null;
      ordered_at: string;
      attachment_id: string | null;
    }>(
      "SELECT id, identifier, vendor_name, COALESCE(vendor_invoice_number, '') AS vendor_invoice_number, status, destination_location_id, ordered_at, attachment_id FROM purchase_orders WHERE id = ?",
      [id],
    );
    if (!po) return c.json({ error: "Purchase order not found" }, 404);
    if (po.status === "cancelled") return c.json({ error: "Cancelled purchase orders cannot receive stock." }, 400);
    if (po.status === "received") return c.json({ error: "This purchase order is already fully received." }, 400);

    const b = c.req.valid("json");
    const actor = await resolveActorFromContext(c);
    const distributorInvoice = (b.vendor_invoice_number || "").trim() || po.vendor_invoice_number || "";
    if (b.vendor_invoice_number && b.vendor_invoice_number.trim()) {
      await run("UPDATE purchase_orders SET vendor_invoice_number = ? WHERE id = ?", [
        b.vendor_invoice_number.trim(),
        id,
      ]);
    }
    const effectiveAttachmentId = b.attachment_id ?? po.attachment_id ?? null;
    if (b.attachment_id) {
      await run("UPDATE purchase_orders SET attachment_id = ? WHERE id = ?", [b.attachment_id, id]);
      await run(
        "UPDATE document_attachments SET record_type = 'purchase_order', record_id = ? WHERE id = ?",
        [id, b.attachment_id],
      );
    }

    let destLocId = b.location_id || po.destination_location_id;
    if (!destLocId) {
      const wh = await get<{ id: string }>(
        "SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1",
      );
      destLocId = wh?.id || null;
    }
    const destLoc = destLocId
      ? await get<{ id: string; name: string }>("SELECT id, name FROM locations WHERE id = ?", [destLocId])
      : null;

    const poItems = await query<{
      id: string;
      material_id: string | null;
      parts_order_id: string | null;
      part_name: string;
      part_number: string;
      qty_ordered: number;
      qty_received: number;
      unit_cost: number;
    }>("SELECT * FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY rowid ASC", [id]);

    const lineMap = new Map((b.lines || []).map((l) => [l.item_id, l.receive_qty]));
    const nowIso = new Date().toISOString();
    let totalReceivedNow = 0;
    const allMintedUnits: Array<Record<string, unknown>> = [];

    for (const item of poItems) {
      const remaining = Math.max(0, Number(item.qty_ordered) - Number(item.qty_received));
      if (remaining <= 0) continue;
      const requestedQty = b.receive_all ? remaining : Number(lineMap.get(item.id) || 0);
      const qtyToReceive = Math.round(Math.min(remaining, Math.max(0, requestedQty)) * 100) / 100;
      if (qtyToReceive <= 0) continue;

      totalReceivedNow += qtyToReceive;
      const nextQtyReceived = Math.round((Number(item.qty_received) + qtyToReceive) * 100) / 100;
      await run("UPDATE purchase_order_items SET qty_received = ? WHERE id = ?", [nextQtyReceived, item.id]);

      // Ensure PO line is linked to a catalog MPN record so every received physical unit is tracked under its MPN
      let resolvedMaterialId = item.material_id;
      if (!resolvedMaterialId) {
        const cleanMpn = (item.part_number || "").trim();
        if (cleanMpn) {
          const matched = await get<{ id: string }>(
            "SELECT id FROM materials WHERE lower(COALESCE(part_number, '')) = lower(?) LIMIT 1",
            [cleanMpn],
          );
          if (matched?.id) resolvedMaterialId = matched.id;
        }
        if (!resolvedMaterialId) {
          const createdMat = await get<{ id: string }>(
            `INSERT INTO materials (part_code, name, sku, part_number, supplier, reorder_point, unit, unit_cost, in_stock)
             VALUES ('', ?, '', ?, ?, 2, 'ea', ?, 0) RETURNING id`,
            [item.part_name || cleanMpn || "Received Part", cleanMpn, po.vendor_name || "", item.unit_cost || 0],
          );
          resolvedMaterialId = createdMat?.id ?? null;
        }
        if (resolvedMaterialId) {
          await run("UPDATE purchase_order_items SET material_id = ? WHERE id = ?", [resolvedMaterialId, item.id]);
        }
      }

      if (resolvedMaterialId && destLoc) {
        const cur = await get<{ quantity: number }>(
          "SELECT quantity FROM location_stock WHERE location_id = ? AND material_id = ?",
          [destLoc.id, resolvedMaterialId],
        );
        const updatedQty = Math.round((Number(cur?.quantity || 0) + qtyToReceive) * 100) / 100;
        await run(
          "INSERT INTO location_stock (location_id, material_id, quantity, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(location_id, material_id) DO UPDATE SET quantity = excluded.quantity, updated_at = datetime('now')",
          [destLoc.id, resolvedMaterialId, updatedQty],
        );
        const sumRow = await get<{ total: number }>(
          "SELECT COALESCE(SUM(quantity), 0) AS total FROM location_stock WHERE material_id = ?",
          [resolvedMaterialId],
        );
        await run(
          `UPDATE materials
           SET in_stock = ?,
               unit_cost = CASE WHEN unit_cost = 0 AND ? > 0 THEN ? ELSE unit_cost END,
               supplier = CASE WHEN COALESCE(supplier, '') = '' AND ? != '' THEN ? ELSE supplier END
           WHERE id = ?`,
          [sumRow?.total ?? 0, item.unit_cost, item.unit_cost, po.vendor_name || "", po.vendor_name || "", resolvedMaterialId],
        );
      }

      if (resolvedMaterialId) {
        const minted = await mintPartUnits({
          materialId: resolvedMaterialId,
          qty: qtyToReceive,
          distributorName: po.vendor_name || "",
          distributorInvoiceNumber: distributorInvoice,
          purchaseOrderId: po.id,
          purchaseOrderIdentifier: po.identifier,
          unitCost: item.unit_cost,
          locationId: destLoc?.id ?? null,
          actorName: actor.actorName,
          attachmentId: effectiveAttachmentId,
        });
        allMintedUnits.push(...minted);
      }

      if (item.parts_order_id && nextQtyReceived >= Number(item.qty_ordered) - 0.001) {
        const pOrder = await get<{ id: string; job_id: string; status: string; part_name: string; part_number: string; quantity: number }>(
          "SELECT id, job_id, status, part_name, part_number, quantity FROM parts_orders WHERE id = ?",
          [item.parts_order_id],
        );
        if (pOrder && pOrder.status !== "received") {
          await run(
            "UPDATE parts_orders SET status = 'received', received_at = ?, dispatch_notified = 1 WHERE id = ?",
            [nowIso, pOrder.id],
          );
          await run("INSERT INTO job_notes (job_id, content) VALUES (?, ?)", [
            pOrder.job_id,
            `${po.identifier} received ${pOrder.quantity}× ${pOrder.part_name}${distributorInvoice ? ` (Inv #${distributorInvoice})` : ""}${destLoc ? ` into ${destLoc.name}` : ""}. Ready for dispatch to schedule return visit.`,
          ]);
          void emitWebhookEvent("part.received", {
            purchase_order_id: po.id,
            purchase_order_identifier: po.identifier,
            parts_order_id: pOrder.id,
            job_id: pOrder.job_id,
            part_name: pOrder.part_name,
            part_number: pOrder.part_number,
            quantity: pOrder.quantity,
            vendor_invoice_number: distributorInvoice,
          });
        }
      }
    }

    if (totalReceivedNow <= 0) {
      return c.json({ error: "Enter at least one quantity greater than 0 to receive." }, 400);
    }

    const updatedItems = await query<{ qty_ordered: number; qty_received: number }>(
      "SELECT qty_ordered, qty_received FROM purchase_order_items WHERE purchase_order_id = ?",
      [id],
    );
    const allReceived = updatedItems.every((it) => Number(it.qty_received) >= Number(it.qty_ordered) - 0.001);
    const nextPoStatus = allReceived ? "received" : "partial";
    await run(
      `UPDATE purchase_orders
       SET status = ?,
           ordered_at = CASE WHEN ordered_at = '' THEN ? ELSE ordered_at END,
           received_at = CASE WHEN ? = 'received' THEN ? ELSE received_at END,
           updated_at = datetime('now')
       WHERE id = ?`,
      [nextPoStatus, nowIso, nextPoStatus, nowIso, id],
    );

    if (nextPoStatus === "received") {
      triggerVendorBillSync(id);
    }

    return c.json({ ok: true, purchase_order: await loadPurchaseOrderDetail(id), minted_units: allMintedUnits }, 200);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/purchase-orders/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Purchase order deleted", content: json(OkSchema) },
      404: { description: "Not found", content: json(ErrorSchema) },
      409: { description: "Cannot delete non-draft purchase order", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const po = await get<{ status: string }>("SELECT status FROM purchase_orders WHERE id = ?", [id]);
    if (!po) return c.json({ error: "Purchase order not found" }, 404);
    if (po.status !== "draft" && po.status !== "cancelled") {
      return c.json({ error: "Only draft or cancelled purchase orders can be deleted." }, 409);
    }
    await run("DELETE FROM purchase_orders WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 15. EXPIRING EQUIPMENT WARRANTY ALERTS
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/warranty-alerts",
    request: {
      query: z.object({
        days: z.coerce.number().int().min(1).max(365).default(60),
      }),
    },
    responses: { 200: { description: "Equipment with recently expired or soon-expiring warranties", content: json(z.any()) } },
  }),
  async (c) => {
    const { days } = c.req.valid("query");
    const rows = await query<{
      id: string;
      customer_id: string;
      site_id: string;
      name: string;
      serial_number: string;
      manufacturer: string;
      model: string;
      warranty_start: string;
      warranty_end: string;
      customer_name: string;
      site_name: string;
    }>(
      `SELECT a.id, a.customer_id, a.site_id, a.name, a.serial_number, a.manufacturer, a.model,
         a.warranty_start, a.warranty_end, c.name AS customer_name, s.name AS site_name
       FROM assets a
       JOIN customers c ON c.id = a.customer_id
       JOIN sites s ON s.id = a.site_id
       WHERE a.status != 'retired'
         AND a.warranty_end != ''
         AND date(a.warranty_end) >= date('now', '-30 days')
         AND date(a.warranty_end) <= date('now', '+' || ? || ' days')
       ORDER BY a.warranty_end ASC
       LIMIT 30`,
      [String(days)],
    );

    const todayStr = new Date().toISOString().split("T")[0];
    const todayMs = Date.parse(`${todayStr}T00:00:00Z`);

    const alerts = rows.map((r) => {
      const endMs = Date.parse(`${r.warranty_end}T00:00:00Z`);
      const daysRemaining = Number.isNaN(endMs) ? 0 : Math.round((endMs - todayMs) / 86400000);
      return {
        ...r,
        days_remaining: daysRemaining,
        alert_state: daysRemaining < 0 ? ("expired" as const) : ("expiring_soon" as const),
      };
    });

    return c.json({ alerts, window_days: days }, 200);
  },
);

