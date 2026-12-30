import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenAPIHono } from "../app-factory.js";
import { get, query, run, runInTransactionSync } from "../db.js";
import { getWorkspaceSettings } from "../fsm-auth-webhooks.js";
import {
  checkPermission,
  getActorAttribution,
  getSessionFromContext,
  isAgentBypassRequest,
} from "../middleware/permissions.js";
import { isFieldScopedSession } from "../../shared/permissions.js";
import { emitRealtimeEvent } from "../lib/realtime-bus.js";
import { deliverEmailWithFallback } from "../lib/notifications.js";
import {
  getStripeClientContext,
  resolveSafeAppOrigin,
  resolveStripeCurrency,
} from "../lib/stripe-config.js";
import {
  computeTicketPaymentState,
  ensureTicketPaymentsSchema,
  expireStalePendingStripePayments,
  finalizeVerifiedStripePayment,
  getPaymentAllocationsMap,
  planTicketPaymentAllocations,
  recalculateTicketPaymentState,
  reconcileUnifiedInvoiceBalance,
  settlePaymentAllocationsSafelySync,
  type PlannedAllocation,
  type TicketPaymentRow,
} from "../lib/ticket-payments-ledger.js";

const rootDir = fileURLToPath(new URL("../../..", import.meta.url));
function getUploadsDir(): string {
  const configured = (process.env.UPLOADS_DIR || "").trim();
  return configured ? resolve(rootDir, configured) : resolve(rootDir, ".data", "uploads");
}

const MAX_CHECK_PHOTO_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  "image/webp": ".webp",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHECK_PHOTO_FILE_RE = /^check-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp)$/i;

export const ticketPaymentsApp = new OpenAPIHono();

function canSessionVoidPayments(
  session: Awaited<ReturnType<typeof getSessionFromContext>>,
  agentBypass: boolean,
): boolean {
  if (!session) return agentBypass;
  if (session.isSystemAdmin) return true;
  return session.effectivePermissions["action.payments.void_refund"] === true;
}

function canSessionCollectPayments(
  session: Awaited<ReturnType<typeof getSessionFromContext>>,
  agentBypass: boolean,
): boolean {
  if (!session) return agentBypass;
  if (session.isSystemAdmin) return true;
  const roleLower = (session.roleName || "").trim().toLowerCase();
  if (roleLower === "admin" || roleLower === "owner") return true;
  return session.effectivePermissions["action.payments.collect"] === true;
}

function formatCents(cents: number, symbol = "$"): string {
  return `${symbol}${(Math.max(0, cents) / 100).toFixed(2)}`;
}

function formatMethodLabel(method: string): string {
  switch (method) {
    case "cash":
      return "Cash";
    case "check":
      return "Check";
    case "stripe_card":
      return "Card";
    case "stripe_qr":
      return "Scan QR";
    case "stripe_terminal":
      return "Tap to Pay";
    case "customer_portal":
      return "Portal";
    case "external":
      return "External";
    case "customer_credit":
      return "Customer Credit";
    default:
      return method;
  }
}

function allocationSignature(allocs: Array<{ invoice_id: string; amount_cents: number }>): string {
  return [...allocs]
    .sort((a, b) => a.invoice_id.localeCompare(b.invoice_id))
    .map((a) => `${a.invoice_id}:${a.amount_cents}`)
    .join("|");
}

