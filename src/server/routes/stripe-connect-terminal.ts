import { randomUUID } from "node:crypto";
import { OpenAPIHono, z } from "../app-factory.js";
import { get, query, run, runInTransactionSync } from "../db.js";
import { deleteAppSetting, getWorkspaceSettings } from "../fsm-auth-webhooks.js";
import { checkPermission, getActorAttribution } from "../middleware/permissions.js";
import {
  clearStripeConnectSettings,
  getPaymentSettingsSummary,
  getPlatformStripeClient,
  getStripeClientContext,
  getStripeConnectSettings,
  getStripeSecretKey,
  resolveSafeAppOrigin,
  resolveStripeCurrency,
  saveStripeConnectAccount,
  setStripeMode,
  setStripeTerminalLocationId,
  updateStripeConnectStatus,
} from "../lib/stripe-config.js";
import {
  computeTicketPaymentState,
  ensureTicketPaymentsSchema,
  expireStalePendingStripePayments,
  getPaymentAllocationsMap,
  planTicketPaymentAllocations,
} from "../lib/ticket-payments-ledger.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const stripeConnectTerminalApp = new OpenAPIHono();

// ── OpenAPI 3.1 / llms.txt Metadata (docs-only; route handlers below stay untouched) ──
stripeConnectTerminalApp.openAPIRegistry.registerComponent("securitySchemes", "cookieAuth", {
  type: "apiKey",
  in: "cookie",
  name: "rikin_session",
  description: "HttpOnly session cookie issued by /api/auth/login.",
});
stripeConnectTerminalApp.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", {
  type: "http",
  scheme: "bearer",
  description: "Session bearer token accepted via Authorization: Bearer <token>.",
});

const TerminalErrorSchema = z.object({
  error: z.string(),
});

const TerminalAuthErrorSchema = z.object({
  error: z.string(),
  code: z.literal("AUTH_REQUIRED"),
});

const TerminalForbiddenErrorSchema = z.object({
  error: z.string(),
  code: z.literal("FORBIDDEN"),
  missing_permission: z.string(),
});

const TerminalConnectionTokenResponseSchema = z.object({
  secret: z.string().describe("Ephemeral Stripe Terminal connection token secret."),
  location_id: z
    .string()
    .nullable()
    .describe("Configured Stripe Terminal Location ID (tml_...), or null if not set."),
  mode: z.enum(["byok", "connect", "unconfigured"]).describe("Effective Stripe integration mode."),
});

const TerminalAllocationInputSchema = z.object({
  invoice_id: z.string().uuid(),
  amount_cents: z.number().int().positive(),
});

const TerminalPaymentIntentRequestSchema = z.object({
  ticket_id: z.string().uuid().describe("Target job/ticket UUID."),
  amount_cents: z
    .number()
    .optional()
    .describe("Charge amount in cents (>= 50). Defaults to the target invoice or ticket balance due."),
  invoice_id: z
    .string()
    .optional()
    .describe("Target invoice UUID, or \"all_unpaid\" for FIFO allocation across unpaid invoices."),
  allocation_mode: z
    .string()
    .optional()
    .describe("\"single\" or \"all_unpaid\". Defaults to \"all_unpaid\" when invoice_id is \"all_unpaid\", else \"single\"."),
  allocations: z
    .array(TerminalAllocationInputSchema)
    .optional()
    .describe("Optional explicit per-invoice allocation list."),
  idempotency_key: z
    .string()
    .max(128)
    .optional()
    .describe("Optional idempotency key (auto-generated as terminal_<ticket_id>_<payment_id> if omitted)."),
  notes: z.string().max(500).optional().describe("Optional payment note (max 500 characters)."),
});

const TerminalPlannedAllocationSchema = z.object({
  invoice_id: z.string(),
  invoice_identifier: z.string(),
  amount_cents: z.number(),
  balance_due_cents: z.number(),
});

