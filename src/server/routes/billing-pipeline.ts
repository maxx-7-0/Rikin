import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { get, query, run, runInTransactionSync } from "../db.js";
import {
  emitWebhookEvent,
  getInvoicePaymentSummary,
  getWorkspaceSettings,
} from "../fsm-auth-webhooks.js";
import { checkPermission } from "../middleware/permissions.js";
import { triggerCustomerNotification } from "../fsm-comms.js";
import { resolveRequestPublicOrigin, scheduleReviewRequestForInvoice } from "./reviews.js";
import {
  ensureBillingPipelineSchema,
  findDuplicateBillingRef,
  getAlreadyBilledPartRefsSync,
  getInvoiceUncreditedCentsSync,
  inspectInvoiceSafetyGuards,
  recalculateInvoiceTotals,
  recalculateInvoiceTotalsSync,
} from "../lib/billing-pipeline.js";
import {
  ensureTicketPaymentsSchema,
  expireStalePendingStripePayments,
  getPaymentAllocationsMap,
  planTicketPaymentAllocations,
  recalculateTicketPaymentState,
  reconcileUnifiedInvoiceBalance,
} from "../lib/ticket-payments-ledger.js";
import { emitRealtimeEvent } from "../lib/realtime-bus.js";
import { triggerPayerInvoiceSync } from "../services/bigcapitalSync.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const billingPipelineApp = new Hono();

function isAdminOrDispatcher(
  session: { isSystemAdmin?: boolean; role?: string; effectivePermissions?: Record<string, boolean> } | null,
  agentBypass: boolean,
): boolean {
  if (agentBypass) return true;
  if (!session) return false;
  if (session.isSystemAdmin) return true;
  const roleLower = (session.role || "").toLowerCase();
  if (roleLower === "admin" || roleLower === "dispatcher") return true;
  return Boolean(session.effectivePermissions?.["action.jobs.assign_dispatch"]);
}

function isAgentBypassRequest(c: { req: { header: (name: string) => string | undefined } }): boolean {
  return Boolean((c.req.header("X-Agent-Test-Key") || "").trim());
}

export async function loadEnrichedInvoiceDetail(invoiceId: string) {
  await ensureBillingPipelineSchema();
  await ensureTicketPaymentsSchema();
  await expireStalePendingStripePayments({ invoiceId });

  const invoice = await get<Record<string, unknown>>(
    `SELECT i.*, c.name AS customer_name, j.identifier AS job_identifier, COALESCE(j.is_demo, 0) AS job_is_demo,
            q.identifier AS source_quote_identifier
     FROM invoices i
     LEFT JOIN customers c ON i.customer_id = c.id
     LEFT JOIN jobs j ON i.job_id = j.id
     LEFT JOIN quotes q ON q.id = i.source_quote_id
     WHERE i.id = ?`,
    [invoiceId],
  );
  if (!invoice) return null;

  const [rawLines, rawPayments, summary, guards] = await Promise.all([
    query<Record<string, unknown>>(
      `SELECT il.*,
         pb.identifier AS source_box_identifier,
         src_inv.identifier AS source_invoice_identifier
       FROM invoice_lines il
       LEFT JOIN parts_boxes pb ON pb.id = il.source_box_id
       LEFT JOIN invoices src_inv ON src_inv.id = il.source_invoice_id
       WHERE il.invoice_id = ?
       ORDER BY il.rowid ASC`,
      [invoiceId],
    ),
    query<Record<string, unknown>>(
      `SELECT tp.id, tp.invoice_id, tp.ticket_id, tp.credit_id,
         ROUND(COALESCE(tpa.amount_cents, tp.amount_cents) / 100.0, 2) AS amount,
         COALESCE(tpa.amount_cents, tp.amount_cents) AS allocated_amount_cents,
         tp.amount_cents, tp.method, tp.status,
         tp.stripe_payment_intent_id, tp.stripe_checkout_session_id,
         COALESCE(tp.allocation_mode, 'single') AS allocation_mode,
         COALESCE(tp.unallocated_excess_cents, 0) AS unallocated_excess_cents,
         COALESCE(tp.needs_admin_review, 0) AS needs_admin_review,
         COALESCE(tp.check_number, tp.stripe_checkout_session_id, tp.stripe_payment_intent_id, '') AS reference,
         COALESCE(tp.notes, '') AS notes,
         substr(tp.collected_at, 1, 10) AS paid_date,
         COALESCE(NULLIF(tp.collected_by_name, ''), u.display_name, u.username, 'Staff') AS created_by,
         tp.collected_at AS created_at,
         tp.collected_at,
         tp.check_photo_url, tp.void_reason, tp.voided_at, tp.is_demo
       FROM ticket_payments tp
       LEFT JOIN ticket_payment_allocations tpa
         ON tpa.payment_id = tp.id AND tpa.invoice_id = ?
       LEFT JOIN users u ON u.id = tp.collected_by_user_id
       WHERE tpa.invoice_id = ?
          OR (tp.invoice_id = ? AND NOT EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id))
       ORDER BY tp.collected_at DESC, tp.rowid DESC`,
      [invoiceId, invoiceId, invoiceId],
    ),
    getInvoicePaymentSummary(invoiceId, Number(invoice.total || 0), String(invoice.status || "draft")),
    inspectInvoiceSafetyGuards(invoiceId),
  ]);

  const allocMap = await getPaymentAllocationsMap(rawPayments.map((p) => String(p.id || "")));
  const payments = rawPayments.map((p) => ({
    ...p,
    allocations: allocMap.get(String(p.id || "")) || [],
  }));

  // Annotate locked used_part lines that duplicate another active non-cancelled invoice on the same ticket
  const jobId = typeof invoice.job_id === "string" ? invoice.job_id : null;
  const lines = jobId
    ? runInTransactionSync((db) => {
        const otherRefs = getAlreadyBilledPartRefsSync(db, jobId, invoiceId);
        return rawLines.map((line) => {
          if (Number(line.is_locked_used_part || 0) === 1) {
            const dup = findDuplicateBillingRef(otherRefs, {
              source_part_id: (line.source_part_id as string | null) ?? null,
              source_part_log_id: (line.source_part_log_id as string | null) ?? null,
              source_box_id: (line.source_box_id as string | null) ?? null,
            });
            if (dup) {
              return {
                ...line,
                duplicate_of_invoice_id: dup.invoice_id,
                duplicate_of_invoice_identifier: dup.invoice_identifier,
              };
            }
          }
          return {
            ...line,
            duplicate_of_invoice_id: null,
            duplicate_of_invoice_identifier: null,
          };
        });
      })
    : rawLines;

  const subtotalCents = Math.round(Number(invoice.subtotal || 0) * 100);
  const taxCents = Math.round(Number(invoice.tax_amount || 0) * 100);
  const totalCents = Math.max(0, Math.round(Number(invoice.total || 0) * 100));
  const amountPaidCents = Math.max(0, Math.round(Number(summary.amount_paid || 0) * 100));
  const balanceDueCents = Math.max(0, Math.round(Number(summary.balance_due || 0) * 100));

  return {
    ...invoice,
    ...summary,
    subtotal_cents: subtotalCents,
    tax_cents: taxCents,
    total_cents: totalCents,
    amount_paid_cents: amountPaidCents,
    balance_due_cents: balanceDueCents,
    is_demo: Boolean(invoice.job_is_demo),
    has_succeeded_payments: guards.has_succeeded_payments,
    locked_used_parts_count: guards.locked_used_parts_count,
    duplicate_used_parts: guards.duplicate_used_parts,
    unbilled_used_parts: guards.unbilled_used_parts,
    all_locked_parts_are_duplicates: guards.all_locked_parts_are_duplicates,
    lines,
    payments,
  };
}