function validateSafeRelativePhotoUrl(raw: string | null | undefined): string | null {
  const val = (raw || "").trim();
  if (!val) return null;
  if (
    val.startsWith("/api/ticket-payments/check-photos/") ||
    val.startsWith("/api/photos/")
  ) {
    if (val.includes("..") || /[\s<>"'`]/.test(val)) return null;
    return val;
  }
  return null;
}

function saveCheckPhotoBuffer(bytes: Buffer, mimeType: string): { url: string; filename: string } | { error: string } {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_CHECK_PHOTO_BYTES) {
    return { error: "Check photo must be between 1 byte and 5 MB." };
  }
  const normalizedMime = mimeType.toLowerCase();
  const ext = ALLOWED_IMAGE_MIMES[normalizedMime];
  if (!ext) {
    return { error: "Check photo must be a JPEG, PNG, or WebP image." };
  }
  const uploadsDir = getUploadsDir();
  if (!existsSync(uploadsDir)) mkdirSync(uploadsDir, { recursive: true });
  const filename = `check-${randomUUID()}${ext}`;
  writeFileSync(join(uploadsDir, filename), bytes);
  return { filename, url: `/api/ticket-payments/check-photos/${filename}` };
}

async function fetchTicketPaymentsList(ticketId: string, invoiceIds: string[]): Promise<TicketPaymentRow[]> {
  const uniqueIds = Array.from(new Set(invoiceIds.filter((id) => UUID_RE.test(id))));
  let rows: TicketPaymentRow[];
  if (uniqueIds.length > 0) {
    const placeholders = uniqueIds.map(() => "?").join(", ");
    rows = await query<TicketPaymentRow>(
      `SELECT tp.id, tp.ticket_id, tp.invoice_id, inv.identifier AS invoice_identifier,
         tp.credit_id, tp.method, tp.amount_cents,
         tp.tendered_cents, tp.change_due_cents, tp.status,
         tp.check_number, tp.check_photo_url,
         tp.stripe_payment_intent_id, tp.stripe_checkout_session_id,
         tp.idempotency_key, tp.collected_by_user_id,
         COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
         tp.collected_at, tp.voided_by_user_id,
         COALESCE(u2.display_name, u2.username) AS voided_by_name,
         tp.voided_at, tp.void_reason, tp.notes, tp.is_demo,
         COALESCE(tp.allocation_mode, 'single') AS allocation_mode,
         COALESCE(tp.unallocated_excess_cents, 0) AS unallocated_excess_cents,
         COALESCE(tp.needs_admin_review, 0) AS needs_admin_review
       FROM ticket_payments tp
       LEFT JOIN invoices inv ON inv.id = tp.invoice_id
       LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
       LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
       WHERE (
             tp.ticket_id = ?
             OR tp.invoice_id IN (${placeholders})
             OR EXISTS (
               SELECT 1 FROM ticket_payment_allocations a
               WHERE a.payment_id = tp.id AND a.invoice_id IN (${placeholders})
             )
           )
         AND COALESCE(inv.bill_to_type, 'customer') = 'customer'
       ORDER BY tp.collected_at DESC, tp.rowid DESC`,
      [ticketId, ...uniqueIds, ...uniqueIds],
    );
  } else {
    rows = await query<TicketPaymentRow>(
      `SELECT tp.id, tp.ticket_id, tp.invoice_id, inv.identifier AS invoice_identifier,
         tp.credit_id, tp.method, tp.amount_cents,
         tp.tendered_cents, tp.change_due_cents, tp.status,
         tp.check_number, tp.check_photo_url,
         tp.stripe_payment_intent_id, tp.stripe_checkout_session_id,
         tp.idempotency_key, tp.collected_by_user_id,
         COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
         tp.collected_at, tp.voided_by_user_id,
         COALESCE(u2.display_name, u2.username) AS voided_by_name,
         tp.voided_at, tp.void_reason, tp.notes, tp.is_demo,
         COALESCE(tp.allocation_mode, 'single') AS allocation_mode,
         COALESCE(tp.unallocated_excess_cents, 0) AS unallocated_excess_cents,
         COALESCE(tp.needs_admin_review, 0) AS needs_admin_review
       FROM ticket_payments tp
       LEFT JOIN invoices inv ON inv.id = tp.invoice_id
       LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
       LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
       WHERE tp.ticket_id = ?
         AND COALESCE(inv.bill_to_type, 'customer') = 'customer'
       ORDER BY tp.collected_at DESC, tp.rowid DESC`,
      [ticketId],
    );
  }

  const allocMap = await getPaymentAllocationsMap(rows.map((r) => r.id));
  return rows.map((r) => {
    const allocs = allocMap.get(r.id) || [];
    const displayInvIdent =
      r.invoice_identifier ||
      (allocs.length === 1
        ? allocs[0].invoice_identifier || null
        : allocs.length > 1
          ? allocs.map((a) => a.invoice_identifier).filter(Boolean).join(" + ")
          : null);
    return {
      ...r,
      invoice_identifier: displayInvIdent,
      allocations: allocs,
    };
  });
}

// ── 1. GET /api/tickets/:id/payments ─────────────────────────────────
ticketPaymentsApp.get("/api/tickets/:id/payments", async (c) => {
  const { session, errorResponse } = await checkPermission(c, [
    "tab.jobs",
    "action.payments.collect",
    "action.quotes.create_send",
  ]);
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  if (!UUID_RE.test(ticketId)) return c.json({ error: "Invalid ticket id." }, 400);

  await ensureTicketPaymentsSchema();
  const state = await computeTicketPaymentState(ticketId);
  if (!state) return c.json({ error: "Ticket not found." }, 404);

  const jobMeta = await get<{
    identifier: string;
    customer_id: string;
    customer_name: string | null;
    customer_email: string | null;
  }>(
    `SELECT j.identifier, j.customer_id, c.name AS customer_name, c.email AS customer_email
     FROM jobs j
     LEFT JOIN customers c ON c.id = j.customer_id
     WHERE j.id = ?`,
    [ticketId],
  );

  const invoiceIds = state.invoices.map((inv) => inv.id);
  const [payments, ws, stripeCtx] = await Promise.all([
    fetchTicketPaymentsList(ticketId, invoiceIds),
    getWorkspaceSettings(),
    getStripeClientContext(),
  ]);

  const agentBypass = isAgentBypassRequest(c);
  const canVoid = canSessionVoidPayments(session, agentBypass);
  const canCollect = canSessionCollectPayments(session, agentBypass);
  const isAdmin = Boolean(agentBypass || session?.isSystemAdmin);

  let customerCreditsRemainingCents = 0;
  if (jobMeta?.customer_id && !state.is_demo) {
    const ccRow = await get<{ rem: number }>(
      "SELECT COALESCE(SUM(remaining_cents), 0) AS rem FROM customer_credits WHERE customer_id = ? AND remaining_cents > 0",
      [jobMeta.customer_id],
    );
    customerCreditsRemainingCents = Math.max(0, Number(ccRow?.rem || 0));
  }

  const isTechnicianSession = !agentBypass && isFieldScopedSession(session);
  const payerInvoices = isTechnicianSession
    ? undefined
    : await query<Record<string, unknown>>(
        `SELECT i.id, i.identifier, i.customer_id, c.name AS payer_customer_name,
                i.payer_id, i.bill_to_type, i.claim_number, i.auth_number, i.auth_status,
                i.submitted_estimate_total, i.approved_payout_amount, i.claim_notes,
                i.submitted_at, i.approved_at, i.status, i.subtotal, i.tax_rate,
                i.tax_amount, i.total, i.due_date, i.paid_date, i.created_at
         FROM invoices i
         LEFT JOIN customers c ON c.id = i.customer_id
         WHERE i.job_id = ? AND i.bill_to_type = 'payer'
         ORDER BY i.created_at DESC, i.rowid DESC`,
        [ticketId],
      );

  const responsePayload: Record<string, unknown> = {
    ...state,
    job_identifier: jobMeta?.identifier || "",
    customer_id: jobMeta?.customer_id || null,
    customer_name: jobMeta?.customer_name || "",
    customer_email: jobMeta?.customer_email || "",
    currency_symbol: ws.currency_symbol || "$",
    stripe_configured: Boolean(stripeCtx.stripe),
    stripe_card_enabled: Boolean(stripeCtx.stripe && stripeCtx.publishableKey),
    stripe_mode: stripeCtx.mode,
    stripe_terminal_location_id: stripeCtx.terminalLocationId,
    can_collect: canCollect,
    can_void: canVoid,
    can_external_payment: canVoid,
    is_admin: isAdmin,
    customer_credits_remaining_cents: customerCreditsRemainingCents,
    payments,
  };
  if (payerInvoices !== undefined) {
    responsePayload.payer_invoices = payerInvoices;
  }

  return c.json(responsePayload, 200);
});

// ── 2. POST /api/tickets/:id/payments/offline ────────────────────────
ticketPaymentsApp.post("/api/tickets/:id/payments/offline", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.payments.collect");
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  if (!UUID_RE.test(ticketId)) return c.json({ error: "Invalid ticket id." }, 400);

  await ensureTicketPaymentsSchema();

  const contentType = (c.req.header("content-type") || "").toLowerCase();
  let method = "";
  let amountCents = 0;
  let tenderedCents: number | null = null;
  let checkNumber = "";
  let checkPhotoUrl: string | null = null;
  let notes = "";
  let requestedInvoiceId = "";
  let allocationMode = "";
  let explicitAllocations: Array<{ invoice_id: string; amount_cents: number }> | null = null;
  let idempotencyKey = (
    c.req.header("X-Idempotency-Key") ||
    c.req.header("X-Mutation-Id") ||
    ""
  ).trim();
  let uploadedFileBytes: Buffer | null = null;
  let uploadedFileMime = "";

  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.formData().catch(() => null);
    if (!form) return c.json({ error: "Invalid multipart form payload." }, 400);
    method = String(form.get("method") || "").trim().toLowerCase();
    amountCents = Math.round(Number(form.get("amount_cents") || 0));
    const rawTendered = form.get("tendered_cents");
    if (rawTendered !== null && String(rawTendered).trim() !== "") {
      tenderedCents = Math.round(Number(rawTendered));
    }
    checkNumber = String(form.get("check_number") || "").trim().slice(0, 80);
    checkPhotoUrl = validateSafeRelativePhotoUrl(String(form.get("check_photo_url") || ""));
    notes = String(form.get("notes") || "").trim().slice(0, 500);
    if (form.get("invoice_id")) {
      requestedInvoiceId = String(form.get("invoice_id")).trim();
    }
    if (form.get("allocation_mode")) {
      allocationMode = String(form.get("allocation_mode")).trim().toLowerCase();
    }
    if (form.get("allocations")) {
      try {
        const parsed = JSON.parse(String(form.get("allocations")));
        if (Array.isArray(parsed)) explicitAllocations = parsed;
      } catch {
        return c.json({ error: "Invalid allocations JSON." }, 400);
      }
    }
    if (form.get("idempotency_key")) {
      idempotencyKey = String(form.get("idempotency_key")).trim();
    }
    const file = form.get("file") || form.get("check_photo") || form.get("photo");
    if (file instanceof File && file.size > 0) {
      uploadedFileMime = (file.type || "image/jpeg").toLowerCase();
      uploadedFileBytes = Buffer.from(await file.arrayBuffer());
    }
  } else {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: "Invalid JSON payload." }, 400);
    method = String(body.method || "").trim().toLowerCase();
    amountCents = Math.round(Number(body.amount_cents || 0));
    if (body.tendered_cents !== undefined && body.tendered_cents !== null && String(body.tendered_cents) !== "") {
      tenderedCents = Math.round(Number(body.tendered_cents));
    }
    checkNumber = String(body.check_number || "").trim().slice(0, 80);
    checkPhotoUrl = validateSafeRelativePhotoUrl(
      typeof body.check_photo_url === "string" ? body.check_photo_url : null,
    );
    notes = String(body.notes || "").trim().slice(0, 500);
    if (typeof body.invoice_id === "string" && body.invoice_id.trim()) {
      requestedInvoiceId = body.invoice_id.trim();
    }
    if (typeof body.allocation_mode === "string" && body.allocation_mode.trim()) {
      allocationMode = body.allocation_mode.trim().toLowerCase();
    }
    if (Array.isArray(body.allocations)) {
      explicitAllocations = body.allocations as Array<{ invoice_id: string; amount_cents: number }>;
    }
    if (typeof body.idempotency_key === "string" && body.idempotency_key.trim()) {
      idempotencyKey = body.idempotency_key.trim();
    }
    if (typeof body.check_photo_data_url === "string" && body.check_photo_data_url.trim()) {
      const match = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(
        body.check_photo_data_url.trim(),
      );
      if (!match) {
        return c.json({ error: "Invalid check photo data URL. Must be JPEG, PNG, or WebP." }, 400);
      }
      uploadedFileMime = match[1];
      uploadedFileBytes = Buffer.from(match[2], "base64");
    }
  }

  if (requestedInvoiceId && requestedInvoiceId !== "all_unpaid" && !UUID_RE.test(requestedInvoiceId)) {
    return c.json({ error: "Invalid invoice_id." }, 400);
  }

  if (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    return c.json({ error: "A unique idempotency_key (8-128 chars) is required." }, 400);
  }

  // Idempotent replay check before mutating state
  const existing = await get<TicketPaymentRow>(
    `SELECT tp.*, inv.identifier AS invoice_identifier,
       COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
       COALESCE(u2.display_name, u2.username) AS voided_by_name
     FROM ticket_payments tp
     LEFT JOIN invoices inv ON inv.id = tp.invoice_id
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
     WHERE tp.idempotency_key = ?`,
    [idempotencyKey],
  );
  if (existing) {
    const state = await computeTicketPaymentState(ticketId);
    const allocMap = await getPaymentAllocationsMap([existing.id]);
    return c.json(
      { ok: true, idempotent_replay: true, payment: { ...existing, allocations: allocMap.get(existing.id) || [] }, ...(state || {}) },
      200,
    );
  }

  if (method !== "cash" && method !== "check") {
    return c.json({ error: "Offline payment method must be 'cash' or 'check'." }, 400);
  }
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return c.json({ error: "amount_cents must be a positive integer." }, 400);
  }

  const stateBefore = await computeTicketPaymentState(ticketId);
  if (!stateBefore) return c.json({ error: "Ticket not found." }, 404);

  const plan = await planTicketPaymentAllocations({
    ticketId,
    amountCents,
    allocationMode: allocationMode || (requestedInvoiceId === "all_unpaid" ? "all_unpaid" : "single"),
    requestedInvoiceId: requestedInvoiceId === "all_unpaid" ? null : requestedInvoiceId || null,
    explicitAllocations,
  });
  if ("error" in plan) {
    return c.json({ error: plan.error }, plan.status);
  }

  let changeDueCents: number | null = null;
  if (method === "cash") {
    if (tenderedCents === null || !Number.isFinite(tenderedCents)) {
      tenderedCents = amountCents;
    }
    if (tenderedCents < amountCents) {
      return c.json({ error: "Cash Amount Received must be greater than or equal to Amount to Collect." }, 400);
    }
    changeDueCents = tenderedCents - amountCents;
  } else {
    tenderedCents = null;
    if (!checkNumber) {
      return c.json({ error: "Check number is required for check payments." }, 400);
    }
  }

  if (method === "check" && uploadedFileBytes) {
    const saved = saveCheckPhotoBuffer(uploadedFileBytes, uploadedFileMime);
    if ("error" in saved) {
      return c.json({ error: saved.error }, 400);
    }
    checkPhotoUrl = saved.url;
  }

  const actor = await getActorAttribution(c);
  const actorLabel = actor.actorName || actor.username || "Staff";

  let paymentId: string;
  try {
    paymentId = runInTransactionSync((db) => {
      const inserted = db
        .prepare(
          `INSERT INTO ticket_payments
            (ticket_id, invoice_id, method, amount_cents, tendered_cents, change_due_cents,
             status, check_number, check_photo_url, idempotency_key,
             collected_by_user_id, collected_by_name, collected_at, notes, is_demo, allocation_mode)
           VALUES (?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?)
           RETURNING id`,
        )
        .get(
          ticketId,
          plan.primary_invoice_id,
          method,
          amountCents,
          tenderedCents,
          changeDueCents,
          method === "check" ? checkNumber : null,
          method === "check" ? checkPhotoUrl : null,
          idempotencyKey,
          session?.userId ?? null,
          actorLabel,
          notes || null,
          stateBefore.is_demo ? 1 : 0,
          plan.allocation_mode,
        ) as { id: string };

      const allocStmt = db.prepare(
        "INSERT INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)",
      );
      const mirrorStmt = db.prepare(
        `INSERT OR IGNORE INTO invoice_payments
          (invoice_id, amount, method, reference, notes, paid_date, created_by, external_payment_id)
         VALUES (?, ?, ?, ?, ?, date('now'), ?, ?)`,
      );

      for (const alloc of plan.allocations) {
        allocStmt.run(inserted.id, alloc.invoice_id, alloc.amount_cents);
        if (!stateBefore.is_demo) {
          const extId =
            plan.allocations.length === 1 ? `tp_${inserted.id}` : `tp_${inserted.id}_${alloc.invoice_id}`;
          mirrorStmt.run(
            alloc.invoice_id,
            Math.round(alloc.amount_cents) / 100,
            method,
            method === "check" ? checkNumber : "",
            notes || "",
            actor.actorName || actor.username || "Field",
            extId,
          );
        }
      }
      return inserted.id;
    });
  } catch (err) {
    const msg = (err as Error).message || "";
    if (msg.includes("UNIQUE")) {
      const replay = await get<TicketPaymentRow>(
        "SELECT * FROM ticket_payments WHERE idempotency_key = ?",
        [idempotencyKey],
      );
      const state = await computeTicketPaymentState(ticketId);
      return c.json({ ok: true, idempotent_replay: true, payment: replay, ...(state || {}) }, 200);
    }
    throw err;
  }

  const updatedState = await recalculateTicketPaymentState(ticketId, {
    origin: resolveSafeAppOrigin(c),
    paymentMethod: method,
  });

  const payment = await get<TicketPaymentRow>(
    `SELECT tp.*, inv.identifier AS invoice_identifier,
       COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
       COALESCE(u2.display_name, u2.username) AS voided_by_name
     FROM ticket_payments tp
     LEFT JOIN invoices inv ON inv.id = tp.invoice_id
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
     WHERE tp.id = ?`,
    [paymentId],
  );
  const allocMap = await getPaymentAllocationsMap([paymentId]);
  const enrichedPayment = payment
    ? {
        ...payment,
        invoice_identifier: payment.invoice_identifier || plan.primary_invoice_identifier,
        allocations: allocMap.get(paymentId) || [],
      }
    : null;

  await emitRealtimeEvent({
    type: "ticket.updated",
    id: ticketId,
    actor_mutation_id: idempotencyKey,
  });

  return c.json({ ok: true, payment: enrichedPayment, allocations: plan.allocations, ...(updatedState || {}) }, 201);
});

