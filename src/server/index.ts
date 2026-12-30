import { randomUUID } from "node:crypto";
import { createApp, createRoute, z } from "./app-factory.js";
import type { DBEnv } from "./db.js";
import { query, get, getRawDatabase, run, runInTransactionSync } from "./db.js";
import { getPublicRuntimeConfig, getRuntimeConfig } from "./config.js";
import {
  detectFreshDatabaseForProvisioning,
  ensureFirstBootProvisioning,
} from "./lib/first-boot-provision.js";
import { equipmentApp } from "./equipment.js";
import { fsmExtensionsApp, ensureFsmMigrations } from "./fsm-extensions.js";
import {
  ensureSuiteMigrations,
  emitWebhookEvent,
  deductTechnicianVanStock,
  getWorkspaceSettings,
  resolveAuthSession,
  seedJobChecklistFromServiceType,
  sweepOverdueInvoices,
  getInvoicePaymentSummary,
} from "./fsm-auth-webhooks.js";
import { fsmSuiteApp, generateDueRecurringJobs, getOrCreatePortalToken } from "./fsm-suite.js";
import {
  buildJobFieldDiffs,
  ensureIntakeAuditSchema,
  fsmIntakeAuditApp,
  listJobEditHistory,
  recordJobAudit,
  resolveActorFromContext,
} from "./fsm-intake-audit.js";
import {
  ensurePartsBoxesSchema,
  fsmPartsBoxesApp,
  getUnconfirmedBoxQuantitiesMap,
  listPartsBoxesForJob,
  nextPartCode,
} from "./fsm-parts-boxes.js";
import {
  ensurePartUnitsSchema,
  fsmPartUnitsApp,
  getPartUnitSummaryMap,
  mintPartUnits,
} from "./fsm-part-units.js";
import { ensureAiSchema } from "./lib/ai-provider.js";
import { fsmAiIngestionApp, linkAttachmentToRecord } from "./fsm-ai-ingestion.js";
import { ensureAuthRbacSchema } from "./lib/auth-store.js";
import { ticketPaymentsApp } from "./routes/ticket-payments.js";
import { stripeConnectTerminalApp } from "./routes/stripe-connect-terminal.js";
import { billingPipelineApp, loadEnrichedInvoiceDetail } from "./routes/billing-pipeline.js";
import { serviceReportsApp } from "./routes/service-reports.js";
import { ensureServiceReportSchema, markServiceReportUpdatedIfPublished } from "./lib/service-report-pdf.js";
import { ensureTicketPaymentsSchema, recalculateTicketPaymentState } from "./lib/ticket-payments-ledger.js";
import {
  ensureBillingPipelineSchema,
  getAlreadyBilledPartRefsSync,
  inspectInvoiceSafetyGuards,
  nextPaddedInvoiceIdentifier,
  recalculateInvoiceTotals,
  syncUsedPartToDraftInvoice,
  unsyncUsedPartFromInvoice,
} from "./lib/billing-pipeline.js";
import {
  canViewWholesaleCosts,
  checkPermission,
  globalApiAuthMiddleware,
  idempotentMutationMiddleware,
  redactWholesaleFields,
  sensitiveNoStoreCacheMiddleware,
} from "./middleware/permissions.js";
import {
  applyDispatchNotesVisibility,
  applyDispatchNotesVisibilityList,
  canAccessDispatchNotes,
  ensureDispatchNotesSchema,
  filterEditHistoryForDispatchNotes,
} from "./lib/dispatch-notes.js";
import { fsmAdminUsersApp } from "./fsm-admin-users.js";
import {
  assertFieldEditPermissions,
  assignTagIdsToEntity,
  buildEntityTagFilterSql,
  ensureCustomizationSchema,
  fsmCustomizationApp,
  getEntityTags,
  getEntityTagsMap,
  validateAndPrepareEntityCustomFields,
} from "./fsm-customization.js";
import { parseCustomFieldsJson } from "../shared/field-rules.js";
import { isFieldScopedSession } from "../shared/permissions.js";
import { ensureCommsSchema, fsmCommsApp, triggerCustomerNotification } from "./fsm-comms.js";
import { dispatchLifecycleNotification } from "./lib/notifications.js";
import { isTimestampNewer, mergeStaleOfflineNote } from "./lib/offline-conflict.js";
import {
  ensureInventoryPricingSchema,
  normalizePricingMode,
  resolveMaterialPricingOnCreate,
  resolveMaterialPricingOnUpdate,
  sanitizeNullablePositivePrice,
} from "./lib/inventory-pricing.js";
import {
  ensureJobTemplatesSchema,
  enrichJobsWithOperationalSignals,
  fsmTemplatesApp,
  seedJobChecklistFromTemplate,
} from "./fsm-templates-sla.js";
import {
  attachHelpersToJobs,
  ensureOpsUpgradeSchema,
  fsmOpsUpgradeApp,
  getJobHelpersMap,
  setJobHelperTechnicians,
} from "./fsm-ops-upgrade.js";
import { fsmBrandingApp } from "./fsm-branding.js";
import { ensureLiveGpsSchema, fsmLiveGpsApp } from "./fsm-live-gps.js";
import { bridgeApp, ensureBridgeSchema } from "./routes/bridge.js";
import {
  ensureReviewSchema,
  resolveRequestPublicOrigin,
  reviewsApp,
  scheduleReviewRequestForInvoice,
  scheduleReviewRequestForWorkOrder,
} from "./routes/reviews.js";
import { accountingApp } from "./routes/accounting.js";
import {
  ensureAccountingSchema,
  triggerCustomerSync,
  triggerPaidInvoiceSync,
  triggerPayerInvoiceSync,
} from "./services/bigcapitalSync.js";
import { ensureMobileSchema, mobileApp } from "./routes/mobile.js";
import { emitRealtimeEvent, ensureRealtimeSchema, realtimeEventsApp } from "./lib/realtime-bus.js";
import {
  closeOpenTicketTimers,
  ensureOpenTicketTimerStart,
  ensureTicketWorkflowSchema,
  loadNormalizedTicketTimerLogs,
  mapLegacyStatusToDefaultKey,
  resolveStatusByIdOrKey,
  ticketWorkflowsApp,
} from "./routes/ticket-workflows.js";
import { partsQueueUpgradeApp } from "./routes/parts-queue-upgrade.js";
import { partsAutomationApp } from "./routes/parts-automation.js";
import { ensureInAppNotificationsSchema, inAppNotificationsApp } from "./routes/in-app-notifications.js";
import {
  applyAutoTriggerPayerForJob,
  defaultPartBillingModeForJob,
  ensureMultiPayerSchema,
  extractDispatchSourceFromInput,
  extractLegacyWarrantyAndApprovalFromCustomFields,
  type JobBillingMode,
} from "./lib/multi-payer-billing.js";
import { multiPayerBillingApp } from "./routes/multi-payer-billing.js";
import { canViewPartCost, findUnauthorizedCostWriteFields } from "./middleware/permissions.js";

type Env = { Bindings: DBEnv };

const app = createApp<Env>({
  title: "Rikin",
  version: "1.0.0",
  description:
    "Field service scheduling and business management with customers, technicians, service types, and job tracking.",
  offline: {
    version: "v4",
    routes: [
      "/api/schedule",
      "/api/dispatch",
      "/api/jobs",
      "/api/jobs/:id",
      "/api/jobs/:id/photos",
      "/api/tickets/:id",
      "/api/ticket-statuses",
      "/api/materials",
      "/api/pricebook",
      "/api/quotes",
      "/api/parts-boxes",
      "/api/part-units",
      "/api/technicians/all",
      "/api/quick-notes",
      "/api/timesheets",
      "/api/stats",
      "/api/customization/bootstrap",
    ],
  },
});

let startupSchemaDbRef: unknown = null;
app.use("*", async (c, next) => {
  const cfg = getRuntimeConfig();
  const currentDb = getRawDatabase();
  if (startupSchemaDbRef !== currentDb) {
    const column = await get<{ type: string }>("SELECT type FROM pragma_table_info('customers') WHERE name = 'id'");
    if (column?.type !== "TEXT") {
      return c.json(
        {
          error:
            "Database upgrade required: back up the database and apply the UUID migration before using this version.",
        },
        503,
      );
    }
    await ensureFsmMigrations();
    await ensureSeeded();
    await ensureSuiteMigrations();
    await ensureIntakeAuditSchema();
    await ensurePartsBoxesSchema();
    await ensurePartUnitsSchema();
    await ensureAiSchema();
    const wasFreshBeforeAuthSeed = await detectFreshDatabaseForProvisioning();
    await ensureAuthRbacSchema();
    await ensureCustomizationSchema();
    await ensureCommsSchema();
    await ensureJobTemplatesSchema();
    await ensureOpsUpgradeSchema();
    await ensureLiveGpsSchema();
    await ensureBridgeSchema();
    await ensureReviewSchema();
    await ensureFirstBootProvisioning(wasFreshBeforeAuthSeed);
    await ensureAccountingSchema();
    await ensureMobileSchema();
    await ensureRealtimeSchema();
    await ensureTicketWorkflowSchema();
    await ensureBillingPipelineSchema();
    await ensureTicketPaymentsSchema();
    await ensureInAppNotificationsSchema();
    await ensureMultiPayerSchema();
    startupSchemaDbRef = currentDb;
  }

  // Opt-in CORS allow-list: stays completely inactive when CORS_ALLOWED_ORIGINS is unset
  // so existing Service Elite, Rikin Field WebView, and extension bridge requests are unchanged.
  if (cfg.corsAllowedOrigins.length > 0 && c.req.path.startsWith("/api/")) {
    const reqOrigin = (c.req.header("origin") || "").trim().replace(/\/+$/, "");
    if (reqOrigin && cfg.corsAllowedOrigins.includes(reqOrigin)) {
      c.header("Access-Control-Allow-Origin", reqOrigin);
      c.header("Vary", "Origin");
      c.header("Access-Control-Allow-Credentials", "true");
      c.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      c.header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Idempotency-Key");
      c.header("Access-Control-Expose-Headers", "X-Admin-Unlocked-Until");
      if (c.req.method.toUpperCase() === "OPTIONS") {
        return c.body(null, 204);
      }
    }
  }

  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  c.header("Permissions-Policy", "camera=(self), microphone=(self), geolocation=(self), fullscreen=(self)");
  await next();
});

app.get("/api/health", async (c) => {
  try {
    await get<{ ok: number }>("SELECT 1 AS ok");
    return c.json({
      ok: true,
      status: "healthy",
      db: "connected",
      uptime_sec: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return c.json(
      {
        ok: false,
        status: "unhealthy",
        db: "error",
        error: err instanceof Error ? err.message : "Database unavailable",
      },
      503,
    );
  }
});

app.use("/api/*", sensitiveNoStoreCacheMiddleware);
app.use("/api/*", globalApiAuthMiddleware);
app.use("/api/*", idempotentMutationMiddleware);

app.get("/api/runtime-config", (c) => {
  return c.json(getPublicRuntimeConfig(), 200);
});

app.route("/", realtimeEventsApp);
app.route("/", ticketWorkflowsApp);
app.route("/", ticketPaymentsApp);
app.route("/", stripeConnectTerminalApp);
app.route("/", billingPipelineApp);
app.route("/", serviceReportsApp);
app.route("/", partsQueueUpgradeApp);
app.route("/", partsAutomationApp);
app.route("/", inAppNotificationsApp);
app.route("/", multiPayerBillingApp);
app.route("/", fsmAdminUsersApp);
app.route("/", fsmCustomizationApp);
app.route("/", fsmCommsApp);
app.route("/", fsmTemplatesApp);
app.route("/", fsmOpsUpgradeApp);
app.route("/", equipmentApp);
app.route("/", fsmExtensionsApp);
app.route("/", fsmSuiteApp);
app.route("/", fsmIntakeAuditApp);
app.route("/", fsmPartsBoxesApp);
app.route("/", fsmPartUnitsApp);
app.route("/", fsmAiIngestionApp);
app.route("/", fsmBrandingApp);
app.route("/", fsmLiveGpsApp);
app.route("/", bridgeApp);
app.route("/", reviewsApp);
app.route("/", accountingApp);
app.route("/", mobileApp);

// ── First-run data ─────────────────────────────────────────────────
// A deploy applies `schema.sql` as DDL only — a seed INSERT there fails the
// whole build — so the counters and the example rows are written here, once,
// while their tables are still empty. A re-deploy never resurrects a row the
// user deleted, because the table is no longer empty.

const META_DEFAULTS: Array<[string, string]> = [
  ["job_counter", "0"],
  ["identifier_prefix", "JOB"],
  ["invoice_counter", "0"],
  ["invoice_prefix", "INV"],
];

/** id, name, description, default_duration, default_price, color */
const DEMO_SERVICE_TYPES: Array<[string, string, string, number, number, string]> = [
  ["5a0a7cf3-6450-4c09-aed2-3e0cf4c6e4ba", "Standard Service", "Standard service visit", 60, 150, "#16a34a"],
  ["7bdeae08-1581-4054-b7e2-10cfac6ace0a", "Inspection", "On-site inspection and assessment", 45, 75, "#0891b2"],
  ["65cfd387-d2a4-4d08-bf51-69e9d4b4e3c0", "Emergency", "Urgent same-day service call", 90, 300, "#dc2626"],
  ["1816835c-6e27-4cfe-a0bf-c9f634e10e0c", "Follow-up", "Follow-up visit after initial service", 30, 50, "#9333ea"],
  ["c5602a3e-5407-40a7-8f05-adbfb9838ebd", "Installation", "Equipment or system installation", 120, 400, "#ea580c"],
  ["eea3c561-5658-4195-bd61-a678c5113ca3", "Maintenance", "Routine maintenance visit", 60, 125, "#ca8a04"],
];

/** id, name, unit, unit_cost, in_stock */
const DEMO_MATERIALS: Array<[string, string, string, number, number]> = [
  ["4d7b2e93-24ed-4230-b56f-c7bbced6993d", "Service Fee", "ea", 0, 999],
  ["c0e9d6ae-cac3-4b10-955e-fb0c9f459f1e", "Filter Replacement", "ea", 25, 50],
  ["7fafaeef-2f0b-4706-8185-a88786aeff5b", "Sealant", "tube", 12, 30],
  ["9c14838e-2289-4dc6-a9a1-3f27f23d2ddf", "Travel Surcharge", "ea", 35, 999],
  ["278ff03f-8d20-4e0e-ba7c-93da37fdff60", "Disposable Supplies", "kit", 8, 100],
];

let seeded = false; // per-isolate fast path; the COUNT re-checks are cheap

async function ensureSeeded(): Promise<void> {
  if (seeded) return;
  seeded = true;
  try {
    // Load-bearing, not sample data: the job and invoice numbering depends on
    // these rows existing, so they are restored even on a populated database.
    for (const [key, value] of META_DEFAULTS) {
      await run("INSERT OR IGNORE INTO _meta (key, value) VALUES (?, ?)", [key, value]);
    }

    const serviceTypes = await get<{ n: number }>("SELECT COUNT(*) AS n FROM service_types");
    if ((serviceTypes?.n ?? 0) === 0) {
      for (const st of DEMO_SERVICE_TYPES) {
        await run(
          "INSERT OR IGNORE INTO service_types (id, name, description, default_duration, default_price, color) VALUES (?, ?, ?, ?, ?, ?)",
          st,
        );
      }
    }

    const materials = await get<{ n: number }>("SELECT COUNT(*) AS n FROM materials");
    if ((materials?.n ?? 0) === 0) {
      for (const m of DEMO_MATERIALS) {
        await run(
          "INSERT OR IGNORE INTO materials (id, name, unit, unit_cost, in_stock) VALUES (?, ?, ?, ?, ?)",
          m,
        );
      }
    }
  } catch {
    // A cold database mid-migration, or a table this build has not created
    // yet: the next request retries. Never fail a request over sample data.
    seeded = false;
  }
}

// ── Shared Schemas ─────────────────────────────────────────────────

const ErrorSchema = z.object({ error: z.string() }).openapi("Error");
const OkSchema = z.object({ ok: z.boolean() }).openapi("Ok");

const CustomerSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  email: z.string(),
  phone: z.string(),
  address: z.string(),
  city: z.string(),
  state: z.string(),
  zip: z.string(),
  notes: z.string(),
  lat: z.number().nullable().optional(),
  lng: z.number().nullable().optional(),
  place_id: z.string().nullable().optional(),
  geocoded_at: z.string().nullable().optional(),
  email_opt_in: z.union([z.number().int(), z.boolean()]).optional(),
  sms_opt_in: z.union([z.number().int(), z.boolean()]).optional(),
  job_count: z.number().int().optional(),
  custom_fields: z.record(z.string(), z.any()).optional(),
  tags: z.array(z.any()).optional(),
  created_at: z.string(),
  updated_at: z.string(),
}).openapi("Customer");

const TechnicianSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  email: z.string(),
  phone: z.string(),
  color: z.string(),
  active: z.number().int(),
  user_id: z.string().uuid().nullable().optional(),
  username: z.string().nullable().optional(),
  user_display_name: z.string().nullable().optional(),
  user_role_name: z.string().nullable().optional(),
  user_is_active: z.number().int().nullable().optional(),
  warehouse_id: z.string().uuid().nullable().optional(),
  assigned_van_id: z.string().uuid().nullable().optional(),
  assigned_van_name: z.string().nullable().optional(),
  home_warehouse_id: z.string().uuid().nullable().optional(),
  home_warehouse_name: z.string().nullable().optional(),
  home_warehouse_address: z.string().nullable().optional(),
  home_warehouse_source: z.enum(["van", "direct"]).nullable().optional(),
  job_count: z.number().int().optional(),
  created_at: z.string(),
}).openapi("Technician");

const ServiceTypeSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string(),
  default_duration: z.number().int(),
  default_price: z.number(),
  color: z.string(),
  checklist_items: z.array(z.any()).optional(),
  created_at: z.string(),
}).openapi("ServiceType");

const JobNoteSchema = z.object({
  id: z.string().uuid(),
  job_id: z.string().uuid(),
  content: z.string(),
  created_at: z.string(),
}).openapi("JobNote");

const JobSchema = z.object({
  id: z.string().uuid(),
  identifier: z.string(),
  customer_id: z.string().uuid(),
  asset_id: z.string().uuid().nullable(),
  technician_id: z.string().uuid().nullable(),
  service_type_id: z.string().uuid().nullable(),
  status: z.string(),
  priority: z.string(),
  scheduled_date: z.string(),
  scheduled_time: z.string(),
  duration: z.number().int(),
  price: z.number(),
  address: z.string(),
  lat: z.number().nullable().optional(),
  lng: z.number().nullable().optional(),
  place_id: z.string().nullable().optional(),
  geocoded_at: z.string().nullable().optional(),
  en_route_at: z.string().nullable().optional(),
  started_at: z.string().nullable().optional(),
  completed_at: z.string().nullable().optional(),
  drive_minutes: z.number().int().nullable().optional(),
  route_order: z.number().int().nullable().optional(),
  notes: z.string(),
  dispatch_notes: z.string().nullable().optional(),
  completion_notes: z.string(),
  is_recurring: z.number().int(),
  recurrence_interval: z.string(),
  next_recurrence_date: z.string(),
  customer_name: z.string().optional(),
  customer_phone: z.string().optional(),
  customer_address: z.string().optional(),
  customer_city: z.string().optional(),
  customer_state: z.string().optional(),
  customer_zip: z.string().optional(),
  technician_name: z.string().nullable().optional(),
  technician_color: z.string().nullable().optional(),
  helper_technician_ids: z.array(z.string().uuid()).optional(),
  helper_technicians: z.array(z.object({ id: z.string().uuid(), name: z.string(), color: z.string() })).optional(),
  service_type_name: z.string().nullable().optional(),
  service_type_color: z.string().nullable().optional(),
  asset_name: z.string().nullable().optional(),
  asset_serial_number: z.string().nullable().optional(),
  asset_manufacturer: z.string().nullable().optional(),
  asset_model: z.string().nullable().optional(),
  site_name: z.string().nullable().optional(),
  site_access_instructions: z.string().nullable().optional(),
  site_safety_notes: z.string().nullable().optional(),
  customer_job_count: z.number().int().optional(),
  customer_lifetime_revenue: z.number().optional(),
  customer_last_service_id: z.string().uuid().nullable().optional(),
  customer_last_service_identifier: z.string().nullable().optional(),
  customer_last_service_date: z.string().nullable().optional(),
  portal_url: z.string().nullable().optional(),
  job_notes: z.array(JobNoteSchema).optional(),
  photos: z.array(z.any()).optional(),
  signature: z.any().nullable().optional(),
  edit_history: z.array(z.any()).optional(),
  parts_boxes: z.array(z.any()).optional(),
  attachment_id: z.string().uuid().nullable().optional(),
  attachment_filename: z.string().nullable().optional(),
  attachment_mime_type: z.string().nullable().optional(),
  custom_fields: z.record(z.string(), z.any()).optional(),
  tags: z.array(z.any()).optional(),
  warranty_status: z.enum(["active", "expiring_soon", "expired", "none"]).optional(),
  warranty_end: z.string().nullable().optional(),
  warranty_provider: z.string().nullable().optional(),
  repeat_repair_job: z.any().nullable().optional(),
  sla_warning: z.object({ level: z.enum(["on_track", "due_soon", "overdue"]), reason: z.string() }).optional(),
  created_at: z.string(),
  updated_at: z.string(),
}).openapi("Job");

const IdParam = z.object({ id: z.string().uuid().openapi({ description: "Resource ID" }) });

// ── Helpers ────────────────────────────────────────────────────────

async function nextIdentifier(): Promise<string> {
  const prefix = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'identifier_prefix'");
  const counter = await get<{ value: string }>(
    "INSERT INTO _meta (key, value) VALUES ('job_counter', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value"
  );
  return `${prefix?.value || "JOB"}-${counter!.value}`;
}

async function nextInvoiceIdentifier(): Promise<string> {
  return nextPaddedInvoiceIdentifier();
}

// ── Stats ──────────────────────────────────────────────────────────

const getStats = createRoute({
  method: "get",
  path: "/api/stats",
  responses: {
    200: {
      description: "Dashboard stats",
      content: { "application/json": { schema: z.object({
        jobs: z.number().int(),
        customers: z.number().int(),
        technicians: z.number().int(),
        service_types: z.number().int(),
        today_jobs: z.number().int(),
        upcoming_jobs: z.number().int(),
        completed_jobs: z.number().int(),
        revenue: z.number(),
        invoices_outstanding: z.number(),
        invoices_overdue: z.number(),
      }) } },
    },
  },
});

app.openapi(getStats, async (c) => {
  await ensureTicketPaymentsSchema();
  await sweepOverdueInvoices();
  await generateDueRecurringJobs();
  const jobs = await get<{ count: number }>("SELECT COUNT(*) as count FROM jobs WHERE COALESCE(is_demo, 0) = 0");
  const customers = await get<{ count: number }>("SELECT COUNT(*) as count FROM customers");
  const technicians = await get<{ count: number }>("SELECT COUNT(*) as count FROM technicians WHERE active = 1");
  const serviceTypes = await get<{ count: number }>("SELECT COUNT(*) as count FROM service_types");
  const today = new Date().toISOString().split("T")[0];
  const todayJobs = await get<{ count: number }>("SELECT COUNT(*) as count FROM jobs WHERE scheduled_date = ? AND COALESCE(is_demo, 0) = 0", [today]);
  const upcomingJobs = await get<{ count: number }>("SELECT COUNT(*) as count FROM jobs WHERE status IN ('scheduled', 'confirmed') AND scheduled_date >= ? AND COALESCE(is_demo, 0) = 0", [today]);
  const completedJobs = await get<{ count: number }>("SELECT COUNT(*) as count FROM jobs WHERE status = 'completed' AND COALESCE(is_demo, 0) = 0");
  const revenue = await get<{ total: number }>("SELECT COALESCE(SUM(price), 0) as total FROM jobs WHERE status = 'completed' AND COALESCE(is_demo, 0) = 0");
  const invOutstanding = await get<{ count: number }>("SELECT COUNT(*) as count FROM invoices WHERE status IN ('sent', 'partial')");
  const invOverdue = await get<{ count: number }>("SELECT COUNT(*) as count FROM invoices WHERE status = 'overdue'");
  return c.json({
    jobs: jobs?.count || 0,
    customers: customers?.count || 0,
    technicians: technicians?.count || 0,
    service_types: serviceTypes?.count || 0,
    today_jobs: todayJobs?.count || 0,
    upcoming_jobs: upcomingJobs?.count || 0,
    completed_jobs: completedJobs?.count || 0,
    revenue: revenue?.total || 0,
    invoices_outstanding: invOutstanding?.count || 0,
    invoices_overdue: invOverdue?.count || 0,
  }, 200);
});

// ── Jobs ───────────────────────────────────────────────────────────

const listJobs = createRoute({
  method: "get",
  path: "/api/jobs",
  request: {
    query: z.object({
      page: z.string().optional(),
      limit: z.string().optional(),
      search: z.string().optional(),
      status: z.string().optional(),
      date: z.string().optional(),
      technician_id: z.string().optional(),
      tag_ids: z.string().optional(),
      tag_match: z.enum(["any", "all"]).optional(),
      sla: z.enum(["overdue", "attention"]).optional(),
    }),
  },
  responses: {
    200: {
      description: "Paginated job list",
      content: { "application/json": { schema: z.object({ jobs: z.array(JobSchema), total: z.number().int() }) } },
    },
  },
});