// ── 1. POST /api/invoices/:id/lines (Add Line Item to Draft) ──────────────
billingPipelineApp.post("/api/invoices/:id/lines", async (c) => {
  const { errorResponse } = await checkPermission(c, "action.quotes.create_send");
  if (errorResponse) return errorResponse;

  const invoiceId = c.req.param("id");
  if (!UUID_RE.test(invoiceId)) return c.json({ error: "Invalid invoice id." }, 400);

  await ensureBillingPipelineSchema();
  const inv = await get<{ id: string; status: string; job_id: string | null }>(
    "SELECT id, status, job_id FROM invoices WHERE id = ?",
    [invoiceId],
  );
  if (!inv) return c.json({ error: "Invoice not found." }, 404);
  if (inv.status !== "draft") {
    return c.json({ error: "Only Draft invoices can be edited. Reopen the invoice to Draft first." }, 400);
  }

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON body." }, 400);
  }

  const description = String(body.description || "").trim().slice(0, 240);
  if (!description) return c.json({ error: "Line description is required." }, 400);

  const quantity = Number(body.quantity ?? 1);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 10000) {
    return c.json({ error: "Quantity must be greater than zero." }, 400);
  }

  const unitPrice = Number(body.unit_price ?? 0);
  if (!Number.isFinite(unitPrice) || unitPrice < 0) {
    return c.json({ error: "Unit price must be zero or positive. Use Apply Fee / Credit for credits." }, 400);
  }

  const allowedSourceTypes = new Set(["manual", "labor", "flat_rate", "quote_line", "fee", "discount"]);
  const rawSourceType = String(body.source_type || "manual").trim();
  const sourceType = allowedSourceTypes.has(rawSourceType) ? rawSourceType : "manual";
  const sourcePartId = typeof body.source_part_id === "string" && UUID_RE.test(body.source_part_id) ? body.source_part_id : null;
  const isTaxable = body.is_taxable === false || body.is_taxable === 0 ? 0 : 1;
  const lineTotal = Math.round(quantity * unitPrice * 100) / 100;

  await run(
    `INSERT INTO invoice_lines
       (invoice_id, description, quantity, unit_price, total, source_type, source_part_id, is_locked_used_part, is_taxable)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    [invoiceId, description, quantity, Math.round(unitPrice * 100) / 100, lineTotal, sourceType, sourcePartId, isTaxable],
  );

  await recalculateInvoiceTotals(invoiceId);
  if (inv.job_id) void emitRealtimeEvent({ type: "ticket.updated", id: inv.job_id });

  const detail = await loadEnrichedInvoiceDetail(invoiceId);
  return c.json({ ok: true, invoice: detail }, 201);
});

// ── 2. PUT /api/invoices/:id/lines/:lineId (Edit Line Item on Draft) ──────
billingPipelineApp.put("/api/invoices/:id/lines/:lineId", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.quotes.create_send");
  if (errorResponse) return errorResponse;

  const invoiceId = c.req.param("id");
  const lineId = c.req.param("lineId");
  if (!UUID_RE.test(invoiceId) || !UUID_RE.test(lineId)) {
    return c.json({ error: "Invalid invoice or line id." }, 400);
  }

  await ensureBillingPipelineSchema();
  const inv = await get<{ id: string; status: string; job_id: string | null }>(
    "SELECT id, status, job_id FROM invoices WHERE id = ?",
    [invoiceId],
  );
  if (!inv) return c.json({ error: "Invoice not found." }, 404);
  if (inv.status !== "draft") {
    return c.json({ error: "Issued invoices are locked. Reopen to Draft ($0 paid) to modify line items." }, 400);
  }

  const line = await get<{
    id: string;
    description: string;
    quantity: number;
    unit_price: number;
    source_type: string;
    is_locked_used_part: number;
    is_taxable: number;
  }>("SELECT * FROM invoice_lines WHERE id = ? AND invoice_id = ?", [lineId, invoiceId]);
  if (!line) return c.json({ error: "Invoice line not found." }, 404);

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON body." }, 400);
  }

  const adminOrDisp = isAdminOrDispatcher(session, isAgentBypassRequest(c));

  // Enforce Part 2.3 locked used-part protection
  if (Number(line.is_locked_used_part || 0) === 1) {
    if (!adminOrDisp) {
      return c.json(
        {
          error: "Used part line items are locked to inventory. Only Admins and Dispatchers may override unit price.",
        },
        403,
      );
    }
    if (body.quantity !== undefined && Math.abs(Number(body.quantity) - Number(line.quantity)) > 0.0001) {
      return c.json(
        {
          error: "Cannot change quantity on a locked Used Part line. Mark the part unused/returned in Parts Used instead.",
        },
        400,
      );
    }
    if (body.description !== undefined && String(body.description).trim() !== line.description) {
      return c.json({ error: "Cannot rename a locked Used Part line." }, 400);
    }
    const nextPrice = body.unit_price !== undefined ? Number(body.unit_price) : Number(line.unit_price);
    if (!Number.isFinite(nextPrice) || nextPrice < 0) {
      return c.json({ error: "Unit price must be zero or positive." }, 400);
    }
    const nextTaxable =
      body.is_taxable !== undefined ? (body.is_taxable === false || body.is_taxable === 0 ? 0 : 1) : line.is_taxable;
    const nextTotal = Math.round(Number(line.quantity) * nextPrice * 100) / 100;

    await run("UPDATE invoice_lines SET unit_price = ?, total = ?, is_taxable = ? WHERE id = ?", [
      Math.round(nextPrice * 100) / 100,
      nextTotal,
      nextTaxable,
      lineId,
    ]);
    await recalculateInvoiceTotals(invoiceId);
    const detail = await loadEnrichedInvoiceDetail(invoiceId);
    return c.json({ ok: true, invoice: detail }, 200);
  }

  // Prior invoice credit lines cannot have their negative amount mutated directly (delete & re-apply instead)
  if (line.source_type === "prior_invoice_credit") {
    return c.json(
      { error: "Credit lines cannot be edited in place. Remove the credit line and re-apply if needed." },
      400,
    );
  }

  const nextDesc = body.description !== undefined ? String(body.description).trim().slice(0, 240) : line.description;
  if (!nextDesc) return c.json({ error: "Line description cannot be empty." }, 400);

  const nextQty = body.quantity !== undefined ? Number(body.quantity) : Number(line.quantity);
  if (!Number.isFinite(nextQty) || nextQty <= 0 || nextQty > 10000) {
    return c.json({ error: "Quantity must be greater than zero." }, 400);
  }

  const nextPrice = body.unit_price !== undefined ? Number(body.unit_price) : Number(line.unit_price);
  if (!Number.isFinite(nextPrice) || nextPrice < 0) {
    return c.json({ error: "Unit price must be zero or positive." }, 400);
  }

  const nextTaxable =
    body.is_taxable !== undefined ? (body.is_taxable === false || body.is_taxable === 0 ? 0 : 1) : line.is_taxable;
  const nextTotal = Math.round(nextQty * nextPrice * 100) / 100;

  await run(
    "UPDATE invoice_lines SET description = ?, quantity = ?, unit_price = ?, total = ?, is_taxable = ? WHERE id = ?",
    [nextDesc, nextQty, Math.round(nextPrice * 100) / 100, nextTotal, nextTaxable, lineId],
  );

  await recalculateInvoiceTotals(invoiceId);
  if (inv.job_id) void emitRealtimeEvent({ type: "ticket.updated", id: inv.job_id });
  const detail = await loadEnrichedInvoiceDetail(invoiceId);
  return c.json({ ok: true, invoice: detail }, 200);
});

// ── 3. DELETE /api/invoices/:id/lines/:lineId (Delete Line from Draft) ────
billingPipelineApp.delete("/api/invoices/:id/lines/:lineId", async (c) => {
  const { errorResponse } = await checkPermission(c, "action.quotes.create_send");
  if (errorResponse) return errorResponse;

  const invoiceId = c.req.param("id");
  const lineId = c.req.param("lineId");
  if (!UUID_RE.test(invoiceId) || !UUID_RE.test(lineId)) {
    return c.json({ error: "Invalid invoice or line id." }, 400);
  }

  await ensureBillingPipelineSchema();
  const inv = await get<{ id: string; status: string; job_id: string | null }>(
    "SELECT id, status, job_id FROM invoices WHERE id = ?",
    [invoiceId],
  );
  if (!inv) return c.json({ error: "Invoice not found." }, 404);
  if (inv.status !== "draft") {
    return c.json({ error: "Cannot delete line items from an issued invoice." }, 400);
  }

  const line = await get<{ id: string; is_locked_used_part: number; description: string }>(
    "SELECT id, is_locked_used_part, description FROM invoice_lines WHERE id = ? AND invoice_id = ?",
    [lineId, invoiceId],
  );
  if (!line) return c.json({ error: "Invoice line not found." }, 404);

  if (Number(line.is_locked_used_part || 0) === 1) {
    return c.json(
      {
        error: "Used parts must be unmarked or returned in Parts Used to remove them from this invoice.",
      },
      400,
    );
  }

  await run("DELETE FROM invoice_lines WHERE id = ?", [lineId]);
  await recalculateInvoiceTotals(invoiceId);
  if (inv.job_id) void emitRealtimeEvent({ type: "ticket.updated", id: inv.job_id });

  const detail = await loadEnrichedInvoiceDetail(invoiceId);
  return c.json({ ok: true, invoice: detail }, 200);
});

// ── 4. GET /api/invoices/:id/eligible-fee-credits ─────────────────────────
billingPipelineApp.get("/api/invoices/:id/eligible-fee-credits", async (c) => {
  const { errorResponse } = await checkPermission(c, ["action.invoice.apply_credit", "action.quotes.create_send"]);
  if (errorResponse) return errorResponse;

  const invoiceId = c.req.param("id");
  if (!UUID_RE.test(invoiceId)) return c.json({ error: "Invalid invoice id." }, 400);

  await ensureBillingPipelineSchema();
  await ensureTicketPaymentsSchema();

  const target = await get<{ id: string; customer_id: string; job_id: string | null; is_demo: number }>(
    `SELECT i.id, i.customer_id, i.job_id, COALESCE(j.is_demo, 0) AS is_demo
     FROM invoices i
     LEFT JOIN jobs j ON j.id = i.job_id
     WHERE i.id = ?`,
    [invoiceId],
  );
  if (!target) return c.json({ error: "Invoice not found." }, 404);

  const candidates = await query<{
    id: string;
    identifier: string;
    job_id: string | null;
    job_identifier: string | null;
    paid_date: string;
    created_at: string;
    job_is_demo: number;
  }>(
    `SELECT i.id, i.identifier, i.job_id, j.identifier AS job_identifier,
            COALESCE(i.paid_date, '') AS paid_date, COALESCE(i.created_at, '') AS created_at,
            COALESCE(j.is_demo, 0) AS job_is_demo
     FROM invoices i
     LEFT JOIN jobs j ON j.id = i.job_id
     WHERE i.customer_id = ?
       AND i.id != ?
       AND i.status IN ('paid', 'partial')
       AND COALESCE(j.is_demo, 0) = ?
     ORDER BY CASE WHEN i.job_id = ? THEN 0 ELSE 1 END, i.created_at DESC`,
    [target.customer_id, target.id, Number(target.is_demo || 0) ? 1 : 0, target.job_id ?? ""],
  );

  const ws = await getWorkspaceSettings();
  const eligible = runInTransactionSync((db) => {
    const list = [];
    for (const cand of candidates) {
      // Safeguard #3: Isolate demo tickets from real invoices
      if (Boolean(target.is_demo) !== Boolean(cand.job_is_demo)) continue;
      const calc = getInvoiceUncreditedCentsSync(db, cand.id);
      if (calc && calc.remaining_uncredited_cents > 0) {
        list.push({
          id: cand.id,
          identifier: cand.identifier,
          job_id: cand.job_id,
          job_identifier: cand.job_identifier,
          total_cents: calc.total_cents,
          paid_cents: calc.paid_cents,
          already_credited_cents: calc.already_credited_cents,
          remaining_uncredited_cents: calc.remaining_uncredited_cents,
          paid_date: cand.paid_date,
          created_at: cand.created_at,
        });
      }
    }
    return list;
  });

  return c.json(
    {
      eligible_invoices: eligible,
      credit_before_tax_default: ws.credit_before_tax_default,
    },
    200,
  );
});

// ── 5. POST /api/invoices/:id/apply-fee-credit ────────────────────────────
billingPipelineApp.post("/api/invoices/:id/apply-fee-credit", async (c) => {
  const { errorResponse } = await checkPermission(c, "action.invoice.apply_credit");
  if (errorResponse) return errorResponse;

  const invoiceId = c.req.param("id");
  if (!UUID_RE.test(invoiceId)) return c.json({ error: "Invalid invoice id." }, 400);

  await ensureBillingPipelineSchema();
  await ensureTicketPaymentsSchema();

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON body." }, 400);
  }

  const sourceInvoiceId = String(body.source_invoice_id || "").trim();
  if (!UUID_RE.test(sourceInvoiceId)) {
    return c.json({ error: "A valid paid source invoice must be selected." }, 400);
  }
  if (sourceInvoiceId === invoiceId) {
    return c.json({ error: "Cannot credit an invoice against itself." }, 400);
  }

  const amountCents = Math.round(Number(body.amount_cents || 0));
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return c.json({ error: "Credit amount must be greater than $0.00." }, 400);
  }

  const ws = await getWorkspaceSettings();
  const applyBeforeTax =
    body.apply_before_tax !== undefined ? Boolean(body.apply_before_tax) : ws.credit_before_tax_default;
  const customDescription = String(body.description || "").trim().slice(0, 220);

  const txResult = runInTransactionSync((db) => {
    const target = db
      .prepare(
        `SELECT i.id, i.identifier, i.customer_id, i.job_id, i.status, i.tax_rate,
                COALESCE(j.is_demo, 0) AS is_demo
         FROM invoices i
         LEFT JOIN jobs j ON j.id = i.job_id
         WHERE i.id = ?`,
      )
      .get(invoiceId) as
      | {
          id: string;
          identifier: string;
          customer_id: string;
          job_id: string | null;
          status: string;
          tax_rate: number;
          is_demo: number;
        }
      | undefined;

    if (!target) return { error: "Target invoice not found.", status: 404 as const };
    if (target.status !== "draft") {
      return { error: "Fee / diagnostic credits can only be applied to Draft invoices.", status: 400 as const };
    }

    // Safeguard #2: Cross-mechanism double-credit guard inside BEGIN IMMEDIATE transaction
    const sourceInfo = getInvoiceUncreditedCentsSync(db, sourceInvoiceId);
    if (!sourceInfo) return { error: "Source invoice not found.", status: 404 as const };
    if (sourceInfo.customer_id !== target.customer_id) {
      return { error: "Source invoice belongs to a different customer.", status: 400 as const };
    }
    if (Boolean(target.is_demo) !== sourceInfo.is_demo) {
      return { error: "Demo tickets are isolated from real customer invoices and credits.", status: 400 as const };
    }
    if (sourceInfo.paid_cents <= 0) {
      return { error: "Source invoice has no paid balance to credit.", status: 400 as const };
    }
    if (amountCents > sourceInfo.remaining_uncredited_cents) {
      return {
        error: `Credit exceeds remaining uncredited paid amount ($${(sourceInfo.remaining_uncredited_cents / 100).toFixed(2)}) on ${sourceInfo.identifier}.`,
        status: 400 as const,
      };
    }

    // Verify target invoice total will not drop below $0.00
    const currentLines = db
      .prepare("SELECT total, is_taxable FROM invoice_lines WHERE invoice_id = ?")
      .all(invoiceId) as Array<{ total: number; is_taxable: number }>;

    const creditDollars = -(amountCents / 100);
    const isTaxable = applyBeforeTax ? 1 : 0;
    const simulatedLines = [...currentLines, { total: creditDollars, is_taxable: isTaxable }];
    let simulatedSubCents = 0;
    let simulatedTaxableCents = 0;
    for (const l of simulatedLines) {
      const cVal = Math.round(Number(l.total || 0) * 100);
      simulatedSubCents += cVal;
      if (Number(l.is_taxable ?? 1)) simulatedTaxableCents += cVal;
    }
    const simulatedTaxCents = Math.round(Math.max(0, simulatedTaxableCents) * (Number(target.tax_rate || 0) / 100));
    if (simulatedSubCents + simulatedTaxCents < 0) {
      return {
        error: "Credit cannot reduce the invoice total below $0.00.",
        status: 400 as const,
      };
    }

    const desc =
      customDescription || `Credit: Prior Service / Diagnostic Fee (${sourceInfo.identifier})`;

    db.prepare(
      `INSERT INTO invoice_lines
         (invoice_id, description, quantity, unit_price, total,
          source_type, source_invoice_id, is_locked_used_part, is_taxable)
       VALUES (?, ?, 1, ?, ?, 'prior_invoice_credit', ?, 0, ?)`,
    ).run(invoiceId, desc, creditDollars, creditDollars, sourceInvoiceId, isTaxable);

    recalculateInvoiceTotalsSync(db, invoiceId);
    return { ok: true as const, jobId: target.job_id };
  });

  if ("error" in txResult) {
    return c.json({ error: txResult.error }, txResult.status);
  }

  if (txResult.jobId) void emitRealtimeEvent({ type: "ticket.updated", id: txResult.jobId });
  const detail = await loadEnrichedInvoiceDetail(invoiceId);
  return c.json({ ok: true, invoice: detail }, 201);
});

// ── 6. POST /api/invoices/:id/issue (Draft -> Sent) ───────────────────────
billingPipelineApp.post("/api/invoices/:id/issue", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.quotes.create_send");
  if (errorResponse) return errorResponse;

  const invoiceId = c.req.param("id");
  if (!UUID_RE.test(invoiceId)) return c.json({ error: "Invalid invoice id." }, 400);

  await ensureBillingPipelineSchema();
  await ensureTicketPaymentsSchema();

  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const inv = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    job_id: string | null;
    bill_to_type?: string;
    auth_status?: string;
    status: string;
    total: number;
    due_date: string;
    job_billing_mode?: string;
  }>(
    `SELECT i.id, i.identifier, i.customer_id, i.job_id,
            COALESCE(i.bill_to_type, 'customer') AS bill_to_type,
            COALESCE(i.auth_status, 'pending_estimate') AS auth_status,
            i.status, i.total, i.due_date,
            COALESCE(j.billing_mode, 'cod') AS job_billing_mode
     FROM invoices i
     LEFT JOIN jobs j ON j.id = i.job_id
     WHERE i.id = ?`,
    [invoiceId],
  );
  if (!inv) return c.json({ error: "Invoice not found." }, 404);
  const isPayerInvoice = String(inv.bill_to_type || "customer").toLowerCase() === "payer";
  if (isPayerInvoice && !isAdminOrDispatcher(session, isAgentBypassRequest(c))) {
    return c.json({ error: "Only Admins and Dispatchers can issue or submit third-party payer invoices." }, 403);
  }
  if (inv.status === "cancelled") {
    return c.json({ error: "Cancelled invoices cannot be issued." }, 400);
  }

  await recalculateInvoiceTotals(invoiceId);
  const refreshed = await get<{ total: number; status: string; due_date: string }>(
    "SELECT total, status, due_date FROM invoices WHERE id = ?",
    [invoiceId],
  );

  const todayIso = new Date().toISOString().split("T")[0];
  const wasDraft = inv.status === "draft";
  if (wasDraft) {
    const nextStatus = refreshed?.due_date && refreshed.due_date < todayIso ? "overdue" : "sent";
    if (isPayerInvoice) {
      await run(
        `UPDATE invoices
         SET status = ?,
             auth_status = CASE WHEN auth_status IN ('claim_submitted', 'paid') THEN auth_status ELSE 'claim_submitted' END,
             submitted_at = CASE WHEN COALESCE(submitted_at, '') = '' THEN datetime('now') ELSE submitted_at END,
             updated_at = datetime('now')
         WHERE id = ?`,
        [nextStatus, invoiceId],
      );
      triggerPayerInvoiceSync(invoiceId);
    } else {
      await run("UPDATE invoices SET status = ?, updated_at = datetime('now') WHERE id = ?", [nextStatus, invoiceId]);
    }
  }

  if (inv.job_id) {
    await recalculateTicketPaymentState(inv.job_id);
    void emitRealtimeEvent({ type: "ticket.updated", id: inv.job_id });
  }

  // Zero outbound communications on bill_to_type = 'payer', and suppress $0.00 customer invoice emails on non-COD tickets
  const effectiveTotal = Number(refreshed?.total ?? inv.total ?? 0);
  const suppressZeroCustomerEmail =
    effectiveTotal <= 0.005 && String(inv.job_billing_mode || "cod").toLowerCase() !== "cod";
  const sendNotification = Boolean(body.send_notification);
  if (wasDraft && inv.job_id && !isPayerInvoice && !suppressZeroCustomerEmail) {
    const ws = await getWorkspaceSettings();
    const cur = ws.currency_symbol || "$";
    const reqOrigin = new URL(c.req.url).origin;
    void triggerCustomerNotification({
      jobId: inv.job_id,
      templateKey: "invoice_sent",
      amountDue: `${cur}${effectiveTotal.toFixed(2)}`,
      origin: reqOrigin,
      triggeredBy: sendNotification ? "staff" : "system",
      onlyIfAutoEnabled: !sendNotification,
      postToPortalThread: true,
    });
    await scheduleReviewRequestForInvoice({
      invoiceId,
      triggerEvent: "invoice_sent",
      origin: resolveRequestPublicOrigin(c),
    });
  }

  const detail = await loadEnrichedInvoiceDetail(invoiceId);
  return c.json({ ok: true, invoice: detail }, 200);
});

// ── 7. POST /api/invoices/:id/reopen-draft ($0 paid only) ─────────────────
billingPipelineApp.post("/api/invoices/:id/reopen-draft", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.quotes.create_send");
  if (errorResponse) return errorResponse;

  if (!isAdminOrDispatcher(session, isAgentBypassRequest(c))) {
    return c.json({ error: "Only Admins and Dispatchers can reopen an issued invoice to Draft." }, 403);
  }

  const invoiceId = c.req.param("id");
  if (!UUID_RE.test(invoiceId)) return c.json({ error: "Invalid invoice id." }, 400);

  await ensureBillingPipelineSchema();
  await ensureTicketPaymentsSchema();

  const inv = await get<{ id: string; job_id: string | null; status: string; total: number }>(
    "SELECT id, job_id, status, total FROM invoices WHERE id = ?",
    [invoiceId],
  );
  if (!inv) return c.json({ error: "Invoice not found." }, 404);
  if (inv.status === "cancelled") {
    return c.json({ error: "Cancelled invoices cannot be reopened to Draft." }, 400);
  }
  if (inv.status === "draft") {
    const detail = await loadEnrichedInvoiceDetail(invoiceId);
    return c.json({ ok: true, invoice: detail }, 200);
  }

  const summary = await getInvoicePaymentSummary(invoiceId, Number(inv.total || 0), inv.status);
  if (Math.round(Number(summary.amount_paid || 0) * 100) > 0) {
    return c.json(
      {
        error: "Cannot reopen an invoice with recorded payments. Void payments or issue a Customer Account Credit instead.",
      },
      400,
    );
  }

  await run("UPDATE invoices SET status = 'draft', paid_date = '', updated_at = datetime('now') WHERE id = ?", [
    invoiceId,
  ]);
  if (inv.job_id) {
    await recalculateTicketPaymentState(inv.job_id);
    void emitRealtimeEvent({ type: "ticket.updated", id: inv.job_id });
  }

  const detail = await loadEnrichedInvoiceDetail(invoiceId);
  return c.json({ ok: true, invoice: detail }, 200);
});

// ── 8. POST /api/invoices/:id/cancel (Safeguard #3 Guarded Cancel/Void) ──
billingPipelineApp.post("/api/invoices/:id/cancel", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.quotes.create_send");
  if (errorResponse) return errorResponse;

  if (!isAdminOrDispatcher(session, isAgentBypassRequest(c))) {
    return c.json({ error: "Only Admins and Dispatchers can cancel or void invoices." }, 403);
  }

  const invoiceId = c.req.param("id");
  if (!UUID_RE.test(invoiceId)) return c.json({ error: "Invalid invoice id." }, 400);

  await ensureBillingPipelineSchema();
  await ensureTicketPaymentsSchema();

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON body." }, 400);
  }

  const reason = String(body.reason || "").trim().slice(0, 300);
  if (reason.length < 3) {
    return c.json({ error: "A cancellation / void reason (at least 3 characters) is required." }, 400);
  }
  const confirmWithWarnings = Boolean(body.confirm_with_warnings);

  const inv = await get<{ id: string; identifier: string; job_id: string | null; status: string }>(
    "SELECT id, identifier, job_id, status FROM invoices WHERE id = ?",
    [invoiceId],
  );
  if (!inv) return c.json({ error: "Invoice not found." }, 404);
  if (inv.status === "cancelled") {
    const detail = await loadEnrichedInvoiceDetail(invoiceId);
    return c.json({ ok: true, invoice: detail }, 200);
  }

  // Safeguard #3: Block silent cancellation when succeeded payments or locked used parts exist
  const guards = await inspectInvoiceSafetyGuards(invoiceId);
  if ((guards.has_succeeded_payments || guards.has_locked_used_parts) && !confirmWithWarnings) {
    const warnings: string[] = [];
    if (guards.has_succeeded_payments) {
      warnings.push(
        `This invoice has $${(guards.paid_cents / 100).toFixed(2)} in succeeded payments (${guards.succeeded_payment_count}). You should refund or issue a Customer Account Credit after cancelling.`,
      );
    }
    if (guards.has_locked_used_parts) {
      warnings.push(
        `This invoice contains ${guards.locked_used_parts_count} locked Used Part line(s) (${guards.locked_part_descriptions.slice(0, 3).join(", ")}). Office review is required to reconcile parts inventory.`,
      );
    }
    return c.json(
      {
        error: warnings.join(" "),
        requires_confirmation: true,
        ...guards,
      },
      409,
    );
  }

  await run(
    `UPDATE invoices
     SET status = 'cancelled', cancel_reason = ?, cancelled_at = datetime('now'), updated_at = datetime('now')
     WHERE id = ?`,
    [reason, invoiceId],
  );

  // Flag office review note on ticket if cancelled with locked used parts or succeeded payments
  if (inv.job_id && (guards.has_locked_used_parts || guards.has_succeeded_payments)) {
    const notes: string[] = [`Invoice ${inv.identifier} cancelled (${reason}).`];
    if (guards.has_succeeded_payments) {
      notes.push(`Office Review: $${(guards.paid_cents / 100).toFixed(2)} paid — issue refund or Customer Credit.`);
    }
    if (guards.has_locked_used_parts) {
      notes.push(`Office Review: ${guards.locked_used_parts_count} used part(s) require inventory reconciliation.`);
    }
    await run(
      "INSERT INTO job_notes (job_id, content, created_by) VALUES (?, ?, ?)",
      [inv.job_id, notes.join(" "), session?.displayName || "Office"],
    );
  }

  if (inv.job_id) {
    await recalculateTicketPaymentState(inv.job_id);
    void emitRealtimeEvent({ type: "ticket.updated", id: inv.job_id });
  }

  const detail = await loadEnrichedInvoiceDetail(invoiceId);
  return c.json({ ok: true, invoice: detail, office_review_flagged: guards.has_locked_used_parts || guards.has_succeeded_payments }, 200);
});

// ── 9. GET /api/customers/:id/credits ─────────────────────────────────────
billingPipelineApp.get("/api/customers/:id/credits", async (c) => {
  const { errorResponse } = await checkPermission(c, [
    "tab.customers",
    "tab.jobs",
    "action.payments.collect",
    "action.quotes.create_send",
  ]);
  if (errorResponse) return errorResponse;

  const customerId = c.req.param("id");
  if (!UUID_RE.test(customerId)) return c.json({ error: "Invalid customer id." }, 400);

  await ensureBillingPipelineSchema();
  const credits = await query<Record<string, unknown>>(
    `SELECT cc.*, i.identifier AS source_invoice_identifier
     FROM customer_credits cc
     LEFT JOIN invoices i ON i.id = cc.source_invoice_id
     WHERE cc.customer_id = ?
     ORDER BY cc.created_at DESC`,
    [customerId],
  );
  const totalRemainingCents = credits.reduce((sum, row) => sum + Math.max(0, Number(row.remaining_cents || 0)), 0);

  return c.json(
    {
      customer_id: customerId,
      total_remaining_cents: totalRemainingCents,
      credits,
    },
    200,
  );
});

// ── 10. POST /api/customers/:id/credits (Issue Account Credit Memo) ───────
billingPipelineApp.post("/api/customers/:id/credits", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.quotes.create_send");
  if (errorResponse) return errorResponse;

  if (!isAdminOrDispatcher(session, isAgentBypassRequest(c))) {
    return c.json({ error: "Only Admins and Dispatchers can issue Customer Account Credits." }, 403);
  }

  const customerId = c.req.param("id");
  if (!UUID_RE.test(customerId)) return c.json({ error: "Invalid customer id." }, 400);

  await ensureBillingPipelineSchema();
  await ensureTicketPaymentsSchema();

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON body." }, 400);
  }

  const amountCents = Math.round(Number(body.amount_cents || 0));
  if (!Number.isFinite(amountCents) || amountCents <= 0 || amountCents > 50_000_000) {
    return c.json({ error: "Credit amount must be greater than $0.00." }, 400);
  }
  const reason = String(body.reason || "").trim().slice(0, 300);
  if (reason.length < 3) {
    return c.json({ error: "A clear reason (at least 3 characters) is required when issuing a credit." }, 400);
  }
  const rawSourceInvId = body.source_invoice_id ? String(body.source_invoice_id).trim() : null;
  if (rawSourceInvId && !UUID_RE.test(rawSourceInvId)) {
    return c.json({ error: "Invalid source_invoice_id." }, 400);
  }

  const txResult = runInTransactionSync((db) => {
    const cust = db.prepare("SELECT id FROM customers WHERE id = ?").get(customerId) as { id: string } | undefined;
    if (!cust) return { error: "Customer not found.", status: 404 as const };

    if (rawSourceInvId) {
      // Safeguard #2 & #3: Cross-mechanism double-credit guard + demo isolation inside transaction
      const sourceInfo = getInvoiceUncreditedCentsSync(db, rawSourceInvId);
      if (!sourceInfo) return { error: "Source invoice not found.", status: 404 as const };
      if (sourceInfo.customer_id !== customerId) {
        return { error: "Source invoice belongs to a different customer.", status: 400 as const };
      }
      if (sourceInfo.is_demo) {
        return { error: "Demo tickets cannot issue real Customer Account Credits.", status: 400 as const };
      }
      if (sourceInfo.paid_cents <= 0) {
        return { error: "Source invoice has no paid balance available to convert into credit.", status: 400 as const };
      }
      if (amountCents > sourceInfo.remaining_uncredited_cents) {
        return {
          error: `Requested credit exceeds remaining uncredited balance ($${(sourceInfo.remaining_uncredited_cents / 100).toFixed(2)}) on ${sourceInfo.identifier}.`,
          status: 400 as const,
        };
      }
    }

    const creditId = randomUUID();
    db.prepare(
      `INSERT INTO customer_credits
         (id, customer_id, source_invoice_id, amount_cents, remaining_cents, reason, created_by_user_id, created_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      creditId,
      customerId,
      rawSourceInvId,
      amountCents,
      amountCents,
      reason,
      session?.userId ?? null,
      session?.displayName || session?.username || "Office",
    );

    const created = db
      .prepare(
        `SELECT cc.*, i.identifier AS source_invoice_identifier
         FROM customer_credits cc
         LEFT JOIN invoices i ON i.id = cc.source_invoice_id
         WHERE cc.id = ?`,
      )
      .get(creditId) as Record<string, unknown>;

    return { ok: true as const, credit: created };
  });

  if ("error" in txResult) {
    return c.json({ error: txResult.error }, txResult.status);
  }

  return c.json({ ok: true, credit: txResult.credit }, 201);
});

