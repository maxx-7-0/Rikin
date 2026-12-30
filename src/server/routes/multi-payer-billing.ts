import { Hono } from "hono";
import { z } from "../app-factory.js";
import { get, query, run, runInTransactionSync } from "../db.js";
import { getWorkspaceSettings } from "../fsm-auth-webhooks.js";
import {
  checkPermission,
  getActorAttribution,
  getSessionFromContext,
  isAgentBypassRequest,
} from "../middleware/permissions.js";
import { isFieldScopedSession } from "../../shared/permissions.js";
import {
  computeContractorTaxHint,
  computePayerPartUnitPrice,
  createBillingPayer,
  defaultPartBillingModeForJob,
  deleteOrDeactivateBillingPayer,
  ensureAndAttachJobTags,
  ensureMultiPayerSchema,
  getBillingPayerById,
  isWarrantyBillingEnabled,
  listBillingPayers,
  mapPayerTypeToJobBillingMode,
  maybeStageOemAutoRmaForPartUnit,
  resolvePayerInvoiceTaxRate,
  runDiagnosticSplitForJob,
  runPayerAuthTransition,
  seedStarterPayerPresets,
  setWarrantyBillingEnabled,
  updateBillingPayer,
  type JobBillingMode,
  type PartBillingMode,
} from "../lib/multi-payer-billing.js";
import {
  nextPaddedInvoiceIdentifierSync,
  recalculateInvoiceTotalsSync,
} from "../lib/billing-pipeline.js";
import { emitRealtimeEvent } from "../lib/realtime-bus.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const multiPayerBillingApp = new Hono();

// Preserve Pass B no-store cache boundaries strictly on payer billing & summary endpoints
const setNoStoreHeader: Parameters<typeof multiPayerBillingApp.use>[1] = async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
};
multiPayerBillingApp.use("/api/settings/billing/payers", setNoStoreHeader);
multiPayerBillingApp.use("/api/settings/billing/payers/*", setNoStoreHeader);
multiPayerBillingApp.use("/api/jobs/:id/billing/*", setNoStoreHeader);
multiPayerBillingApp.use("/api/jobs/:id/materials/:materialLogId/billing-mode", setNoStoreHeader);
multiPayerBillingApp.use("/api/jobs/:id/labor-billing-mode", setNoStoreHeader);

const PayerTypeEnum = z.enum(["home_warranty", "oem_warranty", "recall", "commercial_third_party"]);
const PartsPricingModeEnum = z.enum(["retail_pricebook", "exact_distributor_cost", "cost_plus_percent"]);
const TaxTreatmentEnum = z.enum(["tax_inclusive_payout", "tax_exempt_resale", "standard_taxable"]);
const JobBillingModeEnum = z.enum(["cod", "home_warranty", "oem_warranty", "recall"]);
const PartBillingModeEnum = z.enum(["customer_billable", "payer_billable", "distributor_rma", "no_charge"]);

const CreatePayerSchema = z.object({
  name: z.string().trim().min(1).max(120),
  payer_type: PayerTypeEnum.default("home_warranty"),
  parts_pricing_mode: PartsPricingModeEnum.optional(),
  cost_markup_percent: z.number().min(0).max(500).optional(),
  tax_treatment: TaxTreatmentEnum.optional(),
  default_diagnostic_fee: z.number().min(0).max(10000).optional(),
  diagnostic_credits_toward_repair: z.boolean().optional(),
  allow_variable_copay_split: z.boolean().optional(),
  requires_pre_authorization: z.boolean().optional(),
  suppress_auto_customer_invoice: z.boolean().optional(),
  auto_apply_tags: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  match_dispatch_sources: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  match_when_warranty_number_present: z.boolean().optional(),
  active: z.boolean().optional(),
  email: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(40).optional(),
  notes: z.string().trim().max(500).optional(),
});

const UpdatePayerSchema = CreatePayerSchema.partial();

async function requireAdminOrDispatcherForPayerOps(c: Parameters<typeof getSessionFromContext>[0]) {
  const { session, errorResponse } = await checkPermission(c, [
    "action.quotes.create_send",
    "action.jobs.assign_dispatch",
    "tab.settings",
  ]);
  if (errorResponse) return { session: null, errorResponse };

  const agentBypass = isAgentBypassRequest(c);
  if (agentBypass) return { session, errorResponse: null };

  if (!session) {
    return { session: null, errorResponse: c.json({ error: "Authentication required." }, 401) };
  }
  const roleLower = (session.roleName || "").trim().toLowerCase();
  const isTech = isFieldScopedSession(session) || roleLower === "technician" || roleLower === "tech";
  if (isTech && !session.isSystemAdmin) {
    return {
      session: null,
      errorResponse: c.json(
        { error: "Technicians cannot view or manage third-party payer invoices or claim billing." },
        403,
      ),
    };
  }
  const isAdminOrDisp =
    session.isSystemAdmin ||
    roleLower === "admin" ||
    roleLower === "owner" ||
    roleLower === "dispatcher" ||
    session.effectivePermissions["action.jobs.assign_dispatch"] === true;

  if (!isAdminOrDisp) {
    return {
      session: null,
      errorResponse: c.json({ error: "Admin or Dispatcher permissions are required for payer billing." }, 403),
    };
  }
  return { session, errorResponse: null };
}