// ── 3. Authenticated Check Photo Serving ─────────────────────────────
ticketPaymentsApp.get("/api/ticket-payments/check-photos/:filename", async (c) => {
  const { errorResponse } = await checkPermission(c, [
    "tab.jobs",
    "action.payments.collect",
    "action.quotes.create_send",
  ]);
  if (errorResponse) return errorResponse;

  const filename = c.req.param("filename");
  if (!CHECK_PHOTO_FILE_RE.test(filename)) {
    return c.json({ error: "Invalid check photo filename." }, 400);
  }
  const uploadsDir = getUploadsDir();
  const fullPath = resolve(uploadsDir, filename);
  if (!fullPath.startsWith(uploadsDir) || !existsSync(fullPath)) {
    return c.json({ error: "Check photo not found." }, 404);
  }
  const ext = filename.split(".").pop()?.toLowerCase() || "jpg";
  const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
  const bytes = readFileSync(fullPath);
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": mime,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=86400",
    },
  });
});

// ── 4. POST /api/tickets/:id/payments/stripe/intent ──────────────────
ticketPaymentsApp.post("/api/tickets/:id/payments/stripe/intent", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.payments.collect");
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  if (!UUID_RE.test(ticketId)) return c.json({ error: "Invalid ticket id." }, 400);

  await ensureTicketPaymentsSchema();
  await expireStalePendingStripePayments({ ticketId });

  const body = (await c.req.json().catch(() => null)) as {
    amount_cents?: number;
    invoice_id?: string;
    allocation_mode?: string;
    allocations?: Array<{ invoice_id: string; amount_cents: number }>;
    idempotency_key?: string;
    notes?: string;
  } | null;

  const amountCents = Math.round(Number(body?.amount_cents || 0));
  if (!Number.isFinite(amountCents) || amountCents < 50) {
    return c.json({ error: "Stripe card payments must be at least $0.50 (50 cents)." }, 400);
  }

  const requestedInvoiceId = typeof body?.invoice_id === "string" ? body.invoice_id.trim() : "";
  if (requestedInvoiceId && requestedInvoiceId !== "all_unpaid" && !UUID_RE.test(requestedInvoiceId)) {
    return c.json({ error: "Invalid invoice_id." }, 400);
  }

  const stateBefore = await computeTicketPaymentState(ticketId);
  if (!stateBefore) return c.json({ error: "Ticket not found." }, 404);

  const plan = await planTicketPaymentAllocations({
    ticketId,
    amountCents,
    allocationMode: body?.allocation_mode || (requestedInvoiceId === "all_unpaid" ? "all_unpaid" : "single"),
    requestedInvoiceId: requestedInvoiceId === "all_unpaid" ? null : requestedInvoiceId || null,
    explicitAllocations: Array.isArray(body?.allocations) ? body!.allocations : null,
  });
  if ("error" in plan) {
    return c.json({ error: plan.error }, plan.status);
  }

  const actor = await getActorAttribution(c);
  const notes = (body?.notes || "").trim().slice(0, 500) || null;
  const targetSig = allocationSignature(plan.allocations);

  // Check for an existing active pending stripe_card payment on this ticket to reuse (prevents stacking duplicates)
  const existingPendings = await query<{
    id: string;
    amount_cents: number;
    stripe_payment_intent_id: string | null;
    is_demo: number;
  }>(
    `SELECT id, amount_cents, stripe_payment_intent_id, is_demo
     FROM ticket_payments
     WHERE ticket_id = ?
       AND method = 'stripe_card'
       AND status = 'pending'
       AND stripe_payment_intent_id IS NOT NULL
     ORDER BY collected_at DESC, rowid DESC`,
    [ticketId],
  );
  const existingAllocMap = await getPaymentAllocationsMap(existingPendings.map((p) => p.id));

  // Demo mode isolation: NEVER call live Stripe when is_demo = 1
  if (stateBefore.is_demo) {
    for (const p of existingPendings) {
      if (p.amount_cents === amountCents) {
        const pAllocs = existingAllocMap.get(p.id) || [];
        if (allocationSignature(pAllocs) === targetSig) {
          return c.json(
            {
              payment_id: p.id,
              invoice_id: plan.primary_invoice_id,
              invoice_identifier: plan.primary_invoice_identifier,
              allocation_mode: plan.allocation_mode,
              allocations: plan.allocations,
              payment_intent_id: p.stripe_payment_intent_id,
              client_secret: `${p.stripe_payment_intent_id}_secret_demo`,
              publishable_key: "pk_test_demo_simulation",
              amount_cents: amountCents,
              is_demo: true,
              reused: true,
            },
            200,
          );
        }
      }
    }

    const paymentId = randomUUID();
    const demoPiId = `pi_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const idempKey = (body?.idempotency_key || `intent_${ticketId}_${randomUUID()}`).trim().slice(0, 128);
    runInTransactionSync((db) => {
      db.prepare(
        `INSERT INTO ticket_payments
          (id, ticket_id, invoice_id, method, amount_cents, status,
           stripe_payment_intent_id, idempotency_key,
           collected_by_user_id, collected_by_name, collected_at, notes, is_demo, allocation_mode)
         VALUES (?, ?, ?, 'stripe_card', ?, 'pending', ?, ?, ?, ?, datetime('now'), ?, 1, ?)`,
      ).run(
        paymentId,
        ticketId,
        plan.primary_invoice_id,
        amountCents,
        demoPiId,
        idempKey,
        session?.userId ?? null,
        actor.actorName || actor.username || "Staff",
        notes || "Demo card payment simulation",
        plan.allocation_mode,
      );
      const allocStmt = db.prepare(
        "INSERT INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)",
      );
      for (const alloc of plan.allocations) {
        allocStmt.run(paymentId, alloc.invoice_id, alloc.amount_cents);
      }
    });

    return c.json(
      {
        payment_id: paymentId,
        invoice_id: plan.primary_invoice_id,
        invoice_identifier: plan.primary_invoice_identifier,
        allocation_mode: plan.allocation_mode,
        allocations: plan.allocations,
        payment_intent_id: demoPiId,
        client_secret: `${demoPiId}_secret_demo`,
        publishable_key: "pk_test_demo_simulation",
        amount_cents: amountCents,
        is_demo: true,
        reused: false,
      },
      201,
    );
  }

  const [stripeCtx, ws] = await Promise.all([
    getStripeClientContext(),
    getWorkspaceSettings(),
  ]);
  const stripe = stripeCtx.stripe;
  const publishableKey = stripeCtx.publishableKey;
  const stripeReqOpts = stripeCtx.requestOptions;

  if (!stripe) {
    return c.json(
      {
        error:
          stripeCtx.mode === "connect"
            ? "Stripe Connect platform credentials are not configured on the server."
            : "Stripe Secret Key is not configured in Settings.",
      },
      503,
    );
  }
  if (!publishableKey) {
    return c.json(
      {
        error:
          stripeCtx.mode === "connect"
            ? "Stripe Connect Publishable Key (RIKIN_STRIPE_PUBLISHABLE_KEY) is not configured on the server."
            : "Stripe Publishable Key is not configured. Add your pk_test_ or pk_live_ key in Settings → Field Tools & AI → Stripe Online Payments.",
      },
      503,
    );
  }

  // Reuse an active live PaymentIntent matching exact target allocations + amount (or settle if already succeeded!)
  const REUSABLE_PI_STATUSES = new Set([
    "requires_payment_method",
    "requires_confirmation",
    "requires_action",
  ]);
  for (const p of existingPendings) {
    if (!p.stripe_payment_intent_id || p.is_demo) continue;
    const pAllocs = existingAllocMap.get(p.id) || [];
    if (p.amount_cents === amountCents && allocationSignature(pAllocs) === targetSig) {
      try {
        const liveIntent = stripeReqOpts
          ? await stripe.paymentIntents.retrieve(p.stripe_payment_intent_id, {}, stripeReqOpts)
          : await stripe.paymentIntents.retrieve(p.stripe_payment_intent_id);
        if (liveIntent.status === "succeeded") {
          const settled = await finalizeVerifiedStripePayment({
            paymentId: p.id,
            ticketId,
            invoiceId: plan.primary_invoice_id,
            amountCents: Number(liveIntent.amount_received || liveIntent.amount || amountCents),
            method: "stripe_card",
            paymentIntentId: liveIntent.id,
            origin: resolveSafeAppOrigin(c),
          });
          await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });
          return c.json(
            {
              already_succeeded: true,
              payment_id: p.id,
              invoice_id: plan.primary_invoice_id,
              invoice_identifier: plan.primary_invoice_identifier,
              allocation_mode: plan.allocation_mode,
              allocations: plan.allocations,
              payment_intent_id: liveIntent.id,
              amount_cents: amountCents,
              ...(settled.state || {}),
            },
            200,
          );
        }
        const liveClientSecret =
          typeof liveIntent.client_secret === "string" ? liveIntent.client_secret.trim() : "";
        if (REUSABLE_PI_STATUSES.has(liveIntent.status) && liveClientSecret.length > 0) {
          return c.json(
            {
              payment_id: p.id,
              invoice_id: plan.primary_invoice_id,
              invoice_identifier: plan.primary_invoice_identifier,
              allocation_mode: plan.allocation_mode,
              allocations: plan.allocations,
              payment_intent_id: liveIntent.id,
              client_secret: liveClientSecret,
              publishable_key: publishableKey,
              stripe_account: stripeCtx.stripeAccount || null,
              stripe_mode: stripeCtx.mode,
              amount_cents: amountCents,
              is_demo: false,
              reused: true,
            },
            200,
          );
        }
        if (
          liveIntent.status === "canceled" ||
          (REUSABLE_PI_STATUSES.has(liveIntent.status) && !liveClientSecret)
        ) {
          await run("UPDATE ticket_payments SET status = 'expired' WHERE id = ? AND status = 'pending'", [p.id]);
        }
      } catch (retrieveErr) {
        const stripeErr = retrieveErr as { code?: string; statusCode?: number } | null;
        if (stripeErr?.code === "resource_missing" || stripeErr?.statusCode === 404) {
          await run("UPDATE ticket_payments SET status = 'expired' WHERE id = ? AND status = 'pending'", [p.id]);
        }
        // Proceed to create a fresh PaymentIntent if the old one cannot be retrieved
      }
    }
  }

  const jobMeta = await get<{ identifier: string; customer_name: string | null; customer_email: string | null }>(
    `SELECT j.identifier, c.name AS customer_name, c.email AS customer_email
     FROM jobs j
     LEFT JOIN customers c ON c.id = j.customer_id
     WHERE j.id = ?`,
    [ticketId],
  );

  const paymentId = randomUUID();
  const idempKey = (body?.idempotency_key || `intent_${ticketId}_${paymentId}`).trim().slice(0, 128);

  try {
    // Dashboard-managed payment methods: avoid deprecated payment_method_types.
    // If STRIPE_CARD_PMC_ID is set, use that Payment Method Configuration instead of automatic_payment_methods.
    const cardPmcId = process.env.STRIPE_CARD_PMC_ID?.trim() || "";
    const paymentMethodConfig = cardPmcId
      ? { payment_method_configuration: cardPmcId }
      : { automatic_payment_methods: { enabled: true } };
    const paymentIntentParams = {
      amount: amountCents,
      currency: resolveStripeCurrency(ws.currency_symbol),
      ...paymentMethodConfig,
      receipt_email:
        jobMeta?.customer_email && jobMeta.customer_email.includes("@")
          ? jobMeta.customer_email
          : undefined,
      description: `${ws.company_name} — ${plan.primary_invoice_identifier || jobMeta?.identifier || "Ticket"} (${jobMeta?.customer_name || "Customer"})`,
      metadata: {
        payment_id: paymentId,
        allocation_mode: plan.allocation_mode,
        ticket_id: ticketId,
        invoice_id: plan.primary_invoice_id || "",
        collected_by_user_id: session?.userId || "",
        collected_by_name: actor.actorName || actor.username || "Staff",
        source: "in_app_card",
      },
    } as Parameters<typeof stripe.paymentIntents.create>[0];
    const createOpts = stripeReqOpts
      ? { idempotencyKey: idempKey, ...stripeReqOpts }
      : { idempotencyKey: idempKey };
    const intent = await stripe.paymentIntents.create(paymentIntentParams, createOpts);

    runInTransactionSync((db) => {
      db.prepare(
        `INSERT INTO ticket_payments
          (id, ticket_id, invoice_id, method, amount_cents, status,
           stripe_payment_intent_id, idempotency_key,
           collected_by_user_id, collected_by_name, collected_at, notes, is_demo, allocation_mode)
         VALUES (?, ?, ?, 'stripe_card', ?, 'pending', ?, ?, ?, ?, datetime('now'), ?, 0, ?)`,
      ).run(
        paymentId,
        ticketId,
        plan.primary_invoice_id,
        amountCents,
        intent.id,
        idempKey,
        session?.userId ?? null,
        actor.actorName || actor.username || "Staff",
        notes,
        plan.allocation_mode,
      );
      const allocStmt = db.prepare(
        "INSERT INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)",
      );
      for (const alloc of plan.allocations) {
        allocStmt.run(paymentId, alloc.invoice_id, alloc.amount_cents);
      }
    });

    return c.json(
      {
        payment_id: paymentId,
        invoice_id: plan.primary_invoice_id,
        invoice_identifier: plan.primary_invoice_identifier,
        allocation_mode: plan.allocation_mode,
        allocations: plan.allocations,
        payment_intent_id: intent.id,
        client_secret: intent.client_secret,
        publishable_key: publishableKey,
        stripe_account: stripeCtx.stripeAccount || null,
        stripe_mode: stripeCtx.mode,
        amount_cents: amountCents,
        is_demo: false,
        reused: false,
      },
      201,
    );
  } catch (err) {
    return c.json(
      { error: (err as Error).message || "Unable to initialize Stripe Card payment." },
      502,
    );
  }
});

// ── 5. POST /api/tickets/:id/payments/stripe/qr-session ──────────────
ticketPaymentsApp.post("/api/tickets/:id/payments/stripe/qr-session", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.payments.collect");
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  if (!UUID_RE.test(ticketId)) return c.json({ error: "Invalid ticket id." }, 400);

  await ensureTicketPaymentsSchema();
  await expireStalePendingStripePayments({ ticketId });

  const body = (await c.req.json().catch(() => null)) as {
    amount_cents?: number;
    invoice_id?: string;
    allocation_mode?: string;
    allocations?: Array<{ invoice_id: string; amount_cents: number }>;
    notes?: string;
  } | null;

  const amountCents = Math.round(Number(body?.amount_cents || 0));
  if (!Number.isFinite(amountCents) || amountCents < 50) {
    return c.json({ error: "Stripe QR payments must be at least $0.50 (50 cents)." }, 400);
  }

  const requestedInvoiceId = typeof body?.invoice_id === "string" ? body.invoice_id.trim() : "";
  if (requestedInvoiceId && requestedInvoiceId !== "all_unpaid" && !UUID_RE.test(requestedInvoiceId)) {
    return c.json({ error: "Invalid invoice_id." }, 400);
  }

  const stateBefore = await computeTicketPaymentState(ticketId);
  if (!stateBefore) return c.json({ error: "Ticket not found." }, 404);

  const plan = await planTicketPaymentAllocations({
    ticketId,
    amountCents,
    allocationMode: body?.allocation_mode || (requestedInvoiceId === "all_unpaid" ? "all_unpaid" : "single"),
    requestedInvoiceId: requestedInvoiceId === "all_unpaid" ? null : requestedInvoiceId || null,
    explicitAllocations: Array.isArray(body?.allocations) ? body!.allocations : null,
  });
  if ("error" in plan) {
    return c.json({ error: plan.error }, plan.status);
  }

  const actor = await getActorAttribution(c);
  const notes = (body?.notes || "").trim().slice(0, 500) || null;
  const origin = resolveSafeAppOrigin(c);

  const jobMeta = await get<{ identifier: string; customer_name: string | null; customer_email: string | null }>(
    `SELECT j.identifier, c.name AS customer_name, c.email AS customer_email
     FROM jobs j
     LEFT JOIN customers c ON c.id = j.customer_id
     WHERE j.id = ?`,
    [ticketId],
  );

  const targetSig = allocationSignature(plan.allocations);
  const existingQrPendings = await query<TicketPaymentRow>(
    `SELECT * FROM ticket_payments
     WHERE ticket_id = ? AND method = 'stripe_qr' AND status = 'pending'
     ORDER BY collected_at DESC, rowid DESC`,
    [ticketId],
  );
  const existingQrAllocMap = await getPaymentAllocationsMap(existingQrPendings.map((p) => p.id));

  // Demo mode isolation: NEVER call live Stripe when is_demo = 1
  if (stateBefore.is_demo) {
    for (const p of existingQrPendings) {
      if (!p.is_demo || !p.stripe_checkout_session_id) continue;
      const pAllocs = existingQrAllocMap.get(p.id) || [];
      if (
        p.amount_cents === amountCents &&
        (p.allocation_mode || "single") === plan.allocation_mode &&
        allocationSignature(pAllocs) === targetSig
      ) {
        const checkoutUrl = `${origin}/payment-complete?status=demo&ticket=${encodeURIComponent(jobMeta?.identifier || "")}&session_id=${encodeURIComponent(p.stripe_checkout_session_id)}`;
        return c.json(
          {
            payment_id: p.id,
            invoice_id: plan.primary_invoice_id,
            invoice_identifier: plan.primary_invoice_identifier,
            allocation_mode: plan.allocation_mode,
            allocations: plan.allocations,
            session_id: p.stripe_checkout_session_id,
            checkout_url: checkoutUrl,
            amount_cents: amountCents,
            is_demo: true,
            reused: true,
          },
          200,
        );
      }
    }

    const paymentId = randomUUID();
    const demoCsId = `cs_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    runInTransactionSync((db) => {
      db.prepare(
        `INSERT INTO ticket_payments
          (id, ticket_id, invoice_id, method, amount_cents, status,
           stripe_checkout_session_id, idempotency_key,
           collected_by_user_id, collected_by_name, collected_at, notes, is_demo, allocation_mode)
         VALUES (?, ?, ?, 'stripe_qr', ?, 'pending', ?, ?, ?, ?, datetime('now'), ?, 1, ?)`,
      ).run(
        paymentId,
        ticketId,
        plan.primary_invoice_id,
        amountCents,
        demoCsId,
        `qr_${ticketId}_${paymentId}`,
        session?.userId ?? null,
        actor.actorName || actor.username || "Staff",
        notes || "Demo QR checkout simulation",
        plan.allocation_mode,
      );
      const allocStmt = db.prepare(
        "INSERT INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)",
      );
      for (const alloc of plan.allocations) {
        allocStmt.run(paymentId, alloc.invoice_id, alloc.amount_cents);
      }
    });
    const checkoutUrl = `${origin}/payment-complete?status=demo&ticket=${encodeURIComponent(jobMeta?.identifier || "")}&session_id=${encodeURIComponent(demoCsId)}`;
    return c.json(
      {
        payment_id: paymentId,
        invoice_id: plan.primary_invoice_id,
        invoice_identifier: plan.primary_invoice_identifier,
        allocation_mode: plan.allocation_mode,
        allocations: plan.allocations,
        session_id: demoCsId,
        checkout_url: checkoutUrl,
        amount_cents: amountCents,
        is_demo: true,
      },
      201,
    );
  }

  const [stripeCtx, ws] = await Promise.all([getStripeClientContext(), getWorkspaceSettings()]);
  const stripe = stripeCtx.stripe;
  const stripeReqOpts = stripeCtx.requestOptions;
  if (!stripe) {
    return c.json(
      {
        error:
          stripeCtx.mode === "connect"
            ? "Stripe Connect platform credentials are not configured on the server."
            : "Stripe Secret Key is not configured in Settings.",
      },
      503,
    );
  }

  // Reuse an existing open Stripe Checkout Session matching exact amount, allocation_mode, and target invoice set
  for (const p of existingQrPendings) {
    if (!p.stripe_checkout_session_id || p.is_demo) continue;
    const pAllocs = existingQrAllocMap.get(p.id) || [];
    if (
      p.amount_cents === amountCents &&
      (p.allocation_mode || "single") === plan.allocation_mode &&
      allocationSignature(pAllocs) === targetSig
    ) {
      try {
        const liveSession = stripeReqOpts
          ? await stripe.checkout.sessions.retrieve(p.stripe_checkout_session_id, {}, stripeReqOpts)
          : await stripe.checkout.sessions.retrieve(p.stripe_checkout_session_id);
        if (liveSession.payment_status === "paid") {
          const settled = await finalizeVerifiedStripePayment({
            paymentId: p.id,
            ticketId,
            invoiceId: plan.primary_invoice_id,
            amountCents: Number(liveSession.amount_total || amountCents),
            method: "stripe_qr",
            checkoutSessionId: liveSession.id,
            paymentIntentId:
              typeof liveSession.payment_intent === "string" ? liveSession.payment_intent : null,
            collectedByUserId: p.collected_by_user_id,
            collectedByName: p.collected_by_name,
            origin,
          });
          await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });
          return c.json(
            {
              already_succeeded: true,
              payment_id: p.id,
              invoice_id: plan.primary_invoice_id,
              invoice_identifier: plan.primary_invoice_identifier,
              allocation_mode: plan.allocation_mode,
              allocations: plan.allocations,
              session_id: liveSession.id,
              amount_cents: amountCents,
              ...(settled.state || {}),
            },
            200,
          );
        }
        const isNotExpired = !liveSession.expires_at || liveSession.expires_at * 1000 > Date.now();
        if (liveSession.status === "open" && isNotExpired && liveSession.url) {
          return c.json(
            {
              payment_id: p.id,
              invoice_id: plan.primary_invoice_id,
              invoice_identifier: plan.primary_invoice_identifier,
              allocation_mode: plan.allocation_mode,
              allocations: plan.allocations,
              session_id: liveSession.id,
              checkout_url: liveSession.url,
              amount_cents: amountCents,
              is_demo: false,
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
  }

  const paymentId = randomUUID();
  const stripeMeta = {
    payment_id: paymentId,
    allocation_mode: plan.allocation_mode,
    ticket_id: ticketId,
    invoice_id: plan.primary_invoice_id || "",
    collected_by_user_id: session?.userId || "",
    collected_by_name: actor.actorName || actor.username || "Staff",
    source: "in_app_qr",
  };

  try {
    const checkoutParams = {
      mode: "payment" as const,
      customer_email:
        jobMeta?.customer_email && jobMeta.customer_email.includes("@")
          ? jobMeta.customer_email
          : undefined,
      client_reference_id: plan.primary_invoice_id || ticketId,
      line_items: [
        {
          price_data: {
            currency: resolveStripeCurrency(ws.currency_symbol),
            unit_amount: amountCents,
            product_data: {
              name: `${ws.company_name} — ${plan.primary_invoice_identifier || jobMeta?.identifier || "Service Ticket"}`,
              description: `Service payment for ${jobMeta?.customer_name || "Customer"}`,
            },
          },
          quantity: 1,
        },
      ],
      metadata: stripeMeta,
      payment_intent_data: { metadata: stripeMeta },
      success_url: `${origin}/payment-complete?status=success&ticket=${encodeURIComponent(jobMeta?.identifier || "")}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/payment-complete?status=cancelled&ticket=${encodeURIComponent(jobMeta?.identifier || "")}`,
    };
    const checkout = stripeReqOpts
      ? await stripe.checkout.sessions.create(checkoutParams, stripeReqOpts)
      : await stripe.checkout.sessions.create(checkoutParams);

    runInTransactionSync((db) => {
      db.prepare(
        `INSERT INTO ticket_payments
          (id, ticket_id, invoice_id, method, amount_cents, status,
           stripe_checkout_session_id, idempotency_key,
           collected_by_user_id, collected_by_name, collected_at, notes, is_demo, allocation_mode)
         VALUES (?, ?, ?, 'stripe_qr', ?, 'pending', ?, ?, ?, ?, datetime('now'), ?, 0, ?)`,
      ).run(
        paymentId,
        ticketId,
        plan.primary_invoice_id,
        amountCents,
        checkout.id,
        `qr_${checkout.id}`,
        session?.userId ?? null,
        actor.actorName || actor.username || "Staff",
        notes,
        plan.allocation_mode,
      );
      const allocStmt = db.prepare(
        "INSERT INTO ticket_payment_allocations (payment_id, invoice_id, amount_cents) VALUES (?, ?, ?)",
      );
      for (const alloc of plan.allocations) {
        allocStmt.run(paymentId, alloc.invoice_id, alloc.amount_cents);
      }
    });

    return c.json(
      {
        payment_id: paymentId,
        invoice_id: plan.primary_invoice_id,
        invoice_identifier: plan.primary_invoice_identifier,
        allocation_mode: plan.allocation_mode,
        allocations: plan.allocations,
        session_id: checkout.id,
        checkout_url: checkout.url,
        amount_cents: amountCents,
        is_demo: false,
      },
      201,
    );
  } catch (err) {
    return c.json(
      { error: (err as Error).message || "Unable to create Stripe QR Checkout session." },
      502,
    );
  }
});

// ── 6. POST /api/tickets/:id/payments/:paymentId/demo-confirm ────────
ticketPaymentsApp.post("/api/tickets/:id/payments/:paymentId/demo-confirm", async (c) => {
  const { errorResponse } = await checkPermission(c, "action.payments.collect");
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  const paymentId = c.req.param("paymentId");
  if (!UUID_RE.test(ticketId) || !UUID_RE.test(paymentId)) {
    return c.json({ error: "Invalid identifier." }, 400);
  }

  await ensureTicketPaymentsSchema();
  const row = await get<TicketPaymentRow>(
    "SELECT * FROM ticket_payments WHERE id = ? AND ticket_id = ?",
    [paymentId, ticketId],
  );
  if (!row) return c.json({ error: "Payment not found." }, 404);
  if (!row.is_demo) {
    return c.json({ error: "Demo confirmation is only allowed for demo tickets." }, 400);
  }

  let settlement = { unallocated_excess_cents: 0, needs_admin_review: false };
  if (row.status !== "succeeded") {
    settlement = runInTransactionSync((db) => {
      const res = settlePaymentAllocationsSafelySync(
        db,
        paymentId,
        row.invoice_id,
        row.amount_cents,
        ticketId,
      );
      db.prepare("UPDATE ticket_payments SET status = 'succeeded', collected_at = datetime('now') WHERE id = ?").run(
        paymentId,
      );
      return res;
    });
  }

  const state = await recalculateTicketPaymentState(ticketId, {
    paymentMethod: row.method,
  });
  const updated = await get<TicketPaymentRow>(
    `SELECT tp.*, COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name
     FROM ticket_payments tp
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     WHERE tp.id = ?`,
    [paymentId],
  );
  const allocMap = await getPaymentAllocationsMap([paymentId]);

  await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });

  return c.json(
    {
      ok: true,
      payment: updated ? { ...updated, allocations: allocMap.get(paymentId) || [] } : null,
      unallocated_excess_cents: settlement.unallocated_excess_cents,
      needs_admin_review: settlement.needs_admin_review,
      ...(state || {}),
    },
    200,
  );
});