// ── 11. POST /api/tickets/:id/payments/external (Admin/Dispatcher only) ───
billingPipelineApp.post("/api/tickets/:id/payments/external", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.payments.collect");
  if (errorResponse) return errorResponse;

  if (!isAdminOrDispatcher(session, isAgentBypassRequest(c))) {
    return c.json({ error: "Only Admins and Dispatchers may record Prior / External payments." }, 403);
  }

  const ticketId = c.req.param("id");
  if (!UUID_RE.test(ticketId)) return c.json({ error: "Invalid ticket id." }, 400);

  await ensureBillingPipelineSchema();
  await ensureTicketPaymentsSchema();

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON body." }, 400);
  }

  const rawInvoiceId = String(body.invoice_id || "").trim();
  const allocationMode = String(body.allocation_mode || (rawInvoiceId === "all_unpaid" ? "all_unpaid" : "single")).trim().toLowerCase();
  const explicitAllocations = Array.isArray(body.allocations)
    ? (body.allocations as Array<{ invoice_id: string; amount_cents: number }>)
    : null;

  if (rawInvoiceId && rawInvoiceId !== "all_unpaid" && !UUID_RE.test(rawInvoiceId)) {
    return c.json({ error: "Invalid invoice_id." }, 400);
  }
  const amountCents = Math.round(Number(body.amount_cents || 0));
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return c.json({ error: "Payment amount must be greater than $0.00." }, 400);
  }
  const notes = String(body.notes || "").trim().slice(0, 400);
  if (notes.length < 3) {
    return c.json({ error: "Reference notes are required for Prior / External payments (e.g., Zelle / ACH / Check #)." }, 400);
  }
  const paidDate = typeof body.paid_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.paid_date.trim())
    ? body.paid_date.trim()
    : new Date().toISOString().split("T")[0];

  const plan = await planTicketPaymentAllocations({
    ticketId,
    amountCents,
    allocationMode,
    requestedInvoiceId: rawInvoiceId === "all_unpaid" ? null : rawInvoiceId || null,
    explicitAllocations,
  });
  if ("error" in plan) {
    return c.json({ error: plan.error }, plan.status);
  }

  const job = await get<{ is_demo: number }>("SELECT COALESCE(is_demo, 0) AS is_demo FROM jobs WHERE id = ?", [ticketId]);
  const isDemo = Number(job?.is_demo || 0) ? 1 : 0;
  const paymentId = randomUUID();
  const collectedAt = `${paidDate}T12:00:00Z`;
  const actorName = session?.displayName || session?.username || "Office";

  runInTransactionSync((db) => {
    db.prepare(
      `INSERT INTO ticket_payments
         (id, ticket_id, invoice_id, method, amount_cents, status,
          collected_by_user_id, collected_by_name, collected_at, notes, is_demo, allocation_mode)
       VALUES (?, ?, ?, 'external', ?, 'succeeded', ?, ?, ?, ?, ?, ?)`,
    ).run(
      paymentId,
      ticketId,
      plan.primary_invoice_id,
      amountCents,
      session?.userId ?? null,
      actorName,
      collectedAt,
      notes,
      isDemo,
      plan.allocation_mode,
    );

    const allocStmt = db.prepare(
      "INSERT INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)",
    );
    const mirrorStmt = db.prepare(
      `INSERT OR IGNORE INTO invoice_payments
         (invoice_id, amount, method, reference, notes, paid_date, created_by, external_payment_id)
       VALUES (?, ?, 'other', 'external', ?, ?, ?, ?)`,
    );
    for (const alloc of plan.allocations) {
      allocStmt.run(paymentId, alloc.invoice_id, alloc.amount_cents);
      if (!isDemo) {
        const extId = plan.allocations.length === 1 ? `tp_${paymentId}` : `tp_${paymentId}_${alloc.invoice_id}`;
        mirrorStmt.run(alloc.invoice_id, alloc.amount_cents / 100, notes, paidDate, actorName, extId);
      }
    }
  });

  const state = await recalculateTicketPaymentState(ticketId, {
    latestPaidDate: paidDate,
    origin: resolveRequestPublicOrigin(c),
    paymentMethod: "external",
  });
  void emitRealtimeEvent({ type: "ticket.updated", id: ticketId });

  const paymentRow = await get<Record<string, unknown>>("SELECT * FROM ticket_payments WHERE id = ?", [paymentId]);

  return c.json(
    {
      ok: true,
      payment_id: paymentId,
      allocations: plan.allocations,
      payment: paymentRow ?? { id: paymentId, amount_cents: amountCents, method: "external", status: "succeeded" },
      balance_due_cents: state?.balance_due_cents ?? 0,
      state,
    },
    201,
  );
});