// ════════════════════════════════════════════════════════════════════
// 1. ADMIN PAYER PROFILES & MASTER TOGGLE (/api/settings/billing/payers*)
// ════════════════════════════════════════════════════════════════════

multiPayerBillingApp.get("/api/settings/billing/payers", async (c) => {
  const { errorResponse } = await requireAdminOrDispatcherForPayerOps(c);
  if (errorResponse) return errorResponse;

  await ensureMultiPayerSchema();
  const includeInactive = c.req.query("include_inactive") !== "false";
  const [warrantyBillingEnabled, payers] = await Promise.all([
    isWarrantyBillingEnabled(),
    listBillingPayers(includeInactive),
  ]);

  return c.json(
    {
      warranty_billing_enabled: warrantyBillingEnabled,
      payers,
    },
    200,
  );
});

const toggleHandler = async (c: Parameters<typeof checkPermission>[0]) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", { requireAdminRole: true });
  if (errorResponse) return errorResponse;

  const rawBody = await c.req.json().catch(() => null);
  const parsed = z.object({ warranty_billing_enabled: z.boolean() }).safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: "warranty_billing_enabled (boolean) is required." }, 400);
  }

  const enabled = await setWarrantyBillingEnabled(parsed.data.warranty_billing_enabled);
  return c.json({ ok: true, warranty_billing_enabled: enabled }, 200);
};

multiPayerBillingApp.patch("/api/settings/billing/payers/config", toggleHandler);
multiPayerBillingApp.put("/api/settings/billing/payers/config", toggleHandler);

multiPayerBillingApp.post("/api/settings/billing/payers/presets", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", { requireAdminRole: true });
  if (errorResponse) return errorResponse;

  const result = await seedStarterPayerPresets();
  return c.json(
    {
      ok: true,
      created_count: result.created.length,
      created: result.created,
      skipped: result.skipped,
      payers: result.payers,
    },
    201,
  );
});

multiPayerBillingApp.post("/api/settings/billing/payers", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", { requireAdminRole: true });
  if (errorResponse) return errorResponse;

  const rawBody = await c.req.json().catch(() => null);
  const parsed = CreatePayerSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid payer profile payload." }, 400);
  }

  const payer = await createBillingPayer(parsed.data);
  return c.json({ ok: true, payer }, 201);
});

const updatePayerHandler = async (c: Parameters<typeof checkPermission>[0]) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", { requireAdminRole: true });
  if (errorResponse) return errorResponse;

  const id = c.req.param("id") || "";
  if (!UUID_RE.test(id)) return c.json({ error: "Invalid payer id." }, 400);

  const rawBody = await c.req.json().catch(() => null);
  const parsed = UpdatePayerSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid payer update payload." }, 400);
  }

  const payer = await updateBillingPayer(id, parsed.data);
  if (!payer) return c.json({ error: "Billing payer not found." }, 404);
  return c.json({ ok: true, payer }, 200);
};

multiPayerBillingApp.put("/api/settings/billing/payers/:id", updatePayerHandler);
multiPayerBillingApp.patch("/api/settings/billing/payers/:id", updatePayerHandler);

multiPayerBillingApp.delete("/api/settings/billing/payers/:id", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", { requireAdminRole: true });
  if (errorResponse) return errorResponse;

  const id = c.req.param("id");
  if (!UUID_RE.test(id)) return c.json({ error: "Invalid payer id." }, 400);

  const res = await deleteOrDeactivateBillingPayer(id);
  if (!res) return c.json({ error: "Billing payer not found." }, 404);
  return c.json(res, 200);
});

// ════════════════════════════════════════════════════════════════════
// 2. JOB BILLING SUMMARY, CONFIG, DIAGNOSTIC SPLIT & PAYER AUTH
// ════════════════════════════════════════════════════════════════════

