import { OpenAPIHono, z } from "@hono/zod-openapi";
import type { DBEnv } from "./db.js";
import { get, query, run } from "./db.js";
import {
  deleteAppSetting,
  emitWebhookEvent,
  getEncryptedAppSetting,
  getEncryptedSettingStatus,
  getInvoicePaymentSummary,
  getWorkspaceSettings,
  resolveAndValidateWebhookUrl,
  setEncryptedAppSetting,
  validateWebhookUrl,
} from "./fsm-auth-webhooks.js";
import { isObviousPlaceholder } from "./lib/first-boot-provision.js";
import { getOrCreatePortalToken } from "./fsm-suite.js";
import { ensureOpsUpgradeSchema } from "./fsm-ops-upgrade.js";
import { isFieldScopedSession } from "../shared/permissions.js";
import {
  checkPermission,
  getActorAttribution,
  getSessionFromContext,
  isAgentBypassRequest,
} from "./middleware/permissions.js";
import {
  broadcastJobMessage,
  broadcastMessagePinned,
  broadcastOutboundLogged,
  broadcastReadUpdated,
  type JobMessagePayload,
  type OutboundMessagePayload,
} from "./lib/realtime-hub.js";
import { recordJobAudit } from "./fsm-intake-audit.js";
import {
  deliverEmailWithFallback,
  deliverManagedEmail,
  deliverManagedSms,
  dispatchLifecycleNotification,
  ensureNotificationSchema,
  getCommsDeliveryModes,
  getJobNotificationLogs,
  getLiveSmtpSettings,
  getSafeSmtpSettingsForUi,
  saveCommsDeliveryModes,
  saveSmtpSettings,
  sendTestSmtpEmail,
} from "./lib/notifications.js";

type Env = { Bindings: DBEnv };

export const fsmCommsApp = new OpenAPIHono<Env>();

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export type NotificationTemplateKey =
  | "tech_en_route"
  | "appointment_confirmed"
  | "appointment_reminder"
  | "quote_sent"
  | "invoice_sent"
  | "payment_reminder"
  | "job_completed";

interface DefaultTemplateSeed {
  template_key: NotificationTemplateKey;
  name: string;
  description: string;
  channel: "sms" | "email" | "both";
  subject: string;
  body: string;
  auto_send: number;
}

const DEFAULT_TEMPLATES: DefaultTemplateSeed[] = [
  {
    template_key: "tech_en_route",
    name: "Technician On My Way",
    description: "Automatically sent when a technician marks a job En Route with live ETA and portal link.",
    channel: "both",
    subject: "{{company_name}}: {{technician_name}} is on the way ({{job_identifier}})",
    body: "Hi {{customer_name}}, {{technician_name}} from {{company_name}} is on the way for {{job_identifier}} (ETA ~{{eta_minutes}} min). Track your visit or reply here: {{portal_url}}",
    auto_send: 1,
  },
  {
    template_key: "appointment_confirmed",
    name: "Appointment Confirmed",
    description: "Confirms a scheduled service window, technician, and customer portal link.",
    channel: "both",
    subject: "Appointment Confirmed: {{job_identifier}} on {{scheduled_date}}",
    body: "Hi {{customer_name}}, your {{service_type}} visit ({{job_identifier}}) is confirmed for {{scheduled_date}} at {{scheduled_time}} with {{technician_name}}. View details or message us anytime: {{portal_url}}",
    auto_send: 0,
  },
  {
    template_key: "appointment_reminder",
    name: "Appointment Reminder",
    description: "Day-before or morning-of reminder for an upcoming service visit.",
    channel: "sms",
    subject: "Reminder: {{company_name}} visit {{scheduled_date}} at {{scheduled_time}}",
    body: "Reminder from {{company_name}}: Hi {{customer_name}}, we're scheduled to visit {{address}} on {{scheduled_date}} at {{scheduled_time}} ({{job_identifier}}). Reply in your portal if anything changes: {{portal_url}}",
    auto_send: 0,
  },
  {
    template_key: "quote_sent",
    name: "Estimate Ready for Review",
    description: "Sent when a Good/Better/Best estimate is shared with the customer.",
    channel: "both",
    subject: "Your Service Estimate is Ready ({{job_identifier}})",
    body: "Hi {{customer_name}}, your service estimate from {{company_name}} is ready to review and approve online: {{portal_url}}",
    auto_send: 1,
  },
  {
    template_key: "invoice_sent",
    name: "Invoice & Payment Link",
    description: "Sent when an invoice is issued with balance due and portal link.",
    channel: "email",
    subject: "Invoice Ready from {{company_name}} ({{job_identifier}})",
    body: "Hi {{customer_name}}, your invoice for {{job_identifier}} (Balance Due: {{amount_due}}) is ready in your customer portal: {{portal_url}}",
    auto_send: 1,
  },
  {
    template_key: "payment_reminder",
    name: "Payment Reminder",
    description: "One-click reminder sent for unpaid or overdue invoices with balance due and portal link.",
    channel: "both",
    subject: "Payment Reminder: {{invoice_identifier}} ({{amount_due}} due) — {{company_name}}",
    body: "Hi {{customer_name}}, friendly reminder that invoice {{invoice_identifier}} from {{company_name}} has an open balance of {{amount_due}}{{overdue_clause}}. View or pay online here: {{portal_url}}",
    auto_send: 0,
  },
  {
    template_key: "job_completed",
    name: "Service Completed Follow-Up",
    description: "Follow-up after a job is marked Completed with invoice and receipt link.",
    channel: "email",
    subject: "Service Completed: {{job_identifier}} — {{company_name}}",
    body: "Hi {{customer_name}}, thank you for choosing {{company_name}}! Your service visit ({{job_identifier}}) is complete. View your invoice and receipt here: {{portal_url}}",
    auto_send: 0,
  },
];

let commsSchemaReady = false;
let commsSchemaPromise: Promise<void> | null = null;

// Simple in-memory rate limiter for public portal replies (per token)
const portalRateLimiter = new Map<string, number[]>();

function isPortalRateLimited(token: string): boolean {
  const now = Date.now();
  const windowMs = 60_000;
  const maxPerMin = 15;
  const recent = (portalRateLimiter.get(token) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= maxPerMin) {
    portalRateLimiter.set(token, recent);
    return true;
  }
  recent.push(now);
  portalRateLimiter.set(token, recent);
  return false;
}

