import { randomBytes } from "node:crypto";
import { OpenAPIHono } from "@hono/zod-openapi";
import { get, query, run } from "../db.js";
import type { DBEnv } from "../db.js";
import { checkPermission } from "../middleware/permissions.js";
import {
  getEncryptedSettingStatus,
  getWorkspaceSettings,
  validateWebhookUrl,
} from "../fsm-auth-webhooks.js";
import {
  deliverEmailWithFallback,
  ensureNotificationSchema,
  escapeHtml,
  getLiveSmtpSettings,
} from "../lib/notifications.js";

type Env = { Bindings: DBEnv };

export type ReviewTriggerEvent =
  | "work_order_completed"
  | "invoice_paid"
  | "invoice_sent"
  | "manual_only";

export type ReviewChannel = "email" | "sms";
export type ReviewRequestStatus = "scheduled" | "sent" | "rated" | "skipped";
export type ReviewAuditAction =
  | "enabled_reviews"
  | "disabled_reviews"
  | "enabled_review_gating"
  | "disabled_review_gating"
  | "updated_review_url"
  | "updated_trigger_event";

export interface ReviewSettingsRow {
  id: number;
  enabled: number;
  google_review_url: string | null;
  trigger_event: ReviewTriggerEvent;
  send_delay_minutes: number;
  channel: ReviewChannel;
  gating_enabled: number;
  email_subject: string;
  email_body: string;
  updated_at: string;
  updated_by_user_id: string | null;
}

export interface ReviewRequestRow {
  id: number;
  work_order_id: string;
  customer_id: string;
  token: string;
  status: ReviewRequestStatus;
  scheduled_for: string;
  rating: number | null;
  private_feedback: string | null;
  google_link_shown: number;
  sent_at: string | null;
  responded_at: string | null;
  resolved_at: string | null;
  resolved_by_user_id: string | null;
  created_at: string;
}

export interface ReviewAuditRow {
  id: number;
  user_id: string | null;
  action: ReviewAuditAction;
  created_at: string;
  username?: string | null;
  display_name?: string | null;
}

export const DEFAULT_REVIEW_EMAIL_SUBJECT = "How was your recent service with {{company_name}}?";
export const DEFAULT_REVIEW_EMAIL_BODY =
  "Hi {{customer_name}},\n\nThank you for choosing {{company_name}}. We appreciate your honest feedback about your recent service visit—please take a quick moment to share your experience using the link below.\n\nThank you,\n{{company_name}}";

const VALID_TRIGGERS = new Set<ReviewTriggerEvent>([
  "work_order_completed",
  "invoice_paid",
  "invoice_sent",
  "manual_only",
]);

const VALID_DELAYS = new Set<number>([0, 30, 120, 1440]);

let reviewSchemaReady = false;
let workerInterval: ReturnType<typeof setInterval> | null = null;
let workerRunning = false;