multiPayerBillingApp.get("/api/jobs/:id/billing/summary", async (c) => {
  const { errorResponse } = await requireAdminOrDispatcherForPayerOps(c);
  if (errorResponse) return errorResponse;

  const jobId = c.req.param("id");
  if (!UUID_RE.test(jobId)) return c.json({ error: "Invalid job id." }, 400);

  await ensureMultiPayerSchema();
  const job = await get<Record<string, unknown>>(
    `SELECT id, identifier, customer_id,
            COALESCE(billing_mode, 'cod') AS billing_mode,
            payer_id,
            COALESCE(warranty_claim_number, '') AS warranty_claim_number,
            COALESCE(approval_number, '') AS approval_number,
            COALESCE(diagnostic_total_fee, 0) AS diagnostic_total_fee,
            COALESCE(customer_copay_amount, 0) AS customer_copay_amount,
            COALESCE(payer_diagnostic_share, 0) AS payer_diagnostic_share
     FROM jobs WHERE id = ?`,
    [jobId],
  );
  if (!job) return c.json({ error: "Job not found." }, 404);

  const [enabled, payer, allInvoices, materials, rmaUnits, ws] = await Promise.all([
    isWarrantyBillingEnabled(),
    job.payer_id ? getBillingPayerById(String(job.payer_id)) : Promise.resolve(null),
    query<Record<string, unknown>>(
      `SELECT i.*, c.name AS customer_name
       FROM invoices i
       LEFT JOIN customers c ON c.id = i.customer_id
       WHERE i.job_id = ?
       ORDER BY i.created_at ASC, i.rowid ASC`,
      [jobId],
    ),
    query<Record<string, unknown>>(
      `SELECT jm.*, m.name AS material_name, COALESCE(m.part_number, '') AS part_number,
              COALESCE(m.retail_price, 0) AS material_retail_price,
              COALESCE(jm.part_billing_mode, 'customer_billable') AS part_billing_mode
       FROM job_materials jm
       LEFT JOIN materials m ON m.id = jm.material_id
       WHERE jm.job_id = ?
       ORDER BY jm.rowid ASC`,
      [jobId],
    ),
    query<Record<string, unknown>>(
      `SELECT id, unit_code, part_number, status, COALESCE(rma_reason, '') AS rma_reason,
              COALESCE(distributor_name, '') AS distributor_name,
              COALESCE(distributor_invoice_number, '') AS distributor_invoice_number,
              COALESCE(rma_credit_amount, 0) AS rma_credit_amount,
              COALESCE(rma_requested_at, '') AS rma_requested_at
       FROM part_units
       WHERE job_id = ?
         AND status IN ('rma_pending', 'rma_returned', 'rma_credited')
       ORDER BY updated_at DESC`,
      [jobId],
    ).catch(() => [] as Record<string, unknown>[]),
    getWorkspaceSettings(),
  ]);

  const customerInvoices = allInvoices.filter((inv) => String(inv.bill_to_type || "customer") !== "payer");
  const payerInvoices = allInvoices.filter((inv) => String(inv.bill_to_type || "customer") === "payer");
  const primaryPayerTotal = payerInvoices
    .filter((i) => i.status !== "cancelled")
    .reduce((sum, i) => sum + Number(i.total || 0), 0);

  const [splitDiagRow, laborAddonRow] = await Promise.all([
    get<{ found: number }>(
      `SELECT 1 AS found
       FROM invoice_lines il
       JOIN invoices i ON i.id = il.invoice_id
       WHERE i.job_id = ?
         AND i.bill_to_type = 'payer'
         AND i.status != 'cancelled'
         AND il.source_type = 'payer_diagnostic_share'
       LIMIT 1`,
      [jobId],
    ),
    get<{ found: number }>(
      `SELECT 1 AS found
       FROM invoice_lines il
       JOIN invoices i ON i.id = il.invoice_id
       WHERE i.job_id = ?
         AND COALESCE(i.bill_to_type, 'customer') = 'customer'
         AND i.status != 'cancelled'
         AND il.source_type = 'job_labor_addon'
       LIMIT 1`,
      [jobId],
    ),
  ]);

  return c.json(
    {
      warranty_billing_enabled: enabled,
      job_id: jobId,
      billing_mode: job.billing_mode,
      payer_id: job.payer_id,
      payer,
      warranty_claim_number: job.warranty_claim_number,
      approval_number: job.approval_number,
      diagnostic_total_fee: Number(job.diagnostic_total_fee || 0),
      customer_copay_amount: Number(job.customer_copay_amount || 0),
      payer_diagnostic_share: Number(job.payer_diagnostic_share || 0),
      has_split_diagnostic_line: Boolean(splitDiagRow?.found),
      labor_billing_mode: laborAddonRow?.found ? "customer_billable" : "covered",
      customer_invoices: customerInvoices,
      payer_invoices: payerInvoices,
      materials,
      rma_units: rmaUnits,
      estimated_contractor_tax_hint: computeContractorTaxHint(payer, primaryPayerTotal, ws.default_tax_rate),
    },
    200,
  );
});

