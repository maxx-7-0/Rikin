import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenAPIHono } from "../app-factory.js";
import { get, query, run } from "../db.js";
import { getWorkspaceSettings } from "../fsm-auth-webhooks.js";
import {
  checkPermission,
  getActorAttribution,
  getSessionFromContext,
  isAgentBypassRequest,
} from "../middleware/permissions.js";
import { emitRealtimeEvent } from "../lib/realtime-bus.js";
import { deliverEmailWithFallback } from "../lib/notifications.js";
import {
  getStripeClient,
  getStripePublishableKey,
  getStripeSecretKey,
  resolveSafeAppOrigin,
  resolveStripeCurrency,
} from "../lib/stripe-config.js";
import {
  computeTicketPaymentState,
  ensureTicketPaymentsSchema,
  finalizeVerifiedStripePayment,
  recalculateTicketPaymentState,
  resolveTargetInvoiceForCollection,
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
  const roleLower = (session.roleName || "").trim().toLowerCase();
  return roleLower === "admin" || roleLower === "owner" || roleLower === "dispatcher";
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
      return "Card (Stripe)";
    case "stripe_qr":
      return "Scan-to-Pay QR (Stripe)";
    case "customer_portal":
      return "Customer Portal (Stripe)";
    default:
      return method;
  }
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
  if (uniqueIds.length > 0) {
    const placeholders = uniqueIds.map(() => "?").join(", ");
    return query<TicketPaymentRow>(
      `SELECT tp.id, tp.ticket_id, tp.invoice_id, inv.identifier AS invoice_identifier,
         tp.method, tp.amount_cents,
         tp.tendered_cents, tp.change_due_cents, tp.status,
         tp.check_number, tp.check_photo_url,
         tp.stripe_payment_intent_id, tp.stripe_checkout_session_id,
         tp.idempotency_key, tp.collected_by_user_id,
         COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
         tp.collected_at, tp.voided_by_user_id,
         COALESCE(u2.display_name, u2.username) AS voided_by_name,
         tp.voided_at, tp.void_reason, tp.notes, tp.is_demo
       FROM ticket_payments tp
       LEFT JOIN invoices inv ON inv.id = tp.invoice_id
       LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
       LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
       WHERE tp.ticket_id = ? OR tp.invoice_id IN (${placeholders})
       ORDER BY tp.collected_at DESC, tp.rowid DESC`,
      [ticketId, ...uniqueIds],
    );
  }
  return query<TicketPaymentRow>(
    `SELECT tp.id, tp.ticket_id, tp.invoice_id, inv.identifier AS invoice_identifier,
       tp.method, tp.amount_cents,
       tp.tendered_cents, tp.change_due_cents, tp.status,
       tp.check_number, tp.check_photo_url,
       tp.stripe_payment_intent_id, tp.stripe_checkout_session_id,
       tp.idempotency_key, tp.collected_by_user_id,
       COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
       tp.collected_at, tp.voided_by_user_id,
       COALESCE(u2.display_name, u2.username) AS voided_by_name,
       tp.voided_at, tp.void_reason, tp.notes, tp.is_demo
     FROM ticket_payments tp
     LEFT JOIN invoices inv ON inv.id = tp.invoice_id
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
     WHERE tp.ticket_id = ?
     ORDER BY tp.collected_at DESC, tp.rowid DESC`,
    [ticketId],
  );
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
  const [payments, ws, stripeSecret, stripePublishable] = await Promise.all([
    fetchTicketPaymentsList(ticketId, invoiceIds),
    getWorkspaceSettings(),
    getStripeSecretKey(),
    getStripePublishableKey(),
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

  return c.json(
    {
      ...state,
      job_identifier: jobMeta?.identifier || "",
      customer_id: jobMeta?.customer_id || null,
      customer_name: jobMeta?.customer_name || "",
      customer_email: jobMeta?.customer_email || "",
      currency_symbol: ws.currency_symbol || "$",
      stripe_configured: Boolean(stripeSecret),
      stripe_card_enabled: Boolean(stripeSecret && stripePublishable),
      can_collect: canCollect,
      can_void: canVoid,
      can_external_payment: canVoid,
      is_admin: isAdmin,
      customer_credits_remaining_cents: customerCreditsRemainingCents,
      payments,
    },
    200,
  );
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

  if (requestedInvoiceId && !UUID_RE.test(requestedInvoiceId)) {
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
    return c.json({ ok: true, idempotent_replay: true, payment: existing, ...(state || {}) }, 200);
  }

  if (method !== "cash" && method !== "check") {
    return c.json({ error: "Offline payment method must be 'cash' or 'check'." }, 400);
  }
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return c.json({ error: "amount_cents must be a positive integer." }, 400);
  }

  const stateBefore = await computeTicketPaymentState(ticketId);
  if (!stateBefore) return c.json({ error: "Ticket not found." }, 404);

  // Resolve target invoice (specific invoice_id, oldest unpaid active invoice, or auto-created invoice)
  const resolved = await resolveTargetInvoiceForCollection(ticketId, requestedInvoiceId || null);
  if ("error" in resolved) {
    return c.json({ error: resolved.error }, resolved.status);
  }
  const invoice = resolved.invoice;

  if (invoice.total_cents > 0 && amountCents > invoice.balance_due_cents) {
    return c.json(
      {
        error: `Amount exceeds remaining balance of ${formatCents(invoice.balance_due_cents)} on ${invoice.identifier}. For cash overpayment, enter the invoice amount in Amount to Collect and the cash handed over in Amount Received.`,
      },
      400,
    );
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

  let inserted: { id: string } | undefined;
  try {
    inserted = await get<{ id: string }>(
      `INSERT INTO ticket_payments
        (ticket_id, invoice_id, method, amount_cents, tendered_cents, change_due_cents,
         status, check_number, check_photo_url, idempotency_key,
         collected_by_user_id, collected_by_name, collected_at, notes, is_demo)
       VALUES (?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, datetime('now'), ?, ?)
       RETURNING id`,
      [
        ticketId,
        invoice?.id ?? null,
        method,
        amountCents,
        tenderedCents,
        changeDueCents,
        method === "check" ? checkNumber : null,
        method === "check" ? checkPhotoUrl : null,
        idempotencyKey,
        session?.userId ?? null,
        actor.actorName || actor.username || "Staff",
        notes || null,
        stateBefore.is_demo ? 1 : 0,
      ],
    );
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

  // Mirror non-demo payment to invoice_payments for Bigcapital/legacy compatibility
  if (invoice?.id && inserted?.id && !stateBefore.is_demo) {
    await run(
      `INSERT OR IGNORE INTO invoice_payments
        (invoice_id, amount, method, reference, notes, paid_date, created_by, external_payment_id)
       VALUES (?, ?, ?, ?, ?, date('now'), ?, ?)`,
      [
        invoice.id,
        Math.round(amountCents) / 100,
        method,
        method === "check" ? checkNumber : "",
        notes || "",
        actor.actorName || actor.username || "Field",
        `tp_${inserted.id}`,
      ],
    );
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
    [inserted!.id],
  );

  await emitRealtimeEvent({
    type: "ticket.updated",
    id: ticketId,
    actor_mutation_id: idempotencyKey,
  });

  return c.json({ ok: true, payment, ...(updatedState || {}) }, 201);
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
  const body = (await c.req.json().catch(() => null)) as {
    amount_cents?: number;
    invoice_id?: string;
    idempotency_key?: string;
    notes?: string;
  } | null;

  const amountCents = Math.round(Number(body?.amount_cents || 0));
  if (!Number.isFinite(amountCents) || amountCents < 50) {
    return c.json({ error: "Stripe card payments must be at least $0.50 (50 cents)." }, 400);
  }

  const requestedInvoiceId = typeof body?.invoice_id === "string" ? body.invoice_id.trim() : "";
  if (requestedInvoiceId && !UUID_RE.test(requestedInvoiceId)) {
    return c.json({ error: "Invalid invoice_id." }, 400);
  }

  const stateBefore = await computeTicketPaymentState(ticketId);
  if (!stateBefore) return c.json({ error: "Ticket not found." }, 404);

  const resolved = await resolveTargetInvoiceForCollection(ticketId, requestedInvoiceId || null);
  if ("error" in resolved) {
    return c.json({ error: resolved.error }, resolved.status);
  }
  const invoice = resolved.invoice;

  if (invoice.total_cents > 0 && amountCents > invoice.balance_due_cents) {
    return c.json(
      { error: `Amount exceeds remaining balance of ${formatCents(invoice.balance_due_cents)} on ${invoice.identifier}.` },
      400,
    );
  }

  const actor = await getActorAttribution(c);
  const notes = (body?.notes || "").trim().slice(0, 500) || null;
  const idempKey = (body?.idempotency_key || `intent_${ticketId}_${randomUUID()}`).trim().slice(0, 128);

  // Demo mode isolation: NEVER call live Stripe when is_demo = 1
  if (stateBefore.is_demo) {
    const demoPiId = `pi_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const inserted = await get<{ id: string }>(
      `INSERT INTO ticket_payments
        (ticket_id, invoice_id, method, amount_cents, status,
         stripe_payment_intent_id, idempotency_key,
         collected_by_user_id, collected_by_name, collected_at, notes, is_demo)
       VALUES (?, ?, 'stripe_card', ?, 'pending', ?, ?, ?, ?, datetime('now'), ?, 1)
       RETURNING id`,
      [
        ticketId,
        invoice.id,
        amountCents,
        demoPiId,
        idempKey,
        session?.userId ?? null,
        actor.actorName || actor.username || "Staff",
        notes || "Demo card payment simulation",
      ],
    );
    return c.json(
      {
        payment_id: inserted!.id,
        invoice_id: invoice.id,
        invoice_identifier: invoice.identifier,
        payment_intent_id: demoPiId,
        client_secret: `${demoPiId}_secret_demo`,
        publishable_key: "pk_test_demo_simulation",
        amount_cents: amountCents,
        is_demo: true,
      },
      201,
    );
  }

  const [stripe, publishableKey, ws] = await Promise.all([
    getStripeClient(),
    getStripePublishableKey(),
    getWorkspaceSettings(),
  ]);

  if (!stripe) {
    return c.json({ error: "Stripe Secret Key is not configured in Settings." }, 503);
  }
  if (!publishableKey) {
    return c.json(
      {
        error:
          "Stripe Publishable Key is not configured. Add your pk_test_ or pk_live_ key in Settings → Field Tools & AI → Stripe Online Payments.",
      },
      503,
    );
  }

  const jobMeta = await get<{ identifier: string; customer_name: string | null; customer_email: string | null }>(
    `SELECT j.identifier, c.name AS customer_name, c.email AS customer_email
     FROM jobs j
     LEFT JOIN customers c ON c.id = j.customer_id
     WHERE j.id = ?`,
    [ticketId],
  );

  try {
    const intent = await stripe.paymentIntents.create(
      {
        amount: amountCents,
        currency: resolveStripeCurrency(ws.currency_symbol),
        automatic_payment_methods: { enabled: true },
        receipt_email:
          jobMeta?.customer_email && jobMeta.customer_email.includes("@")
            ? jobMeta.customer_email
            : undefined,
        description: `${ws.company_name} — ${invoice?.identifier || jobMeta?.identifier || "Ticket"} (${jobMeta?.customer_name || "Customer"})`,
        metadata: {
          ticket_id: ticketId,
          invoice_id: invoice?.id || "",
          collected_by_user_id: session?.userId || "",
          collected_by_name: actor.actorName || actor.username || "Staff",
          source: "in_app_card",
        },
      },
      { idempotencyKey: idempKey },
    );

    const inserted = await get<{ id: string }>(
      `INSERT INTO ticket_payments
        (ticket_id, invoice_id, method, amount_cents, status,
         stripe_payment_intent_id, idempotency_key,
         collected_by_user_id, collected_by_name, collected_at, notes, is_demo)
       VALUES (?, ?, 'stripe_card', ?, 'pending', ?, ?, ?, ?, datetime('now'), ?, 0)
       RETURNING id`,
      [
        ticketId,
        invoice?.id ?? null,
        amountCents,
        intent.id,
        idempKey,
        session?.userId ?? null,
        actor.actorName || actor.username || "Staff",
        notes,
      ],
    );

    return c.json(
      {
        payment_id: inserted!.id,
        invoice_id: invoice.id,
        invoice_identifier: invoice.identifier,
        payment_intent_id: intent.id,
        client_secret: intent.client_secret,
        publishable_key: publishableKey,
        amount_cents: amountCents,
        is_demo: false,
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
  const body = (await c.req.json().catch(() => null)) as {
    amount_cents?: number;
    invoice_id?: string;
    notes?: string;
  } | null;

  const amountCents = Math.round(Number(body?.amount_cents || 0));
  if (!Number.isFinite(amountCents) || amountCents < 50) {
    return c.json({ error: "Stripe QR payments must be at least $0.50 (50 cents)." }, 400);
  }

  const requestedInvoiceId = typeof body?.invoice_id === "string" ? body.invoice_id.trim() : "";
  if (requestedInvoiceId && !UUID_RE.test(requestedInvoiceId)) {
    return c.json({ error: "Invalid invoice_id." }, 400);
  }

  const stateBefore = await computeTicketPaymentState(ticketId);
  if (!stateBefore) return c.json({ error: "Ticket not found." }, 404);

  const resolved = await resolveTargetInvoiceForCollection(ticketId, requestedInvoiceId || null);
  if ("error" in resolved) {
    return c.json({ error: resolved.error }, resolved.status);
  }
  const invoice = resolved.invoice;

  if (invoice.total_cents > 0 && amountCents > invoice.balance_due_cents) {
    return c.json(
      { error: `Amount exceeds remaining balance of ${formatCents(invoice.balance_due_cents)} on ${invoice.identifier}.` },
      400,
    );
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

  // Demo mode isolation: NEVER call live Stripe when is_demo = 1
  if (stateBefore.is_demo) {
    const demoCsId = `cs_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const inserted = await get<{ id: string }>(
      `INSERT INTO ticket_payments
        (ticket_id, invoice_id, method, amount_cents, status,
         stripe_checkout_session_id, idempotency_key,
         collected_by_user_id, collected_by_name, collected_at, notes, is_demo)
       VALUES (?, ?, 'stripe_qr', ?, 'pending', ?, ?, ?, ?, datetime('now'), ?, 1)
       RETURNING id`,
      [
        ticketId,
        invoice.id,
        amountCents,
        demoCsId,
        `qr_${ticketId}_${randomUUID()}`,
        session?.userId ?? null,
        actor.actorName || actor.username || "Staff",
        notes || "Demo QR checkout simulation",
      ],
    );
    const checkoutUrl = `${origin}/payment-complete?status=demo&ticket=${encodeURIComponent(jobMeta?.identifier || "")}&session_id=${encodeURIComponent(demoCsId)}`;
    return c.json(
      {
        payment_id: inserted!.id,
        invoice_id: invoice.id,
        invoice_identifier: invoice.identifier,
        session_id: demoCsId,
        checkout_url: checkoutUrl,
        amount_cents: amountCents,
        is_demo: true,
      },
      201,
    );
  }

  const [stripe, ws] = await Promise.all([getStripeClient(), getWorkspaceSettings()]);
  if (!stripe) {
    return c.json({ error: "Stripe Secret Key is not configured in Settings." }, 503);
  }

  const stripeMeta = {
    ticket_id: ticketId,
    invoice_id: invoice.id,
    collected_by_user_id: session?.userId || "",
    collected_by_name: actor.actorName || actor.username || "Staff",
    source: "in_app_qr",
  };

  try {
    const checkout = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email:
        jobMeta?.customer_email && jobMeta.customer_email.includes("@")
          ? jobMeta.customer_email
          : undefined,
      client_reference_id: invoice.id,
      line_items: [
        {
          price_data: {
            currency: resolveStripeCurrency(ws.currency_symbol),
            unit_amount: amountCents,
            product_data: {
              name: `${ws.company_name} — ${invoice.identifier || jobMeta?.identifier || "Service Ticket"}`,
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
    });

    const inserted = await get<{ id: string }>(
      `INSERT INTO ticket_payments
        (ticket_id, invoice_id, method, amount_cents, status,
         stripe_checkout_session_id, idempotency_key,
         collected_by_user_id, collected_by_name, collected_at, notes, is_demo)
       VALUES (?, ?, 'stripe_qr', ?, 'pending', ?, ?, ?, ?, datetime('now'), ?, 0)
       RETURNING id`,
      [
        ticketId,
        invoice.id,
        amountCents,
        checkout.id,
        `qr_${checkout.id}`,
        session?.userId ?? null,
        actor.actorName || actor.username || "Staff",
        notes,
      ],
    );

    return c.json(
      {
        payment_id: inserted!.id,
        invoice_id: invoice.id,
        invoice_identifier: invoice.identifier,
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

  if (row.status !== "succeeded") {
    await run(
      "UPDATE ticket_payments SET status = 'succeeded', collected_at = datetime('now') WHERE id = ?",
      [paymentId],
    );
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

  await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });

  return c.json({ ok: true, payment: updated, ...(state || {}) }, 200);
});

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
  let payment = await get<TicketPaymentRow>(
    `SELECT tp.*, COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
       COALESCE(u2.display_name, u2.username) AS voided_by_name
     FROM ticket_payments tp
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
     WHERE tp.id = ? AND tp.ticket_id = ?`,
    [paymentId, ticketId],
  );
  if (!payment) return c.json({ error: "Payment not found." }, 404);

  if (payment.status === "pending" && !payment.is_demo) {
    const stripe = await getStripeClient();
    if (stripe) {
      try {
        if (payment.stripe_payment_intent_id) {
          const intent = await stripe.paymentIntents.retrieve(payment.stripe_payment_intent_id);
          if (intent.status === "succeeded") {
            await finalizeVerifiedStripePayment({
              ticketId,
              invoiceId: payment.invoice_id || intent.metadata?.invoice_id || null,
              amountCents: Number(intent.amount_received || intent.amount || payment.amount_cents),
              method: "stripe_card",
              paymentIntentId: intent.id,
              collectedByUserId: payment.collected_by_user_id,
              collectedByName: payment.collected_by_name,
              origin: resolveSafeAppOrigin(c),
            });
            await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });
          } else if (intent.status === "canceled") {
            await run("UPDATE ticket_payments SET status = 'failed' WHERE id = ? AND status = 'pending'", [
              payment.id,
            ]);
          }
        } else if (payment.stripe_checkout_session_id) {
          const checkout = await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id);
          if (checkout.payment_status === "paid") {
            await finalizeVerifiedStripePayment({
              ticketId,
              invoiceId: payment.invoice_id || checkout.metadata?.invoice_id || null,
              amountCents: Number(checkout.amount_total || payment.amount_cents),
              method: "stripe_qr",
              checkoutSessionId: checkout.id,
              paymentIntentId: typeof checkout.payment_intent === "string" ? checkout.payment_intent : null,
              collectedByUserId: payment.collected_by_user_id,
              collectedByName: payment.collected_by_name,
              origin: resolveSafeAppOrigin(c),
            });
            await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });
          } else if (checkout.status === "expired") {
            await run("UPDATE ticket_payments SET status = 'failed' WHERE id = ? AND status = 'pending'", [
              payment.id,
            ]);
          }
        }
      } catch {
        // Keep returning local status if Stripe API is temporarily unreachable
      }

      payment = (await get<TicketPaymentRow>(
        `SELECT tp.*, COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
           COALESCE(u2.display_name, u2.username) AS voided_by_name
         FROM ticket_payments tp
         LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
         LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
         WHERE tp.id = ? AND tp.ticket_id = ?`,
        [paymentId, ticketId],
      ))!;
    }
  }

  const state = await computeTicketPaymentState(ticketId);
  return c.json({ payment, ...(state || {}) }, 200);
});