export async function ensureCommsSchema(): Promise<void> {
  if (commsSchemaReady) return;
  if (commsSchemaPromise) return commsSchemaPromise;

  commsSchemaPromise = (async () => {
    await ensureNotificationSchema();
    await run(`
      CREATE TABLE IF NOT EXISTS notification_templates (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        template_key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL DEFAULT 'both' CHECK(channel IN ('sms','email','both')),
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        auto_send INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS outbound_messages (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        template_key TEXT,
        channel TEXT NOT NULL CHECK(channel IN ('sms','email','webhook','portal')),
        recipient TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'logged' CHECK(status IN ('queued','sent','delivered','logged','failed','blocked')),
        provider TEXT NOT NULL DEFAULT 'portal_only',
        provider_response TEXT NOT NULL DEFAULT '',
        retry_count INTEGER NOT NULL DEFAULT 0,
        triggered_by TEXT NOT NULL DEFAULT 'system',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        sent_at TEXT NOT NULL DEFAULT ''
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_outbound_messages_created ON outbound_messages(created_at DESC)");
    await run("CREATE INDEX IF NOT EXISTS idx_outbound_messages_job ON outbound_messages(job_id, created_at DESC)");
    await run("CREATE INDEX IF NOT EXISTS idx_outbound_messages_status ON outbound_messages(status, channel)");

    await run(`
      CREATE TABLE IF NOT EXISTS job_messages (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        client_msg_id TEXT,
        audience TEXT NOT NULL CHECK(audience IN ('internal','customer')),
        sender_type TEXT NOT NULL CHECK(sender_type IN ('staff','customer','system')),
        sender_user_id TEXT,
        sender_username TEXT NOT NULL DEFAULT '',
        sender_name TEXT NOT NULL,
        sender_role TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_job_messages_job_aud ON job_messages(job_id, audience, created_at ASC)");
    await run(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_job_messages_client_id ON job_messages(client_msg_id) WHERE client_msg_id IS NOT NULL AND client_msg_id != ''",
    );

    await run(`
      CREATE TABLE IF NOT EXISTS message_reads (
        user_id TEXT NOT NULL,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        audience TEXT NOT NULL CHECK(audience IN ('internal','customer')),
        last_read_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, job_id, audience)
      )
    `);

    // Seed starter notification templates idempotently
    for (const tpl of DEFAULT_TEMPLATES) {
      await run(
        `INSERT OR IGNORE INTO notification_templates (template_key, name, description, channel, subject, body, auto_send, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
        [tpl.template_key, tpl.name, tpl.description, tpl.channel, tpl.subject, tpl.body, tpl.auto_send],
      );
    }

    // Seed realistic starter conversation on JOB-1 if it exists and comms tables are fresh
    const seededMeta = await get<{ value: string }>("SELECT value FROM _meta WHERE key = 'comms_demo_seeded'");
    if (!seededMeta) {
      const msgCount = await get<{ n: number }>("SELECT COUNT(*) AS n FROM job_messages");
      const job1 = await get<{
        id: string;
        identifier: string;
        customer_id: string;
        customer_name: string;
        customer_phone: string;
        customer_email: string;
        scheduled_date: string;
        scheduled_time: string;
      }>(
        `SELECT j.id, j.identifier, j.customer_id, c.name AS customer_name, c.phone AS customer_phone,
                c.email AS customer_email, j.scheduled_date, j.scheduled_time
         FROM jobs j
         JOIN customers c ON c.id = j.customer_id
         WHERE j.identifier = 'JOB-1'
         LIMIT 1`,
      );
      if ((msgCount?.n ?? 0) === 0 && job1) {
        const dispatchUser = await get<{ id: string; username: string; display_name: string }>(
          "SELECT id, username, display_name FROM users WHERE lower(username) = 'dispatch' LIMIT 1",
        );
        const warehouseUser = await get<{ id: string; username: string; display_name: string }>(
          "SELECT id, username, display_name FROM users WHERE lower(username) = 'warehouse' LIMIT 1",
        );
        const portalToken = await getOrCreatePortalToken(job1.customer_id, job1.id);
        const portalUrl = `/portal/${portalToken}`;

        await run(
          `INSERT INTO job_messages (job_id, audience, sender_type, sender_user_id, sender_username, sender_name, sender_role, body, pinned, mentions_json, created_at)
           VALUES (?, 'internal', 'staff', ?, ?, ?, 'Dispatcher', ?, 1, ?, datetime('now', '-35 minutes'))`,
          [
            job1.id,
            dispatchUser?.id ?? null,
            dispatchUser?.username ?? "dispatch",
            dispatchUser?.display_name ?? "Sarah Chen",
            "@marcus @warehouse VIP customer — confirm LG warranty claim #LG-WC-884219 before closing ticket. Gate code is #4421.",
            JSON.stringify(["marcus", "warehouse"]),
          ],
        );

        await run(
          `INSERT INTO job_messages (job_id, audience, sender_type, sender_user_id, sender_username, sender_name, sender_role, body, pinned, mentions_json, created_at)
           VALUES (?, 'internal', 'staff', ?, ?, ?, 'Warehouse', ?, 0, ?, datetime('now', '-20 minutes'))`,
          [
            job1.id,
            warehouseUser?.id ?? null,
            warehouseUser?.username ?? "warehouse",
            warehouseUser?.display_name ?? "Ray Delgado",
            "@marcus Parts box BO-0001 (TCA38151706 LG Compressor + ADH73150210 Filter Drier) is staged in Bay 2 and checked out to Van 1.",
            JSON.stringify(["marcus"]),
          ],
        );

        const confirmBody = `Hi ${job1.customer_name}, your LG Refrigerator service visit (${job1.identifier}) is confirmed for ${job1.scheduled_date} at ${job1.scheduled_time} with Marcus Vance. View details or reply here: ${portalUrl}`;
        await run(
          `INSERT INTO job_messages (job_id, audience, sender_type, sender_user_id, sender_username, sender_name, sender_role, body, pinned, mentions_json, created_at)
           VALUES (?, 'customer', 'staff', ?, ?, ?, 'Dispatcher', ?, 0, '[]', datetime('now', '-15 minutes'))`,
          [
            job1.id,
            dispatchUser?.id ?? null,
            dispatchUser?.username ?? "dispatch",
            dispatchUser?.display_name ?? "Sarah Chen",
            confirmBody,
          ],
        );

        await run(
          `INSERT INTO outbound_messages (job_id, customer_id, template_key, channel, recipient, subject, body, status, provider, provider_response, triggered_by, created_at, sent_at)
           VALUES (?, ?, 'appointment_confirmed', 'sms', ?, ?, ?, 'logged', 'portal_only', 'Saved to Customer Portal & Message Log (configure SMS hook in Settings to dispatch externally)', ?, datetime('now', '-15 minutes'), datetime('now', '-15 minutes'))`,
          [
            job1.id,
            job1.customer_id,
            job1.customer_phone || job1.customer_email || "Customer Portal",
            `Appointment Confirmed: ${job1.identifier} on ${job1.scheduled_date}`,
            confirmBody,
            dispatchUser?.username ?? "dispatch",
          ],
        );
      }
      await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('comms_demo_seeded', '1')");
    }

    commsSchemaReady = true;
  })().finally(() => {
    commsSchemaPromise = null;
  });

  return commsSchemaPromise;
}

// ── Helpers ────────────────────────────────────────────────────────

function parseMentionsJson(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function extractMentionsFromBody(body: string, validUsernames: Set<string>): string[] {
  const found = new Set<string>();
  const re = /(^|\s)@([a-zA-Z0-9._-]{2,40})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const candidate = m[2].toLowerCase();
    if (validUsernames.has(candidate)) {
      found.add(candidate);
    }
  }
  return Array.from(found);
}

function hydrateMessageRow(row: Record<string, unknown>): JobMessagePayload {
  return {
    id: String(row.id),
    job_id: String(row.job_id),
    job_identifier: row.job_identifier ? String(row.job_identifier) : undefined,
    customer_name: row.customer_name ? String(row.customer_name) : undefined,
    client_msg_id: row.client_msg_id ? String(row.client_msg_id) : null,
    audience: row.audience === "customer" ? "customer" : "internal",
    sender_type:
      row.sender_type === "customer" ? "customer" : row.sender_type === "system" ? "system" : "staff",
    sender_user_id: row.sender_user_id ? String(row.sender_user_id) : null,
    sender_username: String(row.sender_username || ""),
    sender_name: String(row.sender_name || "System"),
    sender_role: String(row.sender_role || ""),
    body: String(row.body || ""),
    pinned: Number(row.pinned || 0) === 1 ? 1 : 0,
    mentions: parseMentionsJson(row.mentions_json),
    created_at: String(row.created_at || ""),
  };
}

function renderTokens(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : "";
  });
}

function redactEndpoint(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}/••••`;
  } catch {
    return "Configured hook";
  }
}

async function resolveSmsHookConfig(): Promise<{
  url: string;
  token: string;
  fromNumber: string;
  source: "vault" | "env" | "none";
}> {
  const vaultUrl = await getEncryptedAppSetting("sms_webhook_url");
  const vaultToken = await getEncryptedAppSetting("sms_webhook_token");
  const vaultFromRow = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = 'sms_from_number'");
  const envUrl = (process.env.SMS_WEBHOOK_URL || "").trim();
  const envToken = (process.env.SMS_WEBHOOK_TOKEN || "").trim();
  const envFrom = (process.env.SMS_FROM_NUMBER || "").trim();

  if (vaultUrl) {
    return {
      url: vaultUrl,
      token: vaultToken || envToken,
      fromNumber: (vaultFromRow?.value || envFrom).trim(),
      source: "vault",
    };
  }
  if (envUrl) {
    return { url: envUrl, token: envToken, fromNumber: envFrom, source: "env" };
  }
  return { url: "", token: "", fromNumber: (vaultFromRow?.value || envFrom).trim(), source: "none" };
}

async function resolveEmailHookConfig(): Promise<{
  url: string;
  token: string;
  fromAddress: string;
  source: "vault" | "env" | "none";
}> {
  const vaultUrl = await getEncryptedAppSetting("email_webhook_url");
  const vaultToken = await getEncryptedAppSetting("email_webhook_token");
  const vaultFromRow = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = 'email_from_address'");
  const envUrl = (process.env.EMAIL_WEBHOOK_URL || "").trim();
  const envToken = (process.env.EMAIL_WEBHOOK_TOKEN || "").trim();
  const envFrom = (process.env.EMAIL_FROM_ADDRESS || "").trim();

  if (vaultUrl) {
    return {
      url: vaultUrl,
      token: vaultToken || envToken,
      fromAddress: (vaultFromRow?.value || envFrom).trim(),
      source: "vault",
    };
  }
  if (envUrl) {
    return { url: envUrl, token: envToken, fromAddress: envFrom, source: "env" };
  }
  return { url: "", token: "", fromAddress: (vaultFromRow?.value || envFrom).trim(), source: "none" };
}

export async function buildJobTemplateVariables(
  jobId: string,
  overrides?: { etaMinutes?: number; amountDue?: string; origin?: string },
): Promise<{
  job: {
    id: string;
    identifier: string;
    customer_id: string;
    customer_name: string;
    customer_phone: string;
    customer_email: string;
    technician_name: string;
    service_type_name: string;
    scheduled_date: string;
    scheduled_time: string;
    address: string;
    drive_minutes: number;
    price: number;
  };
  portalUrl: string;
  vars: Record<string, string>;
} | null> {
  const row = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    customer_name: string;
    customer_phone: string;
    customer_email: string;
    technician_name: string | null;
    service_type_name: string | null;
    scheduled_date: string;
    scheduled_time: string;
    address: string;
    drive_minutes: number | null;
    price: number;
  }>(
    `SELECT j.id, j.identifier, j.customer_id, j.scheduled_date, j.scheduled_time, j.address, j.drive_minutes, j.price,
            c.name AS customer_name, COALESCE(c.phone, '') AS customer_phone, COALESCE(c.email, '') AS customer_email,
            t.name AS technician_name, st.name AS service_type_name
     FROM jobs j
     JOIN customers c ON c.id = j.customer_id
     LEFT JOIN technicians t ON t.id = j.technician_id
     LEFT JOIN service_types st ON st.id = j.service_type_id
     WHERE j.id = ?`,
    [jobId],
  );
  if (!row) return null;

  const ws = await getWorkspaceSettings();
  const portalToken = await getOrCreatePortalToken(row.customer_id, row.id);
  const relativePortal = `/portal/${portalToken}`;
  const portalUrl = overrides?.origin ? `${overrides.origin.replace(/\/$/, "")}${relativePortal}` : relativePortal;
  const etaMinutes = overrides?.etaMinutes ?? (Number(row.drive_minutes || 0) > 0 ? Number(row.drive_minutes) : 15);
  const cur = ws.currency_symbol || "$";

  let amountDue = overrides?.amountDue;
  if (!amountDue) {
    const inv = await get<{ total: number }>(
      "SELECT total FROM invoices WHERE job_id = ? AND status != 'cancelled' ORDER BY created_at DESC LIMIT 1",
      [jobId],
    );
    amountDue = `${cur}${Number(inv?.total ?? row.price ?? 0).toFixed(2)}`;
  }

  const vars: Record<string, string> = {
    company_name: ws.company_name || "Rikin",
    support_phone: ws.support_phone || "",
    support_email: ws.support_email || "",
    customer_name: row.customer_name || "Customer",
    job_identifier: row.identifier,
    scheduled_date: row.scheduled_date || "",
    scheduled_time: row.scheduled_time || "",
    address: row.address || "your service address",
    technician_name: row.technician_name || "Your technician",
    service_type: row.service_type_name || "Service",
    eta_minutes: String(etaMinutes),
    portal_url: portalUrl,
    amount_due: amountDue,
  };

  return {
    job: {
      id: row.id,
      identifier: row.identifier,
      customer_id: row.customer_id,
      customer_name: row.customer_name,
      customer_phone: row.customer_phone,
      customer_email: row.customer_email,
      technician_name: row.technician_name || "Your technician",
      service_type_name: row.service_type_name || "Service",
      scheduled_date: row.scheduled_date || "",
      scheduled_time: row.scheduled_time || "",
      address: row.address || "",
      drive_minutes: etaMinutes,
      price: Number(row.price || 0),
    },
    portalUrl,
    vars,
  };
}

async function deliverSingleChannel(params: {
  channel: "sms" | "email" | "portal";
  recipient: string;
  subject: string;
  body: string;
  jobId: string;
  jobIdentifier: string;
  customerId: string;
  customerName: string;
  templateKey: string | null;
  portalUrl: string;
}): Promise<{ status: "sent" | "logged" | "failed" | "blocked"; provider: string; responseText: string }> {
  if (params.channel === "portal") {
    return {
      status: "sent",
      provider: "portal_only",
      responseText: "Posted to Customer Portal thread",
    };
  }

  const deliveryModes = await getCommsDeliveryModes();

  if (params.channel === "sms") {
    if (deliveryModes.sms_delivery_mode === "managed") {
      const managedRes = await deliverManagedSms({
        to: params.recipient,
        body: params.body,
        jobId: params.jobId,
        jobIdentifier: params.jobIdentifier,
        customerId: params.customerId,
        customerName: params.customerName,
        eventType: params.templateKey || "manual",
        portalUrl: params.portalUrl,
      });
      return {
        status: managedRes.status === "sent" ? "sent" : managedRes.status === "failed" ? "failed" : "logged",
        provider: managedRes.provider,
        responseText: managedRes.errorMessage || managedRes.providerMessageId || "Delivered via Managed SMS relay",
      };
    }

    const cfg = await resolveSmsHookConfig();
    if (!cfg.url) {
      return {
        status: "logged",
        provider: "portal_only",
        responseText: "Logged locally & shown in Customer Portal (configure SMS hook in Settings to send externally)",
      };
    }
    const check = await resolveAndValidateWebhookUrl(cfg.url);
    if (!check.valid || !check.normalized) {
      return {
        status: "blocked",
        provider: "sms_hook",
        responseText: check.reason || "Blocked SMS hook URL",
      };
    }
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "User-Agent": "Rikin-Comms/1.0",
        "X-Rikin-Channel": "sms",
      };
      if (cfg.token) headers["Authorization"] = `Bearer ${cfg.token}`;
      const res = await fetch(check.normalized, {
        method: "POST",
        headers,
        body: JSON.stringify({
          channel: "sms",
          to: params.recipient,
          from: cfg.fromNumber || undefined,
          body: params.body,
          job_id: params.jobId,
          job_identifier: params.jobIdentifier,
          customer_id: params.customerId,
          customer_name: params.customerName,
          template_key: params.templateKey,
          portal_url: params.portalUrl,
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(6000),
      });
      if (res.status >= 300 && res.status < 400) {
        return {
          status: "blocked",
          provider: `sms_hook (${redactEndpoint(check.normalized)})`,
          responseText: `HTTP ${res.status} redirect blocked for security`,
        };
      }
      return {
        status: res.ok ? "sent" : "failed",
        provider: `sms_hook (${redactEndpoint(check.normalized)})`,
        responseText: res.ok ? `HTTP ${res.status}` : `HTTP ${res.status} from SMS hook`,
      };
    } catch (err) {
      return {
        status: "failed",
        provider: "sms_hook",
        responseText: (err as Error).message.slice(0, 220),
      };
    }
  }

  // Email: respect Managed vs. Custom Email Delivery Mode
  if (deliveryModes.email_delivery_mode === "managed") {
    const managedRes = await deliverManagedEmail({
      to: params.recipient,
      subject: params.subject,
      text: params.body,
      jobId: params.jobId,
      jobIdentifier: params.jobIdentifier,
      customerId: params.customerId,
      customerName: params.customerName,
      templateKey: params.templateKey,
      portalUrl: params.portalUrl,
      modes: deliveryModes,
    });
    return {
      status: managedRes.status === "sent" ? "sent" : managedRes.status === "failed" ? "failed" : "logged",
      provider: managedRes.provider,
      responseText: managedRes.errorMessage || managedRes.providerMessageId || "Delivered via Managed Email relay",
    };
  }

  // Custom Email Mode: prefer live SMTP when enabled & configured, fallback to existing Email Delivery Hook
  const liveSmtp = await getLiveSmtpSettings();
  if (liveSmtp.email_enabled && liveSmtp.smtp_host && liveSmtp.smtp_user && liveSmtp.smtp_pass) {
    const smtpRes = await deliverEmailWithFallback({
      to: params.recipient,
      subject: params.subject,
      text: params.body,
      jobId: params.jobId,
      jobIdentifier: params.jobIdentifier,
      customerId: params.customerId,
      customerName: params.customerName,
      templateKey: params.templateKey,
      portalUrl: params.portalUrl,
      smtp: liveSmtp,
    });
    return {
      status: smtpRes.status === "sent" ? "sent" : smtpRes.status === "failed" ? "failed" : "logged",
      provider: smtpRes.provider,
      responseText: smtpRes.errorMessage || smtpRes.providerMessageId || "Delivered via SMTP",
    };
  }

  // Fallback to existing Email / SMTP Webhook Hook
  const cfg = await resolveEmailHookConfig();
  if (!cfg.url) {
    return {
      status: "logged",
      provider: "portal_only",
      responseText: "Logged locally & shown in Customer Portal (enable SMTP or configure Email hook in Settings to send externally)",
    };
  }
  const check = await resolveAndValidateWebhookUrl(cfg.url);
  if (!check.valid || !check.normalized) {
    return {
      status: "blocked",
      provider: "email_hook",
      responseText: check.reason || "Blocked Email hook URL",
    };
  }
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "Rikin-Comms/1.0",
      "X-Rikin-Channel": "email",
    };
    if (cfg.token) headers["Authorization"] = `Bearer ${cfg.token}`;
    const res = await fetch(check.normalized, {
      method: "POST",
      headers,
      body: JSON.stringify({
        channel: "email",
        to: params.recipient,
        from: cfg.fromAddress || undefined,
        subject: params.subject,
        text: params.body,
        job_id: params.jobId,
        job_identifier: params.jobIdentifier,
        customer_id: params.customerId,
        customer_name: params.customerName,
        template_key: params.templateKey,
        portal_url: params.portalUrl,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
    });
    if (res.status >= 300 && res.status < 400) {
      return {
        status: "blocked",
        provider: `email_hook (${redactEndpoint(check.normalized)})`,
        responseText: `HTTP ${res.status} redirect blocked for security`,
      };
    }
    return {
      status: res.ok ? "sent" : "failed",
      provider: `email_hook (${redactEndpoint(check.normalized)})`,
      responseText: res.ok ? `HTTP ${res.status}` : `HTTP ${res.status} from Email hook`,
    };
  } catch (err) {
    return {
      status: "failed",
      provider: "email_hook",
      responseText: (err as Error).message.slice(0, 220),
    };
  }
}

/**
 * Triggers a customer notification (either automated lifecycle event or manual send).
 * Renders template, logs to outbound_messages, posts to Customer Portal thread,
 * fires SMS/Email hooks + unified lifecycle webhook, and broadcasts over WebSocket.
 */
export async function triggerCustomerNotification(params: {
  jobId: string;
  templateKey?: NotificationTemplateKey | null;
  channelOverride?: "sms" | "email" | "both" | "portal";
  customSubject?: string;
  customBody?: string;
  etaMinutes?: number;
  amountDue?: string;
  origin?: string;
  triggeredBy: string;
  triggeredByUserId?: string | null;
  triggeredByName?: string;
  triggeredByRole?: string;
  onlyIfAutoEnabled?: boolean;
  postToPortalThread?: boolean;
}): Promise<{
  skipped?: boolean;
  deliveries: OutboundMessagePayload[];
  portalMessage?: JobMessagePayload | null;
}> {
  await ensureCommsSchema();
  const ctx = await buildJobTemplateVariables(params.jobId, {
    etaMinutes: params.etaMinutes,
    amountDue: params.amountDue,
    origin: params.origin,
  });
  if (!ctx) return { skipped: true, deliveries: [] };

  let tpl: {
    template_key: string;
    channel: "sms" | "email" | "both";
    subject: string;
    body: string;
    auto_send: number;
    is_active: number;
  } | null = null;

  if (params.templateKey) {
    tpl = (await get(
      "SELECT template_key, channel, subject, body, auto_send, is_active FROM notification_templates WHERE template_key = ?",
      [params.templateKey],
    )) ?? null;
    if (params.onlyIfAutoEnabled && (!tpl || Number(tpl.is_active) !== 1 || Number(tpl.auto_send) !== 1)) {
      return { skipped: true, deliveries: [] };
    }
  }

  const renderedSubject = renderTokens(params.customSubject ?? tpl?.subject ?? `Update on ${ctx.job.identifier}`, ctx.vars).trim();
  const renderedBody = renderTokens(params.customBody ?? tpl?.body ?? "", ctx.vars).trim();
  if (!renderedBody) return { skipped: true, deliveries: [] };

  const selectedChannel = params.channelOverride || tpl?.channel || "both";
  const channelsToRun: Array<"sms" | "email" | "portal"> =
    selectedChannel === "both"
      ? ["sms", "email"]
      : selectedChannel === "sms" || selectedChannel === "email"
        ? [selectedChannel]
        : ["portal"];

  const deliveries: OutboundMessagePayload[] = [];
  for (const ch of channelsToRun) {
    const recipient =
      ch === "sms"
        ? ctx.job.customer_phone || ctx.job.customer_email || "Customer Portal"
        : ch === "email"
          ? ctx.job.customer_email || ctx.job.customer_phone || "Customer Portal"
          : "Customer Portal";

    const result = await deliverSingleChannel({
      channel: ch,
      recipient,
      subject: renderedSubject,
      body: renderedBody,
      jobId: ctx.job.id,
      jobIdentifier: ctx.job.identifier,
      customerId: ctx.job.customer_id,
      customerName: ctx.job.customer_name,
      templateKey: params.templateKey ?? null,
      portalUrl: ctx.portalUrl,
    });

    const row = await get<Record<string, unknown>>(
      `INSERT INTO outbound_messages
        (job_id, customer_id, template_key, channel, recipient, subject, body, status, provider, provider_response, triggered_by, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       RETURNING *`,
      [
        ctx.job.id,
        ctx.job.customer_id,
        params.templateKey ?? null,
        ch,
        recipient,
        renderedSubject,
        renderedBody,
        result.status,
        result.provider,
        result.responseText,
        params.triggeredBy,
      ],
    );
    if (row) {
      const payload: OutboundMessagePayload = {
        id: String(row.id),
        job_id: row.job_id ? String(row.job_id) : null,
        job_identifier: ctx.job.identifier,
        customer_id: String(row.customer_id),
        customer_name: ctx.job.customer_name,
        template_key: row.template_key ? String(row.template_key) : null,
        channel: String(row.channel),
        recipient: String(row.recipient),
        subject: String(row.subject),
        body: String(row.body),
        status: String(row.status),
        provider: String(row.provider),
        provider_response: String(row.provider_response),
        retry_count: Number(row.retry_count || 0),
        triggered_by: String(row.triggered_by),
        created_at: String(row.created_at),
        sent_at: String(row.sent_at || ""),
      };
      deliveries.push(payload);
      broadcastOutboundLogged(payload);
    }
  }

  let portalMessage: JobMessagePayload | null = null;
  if (params.postToPortalThread !== false) {
    const senderType = params.onlyIfAutoEnabled ? "system" : "staff";
    const inserted = await get<Record<string, unknown>>(
      `INSERT INTO job_messages (job_id, audience, sender_type, sender_user_id, sender_username, sender_name, sender_role, body, pinned, mentions_json)
       VALUES (?, 'customer', ?, ?, ?, ?, ?, ?, 0, '[]')
       RETURNING *`,
      [
        ctx.job.id,
        senderType,
        params.triggeredByUserId ?? null,
        params.triggeredBy,
        params.triggeredByName || (senderType === "system" ? ctx.vars.company_name : params.triggeredBy),
        params.triggeredByRole || (senderType === "system" ? "Automated Alert" : "Staff"),
        renderedBody,
      ],
    );
    if (inserted) {
      portalMessage = hydrateMessageRow({
        ...inserted,
        job_identifier: ctx.job.identifier,
        customer_name: ctx.job.customer_name,
      });
      broadcastJobMessage(portalMessage, ctx.job.customer_id);
      if (params.triggeredByUserId) {
        await run(
          `INSERT INTO message_reads (user_id, job_id, audience, last_read_at)
           VALUES (?, ?, 'customer', datetime('now'))
           ON CONFLICT(user_id, job_id, audience) DO UPDATE SET last_read_at = datetime('now')`,
          [params.triggeredByUserId, ctx.job.id],
        );
      }
    }
  }

  void emitWebhookEvent("notification.sent", {
    job_id: ctx.job.id,
    identifier: ctx.job.identifier,
    customer_id: ctx.job.customer_id,
    customer_name: ctx.job.customer_name,
    template_key: params.templateKey ?? "custom",
    channels: channelsToRun,
    subject: renderedSubject,
    body: renderedBody,
    portal_url: ctx.portalUrl,
  });

  return { deliveries, portalMessage };
}

// ── Staff Summary & Unread Counts ──────────────────────────────────

function escapeCommsLike(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

async function canFieldSessionAccessJob(
  session: Awaited<ReturnType<typeof getSessionFromContext>>,
  jobId: string,
): Promise<boolean> {
  if (!session || !isFieldScopedSession(session)) return true;
  if (!session.technicianId) return false;
  await ensureOpsUpgradeSchema();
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
  return Boolean(match);
}

fsmCommsApp.get("/api/comms/summary", async (c) => {
  await ensureCommsSchema();
  const session = await getSessionFromContext(c);
  if (!session && !isAgentBypassRequest(c)) {
    return c.json({ error: "Authentication required" }, 401);
  }
  const userId = session?.userId || "agent";
  const username = (session?.username || "").toLowerCase();
  const fieldScoped = Boolean(session && isFieldScopedSession(session));
  if (fieldScoped) {
    await ensureOpsUpgradeSchema();
  }

  const summaryParams: unknown[] = [username, username ? `%"${username}"%` : "", userId, userId];
  let summaryScopeSql = "";
  if (fieldScoped) {
    summaryScopeSql = `
       AND m.job_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM jobs j_scope
         WHERE j_scope.id = m.job_id
           AND (
             j_scope.technician_id = ?
             OR EXISTS (
               SELECT 1 FROM job_technicians jt_scope
               WHERE jt_scope.job_id = j_scope.id AND jt_scope.technician_id = ?
             )
           )
       )`;
    summaryParams.push(session!.technicianId, session!.technicianId);
  }

  const rows = await query<{
    job_id: string;
    audience: "internal" | "customer";
    unread_count: number;
    mention_unread_count: number;
  }>(
    `SELECT
       m.job_id,
       m.audience,
       COUNT(*) AS unread_count,
       SUM(CASE WHEN ? != '' AND lower(m.mentions_json) LIKE ? THEN 1 ELSE 0 END) AS mention_unread_count
     FROM job_messages m
     LEFT JOIN message_reads r
       ON r.user_id = ? AND r.job_id = m.job_id AND r.audience = m.audience
     WHERE (m.sender_user_id IS NULL OR m.sender_user_id != ?)
       AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)${summaryScopeSql}
     GROUP BY m.job_id, m.audience`,
    summaryParams,
  );

  let internalUnread = 0;
  let customerUnread = 0;
  let mentionsUnread = 0;
  const byJob: Record<string, { internal: number; customer: number; total: number }> = {};

  for (const r of rows) {
    const cnt = Number(r.unread_count || 0);
    const mCnt = Number(r.mention_unread_count || 0);
    if (!byJob[r.job_id]) byJob[r.job_id] = { internal: 0, customer: 0, total: 0 };
    if (r.audience === "internal") {
      internalUnread += cnt;
      byJob[r.job_id].internal += cnt;
    } else {
      customerUnread += cnt;
      byJob[r.job_id].customer += cnt;
    }
    byJob[r.job_id].total += cnt;
    mentionsUnread += mCnt;
  }

  return c.json({
    internal_unread: internalUnread,
    customer_unread: customerUnread,
    mentions_unread: mentionsUnread,
    total_unread: internalUnread + customerUnread,
    by_job: byJob,
  });
});

// ── Staff Inbox (Active Threads + Mentionable Staff Directory) ──────

fsmCommsApp.get("/api/comms/inbox", async (c) => {
  await ensureCommsSchema();
  const session = await getSessionFromContext(c);
  if (!session && !isAgentBypassRequest(c)) {
    return c.json({ error: "Authentication required" }, 401);
  }
  const userId = session?.userId || "agent";
  const username = (session?.username || "").toLowerCase();
  const filter = (c.req.query("filter") || "all").toLowerCase();
  const search = (c.req.query("search") || "").trim().toLowerCase();

  const fieldScoped = Boolean(session && isFieldScopedSession(session));
  if (fieldScoped) {
    await ensureOpsUpgradeSchema();
  }

  const inboxParams: unknown[] = [
    userId,
    userId,
    userId,
    userId,
    userId,
    username,
    username ? `%"${username}"%` : "",
    userId,
  ];
  let whereExtra = "";
  if (fieldScoped) {
    whereExtra += `
       AND j.id IS NOT NULL
       AND (
         j.technician_id = ?
         OR EXISTS (
           SELECT 1 FROM job_technicians jt_scope
           WHERE jt_scope.job_id = j.id AND jt_scope.technician_id = ?
         )
       )`;
    inboxParams.push(session!.technicianId, session!.technicianId);
  }
  if (search) {
    const like = `%${escapeCommsLike(search)}%`;
    whereExtra += `
       AND (
         lower(j.identifier) LIKE ? ESCAPE '\\'
         OR lower(COALESCE(c.name, '')) LIKE ? ESCAPE '\\'
         OR lower(COALESCE(t.name, '')) LIKE ? ESCAPE '\\'
         OR lower(COALESCE(j.warranty_claim_number, '')) LIKE ? ESCAPE '\\'
         OR EXISTS (
           SELECT 1 FROM job_messages ms
           WHERE ms.job_id = j.id AND lower(COALESCE(ms.body, '')) LIKE ? ESCAPE '\\'
         )
       )`;
    inboxParams.push(like, like, like, like, like);
  }

  const rawThreads = await query<Record<string, unknown>>(
    `SELECT
       j.id AS job_id,
       j.identifier AS job_identifier,
       j.status AS job_status,
       j.scheduled_date,
       j.scheduled_time,
       c.id AS customer_id,
       c.name AS customer_name,
       COALESCE(c.phone, '') AS customer_phone,
       COALESCE(c.email, '') AS customer_email,
       t.name AS technician_name,
       (SELECT COUNT(*) FROM job_messages m WHERE m.job_id = j.id AND m.audience = 'internal') AS internal_count,
       (SELECT COUNT(*) FROM job_messages m WHERE m.job_id = j.id AND m.audience = 'customer') AS customer_count,
       (SELECT COUNT(*) FROM job_messages m WHERE m.job_id = j.id AND m.audience = 'internal' AND m.pinned = 1) AS pinned_count,
       (SELECT COUNT(*) FROM job_messages m
          LEFT JOIN message_reads r ON r.user_id = ? AND r.job_id = m.job_id AND r.audience = 'internal'
          WHERE m.job_id = j.id AND m.audience = 'internal'
            AND (m.sender_user_id IS NULL OR m.sender_user_id != ?)
            AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)) AS internal_unread,
       (SELECT COUNT(*) FROM job_messages m
          LEFT JOIN message_reads r ON r.user_id = ? AND r.job_id = m.job_id AND r.audience = 'customer'
          WHERE m.job_id = j.id AND m.audience = 'customer'
            AND (m.sender_user_id IS NULL OR m.sender_user_id != ?)
            AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)) AS customer_unread,
       (SELECT COUNT(*) FROM job_messages m
          LEFT JOIN message_reads r ON r.user_id = ? AND r.job_id = m.job_id AND r.audience = m.audience
          WHERE m.job_id = j.id
            AND ? != '' AND lower(m.mentions_json) LIKE ?
            AND (m.sender_user_id IS NULL OR m.sender_user_id != ?)
            AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)) AS mention_unread,
       (SELECT m.body FROM job_messages m WHERE m.job_id = j.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_body,
       (SELECT m.sender_name FROM job_messages m WHERE m.job_id = j.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_sender_name,
       (SELECT m.audience FROM job_messages m WHERE m.job_id = j.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_audience,
       (SELECT m.created_at FROM job_messages m WHERE m.job_id = j.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_at
     FROM jobs j
     JOIN customers c ON c.id = j.customer_id
     LEFT JOIN technicians t ON t.id = j.technician_id
     WHERE EXISTS (SELECT 1 FROM job_messages m WHERE m.job_id = j.id AND m.job_id IS NOT NULL)${whereExtra}
     ORDER BY last_message_at DESC
     LIMIT 100`,
    inboxParams,
  );

  const threads = rawThreads
    .map((r) => {
      const internalUnread = Number(r.internal_unread || 0);
      const customerUnread = Number(r.customer_unread || 0);
      return {
        job_id: String(r.job_id),
        job_identifier: String(r.job_identifier),
        job_status: String(r.job_status || "scheduled"),
        scheduled_date: String(r.scheduled_date || ""),
        scheduled_time: String(r.scheduled_time || ""),
        customer_id: String(r.customer_id),
        customer_name: String(r.customer_name || ""),
        customer_phone: String(r.customer_phone || ""),
        customer_email: String(r.customer_email || ""),
        technician_name: r.technician_name ? String(r.technician_name) : null,
        internal_count: Number(r.internal_count || 0),
        customer_count: Number(r.customer_count || 0),
        pinned_count: Number(r.pinned_count || 0),
        internal_unread: internalUnread,
        customer_unread: customerUnread,
        mention_unread: Number(r.mention_unread || 0),
        total_unread: internalUnread + customerUnread,
        last_message_body: String(r.last_message_body || ""),
        last_sender_name: String(r.last_sender_name || ""),
        last_audience: r.last_audience === "customer" ? "customer" : "internal",
        last_message_at: String(r.last_message_at || ""),
      };
    })
    .filter((t) => {
      if (filter === "unread" && t.total_unread === 0) return false;
      if (filter === "internal" && t.internal_count === 0) return false;
      if (filter === "customer" && t.customer_count === 0) return false;
      if (filter === "mentions" && t.mention_unread === 0) return false;
      return true;
    });

  const mentionableUsers = await query<{ username: string; display_name: string; role_name: string }>(
    `SELECT u.username, u.display_name, r.name AS role_name
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.is_active = 1
     ORDER BY u.display_name ASC`,
  );

  return c.json({ threads, mentionable_users: mentionableUsers });
});

// ── Per-Job Messages (Internal Staff + Customer Thread) ────────────

fsmCommsApp.get("/api/jobs/:id/messages", async (c) => {
  await ensureCommsSchema();
  const { session, errorResponse } = await checkPermission(c, [
    "action.comms.internal_chat",
    "action.comms.send_customer",
    "tab.jobs",
    "tab.dispatch",
  ]);
  if (errorResponse) return errorResponse as never;

  const jobId = c.req.param("id");
  const job = await get<{ id: string; identifier: string; customer_id: string; customer_name: string }>(
    `SELECT j.id, j.identifier, j.customer_id, c.name AS customer_name
     FROM jobs j JOIN customers c ON c.id = j.customer_id WHERE j.id = ?`,
    [jobId],
  );
  if (!job) return c.json({ error: "Job not found" }, 404);
  if (!(await canFieldSessionAccessJob(session, jobId))) {
    return c.json({ error: "Access denied: this job thread is not assigned to your field schedule." }, 403);
  }

  const rawRows = await query<Record<string, unknown>>(
    `SELECT * FROM job_messages WHERE job_id = ? ORDER BY created_at ASC, rowid ASC`,
    [jobId],
  );
  const all = rawRows.map((r) =>
    hydrateMessageRow({ ...r, job_identifier: job.identifier, customer_name: job.customer_name }),
  );
  const internal = all.filter((m) => m.audience === "internal");
  const customer = all.filter((m) => m.audience === "customer");
  const pinned = internal.filter((m) => m.pinned === 1);

  const userId = session?.userId || "agent";
  const reads = await query<{ audience: string; last_read_at: string }>(
    "SELECT audience, last_read_at FROM message_reads WHERE user_id = ? AND job_id = ?",
    [userId, jobId],
  );
  const readMap = new Map(reads.map((r) => [r.audience, r.last_read_at]));
  const internalReadAt = readMap.get("internal") || "";
  const customerReadAt = readMap.get("customer") || "";

  const internalUnread = internal.filter(
    (m) => m.sender_user_id !== userId && (!internalReadAt || m.created_at > internalReadAt),
  ).length;
  const customerUnread = customer.filter(
    (m) => m.sender_user_id !== userId && (!customerReadAt || m.created_at > customerReadAt),
  ).length;

  const staffMentions = await query<{ username: string; display_name: string; role_name: string }>(
    `SELECT u.username, u.display_name, r.name AS role_name
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.is_active = 1
     ORDER BY u.display_name ASC`,
  );

  const recentOutbound = await query<Record<string, unknown>>(
    `SELECT * FROM outbound_messages WHERE job_id = ? ORDER BY created_at DESC LIMIT 20`,
    [jobId],
  );

  return c.json({
    job_id: job.id,
    job_identifier: job.identifier,
    internal,
    customer,
    pinned,
    unread: { internal: internalUnread, customer: customerUnread },
    staff_mentions: staffMentions,
    recent_outbound: recentOutbound,
  });
});

const PostJobMessageSchema = z.object({
  audience: z.enum(["internal", "customer"]),
  body: z.string().trim().min(1, "Message cannot be empty").max(2000),
  pinned: z.boolean().optional(),
  client_msg_id: z.string().trim().max(120).optional(),
  deliver_channel: z.enum(["portal", "sms", "email", "both"]).optional(),
});

fsmCommsApp.post("/api/jobs/:id/messages", async (c) => {
  await ensureCommsSchema();
  const jobId = c.req.param("id");
  const parsed = PostJobMessageSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid message payload" }, 400);
  }
  const data = parsed.data;

  const requiredPerm = data.audience === "customer" ? "action.comms.send_customer" : "action.comms.internal_chat";
  const { session, errorResponse } = await checkPermission(c, requiredPerm);
  if (errorResponse) return errorResponse as never;

  const job = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    customer_name: string;
    customer_phone: string;
    customer_email: string;
  }>(
    `SELECT j.id, j.identifier, j.customer_id, c.name AS customer_name,
            COALESCE(c.phone, '') AS customer_phone, COALESCE(c.email, '') AS customer_email
     FROM jobs j JOIN customers c ON c.id = j.customer_id WHERE j.id = ?`,
    [jobId],
  );
  if (!job) return c.json({ error: "Job not found" }, 404);
  if (!(await canFieldSessionAccessJob(session, jobId))) {
    return c.json({ error: "Access denied: this job thread is not assigned to your field schedule." }, 403);
  }

  // Idempotent deduplication for offline outbox retries
  if (data.client_msg_id) {
    const existing = await get<Record<string, unknown>>(
      "SELECT * FROM job_messages WHERE client_msg_id = ?",
      [data.client_msg_id],
    );
    if (existing) {
      return c.json({
        message: hydrateMessageRow({ ...existing, job_identifier: job.identifier, customer_name: job.customer_name }),
        deduplicated: true,
      }, 200);
    }
  }

  const actor = await getActorAttribution(c);
  const senderUserId = session?.userId ?? null;
  const senderName = session?.displayName || actor.actorName || "Staff";
  const senderUsername = session?.username || actor.username || "staff";
  const senderRole = session?.roleName || actor.actorRole || "Staff";

  let mentions: string[] = [];
  if (data.audience === "internal") {
    const users = await query<{ username: string }>("SELECT lower(username) AS username FROM users WHERE is_active = 1");
    mentions = extractMentionsFromBody(data.body, new Set(users.map((u) => u.username)));
  }

  const pinnedVal = data.audience === "internal" && data.pinned ? 1 : 0;

  const inserted = await get<Record<string, unknown>>(
    `INSERT INTO job_messages
      (job_id, client_msg_id, audience, sender_type, sender_user_id, sender_username, sender_name, sender_role, body, pinned, mentions_json)
     VALUES (?, ?, ?, 'staff', ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
    [
      job.id,
      data.client_msg_id || null,
      data.audience,
      senderUserId,
      senderUsername,
      senderName,
      senderRole,
      data.body,
      pinnedVal,
      JSON.stringify(mentions),
    ],
  );

  const message = hydrateMessageRow({
    ...inserted!,
    job_identifier: job.identifier,
    customer_name: job.customer_name,
  });

  if (senderUserId) {
    await run(
      `INSERT INTO message_reads (user_id, job_id, audience, last_read_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(user_id, job_id, audience) DO UPDATE SET last_read_at = datetime('now')`,
      [senderUserId, job.id, data.audience],
    );
  }

  broadcastJobMessage(message, job.customer_id);

  // If staff chose external SMS/Email delivery alongside the customer thread message
  let deliveries: OutboundMessagePayload[] = [];
  if (data.audience === "customer" && data.deliver_channel && data.deliver_channel !== "portal") {
    const res = await triggerCustomerNotification({
      jobId: job.id,
      templateKey: null,
      channelOverride: data.deliver_channel,
      customSubject: `Message regarding ${job.identifier}`,
      customBody: data.body,
      triggeredBy: senderUsername,
      triggeredByUserId: senderUserId,
      triggeredByName: senderName,
      triggeredByRole: senderRole,
      postToPortalThread: false,
    });
    deliveries = res.deliveries;
  }

  return c.json({ message, deliveries }, 201);
});

fsmCommsApp.patch("/api/messages/:id/pin", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, "action.comms.internal_chat");
  if (errorResponse) return errorResponse as never;

  const id = c.req.param("id");
  const existing = await get<{ id: string; job_id: string; audience: string; pinned: number }>(
    "SELECT id, job_id, audience, pinned FROM job_messages WHERE id = ?",
    [id],
  );
  if (!existing) return c.json({ error: "Message not found" }, 404);
  if (existing.audience !== "internal") {
    return c.json({ error: "Only internal staff messages can be pinned" }, 400);
  }

  const body = (await c.req.json().catch(() => ({}))) as { pinned?: boolean };
  const nextPinned = typeof body.pinned === "boolean" ? (body.pinned ? 1 : 0) : existing.pinned ? 0 : 1;

  await run("UPDATE job_messages SET pinned = ? WHERE id = ?", [nextPinned, id]);
  broadcastMessagePinned(existing.job_id, id, nextPinned);

  return c.json({ ok: true, id, pinned: nextPinned });
});

fsmCommsApp.post("/api/jobs/:id/messages/read", async (c) => {
  await ensureCommsSchema();
  const session = await getSessionFromContext(c);
  if (!session && !isAgentBypassRequest(c)) {
    return c.json({ error: "Authentication required" }, 401);
  }
  const userId = session?.userId || "agent";
  const jobId = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as { audience?: "internal" | "customer" | "all" };
  const audiences: Array<"internal" | "customer"> =
    body.audience === "internal"
      ? ["internal"]
      : body.audience === "customer"
        ? ["customer"]
        : ["internal", "customer"];

  for (const aud of audiences) {
    await run(
      `INSERT INTO message_reads (user_id, job_id, audience, last_read_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(user_id, job_id, audience) DO UPDATE SET last_read_at = datetime('now')`,
      [userId, jobId, aud],
    );
    broadcastReadUpdated(userId, jobId, aud);
  }
  return c.json({ ok: true });
});

// ── Template Preview & Send on a Job ───────────────────────────────

fsmCommsApp.get("/api/jobs/:id/notifications/preview", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, ["action.comms.send_customer", "tab.jobs", "tab.dispatch"]);
  if (errorResponse) return errorResponse as never;

  const jobId = c.req.param("id");
  const templateKey = (c.req.query("template_key") || "appointment_reminder").trim();
  const etaRaw = c.req.query("eta_minutes");
  const etaMinutes = etaRaw ? Math.max(1, Math.min(240, parseInt(etaRaw, 10) || 15)) : undefined;

  const tpl = await get<{
    template_key: string;
    name: string;
    channel: "sms" | "email" | "both";
    subject: string;
    body: string;
  }>(
    "SELECT template_key, name, channel, subject, body FROM notification_templates WHERE template_key = ?",
    [templateKey],
  );
  if (!tpl) return c.json({ error: "Template not found" }, 404);

  const origin = new URL(c.req.url).origin;
  const ctx = await buildJobTemplateVariables(jobId, { etaMinutes, origin });
  if (!ctx) return c.json({ error: "Job not found" }, 404);

  return c.json({
    template_key: tpl.template_key,
    template_name: tpl.name,
    channel: tpl.channel,
    recipient_phone: ctx.job.customer_phone,
    recipient_email: ctx.job.customer_email,
    subject: renderTokens(tpl.subject, ctx.vars),
    body: renderTokens(tpl.body, ctx.vars),
    portal_url: ctx.portalUrl,
  });
});

const SendJobNotificationSchema = z.object({
  template_key: z
    .enum([
      "tech_en_route",
      "appointment_confirmed",
      "appointment_reminder",
      "quote_sent",
      "invoice_sent",
      "payment_reminder",
      "job_completed",
    ])
    .nullable()
    .optional(),
  channel: z.enum(["sms", "email", "both", "portal"]).optional(),
  subject: z.string().max(240).optional(),
  body: z.string().trim().min(1, "Notification body is required").max(2000).optional(),
  eta_minutes: z.number().int().min(1).max(240).optional(),
});

fsmCommsApp.post("/api/jobs/:id/notifications/send", async (c) => {
  await ensureCommsSchema();
  const { session, errorResponse } = await checkPermission(c, "action.comms.send_customer");
  if (errorResponse) return errorResponse as never;

  const jobId = c.req.param("id");
  const parsed = SendJobNotificationSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid notification payload" }, 400);
  }
  const data = parsed.data;
  const actor = await getActorAttribution(c);
  const origin = new URL(c.req.url).origin;

  const result = await triggerCustomerNotification({
    jobId,
    templateKey: data.template_key ?? null,
    channelOverride: data.channel,
    customSubject: data.subject,
    customBody: data.body,
    etaMinutes: data.eta_minutes,
    origin,
    triggeredBy: session?.username || actor.username,
    triggeredByUserId: session?.userId ?? null,
    triggeredByName: session?.displayName || actor.actorName,
    triggeredByRole: session?.roleName || actor.actorRole,
    onlyIfAutoEnabled: false,
    postToPortalThread: true,
  });

  if (result.skipped) {
    return c.json({ error: "Unable to send notification for this job" }, 400);
  }

  await recordJobAudit({
    jobId,
    actorName: session?.username || actor.actorName,
    actorRole: session?.roleName || actor.actorRole,
    action: "customer_notification",
    summary: `Customer notification sent (${data.template_key || "custom"}) via ${data.channel || "template default"}`,
    changes: [],
  });

  return c.json({ ok: true, deliveries: result.deliveries, portal_message: result.portalMessage }, 201);
});

// ── Outbound Delivery Log & Retry ──────────────────────────────────

fsmCommsApp.get("/api/comms/outbound", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, [
    "action.comms.send_customer",
    "action.comms.internal_chat",
    "tab.dispatch",
    "tab.jobs",
    "tab.settings",
  ]);
  if (errorResponse) return errorResponse as never;

  const channel = (c.req.query("channel") || "").trim().toLowerCase();
  const status = (c.req.query("status") || "").trim().toLowerCase();
  const jobId = (c.req.query("job_id") || "").trim();
  const search = (c.req.query("search") || "").trim();
  const limit = Math.min(200, Math.max(10, parseInt(c.req.query("limit") || "80", 10) || 80));

  let where = "WHERE 1=1";
  const params: unknown[] = [];
  if (channel && ["sms", "email", "webhook", "portal"].includes(channel)) {
    where += " AND o.channel = ?";
    params.push(channel);
  }
  if (status && ["queued", "sent", "delivered", "logged", "failed", "blocked"].includes(status)) {
    where += " AND o.status = ?";
    params.push(status);
  }
  if (jobId) {
    where += " AND o.job_id = ?";
    params.push(jobId);
  }
  if (search) {
    where += " AND (c.name LIKE ? OR o.recipient LIKE ? OR o.body LIKE ? OR COALESCE(j.identifier, '') LIKE ?)";
    const s = `%${search}%`;
    params.push(s, s, s, s);
  }

  const rows = await query<Record<string, unknown>>(
    `SELECT o.*, c.name AS customer_name, j.identifier AS job_identifier
     FROM outbound_messages o
     JOIN customers c ON c.id = o.customer_id
     LEFT JOIN jobs j ON j.id = o.job_id
     ${where}
     ORDER BY o.created_at DESC
     LIMIT ?`,
    [...params, limit],
  );

  return c.json({ outbound: rows });
});

fsmCommsApp.post("/api/comms/outbound/:id/retry", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, "action.comms.send_customer");
  if (errorResponse) return errorResponse as never;

  const id = c.req.param("id");
  const existing = await get<{
    id: string;
    job_id: string | null;
    customer_id: string;
    template_key: string | null;
    channel: "sms" | "email" | "webhook" | "portal";
    recipient: string;
    subject: string;
    body: string;
    retry_count: number;
    customer_name: string;
    job_identifier: string | null;
  }>(
    `SELECT o.*, c.name AS customer_name, j.identifier AS job_identifier
     FROM outbound_messages o
     JOIN customers c ON c.id = o.customer_id
     LEFT JOIN jobs j ON j.id = o.job_id
     WHERE o.id = ?`,
    [id],
  );
  if (!existing) return c.json({ error: "Outbound message not found" }, 404);

  const portalToken = await getOrCreatePortalToken(existing.customer_id, existing.job_id);
  const ch: "sms" | "email" | "portal" =
    existing.channel === "sms" || existing.channel === "email" ? existing.channel : "portal";

  const result = await deliverSingleChannel({
    channel: ch,
    recipient: existing.recipient,
    subject: existing.subject,
    body: existing.body,
    jobId: existing.job_id || "",
    jobIdentifier: existing.job_identifier || "",
    customerId: existing.customer_id,
    customerName: existing.customer_name,
    templateKey: existing.template_key,
    portalUrl: `/portal/${portalToken}`,
  });

  const nextRetry = Number(existing.retry_count || 0) + 1;
  const updated = await get<Record<string, unknown>>(
    `UPDATE outbound_messages
     SET status = ?, provider = ?, provider_response = ?, retry_count = ?, sent_at = datetime('now')
     WHERE id = ?
     RETURNING *`,
    [result.status, result.provider, result.responseText, nextRetry, id],
  );

  if (updated) {
    broadcastOutboundLogged({
      id: String(updated.id),
      job_id: updated.job_id ? String(updated.job_id) : null,
      job_identifier: existing.job_identifier,
      customer_id: String(updated.customer_id),
      customer_name: existing.customer_name,
      template_key: updated.template_key ? String(updated.template_key) : null,
      channel: String(updated.channel),
      recipient: String(updated.recipient),
      subject: String(updated.subject),
      body: String(updated.body),
      status: String(updated.status),
      provider: String(updated.provider),
      provider_response: String(updated.provider_response),
      retry_count: Number(updated.retry_count || 0),
      triggered_by: String(updated.triggered_by),
      created_at: String(updated.created_at),
      sent_at: String(updated.sent_at || ""),
    });
  }

  return c.json({
    ok: true,
    outbound: {
      ...updated,
      customer_name: existing.customer_name,
      job_identifier: existing.job_identifier,
    },
  });
});

// ── Notification Templates (Read for Staff, Edit for Admin+PIN) ────

fsmCommsApp.get("/api/comms/templates", async (c) => {
  await ensureCommsSchema();
  const session = await getSessionFromContext(c);
  if (!session && !isAgentBypassRequest(c)) {
    return c.json({ error: "Authentication required" }, 401);
  }
  const templates = await query<Record<string, unknown>>(
    "SELECT * FROM notification_templates ORDER BY rowid ASC",
  );
  return c.json({ templates });
});

const UpdateTemplateSchema = z.object({
  channel: z.enum(["sms", "email", "both"]).optional(),
  subject: z.string().max(240).optional(),
  body: z.string().trim().min(5, "Template body is too short").max(2000).optional(),
  auto_send: z.boolean().optional(),
  is_active: z.boolean().optional(),
});

fsmCommsApp.put("/api/comms/templates/:key", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;

  const key = c.req.param("key");
  const existing = await get<{ id: string }>("SELECT id FROM notification_templates WHERE template_key = ?", [key]);
  if (!existing) return c.json({ error: "Template not found" }, 404);

  const parsed = UpdateTemplateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid template update" }, 400);
  }
  const d = parsed.data;
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (d.channel !== undefined) {
    sets.push("channel = ?");
    vals.push(d.channel);
  }
  if (d.subject !== undefined) {
    sets.push("subject = ?");
    vals.push(d.subject);
  }
  if (d.body !== undefined) {
    sets.push("body = ?");
    vals.push(d.body);
  }
  if (d.auto_send !== undefined) {
    sets.push("auto_send = ?");
    vals.push(d.auto_send ? 1 : 0);
  }
  if (d.is_active !== undefined) {
    sets.push("is_active = ?");
    vals.push(d.is_active ? 1 : 0);
  }
  if (sets.length > 0) {
    sets.push("updated_at = datetime('now')");
    await run(`UPDATE notification_templates SET ${sets.join(", ")} WHERE template_key = ?`, [...vals, key]);
  }
  const updated = await get("SELECT * FROM notification_templates WHERE template_key = ?", [key]);
  return c.json({ ok: true, template: updated });
});

// ── Admin Delivery Hooks Settings (Write-Only Encrypted Vault) ─────

fsmCommsApp.get("/api/settings/comms", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;

  const envSmsUrl = (process.env.SMS_WEBHOOK_URL || "").trim();
  const envEmailUrl = (process.env.EMAIL_WEBHOOK_URL || "").trim();

  const [smsUrlStatus, smsTokenStatus, emailUrlStatus, emailTokenStatus] = await Promise.all([
    getEncryptedSettingStatus("sms_webhook_url", {
      validator: (v) => validateWebhookUrl(v).valid,
      envValue: envSmsUrl,
    }),
    getEncryptedSettingStatus("sms_webhook_token", {
      validator: (v) => v.length > 0 && !isObviousPlaceholder(v),
    }),
    getEncryptedSettingStatus("email_webhook_url", {
      validator: (v) => validateWebhookUrl(v).valid,
      envValue: envEmailUrl,
    }),
    getEncryptedSettingStatus("email_webhook_token", {
      validator: (v) => v.length > 0 && !isObviousPlaceholder(v),
    }),
  ]);

  const smsFromRow = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = 'sms_from_number'");
  const emailFromRow = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = 'email_from_address'");

  const hasSavedSmsUrl = smsUrlStatus.isValid;
  const hasSavedSmsToken = smsTokenStatus.isValid;
  const hasSavedEmailUrl = emailUrlStatus.isValid;
  const hasSavedEmailToken = emailTokenStatus.isValid;

  const hasEnvSms = envSmsUrl.length > 0;
  const hasEnvEmail = envEmailUrl.length > 0;

  const [smtp, delivery_modes] = await Promise.all([
    getSafeSmtpSettingsForUi(),
    getCommsDeliveryModes(),
  ]);

  return c.json({
    sms: {
      configured: hasSavedSmsUrl || smsUrlStatus.envValid,
      hasSavedUrl: hasSavedSmsUrl,
      hasSavedToken: hasSavedSmsToken,
      hasEnvUrl: hasEnvSms,
      hasEnvFallback: smsUrlStatus.hasEnvFallback && smsUrlStatus.envValid,
      vaultStatus: smsUrlStatus.vaultStatus,
      urlVaultStatus: smsUrlStatus.vaultStatus,
      tokenVaultStatus: smsTokenStatus.vaultStatus,
      fromNumber: (smsFromRow?.value || process.env.SMS_FROM_NUMBER || "").trim(),
    },
    email: {
      configured: hasSavedEmailUrl || emailUrlStatus.envValid,
      hasSavedUrl: hasSavedEmailUrl,
      hasSavedToken: hasSavedEmailToken,
      hasEnvUrl: hasEnvEmail,
      hasEnvFallback: emailUrlStatus.hasEnvFallback && emailUrlStatus.envValid,
      vaultStatus: emailUrlStatus.vaultStatus,
      urlVaultStatus: emailUrlStatus.vaultStatus,
      tokenVaultStatus: emailTokenStatus.vaultStatus,
      fromAddress: (emailFromRow?.value || process.env.EMAIL_FROM_ADDRESS || "").trim(),
    },
    smtp,
    delivery_modes,
    vault_status: {
      sms_webhook_url: smsUrlStatus.vaultStatus,
      sms_webhook_token: smsTokenStatus.vaultStatus,
      email_webhook_url: emailUrlStatus.vaultStatus,
      email_webhook_token: emailTokenStatus.vaultStatus,
      smtp_pass_encrypted: smtp.smtp_pass_vault_status,
    },
  });
});

// ── Admin SMTP Email Settings & Per-Event Toggles (Step-Up PIN) ────

const EventChannelToggleSchema = z.object({
  email: z.boolean().optional(),
  sms: z.boolean().optional(),
});

const UpdateSmtpSettingsSchema = z.object({
  email_enabled: z.boolean().optional(),
  smtp_host: z.string().trim().min(1, "SMTP host is required").max(255).optional(),
  smtp_port: z.coerce.number().int().min(1).max(65535).optional(),
  smtp_secure: z.boolean().optional(),
  smtp_user: z.string().trim().max(255).optional(),
  smtp_pass: z.string().max(500).optional(),
  clear_smtp_pass: z.boolean().optional(),
  smtp_from_name: z.string().trim().max(120).optional(),
  event_toggles: z
    .object({
      booking_confirmed: EventChannelToggleSchema.optional(),
      tech_en_route: EventChannelToggleSchema.optional(),
      job_completed: EventChannelToggleSchema.optional(),
    })
    .optional(),
});

fsmCommsApp.get("/api/settings/comms/smtp", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;

  const smtp = await getSafeSmtpSettingsForUi();
  return c.json({ smtp });
});

fsmCommsApp.put("/api/settings/comms/smtp", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;

  const parsed = UpdateSmtpSettingsSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid SMTP settings" }, 400);
  }
  const d = parsed.data;
  const saved = await saveSmtpSettings({
    email_enabled: d.email_enabled,
    smtp_host: d.smtp_host,
    smtp_port: d.smtp_port,
    smtp_secure: d.smtp_secure,
    smtp_user: d.smtp_user,
    smtp_pass: d.smtp_pass,
    clear_smtp_pass: d.clear_smtp_pass,
    smtp_from_name: d.smtp_from_name,
    event_toggles: d.event_toggles
      ? {
          ...(d.event_toggles.booking_confirmed
            ? {
                booking_confirmed: {
                  email: d.event_toggles.booking_confirmed.email ?? true,
                  sms: d.event_toggles.booking_confirmed.sms ?? true,
                },
              }
            : {}),
          ...(d.event_toggles.tech_en_route
            ? {
                tech_en_route: {
                  email: d.event_toggles.tech_en_route.email ?? true,
                  sms: d.event_toggles.tech_en_route.sms ?? true,
                },
              }
            : {}),
          ...(d.event_toggles.job_completed
            ? {
                job_completed: {
                  email: d.event_toggles.job_completed.email ?? true,
                  sms: d.event_toggles.job_completed.sms ?? true,
                },
              }
            : {}),
        }
      : undefined,
  });

  return c.json({ ok: true, smtp: saved });
});

const TestSmtpEmailSchema = z.object({
  to: z.string().trim().email("Enter a valid recipient email address").max(254),
});

fsmCommsApp.post("/api/settings/comms/test-email", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;

  const parsed = TestSmtpEmailSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Valid test email address is required" }, 400);
  }

  const origin = new URL(c.req.url).origin;
  const result = await sendTestSmtpEmail({ to: parsed.data.to, origin });
  return c.json(result, result.ok ? 200 : 400);
});

// ── Job Notification History & Resend Receipt / Link ───────────────

fsmCommsApp.get("/api/jobs/:id/notification-logs", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, [
    "action.comms.send_customer",
    "action.comms.internal_chat",
    "tab.jobs",
    "tab.dispatch",
  ]);
  if (errorResponse) return errorResponse as never;

  const jobId = c.req.param("id");
  const job = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    customer_email: string;
    customer_phone: string;
    email_opt_in: number;
    sms_opt_in: number;
  }>(
    `SELECT j.id, j.identifier, j.customer_id,
            COALESCE(c.email, '') AS customer_email,
            COALESCE(c.phone, '') AS customer_phone,
            COALESCE(c.email_opt_in, 1) AS email_opt_in,
            COALESCE(c.sms_opt_in, 1) AS sms_opt_in
     FROM jobs j
     JOIN customers c ON c.id = j.customer_id
     WHERE j.id = ?`,
    [jobId],
  );
  if (!job) return c.json({ error: "Job not found" }, 404);

  const logs = await getJobNotificationLogs(jobId);
  return c.json({
    job_id: job.id,
    job_identifier: job.identifier,
    customer: {
      id: job.customer_id,
      email: job.customer_email,
      phone: job.customer_phone,
      email_opt_in: Number(job.email_opt_in ?? 1) === 1,
      sms_opt_in: Number(job.sms_opt_in ?? 1) === 1,
    },
    logs,
  });
});

const ResendReceiptSchema = z.object({
  channel: z.enum(["email", "sms", "both"]).default("both"),
});

fsmCommsApp.post("/api/jobs/:id/resend-receipt", async (c) => {
  await ensureCommsSchema();
  const { session, errorResponse } = await checkPermission(c, [
    "action.comms.send_customer",
    "action.jobs.create_edit",
  ]);
  if (errorResponse) return errorResponse as never;

  const jobId = c.req.param("id");
  const existing = await get<{ id: string; identifier: string }>("SELECT id, identifier FROM jobs WHERE id = ?", [
    jobId,
  ]);
  if (!existing) return c.json({ error: "Job not found" }, 404);

  const parsed = ResendReceiptSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid channel selection" }, 400);
  }

  const actor = await getActorAttribution(c);
  const origin = new URL(c.req.url).origin;

  const result = await dispatchLifecycleNotification({
    jobId,
    eventType: "job_completed",
    channels: parsed.data.channel,
    manualResend: true,
    origin,
    triggeredBy: session?.username || actor.username || "staff",
    triggeredByUserId: session?.userId ?? null,
    triggeredByName: session?.displayName || actor.actorName,
    triggeredByRole: session?.roleName || actor.actorRole,
    postToPortalThread: true,
  });

  await recordJobAudit({
    jobId,
    actorName: session?.username || actor.actorName,
    actorRole: session?.roleName || actor.actorRole,
    action: "receipt_resent",
    summary: `Resent receipt & Customer Portal link via ${parsed.data.channel.toUpperCase()}`,
    changes: [],
  });

  return c.json({ ok: true, logs: result.logs, portal_url: result.portalUrl }, 201);
});

const UpdateCommsSettingsSchema = z.object({
  email_delivery_mode: z.enum(["managed", "custom"]).optional(),
  managed_email_reply_to: z.string().max(254).optional(),
  sms_delivery_mode: z.enum(["managed", "custom"]).optional(),
  sms_webhook_url: z.string().max(1000).optional(),
  sms_webhook_token: z.string().max(500).optional(),
  sms_from_number: z.string().max(64).optional(),
  clear_sms_hook: z.boolean().optional(),
  email_webhook_url: z.string().max(1000).optional(),
  email_webhook_token: z.string().max(500).optional(),
  email_from_address: z.string().max(160).optional(),
  clear_email_hook: z.boolean().optional(),
});

fsmCommsApp.put("/api/settings/comms", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;

  const parsed = UpdateCommsSettingsSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid delivery settings" }, 400);
  }
  const d = parsed.data;

  if (
    d.email_delivery_mode !== undefined ||
    d.managed_email_reply_to !== undefined ||
    d.sms_delivery_mode !== undefined
  ) {
    await saveCommsDeliveryModes({
      email_delivery_mode: d.email_delivery_mode,
      managed_email_reply_to: d.managed_email_reply_to,
      sms_delivery_mode: d.sms_delivery_mode,
    });
  }

  if (d.clear_sms_hook) {
    await deleteAppSetting("sms_webhook_url");
    await deleteAppSetting("sms_webhook_token");
  } else {
    if (d.sms_webhook_url && d.sms_webhook_url.trim()) {
      const check = validateWebhookUrl(d.sms_webhook_url);
      if (!check.valid || !check.normalized) {
        return c.json({ error: check.reason || "SMS hook URL is invalid or targets a restricted network" }, 400);
      }
      await setEncryptedAppSetting("sms_webhook_url", check.normalized);
    }
    if (d.sms_webhook_token && d.sms_webhook_token.trim()) {
      await setEncryptedAppSetting("sms_webhook_token", d.sms_webhook_token.trim());
    }
  }

  if (d.sms_from_number !== undefined) {
    await run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('sms_from_number', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
      [d.sms_from_number.trim()],
    );
  }

  if (d.clear_email_hook) {
    await deleteAppSetting("email_webhook_url");
    await deleteAppSetting("email_webhook_token");
  } else {
    if (d.email_webhook_url && d.email_webhook_url.trim()) {
      const check = validateWebhookUrl(d.email_webhook_url);
      if (!check.valid || !check.normalized) {
        return c.json({ error: check.reason || "Email hook URL is invalid or targets a restricted network" }, 400);
      }
      await setEncryptedAppSetting("email_webhook_url", check.normalized);
    }
    if (d.email_webhook_token && d.email_webhook_token.trim()) {
      await setEncryptedAppSetting("email_webhook_token", d.email_webhook_token.trim());
    }
  }

  if (d.email_from_address !== undefined) {
    await run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('email_from_address', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
      [d.email_from_address.trim()],
    );
  }

  const delivery_modes = await getCommsDeliveryModes();
  return c.json({ ok: true, delivery_modes });
});

fsmCommsApp.post("/api/settings/comms/test", async (c) => {
  await ensureCommsSchema();
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;

  const body = (await c.req.json().catch(() => ({}))) as { channel?: "sms" | "email"; recipient?: string };
  const channel = body.channel === "email" ? "email" : "sms";
  const recipient = (body.recipient || (channel === "email" ? "test@example.com" : "+15550100")).trim();

  const res = await deliverSingleChannel({
    channel,
    recipient,
    subject: "Rikin Test Delivery",
    body: "This is a test notification from Rikin Settings confirming your delivery hook is reachable.",
    jobId: "",
    jobIdentifier: "TEST",
    customerId: "",
    customerName: "Test Recipient",
    templateKey: "test",
    portalUrl: "/portal/test",
  });

  return c.json({ ok: res.status === "sent" || res.status === "logged", ...res });
});

// ── Public Customer Portal Two-Way Messaging (STRICT CUSTOMER ISOLATION) ──

async function resolveValidPortalLink(token: string) {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return null;
  const link = await get<{ customer_id: string; job_id: string | null; revoked: number; expires_at: string }>(
    "SELECT customer_id, job_id, revoked, expires_at FROM portal_tokens WHERE token = ?",
    [token],
  );
  if (!link || Number(link.revoked) === 1) return null;
  if (link.expires_at && Date.parse(link.expires_at) < Date.now()) return null;
  return link;
}

fsmCommsApp.get("/api/portal/:token/messages", async (c) => {
  await ensureCommsSchema();
  const token = c.req.param("token");
  const link = await resolveValidPortalLink(token);
  if (!link) return c.json({ error: "This customer link is no longer active." }, 404);

  const requestedJobId = (c.req.query("job_id") || link.job_id || "").trim();
  let targetJob: { id: string; identifier: string } | null = null;
  if (requestedJobId) {
    targetJob =
      (await get<{ id: string; identifier: string }>(
        "SELECT id, identifier FROM jobs WHERE id = ? AND customer_id = ?",
        [requestedJobId, link.customer_id],
      )) ?? null;
  }
  if (!targetJob) {
    targetJob =
      (await get<{ id: string; identifier: string }>(
        "SELECT id, identifier FROM jobs WHERE customer_id = ? ORDER BY scheduled_date DESC, created_at DESC LIMIT 1",
        [link.customer_id],
      )) ?? null;
  }
  if (!targetJob) {
    return c.json({ job_id: null, messages: [] });
  }

  // STRICT ISOLATION: Only `audience = 'customer'` rows are ever selected or exposed
  const rows = await query<Record<string, unknown>>(
    `SELECT id, job_id, audience, sender_type, sender_name, sender_role, body, created_at
     FROM job_messages
     WHERE job_id = ? AND audience = 'customer'
     ORDER BY created_at ASC, rowid ASC`,
    [targetJob.id],
  );

  return c.json({
    job_id: targetJob.id,
    job_identifier: targetJob.identifier,
    messages: rows.map((r) => ({
      id: String(r.id),
      job_id: String(r.job_id),
      audience: "customer" as const,
      sender_type: r.sender_type === "customer" ? "customer" : r.sender_type === "system" ? "system" : "staff",
      sender_name: String(r.sender_name || "Service Team"),
      sender_role: String(r.sender_role || ""),
      body: String(r.body || ""),
      created_at: String(r.created_at || ""),
    })),
  });
});

const PortalReplySchema = z.object({
  job_id: z.string().uuid().optional(),
  body: z.string().trim().min(1, "Please enter a message").max(1500),
});

fsmCommsApp.post("/api/portal/:token/messages", async (c) => {
  await ensureCommsSchema();
  const token = c.req.param("token");
  const link = await resolveValidPortalLink(token);
  if (!link) return c.json({ error: "This customer link is no longer active." }, 404);

  if (isPortalRateLimited(token)) {
    return c.json({ error: "Too many messages sent. Please wait a moment and try again." }, 429);
  }

  const parsed = PortalReplySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid message" }, 400);
  }

  const customer = await get<{ id: string; name: string }>("SELECT id, name FROM customers WHERE id = ?", [
    link.customer_id,
  ]);
  if (!customer) return c.json({ error: "Customer not found" }, 404);

  const requestedJobId = parsed.data.job_id || link.job_id;
  let targetJob: { id: string; identifier: string } | null = null;
  if (requestedJobId) {
    targetJob =
      (await get<{ id: string; identifier: string }>(
        "SELECT id, identifier FROM jobs WHERE id = ? AND customer_id = ?",
        [requestedJobId, link.customer_id],
      )) ?? null;
  }
  if (!targetJob) {
    targetJob =
      (await get<{ id: string; identifier: string }>(
        "SELECT id, identifier FROM jobs WHERE customer_id = ? ORDER BY scheduled_date DESC, created_at DESC LIMIT 1",
        [link.customer_id],
      )) ?? null;
  }
  if (!targetJob) {
    return c.json({ error: "No active job found for this portal link" }, 404);
  }

  const inserted = await get<Record<string, unknown>>(
    `INSERT INTO job_messages
      (job_id, audience, sender_type, sender_user_id, sender_username, sender_name, sender_role, body, pinned, mentions_json)
     VALUES (?, 'customer', 'customer', NULL, '', ?, 'Customer', ?, 0, '[]')
     RETURNING *`,
    [targetJob.id, customer.name, parsed.data.body],
  );

  const message = hydrateMessageRow({
    ...inserted!,
    job_identifier: targetJob.identifier,
    customer_name: customer.name,
  });

  broadcastJobMessage(message, customer.id);

  void emitWebhookEvent("message.customer_received", {
    job_id: targetJob.id,
    identifier: targetJob.identifier,
    customer_id: customer.id,
    customer_name: customer.name,
    message_id: message.id,
    body: message.body,
  });

  return c.json(
    {
      message: {
        id: message.id,
        job_id: message.job_id,
        audience: "customer" as const,
        sender_type: "customer" as const,
        sender_name: message.sender_name,
        sender_role: "Customer",
        body: message.body,
        created_at: message.created_at,
      },
    },
    201,
  );
});

const InvoiceRemindSchema = z.object({
  channel: z.enum(["sms", "email", "both", "portal"]).optional(),
});

fsmCommsApp.post("/api/invoices/:id/remind", async (c) => {
  await ensureCommsSchema();
  const { session, errorResponse } = await checkPermission(c, "action.comms.send_customer");
  if (errorResponse) return errorResponse as never;

  const invoiceId = c.req.param("id");
  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = InvoiceRemindSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || "Invalid reminder request" }, 400);
  }

  const inv = await get<{
    id: string;
    identifier: string;
    customer_id: string;
    job_id: string | null;
    status: string;
    total: number;
    due_date: string | null;
    created_at: string;
    customer_name: string | null;
    customer_phone: string | null;
    customer_email: string | null;
  }>(
    `SELECT i.id, i.identifier, i.customer_id, i.job_id,
       i.status, i.total, i.due_date, i.created_at,
       c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email
     FROM invoices i
     LEFT JOIN customers c ON c.id = i.customer_id
     WHERE i.id = ?`,
    [invoiceId],
  );
  if (!inv) return c.json({ error: "Invoice not found" }, 404);
  if (inv.status === "paid" || inv.status === "cancelled") {
    return c.json({ error: `Cannot send payment reminder for a ${inv.status} invoice.` }, 400);
  }

  const paySummary = await getInvoicePaymentSummary(inv.id, Number(inv.total || 0), inv.status);
  const balanceDue = paySummary.balance_due;
  const amountDueStr = `$${balanceDue.toFixed(2)}`;
  const dueRef = inv.due_date || inv.created_at.slice(0, 10);
  const dueMs = Date.parse(`${dueRef}T00:00:00Z`);
  const daysOverdue = Number.isNaN(dueMs) ? 0 : Math.max(0, Math.floor((Date.now() - dueMs) / 86400000));
  const overdueClause = daysOverdue > 0 ? ` (${daysOverdue} day${daysOverdue === 1 ? "" : "s"} past due)` : "";

  const settings = await getWorkspaceSettings();
  const companyName = settings.company_name || "Rikin";
  const token = await getOrCreatePortalToken(inv.customer_id, inv.job_id);
  const originHeader = c.req.header("origin") || "";
  const portalUrl = originHeader ? `${originHeader.replace(/\/+$/, "")}/portal/${token}` : `/portal/${token}`;

  const tpl = await get<{
    channel: "sms" | "email" | "both";
    subject: string;
    body: string;
  }>("SELECT channel, subject, body FROM notification_templates WHERE template_key = 'payment_reminder'");

  const vars: Record<string, string> = {
    customer_name: inv.customer_name || "Customer",
    company_name: companyName,
    invoice_identifier: inv.identifier,
    job_identifier: inv.identifier,
    amount_due: amountDueStr,
    days_overdue: String(daysOverdue),
    overdue_clause: overdueClause,
    due_date: dueRef,
    portal_url: portalUrl,
  };

  const renderedSubject = renderTokens(
    tpl?.subject || "Payment Reminder: {{invoice_identifier}} ({{amount_due}} due) — {{company_name}}",
    vars,
  ).trim();
  const renderedBody = renderTokens(
    tpl?.body ||
      "Hi {{customer_name}}, friendly reminder that invoice {{invoice_identifier}} from {{company_name}} has an open balance of {{amount_due}}{{overdue_clause}}. View or pay online here: {{portal_url}}",
    vars,
  ).trim();

  const actor = await getActorAttribution(c);
  const triggeredBy = session?.username || actor.username || "staff";
  const selectedChannel = parsed.data.channel || tpl?.channel || "both";
  const remindedAt = new Date().toISOString();

  if (inv.job_id) {
    const res = await triggerCustomerNotification({
      jobId: inv.job_id,
      templateKey: "payment_reminder",
      channelOverride: selectedChannel,
      customSubject: renderedSubject,
      customBody: renderedBody,
      amountDue: amountDueStr,
      origin: originHeader,
      triggeredBy,
      triggeredByUserId: session?.userId ?? null,
      triggeredByName: session?.displayName || actor.actorName,
      triggeredByRole: session?.roleName || actor.actorRole || "Staff",
      postToPortalThread: true,
    });
    return c.json({
      ok: true,
      invoice_id: inv.id,
      invoice_identifier: inv.identifier,
      reminded_at: remindedAt,
      deliveries: res.deliveries,
    });
  }

  // Standalone invoice (not attached to a specific job)
  const channelsToRun: Array<"sms" | "email" | "portal"> =
    selectedChannel === "both"
      ? ["sms", "email"]
      : selectedChannel === "sms" || selectedChannel === "email"
        ? [selectedChannel]
        : ["portal"];

  const deliveries: OutboundMessagePayload[] = [];
  for (const ch of channelsToRun) {
    const recipient =
      ch === "sms"
        ? inv.customer_phone || inv.customer_email || "Customer Portal"
        : ch === "email"
          ? inv.customer_email || inv.customer_phone || "Customer Portal"
          : "Customer Portal";

    const result = await deliverSingleChannel({
      channel: ch,
      recipient,
      subject: renderedSubject,
      body: renderedBody,
      jobId: "",
      jobIdentifier: inv.identifier,
      customerId: inv.customer_id,
      customerName: inv.customer_name || "Customer",
      templateKey: "payment_reminder",
      portalUrl,
    });

    const row = await get<Record<string, unknown>>(
      `INSERT INTO outbound_messages
        (job_id, customer_id, template_key, channel, recipient, subject, body, status, provider, provider_response, triggered_by, sent_at)
       VALUES (NULL, ?, 'payment_reminder', ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       RETURNING *`,
      [
        inv.customer_id,
        ch,
        recipient,
        renderedSubject,
        renderedBody,
        result.status,
        result.provider,
        result.responseText,
        triggeredBy,
      ],
    );
    if (row) {
      const payload: OutboundMessagePayload = {
        id: String(row.id),
        job_id: null,
        job_identifier: inv.identifier,
        customer_id: String(row.customer_id),
        customer_name: inv.customer_name || "Customer",
        template_key: "payment_reminder",
        channel: String(row.channel),
        recipient: String(row.recipient),
        subject: String(row.subject),
        body: String(row.body),
        status: String(row.status),
        provider: String(row.provider),
        provider_response: String(row.provider_response),
        retry_count: Number(row.retry_count || 0),
        triggered_by: String(row.triggered_by),
        created_at: String(row.created_at),
        sent_at: String(row.sent_at || ""),
      };
      deliveries.push(payload);
      broadcastOutboundLogged(payload);
    }
  }

  return c.json({
    ok: true,
    invoice_id: inv.id,
    invoice_identifier: inv.identifier,
    reminded_at: remindedAt,
    deliveries,
  });
});