export function isValidHttpsReviewUrl(raw: string | null | undefined): boolean {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && Boolean(parsed.hostname) && parsed.hostname.includes(".");
  } catch {
    return false;
  }
}

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function ensureReviewSchema(): Promise<void> {
  if (reviewSchemaReady) return;
  await run(`
    CREATE TABLE IF NOT EXISTS review_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      google_review_url TEXT,
      trigger_event TEXT NOT NULL DEFAULT 'work_order_completed'
        CHECK (trigger_event IN ('work_order_completed', 'invoice_paid', 'invoice_sent', 'manual_only')),
      send_delay_minutes INTEGER NOT NULL DEFAULT 30,
      channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email', 'sms')),
      gating_enabled INTEGER NOT NULL DEFAULT 0,
      email_subject TEXT NOT NULL DEFAULT 'How was your recent service with {{company_name}}?',
      email_body TEXT NOT NULL DEFAULT 'Hi {{customer_name}},

Thank you for choosing {{company_name}}. We appreciate your honest feedback about your recent service visit—please take a quick moment to share your experience using the link below.

Thank you,
{{company_name}}',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_by_user_id TEXT
    )
  `);

  await run(
    `INSERT OR IGNORE INTO review_settings (
       id, enabled, google_review_url, trigger_event, send_delay_minutes, channel, gating_enabled, email_subject, email_body, updated_at
     ) VALUES (1, 0, NULL, 'work_order_completed', 30, 'email', 0, ?, ?, datetime('now'))`,
    [DEFAULT_REVIEW_EMAIL_SUBJECT, DEFAULT_REVIEW_EMAIL_BODY],
  );

  await run(`
    CREATE TABLE IF NOT EXISTS review_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id TEXT NOT NULL UNIQUE,
      customer_id TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'sent', 'rated', 'skipped')),
      scheduled_for TEXT NOT NULL,
      rating INTEGER CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
      private_feedback TEXT,
      google_link_shown INTEGER NOT NULL DEFAULT 1,
      sent_at TEXT,
      responded_at TEXT,
      resolved_at TEXT,
      resolved_by_user_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await ensureColumn("review_requests", "resolved_at", "TEXT");
  await ensureColumn("review_requests", "resolved_by_user_id", "TEXT");
  await ensureColumn("review_requests", "created_at", "TEXT NOT NULL DEFAULT (datetime('now'))");

  await run("CREATE INDEX IF NOT EXISTS idx_review_requests_due ON review_requests(status, scheduled_for)");
  await run("CREATE INDEX IF NOT EXISTS idx_review_requests_feedback ON review_requests(status, rating, resolved_at)");

  await run(`
    CREATE TABLE IF NOT EXISTS review_settings_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      action TEXT NOT NULL CHECK (action IN (
        'enabled_reviews',
        'disabled_reviews',
        'enabled_review_gating',
        'disabled_review_gating',
        'updated_review_url',
        'updated_trigger_event'
      )),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_review_settings_audit_created ON review_settings_audit(created_at DESC, id DESC)");

  reviewSchemaReady = true;
}

export async function getReviewSettings(): Promise<ReviewSettingsRow> {
  await ensureReviewSchema();
  const row = await get<ReviewSettingsRow>("SELECT * FROM review_settings WHERE id = 1");
  if (row) return row;
  await run(
    `INSERT OR IGNORE INTO review_settings (id, email_subject, email_body) VALUES (1, ?, ?)`,
    [DEFAULT_REVIEW_EMAIL_SUBJECT, DEFAULT_REVIEW_EMAIL_BODY],
  );
  return (await get<ReviewSettingsRow>("SELECT * FROM review_settings WHERE id = 1"))!;
}

export async function isSmsProviderConfigured(): Promise<boolean> {
  const status = await getEncryptedSettingStatus("sms_webhook_url", {
    validator: (v) => validateWebhookUrl(v).valid,
    envValue: process.env.SMS_WEBHOOK_URL,
  });
  return status.isValid || status.envValid;
}

export async function isEmailDeliveryConfigured(): Promise<boolean> {
  const smtp = await getLiveSmtpSettings();
  const smtpReady = Boolean(smtp.email_enabled && smtp.smtp_host && smtp.smtp_user && smtp.smtp_pass);
  if (smtpReady) return true;
  const status = await getEncryptedSettingStatus("email_webhook_url", {
    validator: (v) => validateWebhookUrl(v).valid,
    envValue: process.env.EMAIL_WEBHOOK_URL,
  });
  return status.isValid || status.envValid;
}

function normalizeOrigin(raw?: string | null): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.origin;
  } catch {
    return "";
  }
}