multiPayerBillingApp.patch("/api/jobs/:id/billing/config", async (c) => {
  const { errorResponse } = await requireAdminOrDispatcherForPayerOps(c);
  if (errorResponse) return errorResponse;

  const jobId = c.req.param("id");
  if (!UUID_RE.test(jobId)) return c.json({ error: "Invalid job id." }, 400);

  const rawBody = await c.req.json().catch(() => null);
  const parsed = z
    .object({
      billing_mode: JobBillingModeEnum.optional(),
      payer_id: z.string().uuid().nullable().optional(),
      warranty_claim_number: z.string().trim().max(120).optional(),
      approval_number: z.string().trim().max(120).optional(),
      diagnostic_total_fee: z.number().min(0).max(10000).optional(),
    })
    .safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid billing config." }, 400);
  }

  await ensureMultiPayerSchema();
  const enabled = await isWarrantyBillingEnabled();
  const b = parsed.data;
  if (!enabled && ((b.billing_mode && b.billing_mode !== "cod") || b.payer_id)) {
    return c.json(
      { error: "Warranty & third-party payer billing is disabled in workspace settings." },
      409,
    );
  }

  const job = await get<{ id: string; billing_mode: string; payer_id: string | null }>(
    "SELECT id, COALESCE(billing_mode, 'cod') AS billing_mode, payer_id FROM jobs WHERE id = ?",
    [jobId],
  );
  if (!job) return c.json({ error: "Job not found." }, 404);

  let nextPayerId = b.payer_id !== undefined ? b.payer_id : job.payer_id;
  let nextMode: JobBillingMode = (b.billing_mode || job.billing_mode || "cod") as JobBillingMode;
  let payer = nextPayerId ? await getBillingPayerById(nextPayerId) : null;
  if (nextPayerId && !payer) {
    return c.json({ error: "Selected billing payer not found." }, 404);
  }
  if (payer && !b.billing_mode && nextMode === "cod") {
    nextMode = mapPayerTypeToJobBillingMode(payer.payer_type);
  }
  if (nextMode === "cod" && b.payer_id === undefined) {
    nextPayerId = null;
    payer = null;
  }

  const diagFee =
    b.diagnostic_total_fee !== undefined
      ? b.diagnostic_total_fee
      : payer && b.payer_id
        ? payer.default_diagnostic_fee
        : undefined;

  await run(
    `UPDATE jobs
     SET billing_mode = ?,
         payer_id = ?,
         warranty_claim_number = COALESCE(?, warranty_claim_number),
         approval_number = COALESCE(?, approval_number),
         diagnostic_total_fee = COALESCE(?, diagnostic_total_fee),
         updated_at = datetime('now')
     WHERE id = ?`,
    [
      nextMode,
      nextPayerId,
      b.warranty_claim_number ?? null,
      b.approval_number ?? null,
      diagFee ?? null,
      jobId,
    ],
  );

  // Sync Warranty # and Approval # down to any non-cancelled draft payer invoice
  if (b.warranty_claim_number !== undefined || b.approval_number !== undefined) {
    await run(
      `UPDATE invoices
       SET claim_number = COALESCE(?, claim_number),
           auth_number = COALESCE(?, auth_number),
           updated_at = datetime('now')
       WHERE job_id = ? AND bill_to_type = 'payer' AND status != 'cancelled'`,
      [b.warranty_claim_number ?? null, b.approval_number ?? null, jobId],
    );
  }

  if (payer && payer.auto_apply_tags.length > 0) {
    const actor = await getActorAttribution(c);
    await ensureAndAttachJobTags(jobId, payer.auto_apply_tags, actor.actorName || "Staff");
  }

  void emitRealtimeEvent({ type: "ticket.updated", id: jobId });
  const updated = await get<Record<string, unknown>>(
    `SELECT id, billing_mode, payer_id, warranty_claim_number, approval_number,
            diagnostic_total_fee, customer_copay_amount, payer_diagnostic_share
     FROM jobs WHERE id = ?`,
    [jobId],
  );
  return c.json({ ok: true, job: updated, payer }, 200);
});

multiPayerBillingApp.post("/api/jobs/:id/billing/diagnostic-split", async (c) => {
  const { errorResponse } = await requireAdminOrDispatcherForPayerOps(c);
  if (errorResponse) return errorResponse;

  const jobId = c.req.param("id");
  if (!UUID_RE.test(jobId)) return c.json({ error: "Invalid job id." }, 400);

  const rawBody = await c.req.json().catch(() => null);
  const parsed = z
    .object({
      diagnostic_total_fee: z.number().min(0).max(10000).optional(),
      customer_copay_amount: z.number().min(0).max(10000),
      payer_id: z.string().uuid().optional(),
      warranty_claim_number: z.string().trim().max(120).optional(),
      approval_number: z.string().trim().max(120).optional(),
    })
    .safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid diagnostic split payload." }, 400);
  }

  const actor = await getActorAttribution(c);
  const result = await runDiagnosticSplitForJob({
    jobId,
    diagnosticTotalFee: parsed.data.diagnostic_total_fee,
    customerCopayAmount: parsed.data.customer_copay_amount,
    payerId: parsed.data.payer_id,
    warrantyClaimNumber: parsed.data.warranty_claim_number,
    approvalNumber: parsed.data.approval_number,
    actorName: actor.actorName || actor.username || "Staff",
  });

  if ("error" in result) {
    return c.json({ error: result.error }, result.status);
  }
  return c.json(result, 200);
});