// ── 8. POST /api/tickets/:id/payments/:paymentId/void ────────────────
ticketPaymentsApp.post("/api/tickets/:id/payments/:paymentId/void", async (c) => {
  const session = await getSessionFromContext(c);
  const agentBypass = isAgentBypassRequest(c);
  if (!session && !agentBypass) {
    return c.json({ error: "Authentication required." }, 401);
  }
  if (!canSessionVoidPayments(session, agentBypass)) {
    return c.json(
      { error: "Only Admins and Dispatchers are permitted to void payments." },
      403,
    );
  }

  const ticketId = c.req.param("id");
  const paymentId = c.req.param("paymentId");
  if (!UUID_RE.test(ticketId) || !UUID_RE.test(paymentId)) {
    return c.json({ error: "Invalid identifier." }, 400);
  }

  const body = (await c.req.json().catch(() => null)) as { void_reason?: string } | null;
  const voidReason = String(body?.void_reason || "").trim().slice(0, 300);
  if (voidReason.length < 2) {
    return c.json({ error: "A void_reason is required to void a payment." }, 400);
  }

  await ensureTicketPaymentsSchema();
  const row = await get<TicketPaymentRow>(
    "SELECT * FROM ticket_payments WHERE id = ? AND ticket_id = ?",
    [paymentId, ticketId],
  );
  if (!row) return c.json({ error: "Payment not found." }, 404);

  if (
    row.method !== "cash" &&
    row.method !== "check" &&
    row.method !== "external" &&
    row.method !== "customer_credit"
  ) {
    return c.json(
      { error: "Only Cash, Check, External, and Customer Credit payments can be voided in-app. Process Stripe refunds from your Stripe dashboard." },
      400,
    );
  }
  if (row.status === "voided") {
    return c.json({ error: "This payment has already been voided." }, 400);
  }
  if (row.status !== "succeeded") {
    return c.json({ error: `Cannot void a payment with status '${row.status}'.` }, 400);
  }

  await run(
    `UPDATE ticket_payments
     SET status = 'voided',
         voided_by_user_id = ?,
         voided_at = datetime('now'),
         void_reason = ?
     WHERE id = ?`,
    [session?.userId ?? null, voidReason, paymentId],
  );

  // Restore customer credit pool balance if voiding a customer_credit payment
  if (row.method === "customer_credit" && row.credit_id) {
    await run(
      `UPDATE customer_credits
       SET remaining_cents = MIN(amount_cents, remaining_cents + ?)
       WHERE id = ?`,
      [row.amount_cents, row.credit_id],
    );
    await run("DELETE FROM customer_credit_applications WHERE payment_id = ?", [paymentId]);
  }

  // Remove mirrored legacy row if any so Bigcapital/legacy queries stay accurate
  await run("DELETE FROM invoice_payments WHERE external_payment_id = ?", [`tp_${paymentId}`]);

  const updatedState = await recalculateTicketPaymentState(ticketId);
  const updatedPayment = await get<TicketPaymentRow>(
    `SELECT tp.*, COALESCE(NULLIF(tp.collected_by_name, ''), u1.display_name, u1.username, 'Staff') AS collected_by_name,
       COALESCE(u2.display_name, u2.username) AS voided_by_name
     FROM ticket_payments tp
     LEFT JOIN users u1 ON u1.id = tp.collected_by_user_id
     LEFT JOIN users u2 ON u2.id = tp.voided_by_user_id
     WHERE tp.id = ?`,
    [paymentId],
  );

  await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });

  return c.json({ ok: true, payment: updatedPayment, ...(updatedState || {}) }, 200);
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

  const stripe = await getStripeClient();
  if (stripe) {
    try {
      const checkout = await stripe.checkout.sessions.retrieve(sessionId);
      if (checkout.payment_status === "paid") {
        const amountCents = Number(checkout.amount_total || existing?.amount_cents || 0);
        await finalizeVerifiedStripePayment({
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