export function resolveRequestPublicOrigin(c: {
  req: { url: string; header: (name: string) => string | undefined };
}): string {
  const fromEnv = normalizeOrigin(process.env.APP_URL || process.env.PUBLIC_BASE_URL);
  if (fromEnv) return fromEnv;

  const forwardedProto = (c.req.header("x-forwarded-proto") || "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();
  const forwardedHost = (c.req.header("x-forwarded-host") || c.req.header("host") || "")
    .split(",")[0]
    ?.trim();

  if (forwardedHost && !/[\s/@\\]/.test(forwardedHost)) {
    let fallbackProto = "http";
    try {
      fallbackProto = new URL(c.req.url).protocol.replace(/:$/, "");
    } catch {
      fallbackProto = "http";
    }
    const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : fallbackProto;
    const candidate = normalizeOrigin(`${proto}://${forwardedHost}`);
    if (candidate) return candidate;
  }

  return normalizeOrigin(c.req.url) || `http://localhost:${Number(process.env.PORT) || 3000}`;
}

async function rememberPublicOrigin(origin?: string): Promise<void> {
  const clean = normalizeOrigin(origin);
  if (!clean) return;
  try {
    await run(
      "INSERT INTO _meta (key, value) VALUES ('review_public_origin', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [clean],
    );
  } catch {
    // Non-fatal
  }
}

async function resolvePublicOrigin(explicitOrigin?: string): Promise<string> {
  const fromEnv = normalizeOrigin(process.env.APP_URL || process.env.PUBLIC_BASE_URL);
  if (fromEnv) return fromEnv;
  const fromExplicit = normalizeOrigin(explicitOrigin);
  if (fromExplicit) return fromExplicit;
  try {
    const meta = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'review_public_origin'");
    const fromMeta = normalizeOrigin(meta?.value);
    if (fromMeta) return fromMeta;
  } catch {
    // ignore
  }
  const port = Number(process.env.PORT) || 3000;
  return `http://localhost:${port}`;
}

function renderTemplateText(template: string, vars: { company_name: string; customer_name: string }): string {
  return String(template || "")
    .replace(/\{\{\s*company_name\s*\}\}/gi, vars.company_name)
    .replace(/\{\{\s*customer_name\s*\}\}/gi, vars.customer_name);
}

function buildReviewEmailHtml(params: {
  companyName: string;
  accentColor: string;
  logoUrl: string;
  bodyText: string;
  rateUrl: string;
}): string {
  const accent = /^#[0-9a-f]{3,8}$/i.test(params.accentColor) ? params.accentColor : "#2563eb";
  const escapedCompany = escapeHtml(params.companyName);
  const escapedRateUrl = escapeHtml(params.rateUrl);
  const paragraphs = params.bodyText
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px;line-height:1.6;color:#1e293b;font-size:15px;">${escapeHtml(p).replace(/\n/g, "<br/>")}</p>`)
    .join("");
  const logoBlock = params.logoUrl
    ? `<img src="${escapeHtml(params.logoUrl)}" alt="${escapedCompany}" style="max-height:42px;max-width:180px;display:block;margin-bottom:14px;" />`
    : `<div style="font-size:18px;font-weight:700;color:#0f172a;margin-bottom:14px;">${escapedCompany}</div>`;

  return `<!doctype html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;">
    ${logoBlock}
    ${paragraphs}
    <div style="margin:24px 0 18px;">
      <a href="${escapedRateUrl}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:8px;">
        Share Your Feedback
      </a>
    </div>
    <p style="margin:0;font-size:12px;color:#64748b;word-break:break-all;">
      Or copy this link into your browser: <a href="${escapedRateUrl}" style="color:${accent};">${escapedRateUrl}</a>
    </p>
  </div>
</body>
</html>`;
}

export async function recordReviewAudit(userId: string | null, action: ReviewAuditAction): Promise<void> {
  await ensureReviewSchema();
  await run(
    `INSERT INTO review_settings_audit (user_id, action, created_at) VALUES (?, ?, ?)`,
    [userId, action, new Date().toISOString()],
  );
}

/**
 * Queues a deduplicated review request for a work order if the module is enabled
 * and (for automated triggers) matches the configured trigger_event.
 */
export async function scheduleReviewRequestForWorkOrder(params: {
  workOrderId: string;
  triggerEvent: ReviewTriggerEvent | "manual";
  origin?: string;
  immediate?: boolean;
}): Promise<{
  queued: boolean;
  alreadyExists?: boolean;
  reason?: string;
  request?: ReviewRequestRow | null;
}> {
  await ensureReviewSchema();
  if (params.origin) {
    await rememberPublicOrigin(params.origin);
  }

  const settings = await getReviewSettings();
  if (Number(settings.enabled) !== 1) {
    return { queued: false, reason: "disabled" };
  }

  if (params.triggerEvent !== "manual") {
    if (settings.trigger_event === "manual_only" || settings.trigger_event !== params.triggerEvent) {
      return { queued: false, reason: "trigger_mismatch" };
    }
  }

  const job = await get<{ id: string; customer_id: string; billing_mode?: string }>(
    "SELECT id, customer_id, COALESCE(billing_mode, 'cod') AS billing_mode FROM jobs WHERE id = ?",
    [params.workOrderId],
  );
  if (!job || !job.customer_id) {
    return { queued: false, reason: "job_not_found" };
  }

  // Exclude Manufacturer Recall jobs from automated Google Review requests by default
  // while keeping home_warranty and oem_warranty tickets eligible.
  if (params.triggerEvent !== "manual" && String(job.billing_mode || "cod").toLowerCase() === "recall") {
    return { queued: false, reason: "recall_excluded" };
  }

  const delayMinutes = params.immediate ? 0 : Math.max(0, Number(settings.send_delay_minutes || 0));
  const scheduledFor = new Date(Date.now() + delayMinutes * 60_000).toISOString();
  const token = randomBytes(24).toString("hex");

  const insertResult = await run(
    `INSERT INTO review_requests (
       work_order_id, customer_id, token, status, scheduled_for, google_link_shown
     ) VALUES (?, ?, ?, 'scheduled', ?, 1)
     ON CONFLICT(work_order_id) DO NOTHING`,
    [job.id, job.customer_id, token, scheduledFor],
  );

  const row = await get<ReviewRequestRow>(
    "SELECT * FROM review_requests WHERE work_order_id = ?",
    [job.id],
  );

  if (insertResult.changes === 0) {
    return { queued: false, alreadyExists: true, reason: "already_exists", request: row ?? null };
  }

  return { queued: true, alreadyExists: false, request: row ?? null };
}

/**
 * Convenience trigger for invoice lifecycle transitions (`invoice_paid`, `invoice_sent`).
 * Resolves the linked work order (`invoices.job_id`) and schedules idempotently.
 */
export async function scheduleReviewRequestForInvoice(params: {
  invoiceId: string;
  triggerEvent: "invoice_paid" | "invoice_sent";
  origin?: string;
}): Promise<{ queued: boolean; reason?: string }> {
  await ensureReviewSchema();
  const settings = await getReviewSettings();
  if (Number(settings.enabled) !== 1) return { queued: false, reason: "disabled" };
  if (settings.trigger_event !== params.triggerEvent) return { queued: false, reason: "trigger_mismatch" };

  const inv = await get<{ job_id: string | null; bill_to_type?: string }>(
    "SELECT job_id, COALESCE(bill_to_type, 'customer') AS bill_to_type FROM invoices WHERE id = ?",
    [params.invoiceId],
  );
  if (!inv?.job_id) return { queued: false, reason: "no_linked_work_order" };
  if (String(inv.bill_to_type || "customer").toLowerCase() === "payer") {
    return { queued: false, reason: "payer_invoice_excluded" };
  }

  return scheduleReviewRequestForWorkOrder({
    workOrderId: inv.job_id,
    triggerEvent: params.triggerEvent,
    origin: params.origin,
  });
}

/**
 * Background queue processor:
 * - When master kill-switch is OFF (`enabled === 0`), marks all remaining 'scheduled' rows as 'skipped'.
 * - When ON, queries due 'scheduled' rows (`scheduled_for <= now`), emails via existing SMTP transport,
 *   and updates status = 'sent' with sent_at.
 */
export async function processDueReviewRequests(options?: {
  nowIso?: string;
  origin?: string;
  workOrderId?: string;
}): Promise<{ skipped: number; sent: number; failed: number }> {
  if (workerRunning) {
    return { skipped: 0, sent: 0, failed: 0 };
  }
  workerRunning = true;
  try {
    await ensureReviewSchema();
    await ensureNotificationSchema();
    const settings = await getReviewSettings();

    // Master kill-switch sweep: skip every pending scheduled request without sending email
    if (Number(settings.enabled) !== 1) {
      const res = await run(
        "UPDATE review_requests SET status = 'skipped' WHERE status = 'scheduled'",
      );
      return { skipped: res.changes, sent: 0, failed: 0 };
    }

    const nowIso = options?.nowIso || new Date().toISOString();
    const whereExtra = options?.workOrderId ? " AND r.work_order_id = ?" : "";
    const params: unknown[] = options?.workOrderId ? [nowIso, options.workOrderId] : [nowIso];

    const dueRows = await query<
      ReviewRequestRow & {
        customer_name: string | null;
        customer_email: string | null;
        email_opt_in: number | null;
        job_identifier: string | null;
      }
    >(
      `SELECT r.*, c.name AS customer_name, c.email AS customer_email, c.email_opt_in, j.identifier AS job_identifier
       FROM review_requests r
       LEFT JOIN customers c ON c.id = r.customer_id
       LEFT JOIN jobs j ON j.id = r.work_order_id
       WHERE r.status = 'scheduled' AND r.scheduled_for <= ?${whereExtra}
       ORDER BY r.scheduled_for ASC
       LIMIT 50`,
      params,
    );

    if (dueRows.length === 0) {
      return { skipped: 0, sent: 0, failed: 0 };
    }

    const ws = await getWorkspaceSettings();
    const baseOrigin = await resolvePublicOrigin(options?.origin);
    const companyName = ws.company_name || "Rikin";
    const effectiveLogoPath = ws.logo_light_url || "/assets/aistudio/1797393625025_5df67f48.jpg";
    const logoUrl = `${baseOrigin}${effectiveLogoPath}`;

    let skipped = 0;
    let sent = 0;
    let failed = 0;

    for (const row of dueRows) {
      const recipient = String(row.customer_email || "").trim();
      const optedIn = row.email_opt_in === null || row.email_opt_in === undefined ? true : Number(row.email_opt_in) !== 0;

      if (!recipient || !optedIn) {
        await run("UPDATE review_requests SET status = 'skipped' WHERE id = ? AND status = 'scheduled'", [row.id]);
        skipped++;
        continue;
      }

      const customerName = String(row.customer_name || "").trim() || "Valued Customer";
      const rateUrl = `${baseOrigin}/rate/${row.token}`;
      const subject = renderTemplateText(settings.email_subject || DEFAULT_REVIEW_EMAIL_SUBJECT, {
        company_name: companyName,
        customer_name: customerName,
      });
      const bodyText = renderTemplateText(settings.email_body || DEFAULT_REVIEW_EMAIL_BODY, {
        company_name: companyName,
        customer_name: customerName,
      });
      const textWithLink = `${bodyText}\n\nShare your feedback: ${rateUrl}`;
      const html = buildReviewEmailHtml({
        companyName,
        accentColor: ws.brand_accent_color || "",
        logoUrl,
        bodyText,
        rateUrl,
      });

      const delivery = await deliverEmailWithFallback({
        to: recipient,
        subject,
        text: textWithLink,
        html,
        jobId: row.work_order_id,
        jobIdentifier: row.job_identifier || undefined,
        customerId: row.customer_id,
        customerName,
        templateKey: "google_review_request",
        portalUrl: rateUrl,
      });

      try {
        await run(
          `INSERT INTO notification_logs (job_id, customer_id, channel, event_type, recipient, status, provider_message_id, error_message)
           VALUES (?, ?, 'email', 'review_request', ?, ?, ?, ?)`,
          [
            row.work_order_id,
            row.customer_id,
            recipient,
            delivery.status,
            delivery.providerMessageId || "",
            delivery.errorMessage || "",
          ],
        );
      } catch {
        // Non-fatal logging failure
      }

      if (delivery.status === "sent") {
        await run(
          "UPDATE review_requests SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'scheduled'",
          [new Date().toISOString(), row.id],
        );
        sent++;
      } else {
        failed++;
      }
    }

    return { skipped, sent, failed };
  } finally {
    workerRunning = false;
  }
}

export function startReviewQueueWorker(intervalMs = 60_000): void {
  if (workerInterval) return;
  workerInterval = setInterval(() => {
    void processDueReviewRequests().catch((err) => {
      console.error("[reviews] queue worker error:", (err as Error)?.message || err);
    });
  }, intervalMs);
  workerInterval.unref?.();
}

export function stopReviewQueueWorker(): void {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
  }
}