async function refreshPendingPaymentStatus(payment: TicketPaymentRow, origin: string): Promise<{
  payment: TicketPaymentRow;
  settled: boolean;
}> {
  let settled = false;
  if (payment.status === "pending" && !payment.is_demo) {
    const stripeCtx = await getStripeClientContext();
    const stripe = stripeCtx.stripe;
    const stripeReqOpts = stripeCtx.requestOptions;
    if (stripe) {
      try {
        if (payment.stripe_payment_intent_id) {
          const intent = stripeReqOpts
            ? await stripe.paymentIntents.retrieve(payment.stripe_payment_intent_id, {}, stripeReqOpts)
            : await stripe.paymentIntents.retrieve(payment.stripe_payment_intent_id);
          if (intent.status === "succeeded") {
            await finalizeVerifiedStripePayment({
              paymentId: payment.id,
              ticketId: payment.ticket_id,
              invoiceId: payment.invoice_id || intent.metadata?.invoice_id || null,
              amountCents: Number(intent.amount_received || intent.amount || payment.amount_cents),
              method: payment.method === "stripe_terminal" ? "stripe_terminal" : "stripe_card",
              paymentIntentId: intent.id,
              collectedByUserId: payment.collected_by_user_id,
              collectedByName: payment.collected_by_name,
              origin,
            });
            settled = true;
            if (payment.ticket_id) await emitRealtimeEvent({ type: "ticket.updated", id: payment.ticket_id });
          } else if (intent.status === "canceled") {
            await run("UPDATE ticket_payments SET status = 'expired' WHERE id = ? AND status = 'pending'", [
              payment.id,
            ]);
          }
        } else if (payment.stripe_checkout_session_id) {
          const checkout = stripeReqOpts
            ? await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id, {}, stripeReqOpts)
            : await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id);
          if (checkout.payment_status === "paid") {
            await finalizeVerifiedStripePayment({
              paymentId: payment.id,
              ticketId: payment.ticket_id,
              invoiceId: payment.invoice_id || checkout.metadata?.invoice_id || null,
              amountCents: Number(checkout.amount_total || payment.amount_cents),
              method: payment.method === "customer_portal" ? "customer_portal" : "stripe_qr",
              checkoutSessionId: checkout.id,
              paymentIntentId: typeof checkout.payment_intent === "string" ? checkout.payment_intent : null,
              collectedByUserId: payment.collected_by_user_id,
              collectedByName: payment.collected_by_name,
              origin,
            });
            settled = true;
            if (payment.ticket_id) await emitRealtimeEvent({ type: "ticket.updated", id: payment.ticket_id });
          } else if (
            checkout.status === "expired" ||
            (checkout.expires_at && checkout.expires_at * 1000 <= Date.now())
          ) {
            await run("UPDATE ticket_payments SET status = 'expired' WHERE id = ? AND status = 'pending'", [
              payment.id,
            ]);
          }
        }
      } catch {
        // Keep returning local status if Stripe API is temporarily unreachable
      }
    }
  }

  const refreshed = (await get<TicketPaymentRow>(
    `SELECT tp.*, COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
       COALESCE(u2.display_name, u2.username) AS voided_by_name
     FROM ticket_payments tp
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
     WHERE tp.id = ?`,
    [payment.id],
  ))!;
  const allocMap = await getPaymentAllocationsMap([payment.id]);
  return { payment: { ...refreshed, allocations: allocMap.get(payment.id) || [] }, settled };
}