const TerminalPaymentIntentResponseSchema = z.object({
  payment_id: z.string().uuid(),
  payment_intent_id: z.string(),
  client_secret: z.string().nullable(),
  amount_cents: z.number().int().min(50),
  location_id: z.string().nullable(),
  invoice_id: z.string().nullable(),
  invoice_identifier: z.string(),
  allocation_mode: z.enum(["single", "all_unpaid"]),
  allocations: z.array(TerminalPlannedAllocationSchema),
  mode: z.enum(["byok", "connect", "unconfigured", "demo"]),
  is_demo: z.boolean(),
});

stripeConnectTerminalApp.openAPIRegistry.registerPath({
  method: "post",
  path: "/api/terminal/connection-token",
  tags: ["Stripe Terminal"],
  summary:
    "Create an ephemeral Stripe Terminal connection token (returns secret, location_id, and mode; requires action.payments.collect)",
  description:
    "Requires an authenticated session (rikin_session cookie or Authorization: Bearer token) with the action.payments.collect permission. Routes through the shop's active Stripe mode (BYOK or Stripe Connect Standard).",
  security: [{ cookieAuth: [] }, { bearerAuth: [] }],
  responses: {
    200: {
      description: "Connection token created",
      content: { "application/json": { schema: TerminalConnectionTokenResponseSchema } },
    },
    401: {
      description: "Authentication required",
      content: { "application/json": { schema: TerminalAuthErrorSchema } },
    },
    403: {
      description: "Missing action.payments.collect permission",
      content: { "application/json": { schema: TerminalForbiddenErrorSchema } },
    },
    502: {
      description: "Stripe connection token creation failed",
      content: { "application/json": { schema: TerminalErrorSchema } },
    },
    503: {
      description: "Stripe or platform Connect credentials are not configured",
      content: { "application/json": { schema: TerminalErrorSchema } },
    },
  },
});

stripeConnectTerminalApp.openAPIRegistry.registerPath({
  method: "post",
  path: "/api/terminal/payment-intent",
  tags: ["Stripe Terminal"],
  summary:
    "Create a Tap to Pay Stripe Terminal PaymentIntent for a ticket (requires action.payments.collect)",
  description:
    "Requires an authenticated session (rikin_session cookie or Authorization: Bearer token) with the action.payments.collect permission. Creates a pending stripe_terminal ledger payment with single or all_unpaid FIFO invoice allocations (using allowed_payment_method_types: ['card_present'] and capture_method: 'automatic'), or a local simulated intent for demo tickets (is_demo = true).",
  security: [{ cookieAuth: [] }, { bearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: TerminalPaymentIntentRequestSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Terminal PaymentIntent created and recorded as pending in ticket_payments",
      content: { "application/json": { schema: TerminalPaymentIntentResponseSchema } },
    },
    400: {
      description: "Invalid ticket_id, invoice_id, amount_cents (< 50), or allocation plan",
      content: { "application/json": { schema: TerminalErrorSchema } },
    },
    401: {
      description: "Authentication required",
      content: { "application/json": { schema: TerminalAuthErrorSchema } },
    },
    403: {
      description: "Missing action.payments.collect permission",
      content: { "application/json": { schema: TerminalForbiddenErrorSchema } },
    },
    404: {
      description: "Ticket or invoice not found",
      content: { "application/json": { schema: TerminalErrorSchema } },
    },
    502: {
      description: "Stripe PaymentIntent creation failed",
      content: { "application/json": { schema: TerminalErrorSchema } },
    },
    503: {
      description: "Stripe or platform Connect credentials are not configured",
      content: { "application/json": { schema: TerminalErrorSchema } },
    },
  },
});