export const reviewsApp = new OpenAPIHono<Env>();

// ── Admin Settings (Admin Step-Up PIN Required) ────────────────────

reviewsApp.get("/api/settings/reviews", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", { requireAdminStepUp: true });
  if (errorResponse) return errorResponse;

  await rememberPublicOrigin(resolveRequestPublicOrigin(c));
  const settings = await getReviewSettings();
  const [smsConfigured, emailConfigured, auditLogs] = await Promise.all([
    isSmsProviderConfigured(),
    isEmailDeliveryConfigured(),
    query<ReviewAuditRow>(
      `SELECT a.id, a.user_id, a.action, a.created_at, u.username, u.display_name
       FROM review_settings_audit a
       LEFT JOIN users u ON u.id = a.user_id
       ORDER BY a.id DESC
       LIMIT 30`,
    ),
  ]);

  return c.json({
    settings: {
      enabled: Number(settings.enabled) === 1,
      google_review_url: settings.google_review_url || "",
      trigger_event: settings.trigger_event,
      send_delay_minutes: Number(settings.send_delay_minutes ?? 30),
      channel: settings.channel || "email",
      gating_enabled: Number(settings.gating_enabled) === 1,
      email_subject: settings.email_subject || DEFAULT_REVIEW_EMAIL_SUBJECT,
      email_body: settings.email_body || DEFAULT_REVIEW_EMAIL_BODY,
      updated_at: settings.updated_at,
      updated_by_user_id: settings.updated_by_user_id,
    },
    sms_configured: smsConfigured,
    email_configured: emailConfigured,
    audit_logs: auditLogs,
  });
});