multiPayerBillingApp.post("/api/jobs/:id/billing/payer-auth", async (c) => {
  const { errorResponse } = await requireAdminOrDispatcherForPayerOps(c);
  if (errorResponse) return errorResponse;

  const jobId = c.req.param("id");
  if (!UUID_RE.test(jobId)) return c.json({ error: "Invalid job id." }, 400);

  const rawBody = await c.req.json().catch(() => null);
  const parsed = z
    .object({
      action: z.enum(["submit", "approve_full", "approve_partial", "submit_claim", "convert_to_cod"]),
      payer_invoice_id: z.string().uuid().optional(),
      covered_total: z.number().min(0).max(1_000_000).optional(),
      approved_payout_amount: z.number().min(0).max(1_000_000).optional(),
      auth_number: z.string().trim().max(120).nullable().optional(),
      approval_number: z.string().trim().max(120).nullable().optional(),
      claim_number: z.string().trim().max(120).nullable().optional(),
      warranty_claim_number: z.string().trim().max(120).nullable().optional(),
      claim_notes: z.string().trim().max(2000).nullable().optional(),
      submitted_estimate_total: z.number().min(0).optional(),
      cod_repair_total: z.number().min(0).optional(),
      bill_overcap_to_customer: z.boolean().optional(),
      apply_copay_credit: z.boolean().optional(),
      credit_paid_copay: z.boolean().optional(),
    })
    .safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid payer authorization payload." }, 400);
  }

  const b = parsed.data;
  const actor = await getActorAttribution(c);
  const resolvedCoveredTotal =
    b.covered_total !== undefined
      ? b.covered_total
      : b.cod_repair_total !== undefined
        ? b.cod_repair_total
        : b.submitted_estimate_total;
  const result = await runPayerAuthTransition({
    jobId,
    action: b.action,
    payerInvoiceId: b.payer_invoice_id ?? null,
    coveredTotal: resolvedCoveredTotal,
    approvedPayoutAmount: b.approved_payout_amount,
    authNumber: b.auth_number !== undefined ? b.auth_number : b.approval_number,
    claimNumber: b.claim_number !== undefined ? b.claim_number : b.warranty_claim_number,
    claimNotes: b.claim_notes,
    billOvercapToCustomer: b.bill_overcap_to_customer ?? (b.action === "approve_partial"),
    applyCopayCredit: b.apply_copay_credit ?? b.credit_paid_copay ?? false,
    actorName: actor.actorName || actor.username || "Staff",
  });

  if ("error" in result) {
    return c.json({ error: result.error }, result.status);
  }
  return c.json(result, 200);
});

// ════════════════════════════════════════════════════════════════════
// 3. LINE-ITEM PART BILLING MODE TOGGLE
// ════════════════════════════════════════════════════════════════════