/**
 * Edge Case 2 — Race-safe Cancel Attempt for pending Stripe PaymentIntent or Checkout Session:
 * Always retrieves live Stripe status first; if Stripe already shows succeeded/paid, settles in ledger
 * instead of marking expired or voided.
 */
async function cancelPendingStripeAttempt(
  payment: TicketPaymentRow,
  userId: string | null,
  origin: string,
): Promise<{
  ok: boolean;
  settled: boolean;
  alreadyCancelled?: boolean;
  message: string;
  payment: TicketPaymentRow;
}> {
  const isCancelablePortal =
    payment.method === "customer_portal" && Boolean(payment.stripe_checkout_session_id);
  const isStripeAttemptMethod =
    payment.method === "stripe_card" ||
    payment.method === "stripe_qr" ||
    payment.method === "stripe_terminal" ||
    isCancelablePortal;

  if (!isStripeAttemptMethod) {
    return {
      ok: false,
      settled: false,
      message: "Cancel Attempt is only valid for pending Stripe Card, Tap to Pay, Scan QR, or Portal Checkout attempts.",
      payment,
    };
  }

  // Idempotency / deduplication guard: repeated cancels or concurrent poll+cancel on an
  // already-cancelled or already-expired Stripe attempt succeed cleanly without writing duplicate rows.
  if (payment.status !== "pending") {
    if (
      payment.status === "expired" ||
      payment.status === "failed" ||
      payment.status === "voided"
    ) {
      const allocMap = await getPaymentAllocationsMap([payment.id]);
      return {
        ok: true,
        settled: false,
        alreadyCancelled: true,
        message:
          payment.status === "expired"
            ? "Pending Stripe attempt was already expired."
            : "Pending Stripe attempt was already cancelled.",
        payment: { ...payment, allocations: allocMap.get(payment.id) || [] },
      };
    }
    return {
      ok: false,
      settled: false,
      message: `Cannot cancel a payment with status '${payment.status}'.`,
      payment,
    };
  }

  let nextLocalStatus: "voided" | "expired" =
    payment.method === "stripe_qr" || payment.method === "customer_portal" ? "expired" : "voided";
  let cancelNote =
    payment.method === "customer_portal"
      ? "Expired/cancelled pending Customer Portal checkout session"
      : payment.method === "stripe_qr"
        ? "Expired/cancelled pending Scan QR session"
        : payment.method === "stripe_terminal"
          ? "Cancelled pending Tap to Pay attempt"
          : "Cancelled pending Stripe card attempt";

  if (!payment.is_demo) {
    const stripeCtx = await getStripeClientContext();
    const stripe = stripeCtx.stripe;
    const stripeReqOpts = stripeCtx.requestOptions;
    if (stripe) {
      if (payment.stripe_payment_intent_id) {
        try {
          const liveIntent = stripeReqOpts
            ? await stripe.paymentIntents.retrieve(payment.stripe_payment_intent_id, {}, stripeReqOpts)
            : await stripe.paymentIntents.retrieve(payment.stripe_payment_intent_id);
          if (liveIntent.status === "succeeded") {
            await finalizeVerifiedStripePayment({
              paymentId: payment.id,
              ticketId: payment.ticket_id,
              invoiceId: payment.invoice_id || liveIntent.metadata?.invoice_id || null,
              amountCents: Number(liveIntent.amount_received || liveIntent.amount || payment.amount_cents),
              method: payment.method === "stripe_terminal" ? "stripe_terminal" : "stripe_card",
              paymentIntentId: liveIntent.id,
              collectedByUserId: payment.collected_by_user_id,
              collectedByName: payment.collected_by_name,
              origin,
            });
            if (payment.ticket_id) await emitRealtimeEvent({ type: "ticket.updated", id: payment.ticket_id });
            const refreshed = (await get<TicketPaymentRow>("SELECT * FROM ticket_payments WHERE id = ?", [
              payment.id,
            ]))!;
            return {
              ok: true,
              settled: true,
              message: "Stripe already completed this payment — settled in ledger instead of cancelling.",
              payment: refreshed,
            };
          }
          if (liveIntent.status === "canceled") {
            nextLocalStatus = "expired";
            cancelNote = "Stripe PaymentIntent already canceled";
          } else {
            try {
              if (stripeReqOpts) {
                await stripe.paymentIntents.cancel(liveIntent.id, {}, stripeReqOpts);
              } else {
                await stripe.paymentIntents.cancel(liveIntent.id);
              }
              nextLocalStatus = "voided";
            } catch {
              // If Stripe cannot cancel (e.g., already expired), still mark local row voided/expired
              nextLocalStatus = "expired";
            }
          }
        } catch {
          nextLocalStatus = "voided";
        }
      } else if (payment.stripe_checkout_session_id) {
        try {
          const liveSession = stripeReqOpts
            ? await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id, {}, stripeReqOpts)
            : await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id);
          if (liveSession.payment_status === "paid") {
            await finalizeVerifiedStripePayment({
              paymentId: payment.id,
              ticketId: payment.ticket_id,
              invoiceId: payment.invoice_id || liveSession.metadata?.invoice_id || null,
              amountCents: Number(liveSession.amount_total || payment.amount_cents),
              method: payment.method === "customer_portal" ? "customer_portal" : "stripe_qr",
              checkoutSessionId: liveSession.id,
              paymentIntentId: typeof liveSession.payment_intent === "string" ? liveSession.payment_intent : null,
              collectedByUserId: payment.collected_by_user_id,
              collectedByName: payment.collected_by_name,
              origin,
            });
            if (payment.ticket_id) await emitRealtimeEvent({ type: "ticket.updated", id: payment.ticket_id });
            const refreshed = (await get<TicketPaymentRow>("SELECT * FROM ticket_payments WHERE id = ?", [
              payment.id,
            ]))!;
            return {
              ok: true,
              settled: true,
              message: "Stripe Checkout Session was already paid — settled in ledger instead of expiring.",
              payment: refreshed,
            };
          }
          if (liveSession.status === "expired") {
            nextLocalStatus = "expired";
            cancelNote = "Stripe Checkout Session already expired";
          } else if (liveSession.status === "open") {
            try {
              if (stripeReqOpts) {
                await stripe.checkout.sessions.expire(liveSession.id, {}, stripeReqOpts);
              } else {
                await stripe.checkout.sessions.expire(liveSession.id);
              }
              nextLocalStatus = "expired";
            } catch {
              nextLocalStatus = "expired";
            }
          }
        } catch {
          nextLocalStatus = "expired";
        }
      }
    }
  }

  const updateRes = await run(
    `UPDATE ticket_payments
     SET status = ?,
         voided_by_user_id = ?,
         voided_at = datetime('now'),
         void_reason = ?
     WHERE id = ? AND status = 'pending'`,
    [nextLocalStatus, userId, cancelNote, payment.id],
  );
  const updatedRows = Number((updateRes as { changes?: number })?.changes || 0);
  if (updatedRows > 0 && payment.ticket_id) {
    await emitRealtimeEvent({ type: "ticket.updated", id: payment.ticket_id });
  }
  const refreshed = (await get<TicketPaymentRow>(
    `SELECT tp.*, COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
       COALESCE(u2.display_name, u2.username) AS voided_by_name
     FROM ticket_payments tp
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
     WHERE tp.id = ?`,
    [payment.id],
  ))!;
  const allocMap = await getPaymentAllocationsMap([payment.id]);
  return {
    ok: true,
    settled: refreshed.status === "succeeded",
    alreadyCancelled: updatedRows === 0 && refreshed.status !== "succeeded",
    message:
      updatedRows === 0
        ? refreshed.status === "succeeded"
          ? "Stripe already completed this payment — settled in ledger instead of cancelling."
          : "Pending Stripe attempt was already cancelled or expired."
        : nextLocalStatus === "expired"
          ? "Pending Stripe attempt marked expired."
          : "Pending Stripe attempt cancelled.",
    payment: { ...refreshed, allocations: allocMap.get(payment.id) || [] },
  };
}