reviewsApp.put("/api/settings/reviews", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse;

  await rememberPublicOrigin(resolveRequestPublicOrigin(c));
  const current = await getReviewSettings();
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

  const nextEnabled =
    body.enabled !== undefined
      ? body.enabled === true || body.enabled === 1 || body.enabled === "1"
        ? 1
        : 0
      : Number(current.enabled);

  const rawUrl =
    body.google_review_url !== undefined
      ? String(body.google_review_url ?? "").trim()
      : String(current.google_review_url ?? "").trim();
  const nextUrl = rawUrl || null;

  if (nextUrl && !isValidHttpsReviewUrl(nextUrl)) {
    return c.json(
      { error: "Google Business Profile Review URL must be a valid https:// URL." },
      400,
    );
  }
  if (nextEnabled === 1 && !isValidHttpsReviewUrl(nextUrl)) {
    return c.json(
      { error: "Enter a valid https:// Google Business Profile Review URL before enabling automated review requests." },
      400,
    );
  }

  const nextTrigger = (
    body.trigger_event !== undefined ? String(body.trigger_event).trim() : current.trigger_event
  ) as ReviewTriggerEvent;
  if (!VALID_TRIGGERS.has(nextTrigger)) {
    return c.json({ error: "Invalid trigger_event value." }, 400);
  }

  const parsedDelay =
    body.send_delay_minutes !== undefined
      ? Number(body.send_delay_minutes)
      : Number(current.send_delay_minutes ?? 30);
  if (!Number.isFinite(parsedDelay) || !VALID_DELAYS.has(parsedDelay)) {
    return c.json({ error: "Send delay must be 0, 30, 120, or 1440 minutes." }, 400);
  }

  const nextChannel = (
    body.channel !== undefined ? String(body.channel).trim().toLowerCase() : current.channel || "email"
  ) as ReviewChannel;
  if (nextChannel !== "email" && nextChannel !== "sms") {
    return c.json({ error: "Channel must be 'email' or 'sms'." }, 400);
  }
  if (nextChannel === "sms" && !(await isSmsProviderConfigured())) {
    return c.json({ error: "SMS delivery is disabled until an SMS provider is configured." }, 400);
  }

  const nextGating =
    body.gating_enabled !== undefined
      ? body.gating_enabled === true || body.gating_enabled === 1 || body.gating_enabled === "1"
        ? 1
        : 0
      : Number(current.gating_enabled);

  const nextSubject =
    body.email_subject !== undefined
      ? String(body.email_subject || "").trim() || DEFAULT_REVIEW_EMAIL_SUBJECT
      : current.email_subject || DEFAULT_REVIEW_EMAIL_SUBJECT;

  const nextBody =
    body.email_body !== undefined
      ? String(body.email_body || "").trim() || DEFAULT_REVIEW_EMAIL_BODY
      : current.email_body || DEFAULT_REVIEW_EMAIL_BODY;

  const nowIso = new Date().toISOString();
  const userId = session?.userId || null;

  await run(
    `UPDATE review_settings
     SET enabled = ?,
         google_review_url = ?,
         trigger_event = ?,
         send_delay_minutes = ?,
         channel = ?,
         gating_enabled = ?,
         email_subject = ?,
         email_body = ?,
         updated_at = ?,
         updated_by_user_id = ?
     WHERE id = 1`,
    [
      nextEnabled,
      nextUrl,
      nextTrigger,
      parsedDelay,
      nextChannel,
      nextGating,
      nextSubject,
      nextBody,
      nowIso,
      userId,
    ],
  );

  // Write granular audit log entries for tracked state transitions
  const prevEnabled = Number(current.enabled);
  const prevGating = Number(current.gating_enabled);
  const prevUrl = (current.google_review_url || "").trim();
  const prevTrigger = current.trigger_event;

  if (nextEnabled !== prevEnabled) {
    await recordReviewAudit(userId, nextEnabled === 1 ? "enabled_reviews" : "disabled_reviews");
  }
  if (nextGating !== prevGating) {
    await recordReviewAudit(userId, nextGating === 1 ? "enabled_review_gating" : "disabled_review_gating");
  }
  if ((nextUrl || "") !== prevUrl) {
    await recordReviewAudit(userId, "updated_review_url");
  }
  if (nextTrigger !== prevTrigger) {
    await recordReviewAudit(userId, "updated_trigger_event");
  }

  const [smsConfigured, emailConfigured, auditLogs] = await Promise.all([
    isSmsProviderConfigured(),
    isEmailDeliveryConfigured(),
    query<ReviewAuditRow>(
      `SELECT a.id, a.user_id, a.action, a.created_at, u.username, u.display_name
       FROM review_settings_audit a
       LEFT JOIN users u ON u.id = a.user_id
       ORDER BY a.id DESC
       LIMIT 30`,
    ),
  ]);

  return c.json({
    ok: true,
    settings: {
      enabled: nextEnabled === 1,
      google_review_url: nextUrl || "",
      trigger_event: nextTrigger,
      send_delay_minutes: parsedDelay,
      channel: nextChannel,
      gating_enabled: nextGating === 1,
      email_subject: nextSubject,
      email_body: nextBody,
      updated_at: nowIso,
      updated_by_user_id: userId,
    },
    sms_configured: smsConfigured,
    email_configured: emailConfigured,
    audit_logs: auditLogs,
  });
});