// ── 1. POST /api/stripe/connect/onboard (Admin + Step-Up) ─────────────
stripeConnectTerminalApp.post("/api/stripe/connect/onboard", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse;

  const platformStripe = getPlatformStripeClient();
  if (!platformStripe) {
    return c.json(
      {
        error:
          "Stripe Connect platform credentials (RIKIN_STRIPE_SECRET_KEY) are not configured on the server yet.",
      },
      503,
    );
  }

  try {
    const existing = await getStripeConnectSettings();
    let accountId = existing.connectAccountId;

    if (!accountId) {
      const ws = await getWorkspaceSettings();
      const created = await platformStripe.accounts.create({
        type: "standard",
        ...(ws.support_email && ws.support_email.includes("@") ? { email: ws.support_email } : {}),
        ...(ws.company_name
          ? { business_profile: { name: ws.company_name.slice(0, 120) } }
          : {}),
      });
      accountId = created.id;
      await saveStripeConnectAccount({
        accountId,
        detailsSubmitted: Boolean(created.details_submitted),
        chargesEnabled: Boolean(created.charges_enabled),
      });
      // CRITICAL BACKWARD-COMPATIBILITY RULE:
      // Never auto-switch a shop that already has manual BYOK keys away from 'byok'.
      const hasByok = Boolean(await getStripeSecretKey());
      if (hasByok && !existing.storedMode) {
        await setStripeMode("byok");
      }
    }

    const origin = resolveSafeAppOrigin(c);
    const accountLink = await platformStripe.accountLinks.create({
      account: accountId,
      refresh_url: `${origin}/settings/billing/payments?stripe_connect=refresh`,
      return_url: `${origin}/settings/billing/payments?stripe_connect=return`,
      type: "account_onboarding",
    });

    return c.json(
      {
        ok: true,
        url: accountLink.url,
        account_id: accountId,
        expires_at: accountLink.expires_at,
        ...(await getPaymentSettingsSummary()),
      },
      200,
    );
  } catch (err) {
    return c.json(
      { error: (err as Error).message || "Unable to create Stripe Connect onboarding link." },
      502,
    );
  }
});

// ── 2. GET /api/stripe/connect/status (Admin + Step-Up) ───────────────
stripeConnectTerminalApp.get("/api/stripe/connect/status", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse;

  const existing = await getStripeConnectSettings();
  if (!existing.connectAccountId) {
    return c.json(
      {
        ok: true,
        connected: false,
        account_id: null,
        details_submitted: false,
        charges_enabled: false,
        ...(await getPaymentSettingsSummary()),
      },
      200,
    );
  }

  const platformStripe = getPlatformStripeClient();
  if (!platformStripe) {
    return c.json(
      {
        error:
          "Stripe Connect platform credentials (RIKIN_STRIPE_SECRET_KEY) are not configured on the server yet.",
      },
      503,
    );
  }

  try {
    const account = await platformStripe.accounts.retrieve(existing.connectAccountId);
    const detailsSubmitted = Boolean(account.details_submitted);
    const chargesEnabled = Boolean(account.charges_enabled);

    await updateStripeConnectStatus({
      detailsSubmitted,
      chargesEnabled,
    });

    const summary = await getPaymentSettingsSummary();
    return c.json(
      {
        ok: true,
        connected: true,
        account_id: account.id,
        details_submitted: detailsSubmitted,
        charges_enabled: chargesEnabled,
        payouts_enabled: Boolean(account.payouts_enabled),
        business_name:
          account.business_profile?.name ||
          account.settings?.dashboard?.display_name ||
          null,
        ...summary,
      },
      200,
    );
  } catch (err) {
    return c.json(
      { error: (err as Error).message || "Unable to retrieve Stripe Connect account status." },
      502,
    );
  }
});