app.openapi(listJobs, async (c) => {
  await Promise.all([generateDueRecurringJobs(), ensureDispatchNotesSchema()]);
  const q = c.req.valid("query");
  const [session, allowDispatchNotes] = await Promise.all([
    resolveAuthSession(c),
    canAccessDispatchNotes(c),
  ]);
  const page = parseInt(q.page || "1", 10);
  const limit = parseInt(q.limit || "50", 10);
  const offset = (page - 1) * limit;

  let where = "WHERE 1=1";
  const params: unknown[] = [];

  if (q.search) {
    where += " AND (j.identifier LIKE ? OR c.name LIKE ? OR j.address LIKE ?)";
    const s = `%${q.search}%`;
    params.push(s, s, s);
  }
  if (q.status) {
    where += " AND j.status = ?";
    params.push(q.status);
  }
  if (q.sla) {
    where += " AND j.status NOT IN ('completed', 'cancelled')";
  }
  if (q.date) {
    where += " AND j.scheduled_date = ?";
    params.push(q.date);
  }
  const effectiveTechId =
    isFieldScopedSession(session) ? session!.technicianId : q.technician_id;
  if (effectiveTechId) {
    where +=
      " AND (j.technician_id = ? OR EXISTS (SELECT 1 FROM job_technicians jt WHERE jt.job_id = j.id AND jt.technician_id = ?))";
    params.push(effectiveTechId, effectiveTechId);
  }
  const tagFilter = buildEntityTagFilterSql("job", "j.id", q.tag_ids, q.tag_match);
  if (tagFilter.clause) {
    where += tagFilter.clause;
    params.push(...tagFilter.params);
  }

  const baseSelect = `SELECT j.*, c.name as customer_name, c.phone as customer_phone,
       c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip,
       t.name as technician_name, t.color as technician_color,
       st.name as service_type_name, st.color as service_type_color
     FROM jobs j
     LEFT JOIN customers c ON j.customer_id = c.id
     LEFT JOIN technicians t ON j.technician_id = t.id
     LEFT JOIN service_types st ON j.service_type_id = st.id
     ${where}
     ORDER BY j.scheduled_date ASC, j.scheduled_time ASC`;

  if (q.sla) {
    const allActiveRows = await query<Record<string, unknown>>(baseSelect, params);
    const enrichedAll = await enrichJobsWithOperationalSignals(
      allActiveRows as Array<Record<string, unknown> & { id: string; customer_id: string }>,
    );
    const matched = enrichedAll.filter((j) =>
      q.sla === "overdue" ? j.sla_warning.level === "overdue" : j.sla_warning.level !== "on_track",
    );
    const paged = matched.slice(offset, offset + limit);
    const [tagMap, pagedWithHelpers] = await Promise.all([
      getEntityTagsMap("job", paged.map((j) => String(j.id))),
      attachHelpersToJobs(paged),
    ]);
    const jobs = applyDispatchNotesVisibilityList(
      pagedWithHelpers.map((j) => ({
        ...j,
        custom_fields: parseCustomFieldsJson(j.custom_fields),
        tags: tagMap.get(String(j.id)) || [],
      })),
      allowDispatchNotes,
    ) as z.infer<typeof JobSchema>[];
    return c.json({ jobs, total: matched.length }, 200);
  }

  const countRow = await get<{ count: number }>(
    `SELECT COUNT(*) as count FROM jobs j LEFT JOIN customers c ON j.customer_id = c.id ${where}`,
    params
  );

  const rawJobs = await query<Record<string, unknown>>(
    `${baseSelect} LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const [tagMap, enrichedRaw] = await Promise.all([
    getEntityTagsMap("job", rawJobs.map((j) => String(j.id))),
    enrichJobsWithOperationalSignals(
      rawJobs as Array<Record<string, unknown> & { id: string; customer_id: string }>,
    ),
  ]);
  const withHelpers = await attachHelpersToJobs(enrichedRaw);
  const jobs = applyDispatchNotesVisibilityList(
    withHelpers.map((j) => ({
      ...j,
      custom_fields: parseCustomFieldsJson(j.custom_fields),
      tags: tagMap.get(String(j.id)) || [],
    })),
    allowDispatchNotes,
  ) as z.infer<typeof JobSchema>[];

  return c.json({ jobs, total: countRow?.count || 0 }, 200);
});

const getJob = createRoute({
  method: "get",
  path: "/api/jobs/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Job detail", content: { "application/json": { schema: z.object({ job: JobSchema }) } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(getJob, async (c) => {
  await Promise.all([ensureServiceReportSchema(), ensureMultiPayerSchema(), ensureDispatchNotesSchema()]);
  const { id } = c.req.valid("param");
  const job = await get<z.infer<typeof JobSchema>>(
    `SELECT j.*,
       COALESCE(j.lat, s.lat, c.lat) as lat,
       COALESCE(j.lng, s.lng, c.lng) as lng,
       COALESCE(NULLIF(j.place_id, ''), NULLIF(s.place_id, ''), c.place_id, '') as place_id,
       c.name as customer_name, c.email as customer_email, c.phone as customer_phone,
       c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip,
       t.name as technician_name, t.color as technician_color,
       st.name as service_type_name, st.color as service_type_color,
       a.name as asset_name, a.serial_number as asset_serial_number,
       a.manufacturer as asset_manufacturer, a.model as asset_model,
       s.name as site_name, s.access_instructions as site_access_instructions, s.safety_notes as site_safety_notes,
       COALESCE(bp.name, '') as payer_name,
       CASE WHEN EXISTS (
         SELECT 1 FROM invoice_lines il
         JOIN invoices i ON i.id = il.invoice_id
         WHERE i.job_id = j.id
           AND COALESCE(i.bill_to_type, 'customer') = 'customer'
           AND i.status != 'cancelled'
           AND il.source_type = 'job_labor_addon'
       ) THEN 'customer_billable' ELSE 'covered' END as labor_billing_mode,
       (SELECT COUNT(*) FROM jobs customer_jobs WHERE customer_jobs.customer_id = j.customer_id) as customer_job_count,
       (SELECT COALESCE(SUM(customer_invoices.total), 0) FROM invoices customer_invoices
        WHERE customer_invoices.customer_id = j.customer_id
          AND customer_invoices.status = 'paid'
          AND COALESCE(customer_invoices.bill_to_type, 'customer') = 'customer') as customer_lifetime_revenue,
       last_service.id as customer_last_service_id,
       last_service.identifier as customer_last_service_identifier,
       last_service.scheduled_date as customer_last_service_date,
       da.filename as attachment_filename,
       da.mime_type as attachment_mime_type
     FROM jobs j
     LEFT JOIN customers c ON j.customer_id = c.id
     LEFT JOIN technicians t ON j.technician_id = t.id
     LEFT JOIN service_types st ON j.service_type_id = st.id
     LEFT JOIN assets a ON j.asset_id = a.id
     LEFT JOIN sites s ON a.site_id = s.id
     LEFT JOIN billing_payers bp ON j.payer_id = bp.id
     LEFT JOIN document_attachments da ON da.id = j.attachment_id
     LEFT JOIN jobs last_service ON last_service.id = (
       SELECT previous_job.id
       FROM jobs previous_job
       WHERE previous_job.customer_id = j.customer_id
         AND previous_job.id != j.id
         AND previous_job.status = 'completed'
       ORDER BY previous_job.scheduled_date DESC, previous_job.scheduled_time DESC, previous_job.created_at DESC
       LIMIT 1
     )
     WHERE j.id = ?`,
    [id]
  );
  if (!job) return c.json({ error: "Job not found" }, 404);
  const notes = await query<z.infer<typeof JobNoteSchema>>(
    "SELECT * FROM job_notes WHERE job_id = ? ORDER BY created_at DESC", [id]
  );
  const checklist = await query<Record<string, unknown>>(
    "SELECT * FROM job_checklist WHERE job_id = ? ORDER BY sort_order ASC", [id]
  );
  const jobMaterials = await query<Record<string, unknown>>(
    `SELECT jm.*, m.name as material_name, m.unit as material_unit, COALESCE(m.sku, '') as material_sku,
       COALESCE(m.part_number, '') as material_part_number, COALESCE(jm.unit_code, '') as unit_code
     FROM job_materials jm LEFT JOIN materials m ON jm.material_id = m.id
     WHERE jm.job_id = ? ORDER BY jm.rowid ASC`, [id]
  );
  const rawPhotos = await query<Record<string, unknown>>(
    "SELECT id, job_id, asset_id, category, caption, mime_type, width, height, size_bytes, created_at FROM job_photos WHERE job_id = ? ORDER BY created_at DESC",
    [id]
  );
  const photos = rawPhotos.map((p) => ({ ...p, url: `/api/photos/${p.id}/file` }));
  const signature = await get<Record<string, unknown>>(
    "SELECT id, job_id, signer_name, signature_data, mime_type, signed_at FROM job_signatures WHERE job_id = ?",
    [id],
  );
  const editHistory = await listJobEditHistory(id);
  const partsBoxes = await listPartsBoxesForJob(id);
  const portalTokenRow = await get<{ token: string }>(
    "SELECT token FROM portal_tokens WHERE customer_id = ? AND job_id = ? AND revoked = 0 ORDER BY created_at DESC LIMIT 1",
    [job.customer_id, id],
  );
  const portalUrl = portalTokenRow?.token ? `/portal/${portalTokenRow.token}` : null;
  const [allowCosts, allowDispatchNotes] = await Promise.all([
    canViewPartCost(c),
    canAccessDispatchNotes(c),
  ]);
  const [jobTags, helpersMap, [enrichedJob], statusHistory, timerLogs, partRequests, statusRow] = await Promise.all([
    getEntityTags("job", id),
    getJobHelpersMap([id]),
    enrichJobsWithOperationalSignals([job]),
    query<Record<string, unknown>>(
      `SELECT h.*, ts.key AS status_key, ts.label AS status_label, ts.color_hex AS status_color_hex,
         ts.system_effect AS status_system_effect, fs.label AS from_status_label
       FROM ticket_status_history h
       LEFT JOIN ticket_statuses ts ON ts.id = h.status_id
       LEFT JOIN ticket_statuses fs ON fs.id = h.from_status_id
       WHERE h.ticket_id = ?
       ORDER BY h.occurred_at DESC, h.rowid DESC`,
      [id],
    ),
    loadNormalizedTicketTimerLogs(id),
    query<Record<string, unknown>>(
      "SELECT * FROM parts_orders WHERE job_id = ? ORDER BY requested_at DESC",
      [id],
    ),
    (job as unknown as Record<string, unknown>).status_id
      ? get<Record<string, unknown>>("SELECT * FROM ticket_statuses WHERE id = ?", [
          String((job as unknown as Record<string, unknown>).status_id),
        ])
      : Promise.resolve(undefined),
  ]);
  const helperInfo = helpersMap.get(id);
  const rawJobRec = job as unknown as Record<string, unknown>;
  const safeJob = applyDispatchNotesVisibility(
    {
      ...enrichedJob,
      version: Number(rawJobRec.version || 1),
      status_id: rawJobRec.status_id ?? null,
      status_key: statusRow?.key ?? null,
      status_label: statusRow?.label ?? null,
      status_color_hex: statusRow?.color_hex ?? null,
      status_system_effect: statusRow?.system_effect ?? null,
      has_sync_conflict: Number(rawJobRec.has_sync_conflict || 0),
      equipment_model: String(rawJobRec.model_number || rawJobRec.asset_model || ""),
      equipment_serial: String(rawJobRec.serial_number || rawJobRec.asset_serial_number || ""),
      helper_technician_ids: helperInfo?.ids || [],
      helper_technicians: helperInfo?.techs || [],
      custom_fields: parseCustomFieldsJson(rawJobRec.custom_fields),
      tags: jobTags,
      portal_url: portalUrl,
      job_notes: notes,
      checklist,
      job_materials: redactWholesaleFields(jobMaterials, allowCosts),
      photos,
      signature: signature ?? null,
      edit_history: filterEditHistoryForDispatchNotes(
        editHistory as unknown as Record<string, unknown>[],
        allowDispatchNotes,
      ),
      parts_boxes: redactWholesaleFields(partsBoxes, allowCosts),
      status_history: statusHistory,
      timer_logs: timerLogs,
      part_requests: redactWholesaleFields(partRequests, allowCosts),
    },
    allowDispatchNotes,
  );
  return c.json({ job: safeJob }, 200);
});

const createJob = createRoute({
  method: "post",
  path: "/api/jobs",
  request: {
    body: {
      content: { "application/json": { schema: z.object({
        customer_id: z.string().uuid(),
        asset_id: z.string().uuid().nullable().optional(),
        technician_id: z.string().uuid().nullable().optional(),
        helper_technician_ids: z.array(z.string().uuid()).max(20).optional(),
        service_type_id: z.string().uuid().nullable().optional(),
        status: z.string().optional(),
        priority: z.string().optional(),
        scheduled_date: z.string(),
        scheduled_time: z.string().optional(),
        duration: z.number().int().optional(),
        price: z.number().optional(),
        address: z.string().optional(),
        lat: z.number().nullable().optional(),
        lng: z.number().nullable().optional(),
        place_id: z.string().optional(),
        notes: z.string().optional(),
        dispatch_notes: z.string().nullable().optional(),
        is_recurring: z.number().int().optional(),
        recurrence_interval: z.string().optional(),
        attachment_id: z.string().uuid().nullable().optional(),
        template_id: z.string().uuid().nullable().optional(),
        warranty_claim_number: z.string().trim().max(120).optional(),
        approval_number: z.string().trim().max(120).optional(),
        dispatch_source: z.string().trim().max(120).optional(),
        billing_mode: z.enum(["cod", "home_warranty", "oem_warranty", "third_party_commercial", "recall"]).optional(),
        payer_id: z.string().uuid().nullable().optional(),
        diagnostic_total_fee: z.number().min(0).optional(),
        custom_fields: z.record(z.string(), z.any()).optional(),
        tag_ids: z.array(z.string().uuid()).max(50).optional(),
      }) } },
    },
  },
  responses: {
    400: { description: "Invalid equipment relationship or custom fields", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Forbidden for role or locked field", content: { "application/json": { schema: ErrorSchema } } },
    201: { description: "Created", content: { "application/json": { schema: JobSchema } } },
  },
});

app.openapi(createJob, async (c) => {
  await ensureDispatchNotesSchema();
  const { session, errorResponse } = await checkPermission(c, "action.jobs.create_edit");
  if (errorResponse) return errorResponse as never;
  const data = c.req.valid("json");
  const allowDispatchNotes = await canAccessDispatchNotes(c);
  if (data.dispatch_notes !== undefined && !allowDispatchNotes) {
    return c.json(
      { error: "Permission denied: Internal Dispatch Notes access is restricted for your role." },
      403,
    );
  }
  if (data.asset_id != null && !await get("SELECT id FROM assets WHERE id = ? AND customer_id = ?", [data.asset_id, data.customer_id])) {
    return c.json({ error: "Equipment must belong to the job customer" }, 400);
  }
  if (data.technician_id != null) {
    const assignedTech = await get<{ id: string; active: number }>(
      "SELECT id, active FROM technicians WHERE id = ?",
      [data.technician_id],
    );
    if (!assignedTech) {
      return c.json({ error: "Selected technician was not found." }, 400);
    }
    if (assignedTech.active !== 1) {
      return c.json({ error: "Selected technician is inactive and cannot be assigned." }, 400);
    }
  }
  const fieldPerm = await assertFieldEditPermissions({
    entityType: "job",
    c,
    incomingCore: data as unknown as Record<string, unknown>,
    incomingCustom: data.custom_fields || null,
    isCreate: true,
  });
  if (!fieldPerm.ok) {
    return c.json({ error: fieldPerm.error }, 403);
  }
  const canAssignTags = !session || session.effectivePermissions["action.tags.assign"] === true;
  const pendingTagIds = canAssignTags && Array.isArray(data.tag_ids) ? data.tag_ids : [];
  const incomingCustomFields: Record<string, unknown> = { ...(data.custom_fields || {}) };
  if (data.dispatch_source && !incomingCustomFields.dispatch_source) {
    incomingCustomFields.dispatch_source = data.dispatch_source.trim();
  }
  const legacyWarranty = await extractLegacyWarrantyAndApprovalFromCustomFields(incomingCustomFields);
  const nativeWarrantyClaimNumber = (data.warranty_claim_number ?? legacyWarranty.warranty_claim_number ?? "").trim();
  const nativeApprovalNumber = (data.approval_number ?? legacyWarranty.approval_number ?? "").trim();
  const effectiveDispatchSource = extractDispatchSourceFromInput(
    data.dispatch_source,
    incomingCustomFields,
  );

  const cfCheck = await validateAndPrepareEntityCustomFields("job", incomingCustomFields, {
    coreValues: data as unknown as Record<string, unknown>,
    pendingTagIds,
  });
  if (!cfCheck.valid) {
    return c.json({ error: Object.values(cfCheck.errors)[0] || "Invalid custom field values" }, 400);
  }
  const identifier = await nextIdentifier();

  // Snapshot the equipment site's address and coordinates; future site moves do not rewrite old jobs.
  let address = data.address || "";
  let lat: number | null = data.lat ?? null;
  let lng: number | null = data.lng ?? null;
  let placeId = data.place_id || "";

  if ((!address || lat == null || lng == null) && data.asset_id != null) {
    const site = await get<{ address: string; lat: number | null; lng: number | null; place_id: string | null }>(
      "SELECT s.address, s.lat, s.lng, s.place_id FROM sites s JOIN assets a ON a.site_id = s.id WHERE a.id = ?",
      [data.asset_id]
    );
    if (!address && site?.address) address = site.address;
    if (lat == null && site?.lat != null) lat = site.lat;
    if (lng == null && site?.lng != null) lng = site.lng;
    if (!placeId && site?.place_id) placeId = site.place_id;
  }
  if (!address || lat == null || lng == null) {
    const cust = await get<{ address: string; city: string; state: string; zip: string; lat: number | null; lng: number | null; place_id: string | null }>(
      "SELECT address, city, state, zip, lat, lng, place_id FROM customers WHERE id = ?", [data.customer_id]
    );
    if (cust) {
      if (!address) address = [cust.address, cust.city, cust.state, cust.zip].filter(Boolean).join(", ");
      if (lat == null && cust.lat != null) lat = cust.lat;
      if (lng == null && cust.lng != null) lng = cust.lng;
      if (!placeId && cust.place_id) placeId = cust.place_id;
    }
  }

  // Default price/duration from service type
  let duration = data.duration || 60;
  let price = data.price || 0;
  if (data.service_type_id && (!data.duration || !data.price)) {
    const st = await get<{ default_duration: number; default_price: number }>(
      "SELECT default_duration, default_price FROM service_types WHERE id = ?", [data.service_type_id]
    );
    if (st) {
      if (!data.duration) duration = st.default_duration;
      if (!data.price) price = st.default_price;
    }
  }

  const initialStatusStr = data.status || "scheduled";
  const initialStatusRow = await resolveStatusByIdOrKey(mapLegacyStatusToDefaultKey(initialStatusStr));

  await run(
    `INSERT INTO jobs (identifier, customer_id, asset_id, technician_id, service_type_id, status, status_id, version, priority,
       scheduled_date, scheduled_time, duration, price, address, lat, lng, place_id, geocoded_at, notes, dispatch_notes, is_recurring, recurrence_interval, attachment_id, custom_fields,
       warranty_claim_number, approval_number, diagnostic_total_fee)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      identifier,
      data.customer_id,
      data.asset_id ?? null,
      data.technician_id ?? null,
      data.service_type_id ?? null,
      initialStatusStr,
      initialStatusRow?.id ?? null,
      data.priority || "normal",
      data.scheduled_date,
      data.scheduled_time || "09:00",
      duration,
      price,
      address,
      lat,
      lng,
      placeId,
      lat != null && lng != null ? new Date().toISOString() : "",
      data.notes || "",
      allowDispatchNotes ? (data.dispatch_notes ?? null) : null,
      data.is_recurring || 0,
      data.recurrence_interval || "",
      data.attachment_id ?? null,
      cfCheck.sanitizedJson,
      nativeWarrantyClaimNumber,
      nativeApprovalNumber,
      Math.max(0, Number(data.diagnostic_total_fee || 0)),
    ]
  );

  let job = await get<Record<string, unknown>>(
    `SELECT j.*, c.name as customer_name, c.phone as customer_phone,
       t.name as technician_name, t.color as technician_color,
       st.name as service_type_name, st.color as service_type_color
     FROM jobs j
     LEFT JOIN customers c ON j.customer_id = c.id
     LEFT JOIN technicians t ON j.technician_id = t.id
     LEFT JOIN service_types st ON j.service_type_id = st.id
     WHERE j.identifier = ?`,
    [identifier]
  );
  let assignedTags: unknown[] = [];
  let assignedHelpers: Array<{ id: string; name: string; color: string }> = [];
  if (job) {
    const jobId = String(job.id);
    if (data.attachment_id) {
      await linkAttachmentToRecord(data.attachment_id, "job", jobId);
    }
    if (Array.isArray(data.helper_technician_ids) && data.helper_technician_ids.length > 0) {
      assignedHelpers = await setJobHelperTechnicians(jobId, data.helper_technician_ids, data.technician_id ?? null);
    }
    const actor = await resolveActorFromContext(c);
    if (pendingTagIds.length > 0) {
      const tagRes = await assignTagIdsToEntity("job", jobId, pendingTagIds, actor.actorName);
      if (tagRes.ok) assignedTags = tagRes.tags;
    }

    // Auto-trigger matching Payer Profile (dispatch_source first, then warranty #) when enabled
    const autoTrigger = await applyAutoTriggerPayerForJob({
      jobId,
      dispatchSource: effectiveDispatchSource,
      warrantyClaimNumber: nativeWarrantyClaimNumber,
      approvalNumber: nativeApprovalNumber,
      explicitBillingMode: (data.billing_mode as JobBillingMode | undefined) ?? null,
      explicitPayerId: data.payer_id ?? null,
      actorName: actor.actorName,
    });
    if (autoTrigger.matched || autoTrigger.billing_mode !== "cod") {
      const refreshedJob = await get<Record<string, unknown>>(
        `SELECT j.*, c.name as customer_name, c.phone as customer_phone,
           t.name as technician_name, t.color as technician_color,
           st.name as service_type_name, st.color as service_type_color
         FROM jobs j
         LEFT JOIN customers c ON j.customer_id = c.id
         LEFT JOIN technicians t ON j.technician_id = t.id
         LEFT JOIN service_types st ON j.service_type_id = st.id
         WHERE j.id = ?`,
        [jobId],
      );
      if (refreshedJob) job = refreshedJob;
      if (autoTrigger.tags_applied.length > 0) {
        assignedTags = await getEntityTags("job", jobId);
      }
    }

    await seedJobChecklistFromServiceType(jobId, data.service_type_id);
    await seedJobChecklistFromTemplate(jobId, data.template_id);
    await recordJobAudit({
      jobId,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      action: "created",
      summary: `Ticket ${job.identifier} created`,
      changes: [
        { field: "scheduled_date", label: "Scheduled", before: "New", after: `${job.scheduled_date} at ${job.scheduled_time} (${job.duration} min)` },
        ...(job.technician_name ? [{ field: "technician_id", label: "Lead Technician", before: "Unassigned", after: String(job.technician_name) }] : []),
        ...(assignedHelpers.length > 0 ? [{ field: "helper_technician_ids", label: "Assisting Technicians", before: "None", after: assignedHelpers.map((h) => h.name).join(", ") }] : []),
        ...(job.service_type_name ? [{ field: "service_type_id", label: "Service Type", before: "None", after: String(job.service_type_name) }] : []),
      ],
    });
    void emitWebhookEvent("job.scheduled", {
      job_id: jobId,
      identifier: job.identifier,
      customer_id: job.customer_id,
      customer_name: job.customer_name,
      technician_name: job.technician_name,
      scheduled_date: job.scheduled_date,
      scheduled_time: job.scheduled_time,
      address: job.address,
    });
  }
  const [enrichedCreated] = job
    ? await enrichJobsWithOperationalSignals([job as Record<string, unknown> & { id: string; customer_id: string }])
    : [job!];
  return c.json(
    applyDispatchNotesVisibility(
      {
        ...enrichedCreated,
        helper_technician_ids: assignedHelpers.map((h) => h.id),
        helper_technicians: assignedHelpers,
        custom_fields: cfCheck.sanitized,
        tags: assignedTags,
      },
      allowDispatchNotes,
    ) as z.infer<typeof JobSchema>,
    201,
  );
});