// ── Work Order Review Status & Manual Trigger ──────────────────────

reviewsApp.get("/api/jobs/:id/review-status", async (c) => {
  const { errorResponse } = await checkPermission(c, ["tab.jobs", "tab.dispatch"]);
  if (errorResponse) return errorResponse;

  const jobId = c.req.param("id");
  const settings = await getReviewSettings();
  const request = await get<ReviewRequestRow>(
    "SELECT * FROM review_requests WHERE work_order_id = ?",
    [jobId],
  );

  return c.json({
    enabled: Number(settings.enabled) === 1,
    trigger_event: settings.trigger_event,
    request: request || null,
  });
});

reviewsApp.post("/api/jobs/:id/review-request", async (c) => {
  const { errorResponse } = await checkPermission(c, ["action.jobs.create_edit", "tab.dispatch"]);
  if (errorResponse) return errorResponse;

  const jobId = c.req.param("id");
  const settings = await getReviewSettings();
  if (Number(settings.enabled) !== 1) {
    return c.json({ error: "Automated Google Reviews are currently disabled in Settings." }, 403);
  }

  const origin = resolveRequestPublicOrigin(c);
  const scheduled = await scheduleReviewRequestForWorkOrder({
    workOrderId: jobId,
    triggerEvent: "manual",
    origin,
    immediate: true,
  });

  if (scheduled.reason === "job_not_found") {
    return c.json({ error: "Work order not found." }, 404);
  }
  if (scheduled.alreadyExists) {
    return c.json({
      ok: true,
      already_exists: true,
      request: scheduled.request,
    });
  }

  // Attempt immediate delivery for manual clicks
  const deliveryResult = await processDueReviewRequests({ origin, workOrderId: jobId });
  const updated = await get<ReviewRequestRow>(
    "SELECT * FROM review_requests WHERE work_order_id = ?",
    [jobId],
  );

  return c.json(
    {
      ok: true,
      already_exists: false,
      delivery: deliveryResult,
      request: updated || scheduled.request,
    },
    201,
  );
});