// ── 3. POST /api/stripe/connect/disconnect (Admin + Step-Up) ──────────
stripeConnectTerminalApp.post("/api/stripe/connect/disconnect", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse;

  const body = (await c.req.json().catch(() => null)) as {
    clear_byok_keys?: boolean;
  } | null;

  // Clear ONLY Connect fields by default (preserves saved BYOK keys and falls back to 'byok' if present)
  await clearStripeConnectSettings();

  if (body?.clear_byok_keys === true) {
    await Promise.all([
      deleteAppSetting("stripe_secret_key"),
      deleteAppSetting("stripe_publishable_key"),
      deleteAppSetting("stripe_webhook_secret"),
    ]);
    const stillHasEnvByok = Boolean(await getStripeSecretKey());
    await setStripeMode(stillHasEnvByok ? "byok" : "unconfigured");
  }

  return c.json({ ok: true, ...(await getPaymentSettingsSummary()) }, 200);
});

// ── 4. GET /api/terminal/locations (Admin + Step-Up) ──────────────────
stripeConnectTerminalApp.get("/api/terminal/locations", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse;

  const stripeCtx = await getStripeClientContext();
  if (!stripeCtx.stripe) {
    return c.json(
      {
        error:
          stripeCtx.mode === "connect"
            ? "Stripe Connect platform credentials are not configured on the server."
            : "Configure Stripe (via Connect or Manual API Keys) before loading Terminal Locations.",
      },
      503,
    );
  }

  try {
    const list = stripeCtx.requestOptions
      ? await stripeCtx.stripe.terminal.locations.list({ limit: 50 }, stripeCtx.requestOptions)
      : await stripeCtx.stripe.terminal.locations.list({ limit: 50 });

    return c.json(
      {
        ok: true,
        mode: stripeCtx.mode,
        active_location_id: stripeCtx.terminalLocationId,
        locations: list.data.map((loc) => ({
          id: loc.id,
          display_name: loc.display_name,
          address: loc.address,
        })),
      },
      200,
    );
  } catch (err) {
    return c.json(
      { error: (err as Error).message || "Unable to list Stripe Terminal Locations." },
      502,
    );
  }
});

// ── 5. POST /api/terminal/locations (Admin + Step-Up) ─────────────────
stripeConnectTerminalApp.post("/api/terminal/locations", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse;

  const body = (await c.req.json().catch(() => null)) as {
    display_name?: string;
    address?: {
      line1?: string;
      line2?: string;
      city?: string;
      state?: string;
      postal_code?: string;
      country?: string;
    };
    set_active?: boolean;
  } | null;

  const displayName = (body?.display_name || "").trim();
  const line1 = (body?.address?.line1 || "").trim();
  const line2 = (body?.address?.line2 || "").trim();
  const city = (body?.address?.city || "").trim();
  const state = (body?.address?.state || "").trim();
  const postalCode = (body?.address?.postal_code || "").trim();
  const country = (body?.address?.country || "US").trim().toUpperCase();

  if (!displayName || displayName.length > 120) {
    return c.json({ error: "Location display_name is required (max 120 chars)." }, 400);
  }
  if (!line1 || !city || !/^[A-Z]{2}$/.test(country)) {
    return c.json(
      { error: "Address line1, city, and 2-letter ISO country code (e.g. US) are required." },
      400,
    );
  }

  const stripeCtx = await getStripeClientContext();
  if (!stripeCtx.stripe) {
    return c.json(
      {
        error:
          stripeCtx.mode === "connect"
            ? "Stripe Connect platform credentials are not configured on the server."
            : "Configure Stripe (via Connect or Manual API Keys) before creating a Terminal Location.",
      },
      503,
    );
  }

  try {
    const payload = {
      display_name: displayName,
      address: {
        line1,
        ...(line2 ? { line2 } : {}),
        city,
        ...(state ? { state } : {}),
        ...(postalCode ? { postal_code: postalCode } : {}),
        country,
      },
    };
    const created = stripeCtx.requestOptions
      ? await stripeCtx.stripe.terminal.locations.create(payload, stripeCtx.requestOptions)
      : await stripeCtx.stripe.terminal.locations.create(payload);

    if (body?.set_active !== false) {
      await setStripeTerminalLocationId(created.id);
    }

    return c.json(
      {
        ok: true,
        mode: stripeCtx.mode,
        location: {
          id: created.id,
          display_name: created.display_name,
          address: created.address,
        },
        active_location_id: body?.set_active !== false ? created.id : stripeCtx.terminalLocationId,
        ...(await getPaymentSettingsSummary()),
      },
      201,
    );
  } catch (err) {
    return c.json(
      { error: (err as Error).message || "Unable to create Stripe Terminal Location." },
      502,
    );
  }
});

