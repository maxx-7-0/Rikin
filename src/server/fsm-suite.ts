import { randomBytes, timingSafeEqual } from "node:crypto";
import Stripe from "stripe";
import { OpenAPIHono, createRoute, z } from "@clawnify/app";
import { query, get, run } from "./db.js";
import {
  createStaffSession,
  deleteAppSetting,
  emitWebhookEvent,
  enforceRole,
  getConfiguredWebhookUrl,
  getEncryptedAppSetting,
  getInvoicePaymentSummary,
  getWorkspaceSettings,
  hashPin,
  hashSessionToken,
  hasEncryptedAppSetting,
  isRbacEnabled,
  reconcileInvoiceBalance,
  resolveAuthSession,
  seedJobChecklistFromServiceType,
  setEncryptedAppSetting,
  validateWebhookUrl,
  verifyPinHash,
  type StaffRole,
} from "./fsm-auth-webhooks.js";
import { recordJobAudit, resolveActorFromContext } from "./fsm-intake-audit.js";
import { getUnconfirmedBoxQuantitiesMap } from "./fsm-parts-boxes.js";
import { ensurePartUnitsSchema, getPartUnitSummaryMap, mintPartUnits } from "./fsm-part-units.js";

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
// 1. RBAC SESSION / PIN AUTHENTICATION
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/auth/me",
    responses: { 200: { description: "Current auth & RBAC status", content: json(z.any()) } },
  }),
  async (c) => {
    const rbacEnabled = await isRbacEnabled();
    const envAdminConfigured = (process.env.ADMIN_PIN || "").trim().length >= 4;
    const adminRow = await get<{ n: number }>("SELECT COUNT(*) AS n FROM staff_users WHERE role = 'admin' AND active = 1");
    const session = await resolveAuthSession(c);
    return c.json(
      {
        rbacEnabled,
        envAdminConfigured,
        needsAdminSetup: !envAdminConfigured && (adminRow?.n ?? 0) === 0,
        authenticated: Boolean(session),
        user: session,
      },
      200,
    );
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/setup",
    request: {
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(1).max(80).default("Primary Admin"),
            pin: z.string().trim().regex(/^\d{4,8}$/, "PIN must be 4 to 8 digits"),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Admin PIN claimed and signed in", content: json(z.any()) },
      409: { description: "Already configured", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    if ((process.env.ADMIN_PIN || "").trim().length >= 4) {
      return c.json({ error: "Admin PIN is managed by server environment configuration." }, 409);
    }
    const existingAdmin = await get<{ n: number }>("SELECT COUNT(*) AS n FROM staff_users WHERE role = 'admin' AND active = 1");
    if ((existingAdmin?.n ?? 0) > 0) {
      return c.json({ error: "An Admin account is already configured. Sign in with your PIN." }, 409);
    }
    const { name, pin } = c.req.valid("json");
    const pinHash = hashPin(pin);
    const created = await get<{ id: string; name: string; role: StaffRole }>(
      "INSERT INTO staff_users (name, role, pin_hash) VALUES (?, 'admin', ?) RETURNING id, name, role",
      [name, pinHash],
    );
    const token = await createStaffSession({
      userId: created!.id,
      name: created!.name,
      role: "admin",
      technicianId: null,
    });
    return c.json(
      {
        token,
        user: { userId: created!.id, name: created!.name, role: "admin" as StaffRole, technicianId: null },
      },
      201,
    );
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/login",
    request: {
      body: {
        content: json(
          z.object({
            pin: z.string().trim().min(4).max(16),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Signed in", content: json(z.any()) },
      401: { description: "Invalid PIN", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { pin } = c.req.valid("json");
    const envAdminPin = (process.env.ADMIN_PIN || "").trim();
    if (envAdminPin.length >= 4) {
      const a = Buffer.from(pin);
      const b = Buffer.from(envAdminPin);
      if (a.length === b.length && timingSafeEqual(a, b)) {
        const user = { userId: "env-admin", name: "Admin", role: "admin" as StaffRole, technicianId: null };
        const token = await createStaffSession(user);
        return c.json({ token, user }, 200);
      }
    }

    const users = await query<{
      id: string;
      name: string;
      role: StaffRole;
      technician_id: string | null;
      pin_hash: string;
    }>("SELECT id, name, role, technician_id, pin_hash FROM staff_users WHERE active = 1");

    for (const u of users) {
      if (verifyPinHash(pin, u.pin_hash)) {
        const user = {
          userId: u.id,
          name: u.name,
          role: u.role,
          technicianId: u.technician_id || null,
        };
        const token = await createStaffSession(user);
        return c.json({ token, user }, 200);
      }
    }

    return c.json({ error: "Invalid PIN" }, 401);
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/logout",
    responses: { 200: { description: "Signed out", content: json(OkSchema) } },
  }),
  async (c) => {
    const header = c.req.header("Authorization") || "";
    const match = /^Bearer\s+([A-Za-z0-9_-]{20,128})$/.exec(header.trim());
    if (match) {
      await run("DELETE FROM staff_sessions WHERE token_hash = ?", [hashSessionToken(match[1])]);
    }
    return c.json({ ok: true }, 200);
  },
);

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
    const { errorResponse } = await enforceRole(c, ["admin"]);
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
    const { errorResponse } = await enforceRole(c, ["admin"]);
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
    const { errorResponse } = await enforceRole(c, ["admin"]);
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

function enrichPricebookRow(row: Record<string, unknown>) {
  const unitCost = Number(row.unit_cost ?? 0);
  const retailPrice = Number(row.retail_price ?? 0);
  const marginDollars = retailPrice - unitCost;
  const marginPercent = retailPrice > 0 ? Math.round((marginDollars / retailPrice) * 1000) / 10 : 0;
  return { ...row, unit_cost: unitCost, retail_price: retailPrice, margin_dollars: marginDollars, margin_percent: marginPercent };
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
    const q = c.req.valid("query");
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
    return c.json({ items: rows.map(enrichPricebookRow) }, 200);
  },
);

const PricebookBodySchema = z.object({
  code: z.string().trim().max(40).optional(),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(600).optional(),
  category: z.string().trim().max(60).optional(),
  labor_minutes: z.number().int().min(0).max(2400).optional(),
  labor_cost: z.number().min(0).optional(),
  parts_cost: z.number().min(0).optional(),
  unit_cost: z.number().min(0).optional(),
  retail_price: z.number().min(0),
  taxable: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
});

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/pricebook",
    request: { body: { content: json(PricebookBodySchema) } },
    responses: { 201: { description: "Created", content: json(z.any()) } },
  }),
  async (c) => {
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");
    const laborCost = b.labor_cost ?? 0;
    const partsCost = b.parts_cost ?? 0;
    const unitCost = b.unit_cost !== undefined ? b.unit_cost : laborCost + partsCost;
    const taxable = b.taxable === false || b.taxable === 0 ? 0 : 1;
    const created = await get<Record<string, unknown>>(
      `INSERT INTO pricebook_items (code, name, description, category, labor_minutes, labor_cost, parts_cost, unit_cost, retail_price, taxable)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [b.code || "", b.name, b.description || "", b.category || "Service", b.labor_minutes ?? 60, laborCost, partsCost, unitCost, b.retail_price, taxable],
    );
    return c.json(enrichPricebookRow(created!), 201);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const existing = await get<Record<string, unknown>>("SELECT * FROM pricebook_items WHERE id = ?", [id]);
    if (!existing) return c.json({ error: "Pricebook item not found" }, 404);

    const laborCost = b.labor_cost !== undefined ? b.labor_cost : Number(existing.labor_cost || 0);
    const partsCost = b.parts_cost !== undefined ? b.parts_cost : Number(existing.parts_cost || 0);
    const unitCost =
      b.unit_cost !== undefined
        ? b.unit_cost
        : b.labor_cost !== undefined || b.parts_cost !== undefined
          ? laborCost + partsCost
          : Number(existing.unit_cost || 0);
    const taxable =
      b.taxable === undefined ? Number(existing.taxable ?? 1) : b.taxable === false || b.taxable === 0 ? 0 : 1;

    const updated = await get<Record<string, unknown>>(
      `UPDATE pricebook_items
       SET code = ?, name = ?, description = ?, category = ?, labor_minutes = ?,
           labor_cost = ?, parts_cost = ?, unit_cost = ?, retail_price = ?, taxable = ?,
           updated_at = datetime('now')
       WHERE id = ? RETURNING *`,
      [
        b.code ?? existing.code,
        b.name ?? existing.name,
        b.description ?? existing.description,
        b.category ?? existing.category,
        b.labor_minutes ?? existing.labor_minutes,
        laborCost,
        partsCost,
        unitCost,
        b.retail_price ?? existing.retail_price,
        taxable,
        id,
      ],
    );
    return c.json(enrichPricebookRow(updated!), 200);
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
    const { errorResponse } = await enforceRole(c, ["admin"]);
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
      ...(hideInternalCosts ? {} : { total_cost: totalCost, margin_percent: marginPercent }),
      items: hideInternalCosts
        ? items.map(({ unit_cost: _c, ...rest }) => rest)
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
        description: z.string().trim().min(1).max(240),
        quantity: z.number().positive(),
        unit_cost: z.number().min(0).optional(),
        unit_price: z.number().min(0),
        taxable: z.boolean().optional(),
      }),
    )
    .min(1),
});

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/quotes",
    request: {
      query: z.object({
        customer_id: z.string().uuid().optional(),
        status: z.string().optional(),
      }),
    },
    responses: { 200: { description: "Quotes list", content: json(z.any()) } },
  }),
  async (c) => {
    const q = c.req.valid("query");
    let where = "WHERE 1=1";
    const params: unknown[] = [];
    if (q.customer_id) {
      where += " AND q.customer_id = ?";
      params.push(q.customer_id);
    }
    if (q.status) {
      where += " AND q.status = ?";
      params.push(q.status);
    }
    const rows = await query<{ id: string }>(
      `SELECT q.id FROM quotes q ${where} ORDER BY q.created_at DESC LIMIT 100`,
      params,
    );
    const quotes = [];
    for (const r of rows) {
      const full = await loadQuoteWithOptions(r.id);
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
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const quote = await loadQuoteWithOptions(id);
    if (!quote) return c.json({ error: "Quote not found" }, 404);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher", "technician"]);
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

    const tierOrder = { good: 1, better: 2, best: 3 };
    for (let idx = 0; idx < b.options.length; idx++) {
      const opt = b.options[idx];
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
        [quote!.id, opt.tier, opt.name, opt.summary || "", opt.recommended ? 1 : 0, subtotal, taxAmount, total, tierOrder[opt.tier] || idx + 1],
      );

      for (const it of opt.items) {
        const lineTotal = Math.round(it.quantity * it.unit_price * 100) / 100;
        await run(
          `INSERT INTO quote_option_items (option_id, pricebook_item_id, description, quantity, unit_cost, unit_price, taxable, total)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [createdOpt!.id, it.pricebook_item_id ?? null, it.description, it.quantity, it.unit_cost ?? 0, it.unit_price, it.taxable === false ? 0 : 1, lineTotal],
        );
      }
    }

    const full = await loadQuoteWithOptions(quote!.id);
    const token = await getOrCreatePortalToken(b.customer_id, b.job_id ?? null);
    return c.json({ quote: full, portal_url: `/portal/${token}`, portal_token: token }, 201);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher", "technician"]);
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const quote = await loadQuoteWithOptions(id, true);
    if (!quote) return c.json({ error: "Quote not found" }, 404);

    await run("UPDATE quotes SET status = 'sent', sent_at = datetime('now'), updated_at = datetime('now') WHERE id = ?", [id]);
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
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { option_id } = c.req.valid("json");
    const opt = await get<{ id: string }>("SELECT id FROM quote_options WHERE id = ? AND quote_id = ?", [option_id, id]);
    if (!opt) return c.json({ error: "Quote option not found" }, 404);
    await run(
      "UPDATE quotes SET status = 'approved', approved_option_id = ?, approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
      [option_id, id],
    );
    const quote = await loadQuoteWithOptions(id);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher", "technician"]);
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");

    const quote = await get<Record<string, unknown>>("SELECT * FROM quotes WHERE id = ?", [id]);
    if (!quote) return c.json({ error: "Quote not found" }, 404);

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
      total: number;
      pricebook_item_id: string | null;
    }>("SELECT description, quantity, unit_price, total, pricebook_item_id FROM quote_option_items WHERE option_id = ?", [chosenOptionId]);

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
      });

      return c.json({ ok: true, target: "job", job_id: createdJob!.id, identifier: createdJob!.identifier }, 201);
    }

    // Target === "invoice"
    const ws = await getWorkspaceSettings();
    const invIdent = await nextMetaIdentifier("invoice_counter", "invoice_prefix", "INV");
    const dueDate = new Date(Date.now() + ws.default_payment_terms_days * 86400000).toISOString().split("T")[0];
    const inv = await get<{ id: string; identifier: string }>(
      `INSERT INTO invoices (identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date)
       VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?) RETURNING id, identifier`,
      [
        invIdent,
        quote.customer_id,
        quote.converted_job_id ?? quote.job_id ?? null,
        Number(opt.subtotal || 0),
        Number(quote.tax_rate || 0),
        Number(opt.tax_amount || 0),
        Number(opt.total || 0),
        `Approved Estimate ${quote.identifier} — ${opt.name}`,
        dueDate,
      ],
    );

    for (const item of items) {
      await run(
        "INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total) VALUES (?, ?, ?, ?, ?)",
        [inv!.id, item.description, item.quantity, item.unit_price, item.total],
      );
    }

    await run(
      "UPDATE quotes SET status = 'converted', approved_option_id = ?, converted_invoice_id = ?, approved_at = COALESCE(NULLIF(approved_at,''), datetime('now')), updated_at = datetime('now') WHERE id = ?",
      [chosenOptionId, inv!.id, id],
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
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

  const jobs = await query<Record<string, unknown>>(
    `SELECT j.id, j.identifier, j.status, j.scheduled_date, j.scheduled_time, j.duration, j.address,
       j.en_route_at, j.started_at, j.completed_at, j.drive_minutes, j.notes, j.completion_notes,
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

  const jobsWithSignatures = [];
  for (const jobRow of jobs) {
    const sig = await get<{ signer_name: string; signature_data: string; signed_at: string }>(
      "SELECT signer_name, signature_data, signed_at FROM job_signatures WHERE job_id = ?",
      [jobRow.id],
    );
    const checklist = await query<Record<string, unknown>>(
      "SELECT id, label, checked, sort_order FROM job_checklist WHERE job_id = ? ORDER BY sort_order ASC",
      [jobRow.id],
    );
    const jobMaterials = await query<Record<string, unknown>>(
      `SELECT jm.id, jm.quantity, m.name AS material_name, m.unit AS material_unit, COALESCE(m.sku, '') AS material_sku
       FROM job_materials jm LEFT JOIN materials m ON jm.material_id = m.id
       WHERE jm.job_id = ? ORDER BY jm.rowid ASC`,
      [jobRow.id],
    );
    const rawPhotos = await query<Record<string, unknown>>(
      "SELECT id, job_id, category, caption, mime_type, created_at FROM job_photos WHERE job_id = ? ORDER BY created_at DESC",
      [jobRow.id],
    );
    const photos = rawPhotos.map((p) => ({ ...p, url: `/api/photos/${p.id}/file` }));
    jobsWithSignatures.push({
      ...jobRow,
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
     FROM invoices WHERE customer_id = ? AND status != 'cancelled'
     ORDER BY created_at DESC LIMIT 15`,
    [link.customer_id],
  );
  const invoices = [];
  for (const inv of invRows) {
    const lines = await query<Record<string, unknown>>(
      "SELECT id, description, quantity, unit_price, total FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC",
      [inv.id],
    );
    const summary = await getInvoicePaymentSummary(
      String(inv.id),
      Number(inv.total || 0),
      String(inv.status || "draft"),
    );
    invoices.push({ ...inv, ...summary, lines });
  }

  const branding = await getWorkspaceSettings();
  const stripeKey = await getStripeSecretKey();
  return c.json(
    {
      stripe_enabled: Boolean(stripeKey),
      branding: {
        company_name: branding.company_name,
        company_tagline: branding.company_tagline,
        support_phone: branding.support_phone,
        support_email: branding.support_email,
        currency_symbol: branding.currency_symbol,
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
  const token = c.req.param("token");
  const quoteId = c.req.param("quoteId");
  const link = await get<{ customer_id: string; revoked: number }>(
    "SELECT customer_id, revoked FROM portal_tokens WHERE token = ?",
    [token],
  );
  if (!link || link.revoked) return c.json({ error: "Invalid portal link" }, 404);

  const body = (await c.req.json().catch(() => ({}))) as { option_id?: string };
  if (!body.option_id) return c.json({ error: "option_id is required" }, 400);

  const quote = await get<{ id: string; customer_id: string; status: string }>(
    "SELECT id, customer_id, status FROM quotes WHERE id = ? AND customer_id = ?",
    [quoteId, link.customer_id],
  );
  if (!quote) return c.json({ error: "Estimate not found for this customer" }, 404);

  const opt = await get<{ id: string; name: string; total: number }>(
    "SELECT id, name, total FROM quote_options WHERE id = ? AND quote_id = ?",
    [body.option_id, quoteId],
  );
  if (!opt) return c.json({ error: "Option not found" }, 404);

  await run(
    "UPDATE quotes SET status = 'approved', approved_option_id = ?, approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
    [opt.id, quoteId],
  );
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
    const { errorResponse } = await enforceRole(c, ["admin"]);
    if (errorResponse) return errorResponse as never;
    const envUrl = (process.env.WEBHOOK_URL || "").trim();
    const hasSavedWebhook = await hasEncryptedAppSetting("webhook_url");
    const activeUrl = await getConfiguredWebhookUrl();
    const deliveries = await query<Record<string, unknown>>(
      "SELECT id, event_type, target_url, status, response_code, error_message, created_at FROM webhook_deliveries ORDER BY created_at DESC LIMIT 20",
    );
    return c.json(
      {
        hasEnvWebhook: envUrl.length > 0,
        hasSavedWebhook,
        activeConfigured: activeUrl.length > 0,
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
          }),
        ),
      },
    },
    responses: {
      200: { description: "Updated encrypted webhook URL", content: json(z.any()) },
      400: { description: "Invalid webhook URL", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await enforceRole(c, ["admin"]);
    if (errorResponse) return errorResponse as never;
    const { webhook_url, clear_webhook } = c.req.valid("json");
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
    const envUrl = (process.env.WEBHOOK_URL || "").trim();
    const hasSavedWebhook = await hasEncryptedAppSetting("webhook_url");
    const activeUrl = await getConfiguredWebhookUrl();
    return c.json(
      {
        ok: true,
        hasEnvWebhook: envUrl.length > 0,
        hasSavedWebhook,
        activeConfigured: activeUrl.length > 0,
      },
      200,
    );
  },
);

fsmSuiteApp.openapi(
  createRoute({
    method: "post",
    path: "/api/settings/webhooks/test",
    responses: { 200: { description: "Test event fired", content: json(OkSchema) } },
  }),
  async (c) => {
    const { errorResponse } = await enforceRole(c, ["admin"]);
    if (errorResponse) return errorResponse as never;
    await emitWebhookEvent("job.scheduled", {
      test: true,
      identifier: "JOB-TEST",
      message: "Test lifecycle webhook from OpenFieldService",
    });
    return c.json({ ok: true }, 200);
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
            default_tax_rate: z.number().min(0).max(30).optional(),
            default_payment_terms_days: z.number().int().min(0).max(365).optional(),
            currency_symbol: z.string().trim().min(1).max(4).optional(),
            job_prefix: z.string().trim().regex(/^[A-Z0-9]{2,8}$/, "Prefix must be 2-8 uppercase alphanumeric chars").optional(),
            invoice_prefix: z.string().trim().regex(/^[A-Z0-9]{2,8}$/, "Prefix must be 2-8 uppercase alphanumeric chars").optional(),
            quote_prefix: z.string().trim().regex(/^[A-Z0-9]{2,8}$/, "Prefix must be 2-8 uppercase alphanumeric chars").optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Updated workspace customization settings", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await enforceRole(c, ["admin"]);
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");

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
    if (b.default_tax_rate !== undefined) await upsertSetting("default_tax_rate", String(b.default_tax_rate));
    if (b.default_payment_terms_days !== undefined) {
      await upsertSetting("default_payment_terms_days", String(b.default_payment_terms_days));
    }
    if (b.currency_symbol !== undefined) await upsertSetting("currency_symbol", b.currency_symbol);
    if (b.job_prefix !== undefined) await upsertMeta("identifier_prefix", b.job_prefix);
    if (b.invoice_prefix !== undefined) await upsertMeta("invoice_prefix", b.invoice_prefix);
    if (b.quote_prefix !== undefined) await upsertMeta("quote_prefix", b.quote_prefix);

    const workspace = await getWorkspaceSettings();
    return c.json(workspace, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 5. MULTI-LOCATION INVENTORY & PARTS ORDER QUEUE
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/inventory/locations",
    responses: { 200: { description: "Warehouses and technician vans", content: json(z.any()) } },
  }),
  async (c) => {
    const locations = await query<Record<string, unknown>>(
      `SELECT l.*, t.name AS technician_name, t.color AS technician_color
       FROM locations l
       LEFT JOIN technicians t ON t.id = l.technician_id
       WHERE l.active = 1
       ORDER BY CASE WHEN l.type = 'warehouse' THEN 0 ELSE 1 END, l.name ASC`,
    );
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
            notes: z.string().trim().max(240).optional(),
          }),
        ),
      },
    },
    responses: { 201: { description: "Location created", content: json(z.any()) } },
  }),
  async (c) => {
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");
    const created = await get<Record<string, unknown>>(
      "INSERT INTO locations (name, type, technician_id, notes) VALUES (?, ?, ?, ?) RETURNING *",
      [b.name, b.type, b.technician_id ?? null, b.notes || ""],
    );
    return c.json(created!, 201);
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
    const session = await resolveAuthSession(c);
    const locations = await query<{ id: string; name: string; type: string; technician_id: string | null; technician_name: string | null }>(
      `SELECT l.id, l.name, l.type, l.technician_id, t.name AS technician_name
       FROM locations l LEFT JOIN technicians t ON t.id = l.technician_id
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
      in_stock: number;
      reorder_point: number;
    }>(
      `SELECT id, COALESCE(part_code, '') as part_code, name, COALESCE(sku, '') as sku,
         COALESCE(part_number, '') as part_number, COALESCE(supplier, '') as supplier,
         unit, unit_cost, in_stock, COALESCE(reorder_point, 5) as reorder_point
       FROM materials ORDER BY name ASC`,
    );
    const stockRows = await query<{ location_id: string; material_id: string; quantity: number }>(
      "SELECT location_id, material_id, quantity FROM location_stock",
    );
    const boxQtyMap = await getUnconfirmedBoxQuantitiesMap();
    const unitSummaryMap = await getPartUnitSummaryMap();

    const stockByMat = new Map<string, Record<string, number>>();
    for (const s of stockRows) {
      const map = stockByMat.get(s.material_id) || {};
      map[s.location_id] = Number(s.quantity || 0);
      stockByMat.set(s.material_id, map);
    }

    const assignedLocation =
      session?.role === "technician" && session.technicianId
        ? locations.find((l) => l.technician_id === session.technicianId) || null
        : null;

    const items = materials.map((m) => {
      const byLocation = stockByMat.get(m.id) || {};
      const locSum = Object.values(byLocation).reduce((a, b) => a + b, 0);
      const totalStock = Object.keys(byLocation).length > 0 ? locSum : Number(m.in_stock || 0);
      const boxSummary = boxQtyMap.get(m.id);
      const unitSummary = unitSummaryMap.get(m.id);
      return {
        ...m,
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
        in_stock_units: unitSummary?.in_stock_units ?? 0,
        rma_open_units: unitSummary?.rma_open_units ?? 0,
        used_units: unitSummary?.used_units ?? 0,
      };
    });

    return c.json(
      {
        locations,
        items,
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
    const { session, errorResponse } = await enforceRole(c, ["admin", "dispatcher", "technician"]);
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");

    // Technicians may only adjust their assigned van
    if (session?.role === "technician") {
      const loc = await get<{ technician_id: string | null }>("SELECT technician_id FROM locations WHERE id = ?", [b.location_id]);
      if (!loc || loc.technician_id !== session.technicianId) {
        return c.json({ error: "Technicians can only adjust their assigned van stock." }, 403);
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
      query: z.object({ status: z.string().optional() }),
    },
    responses: { 200: { description: "Parts order queue", content: json(z.any()) } },
  }),
  async (c) => {
    const q = c.req.valid("query");
    let where = "WHERE 1=1";
    const params: unknown[] = [];
    if (q.status) {
      where += " AND po.status = ?";
      params.push(q.status);
    }
    const orders = await query<Record<string, unknown>>(
      `SELECT po.*, j.identifier AS job_identifier, j.status AS job_status, j.scheduled_date AS job_date,
         c.name AS customer_name, t.name AS technician_name, l.name AS destination_location_name
       FROM parts_orders po
       JOIN jobs j ON j.id = po.job_id
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN technicians t ON t.id = po.requested_by_technician_id
       LEFT JOIN locations l ON l.id = po.destination_location_id
       ${where}
       ORDER BY CASE po.status WHEN 'requested' THEN 0 WHEN 'ordered' THEN 1 WHEN 'received' THEN 2 ELSE 3 END, po.requested_at DESC`,
      params,
    );
    return c.json({ orders }, 200);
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
            status: z.enum(["requested", "ordered", "received", "cancelled"]).optional(),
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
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

    return c.json({ ok: true, status: nextStatus, dispatch_notified: dispatchNotified }, 200);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    await run("DELETE FROM recurring_schedules WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);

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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
    if (errorResponse) return errorResponse as never;
    const body = (await c.req.json().catch(() => ({}))) as { horizon_days?: number };
    const horizon = body.horizon_days;

    const schedules = await query<{
      id: string;
      customer_id: string;
      asset_id: string | null;
      service_type_id: string | null;
      title: string;
      interval: "monthly" | "quarterly" | "biannual" | "annual";
      next_due_date: string;
      lead_days: number;
      duration: number;
      price: number;
      address: string;
      notes: string;
    }>("SELECT * FROM recurring_schedules WHERE active = 1 ORDER BY next_due_date ASC");

    const nowMs = Date.now();
    const generated: Array<{ job_id: string; identifier: string; schedule_id: string; scheduled_date: string; title: string }> = [];

    for (const s of schedules) {
      const lead = horizon ?? s.lead_days ?? 14;
      const cutoffDate = new Date(nowMs + lead * 86400000).toISOString().split("T")[0];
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
  const unpaidInvoices = invoices.filter((i) => i.status === "sent" || i.status === "overdue" || i.status === "draft");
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

  return {
    start,
    end,
    kpis: {
      first_time_fix_rate: firstTimeFixRate,
      average_ticket_value: averageTicketValue,
      total_revenue: totalRevenue,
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
    jobs,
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
      }),
    },
    responses: {
      200: { description: "Executive operational and financial KPIs", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await enforceRole(c, ["admin"]);
    if (errorResponse) return errorResponse as never;
    const q = c.req.valid("query");
    const today = new Date();
    const defaultStart = new Date(today.getFullYear(), today.getMonth() - 5, 1).toISOString().split("T")[0];
    const defaultEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0).toISOString().split("T")[0];
    const data = await computeAnalytics(q.start || defaultStart, q.end || defaultEnd);
    return c.json(
      {
        start: data.start,
        end: data.end,
        kpis: data.kpis,
        revenue_by_period: data.revenue_by_period,
        aging_buckets: data.aging_buckets,
        unpaid_invoices: data.unpaid_invoices,
      },
      200,
    );
  },
);

fsmSuiteApp.get("/api/analytics/export.csv", async (c) => {
  const { errorResponse } = await enforceRole(c, ["admin"]);
  if (errorResponse) return errorResponse;
  const today = new Date();
  const start = c.req.query("start") || new Date(today.getFullYear(), today.getMonth() - 5, 1).toISOString().split("T")[0];
  const end = c.req.query("end") || new Date(today.getFullYear(), today.getMonth() + 1, 0).toISOString().split("T")[0];
  const data = await computeAnalytics(start, end);

  const lines: string[] = [];
  lines.push(["RecordType", "Identifier", "Date", "Customer", "Technician", "Status", "Amount", "DriveMinutes", "WrenchMinutes", "DaysPastDue"].join(","));
  for (const j of data.jobs) {
    const drive = diffMinutesIso(j.en_route_at, j.started_at) ?? j.drive_minutes ?? 0;
    const wrench = diffMinutesIso(j.started_at, j.completed_at) ?? (j.status === "completed" ? j.duration : 0);
    lines.push(
      ["JOB", j.identifier, j.scheduled_date, j.customer_name || "", j.technician_name || "Unassigned", j.status, Number(j.price || 0).toFixed(2), drive, wrench, ""].map(csvSafeCell).join(","),
    );
  }
  for (const inv of data.unpaid_invoices) {
    lines.push(
      ["UNPAID_INVOICE", inv.identifier, inv.due_date || inv.created_at.slice(0, 10), inv.customer_name || "", "", inv.status, Number(inv.total || 0).toFixed(2), "", "", inv.days_past_due].map(csvSafeCell).join(","),
    );
  }

  return new Response(lines.join("\r\n"), {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="openfieldservice-accounting-${start}-to-${end}.csv"`,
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
    const { errorResponse } = await enforceRole(c, ["admin"]);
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
    const { errorResponse } = await enforceRole(c, ["admin"]);
    if (errorResponse) return errorResponse as never;
    const { id, itemId } = c.req.valid("param");
    await run("DELETE FROM service_type_checklists WHERE id = ? AND service_type_id = ?", [itemId, id]);
    return c.json({ ok: true }, 200);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher", "technician"]);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher", "technician"]);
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
    const { session, errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const inv = await get<{ id: string }>("SELECT id FROM invoices WHERE id = ?", [id]);
    if (!inv) return c.json({ error: "Invoice not found" }, 404);
    const body = c.req.valid("json");
    const paidDate = body.paid_date || new Date().toISOString().split("T")[0];
    const amountRounded = Math.round(body.amount * 100) / 100;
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
        session?.name || "Office",
      ],
    );
    const summary = await reconcileInvoiceBalance(id, paidDate);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
    if (errorResponse) return errorResponse as never;
    const { paymentId } = c.req.valid("param");
    const row = await get<{ invoice_id: string }>("SELECT invoice_id FROM invoice_payments WHERE id = ?", [paymentId]);
    if (!row) return c.json({ error: "Payment not found" }, 404);
    await run("DELETE FROM invoice_payments WHERE id = ?", [paymentId]);
    const summary = await reconcileInvoiceBalance(row.invoice_id);
    return c.json({ ok: true, ...summary }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 12. GLOBAL SEARCH ACROSS JOBS, CUSTOMERS, ASSETS, QUOTES & INVOICES
// ════════════════════════════════════════════════════════════════════

fsmSuiteApp.openapi(
  createRoute({
    method: "get",
    path: "/api/search",
    request: {
      query: z.object({
        q: z.string().trim().min(2).max(120),
      }),
    },
    responses: {
      200: { description: "Grouped operational search results", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { q } = c.req.valid("query");
    const like = `%${q}%`;

    const [jobs, customers, assets, quotes, invoices] = await Promise.all([
      query<Record<string, unknown>>(
        `SELECT j.id, j.identifier, j.status, j.scheduled_date, j.address, c.name AS customer_name, st.name AS service_type_name
         FROM jobs j
         LEFT JOIN customers c ON c.id = j.customer_id
         LEFT JOIN service_types st ON st.id = j.service_type_id
         WHERE j.identifier LIKE ? OR c.name LIKE ? OR j.address LIKE ? OR j.notes LIKE ?
         ORDER BY j.scheduled_date DESC
         LIMIT 6`,
        [like, like, like, like],
      ),
      query<Record<string, unknown>>(
        `SELECT id, name, phone, email, address, city
         FROM customers
         WHERE name LIKE ? OR phone LIKE ? OR email LIKE ? OR address LIKE ? OR city LIKE ?
         ORDER BY name ASC
         LIMIT 6`,
        [like, like, like, like, like],
      ),
      query<Record<string, unknown>>(
        `SELECT a.id, a.name, a.serial_number, a.manufacturer, a.model, a.status, c.name AS customer_name, s.name AS site_name
         FROM assets a
         LEFT JOIN customers c ON c.id = a.customer_id
         LEFT JOIN sites s ON s.id = a.site_id
         WHERE a.name LIKE ? OR a.serial_number LIKE ? OR a.manufacturer LIKE ? OR a.model LIKE ? OR c.name LIKE ?
         ORDER BY a.name ASC
         LIMIT 6`,
        [like, like, like, like, like],
      ),
      query<Record<string, unknown>>(
        `SELECT q.id, q.identifier, q.title, q.status, c.name AS customer_name
         FROM quotes q
         LEFT JOIN customers c ON c.id = q.customer_id
         WHERE q.identifier LIKE ? OR q.title LIKE ? OR c.name LIKE ?
         ORDER BY q.created_at DESC
         LIMIT 5`,
        [like, like, like],
      ),
      query<Record<string, unknown>>(
        `SELECT i.id, i.identifier, i.status, i.total, i.due_date, c.name AS customer_name
         FROM invoices i
         LEFT JOIN customers c ON c.id = i.customer_id
         WHERE i.identifier LIKE ? OR c.name LIKE ?
         ORDER BY i.created_at DESC
         LIMIT 5`,
        [like, like],
      ),
    ]);

    return c.json({ jobs, customers, assets, quotes, invoices }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 13. STRIPE ONLINE PORTAL PAYMENTS & WEBHOOK RECONCILIATION
// ════════════════════════════════════════════════════════════════════

async function getStripeSecretKey(): Promise<string> {
  const saved = await getEncryptedAppSetting("stripe_secret_key");
  if (saved) return saved;
  return (process.env.STRIPE_SECRET_KEY || "").trim();
}

async function getStripeWebhookSecret(): Promise<string> {
  const saved = await getEncryptedAppSetting("stripe_webhook_secret");
  if (saved) return saved;
  return (process.env.STRIPE_WEBHOOK_SECRET || "").trim();
}

async function getStripeClient(): Promise<Stripe | null> {
  const key = await getStripeSecretKey();
  if (!key) return null;
  return new Stripe(key);
}

function resolveStripeCurrency(symbol?: string): string {
  const s = (symbol || "$").trim();
  if (s === "€") return "eur";
  if (s === "£") return "gbp";
  if (s === "¥") return "jpy";
  if (s === "CA$" || s === "C$") return "cad";
  if (s === "A$") return "aud";
  return "usd";
}

function resolveSafeAppOrigin(c: { req: { header: (name: string) => string | undefined; url: string } }): string {
  const forwardedProto = (c.req.header("x-forwarded-proto") || "").split(",")[0]?.trim();
  const forwardedHost = (c.req.header("x-forwarded-host") || c.req.header("host") || "").split(",")[0]?.trim();
  if (forwardedHost && /^[A-Za-z0-9.:-]+$/.test(forwardedHost)) {
    const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : "https";
    return `${proto}://${forwardedHost}`;
  }
  try {
    const parsed = new URL(c.req.url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Fall back below
  }
  return "http://localhost:3000";
}

async function recordVerifiedStripePayment(params: {
  invoiceId: string;
  amountDollars: number;
  sessionId: string;
  paymentIntentId?: string | null;
}) {
  const inv = await get<{ id: string; identifier: string; customer_id: string; total: number; status: string }>(
    "SELECT id, identifier, customer_id, total, status FROM invoices WHERE id = ?",
    [params.invoiceId],
  );
  if (!inv || inv.status === "cancelled") return null;

  const extId = params.paymentIntentId || params.sessionId;
  const existing = await get<{ id: string }>(
    "SELECT id FROM invoice_payments WHERE external_payment_id = ? OR external_payment_id = ?",
    [extId, params.sessionId],
  );
  if (existing) {
    return await getInvoicePaymentSummary(inv.id, Number(inv.total || 0), inv.status);
  }

  const paidDate = new Date().toISOString().split("T")[0];
  const amountRounded = Math.round(params.amountDollars * 100) / 100;
  if (amountRounded <= 0) return null;

  try {
    await run(
      `INSERT INTO invoice_payments (invoice_id, amount, method, reference, notes, paid_date, created_by, external_payment_id)
       VALUES (?, ?, 'card', ?, ?, ?, 'Customer Portal (Stripe)', ?)`,
      [
        inv.id,
        amountRounded,
        params.sessionId,
        "Online balance payment via Customer Portal",
        paidDate,
        extId,
      ],
    );
  } catch (err) {
    const msg = (err as Error).message || "";
    if (!msg.includes("UNIQUE")) throw err;
  }

  const summary = await reconcileInvoiceBalance(inv.id, paidDate);
  if (summary?.status === "paid") {
    void emitWebhookEvent("invoice.paid", {
      invoice_id: inv.id,
      identifier: inv.identifier,
      customer_id: inv.customer_id,
      amount_paid: summary.amount_paid,
      payment_method: "card",
      stripe_session_id: params.sessionId,
    });
  }
  return summary;
}

async function getPaymentSettingsSummary() {
  const hasSavedStripeKey = await hasEncryptedAppSetting("stripe_secret_key");
  const hasEnvStripeKey = Boolean((process.env.STRIPE_SECRET_KEY || "").trim());
  const hasSavedWebhookSecret = await hasEncryptedAppSetting("stripe_webhook_secret");
  const hasEnvWebhookSecret = Boolean((process.env.STRIPE_WEBHOOK_SECRET || "").trim());
  return {
    stripeConfigured: hasSavedStripeKey || hasEnvStripeKey,
    hasSavedStripeKey,
    hasEnvStripeKey,
    webhookSecretConfigured: hasSavedWebhookSecret || hasEnvWebhookSecret,
    hasSavedWebhookSecret,
    hasEnvWebhookSecret,
  };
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
    const { errorResponse } = await enforceRole(c, ["admin"]);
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
            stripe_webhook_secret: z.string().trim().max(256).optional(),
            clear_stripe_key: z.boolean().optional(),
            clear_webhook_secret: z.boolean().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Encrypted Stripe payment settings saved", content: json(z.any()) },
      400: { description: "Invalid key format", content: json(ErrorSchema) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await enforceRole(c, ["admin"]);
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

    if (b.clear_webhook_secret) {
      await deleteAppSetting("stripe_webhook_secret");
    } else if (b.stripe_webhook_secret !== undefined && b.stripe_webhook_secret.length > 0) {
      if (!/^whsec_[A-Za-z0-9_]+$/.test(b.stripe_webhook_secret)) {
        return c.json({ error: "Stripe webhook secret must start with whsec_." }, 400);
      }
      await setEncryptedAppSetting("stripe_webhook_secret", b.stripe_webhook_secret);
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

  const stripe = await getStripeClient();
  if (!stripe) {
    return c.json({ error: "Online card payments are not configured on the server yet." }, 503);
  }

  const inv = await get<{ id: string; identifier: string; status: string; total: number; customer_id: string }>(
    "SELECT id, identifier, status, total, customer_id FROM invoices WHERE id = ? AND customer_id = ?",
    [invoiceId, link.customer_id],
  );
  if (!inv || inv.status === "cancelled") {
    return c.json({ error: "Invoice not found for this customer" }, 404);
  }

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

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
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
      metadata: {
        invoice_id: inv.id,
        invoice_identifier: inv.identifier,
        customer_id: link.customer_id,
        portal_token: token,
      },
      success_url: `${origin}/portal/${encodeURIComponent(token)}?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/portal/${encodeURIComponent(token)}?payment=cancelled`,
    });

    return c.json(
      {
        checkout_url: session.url,
        session_id: session.id,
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

  const stripe = await getStripeClient();
  if (!stripe) return c.json({ error: "Stripe is not configured" }, 503);

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.metadata?.portal_token !== token || session.metadata?.customer_id !== link.customer_id) {
      return c.json({ error: "Session does not belong to this portal link" }, 403);
    }
    if (session.payment_status === "paid" && session.metadata?.invoice_id) {
      const amountDollars = Number(session.amount_total || 0) / 100;
      const summary = await recordVerifiedStripePayment({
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
  const stripe = await getStripeClient();
  const webhookSecret = await getStripeWebhookSecret();
  if (!stripe || !webhookSecret) {
    return c.json({ error: "Stripe webhook secret not configured" }, 503);
  }
  const sig = c.req.header("stripe-signature");
  if (!sig) {
    return c.json({ error: "Missing Stripe-Signature header" }, 400);
  }

  const rawBody = await c.req.text();
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
  } catch (err) {
    return c.json({ error: `Webhook signature verification failed: ${(err as Error).message}` }, 400);
  }

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.payment_status === "paid" && session.metadata?.invoice_id) {
      const amountDollars = Number(session.amount_total || 0) / 100;
      await recordVerifiedStripePayment({
        invoiceId: session.metadata.invoice_id,
        amountDollars,
        sessionId: session.id,
        paymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null,
      });
    }
  }

  return c.json({ received: true }, 200);
});

// ════════════════════════════════════════════════════════════════════
// 14. VENDOR PURCHASE ORDERS & PARTS RECEIVING
// ════════════════════════════════════════════════════════════════════

async function loadPurchaseOrderDetail(poId: string) {
  const po = await get<Record<string, unknown>>(
    `SELECT po.*, l.name AS destination_location_name
     FROM purchase_orders po
     LEFT JOIN locations l ON l.id = po.destination_location_id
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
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
    return c.json({ purchase_orders }, 200);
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
    const { session, errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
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
        session?.name || "Office",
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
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
    const { errorResponse } = await enforceRole(c, ["admin", "dispatcher"]);
    if (errorResponse) return errorResponse as never;
    await ensurePartUnitsSchema();
    const { id } = c.req.valid("param");
    const po = await get<{
      id: string;
      identifier: string;
      vendor_name: string;
      vendor_invoice_number: string;
      status: string;
      destination_location_id: string | null;
      ordered_at: string;
    }>(
      "SELECT id, identifier, vendor_name, COALESCE(vendor_invoice_number, '') AS vendor_invoice_number, status, destination_location_id, ordered_at FROM purchase_orders WHERE id = ?",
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
    const { errorResponse } = await enforceRole(c, ["admin"]);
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