// ── Dispatcher Low-Rating Feedback Feed & Resolution ───────────────

reviewsApp.get("/api/reviews/feedback", async (c) => {
  const { errorResponse } = await checkPermission(c, ["tab.dispatch", "tab.jobs", "tab.settings"]);
  if (errorResponse) return errorResponse;

  await ensureReviewSchema();
  const filter = (c.req.query("status") || "all").toLowerCase();
  let filterSql = "";
  if (filter === "open") {
    filterSql = " AND r.resolved_at IS NULL";
  } else if (filter === "resolved") {
    filterSql = " AND r.resolved_at IS NOT NULL";
  }

  const items = await query<{
    id: number;
    work_order_id: string;
    job_identifier: string | null;
    customer_id: string;
    customer_name: string | null;
    customer_phone: string | null;
    customer_email: string | null;
    rating: number;
    private_feedback: string | null;
    google_link_shown: number;
    responded_at: string | null;
    resolved_at: string | null;
    resolved_by_name: string | null;
  }>(
    `SELECT r.id,
            r.work_order_id,
            j.identifier AS job_identifier,
            r.customer_id,
            c.name AS customer_name,
            c.phone AS customer_phone,
            c.email AS customer_email,
            r.rating,
            r.private_feedback,
            r.google_link_shown,
            r.responded_at,
            r.resolved_at,
            COALESCE(u.display_name, u.username) AS resolved_by_name
     FROM review_requests r
     LEFT JOIN jobs j ON j.id = r.work_order_id
     LEFT JOIN customers c ON c.id = r.customer_id
     LEFT JOIN users u ON u.id = r.resolved_by_user_id
     WHERE r.status = 'rated' AND r.rating IS NOT NULL AND r.rating <= 3${filterSql}
     ORDER BY COALESCE(r.responded_at, r.created_at) DESC, r.id DESC
     LIMIT 100`,
  );

  const counts = await get<{ open_count: number; resolved_count: number }>(
    `SELECT
       SUM(CASE WHEN r.resolved_at IS NULL THEN 1 ELSE 0 END) AS open_count,
       SUM(CASE WHEN r.resolved_at IS NOT NULL THEN 1 ELSE 0 END) AS resolved_count
     FROM review_requests r
     WHERE r.status = 'rated' AND r.rating IS NOT NULL AND r.rating <= 3`,
  );

  return c.json({
    items,
    open_count: Number(counts?.open_count || 0),
    resolved_count: Number(counts?.resolved_count || 0),
  });
});

reviewsApp.post("/api/reviews/feedback/:id/resolve", async (c) => {
  const { session, errorResponse } = await checkPermission(c, ["tab.dispatch", "action.jobs.create_edit"]);
  if (errorResponse) return errorResponse;

  await ensureReviewSchema();
  const idNum = Number(c.req.param("id"));
  if (!Number.isInteger(idNum) || idNum <= 0) {
    return c.json({ error: "Invalid feedback ID." }, 400);
  }
  const existing = await get<ReviewRequestRow>(
    "SELECT * FROM review_requests WHERE id = ?",
    [idNum],
  );
  if (!existing) {
    return c.json({ error: "Feedback item not found." }, 404);
  }

  const body = (await c.req.json().catch(() => ({}))) as { resolved?: boolean };
  const markResolved = body.resolved !== false;
  const resolvedAt = markResolved ? new Date().toISOString() : null;
  const resolvedBy = markResolved ? session?.userId || null : null;

  await run(
    "UPDATE review_requests SET resolved_at = ?, resolved_by_user_id = ? WHERE id = ?",
    [resolvedAt, resolvedBy, idNum],
  );

  return c.json({
    ok: true,
    id: idNum,
    resolved: markResolved,
    resolved_at: resolvedAt,
  });
});