// ── 7. GET /api/tickets/:id/payments/:paymentId/status ───────────────
ticketPaymentsApp.get("/api/tickets/:id/payments/:paymentId/status", async (c) => {
  const { errorResponse } = await checkPermission(c, [
    "tab.jobs",
    "action.payments.collect",
    "action.quotes.create_send",
  ]);
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  const paymentId = c.req.param("paymentId");
  if (!UUID_RE.test(ticketId) || !UUID_RE.test(paymentId)) {
    return c.json({ error: "Invalid identifier." }, 400);
  }

  await ensureTicketPaymentsSchema();
  const payment = await get<TicketPaymentRow>(
    `SELECT tp.*, COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
       COALESCE(u2.display_name, u2.username) AS voided_by_name
     FROM ticket_payments tp
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
     WHERE tp.id = ? AND tp.ticket_id = ?`,
    [paymentId, ticketId],
  );
  if (!payment) return c.json({ error: "Payment not found." }, 404);

  const refreshed = await refreshPendingPaymentStatus(payment, resolveSafeAppOrigin(c));
  const state = await computeTicketPaymentState(ticketId);
  return c.json({ payment: refreshed.payment, settled: refreshed.settled, ...(state || {}) }, 200);
});

// ── 7b. GET /api/invoices/:id/payments/:paymentId/status ─────────────
ticketPaymentsApp.get("/api/invoices/:id/payments/:paymentId/status", async (c) => {
  const { errorResponse } = await checkPermission(c, [
    "tab.jobs",
    "action.payments.collect",
    "action.quotes.create_send",
  ]);
  if (errorResponse) return errorResponse;

  const invoiceId = c.req.param("id");
  const paymentId = c.req.param("paymentId");
  if (!UUID_RE.test(invoiceId) || !UUID_RE.test(paymentId)) {
    return c.json({ error: "Invalid identifier." }, 400);
  }

  await ensureTicketPaymentsSchema();
  const payment = await get<TicketPaymentRow>(
    `SELECT tp.*, COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
       COALESCE(u2.display_name, u2.username) AS voided_by_name
     FROM ticket_payments tp
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
     WHERE tp.id = ?
       AND (tp.invoice_id = ? OR EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id AND a.invoice_id = ?))`,
    [paymentId, invoiceId, invoiceId],
  );
  if (!payment) return c.json({ error: "Payment not found on this invoice." }, 404);

  const refreshed = await refreshPendingPaymentStatus(payment, resolveSafeAppOrigin(c));
  const invSummary = await reconcileUnifiedInvoiceBalance(invoiceId);
  return c.json({ ok: true, payment: refreshed.payment, settled: refreshed.settled, invoice_summary: invSummary }, 200);
});