multiPayerBillingApp.patch("/api/jobs/:id/materials/:materialLogId/billing-mode", async (c) => {
  const jobId = c.req.param("id");
  const materialLogId = c.req.param("materialLogId");
  if (!UUID_RE.test(jobId) || !UUID_RE.test(materialLogId)) {
    return c.json({ error: "Invalid job or material log id." }, 400);
  }

  const agentBypass = isAgentBypassRequest(c);
  const session = await getSessionFromContext(c);
  if (!agentBypass && !session) {
    return c.json({ error: "Authentication required." }, 401);
  }

  const roleLower = (session?.roleName || "").trim().toLowerCase();
  const isAdminOrDisp =
    agentBypass ||
    Boolean(session?.isSystemAdmin) ||
    roleLower === "admin" ||
    roleLower === "owner" ||
    roleLower === "dispatcher" ||
    session?.effectivePermissions["action.jobs.assign_dispatch"] === true;
  const isFieldTech =
    !isAdminOrDisp &&
    Boolean(session) &&
    (isFieldScopedSession(session!) || roleLower === "technician" || roleLower === "tech");

  if (!isAdminOrDisp && !isFieldTech) {
    return c.json({ error: "Insufficient permissions to update part billing mode." }, 403);
  }

  const rawBody = await c.req.json().catch(() => null);
  const parsed = z
    .object({
      part_billing_mode: PartBillingModeEnum,
      unit_price: z.number().min(0).optional(),
    })
    .safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid part_billing_mode." }, 400);
  }

  await ensureMultiPayerSchema();
  const nextMode: PartBillingMode = parsed.data.part_billing_mode;
  const enabled = await isWarrantyBillingEnabled();
  if (!enabled && (isFieldTech || nextMode !== "customer_billable")) {
    return c.json(
      { error: "Warranty & third-party payer billing is disabled in workspace settings." },
      409,
    );
  }

  const job = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    technician_id: string | null;
    billing_mode: string;
    payer_id: string | null;
    warranty_claim_number: string;
    approval_number: string;
  }>(
    `SELECT id, identifier, customer_id, technician_id, COALESCE(billing_mode, 'cod') AS billing_mode,
            payer_id, COALESCE(warranty_claim_number, '') AS warranty_claim_number,
            COALESCE(approval_number, '') AS approval_number
     FROM jobs WHERE id = ?`,
    [jobId],
  );
  if (!job) return c.json({ error: "Job not found." }, 404);

  if (isFieldTech) {
    const techId = session?.technicianId || null;
    const isLeadAssigned = Boolean(techId && job.technician_id && job.technician_id === techId);
    const helperAssigned = techId
      ? Boolean(
          await get<{ technician_id: string }>(
            "SELECT technician_id FROM job_helpers WHERE job_id = ? AND technician_id = ?",
            [job.id, techId],
          ).catch(() => undefined),
        )
      : false;
    if (!isLeadAssigned && !helperAssigned) {
      return c.json(
        { error: "Technicians can only toggle add-on billing on jobs assigned to them." },
        403,
      );
    }
    const defaultCoveredMode = defaultPartBillingModeForJob(job.billing_mode);
    if (nextMode !== "customer_billable" && nextMode !== defaultCoveredMode) {
      return c.json(
        { error: "Technicians can only toggle between Bill to Customer and the job's default covered billing mode." },
        403,
      );
    }
  }

  const jm = await get<{
    id: string;
    job_id: string;
    material_id: string;
    quantity: number;
    unit_cost: number;
    retail_price_snapshot: number;
    part_unit_id: string | null;
    material_name: string;
    material_retail: number;
    material_cost: number;
  }>(
    `SELECT jm.id, jm.job_id, jm.material_id, jm.quantity, COALESCE(jm.unit_cost, 0) AS unit_cost,
            COALESCE(jm.retail_price_snapshot, 0) AS retail_price_snapshot, jm.part_unit_id,
            COALESCE(m.name, 'Used Part') AS material_name,
            COALESCE(m.retail_price, 0) AS material_retail,
            COALESCE(m.unit_cost, 0) AS material_cost
     FROM job_materials jm
     LEFT JOIN materials m ON m.id = jm.material_id
     WHERE jm.id = ? AND jm.job_id = ?`,
    [materialLogId, jobId],
  );
  if (!jm) return c.json({ error: "Job material line not found." }, 404);

  const payer = job.payer_id ? await getBillingPayerById(job.payer_id) : null;
  const ws = await getWorkspaceSettings();
  const dueDate = new Date(Date.now() + ws.default_payment_terms_days * 86400000).toISOString().split("T")[0];
  const qty = Math.max(0.01, Number(jm.quantity || 1));
  const unitCost = Number(jm.unit_cost || jm.material_cost || 0);
  const requestedUnitPrice = isFieldTech ? undefined : parsed.data.unit_price;
  const retailPrice =
    requestedUnitPrice !== undefined
      ? requestedUnitPrice
      : Number(jm.retail_price_snapshot || jm.material_retail || unitCost);

  const txOut = runInTransactionSync((db) => {
    db.prepare("UPDATE job_materials SET part_billing_mode = ? WHERE id = ?").run(nextMode, jm.id);

    // Remove this part log from any existing DRAFT invoices (both customer & payer) before re-routing
    const draftLines = db
      .prepare(
        `SELECT il.id, il.invoice_id
         FROM invoice_lines il
         JOIN invoices i ON i.id = il.invoice_id
         WHERE i.job_id = ? AND i.status = 'draft' AND il.source_part_log_id = ?`,
      )
      .all(job.id, jm.id) as Array<{ id: string; invoice_id: string }>;

    const touchedInvoiceIds = new Set<string>();
    for (const dl of draftLines) {
      db.prepare("DELETE FROM invoice_lines WHERE id = ?").run(dl.id);
      touchedInvoiceIds.add(dl.invoice_id);
    }

    let routedInvoiceId: string | null = null;

    if (nextMode === "customer_billable") {
      // Find open customer draft, or spawn a NEW Visit 2 customer draft invoice (never mutating paid Visit 1 copay!)
      const openCustDraft = db
        .prepare(
          `SELECT id FROM invoices
           WHERE job_id = ? AND COALESCE(bill_to_type, 'customer') = 'customer' AND status = 'draft'
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(job.id) as { id: string } | undefined;

      if (openCustDraft) {
        routedInvoiceId = openCustDraft.id;
      } else {
        const ident = nextPaddedInvoiceIdentifierSync(db);
        const created = db
          .prepare(
            `INSERT INTO invoices (
               identifier, customer_id, job_id, bill_to_type, payer_id,
               status, subtotal, tax_rate, tax_amount, total, notes, due_date
             ) VALUES (?, ?, ?, 'customer', NULL, 'draft', 0, ?, 0, 0, ?, ?)
             RETURNING id`,
          )
          .get(
            ident,
            job.customer_id,
            job.id,
            ws.default_tax_rate,
            `Customer Add-On / Retail Parts — ${job.identifier}`,
            dueDate,
          ) as { id: string };
        routedInvoiceId = created.id;
      }

      const lineTotal = Math.round(qty * retailPrice * 100) / 100;
      db.prepare(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total, source_type, source_part_id, source_part_log_id, is_locked_used_part, is_taxable, bill_to)
         VALUES (?, ?, ?, ?, ?, 'used_part', ?, ?, 1, ?, 'customer')`,
      ).run(
        routedInvoiceId,
        jm.material_name,
        qty,
        retailPrice,
        lineTotal,
        jm.material_id,
        jm.id,
        ws.tax_parts_default ? 1 : 0,
      );
      touchedInvoiceIds.add(routedInvoiceId);
    } else if (nextMode === "payer_billable") {
      if (!payer) {
        return { error: "Link a billing payer profile to this job before routing parts to payer_billable.", status: 400 as const };
      }
      const payerTaxRate = resolvePayerInvoiceTaxRate(payer, ws.default_tax_rate);
      const payerPrice =
        requestedUnitPrice !== undefined
          ? requestedUnitPrice
          : computePayerPartUnitPrice(payer, unitCost, retailPrice);

      const openPayerDraft = db
        .prepare(
          `SELECT id FROM invoices
           WHERE job_id = ? AND bill_to_type = 'payer' AND status = 'draft'
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(job.id) as { id: string } | undefined;

      if (openPayerDraft) {
        routedInvoiceId = openPayerDraft.id;
      } else {
        const ident = nextPaddedInvoiceIdentifierSync(db);
        const created = db
          .prepare(
            `INSERT INTO invoices (
               identifier, customer_id, job_id, bill_to_type, payer_id,
               claim_number, auth_number, auth_status,
               status, subtotal, tax_rate, tax_amount, total, notes, due_date
             ) VALUES (?, ?, ?, 'payer', ?, ?, ?, 'pending_estimate', 'draft', 0, ?, 0, 0, ?, ?)
             RETURNING id`,
          )
          .get(
            ident,
            payer.linked_customer_id,
            job.id,
            payer.id,
            job.warranty_claim_number,
            job.approval_number,
            payerTaxRate,
            `Payer Claim Draft (${payer.name}) — ${job.identifier}`,
            dueDate,
          ) as { id: string };
        routedInvoiceId = created.id;
      }

      const lineTotal = Math.round(qty * payerPrice * 100) / 100;
      db.prepare(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total, source_type, source_part_id, source_part_log_id, is_locked_used_part, is_taxable, bill_to)
         VALUES (?, ?, ?, ?, ?, 'used_part', ?, ?, 1, ?, 'payer')`,
      ).run(
        routedInvoiceId,
        jm.material_name,
        qty,
        payerPrice,
        lineTotal,
        jm.material_id,
        jm.id,
        payerTaxRate > 0 ? 1 : 0,
      );
      touchedInvoiceIds.add(routedInvoiceId);
    }

    for (const invId of touchedInvoiceIds) {
      recalculateInvoiceTotalsSync(db, invId);
    }

    const routedInvoice = routedInvoiceId
      ? (db.prepare("SELECT * FROM invoices WHERE id = ?").get(routedInvoiceId) as Record<string, unknown>)
      : null;
    const routedLines = routedInvoiceId
      ? (db.prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY rowid ASC").all(routedInvoiceId) as Record<string, unknown>[])
      : [];

    return {
      ok: true as const,
      routed_invoice: routedInvoice ? { ...routedInvoice, lines: routedLines } : null,
    };
  });

  if ("error" in txOut) {
    return c.json({ error: txOut.error }, txOut.status);
  }

  let autoRma: Awaited<ReturnType<typeof maybeStageOemAutoRmaForPartUnit>> | null = null;
  if (nextMode === "distributor_rma" && jm.part_unit_id) {
    const actor = await getActorAttribution(c);
    autoRma = await maybeStageOemAutoRmaForPartUnit({
      partUnitId: jm.part_unit_id,
      jobId: job.id,
      partBillingMode: "distributor_rma",
      actorName: actor.actorName || "Staff",
    });
  }

  void emitRealtimeEvent({ type: "ticket.updated", id: job.id });
  if (isFieldTech) {
    // Strictly strip all payer invoice totals, claim figures, and wholesale costs from tech responses
    return c.json(
      {
        ok: true,
        job_material_id: jm.id,
        part_billing_mode: nextMode,
      },
      200,
    );
  }
  return c.json(
    {
      ok: true,
      job_material_id: jm.id,
      part_billing_mode: nextMode,
      routed_invoice: txOut.routed_invoice,
      auto_rma: autoRma,
    },
    200,
  );
});