// ── Unauthenticated Public Rating Endpoints (/api/public/rate/:token) ──

reviewsApp.get("/api/public/rate/:token", async (c) => {
  await ensureReviewSchema();
  const token = String(c.req.param("token") || "").trim();
  if (!token || !/^[a-f0-9]{16,128}$/i.test(token)) {
    return c.json({ error: "This feedback link is invalid or has expired." }, 404);
  }

  const reqRow = await get<
    ReviewRequestRow & { customer_name: string | null; job_identifier: string | null }
  >(
    `SELECT r.*, c.name AS customer_name, j.identifier AS job_identifier
     FROM review_requests r
     LEFT JOIN customers c ON c.id = r.customer_id
     LEFT JOIN jobs j ON j.id = r.work_order_id
     WHERE r.token = ?`,
    [token],
  );

  if (!reqRow) {
    return c.json({ error: "This feedback link is invalid or has expired." }, 404);
  }

  // Evaluate review_settings LIVE from rikin.db on every load
  const [settings, ws] = await Promise.all([getReviewSettings(), getWorkspaceSettings()]);
  const gatingEnabled = Number(settings.gating_enabled) === 1;
  const safeGoogleUrl = isValidHttpsReviewUrl(settings.google_review_url)
    ? String(settings.google_review_url).trim()
    : null;

  // Never expose Google review URL on page load when gating is enabled (prevents leaking link to 1-3 star users)
  const exposedGoogleUrl = gatingEnabled ? null : safeGoogleUrl;

  return c.json({
    token: reqRow.token,
    status: reqRow.status,
    already_rated: reqRow.status === "rated" && reqRow.rating !== null,
    rating: reqRow.rating,
    private_feedback: reqRow.private_feedback,
    google_link_shown: Number(reqRow.google_link_shown) === 1,
    customer_first_name: String(reqRow.customer_name || "").trim().split(/\s+/)[0] || "",
    job_identifier: reqRow.job_identifier || "",
    gating_enabled: gatingEnabled,
    google_review_url: exposedGoogleUrl,
    branding: {
      company_name: ws.company_name || "Rikin",
      company_tagline: ws.company_tagline || "",
      brand_accent_color: ws.brand_accent_color || "",
      logo_light_url: ws.logo_light_url || "",
      logo_dark_url: ws.logo_dark_url || "",
    },
  });
});

reviewsApp.post("/api/public/rate/:token", async (c) => {
  await ensureReviewSchema();
  const token = String(c.req.param("token") || "").trim();
  if (!token || !/^[a-f0-9]{16,128}$/i.test(token)) {
    return c.json({ error: "This feedback link is invalid or has expired." }, 404);
  }

  const reqRow = await get<ReviewRequestRow>("SELECT * FROM review_requests WHERE token = ?", [token]);
  if (!reqRow) {
    return c.json({ error: "This feedback link is invalid or has expired." }, 404);
  }

  const body = (await c.req.json().catch(() => ({}))) as {
    rating?: unknown;
    private_feedback?: unknown;
  };
  const rating = Number(body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return c.json({ error: "Rating must be a whole number between 1 and 5." }, 400);
  }

  const rawFeedback =
    body.private_feedback !== undefined && body.private_feedback !== null
      ? String(body.private_feedback).trim().slice(0, 4000)
      : null;
  const feedbackToStore = rawFeedback || reqRow.private_feedback || null;

  // Evaluate review_settings LIVE from rikin.db on submit
  const settings = await getReviewSettings();
  const gatingEnabled = Number(settings.gating_enabled) === 1;
  const safeGoogleUrl = isValidHttpsReviewUrl(settings.google_review_url)
    ? String(settings.google_review_url).trim()
    : null;

  const googleLinkShown = rating >= 4 ? 1 : gatingEnabled ? 0 : 1;
  const nowIso = new Date().toISOString();

  await run(
    `UPDATE review_requests
     SET status = 'rated',
         rating = ?,
         private_feedback = ?,
         google_link_shown = ?,
         responded_at = COALESCE(responded_at, ?)
     WHERE id = ?`,
    [rating, feedbackToStore, googleLinkShown, nowIso, reqRow.id],
  );

  return c.json({
    ok: true,
    status: "rated",
    rating,
    gating_enabled: gatingEnabled,
    google_link_shown: googleLinkShown === 1,
    redirect_url: rating >= 4 ? safeGoogleUrl : null,
    google_review_url: googleLinkShown === 1 ? safeGoogleUrl : null,
  });
});