// ── 7c. POST /api/tickets/:id/payments/:paymentId/cancel ─────────────
ticketPaymentsApp.post("/api/tickets/:id/payments/:paymentId/cancel", async (c) => {
  const { session, errorResponse } = await checkPermission(c, [
    "action.payments.collect",
    "action.quotes.create_send",
  ]);
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  const paymentId = c.req.param("paymentId");
  if (!UUID_RE.test(ticketId) || !UUID_RE.test(paymentId)) {
    return c.json({ error: "Invalid identifier." }, 400);
  }

  await ensureTicketPaymentsSchema();
  const payment = await get<TicketPaymentRow>(
    "SELECT * FROM ticket_payments WHERE id = ? AND ticket_id = ?",
    [paymentId, ticketId],
  );
  if (!payment) return c.json({ error: "Payment not found." }, 404);

  const result = await cancelPendingStripeAttempt(payment, session?.userId ?? null, resolveSafeAppOrigin(c));
  if (!result.ok) {
    return c.json({ error: result.message }, 400);
  }
  const state = await computeTicketPaymentState(ticketId);
  return c.json(
    {
      ok: true,
      status: result.payment?.status,
      settled: result.settled,
      settled_instead_of_cancelled: result.settled,
      already_cancelled: Boolean(result.alreadyCancelled),
      message: result.message,
      payment: result.payment,
      ...(state || {}),
    },
    200,
  );
});

// ── 7d. POST /api/invoices/:id/payments/:paymentId/cancel ────────────
ticketPaymentsApp.post("/api/invoices/:id/payments/:paymentId/cancel", async (c) => {
  const { session, errorResponse } = await checkPermission(c, [
    "action.payments.collect",
    "action.quotes.create_send",
  ]);
  if (errorResponse) return errorResponse;

  const invoiceId = c.req.param("id");
  const paymentId = c.req.param("paymentId");
  if (!UUID_RE.test(invoiceId) || !UUID_RE.test(paymentId)) {
    return c.json({ error: "Invalid identifier." }, 400);
  }

  await ensureTicketPaymentsSchema();
  const payment = await get<TicketPaymentRow>(
    `SELECT tp.*
     FROM ticket_payments tp
     WHERE tp.id = ?
       AND (tp.invoice_id = ? OR EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id AND a.invoice_id = ?))`,
    [paymentId, invoiceId, invoiceId],
  );
  if (!payment) return c.json({ error: "Payment not found on this invoice." }, 404);

  const result = await cancelPendingStripeAttempt(payment, session?.userId ?? null, resolveSafeAppOrigin(c));
  if (!result.ok) {
    return c.json({ error: result.message }, 400);
  }
  const invSummary = await reconcileUnifiedInvoiceBalance(invoiceId);
  return c.json(
    {
      ok: true,
      status: result.payment?.status,
      settled: result.settled,
      settled_instead_of_cancelled: result.settled,
      already_cancelled: Boolean(result.alreadyCancelled),
      message: result.message,
      payment: result.payment,
      invoice_summary: invSummary,
    },
    200,
  );
});

async function executeAtomicPaymentVoid(
  row: TicketPaymentRow,
  userId: string | null,
  voidReason: string,
): Promise<{ error?: string; affectedInvoiceIds: string[] }> {
  if (
    row.method !== "cash" &&
    row.method !== "check" &&
    row.method !== "external" &&
    row.method !== "customer_credit"
  ) {
    return {
      error: "Only Cash, Check, External, and Customer Credit payments can be voided in-app. Process Stripe refunds from your Stripe dashboard.",
      affectedInvoiceIds: [],
    };
  }
  if (row.status === "voided") {
    return { error: "This payment has already been voided.", affectedInvoiceIds: [] };
  }
  if (row.status !== "succeeded") {
    return { error: `Cannot void a payment with status '${row.status}'.`, affectedInvoiceIds: [] };
  }

  const affectedInvoiceIds = runInTransactionSync((db) => {
    const allocRows = db
      .prepare("SELECT invoice_id FROM ticket_payment_allocations WHERE payment_id = ?")
      .all(row.id) as Array<{ invoice_id: string }>;
    const invIds = new Set<string>(allocRows.map((a) => a.invoice_id));
    if (row.invoice_id) invIds.add(row.invoice_id);

    db.prepare(
      `UPDATE ticket_payments
       SET status = 'voided',
           voided_by_user_id = ?,
           voided_at = datetime('now'),
           void_reason = ?
       WHERE id = ?`,
    ).run(userId, voidReason, row.id);

    // Restore customer credit pool balance if voiding a customer_credit payment
    if (row.method === "customer_credit" && row.credit_id) {
      db.prepare(
        `UPDATE customer_credits
         SET remaining_cents = MIN(amount_cents, remaining_cents + ?)
         WHERE id = ?`,
      ).run(row.amount_cents, row.credit_id);
      db.prepare("DELETE FROM customer_credit_applications WHERE payment_id = ?").run(row.id);
    }

    // Remove mirrored legacy row(s) so Bigcapital/legacy queries stay accurate
    db.prepare("DELETE FROM invoice_payments WHERE external_payment_id = ? OR external_payment_id LIKE ?").run(
      `tp_${row.id}`,
      `tp_${row.id}_%`,
    );

    return Array.from(invIds);
  });

  if (row.ticket_id) {
    await recalculateTicketPaymentState(row.ticket_id);
  }
  for (const invId of affectedInvoiceIds) {
    await reconcileUnifiedInvoiceBalance(invId);
  }
  return { affectedInvoiceIds };
}

// ── 8. POST /api/tickets/:id/payments/:paymentId/void ────────────────
ticketPaymentsApp.post("/api/tickets/:id/payments/:paymentId/void", async (c) => {
  const session = await getSessionFromContext(c);
  const agentBypass = isAgentBypassRequest(c);
  if (!session && !agentBypass) {
    return c.json({ error: "Authentication required." }, 401);
  }
  if (!canSessionVoidPayments(session, agentBypass)) {
    return c.json(
      { error: "Permission denied: Void / Refund Payments (action.payments.void_refund) is required." },
      403,
    );
  }

  const ticketId = c.req.param("id");
  const paymentId = c.req.param("paymentId");
  if (!UUID_RE.test(ticketId) || !UUID_RE.test(paymentId)) {
    return c.json({ error: "Invalid identifier." }, 400);
  }

  const body = (await c.req.json().catch(() => null)) as { void_reason?: string; reason?: string } | null;
  const voidReason = String(body?.void_reason || body?.reason || "").trim().slice(0, 300);
  if (voidReason.length < 2) {
    return c.json({ error: "A void_reason is required to void a payment." }, 400);
  }

  await ensureTicketPaymentsSchema();
  const row = await get<TicketPaymentRow>(
    "SELECT * FROM ticket_payments WHERE id = ? AND ticket_id = ?",
    [paymentId, ticketId],
  );
  if (!row) return c.json({ error: "Payment not found." }, 404);

  const voidRes = await executeAtomicPaymentVoid(row, session?.userId ?? null, voidReason);
  if (voidRes.error) {
    return c.json({ error: voidRes.error }, 400);
  }

  const updatedState = await computeTicketPaymentState(ticketId);
  const updatedPayment = await get<TicketPaymentRow>(
    `SELECT tp.*, COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
       COALESCE(u2.display_name, u2.username) AS voided_by_name
     FROM ticket_payments tp
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
     WHERE tp.id = ?`,
    [paymentId],
  );
  const allocMap = await getPaymentAllocationsMap([paymentId]);

  await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });

  return c.json(
    {
      ok: true,
      payment: updatedPayment ? { ...updatedPayment, allocations: allocMap.get(paymentId) || [] } : null,
      affected_invoice_ids: voidRes.affectedInvoiceIds,
      ...(updatedState || {}),
    },
    200,
  );
});