// ════════════════════════════════════════════════════════════════════
// 4. LINE-ITEM LABOR / SERVICE ADD-ON BILLING MODE TOGGLE
// ════════════════════════════════════════════════════════════════════

multiPayerBillingApp.patch("/api/jobs/:id/labor-billing-mode", async (c) => {
  const jobId = c.req.param("id");
  if (!UUID_RE.test(jobId)) return c.json({ error: "Invalid job id." }, 400);

  const agentBypass = isAgentBypassRequest(c);
  const session = await getSessionFromContext(c);
  if (!agentBypass && !session) {
    return c.json({ error: "Authentication required." }, 401);
  }

  const roleLower = (session?.roleName || "").trim().toLowerCase();
  const isAdminOrDisp =
    agentBypass ||
    Boolean(session?.isSystemAdmin) ||
    roleLower === "admin" ||
    roleLower === "owner" ||
    roleLower === "dispatcher" ||
    session?.effectivePermissions["action.jobs.assign_dispatch"] === true;
  const isFieldTech =
    !isAdminOrDisp &&
    Boolean(session) &&
    (isFieldScopedSession(session!) || roleLower === "technician" || roleLower === "tech");

  if (!isAdminOrDisp && !isFieldTech) {
    return c.json({ error: "Insufficient permissions to update labor billing mode." }, 403);
  }

  const rawBody = await c.req.json().catch(() => null);
  const parsed = z
    .object({
      billing_mode: z.enum(["customer_billable", "covered"]),
      description: z.string().trim().max(240).optional(),
      amount: z.number().min(0).max(1_000_000).optional(),
    })
    .safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid labor billing mode." }, 400);
  }

  await ensureMultiPayerSchema();
  const enabled = await isWarrantyBillingEnabled();
  if (!enabled) {
    return c.json(
      { error: "Warranty & third-party payer billing is disabled in workspace settings." },
      409,
    );
  }

  const job = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    technician_id: string | null;
    billing_mode: string;
    price: number;
    service_type_name: string | null;
  }>(
    `SELECT j.id, j.identifier, j.customer_id, j.technician_id,
            COALESCE(j.billing_mode, 'cod') AS billing_mode,
            COALESCE(j.price, 0) AS price,
            st.name AS service_type_name
     FROM jobs j
     LEFT JOIN service_types st ON st.id = j.service_type_id
     WHERE j.id = ?`,
    [jobId],
  );
  if (!job) return c.json({ error: "Job not found." }, 404);

  if (isFieldTech) {
    const techId = session?.technicianId || null;
    const isLeadAssigned = Boolean(techId && job.technician_id && job.technician_id === techId);
    const helperAssigned = techId
      ? Boolean(
          await get<{ technician_id: string }>(
            "SELECT technician_id FROM job_helpers WHERE job_id = ? AND technician_id = ?",
            [job.id, techId],
          ).catch(() => undefined),
        )
      : false;
    if (!isLeadAssigned && !helperAssigned) {
      return c.json(
        { error: "Technicians can only toggle add-on billing on jobs assigned to them." },
        403,
      );
    }
  }

  const nextMode = parsed.data.billing_mode;
  const ws = await getWorkspaceSettings();
  const dueDate = new Date(Date.now() + ws.default_payment_terms_days * 86400000).toISOString().split("T")[0];
  const laborDesc = parsed.data.description || `${job.service_type_name || "Service Labor"} (Customer Add-On)`;
  const laborAmount =
    !isFieldTech && parsed.data.amount !== undefined
      ? Math.round(parsed.data.amount * 100) / 100
      : Math.round(Number(job.price || 0) * 100) / 100;

  const txOut = runInTransactionSync((db) => {
    const existingDraftLines = db
      .prepare(
        `SELECT il.id, il.invoice_id
         FROM invoice_lines il
         JOIN invoices i ON i.id = il.invoice_id
         WHERE i.job_id = ? AND COALESCE(i.bill_to_type, 'customer') = 'customer'
           AND i.status = 'draft' AND il.source_type = 'job_labor_addon'`,
      )
      .all(job.id) as Array<{ id: string; invoice_id: string }>;

    const touchedInvoiceIds = new Set<string>();
    for (const dl of existingDraftLines) {
      db.prepare("DELETE FROM invoice_lines WHERE id = ?").run(dl.id);
      touchedInvoiceIds.add(dl.invoice_id);
    }

    let routedInvoiceId: string | null = null;
    if (nextMode === "customer_billable") {
      const openCustDraft = db
        .prepare(
          `SELECT id FROM invoices
           WHERE job_id = ? AND COALESCE(bill_to_type, 'customer') = 'customer' AND status = 'draft'
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(job.id) as { id: string } | undefined;

      if (openCustDraft) {
        routedInvoiceId = openCustDraft.id;
      } else {
        const ident = nextPaddedInvoiceIdentifierSync(db);
        const created = db
          .prepare(
            `INSERT INTO invoices (
               identifier, customer_id, job_id, bill_to_type, payer_id,
               status, subtotal, tax_rate, tax_amount, total, notes, due_date
             ) VALUES (?, ?, ?, 'customer', NULL, 'draft', 0, ?, 0, 0, ?, ?)
             RETURNING id`,
          )
          .get(
            ident,
            job.customer_id,
            job.id,
            ws.default_tax_rate,
            `Customer Add-On / Labor — ${job.identifier}`,
            dueDate,
          ) as { id: string };
        routedInvoiceId = created.id;
      }

      db.prepare(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total, source_type, is_taxable, bill_to)
         VALUES (?, ?, 1, ?, ?, 'job_labor_addon', ?, 'customer')`,
      ).run(routedInvoiceId, laborDesc, laborAmount, laborAmount, ws.tax_labor_default ? 1 : 0);
      touchedInvoiceIds.add(routedInvoiceId);
    }

    for (const invId of touchedInvoiceIds) {
      recalculateInvoiceTotalsSync(db, invId);
    }

    const routedInvoice = routedInvoiceId
      ? (db.prepare("SELECT * FROM invoices WHERE id = ?").get(routedInvoiceId) as Record<string, unknown>)
      : null;
    return { routed_invoice: routedInvoice };
  });

  void emitRealtimeEvent({ type: "ticket.updated", id: job.id });
  if (isFieldTech) {
    return c.json({ ok: true, job_id: job.id, labor_billing_mode: nextMode }, 200);
  }
  return c.json(
    {
      ok: true,
      job_id: job.id,
      labor_billing_mode: nextMode,
      routed_invoice: txOut.routed_invoice,
    },
    200,
  );
});