// ── 6. POST /api/terminal/connection-token (Collect Payments perm) ────
stripeConnectTerminalApp.post("/api/terminal/connection-token", async (c) => {
  const { errorResponse } = await checkPermission(c, "action.payments.collect");
  if (errorResponse) return errorResponse;

  const stripeCtx = await getStripeClientContext();
  if (!stripeCtx.stripe) {
    return c.json(
      {
        error:
          stripeCtx.mode === "connect"
            ? "Stripe Connect platform credentials are not configured on the server."
            : "Stripe is not configured in Settings.",
      },
      503,
    );
  }

  try {
    const token = stripeCtx.requestOptions
      ? await stripeCtx.stripe.terminal.connectionTokens.create({}, stripeCtx.requestOptions)
      : await stripeCtx.stripe.terminal.connectionTokens.create({});

    return c.json(
      {
        secret: token.secret,
        location_id: stripeCtx.terminalLocationId || null,
        mode: stripeCtx.mode,
      },
      200,
    );
  } catch (err) {
    return c.json(
      { error: (err as Error).message || "Unable to create Stripe Terminal connection token." },
      502,
    );
  }
});

// ── 7. POST /api/terminal/payment-intent (Collect Payments perm) ──────
stripeConnectTerminalApp.post("/api/terminal/payment-intent", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.payments.collect");
  if (errorResponse) return errorResponse;

  const body = (await c.req.json().catch(() => null)) as {
    ticket_id?: string;
    amount_cents?: number;
    invoice_id?: string;
    allocation_mode?: string;
    allocations?: Array<{ invoice_id: string; amount_cents: number }>;
    idempotency_key?: string;
    notes?: string;
  } | null;

  const ticketId = typeof body?.ticket_id === "string" ? body.ticket_id.trim() : "";
  if (!UUID_RE.test(ticketId)) {
    return c.json({ error: "Valid ticket_id (UUID) is required." }, 400);
  }

  const requestedInvoiceId = typeof body?.invoice_id === "string" ? body.invoice_id.trim() : "";
  if (requestedInvoiceId && requestedInvoiceId !== "all_unpaid" && !UUID_RE.test(requestedInvoiceId)) {
    return c.json({ error: "Invalid invoice_id." }, 400);
  }

  await ensureTicketPaymentsSchema();
  await expireStalePendingStripePayments({ ticketId });

  const stateBefore = await computeTicketPaymentState(ticketId);
  if (!stateBefore) {
    return c.json({ error: "Ticket not found." }, 404);
  }

  const resolvedAllocationMode =
    body?.allocation_mode || (requestedInvoiceId === "all_unpaid" ? "all_unpaid" : "single");

  let amountCents: number;
  if (body?.amount_cents !== undefined && body?.amount_cents !== null) {
    amountCents = Math.round(Number(body.amount_cents));
  } else if (resolvedAllocationMode === "all_unpaid") {
    amountCents = stateBefore.balance_due_cents;
  } else if (requestedInvoiceId && requestedInvoiceId !== "all_unpaid") {
    const targetInv = stateBefore.invoices.find((inv) => inv.id === requestedInvoiceId);
    amountCents = targetInv ? targetInv.balance_due_cents : 0;
  } else {
    amountCents = stateBefore.balance_due_cents;
  }

  if (!Number.isFinite(amountCents) || amountCents < 50) {
    return c.json({ error: "Tap to Pay Terminal payments must be at least $0.50 (50 cents)." }, 400);
  }

  const plan = await planTicketPaymentAllocations({
    ticketId,
    amountCents,
    allocationMode: resolvedAllocationMode,
    requestedInvoiceId: requestedInvoiceId === "all_unpaid" ? null : requestedInvoiceId || null,
    explicitAllocations: Array.isArray(body?.allocations) ? body!.allocations : null,
  });
  if ("error" in plan) {
    return c.json({ error: plan.error }, plan.status);
  }

  const actor = await getActorAttribution(c);
  const notes = (body?.notes || "").trim().slice(0, 500) || null;
  const requestedIdempKey = typeof body?.idempotency_key === "string" ? body.idempotency_key.trim().slice(0, 128) : "";
  const targetSig = [...plan.allocations]
    .sort((a, b) => a.invoice_id.localeCompare(b.invoice_id))
    .map((a) => `${a.invoice_id}:${a.amount_cents}`)
    .join("|");

  // Idempotency guard 1: if client supplied an idempotency_key that already exists on this ticket, return it without duplicating
  if (requestedIdempKey) {
    const existingByKey = await get<{
      id: string;
      status: string;
      amount_cents: number;
      invoice_id: string | null;
      allocation_mode: string | null;
      stripe_payment_intent_id: string | null;
      is_demo: number;
    }>(
      `SELECT id, status, amount_cents, invoice_id, allocation_mode, stripe_payment_intent_id, is_demo
       FROM ticket_payments
       WHERE ticket_id = ? AND idempotency_key = ?
       LIMIT 1`,
      [ticketId, requestedIdempKey],
    );
    if (existingByKey && existingByKey.stripe_payment_intent_id) {
      if (existingByKey.status === "succeeded") {
        return c.json(
          {
            already_succeeded: true,
            reused: true,
            payment_id: existingByKey.id,
            payment_intent_id: existingByKey.stripe_payment_intent_id,
            amount_cents: existingByKey.amount_cents,
            invoice_id: existingByKey.invoice_id,
            invoice_identifier: plan.primary_invoice_identifier,
            allocation_mode: existingByKey.allocation_mode || plan.allocation_mode,
            allocations: plan.allocations,
            is_demo: Boolean(existingByKey.is_demo),
          },
          200,
        );
      }
      if (existingByKey.status === "pending" && existingByKey.is_demo) {
        return c.json(
          {
            payment_id: existingByKey.id,
            payment_intent_id: existingByKey.stripe_payment_intent_id,
            client_secret: `${existingByKey.stripe_payment_intent_id}_secret_demo`,
            amount_cents: existingByKey.amount_cents,
            location_id: null,
            invoice_id: existingByKey.invoice_id,
            invoice_identifier: plan.primary_invoice_identifier,
            allocation_mode: existingByKey.allocation_mode || plan.allocation_mode,
            allocations: plan.allocations,
            mode: "demo",
            is_demo: true,
            reused: true,
          },
          200,
        );
      }
    }
  }

  // Idempotency guard 2: check existing active pending stripe_terminal attempts matching amount + allocations
  const existingTerminalPendings = await query<{
    id: string;
    amount_cents: number;
    allocation_mode: string | null;
    stripe_payment_intent_id: string | null;
    is_demo: number;
  }>(
    `SELECT id, amount_cents, allocation_mode, stripe_payment_intent_id, is_demo
     FROM ticket_payments
     WHERE ticket_id = ?
       AND method = 'stripe_terminal'
       AND status = 'pending'
       AND stripe_payment_intent_id IS NOT NULL
     ORDER BY collected_at DESC, rowid DESC`,
    [ticketId],
  );
  const existingAllocMap = await getPaymentAllocationsMap(existingTerminalPendings.map((p) => p.id));

  const paymentId = randomUUID();
  const idempKey = requestedIdempKey || `terminal_${ticketId}_${paymentId}`;

  // Demo mode isolation: NEVER call live Stripe when is_demo = 1
  if (stateBefore.is_demo) {
    for (const p of existingTerminalPendings) {
      if (!p.is_demo || !p.stripe_payment_intent_id) continue;
      const pAllocs = existingAllocMap.get(p.id) || [];
      const pSig = [...pAllocs]
        .sort((a, b) => a.invoice_id.localeCompare(b.invoice_id))
        .map((a) => `${a.invoice_id}:${a.amount_cents}`)
        .join("|");
      if (
        p.amount_cents === amountCents &&
        (p.allocation_mode || "single") === plan.allocation_mode &&
        pSig === targetSig
      ) {
        return c.json(
          {
            payment_id: p.id,
            payment_intent_id: p.stripe_payment_intent_id,
            client_secret: `${p.stripe_payment_intent_id}_secret_demo`,
            amount_cents: amountCents,
            location_id: null,
            invoice_id: plan.primary_invoice_id,
            invoice_identifier: plan.primary_invoice_identifier,
            allocation_mode: plan.allocation_mode,
            allocations: plan.allocations,
            mode: "demo",
            is_demo: true,
            reused: true,
          },
          200,
        );
      }
    }

    const demoPiId = `pi_demo_terminal_${randomUUID().replace(/-/g, "").slice(0, 18)}`;
    runInTransactionSync((db) => {
      db.prepare(
        `INSERT INTO ticket_payments
          (id, ticket_id, invoice_id, method, amount_cents, status,
           stripe_payment_intent_id, idempotency_key,
           collected_by_user_id, collected_by_name, collected_at, notes, is_demo, allocation_mode)
         VALUES (?, ?, ?, 'stripe_terminal', ?, 'pending', ?, ?, ?, ?, datetime('now'), ?, 1, ?)`,
      ).run(
        paymentId,
        ticketId,
        plan.primary_invoice_id,
        amountCents,
        demoPiId,
        idempKey,
        session?.userId ?? null,
        actor.actorName || actor.username || "Staff",
        notes || "Demo Tap to Pay simulation",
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
        payment_intent_id: demoPiId,
        client_secret: `${demoPiId}_secret_demo`,
        amount_cents: amountCents,
        location_id: null,
        invoice_id: plan.primary_invoice_id,
        invoice_identifier: plan.primary_invoice_identifier,
        allocation_mode: plan.allocation_mode,
        allocations: plan.allocations,
        mode: "demo",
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
  if (!stripeCtx.stripe) {
    return c.json(
      {
        error:
          stripeCtx.mode === "connect"
            ? "Stripe Connect platform credentials are not configured on the server."
            : "Stripe is not configured in Settings.",
      },
      503,
    );
  }

  // Reuse an active live Terminal PaymentIntent matching exact amount + allocations (prevents stacking duplicate pending rows)
  const REUSABLE_TERMINAL_STATUSES = new Set([
    "requires_payment_method",
    "requires_confirmation",
    "requires_action",
  ]);
  for (const p of existingTerminalPendings) {
    if (!p.stripe_payment_intent_id || p.is_demo) continue;
    const pAllocs = existingAllocMap.get(p.id) || [];
    const pSig = [...pAllocs]
      .sort((a, b) => a.invoice_id.localeCompare(b.invoice_id))
      .map((a) => `${a.invoice_id}:${a.amount_cents}`)
      .join("|");
    if (
      p.amount_cents === amountCents &&
      (p.allocation_mode || "single") === plan.allocation_mode &&
      pSig === targetSig
    ) {
      try {
        const liveIntent = stripeCtx.requestOptions
          ? await stripeCtx.stripe.paymentIntents.retrieve(p.stripe_payment_intent_id, {}, stripeCtx.requestOptions)
          : await stripeCtx.stripe.paymentIntents.retrieve(p.stripe_payment_intent_id);
        const liveClientSecret =
          typeof liveIntent.client_secret === "string" ? liveIntent.client_secret.trim() : "";
        if (REUSABLE_TERMINAL_STATUSES.has(liveIntent.status) && liveClientSecret.length > 0) {
          return c.json(
            {
              payment_id: p.id,
              payment_intent_id: liveIntent.id,
              client_secret: liveClientSecret,
              amount_cents: amountCents,
              location_id: stripeCtx.terminalLocationId || null,
              invoice_id: plan.primary_invoice_id,
              invoice_identifier: plan.primary_invoice_identifier,
              allocation_mode: plan.allocation_mode,
              allocations: plan.allocations,
              mode: stripeCtx.mode,
              is_demo: false,
              reused: true,
            },
            200,
          );
        }
        if (liveIntent.status === "canceled") {
          await run("UPDATE ticket_payments SET status = 'expired' WHERE id = ? AND status = 'pending'", [p.id]);
        }
      } catch (retrieveErr) {
        const stripeErr = retrieveErr as { code?: string; statusCode?: number } | null;
        if (stripeErr?.code === "resource_missing" || stripeErr?.statusCode === 404) {
          await run("UPDATE ticket_payments SET status = 'expired' WHERE id = ? AND status = 'pending'", [p.id]);
        }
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

  try {
    // Verified for Stripe SDK v23.3.0 (API version 2026-11-18.endive):
    // Terminal PaymentIntents use allowed_payment_method_types: ['card_present'] (payment_method_types was removed).
    const paymentIntentParams = {
      amount: amountCents,
      currency: resolveStripeCurrency(ws.currency_symbol),
      allowed_payment_method_types: ["card_present" as const],
      capture_method: "automatic" as const,
      receipt_email:
        jobMeta?.customer_email && jobMeta.customer_email.includes("@")
          ? jobMeta.customer_email
          : undefined,
      description: `${ws.company_name} — ${plan.primary_invoice_identifier || jobMeta?.identifier || "Ticket"} Tap to Pay (${jobMeta?.customer_name || "Customer"})`,
      metadata: {
        payment_id: paymentId,
        allocation_mode: plan.allocation_mode,
        ticket_id: ticketId,
        invoice_id: plan.primary_invoice_id || "",
        collected_by_user_id: session?.userId || "",
        collected_by_name: actor.actorName || actor.username || "Staff",
        source: "in_app_terminal",
      },
    };
    const createOpts = stripeCtx.requestOptions
      ? { idempotencyKey: idempKey, ...stripeCtx.requestOptions }
      : { idempotencyKey: idempKey };

    const intent = await stripeCtx.stripe.paymentIntents.create(paymentIntentParams, createOpts);

    runInTransactionSync((db) => {
      db.prepare(
        `INSERT INTO ticket_payments
          (id, ticket_id, invoice_id, method, amount_cents, status,
           stripe_payment_intent_id, idempotency_key,
           collected_by_user_id, collected_by_name, collected_at, notes, is_demo, allocation_mode)
         VALUES (?, ?, ?, 'stripe_terminal', ?, 'pending', ?, ?, ?, ?, datetime('now'), ?, 0, ?)`,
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
        payment_intent_id: intent.id,
        client_secret: intent.client_secret,
        amount_cents: amountCents,
        location_id: stripeCtx.terminalLocationId || null,
        invoice_id: plan.primary_invoice_id,
        invoice_identifier: plan.primary_invoice_identifier,
        allocation_mode: plan.allocation_mode,
        allocations: plan.allocations,
        mode: stripeCtx.mode,
        is_demo: false,
        reused: false,
      },
      201,
    );
  } catch (err) {
    return c.json(
      { error: (err as Error).message || "Unable to create Stripe Terminal PaymentIntent." },
      502,
    );
  }
});