// ── 8b. POST /api/invoices/:id/payments/:paymentId/void ──────────────
ticketPaymentsApp.post("/api/invoices/:id/payments/:paymentId/void", async (c) => {
  const session = await getSessionFromContext(c);
  const agentBypass = isAgentBypassRequest(c);
  if (!session && !agentBypass) {
    return c.json({ error: "Authentication required." }, 401);
  }
  if (!canSessionVoidPayments(session, agentBypass)) {
    return c.json(
      { error: "Permission denied: Void / Refund Payments (action.payments.void_refund) is required." },
      403,
    );
  }

  const invoiceId = c.req.param("id");
  const paymentId = c.req.param("paymentId");
  if (!UUID_RE.test(invoiceId) || !UUID_RE.test(paymentId)) {
    return c.json({ error: "Invalid identifier." }, 400);
  }

  const body = (await c.req.json().catch(() => null)) as { void_reason?: string; reason?: string } | null;
  const voidReason = String(body?.void_reason || body?.reason || "").trim().slice(0, 300);
  if (voidReason.length < 2) {
    return c.json({ error: "A void_reason is required to void a payment." }, 400);
  }

  await ensureTicketPaymentsSchema();
  const row = await get<TicketPaymentRow>(
    `SELECT tp.*
     FROM ticket_payments tp
     WHERE tp.id = ?
       AND (tp.invoice_id = ? OR EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id AND a.invoice_id = ?))`,
    [paymentId, invoiceId, invoiceId],
  );
  if (!row) return c.json({ error: "Payment not found on this invoice." }, 404);

  const voidRes = await executeAtomicPaymentVoid(row, session?.userId ?? null, voidReason);
  if (voidRes.error) {
    return c.json({ error: voidRes.error }, 400);
  }
  if (row.ticket_id) {
    await emitRealtimeEvent({ type: "ticket.updated", id: row.ticket_id });
  }
  return c.json({ ok: true, affected_invoice_ids: voidRes.affectedInvoiceIds }, 200);
});

// ── 9. POST /api/tickets/:id/payments/:paymentId/receipt ─────────────
ticketPaymentsApp.post("/api/tickets/:id/payments/:paymentId/receipt", async (c) => {
  const { errorResponse } = await checkPermission(c, [
    "action.payments.collect",
    "action.quotes.create_send",
    "action.comms.send_customer",
  ]);
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  const paymentId = c.req.param("paymentId");
  if (!UUID_RE.test(ticketId) || !UUID_RE.test(paymentId)) {
    return c.json({ error: "Invalid identifier." }, 400);
  }

  const body = (await c.req.json().catch(() => ({}))) as { email?: string };

  await ensureTicketPaymentsSchema();
  const payment = await get<TicketPaymentRow>(
    "SELECT * FROM ticket_payments WHERE id = ? AND ticket_id = ?",
    [paymentId, ticketId],
  );
  if (!payment) return c.json({ error: "Payment not found." }, 404);
  if (payment.status !== "succeeded") {
    return c.json({ error: "Receipts can only be sent for completed payments." }, 400);
  }

  const jobMeta = await get<{
    identifier: string;
    customer_id: string;
    customer_name: string | null;
    customer_email: string | null;
  }>(
    `SELECT j.identifier, j.customer_id, c.name AS customer_name, c.email AS customer_email
     FROM jobs j
     LEFT JOIN customers c ON c.id = j.customer_id
     WHERE j.id = ?`,
    [ticketId],
  );
  if (!jobMeta) return c.json({ error: "Ticket not found." }, 404);

  const recipientEmail = (body.email || jobMeta.customer_email || "").trim();
  if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
    return c.json({ error: "Customer does not have a valid email address on file." }, 400);
  }

  const [state, ws] = await Promise.all([computeTicketPaymentState(ticketId), getWorkspaceSettings()]);
  const sym = ws.currency_symbol || "$";
  const matchedInv = payment.invoice_id
    ? state?.invoices.find((inv) => inv.id === payment.invoice_id)
    : undefined;
  const amountStr = formatCents(payment.amount_cents, sym);
  const balanceStr = formatCents(matchedInv?.balance_due_cents ?? state?.balance_due_cents ?? 0, sym);
  const totalStr = formatCents(matchedInv?.total_cents ?? state?.invoice_total_cents ?? payment.amount_cents, sym);
  const methodStr = formatMethodLabel(payment.method);
  const invoiceLabel = matchedInv?.identifier || state?.invoice_identifier || jobMeta.identifier;
  const company = ws.company_name || "Rikin";

  const subject = `Payment Receipt — ${company} (${invoiceLabel})`;
  const textLines = [
    `Hello ${jobMeta.customer_name || "Customer"},`,
    "",
    `Thank you for your payment to ${company}.`,
    "",
    `Reference: ${invoiceLabel} (Ticket ${jobMeta.identifier})`,
    `Amount Paid: ${amountStr}`,
    `Method: ${methodStr}${payment.check_number ? ` (Check #${payment.check_number})` : ""}`,
    payment.change_due_cents && payment.change_due_cents > 0
      ? `Cash Received: ${formatCents(payment.tendered_cents || payment.amount_cents, sym)} (Change Due: ${formatCents(payment.change_due_cents, sym)})`
      : "",
    `Invoice Total: ${totalStr}`,
    `Remaining Balance: ${balanceStr}`,
    "",
    ws.support_phone || ws.support_email
      ? `Questions? Contact us at ${[ws.support_phone, ws.support_email].filter(Boolean).join(" · ")}.`
      : "",
  ].filter((line, idx, arr) => line !== "" || (idx > 0 && arr[idx - 1] !== ""));

  const delivery = await deliverEmailWithFallback({
    to: recipientEmail,
    subject,
    text: textLines.join("\n"),
    jobId: ticketId,
    jobIdentifier: jobMeta.identifier,
    customerId: jobMeta.customer_id,
    customerName: jobMeta.customer_name || undefined,
    templateKey: "payment_receipt",
  });

  if (delivery.status === "failed") {
    return c.json(
      {
        error: delivery.errorMessage || "Failed to send payment receipt email.",
        status: delivery.status,
      },
      502,
    );
  }

  return c.json(
    {
      ok: true,
      to: recipientEmail,
      status: delivery.status,
      provider: delivery.provider,
      message:
        delivery.status === "sent"
          ? `Receipt sent to ${recipientEmail}.`
          : `Email delivery is not configured on this server; receipt logged for ${recipientEmail}.`,
    },
    200,
  );
});

// ── 10. Public QR Return Verification: GET /api/public/payment-complete ─
ticketPaymentsApp.get("/api/public/payment-complete", async (c) => {
  const sessionId = (c.req.query("session_id") || "").trim();
  const ws = await getWorkspaceSettings();

  if (!sessionId) {
    return c.json(
      {
        paid: false,
        company_name: ws.company_name,
        support_phone: ws.support_phone,
        support_email: ws.support_email,
        currency_symbol: ws.currency_symbol || "$",
      },
      200,
    );
  }

  await ensureTicketPaymentsSchema();

  if (sessionId.startsWith("cs_demo_")) {
    const demoRow = await get<{ id: string; ticket_id: string | null; amount_cents: number; status: string }>(
      "SELECT id, ticket_id, amount_cents, status FROM ticket_payments WHERE stripe_checkout_session_id = ?",
      [sessionId],
    );
    if (demoRow && demoRow.status === "pending") {
      await run("UPDATE ticket_payments SET status = 'succeeded', collected_at = datetime('now') WHERE id = ?", [
        demoRow.id,
      ]);
      if (demoRow.ticket_id) {
        await recalculateTicketPaymentState(demoRow.ticket_id, { paymentMethod: "stripe_qr" });
        await emitRealtimeEvent({ type: "ticket.updated", id: demoRow.ticket_id });
      }
    }
    return c.json(
      {
        paid: Boolean(demoRow),
        is_demo: true,
        amount_cents: demoRow?.amount_cents || 0,
        company_name: ws.company_name,
        support_phone: ws.support_phone,
        support_email: ws.support_email,
        currency_symbol: ws.currency_symbol || "$",
      },
      200,
    );
  }

  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
    return c.json({ error: "Invalid session_id." }, 400);
  }

  const existing = await get<{
    id: string;
    ticket_id: string | null;
    invoice_id: string | null;
    amount_cents: number;
    status: string;
  }>(
    "SELECT id, ticket_id, invoice_id, amount_cents, status FROM ticket_payments WHERE stripe_checkout_session_id = ?",
    [sessionId],
  );

  if (existing && existing.status === "succeeded") {
    return c.json(
      {
        paid: true,
        amount_cents: existing.amount_cents,
        company_name: ws.company_name,
        support_phone: ws.support_phone,
        support_email: ws.support_email,
        currency_symbol: ws.currency_symbol || "$",
      },
      200,
    );
  }

  const stripeCtx = await getStripeClientContext();
  const stripe = stripeCtx.stripe;
  if (stripe) {
    try {
      const checkout = stripeCtx.requestOptions
        ? await stripe.checkout.sessions.retrieve(sessionId, {}, stripeCtx.requestOptions)
        : await stripe.checkout.sessions.retrieve(sessionId);
      if (checkout.payment_status === "paid") {
        const amountCents = Number(checkout.amount_total || existing?.amount_cents || 0);
        await finalizeVerifiedStripePayment({
          paymentId: existing?.id || checkout.metadata?.payment_id || null,
          ticketId: existing?.ticket_id || checkout.metadata?.ticket_id || null,
          invoiceId: existing?.invoice_id || checkout.metadata?.invoice_id || null,
          amountCents,
          method: checkout.metadata?.source === "in_app_qr" ? "stripe_qr" : "customer_portal",
          checkoutSessionId: checkout.id,
          paymentIntentId: typeof checkout.payment_intent === "string" ? checkout.payment_intent : null,
          origin: resolveSafeAppOrigin(c),
        });
        const tid = existing?.ticket_id || checkout.metadata?.ticket_id;
        if (tid) await emitRealtimeEvent({ type: "ticket.updated", id: tid });
        return c.json(
          {
            paid: true,
            amount_cents: amountCents,
            company_name: ws.company_name,
            support_phone: ws.support_phone,
            support_email: ws.support_email,
            currency_symbol: ws.currency_symbol || "$",
          },
          200,
        );
      }
    } catch {
      // Ignore transient Stripe errors on public confirmation page
    }
  }

  return c.json(
    {
      paid: false,
      company_name: ws.company_name,
      support_phone: ws.support_phone,
      support_email: ws.support_email,
      currency_symbol: ws.currency_symbol || "$",
    },
    200,
  );
});