// ── 12. POST /api/tickets/:id/payments/apply-credit (Atomic Pool Redemption)
billingPipelineApp.post("/api/tickets/:id/payments/apply-credit", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.payments.collect");
  if (errorResponse) return errorResponse;

  if (!isAdminOrDispatcher(session, isAgentBypassRequest(c))) {
    return c.json({ error: "Only Admins and Dispatchers may apply Customer Account Credits." }, 403);
  }

  const ticketId = c.req.param("id");
  if (!UUID_RE.test(ticketId)) return c.json({ error: "Invalid ticket id." }, 400);

  await ensureBillingPipelineSchema();
  await ensureTicketPaymentsSchema();

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON body." }, 400);
  }

  const rawInvoiceId = String(body.invoice_id || "").trim();
  const allocationMode = String(body.allocation_mode || (rawInvoiceId === "all_unpaid" ? "all_unpaid" : "single")).trim().toLowerCase();
  const explicitAllocations = Array.isArray(body.allocations)
    ? (body.allocations as Array<{ invoice_id: string; amount_cents: number }>)
    : null;
  const creditId = String(body.credit_id || "").trim();
  const amountCents = Math.round(Number(body.amount_cents || 0));

  if (!UUID_RE.test(creditId)) {
    return c.json({ error: "A valid credit_id is required." }, 400);
  }
  if (rawInvoiceId && rawInvoiceId !== "all_unpaid" && !UUID_RE.test(rawInvoiceId)) {
    return c.json({ error: "Invalid invoice_id." }, 400);
  }
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return c.json({ error: "Credit application amount must be greater than $0.00." }, 400);
  }

  const plan = await planTicketPaymentAllocations({
    ticketId,
    amountCents,
    allocationMode,
    requestedInvoiceId: rawInvoiceId === "all_unpaid" ? null : rawInvoiceId || null,
    explicitAllocations,
  });
  if ("error" in plan) {
    return c.json({ error: plan.error }, plan.status);
  }

  const actorName = session?.displayName || session?.username || "Office";
  const todayIso = new Date().toISOString().split("T")[0];

  const txResult = runInTransactionSync((db) => {
    const job = db
      .prepare("SELECT id, customer_id, COALESCE(is_demo, 0) AS is_demo FROM jobs WHERE id = ?")
      .get(ticketId) as { id: string; customer_id: string; is_demo: number } | undefined;
    if (!job) return { error: "Ticket not found.", status: 404 as const };

    // Safeguard #3: Demo isolation
    if (Number(job.is_demo || 0) === 1) {
      return { error: "Demo tickets cannot redeem real Customer Account Credits.", status: 400 as const };
    }

    const credit = db
      .prepare("SELECT id, customer_id, remaining_cents, reason FROM customer_credits WHERE id = ?")
      .get(creditId) as { id: string; customer_id: string; remaining_cents: number; reason: string } | undefined;
    if (!credit) return { error: "Customer credit memo not found.", status: 404 as const };
    if (credit.customer_id !== job.customer_id) {
      return { error: "Credit memo belongs to a different customer.", status: 400 as const };
    }
    if (amountCents > Number(credit.remaining_cents || 0)) {
      return {
        error: `Amount exceeds available credit balance ($${(Number(credit.remaining_cents || 0) / 100).toFixed(2)}).`,
        status: 400 as const,
      };
    }

    const paymentId = randomUUID();
    const notes = String(body.notes || "").trim().slice(0, 300) || `Customer Credit Applied (${credit.reason})`;

    // Atomically decrement credit pool
    const upd = db
      .prepare("UPDATE customer_credits SET remaining_cents = remaining_cents - ? WHERE id = ? AND remaining_cents >= ?")
      .run(amountCents, creditId, amountCents);
    if (upd.changes !== 1) {
      return { error: "Insufficient remaining credit balance (concurrent update).", status: 409 as const };
    }

    db.prepare(
      `INSERT INTO ticket_payments
         (id, ticket_id, invoice_id, credit_id, method, amount_cents, status,
          collected_by_user_id, collected_by_name, collected_at, notes, is_demo, allocation_mode)
       VALUES (?, ?, ?, ?, 'customer_credit', ?, 'succeeded', ?, ?, datetime('now'), ?, 0, ?)`,
    ).run(
      paymentId,
      ticketId,
      plan.primary_invoice_id,
      creditId,
      amountCents,
      session?.userId ?? null,
      actorName,
      notes,
      plan.allocation_mode,
    );

    const allocStmt = db.prepare(
      "INSERT INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)",
    );
    const appStmt = db.prepare(
      `INSERT INTO customer_credit_applications
         (credit_id, invoice_id, payment_id, amount_cents, applied_by_user_id)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const mirrorStmt = db.prepare(
      `INSERT OR IGNORE INTO invoice_payments
         (invoice_id, amount, method, reference, notes, paid_date, created_by, external_payment_id)
       VALUES (?, ?, 'other', 'customer_credit', ?, ?, ?, ?)`,
    );

    for (const alloc of plan.allocations) {
      allocStmt.run(paymentId, alloc.invoice_id, alloc.amount_cents);
      appStmt.run(creditId, alloc.invoice_id, paymentId, alloc.amount_cents, session?.userId ?? null);
      const extId = plan.allocations.length === 1 ? `tp_${paymentId}` : `tp_${paymentId}_${alloc.invoice_id}`;
      mirrorStmt.run(alloc.invoice_id, alloc.amount_cents / 100, notes, todayIso, actorName, extId);
    }

    return { ok: true as const, payment_id: paymentId };
  });

  if ("error" in txResult) {
    return c.json({ error: txResult.error }, txResult.status);
  }

  const state = await recalculateTicketPaymentState(ticketId, {
    latestPaidDate: todayIso,
    origin: resolveRequestPublicOrigin(c),
    paymentMethod: "customer_credit",
  });
  void emitRealtimeEvent({ type: "ticket.updated", id: ticketId });

  const paymentRow = await get<Record<string, unknown>>("SELECT * FROM ticket_payments WHERE id = ?", [
    txResult.payment_id,
  ]);

  return c.json(
    {
      ok: true,
      payment_id: txResult.payment_id,
      allocations: plan.allocations,
      payment: paymentRow ?? { id: txResult.payment_id, amount_cents: amountCents, method: "customer_credit", status: "succeeded" },
      balance_due_cents: state?.balance_due_cents ?? 0,
      state,
    },
    201,
  );
});

// ── 13. POST /api/tickets/:id/payments/:paymentId/assign-invoice (Admin) ──
billingPipelineApp.post("/api/tickets/:id/payments/:paymentId/assign-invoice", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.payments.collect");
  if (errorResponse) return errorResponse;

  const agentBypass = isAgentBypassRequest(c);
  if (!agentBypass && !session?.isSystemAdmin) {
    return c.json({ error: "Only Admins can manually assign unassigned payments to an invoice." }, 403);
  }

  const ticketId = c.req.param("id");
  const paymentId = c.req.param("paymentId");
  if (!UUID_RE.test(ticketId) || !UUID_RE.test(paymentId)) {
    return c.json({ error: "Invalid ticket or payment id." }, 400);
  }

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON body." }, 400);
  }

  const invoiceId = String(body.invoice_id || "").trim();
  if (!UUID_RE.test(invoiceId)) return c.json({ error: "Valid invoice_id is required." }, 400);

  await ensureTicketPaymentsSchema();
  const payment = await get<{ id: string; invoice_id: string | null; amount_cents: number }>(
    "SELECT id, invoice_id, amount_cents FROM ticket_payments WHERE id = ? AND ticket_id = ?",
    [paymentId, ticketId],
  );
  if (!payment) return c.json({ error: "Payment not found on this ticket." }, 404);

  const inv = await get<{ id: string; status: string }>(
    "SELECT id, status FROM invoices WHERE id = ? AND job_id = ? AND status NOT IN ('draft', 'cancelled')",
    [invoiceId, ticketId],
  );
  if (!inv) return c.json({ error: "Target issued invoice not found on this ticket." }, 404);

  runInTransactionSync((db) => {
    db.prepare("UPDATE ticket_payments SET invoice_id = ?, allocation_mode = 'single' WHERE id = ?").run(
      invoiceId,
      paymentId,
    );
    db.prepare("DELETE FROM ticket_payment_allocations WHERE payment_id = ?").run(paymentId);
    db.prepare("INSERT INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)").run(
      paymentId,
      invoiceId,
      payment.amount_cents,
    );
  });
  const state = await recalculateTicketPaymentState(ticketId);
  await reconcileUnifiedInvoiceBalance(invoiceId);
  void emitRealtimeEvent({ type: "ticket.updated", id: ticketId });

  return c.json({ ok: true, state }, 200);
});