const updateJob = createRoute({
  method: "put",
  path: "/api/jobs/{id}",
  request: {
    params: IdParam,
    body: {
      content: { "application/json": { schema: z.object({
        customer_id: z.string().uuid().optional(),
        asset_id: z.string().uuid().nullable().optional(),
        technician_id: z.string().uuid().nullable().optional(),
        helper_technician_ids: z.array(z.string().uuid()).max(20).optional(),
        service_type_id: z.string().uuid().nullable().optional(),
        status: z.string().optional(),
        priority: z.string().optional(),
        scheduled_date: z.string().optional(),
        scheduled_time: z.string().optional(),
        duration: z.number().int().optional(),
        price: z.number().optional(),
        address: z.string().optional(),
        lat: z.number().nullable().optional(),
        lng: z.number().nullable().optional(),
        place_id: z.string().optional(),
        en_route_at: z.string().optional(),
        started_at: z.string().optional(),
        completed_at: z.string().optional(),
        drive_minutes: z.number().int().optional(),
        route_order: z.number().int().optional(),
        notes: z.string().optional(),
        dispatch_notes: z.string().nullable().optional(),
        completion_notes: z.string().optional(),
        is_recurring: z.number().int().optional(),
        recurrence_interval: z.string().optional(),
        warranty_claim_number: z.string().trim().max(120).optional(),
        approval_number: z.string().trim().max(120).optional(),
        dispatch_source: z.string().trim().max(120).optional(),
        custom_fields: z.record(z.string(), z.any()).optional(),
        base_updated_at: z.string().nullable().optional(),
        base_notes: z.string().nullable().optional(),
        base_completion_notes: z.string().nullable().optional(),
        client_mutation_id: z.string().nullable().optional(),
        offline_edited_at: z.string().nullable().optional(),
      }) } },
    },
  },
  responses: {
    400: { description: "Invalid equipment relationship or custom fields", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Forbidden for role or locked field", content: { "application/json": { schema: ErrorSchema } } },
    200: { description: "Updated", content: { "application/json": { schema: OkSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(updateJob, async (c) => {
  await ensureDispatchNotesSchema();
  const { id } = c.req.valid("param");
  const data = c.req.valid("json");
  const allowDispatchNotes = await canAccessDispatchNotes(c);
  if (data.dispatch_notes !== undefined && !allowDispatchNotes) {
    return c.json(
      { error: "Permission denied: Internal Dispatch Notes access is restricted for your role." },
      403,
    );
  }
  const existing = await get<Record<string, unknown>>("SELECT * FROM jobs WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Job not found" }, 404);
  const existingHelpersMap = await getJobHelpersMap([id]);
  const existingHelperEntry = existingHelpersMap.get(id) || { ids: [], techs: [] };
  const helpersChanging =
    data.helper_technician_ids !== undefined &&
    JSON.stringify([...new Set(data.helper_technician_ids)].sort()) !==
      JSON.stringify([...existingHelperEntry.ids].sort());
  const changingAssignment =
    (data.technician_id !== undefined && data.technician_id !== existing.technician_id) || helpersChanging;
  if (changingAssignment) {
    const { errorResponse } = await checkPermission(c, "action.jobs.assign_dispatch");
    if (errorResponse) return errorResponse as never;
  } else {
    const keys = Object.keys(data).filter((k) => (data as Record<string, unknown>)[k] !== undefined);
    const techFieldOnly =
      keys.length > 0 &&
      keys.every((k) =>
        ["status", "en_route_at", "started_at", "completed_at", "completion_notes", "notes", "custom_fields"].includes(k),
      );
    const { errorResponse } = await checkPermission(
      c,
      techFieldOnly ? ["action.jobs.create_edit", "tab.jobs"] : "action.jobs.create_edit",
    );
    if (errorResponse) return errorResponse as never;
  }
  const fieldPerm = await assertFieldEditPermissions({
    entityType: "job",
    c,
    existingCore: existing,
    incomingCore: data as unknown as Record<string, unknown>,
    existingCustomJson: existing.custom_fields,
    incomingCustom: data.custom_fields || null,
  });
  if (!fieldPerm.ok) {
    return c.json({ error: fieldPerm.error }, 403);
  }
  const assetId = data.asset_id === undefined ? existing.asset_id : data.asset_id;
  const customerId = data.customer_id ?? existing.customer_id;
  if (assetId != null && !await get("SELECT id FROM assets WHERE id = ? AND customer_id = ?", [assetId, customerId])) {
    return c.json({ error: "Equipment must belong to the job customer" }, 400);
  }
  if (
    data.technician_id !== undefined &&
    data.technician_id !== null &&
    data.technician_id !== existing.technician_id
  ) {
    const assignedTech = await get<{ id: string; active: number }>(
      "SELECT id, active FROM technicians WHERE id = ?",
      [data.technician_id],
    );
    if (!assignedTech) {
      return c.json({ error: "Selected technician was not found." }, 400);
    }
    if (assignedTech.active !== 1) {
      return c.json({ error: "Selected technician is inactive and cannot be assigned." }, 400);
    }
  }

  // Automatic Drive vs. Wrench time tracking on status transitions (preserves explicit offline timestamps)
  const {
    helper_technician_ids: incomingHelpers,
    dispatch_source: incomingDispatchSource,
    base_updated_at: baseUpdatedAt,
    base_notes: baseNotes,
    base_completion_notes: baseCompletionNotes,
    client_mutation_id: bodyMutationId,
    offline_edited_at: offlineEditedAt,
    ...dbUpdateRaw
  } = data;
  const payload: Record<string, unknown> = { ...dbUpdateRaw };
  const clientMutationId = String(
    bodyMutationId || c.req.header("X-Mutation-Id") || c.req.header("X-Idempotency-Key") || "",
  ).trim();
  const isStaleOfflineEdit = isTimestampNewer(
    typeof existing.updated_at === "string" ? existing.updated_at : null,
    baseUpdatedAt,
  );
  const mergedNoteFields: string[] = [];
  const conflictRecords: Array<{
    field: string;
    reason: string;
    history_id?: string;
    base_updated_at: string | null;
    server_updated_at: string | null;
    server_value: unknown;
    client_value: unknown;
  }> = [];

  if (isStaleOfflineEdit) {
    const actor = await resolveActorFromContext(c);
    const conflictTs = offlineEditedAt || new Date().toISOString();

    if (typeof payload.notes === "string" && payload.notes !== String(existing.notes ?? "")) {
      const merged = mergeStaleOfflineNote({
        serverNote: typeof existing.notes === "string" ? existing.notes : "",
        clientNote: payload.notes,
        baseNote: baseNotes,
        authorName: actor.actorName || "Offline user",
        timestampIso: conflictTs,
        mutationId: clientMutationId || null,
      });
      payload.notes = merged.merged;
      if (merged.appended) mergedNoteFields.push("notes");
    }

    if (
      typeof payload.completion_notes === "string" &&
      payload.completion_notes !== String(existing.completion_notes ?? "")
    ) {
      const merged = mergeStaleOfflineNote({
        serverNote: typeof existing.completion_notes === "string" ? existing.completion_notes : "",
        clientNote: payload.completion_notes,
        baseNote: baseCompletionNotes,
        authorName: actor.actorName || "Offline user",
        timestampIso: conflictTs,
        mutationId: clientMutationId || null,
      });
      payload.completion_notes = merged.merged;
      if (merged.appended) mergedNoteFields.push("completion_notes");
    }

    if (
      typeof payload.status === "string" &&
      payload.status !== String(existing.status ?? "")
    ) {
      const attemptedStatus = payload.status;
      const serverStatus = String(existing.status ?? "");
      const targetStatusRow = await resolveStatusByIdOrKey(mapLegacyStatusToDefaultKey(attemptedStatus));
      const existingConflictRow = clientMutationId
        ? await get<{ id: string }>(
            "SELECT id FROM ticket_status_history WHERE client_mutation_id = ?",
            [clientMutationId],
          )
        : null;
      const historyId = existingConflictRow?.id || randomUUID();
      if (targetStatusRow && !existingConflictRow) {
        await run(
          `INSERT INTO ticket_status_history
            (id, ticket_id, status_id, from_status_id, note, changed_by, client_mutation_id, occurred_at, synced_at, sync_conflict)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), 1)`,
          [
            historyId,
            id,
            targetStatusRow.id,
            existing.status_id ? String(existing.status_id) : null,
            `Offline status change (${attemptedStatus}) conflicted with newer online status (${serverStatus}).`,
            actor.actorName || "Offline user",
            clientMutationId || null,
            conflictTs,
          ],
        );
      }
      await run("UPDATE jobs SET has_sync_conflict = 1 WHERE id = ?", [id]);
      conflictRecords.push({
        field: "status",
        reason: "Offline status change conflicted with a newer online update; server status preserved.",
        history_id: targetStatusRow ? historyId : undefined,
        base_updated_at: baseUpdatedAt ?? null,
        server_updated_at: typeof existing.updated_at === "string" ? existing.updated_at : null,
        server_value: serverStatus,
        client_value: attemptedStatus,
      });
      // Preserve newer online status and lifecycle timestamps
      delete payload.status;
      delete payload.en_route_at;
      delete payload.started_at;
      delete payload.completed_at;
    }
  }

  if (data.custom_fields !== undefined || incomingDispatchSource !== undefined) {
    const mergedCfInput: Record<string, unknown> = { ...(data.custom_fields || {}) };
    if (incomingDispatchSource !== undefined) {
      mergedCfInput.dispatch_source = incomingDispatchSource.trim();
    }
    const legacyFromUpdate = await extractLegacyWarrantyAndApprovalFromCustomFields(mergedCfInput);
    if (payload.warranty_claim_number === undefined && legacyFromUpdate.warranty_claim_number) {
      payload.warranty_claim_number = legacyFromUpdate.warranty_claim_number;
    }
    if (payload.approval_number === undefined && legacyFromUpdate.approval_number) {
      payload.approval_number = legacyFromUpdate.approval_number;
    }
    const cfCheck = await validateAndPrepareEntityCustomFields("job", mergedCfInput, {
      coreValues: { ...existing, ...data },
      existingCustomFieldsJson: typeof existing.custom_fields === "string" ? existing.custom_fields : "{}",
      entityId: id,
    });
    if (!cfCheck.valid) {
      return c.json({ error: Object.values(cfCheck.errors)[0] || "Invalid custom field values" }, 400);
    }
    payload.custom_fields = cfCheck.sanitizedJson;
  }
  const nowIso = new Date().toISOString();
  if (payload.status === "en_route" && !payload.en_route_at && !existing.en_route_at) {
    payload.en_route_at = nowIso;
  }
  if (payload.status === "in_progress" && !payload.started_at && !existing.started_at) {
    payload.started_at = nowIso;
  }
  if (payload.status === "completed") {
    if (!payload.completed_at && !existing.completed_at) {
      payload.completed_at = nowIso;
    }
  } else if (payload.status !== undefined && payload.status !== "completed") {
    payload.completed_at = null;
  }
  if (payload.lat != null && payload.lng != null) {
    payload.geocoded_at = nowIso;
  }

  const nextLeadTechId =
    data.technician_id !== undefined ? data.technician_id : (existing.technician_id as string | null);
  let helperNamesBefore: string[] | undefined;
  let helperNamesAfter: string[] | undefined;
  if (incomingHelpers !== undefined) {
    helperNamesBefore = existingHelperEntry.techs.map((t) => t.name);
    const updatedHelpers = await setJobHelperTechnicians(id, incomingHelpers, nextLeadTechId);
    helperNamesAfter = updatedHelpers.map((t) => t.name);
  } else if (data.technician_id !== undefined && data.technician_id && existingHelperEntry.ids.includes(data.technician_id)) {
    helperNamesBefore = existingHelperEntry.techs.map((t) => t.name);
    const updatedHelpers = await setJobHelperTechnicians(
      id,
      existingHelperEntry.ids.filter((hid) => hid !== data.technician_id),
      nextLeadTechId,
    );
    helperNamesAfter = updatedHelpers.map((t) => t.name);
  }

  const diff = await buildJobFieldDiffs(existing, payload, {
    helperNamesBefore,
    helperNamesAfter,
  });

  if (payload.status && typeof payload.status === "string" && payload.status !== existing.status) {
    const mappedStatus = await resolveStatusByIdOrKey(mapLegacyStatusToDefaultKey(payload.status));
    if (mappedStatus) payload.status_id = mappedStatus.id;
  }

  const fields: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) {
      fields.push(`${k} = ?`);
      vals.push(v);
    }
  }
  if (fields.length > 0) {
    fields.push("version = COALESCE(version, 1) + 1");
    fields.push("updated_at = datetime('now')");
    await run(`UPDATE jobs SET ${fields.join(", ")} WHERE id = ?`, [...vals, id]);
    if (payload.warranty_claim_number !== undefined || payload.approval_number !== undefined) {
      const nextClaim =
        payload.warranty_claim_number !== undefined
          ? String(payload.warranty_claim_number || "").trim()
          : String(existing.warranty_claim_number || "").trim();
      const nextAuth =
        payload.approval_number !== undefined
          ? String(payload.approval_number || "").trim()
          : String(existing.approval_number || "").trim();
      await run(
        `UPDATE invoices
         SET claim_number = ?, auth_number = ?, updated_at = datetime('now')
         WHERE job_id = ? AND COALESCE(bill_to_type, 'customer') = 'payer' AND status != 'cancelled'`,
        [nextClaim, nextAuth, id],
      );
    }
    if (payload.status === "completed") {
      const stopAt = String(payload.completed_at || existing.completed_at || nowIso);
      await closeOpenTicketTimers(id, stopAt, "Auto-stopped on job completion");
    } else if (payload.status === "in_progress" && existing.status !== "in_progress") {
      const actor = await resolveActorFromContext(c);
      await ensureOpenTicketTimerStart(
        id,
        nowIso,
        nextLeadTechId ? String(nextLeadTechId) : null,
        actor.actorName || "Staff",
      );
    }
    if (
      (payload.notes !== undefined && payload.notes !== existing.notes) ||
      (payload.completion_notes !== undefined && payload.completion_notes !== existing.completion_notes)
    ) {
      await markServiceReportUpdatedIfPublished(id);
    }
    const verRow = await get<{ version: number }>("SELECT version FROM jobs WHERE id = ?", [id]);
    void emitRealtimeEvent({
      type: "ticket.updated",
      id,
      version: Number(verRow?.version || Number(existing.version || 1) + 1),
      actor_mutation_id: c.req.header("X-Mutation-Id") || null,
    });
  }
  if (diff.changes.length > 0) {
    const actor = await resolveActorFromContext(c);
    await recordJobAudit({
      jobId: id,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      action: diff.action,
      summary: diff.summary,
      changes: diff.changes,
    });
  }
  // Fire event-driven lifecycle webhooks + unified Email & SMS notifications on status transitions
  if (payload.status && payload.status !== existing.status) {
    const reqOrigin = new URL(c.req.url).origin;
    if (payload.status === "confirmed") {
      const actor = await resolveActorFromContext(c);
      const ws = await getWorkspaceSettings();
      void dispatchLifecycleNotification({
        jobId: id,
        eventType: "booking_confirmed",
        origin: reqOrigin,
        triggeredBy: actor.actorName,
        triggeredByName: ws.company_name,
        triggeredByRole: "Automated Alert",
        postToPortalThread: true,
      });
    } else if (payload.status === "en_route") {
      const etaMinutes = Number(payload.drive_minutes ?? existing.drive_minutes ?? 15) || 15;
      const techId = (payload.technician_id ?? existing.technician_id) as string | null;
      const cust = await get<{ name: string; phone: string; email: string }>(
        "SELECT name, phone, email FROM customers WHERE id = ?",
        [existing.customer_id],
      );
      const tech = techId
        ? await get<{ name: string }>("SELECT name FROM technicians WHERE id = ?", [techId])
        : null;
      const ws = await getWorkspaceSettings();
      const portalToken = await getOrCreatePortalToken(String(existing.customer_id), id);
      const portalUrl = `/portal/${portalToken}`;
      const techLabel = tech?.name || "Your technician";
      const custLabel = cust?.name || "there";
      const messageText = `${ws.company_name}: Hi ${custLabel}, ${techLabel} is on the way for ${existing.identifier} (ETA ~${etaMinutes} min). Live tracking: ${portalUrl}`;

      const actor = await resolveActorFromContext(c);
      await recordJobAudit({
        jobId: id,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: "en_route_alert",
        summary: `Automated "On My Way" customer alert triggered (ETA ~${etaMinutes}m)`,
        changes: [
          {
            field: "customer_alert",
            label: "On-My-Way Link",
            before: "Not sent",
            after: portalUrl,
          },
        ],
      });

      void emitWebhookEvent("job.en_route", {
        job_id: id,
        identifier: existing.identifier,
        customer_id: existing.customer_id,
        customer_name: cust?.name || "",
        customer_phone: cust?.phone || "",
        customer_email: cust?.email || "",
        technician_id: techId,
        technician_name: tech?.name || "",
        eta_minutes: etaMinutes,
        portal_url: portalUrl,
        message_text: messageText,
        en_route_at: payload.en_route_at || existing.en_route_at || nowIso,
      });

      void dispatchLifecycleNotification({
        jobId: id,
        eventType: "tech_en_route",
        etaMinutes,
        origin: reqOrigin,
        triggeredBy: actor.actorName,
        triggeredByName: ws.company_name,
        triggeredByRole: "Automated Alert",
        postToPortalThread: true,
      });
    } else if (payload.status === "completed") {
      const actor = await resolveActorFromContext(c);
      const ws = await getWorkspaceSettings();
      void emitWebhookEvent("job.completed", {
        job_id: id,
        identifier: existing.identifier,
        customer_id: existing.customer_id,
        technician_id: payload.technician_id ?? existing.technician_id,
        completed_at: payload.completed_at || existing.completed_at || nowIso,
        completion_notes: payload.completion_notes ?? existing.completion_notes ?? "",
      });
      void dispatchLifecycleNotification({
        jobId: id,
        eventType: "job_completed",
        origin: reqOrigin,
        triggeredBy: actor.actorName,
        triggeredByName: ws.company_name,
        triggeredByRole: "Automated Alert",
        postToPortalThread: true,
      });
      await scheduleReviewRequestForWorkOrder({
        workOrderId: id,
        triggerEvent: "work_order_completed",
        origin: resolveRequestPublicOrigin(c),
      });
    }
  }
  if (conflictRecords.length > 0 || mergedNoteFields.length > 0) {
    return c.json(
      {
        ok: true,
        sync_conflict: conflictRecords.length > 0,
        conflicts: conflictRecords,
        merged_note_fields: mergedNoteFields,
        ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
        ...(payload.completion_notes !== undefined ? { completion_notes: payload.completion_notes } : {}),
      },
      200,
    );
  }
  return c.json({ ok: true }, 200);
});

const deleteJob = createRoute({
  method: "delete",
  path: "/api/jobs/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: OkSchema } } },
  },
});

app.openapi(deleteJob, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.jobs.delete");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  await run("DELETE FROM jobs WHERE id = ?", [id]);
  return c.json({ ok: true }, 200);
});

// ── Job Notes ──────────────────────────────────────────────────────

const addJobNote = createRoute({
  method: "post",
  path: "/api/jobs/{id}/notes",
  request: {
    params: IdParam,
    body: { content: { "application/json": { schema: z.object({ content: z.string() }) } } },
  },
  responses: {
    201: { description: "Note added", content: { "application/json": { schema: JobNoteSchema } } },
  },
});

app.openapi(addJobNote, async (c) => {
  const { id } = c.req.valid("param");
  const { content } = c.req.valid("json");
  const note = await get<z.infer<typeof JobNoteSchema>>("INSERT INTO job_notes (job_id, content) VALUES (?, ?) RETURNING *", [id, content]);
  await markServiceReportUpdatedIfPublished(id);
  return c.json(note!, 201);
});

const deleteJobNote = createRoute({
  method: "delete",
  path: "/api/notes/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: OkSchema } } },
  },
});

app.openapi(deleteJobNote, async (c) => {
  const { id } = c.req.valid("param");
  const noteRow = await get<{ job_id: string }>("SELECT job_id FROM job_notes WHERE id = ?", [id]);
  await run("DELETE FROM job_notes WHERE id = ?", [id]);
  if (noteRow?.job_id) await markServiceReportUpdatedIfPublished(noteRow.job_id);
  return c.json({ ok: true }, 200);
});

// ── Customers ──────────────────────────────────────────────────────

const listCustomers = createRoute({
  method: "get",
  path: "/api/customers",
  request: {
    query: z.object({
      page: z.string().optional(),
      limit: z.string().optional(),
      search: z.string().optional(),
      tag_ids: z.string().optional(),
      tag_match: z.enum(["any", "all"]).optional(),
      customer_kind: z.enum(["customer", "billing_payer", "all"]).optional(),
      include_payers: z.string().optional(),
    }),
  },
  responses: {
    200: {
      description: "Paginated customer list",
      content: { "application/json": { schema: z.object({ customers: z.array(CustomerSchema), total: z.number().int() }) } },
    },
  },
});

app.openapi(listCustomers, async (c) => {
  const q = c.req.valid("query");
  const page = parseInt(q.page || "1", 10);
  const limit = parseInt(q.limit || "50", 10);
  const offset = (page - 1) * limit;

  let where = "WHERE 1=1";
  const params: unknown[] = [];
  const kindFilter = q.customer_kind || (q.include_payers === "true" ? "all" : "customer");
  if (kindFilter === "customer") {
    where += " AND COALESCE(c.customer_kind, 'customer') = 'customer'";
  } else if (kindFilter === "billing_payer") {
    where += " AND COALESCE(c.customer_kind, 'customer') = 'billing_payer'";
  }
  if (q.search) {
    where += " AND (c.name LIKE ? OR c.email LIKE ? OR c.phone LIKE ? OR c.address LIKE ?)";
    const s = `%${q.search}%`;
    params.push(s, s, s, s);
  }
  const tagFilter = buildEntityTagFilterSql("customer", "c.id", q.tag_ids, q.tag_match);
  if (tagFilter.clause) {
    where += tagFilter.clause;
    params.push(...tagFilter.params);
  }

  const countRow = await get<{ count: number }>(`SELECT COUNT(*) as count FROM customers c ${where}`, params);
  const rawCustomers = await query<Record<string, unknown>>(
    `SELECT c.*, COALESCE(jc.cnt, 0) as job_count
     FROM customers c
     LEFT JOIN (SELECT customer_id, COUNT(*) as cnt FROM jobs GROUP BY customer_id) jc ON jc.customer_id = c.id
     ${where}
     ORDER BY c.name ASC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  const tagMap = await getEntityTagsMap("customer", rawCustomers.map((row) => String(row.id)));
  const customers = rawCustomers.map((row) => ({
    ...row,
    custom_fields: parseCustomFieldsJson(row.custom_fields),
    tags: tagMap.get(String(row.id)) || [],
  })) as z.infer<typeof CustomerSchema>[];
  return c.json({ customers, total: countRow?.count || 0 }, 200);
});

const listAllCustomers = createRoute({
  method: "get",
  path: "/api/customers/all",
  request: {
    query: z.object({
      customer_kind: z.enum(["customer", "billing_payer", "all"]).optional(),
      include_payers: z.string().optional(),
    }),
  },
  responses: {
    200: {
      description: "All customers (for dropdowns)",
      content: { "application/json": { schema: z.object({ customers: z.array(z.object({ id: z.string().uuid(), name: z.string(), address: z.string() })) }) } },
    },
  },
});

app.openapi(listAllCustomers, async (c) => {
  const q = c.req.valid("query");
  const kindFilter = q.customer_kind || (q.include_payers === "true" ? "all" : "customer");
  const where =
    kindFilter === "customer"
      ? "WHERE COALESCE(customer_kind, 'customer') = 'customer'"
      : kindFilter === "billing_payer"
        ? "WHERE COALESCE(customer_kind, 'customer') = 'billing_payer'"
        : "";
  const customers = await query<Pick<z.infer<typeof CustomerSchema>, "id" | "name" | "address">>(
    `SELECT id, name, address FROM customers ${where} ORDER BY name ASC`,
  );
  return c.json({ customers }, 200);
});

const getCustomer = createRoute({
  method: "get",
  path: "/api/customers/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Customer detail", content: { "application/json": { schema: z.object({ customer: CustomerSchema, jobs: z.array(JobSchema) }) } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(getCustomer, async (c) => {
  await ensureDispatchNotesSchema();
  const { id } = c.req.valid("param");
  const rawCustomer = await get<Record<string, unknown>>("SELECT * FROM customers WHERE id = ?", [id]);
  if (!rawCustomer) return c.json({ error: "Customer not found" }, 404);
  const rawJobs = await query<Record<string, unknown>>(
    `SELECT j.*, t.name as technician_name, t.color as technician_color,
       st.name as service_type_name, st.color as service_type_color
     FROM jobs j
     LEFT JOIN technicians t ON j.technician_id = t.id
     LEFT JOIN service_types st ON j.service_type_id = st.id
     WHERE j.customer_id = ?
     ORDER BY j.scheduled_date DESC
     LIMIT 50`,
    [id]
  );
  const [custTags, jobTagMap, allowDispatchNotes] = await Promise.all([
    getEntityTags("customer", id),
    getEntityTagsMap("job", rawJobs.map((j) => String(j.id))),
    canAccessDispatchNotes(c),
  ]);
  const customer = {
    ...rawCustomer,
    custom_fields: parseCustomFieldsJson(rawCustomer.custom_fields),
    tags: custTags,
  } as z.infer<typeof CustomerSchema>;
  const jobs = applyDispatchNotesVisibilityList(
    rawJobs.map((j) => ({
      ...j,
      custom_fields: parseCustomFieldsJson(j.custom_fields),
      tags: jobTagMap.get(String(j.id)) || [],
    })),
    allowDispatchNotes,
  ) as z.infer<typeof JobSchema>[];
  return c.json({ customer, jobs }, 200);
});

const createCustomer = createRoute({
  method: "post",
  path: "/api/customers",
  request: {
    body: {
      content: { "application/json": { schema: z.object({
        name: z.string(),
        email: z.string().optional(),
        phone: z.string().optional(),
        address: z.string().optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        zip: z.string().optional(),
        notes: z.string().optional(),
        lat: z.number().nullable().optional(),
        lng: z.number().nullable().optional(),
        place_id: z.string().optional(),
        email_opt_in: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
        sms_opt_in: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
        custom_fields: z.record(z.string(), z.any()).optional(),
        tag_ids: z.array(z.string().uuid()).max(50).optional(),
      }) } },
    },
  },
  responses: {
    201: { description: "Created", content: { "application/json": { schema: CustomerSchema } } },
    400: { description: "Invalid custom fields", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Forbidden for role or locked field", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(createCustomer, async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.jobs.create_edit");
  if (errorResponse) return errorResponse as never;
  const data = c.req.valid("json");
  const fieldPerm = await assertFieldEditPermissions({
    entityType: "customer",
    c,
    incomingCore: data as unknown as Record<string, unknown>,
    incomingCustom: data.custom_fields || null,
    isCreate: true,
  });
  if (!fieldPerm.ok) {
    return c.json({ error: fieldPerm.error }, 403);
  }
  const canAssignTags = !session || session.effectivePermissions["action.tags.assign"] === true;
  const pendingTagIds = canAssignTags && Array.isArray(data.tag_ids) ? data.tag_ids : [];
  const cfCheck = await validateAndPrepareEntityCustomFields("customer", data.custom_fields, {
    coreValues: data as unknown as Record<string, unknown>,
    pendingTagIds,
  });
  if (!cfCheck.valid) {
    return c.json({ error: Object.values(cfCheck.errors)[0] || "Invalid custom field values" }, 400);
  }
  const hasGeo = data.lat != null && data.lng != null;
  const emailOptIn = data.email_opt_in === undefined ? 1 : (data.email_opt_in === true || data.email_opt_in === 1 ? 1 : 0);
  const smsOptIn = data.sms_opt_in === undefined ? 1 : (data.sms_opt_in === true || data.sms_opt_in === 1 ? 1 : 0);
  const rawCustomer = await get<Record<string, unknown>>(
    "INSERT INTO customers (name, email, phone, address, city, state, zip, notes, lat, lng, place_id, geocoded_at, email_opt_in, sms_opt_in, custom_fields) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
    [data.name, data.email || "", data.phone || "", data.address || "",
    data.city || "", data.state || "", data.zip || "", data.notes || "",
    data.lat ?? null, data.lng ?? null, data.place_id || "", hasGeo ? new Date().toISOString() : "", emailOptIn, smsOptIn, cfCheck.sanitizedJson]
  );
  let assignedTags: unknown[] = [];
  if (rawCustomer?.id && pendingTagIds.length > 0) {
    const actor = await resolveActorFromContext(c);
    const tagRes = await assignTagIdsToEntity("customer", String(rawCustomer.id), pendingTagIds, actor.actorName);
    if (tagRes.ok) assignedTags = tagRes.tags;
  }
  if (rawCustomer?.id) {
    triggerCustomerSync(String(rawCustomer.id));
  }
  return c.json(
    {
      ...rawCustomer!,
      custom_fields: cfCheck.sanitized,
      tags: assignedTags,
    } as z.infer<typeof CustomerSchema>,
    201,
  );
});

const updateCustomer = createRoute({
  method: "put",
  path: "/api/customers/{id}",
  request: {
    params: IdParam,
    body: {
      content: { "application/json": { schema: z.object({
        name: z.string().optional(),
        email: z.string().optional(),
        phone: z.string().optional(),
        address: z.string().optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        zip: z.string().optional(),
        notes: z.string().optional(),
        lat: z.number().nullable().optional(),
        lng: z.number().nullable().optional(),
        place_id: z.string().optional(),
        email_opt_in: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
        sms_opt_in: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
        custom_fields: z.record(z.string(), z.any()).optional(),
      }) } },
    },
  },
  responses: {
    200: { description: "Updated", content: { "application/json": { schema: OkSchema } } },
    400: { description: "Invalid custom fields", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Forbidden for role or locked field", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Customer not found", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(updateCustomer, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.jobs.create_edit");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  const existing = await get<Record<string, unknown>>("SELECT * FROM customers WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Customer not found" }, 404);
  const data = c.req.valid("json");
  const fieldPerm = await assertFieldEditPermissions({
    entityType: "customer",
    c,
    existingCore: existing,
    incomingCore: data as unknown as Record<string, unknown>,
    existingCustomJson: existing.custom_fields,
    incomingCustom: data.custom_fields || null,
  });
  if (!fieldPerm.ok) {
    return c.json({ error: fieldPerm.error }, 403);
  }
  const payload: Record<string, unknown> = { ...data };
  if (data.email_opt_in !== undefined) {
    payload.email_opt_in = data.email_opt_in === true || data.email_opt_in === 1 ? 1 : 0;
  }
  if (data.sms_opt_in !== undefined) {
    payload.sms_opt_in = data.sms_opt_in === true || data.sms_opt_in === 1 ? 1 : 0;
  }
  if (data.custom_fields !== undefined) {
    const cfCheck = await validateAndPrepareEntityCustomFields("customer", data.custom_fields, {
      coreValues: { ...existing, ...data },
      existingCustomFieldsJson: typeof existing.custom_fields === "string" ? existing.custom_fields : "{}",
      entityId: id,
    });
    if (!cfCheck.valid) {
      return c.json({ error: Object.values(cfCheck.errors)[0] || "Invalid custom field values" }, 400);
    }
    payload.custom_fields = cfCheck.sanitizedJson;
  }
  if (payload.lat != null && payload.lng != null) {
    payload.geocoded_at = new Date().toISOString();
  }
  const fields: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) {
      fields.push(`${k} = ?`);
      vals.push(v);
    }
  }
  if (fields.length > 0) {
    fields.push("updated_at = datetime('now')");
    await run(`UPDATE customers SET ${fields.join(", ")} WHERE id = ?`, [...vals, id]);
  }
  return c.json({ ok: true }, 200);
});

const deleteCustomer = createRoute({
  method: "delete",
  path: "/api/customers/{id}",
  request: { params: IdParam },
  responses: {
    409: { description: "Invalid equipment relationship", content: { "application/json": { schema: ErrorSchema } } },
    200: { description: "Deleted", content: { "application/json": { schema: OkSchema } } },
  },
});

app.openapi(deleteCustomer, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.jobs.delete");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  if (await get("SELECT id FROM sites WHERE customer_id = ? LIMIT 1", [id])) {
    return c.json({ error: "This customer has sites or equipment. Keep the customer to preserve equipment history." }, 409);
  }
  await run("DELETE FROM customers WHERE id = ?", [id]);
  return c.json({ ok: true }, 200);
});

// ── Technicians ────────────────────────────────────────────────────

const listTechnicians = createRoute({
  method: "get",
  path: "/api/technicians",
  responses: {
    200: {
      description: "All technicians",
      content: { "application/json": { schema: z.object({ technicians: z.array(TechnicianSchema) }) } },
    },
  },
});

app.openapi(listTechnicians, async (c) => {
  const technicians = await query<z.infer<typeof TechnicianSchema>>(
    `SELECT t.*, COALESCE(jc.cnt, 0) as job_count,
       u.username AS username,
       u.display_name AS user_display_name,
       u.is_active AS user_is_active,
       r.name AS user_role_name,
       v.id AS assigned_van_id,
       v.name AS assigned_van_name,
       COALESCE(wh_van.id, wh_direct.id) AS home_warehouse_id,
       COALESCE(wh_van.name, wh_direct.name) AS home_warehouse_name,
       COALESCE(wh_van.address, wh_direct.address, '') AS home_warehouse_address,
       CASE
         WHEN wh_van.id IS NOT NULL THEN 'van'
         WHEN wh_direct.id IS NOT NULL THEN 'direct'
         ELSE NULL
       END AS home_warehouse_source
     FROM technicians t
     LEFT JOIN users u ON u.id = t.user_id
     LEFT JOIN roles r ON r.id = u.role_id
     LEFT JOIN locations v ON v.id = (
       SELECT l.id FROM locations l
       WHERE l.technician_id = t.id AND l.type = 'van' AND l.active = 1
       ORDER BY l.created_at ASC, l.name ASC
       LIMIT 1
     )
     LEFT JOIN locations wh_van ON wh_van.id = v.warehouse_id
     LEFT JOIN locations wh_direct ON wh_direct.id = t.warehouse_id
     LEFT JOIN (
       SELECT technician_id, COUNT(*) as cnt
       FROM jobs
       WHERE status IN ('scheduled','confirmed','en_route','in_progress')
       GROUP BY technician_id
     ) jc ON jc.technician_id = t.id
     ORDER BY t.name ASC`,
  );
  return c.json({ technicians }, 200);
});

const listAllTechnicians = createRoute({
  method: "get",
  path: "/api/technicians/all",
  responses: {
    200: {
      description: "Active technicians (for dropdowns)",
      content: { "application/json": { schema: z.object({ technicians: z.array(z.object({ id: z.string().uuid(), name: z.string(), color: z.string() })) }) } },
    },
  },
});

app.openapi(listAllTechnicians, async (c) => {
  const technicians = await query<Pick<z.infer<typeof TechnicianSchema>, "id" | "name" | "color">>(
    "SELECT id, name, color FROM technicians WHERE active = 1 ORDER BY name ASC",
  );
  return c.json({ technicians }, 200);
});

const createTechnician = createRoute({
  method: "post",
  path: "/api/technicians",
  request: {
    body: {
      content: { "application/json": { schema: z.object({
        name: z.string(),
        email: z.string().optional(),
        phone: z.string().optional(),
        color: z.string().optional(),
        warehouse_id: z.string().uuid().nullable().optional(),
        assigned_van_id: z.string().uuid().nullable().optional(),
      }) } },
    },
  },
  responses: {
    201: { description: "Created", content: { "application/json": { schema: TechnicianSchema } } },
    400: { description: "Validation error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(createTechnician, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.fleet.manage_technicians");
  if (errorResponse) return errorResponse as never;
  const data = c.req.valid("json");
  if (data.warehouse_id) {
    const wh = await get<{ id: string; type: string }>("SELECT id, type FROM locations WHERE id = ?", [data.warehouse_id]);
    if (!wh || wh.type !== "warehouse") {
      return c.json({ error: "Selected home warehouse was not found." }, 400);
    }
  }
  if (data.assigned_van_id) {
    const van = await get<{ id: string; type: string }>("SELECT id, type FROM locations WHERE id = ?", [data.assigned_van_id]);
    if (!van || van.type !== "van") {
      return c.json({ error: "Selected van was not found." }, 400);
    }
  }
  const tech = await get<z.infer<typeof TechnicianSchema>>(
    "INSERT INTO technicians (name, email, phone, color, warehouse_id) VALUES (?, ?, ?, ?, ?) RETURNING *",
    [data.name, data.email || "", data.phone || "", data.color || "#16a34a", data.warehouse_id ?? null]
  );
  if (tech?.id && data.assigned_van_id) {
    await run("UPDATE locations SET technician_id = NULL WHERE type = 'van' AND active = 1 AND technician_id = ?", [tech.id]);
    await run("UPDATE locations SET technician_id = ?, active = 1 WHERE id = ? AND type = 'van'", [tech.id, data.assigned_van_id]);
  }
  if (tech?.id) {
    const mutationId = c.req.header("X-Mutation-Id") || null;
    void emitRealtimeEvent({
      type: "technician.updated",
      id: tech.id,
      actor_mutation_id: mutationId,
    });
    if (data.assigned_van_id || data.warehouse_id) {
      void emitRealtimeEvent({
        type: "inventory.updated",
        id: data.assigned_van_id || tech.id,
        actor_mutation_id: mutationId,
      });
    }
  }
  return c.json(tech!, 201);
});

const updateTechnician = createRoute({
  method: "put",
  path: "/api/technicians/{id}",
  request: {
    params: IdParam,
    body: {
      content: { "application/json": { schema: z.object({
        name: z.string().optional(),
        email: z.string().optional(),
        phone: z.string().optional(),
        color: z.string().optional(),
        active: z.number().int().optional(),
        warehouse_id: z.string().uuid().nullable().optional(),
        assigned_van_id: z.string().uuid().nullable().optional(),
      }) } },
    },
  },
  responses: {
    200: { description: "Updated", content: { "application/json": { schema: OkSchema } } },
    400: { description: "Validation error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(updateTechnician, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.fleet.manage_technicians");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  const data = c.req.valid("json");

  if (data.warehouse_id) {
    const wh = await get<{ id: string; type: string }>("SELECT id, type FROM locations WHERE id = ?", [data.warehouse_id]);
    if (!wh || wh.type !== "warehouse") {
      return c.json({ error: "Selected home warehouse was not found." }, 400);
    }
  }
  if (data.assigned_van_id) {
    const van = await get<{ id: string; type: string }>("SELECT id, type FROM locations WHERE id = ?", [data.assigned_van_id]);
    if (!van || van.type !== "van") {
      return c.json({ error: "Selected van was not found." }, 400);
    }
  }

  const fields: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (k === "assigned_van_id") continue;
    if (v !== undefined) {
      fields.push(`${k} = ?`);
      vals.push(v);
    }
  }
  let changed = false;
  if (fields.length > 0) {
    await run(`UPDATE technicians SET ${fields.join(", ")} WHERE id = ?`, [...vals, id]);
    changed = true;
  }

  let fleetChanged = data.warehouse_id !== undefined;
  if (data.assigned_van_id !== undefined) {
    // 1-to-1 active van per technician (unassign any previous active van first)
    await run("UPDATE locations SET technician_id = NULL WHERE type = 'van' AND active = 1 AND technician_id = ?", [id]);
    if (data.assigned_van_id) {
      await run("UPDATE locations SET technician_id = ?, active = 1 WHERE id = ? AND type = 'van'", [id, data.assigned_van_id]);
    }
    changed = true;
    fleetChanged = true;
  }

  if (changed) {
    const mutationId = c.req.header("X-Mutation-Id") || null;
    void emitRealtimeEvent({
      type: "technician.updated",
      id,
      actor_mutation_id: mutationId,
    });
    if (fleetChanged) {
      void emitRealtimeEvent({
        type: "inventory.updated",
        id: data.assigned_van_id || id,
        actor_mutation_id: mutationId,
      });
    }
  }
  return c.json({ ok: true }, 200);
});

const deleteTechnician = createRoute({
  method: "delete",
  path: "/api/technicians/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: OkSchema } } },
  },
});

app.openapi(deleteTechnician, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.fleet.manage_technicians");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  await run("DELETE FROM technicians WHERE id = ?", [id]);
  void emitRealtimeEvent({
    type: "technician.updated",
    id,
    actor_mutation_id: c.req.header("X-Mutation-Id") || null,
  });
  return c.json({ ok: true }, 200);
});

// ── Service Types ──────────────────────────────────────────────────

const listServiceTypes = createRoute({
  method: "get",
  path: "/api/service-types",
  responses: {
    200: {
      description: "All service types",
      content: { "application/json": { schema: z.object({ service_types: z.array(ServiceTypeSchema) }) } },
    },
  },
});

app.openapi(listServiceTypes, async (c) => {
  const types = await query<z.infer<typeof ServiceTypeSchema>>("SELECT * FROM service_types ORDER BY name ASC");
  const items = await query<{ id: string; service_type_id: string; label: string; sort_order: number }>(
    "SELECT id, service_type_id, label, sort_order FROM service_type_checklists ORDER BY sort_order ASC, created_at ASC",
  );
  const bySt = new Map<string, Array<{ id: string; service_type_id: string; label: string; sort_order: number }>>();
  for (const it of items) {
    const arr = bySt.get(it.service_type_id) || [];
    arr.push(it);
    bySt.set(it.service_type_id, arr);
  }
  return c.json(
    {
      service_types: types.map((t) => ({ ...t, checklist_items: bySt.get(t.id) || [] })),
    },
    200,
  );
});

const createServiceType = createRoute({
  method: "post",
  path: "/api/service-types",
  request: {
    body: {
      content: { "application/json": { schema: z.object({
        name: z.string(),
        description: z.string().optional(),
        default_duration: z.number().int().optional(),
        default_price: z.number().optional(),
        color: z.string().optional(),
      }) } },
    },
  },
  responses: {
    201: { description: "Created", content: { "application/json": { schema: ServiceTypeSchema } } },
  },
});

app.openapi(createServiceType, async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;
  const data = c.req.valid("json");
  const st = await get<z.infer<typeof ServiceTypeSchema>>(
    "INSERT INTO service_types (name, description, default_duration, default_price, color) VALUES (?, ?, ?, ?, ?) RETURNING *",
    [data.name, data.description || "", data.default_duration || 60, data.default_price || 0, data.color || "#6b7280"]
  );
  return c.json(st!, 201);
});

const updateServiceType = createRoute({
  method: "put",
  path: "/api/service-types/{id}",
  request: {
    params: IdParam,
    body: {
      content: { "application/json": { schema: z.object({
        name: z.string().optional(),
        description: z.string().optional(),
        default_duration: z.number().int().optional(),
        default_price: z.number().optional(),
        color: z.string().optional(),
      }) } },
    },
  },
  responses: {
    200: { description: "Updated", content: { "application/json": { schema: OkSchema } } },
  },
});

app.openapi(updateServiceType, async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  const data = c.req.valid("json");
  const fields: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) {
      fields.push(`${k} = ?`);
      vals.push(v);
    }
  }
  if (fields.length > 0) {
    await run(`UPDATE service_types SET ${fields.join(", ")} WHERE id = ?`, [...vals, id]);
  }
  return c.json({ ok: true }, 200);
});

const deleteServiceType = createRoute({
  method: "delete",
  path: "/api/service-types/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: OkSchema } } },
  },
});

app.openapi(deleteServiceType, async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  await run("DELETE FROM service_types WHERE id = ?", [id]);
  return c.json({ ok: true }, 200);
});

// ── Schedule (calendar view) ───────────────────────────────────────

const getSchedule = createRoute({
  method: "get",
  path: "/api/schedule",
  request: {
    query: z.object({
      start: z.string(),
      end: z.string(),
      technician_id: z.string().optional(),
    }),
  },
  responses: {
    200: {
      description: "Jobs within date range",
      content: { "application/json": { schema: z.object({ jobs: z.array(JobSchema) }) } },
    },
  },
});

app.openapi(getSchedule, async (c) => {
  await Promise.all([generateDueRecurringJobs(), ensureDispatchNotesSchema()]);
  const q = c.req.valid("query");
  const [session, allowDispatchNotes] = await Promise.all([
    resolveAuthSession(c),
    canAccessDispatchNotes(c),
  ]);
  let where = "WHERE j.scheduled_date >= ? AND j.scheduled_date <= ?";
  const params: unknown[] = [q.start, q.end];
  const effectiveTechId =
    isFieldScopedSession(session) ? session!.technicianId : q.technician_id;
  if (effectiveTechId) {
    where +=
      " AND (j.technician_id = ? OR EXISTS (SELECT 1 FROM job_technicians jt WHERE jt.job_id = j.id AND jt.technician_id = ?))";
    params.push(effectiveTechId, effectiveTechId);
  }
  const rawJobs = await query<Record<string, unknown>>(
    `SELECT j.*, c.name as customer_name, c.phone as customer_phone,
       c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip,
       t.name as technician_name, t.color as technician_color,
       st.name as service_type_name, st.color as service_type_color
     FROM jobs j
     LEFT JOIN customers c ON j.customer_id = c.id
     LEFT JOIN technicians t ON j.technician_id = t.id
     LEFT JOIN service_types st ON j.service_type_id = st.id
     ${where}
     ORDER BY j.scheduled_date ASC, j.scheduled_time ASC`,
    params
  );
  const [tagMap, withHelpers] = await Promise.all([
    getEntityTagsMap("job", rawJobs.map((j) => String(j.id))),
    attachHelpersToJobs(rawJobs),
  ]);
  const jobs = applyDispatchNotesVisibilityList(
    withHelpers.map((j) => ({
      ...j,
      custom_fields: parseCustomFieldsJson(j.custom_fields),
      tags: tagMap.get(String(j.id)) || [],
    })),
    allowDispatchNotes,
  ) as z.infer<typeof JobSchema>[];
  return c.json({ jobs }, 200);
});

// ── Job Checklist ──────────────────────────────────────────────────

const addChecklistItem = createRoute({
  method: "post",
  path: "/api/jobs/{id}/checklist",
  request: {
    params: IdParam,
    body: { content: { "application/json": { schema: z.object({ label: z.string() }) } } },
  },
  responses: {
    201: { description: "Added", content: { "application/json": { schema: OkSchema } } },
  },
});

app.openapi(addChecklistItem, async (c) => {
  const { id } = c.req.valid("param");
  const { label } = c.req.valid("json");
  const maxOrder = await get<{ m: number }>("SELECT COALESCE(MAX(sort_order), 0) as m FROM job_checklist WHERE job_id = ?", [id]);
  await run("INSERT INTO job_checklist (job_id, label, sort_order) VALUES (?, ?, ?)", [id, label, (maxOrder?.m || 0) + 1]);
  await markServiceReportUpdatedIfPublished(id);
  return c.json({ ok: true }, 201);
});

const toggleChecklistItem = createRoute({
  method: "put",
  path: "/api/checklist/{id}",
  request: {
    params: IdParam,
    body: {
      required: false,
      content: {
        "application/json": {
          schema: z.object({
            checked: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Toggled", content: { "application/json": { schema: OkSchema } } },
  },
});

app.openapi(toggleChecklistItem, async (c) => {
  const { id } = c.req.valid("param");
  const itemRow = await get<{ job_id: string }>("SELECT job_id FROM job_checklist WHERE id = ?", [id]);
  let explicitChecked: number | null = null;
  try {
    const raw = await c.req.json<{ checked?: boolean | number }>();
    if (raw && typeof raw === "object" && raw.checked !== undefined) {
      explicitChecked = raw.checked ? 1 : 0;
    }
  } catch {
    // Empty body falls back to toggling current state.
  }
  if (explicitChecked !== null) {
    await run("UPDATE job_checklist SET checked = ? WHERE id = ?", [explicitChecked, id]);
  } else {
    await run("UPDATE job_checklist SET checked = CASE WHEN checked = 0 THEN 1 ELSE 0 END WHERE id = ?", [id]);
  }
  if (itemRow?.job_id) await markServiceReportUpdatedIfPublished(itemRow.job_id);
  return c.json({ ok: true }, 200);
});

const deleteChecklistItem = createRoute({
  method: "delete",
  path: "/api/checklist/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: OkSchema } } },
  },
});

app.openapi(deleteChecklistItem, async (c) => {
  const { id } = c.req.valid("param");
  const itemRow = await get<{ job_id: string }>("SELECT job_id FROM job_checklist WHERE id = ?", [id]);
  await run("DELETE FROM job_checklist WHERE id = ?", [id]);
  if (itemRow?.job_id) await markServiceReportUpdatedIfPublished(itemRow.job_id);
  return c.json({ ok: true }, 200);
});

// ── Materials ──────────────────────────────────────────────────────

const listMaterials = createRoute({
  method: "get",
  path: "/api/materials",
  responses: {
    200: {
      description: "All materials",
      content: { "application/json": { schema: z.any() } },
    },
  },
});

app.openapi(listMaterials, async (c) => {
  await ensureInventoryPricingSchema();
  const rows = await query<Record<string, unknown>>(
    "SELECT * FROM materials ORDER BY CASE WHEN COALESCE(part_number, '') != '' THEN 0 ELSE 1 END, name ASC",
  );
  const [boxQtyMap, unitSummaryMap, tagMap] = await Promise.all([
    getUnconfirmedBoxQuantitiesMap(),
    getPartUnitSummaryMap(),
    getEntityTagsMap("inventory", rows.map((m) => String(m.id))),
  ]);
  const materials = rows.map((m) => {
    const id = String(m.id);
    const boxSummary = boxQtyMap.get(id);
    const unitSummary = unitSummaryMap.get(id);
    const withTechQty = Math.max(boxSummary?.with_tech_qty ?? 0, (unitSummary?.with_tech_units ?? 0) + (unitSummary?.awaiting_return_units ?? 0));
    const awaitingReturnQty = Math.max(boxSummary?.awaiting_return_qty ?? 0, unitSummary?.awaiting_return_units ?? 0);
    const listPrice = sanitizeNullablePositivePrice(m.list_price);
    const pricingMode = normalizePricingMode(m.pricing_mode);
    const storedRetail = Number(m.retail_price || 0);
    const effectiveRetail =
      storedRetail > 0
        ? storedRetail
        : listPrice != null && listPrice > 0
          ? listPrice
          : Number(m.unit_cost || 0);
    return {
      ...m,
      list_price: listPrice,
      pricing_mode: pricingMode,
      retail_price: effectiveRetail,
      custom_fields: parseCustomFieldsJson(m.custom_fields),
      tags: tagMap.get(id) || [],
      part_code: String(m.part_code || ""),
      part_number: String(m.part_number || ""),
      supplier: String(m.supplier || ""),
      with_tech_qty: withTechQty,
      awaiting_return_qty: awaitingReturnQty,
      active_box_refs: boxSummary?.active_boxes ?? [],
      total_units: unitSummary?.total_units ?? 0,
      in_stock_units: unitSummary?.in_stock_units ?? 0,
      rma_open_units: unitSummary?.rma_open_units ?? 0,
      used_units: unitSummary?.used_units ?? 0,
    };
  });
  const allowCosts = await canViewWholesaleCosts(c);
  return c.json({ materials: redactWholesaleFields(materials, allowCosts) }, 200);
});

const createMaterial = createRoute({
  method: "post",
  path: "/api/materials",
  request: {
    body: { content: { "application/json": { schema: z.object({
      part_code: z.string().optional(),
      name: z.string(),
      sku: z.string().optional(),
      part_number: z.string().optional(),
      supplier: z.string().optional(),
      distributor_invoice_number: z.string().optional(),
      location_id: z.string().uuid().nullable().optional(),
      reorder_point: z.number().optional(),
      unit: z.string().optional(),
      unit_cost: z.number().optional(),
      list_price: z.number().min(0).nullable().optional(),
      retail_price: z.number().min(0).optional(),
      markup_pct: z.number().nullable().optional(),
      pricing_mode: z.enum(["msrp", "custom_markup", "custom_price"]).optional(),
      in_stock: z.number().optional(),
      custom_fields: z.record(z.string(), z.any()).optional(),
      tag_ids: z.array(z.string().uuid()).max(50).optional(),
    }) } } },
  },
  responses: {
    201: { description: "Created", content: { "application/json": { schema: z.any() } } },
    400: { description: "Invalid custom fields", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Forbidden for role or locked field", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(createMaterial, async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
  if (errorResponse) return errorResponse as never;
  await ensureInventoryPricingSchema();
  const data = c.req.valid("json");
  const allowCosts = await canViewPartCost(c);
  const badCostFields = findUnauthorizedCostWriteFields(data as unknown as Record<string, unknown>, allowCosts);
  if (badCostFields.length > 0) {
    return c.json({ error: `Permission denied: cannot set restricted cost field(s): ${badCostFields.join(", ")}` }, 403);
  }
  const fieldPerm = await assertFieldEditPermissions({
    entityType: "inventory",
    c,
    incomingCore: data as unknown as Record<string, unknown>,
    incomingCustom: data.custom_fields || null,
    isCreate: true,
  });
  if (!fieldPerm.ok) {
    return c.json({ error: fieldPerm.error }, 403);
  }
  const canAssignTags = !session || session.effectivePermissions["action.tags.assign"] === true;
  const pendingTagIds = canAssignTags && Array.isArray(data.tag_ids) ? data.tag_ids : [];
  const cfCheck = await validateAndPrepareEntityCustomFields("inventory", data.custom_fields, {
    coreValues: data as unknown as Record<string, unknown>,
    pendingTagIds,
  });
  if (!cfCheck.valid) {
    return c.json({ error: Object.values(cfCheck.errors)[0] || "Invalid custom field values" }, 400);
  }
  const partCode = data.part_code?.trim() || await nextPartCode();
  const resolvedPricing = resolveMaterialPricingOnCreate({
    unitCost: data.unit_cost,
    listPrice: data.list_price,
    retailPrice: data.retail_price,
    markupPct: data.markup_pct,
    pricingMode: data.pricing_mode,
    allowCostWrite: allowCosts,
  });
  const created = await get<Record<string, unknown>>(
    "INSERT INTO materials (part_code, name, sku, part_number, supplier, reorder_point, unit, unit_cost, list_price, retail_price, markup_pct, pricing_mode, in_stock, custom_fields) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
    [
      partCode,
      data.name,
      data.sku || "",
      data.part_number || "",
      data.supplier || "",
      data.reorder_point ?? 5,
      data.unit || "ea",
      resolvedPricing.unit_cost,
      resolvedPricing.list_price,
      resolvedPricing.retail_price,
      resolvedPricing.markup_pct,
      resolvedPricing.pricing_mode,
      data.in_stock || 0,
      cfCheck.sanitizedJson,
    ],
  );
  const actor = await resolveActorFromContext(c);
  let assignedTags: unknown[] = [];
  if (created?.id && pendingTagIds.length > 0) {
    const tagRes = await assignTagIdsToEntity("inventory", String(created.id), pendingTagIds, actor.actorName);
    if (tagRes.ok) assignedTags = tagRes.tags;
  }
  let mintedUnits: Array<Record<string, unknown>> = [];
  if (created?.id && (data.in_stock || 0) > 0) {
    let targetLocId = data.location_id ?? null;
    if (!targetLocId) {
      const wh = await get<{ id: string }>("SELECT id FROM locations WHERE type = 'warehouse' ORDER BY created_at ASC LIMIT 1");
      targetLocId = wh?.id ?? null;
    }
    if (targetLocId) {
      await run(
        "INSERT OR IGNORE INTO location_stock (location_id, material_id, quantity) VALUES (?, ?, ?)",
        [targetLocId, created.id, data.in_stock || 0],
      );
    }
    mintedUnits = await mintPartUnits({
      materialId: String(created.id),
      qty: Number(data.in_stock || 0),
      distributorName: data.supplier || "",
      distributorInvoiceNumber: data.distributor_invoice_number || "",
      unitCost: resolvedPricing.unit_cost,
      listPrice: resolvedPricing.list_price,
      locationId: targetLocId,
      actorName: actor.actorName,
    });
  }
  if (created?.id) {
    void emitRealtimeEvent({ type: "inventory.updated", id: String(created.id) });
  }
  return c.json(
    {
      ok: true,
      material: redactWholesaleFields({ ...created!, custom_fields: cfCheck.sanitized, tags: assignedTags }, allowCosts),
      minted_units: redactWholesaleFields(mintedUnits, allowCosts),
    },
    201,
  );
});

const updateMaterial = createRoute({
  method: "put",
  path: "/api/materials/{id}",
  request: {
    params: IdParam,
    body: { content: { "application/json": { schema: z.object({
      part_code: z.string().optional(),
      name: z.string().optional(),
      sku: z.string().optional(),
      part_number: z.string().optional(),
      supplier: z.string().optional(),
      reorder_point: z.number().optional(),
      unit: z.string().optional(),
      unit_cost: z.number().optional(),
      list_price: z.number().min(0).nullable().optional(),
      retail_price: z.number().min(0).optional(),
      markup_pct: z.number().nullable().optional(),
      pricing_mode: z.enum(["msrp", "custom_markup", "custom_price"]).optional(),
      in_stock: z.number().optional(),
      custom_fields: z.record(z.string(), z.any()).optional(),
    }) } } },
  },
  responses: {
    200: { description: "Updated", content: { "application/json": { schema: OkSchema } } },
    400: { description: "Invalid custom fields", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Forbidden for role or locked field", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Material not found", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(updateMaterial, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
  if (errorResponse) return errorResponse as never;
  await ensureInventoryPricingSchema();
  const { id } = c.req.valid("param");
  const existing = await get<Record<string, unknown>>("SELECT * FROM materials WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Part not found" }, 404);
  const data = c.req.valid("json");
  const allowCosts = await canViewPartCost(c);
  const badCostFields = findUnauthorizedCostWriteFields(data as unknown as Record<string, unknown>, allowCosts);
  if (badCostFields.length > 0) {
    return c.json({ error: `Permission denied: cannot modify restricted cost field(s): ${badCostFields.join(", ")}` }, 403);
  }
  const fieldPerm = await assertFieldEditPermissions({
    entityType: "inventory",
    c,
    existingCore: existing,
    incomingCore: data as unknown as Record<string, unknown>,
    existingCustomJson: existing.custom_fields,
    incomingCustom: data.custom_fields || null,
  });
  if (!fieldPerm.ok) {
    return c.json({ error: fieldPerm.error }, 403);
  }
  const payload: Record<string, unknown> = { ...data };
  const touchedPricing =
    data.unit_cost !== undefined ||
    data.list_price !== undefined ||
    data.retail_price !== undefined ||
    data.markup_pct !== undefined ||
    data.pricing_mode !== undefined;
  if (touchedPricing) {
    const resolvedPricing = resolveMaterialPricingOnUpdate(
      {
        unit_cost: Number(existing.unit_cost || 0),
        retail_price: Number(existing.retail_price || 0),
        list_price: sanitizeNullablePositivePrice(existing.list_price),
        markup_pct:
          existing.markup_pct !== null && existing.markup_pct !== undefined ? Number(existing.markup_pct) : null,
        pricing_mode: normalizePricingMode(existing.pricing_mode),
      },
      {
        unit_cost: data.unit_cost,
        list_price: data.list_price,
        retail_price: data.retail_price,
        markup_pct: data.markup_pct,
        pricing_mode: data.pricing_mode,
      },
      allowCosts,
    );
    if (allowCosts) {
      payload.unit_cost = resolvedPricing.unit_cost;
      payload.markup_pct = resolvedPricing.markup_pct;
    } else {
      delete payload.unit_cost;
      delete payload.markup_pct;
    }
    payload.list_price = resolvedPricing.list_price;
    payload.retail_price = resolvedPricing.retail_price;
    payload.pricing_mode = resolvedPricing.pricing_mode;
  }
  if (data.custom_fields !== undefined) {
    const cfCheck = await validateAndPrepareEntityCustomFields("inventory", data.custom_fields, {
      coreValues: { ...existing, ...data },
      existingCustomFieldsJson: typeof existing.custom_fields === "string" ? existing.custom_fields : "{}",
      entityId: id,
    });
    if (!cfCheck.valid) {
      return c.json({ error: Object.values(cfCheck.errors)[0] || "Invalid custom field values" }, 400);
    }
    payload.custom_fields = cfCheck.sanitizedJson;
  }
  const fields: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) { fields.push(`${k} = ?`); vals.push(v); }
  }
  if (fields.length > 0) {
    await run(`UPDATE materials SET ${fields.join(", ")} WHERE id = ?`, [...vals, id]);
    void emitRealtimeEvent({ type: "inventory.updated", id });
  }
  return c.json({ ok: true }, 200);
});

const deleteMaterial = createRoute({
  method: "delete",
  path: "/api/materials/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: OkSchema } } },
  },
});

app.openapi(deleteMaterial, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  await run("DELETE FROM materials WHERE id = ?", [id]);
  void emitRealtimeEvent({ type: "inventory.updated", id });
  return c.json({ ok: true }, 200);
});

// ── Job Materials ──────────────────────────────────────────────────

const addJobMaterial = createRoute({
  method: "post",
  path: "/api/jobs/{id}/materials",
  request: {
    params: IdParam,
    body: { content: { "application/json": { schema: z.object({
      material_id: z.string().uuid(),
      quantity: z.number(),
      unit_cost: z.number().optional(),
      retail_price: z.number().min(0).optional(),
      part_billing_mode: z.enum(["customer_billable", "payer_billable", "distributor_rma", "no_charge"]).optional(),
    }) } } },
  },
  responses: {
    201: { description: "Added", content: { "application/json": { schema: OkSchema } } },
    403: { description: "Forbidden cost override", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(addJobMaterial, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.inventory.scan_use");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  const data = c.req.valid("json");
  const allowCosts = await canViewPartCost(c);
  const badCostFields = findUnauthorizedCostWriteFields(data as unknown as Record<string, unknown>, allowCosts);
  if (badCostFields.length > 0) {
    return c.json({ error: `Permission denied: cannot set restricted cost field(s): ${badCostFields.join(", ")}` }, 403);
  }
  const jobBilling = await get<{ billing_mode: string }>(
    "SELECT COALESCE(billing_mode, 'cod') AS billing_mode FROM jobs WHERE id = ?",
    [id],
  );
  const partBillingMode = data.part_billing_mode || defaultPartBillingModeForJob(jobBilling?.billing_mode || "cod");
  const mat = await get<{ name: string; unit: string; unit_cost: number; retail_price: number }>(
    "SELECT name, unit, unit_cost, COALESCE(retail_price, 0) AS retail_price FROM materials WHERE id = ?",
    [data.material_id],
  );
  const cost = allowCosts && data.unit_cost !== undefined ? data.unit_cost : (mat?.unit_cost || 0);
  const baseRetail = Number(mat?.retail_price || 0) > 0 ? Number(mat?.retail_price) : cost;
  const retail =
    data.retail_price !== undefined && (data.retail_price > 0 || (allowCosts && data.retail_price === 0))
      ? data.retail_price
      : baseRetail;
  const insertedJm = await get<{ id: string }>(
    "INSERT INTO job_materials (job_id, material_id, quantity, unit_cost, unit_cost_snapshot, retail_price_snapshot, part_billing_mode, occurred_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now')) RETURNING id",
    [id, data.material_id, data.quantity, cost, cost, retail, partBillingMode],
  );
  // Automatically deduct logged quantity from technician's assigned van stock (or Main Warehouse fallback)
  await deductTechnicianVanStock(id, data.material_id, data.quantity);
  // Bidirectional Parts Used -> Draft Invoice sync (links existing quote line or appends/spawns Draft)
  await syncUsedPartToDraftInvoice({
    jobId: id,
    materialId: data.material_id,
    description: mat?.name || "Used Part",
    quantity: data.quantity,
    unitPrice: retail,
    unitCost: cost,
    partBillingMode,
    sourcePartLogId: insertedJm?.id ?? null,
  });
  const actor = await resolveActorFromContext(c);
  await recordJobAudit({
    jobId: id,
    actorName: actor.actorName,
    actorRole: actor.actorRole,
    action: "material_added",
    summary: `Added ${data.quantity} ${mat?.unit || "ea"} of ${mat?.name || "material"}`,
    changes: [{ field: "materials", label: "Material Added", before: "—", after: `${data.quantity} ${mat?.unit || "ea"} × ${mat?.name || "Material"}` }],
  });
  void emitRealtimeEvent({ type: "ticket.part_added", id });
  void emitRealtimeEvent({ type: "inventory.updated", id: data.material_id });
  return c.json({ ok: true }, 201);
});

const deleteJobMaterial = createRoute({
  method: "delete",
  path: "/api/job-materials/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: OkSchema } } },
    409: { description: "Already billed on issued invoice", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(deleteJobMaterial, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.inventory.scan_use");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  const existing = await get<{ job_id: string; material_id: string; quantity: number; material_name: string }>(
    `SELECT jm.job_id, jm.material_id, jm.quantity, COALESCE(m.name, 'Material') as material_name
     FROM job_materials jm LEFT JOIN materials m ON m.id = jm.material_id WHERE jm.id = ?`,
    [id],
  );
  if (existing?.job_id) {
    const unsync = await unsyncUsedPartFromInvoice({
      jobId: existing.job_id,
      materialId: existing.material_id,
      sourcePartLogId: id,
      quantity: existing.quantity,
    });
    if (unsync.blocked) {
      return c.json({ error: unsync.message || "Part is billed on an issued invoice." }, 409) as never;
    }
  }
  await run("DELETE FROM job_materials WHERE id = ?", [id]);
  if (existing?.job_id) {
    const actor = await resolveActorFromContext(c);
    await recordJobAudit({
      jobId: existing.job_id,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      action: "material_removed",
      summary: `Removed ${existing.quantity} × ${existing.material_name}`,
      changes: [{ field: "materials", label: "Material Removed", before: `${existing.quantity} × ${existing.material_name}`, after: "Removed" }],
    });
  }
  return c.json({ ok: true }, 200);
});

// ── Invoices ───────────────────────────────────────────────────────

const listInvoices = createRoute({
  method: "get",
  path: "/api/invoices",
  request: {
    query: z.object({
      page: z.string().optional(),
      limit: z.string().optional(),
      status: z.string().optional(),
      search: z.string().optional(),
      bill_to_type: z.enum(["customer", "payer", "all"]).optional(),
    }),
  },
  responses: {
    200: {
      description: "Paginated invoice list",
      content: { "application/json": { schema: z.object({
        invoices: z.array(z.any()),
        total: z.number().int(),
      }) } },
    },
  },
});

app.openapi(listInvoices, async (c) => {
  await sweepOverdueInvoices();
  const q = c.req.valid("query");
  const session = await resolveAuthSession(c);
  const page = parseInt(q.page || "1", 10);
  const limit = parseInt(q.limit || "50", 10);
  const offset = (page - 1) * limit;

  let where = "WHERE 1=1";
  const params: unknown[] = [];
  if (q.status) { where += " AND i.status = ?"; params.push(q.status); }
  if (q.search) {
    where += " AND (i.identifier LIKE ? OR c.name LIKE ?)";
    const s = `%${q.search}%`;
    params.push(s, s);
  }
  if (isFieldScopedSession(session)) {
    where += " AND COALESCE(i.bill_to_type, 'customer') = 'customer'";
    where += " AND EXISTS (SELECT 1 FROM jobs j2 WHERE j2.id = i.job_id AND j2.technician_id = ?)";
    params.push(session!.technicianId);
  } else if (q.bill_to_type === "customer" || q.bill_to_type === "payer") {
    where += " AND COALESCE(i.bill_to_type, 'customer') = ?";
    params.push(q.bill_to_type);
  }

  const countRow = await get<{ count: number }>(
    `SELECT COUNT(*) as count FROM invoices i LEFT JOIN customers c ON i.customer_id = c.id ${where}`, params
  );
  const invoices = await query<Record<string, unknown>>(
    `SELECT i.*, c.name as customer_name, j.identifier as job_identifier
     FROM invoices i
     LEFT JOIN customers c ON i.customer_id = c.id
     LEFT JOIN jobs j ON i.job_id = j.id
     ${where}
     ORDER BY i.created_at DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  const enriched = [];
  for (const inv of invoices) {
    const summary = await getInvoicePaymentSummary(
      String(inv.id),
      Number(inv.total || 0),
      String(inv.status || "draft"),
    );
    enriched.push({
      ...inv,
      ...summary,
      subtotal_cents: Math.round(Number(inv.subtotal || 0) * 100),
      tax_cents: Math.round(Number(inv.tax_amount || 0) * 100),
      total_cents: Math.max(0, Math.round(Number(inv.total || 0) * 100)),
      amount_paid_cents: Math.max(0, Math.round(Number(summary.amount_paid || 0) * 100)),
      balance_due_cents: Math.max(0, Math.round(Number(summary.balance_due || 0) * 100)),
    });
  }
  return c.json({ invoices: enriched, total: countRow?.count || 0 }, 200);
});

const getInvoice = createRoute({
  method: "get",
  path: "/api/invoices/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Invoice detail", content: { "application/json": { schema: z.object({ invoice: z.any() }) } } },
    403: { description: "Forbidden for role", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(getInvoice, async (c) => {
  const { id } = c.req.valid("param");
  const session = await resolveAuthSession(c);
  const invoice = await loadEnrichedInvoiceDetail(id);
  if (!invoice) return c.json({ error: "Invoice not found" }, 404);
  if (isFieldScopedSession(session) && String((invoice as Record<string, unknown>).bill_to_type || "customer") === "payer") {
    return c.json({ error: "Forbidden: payer claims are managed by office staff." }, 403);
  }
  return c.json({ invoice }, 200);
});

const createInvoice = createRoute({
  method: "post",
  path: "/api/invoices",
  request: {
    body: { content: { "application/json": { schema: z.object({
      customer_id: z.string().uuid(),
      job_id: z.string().uuid().nullable().optional(),
      tax_rate: z.number().optional(),
      notes: z.string().optional(),
      due_date: z.string().optional(),
      lines: z.array(z.object({
        description: z.string(),
        quantity: z.number(),
        unit_price: z.number(),
      })).default([]),
    }) } } },
  },
  responses: {
    201: { description: "Created", content: { "application/json": { schema: z.any() } } },
  },
});

app.openapi(createInvoice, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.quotes.create_send");
  if (errorResponse) return errorResponse as never;
  const data = c.req.valid("json");
  const identifier = await nextInvoiceIdentifier();
  const ws = await getWorkspaceSettings();
  const taxRate = data.tax_rate !== undefined ? data.tax_rate : ws.default_tax_rate;
  const dueDate =
    data.due_date ||
    new Date(Date.now() + ws.default_payment_terms_days * 86400000).toISOString().split("T")[0];

  let subtotal = 0;
  for (const line of data.lines) {
    subtotal += line.quantity * line.unit_price;
  }
  const taxAmount = Math.round(subtotal * (taxRate / 100) * 100) / 100;
  const total = Math.round((subtotal + taxAmount) * 100) / 100;

  await run(
    `INSERT INTO invoices (identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date)
     VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
    [identifier, data.customer_id, data.job_id ?? null,
    subtotal, taxRate, taxAmount, total,
    data.notes || "", dueDate]
  );

  const invoice = await get<{ id: string }>("SELECT id FROM invoices WHERE identifier = ?", [identifier]);
  for (const line of data.lines) {
    const lineTotal = line.quantity * line.unit_price;
    await run(
      "INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total) VALUES (?, ?, ?, ?, ?)",
      [invoice!.id, line.description, line.quantity, line.unit_price, lineTotal]
    );
  }

  const result = await get<Record<string, unknown>>(
    `SELECT i.*, c.name as customer_name FROM invoices i
     LEFT JOIN customers c ON i.customer_id = c.id WHERE i.id = ?`, [invoice!.id]
  );
  return c.json(result!, 201);
});

const updateInvoice = createRoute({
  method: "put",
  path: "/api/invoices/{id}",
  request: {
    params: IdParam,
    body: { content: { "application/json": { schema: z.object({
      status: z.string().optional(),
      notes: z.string().optional(),
      due_date: z.string().optional(),
      paid_date: z.string().optional(),
      tax_rate: z.number().min(0).max(30).optional(),
    }) } } },
  },
  responses: {
    200: { description: "Updated", content: { "application/json": { schema: OkSchema } } },
    400: { description: "Invalid status transition", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(updateInvoice, async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.quotes.create_send");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  const data = c.req.valid("json");
  const existing = await get<{
    identifier: string;
    customer_id: string;
    job_id: string | null;
    status: string;
    total: number;
    due_date: string;
    bill_to_type: string;
    auth_status: string;
  }>(
    "SELECT identifier, customer_id, job_id, status, total, due_date, COALESCE(bill_to_type, 'customer') AS bill_to_type, COALESCE(auth_status, 'none') AS auth_status FROM invoices WHERE id = ?",
    [id],
  );
  if (!existing) return c.json({ error: "Invoice not found" }, 404);
  if (existing.bill_to_type === "payer" && isFieldScopedSession(session)) {
    return c.json({ error: "Forbidden: payer claims are managed by office staff." }, 403) as never;
  }

  // Enforce Part 7 ledger-driven status: block direct manual overrides to paid/partial/unpaid/cancelled
  if (data.status !== undefined && data.status !== existing.status) {
    if (data.status === "paid" || data.status === "partial" || data.status === "unpaid") {
      return c.json(
        { error: "Invoice payment status is derived automatically from recorded payments. Record a payment or credit instead." },
        400,
      );
    }
    if (data.status === "cancelled") {
      return c.json(
        { error: "Use POST /api/invoices/:id/cancel with a reason to cancel or void an invoice safely." },
        400,
      );
    }
    if (data.status === "draft") {
      return c.json(
        { error: "Use POST /api/invoices/:id/reopen-draft to reopen an unpaid invoice to Draft." },
        400,
      );
    }
  }

  if (data.tax_rate !== undefined && existing.status !== "draft") {
    return c.json({ error: "Tax rate can only be modified while the invoice is in Draft status." }, 400);
  }

  const fields: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) { fields.push(`${k} = ?`); vals.push(v); }
  }
  if (existing.bill_to_type === "payer" && data.status === "sent" && existing.status !== "sent") {
    fields.push("auth_status = 'claim_submitted'");
    fields.push("submitted_at = CASE WHEN COALESCE(submitted_at, '') = '' THEN datetime('now') ELSE submitted_at END");
  }
  if (fields.length > 0) {
    fields.push("updated_at = datetime('now')");
    await run(`UPDATE invoices SET ${fields.join(", ")} WHERE id = ?`, [...vals, id]);
  }
  if (data.tax_rate !== undefined) {
    await recalculateInvoiceTotals(id);
  }
  if (existing.job_id && data.status === "sent" && existing.status === "draft" && existing.bill_to_type === "customer") {
    await recalculateTicketPaymentState(existing.job_id);
  }

  const reqOrigin = new URL(c.req.url).origin;
  if (data.status === "sent" && existing.status !== "sent") {
    if (existing.bill_to_type === "payer") {
      // Zero outbound customer/payer communications for payer invoices: internal AR + Bigcapital only.
      triggerPayerInvoiceSync(id);
    } else if (existing.job_id) {
      const jobBilling = await get<{ billing_mode: string }>(
        "SELECT COALESCE(billing_mode, 'cod') AS billing_mode FROM jobs WHERE id = ?",
        [existing.job_id],
      );
      const suppressZeroNonCod =
        (jobBilling?.billing_mode || "cod") !== "cod" && Number(existing.total || 0) <= 0.001;
      if (!suppressZeroNonCod) {
        const ws = await getWorkspaceSettings();
        const cur = ws.currency_symbol || "$";
        void triggerCustomerNotification({
          jobId: existing.job_id,
          templateKey: "invoice_sent",
          amountDue: `${cur}${Number(existing.total || 0).toFixed(2)}`,
          origin: reqOrigin,
          triggeredBy: "system",
          onlyIfAutoEnabled: true,
          postToPortalThread: true,
        });
        await scheduleReviewRequestForInvoice({
          invoiceId: id,
          triggerEvent: "invoice_sent",
          origin: resolveRequestPublicOrigin(c),
        });
      }
    }
  }
  if (data.status === "overdue" && existing.status !== "overdue") {
    void emitWebhookEvent("invoice.overdue", {
      invoice_id: id,
      identifier: existing.identifier,
      customer_id: existing.customer_id,
      total: existing.total,
      due_date: data.due_date || existing.due_date,
    });
  }
  return c.json({ ok: true }, 200);
});

const deleteInvoice = createRoute({
  method: "delete",
  path: "/api/invoices/{id}",
  request: { params: IdParam },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: OkSchema } } },
    409: { description: "Blocked by safety guard", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(deleteInvoice, async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.jobs.delete");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");

  const existing = await get<{
    id: string;
    identifier: string;
    status: string;
    job_id: string | null;
    source_quote_id: string | null;
  }>("SELECT id, identifier, status, job_id, source_quote_id FROM invoices WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Invoice not found." }, 404) as never;

  const guards = await inspectInvoiceSafetyGuards(id);

  // Part 1.2: Allow deleting ONLY when status = 'draft' AND amount_paid_cents === 0
  if (existing.status !== "draft") {
    return c.json(
      {
        error: `Only Draft invoices can be deleted (${existing.identifier} is ${existing.status}). Cancel / Void issued invoices instead so billing history stays auditable.`,
      },
      409,
    ) as never;
  }
  if (guards.has_succeeded_payments) {
    return c.json(
      {
        error: `Cannot delete ${existing.identifier} because it has $${(guards.paid_cents / 100).toFixed(2)} in succeeded payments.`,
      },
      409,
    ) as never;
  }

  // Part 1.3: Used-part guard on Draft deletion
  const unlinkConfirmed =
    c.req.query("unlink_used_parts") === "true" ||
    c.req.query("confirm_unlink_used_parts") === "true";

  if (guards.unbilled_used_parts.length > 0 && !unlinkConfirmed) {
    return c.json(
      {
        error: `This Draft contains ${guards.unbilled_used_parts.length} locked Used Part(s) (${guards.unbilled_used_parts.map((p) => p.description).slice(0, 3).join(", ")}) not billed on any other invoice. Return/un-use the part in Parts first, or confirm deleting the Draft and unlinking the part back to unbilled Used status for office review.`,
        requires_confirmation: true,
        requires_unlink_confirmation: true,
        unbilled_used_parts: guards.unbilled_used_parts,
        duplicate_used_parts: guards.duplicate_used_parts,
      },
      409,
    ) as never;
  }

  let revertedQuoteId: string | null = null;
  runInTransactionSync((db) => {
    // Part 1.4: Clear quote link & revert converted quote cleanly back to approved
    const linkedQuote = db
      .prepare("SELECT id, status FROM quotes WHERE converted_invoice_id = ? OR (? IS NOT NULL AND id = ?) LIMIT 1")
      .get(id, existing.source_quote_id ?? null, existing.source_quote_id ?? null) as
      | { id: string; status: string }
      | undefined;

    if (linkedQuote) {
      db.prepare(
        `UPDATE quotes
         SET converted_invoice_id = NULL,
             status = CASE WHEN status = 'converted' THEN 'approved' ELSE status END,
             updated_at = datetime('now')
         WHERE id = ?`,
      ).run(linkedQuote.id);
      revertedQuoteId = linkedQuote.id;
    }

    if (existing.job_id && guards.unbilled_used_parts.length > 0 && unlinkConfirmed) {
      const partNames = guards.unbilled_used_parts.map((p) => p.description).slice(0, 4).join(", ");
      db.prepare("INSERT INTO job_notes (job_id, content, created_by) VALUES (?, ?, ?)").run(
        existing.job_id,
        `Office Review: Draft ${existing.identifier} deleted; ${guards.unbilled_used_parts.length} used part(s) (${partNames}) unlinked back to unbilled Used status.`,
        session?.displayName || session?.username || "Office",
      );
    }

    db.prepare("DELETE FROM invoices WHERE id = ?").run(id);
  });

  if (existing.job_id) {
    await recalculateTicketPaymentState(existing.job_id);
  }
  return c.json(
    {
      ok: true,
      deleted_identifier: existing.identifier,
      reverted_quote_id: revertedQuoteId,
      unlinked_used_parts: guards.unbilled_used_parts.length,
      unlinked_used_parts_count: guards.unbilled_used_parts.length,
      duplicate_used_parts: guards.duplicate_used_parts,
    },
    200,
  );
});

// ── Create invoice from job ────────────────────────────────────────

const invoiceFromJob = createRoute({
  method: "post",
  path: "/api/jobs/{id}/invoice",
  request: { params: IdParam },
  responses: {
    201: { description: "Invoice created from job", content: { "application/json": { schema: z.any() } } },
    404: { description: "Not found", content: { "application/json": { schema: ErrorSchema } } },
  },
});

app.openapi(invoiceFromJob, async (c) => {
  const { errorResponse } = await checkPermission(c, "action.quotes.create_send");
  if (errorResponse) return errorResponse as never;
  const { id } = c.req.valid("param");
  const job = await get<z.infer<typeof JobSchema>>(
    `SELECT j.*, st.name as service_type_name FROM jobs j
     LEFT JOIN service_types st ON j.service_type_id = st.id WHERE j.id = ?`, [id]
  );
  if (!job) return c.json({ error: "Job not found" }, 404);

  // Check if an open unquoted Customer Draft invoice already exists on this job
  // (e.g. auto-spawned by syncUsedPartToDraftInvoice when parts were logged).
  const openDraft = await get<{ id: string; identifier: string }>(
    `SELECT id, identifier FROM invoices
     WHERE job_id = ? AND status = 'draft' AND COALESCE(bill_to_type, 'customer') = 'customer' AND (source_quote_id IS NULL OR source_quote_id = '')
     ORDER BY created_at DESC, rowid DESC
     LIMIT 1`,
    [id],
  );

  // Gather customer-billable materials used (bill customer using retail_price_snapshot / material retail_price)
  const mats = await query<Record<string, unknown>>(
    `SELECT jm.*, m.name as material_name, COALESCE(m.retail_price, 0) as material_retail_price,
       COALESCE(m.unit_cost, 0) as material_unit_cost
     FROM job_materials jm
     LEFT JOIN materials m ON jm.material_id = m.id
     WHERE jm.job_id = ? AND COALESCE(jm.part_billing_mode, 'customer_billable') = 'customer_billable'`, [id]
  );

  const alreadyBilled = runInTransactionSync((db) => getAlreadyBilledPartRefsSync(db, id));
  const price = Number(job.price || 0);

  const unbilledMatLines: Array<{
    description: string;
    quantity: number;
    unit_price: number;
    total: number;
    source_type: string;
    source_part_id: string | null;
    source_part_log_id: string | null;
    is_locked_used_part: number;
  }> = [];

  for (const m of mats) {
    const qty = Number(m.quantity || 0);
    if (qty <= 0) continue;
    const matId = m.material_id ? String(m.material_id) : null;
    const logId = m.id ? String(m.id) : null;
    // Skip parts already locked/billed on any non-cancelled invoice on this ticket
    if (logId && alreadyBilled.byLogId.has(logId)) continue;
    if (matId && alreadyBilled.byPartId.has(matId)) {
      const billedQty = alreadyBilled.byPartId.get(matId)!.total_qty;
      if (billedQty >= qty - 0.001) continue;
    }
    const retailSnap = Number(m.retail_price_snapshot || 0);
    const matRetail = Number(m.material_retail_price || 0);
    const unitPrice =
      retailSnap > 0
        ? retailSnap
        : matRetail > 0
          ? matRetail
          : Number(m.unit_cost || 0) > 0
            ? Number(m.unit_cost)
            : Number(m.material_unit_cost || 0);
    const lineTotal = Math.round(qty * unitPrice * 100) / 100;
    unbilledMatLines.push({
      description: String(m.material_name || "Part"),
      quantity: qty,
      unit_price: unitPrice,
      total: lineTotal,
      source_type: "used_part",
      source_part_id: matId,
      source_part_log_id: logId,
      is_locked_used_part: 1,
    });
  }

  if (openDraft) {
    const hasServiceLine = await get<{ id: string }>(
      `SELECT id FROM invoice_lines
       WHERE invoice_id = ? AND source_type IN ('labor', 'flat_rate', 'quote_line')
       LIMIT 1`,
      [openDraft.id],
    );
    if (!hasServiceLine && price > 0) {
      const svcPrice = Math.round(price * 100) / 100;
      await run(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total, source_type, source_part_id, source_part_log_id, is_locked_used_part, is_taxable)
         VALUES (?, ?, 1, ?, ?, 'labor', NULL, NULL, 0, 1)`,
        [openDraft.id, (job.service_type_name as string) || "Service", svcPrice, svcPrice],
      );
    }
    for (const line of unbilledMatLines) {
      await run(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total, source_type, source_part_id, source_part_log_id, is_locked_used_part, is_taxable)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          openDraft.id,
          line.description,
          line.quantity,
          line.unit_price,
          line.total,
          line.source_type,
          line.source_part_id,
          line.source_part_log_id,
          line.is_locked_used_part,
        ],
      );
    }
    await recalculateInvoiceTotals(openDraft.id);
    return c.json(
      { ok: true, id: openDraft.id, invoice_id: openDraft.id, identifier: openDraft.identifier, status: "draft" },
      201,
    );
  }

  const identifier = await nextInvoiceIdentifier();
  let subtotal = 0;
  const lines: typeof unbilledMatLines = [];

  if (price > 0 || mats.length === 0) {
    const svcPrice = Math.round(price * 100) / 100;
    lines.push({
      description: (job.service_type_name as string) || "Service",
      quantity: 1,
      unit_price: svcPrice,
      total: svcPrice,
      source_type: "labor",
      source_part_id: null,
      source_part_log_id: null,
      is_locked_used_part: 0,
    });
    subtotal += svcPrice;
  }

  for (const line of unbilledMatLines) {
    lines.push(line);
    subtotal += line.total;
  }

  const ws = await getWorkspaceSettings();
  const taxRate = ws.default_tax_rate;
  const taxAmount = Math.round(subtotal * (taxRate / 100) * 100) / 100;
  const total = Math.round((subtotal + taxAmount) * 100) / 100;
  const dueDate = new Date(Date.now() + ws.default_payment_terms_days * 86400000).toISOString().split("T")[0];

  await run(
    `INSERT INTO invoices (identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date)
     VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, '', ?)`,
    [identifier, job.customer_id, job.id, subtotal, taxRate, taxAmount, total, dueDate]
  );

  const inv = await get<{ id: string }>("SELECT id FROM invoices WHERE identifier = ?", [identifier]);
  for (const line of lines) {
    await run(
      `INSERT INTO invoice_lines
         (invoice_id, description, quantity, unit_price, total, source_type, source_part_id, source_part_log_id, is_locked_used_part, is_taxable)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        inv!.id,
        line.description,
        line.quantity,
        line.unit_price,
        line.total,
        line.source_type,
        line.source_part_id,
        line.source_part_log_id,
        line.is_locked_used_part,
      ]
    );
  }
  await recalculateInvoiceTotals(inv!.id);

  return c.json({ ok: true, id: inv!.id, invoice_id: inv!.id, identifier, status: "draft" }, 201);
});

export default app;
