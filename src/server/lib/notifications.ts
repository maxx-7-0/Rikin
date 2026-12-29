import nodemailer from "nodemailer";
import { get, query, run } from "../db.js";
import {
  deleteAppSetting,
  emitWebhookEvent,
  getEncryptedAppSetting,
  getEncryptedSettingStatus,
  getWorkspaceSettings,
  hasEncryptedAppSetting,
  resolveAndValidateWebhookUrl,
  setEncryptedAppSetting,
  type EncryptedSettingVaultStatus,
  type WorkspaceSettings,
} from "../fsm-auth-webhooks.js";
import { isObviousPlaceholder } from "./first-boot-provision.js";
import { getOrCreatePortalToken } from "../fsm-suite.js";
import {
  broadcastJobMessage,
  broadcastOutboundLogged,
  type JobMessagePayload,
  type OutboundMessagePayload,
} from "./realtime-hub.js";
import { ensureServiceReportSchema } from "./service-report-pdf.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export type LifecycleNotificationEvent = "booking_confirmed" | "tech_en_route" | "job_completed";
export type NotificationChannel = "email" | "sms";
export type NotificationLogStatus = "sent" | "failed" | "skipped";

export interface EventChannelToggle {
  email: boolean;
  sms: boolean;
}

export interface NotificationEventToggles {
  booking_confirmed: EventChannelToggle;
  tech_en_route: EventChannelToggle;
  job_completed: EventChannelToggle;
}

export interface LiveSmtpSettings {
  email_enabled: boolean;
  smtp_host: string;
  smtp_port: number;
  smtp_secure: boolean;
  smtp_user: string;
  smtp_pass: string;
  has_smtp_pass: boolean;
  smtp_pass_vault_status: EncryptedSettingVaultStatus;
  smtp_from_name: string;
  event_toggles: NotificationEventToggles;
}

export type EmailDeliveryMode = "managed" | "custom";
export type SmsDeliveryMode = "managed" | "custom";

export interface CommsDeliveryModes {
  email_delivery_mode: EmailDeliveryMode;
  managed_sender_address: string;
  managed_email_reply_to: string;
  managed_email_relay_configured: boolean;
  sms_delivery_mode: SmsDeliveryMode;
  managed_sms_relay_configured: boolean;
}

export interface SafeSmtpSettings {
  email_enabled: boolean;
  smtp_host: string;
  smtp_port: number;
  smtp_secure: boolean;
  smtp_user: string;
  smtp_pass_masked: string;
  has_smtp_pass: boolean;
  smtp_pass_vault_status: EncryptedSettingVaultStatus;
  smtp_from_name: string;
  event_toggles: NotificationEventToggles;
}

export interface NotificationLogRecord {
  id: string;
  job_id: string | null;
  customer_id: string | null;
  channel: NotificationChannel;
  event_type: string;
  recipient: string;
  status: NotificationLogStatus;
  provider_message_id: string;
  error_message: string;
  created_at: string;
}

export const MASKED_PASSWORD_SENTINEL = "••••••••";

export const SMTP_DEFAULTS = {
  email_enabled: false,
  smtp_host: "smtp.titan.email",
  smtp_port: 465,
  smtp_secure: true,
  smtp_user: "",
  smtp_from_name: "Service Elite",
} as const;

const SETTING_KEYS = [
  "email_enabled",
  "smtp_host",
  "smtp_port",
  "smtp_secure",
  "smtp_user",
  "smtp_from_name",
  "notify_booking_confirmed_email",
  "notify_booking_confirmed_sms",
  "notify_tech_en_route_email",
  "notify_tech_en_route_sms",
  "notify_job_completed_email",
  "notify_job_completed_sms",
] as const;

let schemaReady = false;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function ensureNotificationSchema(): Promise<void> {
  if (schemaReady) return;
  await ensureColumn("customers", "email_opt_in", "INTEGER NOT NULL DEFAULT 1");
  await ensureColumn("customers", "sms_opt_in", "INTEGER NOT NULL DEFAULT 1");
  await run(`
    CREATE TABLE IF NOT EXISTS notification_logs (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      channel TEXT NOT NULL CHECK(channel IN ('email','sms')),
      event_type TEXT NOT NULL,
      recipient TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('sent','failed','skipped')),
      provider_message_id TEXT NOT NULL DEFAULT '',
      error_message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_notification_logs_job ON notification_logs(job_id, created_at DESC)");
  await run("CREATE INDEX IF NOT EXISTS idx_notification_logs_customer ON notification_logs(customer_id, created_at DESC)");
  await run("CREATE INDEX IF NOT EXISTS idx_notification_logs_created ON notification_logs(created_at DESC)");
  schemaReady = true;
}

// ── Security & Formatting Helpers ──────────────────────────────────

export function escapeHtml(value: string): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHeaderValue(value: string): string {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

function parseBoolSetting(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return fallback;
}

function sanitizeSafeUrl(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    return "";
  }
  return "";
}

function normalizeAccentColor(raw?: string): string {
  const trimmed = (raw || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : "#2563eb";
}

function isLikelyEmail(value: string): boolean {
  const trimmed = (value || "").trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) && trimmed.length <= 254;
}

async function upsertSetting(key: string, value: string): Promise<void> {
  await run(
    "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    [key, value],
  );
}

// ── Live SMTP & Event Settings (Always Read Directly from SQLite) ──

export async function getLiveSmtpSettings(): Promise<LiveSmtpSettings> {
  await ensureNotificationSchema();
  const placeholders = SETTING_KEYS.map(() => "?").join(", ");
  const rows = await query<{ key: string; value: string }>(
    `SELECT key, value FROM app_settings WHERE key IN (${placeholders})`,
    [...SETTING_KEYS],
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const smtpPassStatus = await getEncryptedSettingStatus("smtp_pass_encrypted", {
    validator: (v) => v.length > 0 && !isObviousPlaceholder(v),
  });
  const decryptedPass = smtpPassStatus.isValid ? await getEncryptedAppSetting("smtp_pass_encrypted") : "";

  const rawPort = parseInt(map.get("smtp_port") || String(SMTP_DEFAULTS.smtp_port), 10);
  const smtpPort = Number.isFinite(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : SMTP_DEFAULTS.smtp_port;

  return {
    email_enabled: parseBoolSetting(map.get("email_enabled"), SMTP_DEFAULTS.email_enabled),
    smtp_host: (map.get("smtp_host") || SMTP_DEFAULTS.smtp_host).trim() || SMTP_DEFAULTS.smtp_host,
    smtp_port: smtpPort,
    smtp_secure: parseBoolSetting(map.get("smtp_secure"), SMTP_DEFAULTS.smtp_secure),
    smtp_user: (map.get("smtp_user") || SMTP_DEFAULTS.smtp_user).trim(),
    smtp_pass: decryptedPass,
    has_smtp_pass: smtpPassStatus.isValid,
    smtp_pass_vault_status: smtpPassStatus.vaultStatus,
    smtp_from_name: (map.get("smtp_from_name") || SMTP_DEFAULTS.smtp_from_name).trim() || SMTP_DEFAULTS.smtp_from_name,
    event_toggles: {
      booking_confirmed: {
        email: parseBoolSetting(map.get("notify_booking_confirmed_email"), true),
        sms: parseBoolSetting(map.get("notify_booking_confirmed_sms"), true),
      },
      tech_en_route: {
        email: parseBoolSetting(map.get("notify_tech_en_route_email"), true),
        sms: parseBoolSetting(map.get("notify_tech_en_route_sms"), true),
      },
      job_completed: {
        email: parseBoolSetting(map.get("notify_job_completed_email"), true),
        sms: parseBoolSetting(map.get("notify_job_completed_sms"), true),
      },
    },
  };
}

export async function getSafeSmtpSettingsForUi(): Promise<SafeSmtpSettings> {
  const live = await getLiveSmtpSettings();
  return {
    email_enabled: live.email_enabled,
    smtp_host: live.smtp_host,
    smtp_port: live.smtp_port,
    smtp_secure: live.smtp_secure,
    smtp_user: live.smtp_user,
    smtp_pass_masked: live.has_smtp_pass ? MASKED_PASSWORD_SENTINEL : "",
    has_smtp_pass: live.has_smtp_pass,
    smtp_pass_vault_status: live.smtp_pass_vault_status,
    smtp_from_name: live.smtp_from_name,
    event_toggles: live.event_toggles,
  };
}

export interface SaveSmtpSettingsInput {
  email_enabled?: boolean;
  smtp_host?: string;
  smtp_port?: number;
  smtp_secure?: boolean;
  smtp_user?: string;
  smtp_pass?: string;
  clear_smtp_pass?: boolean;
  smtp_from_name?: string;
  event_toggles?: Partial<NotificationEventToggles>;
}

export async function saveSmtpSettings(input: SaveSmtpSettingsInput): Promise<SafeSmtpSettings> {
  await ensureNotificationSchema();

  if (input.email_enabled !== undefined) {
    await upsertSetting("email_enabled", input.email_enabled ? "true" : "false");
  }
  if (input.smtp_host !== undefined) {
    const cleanHost = sanitizeHeaderValue(input.smtp_host);
    await upsertSetting("smtp_host", cleanHost || SMTP_DEFAULTS.smtp_host);
  }
  if (input.smtp_port !== undefined) {
    const port = Math.max(1, Math.min(65535, Math.round(Number(input.smtp_port) || SMTP_DEFAULTS.smtp_port)));
    await upsertSetting("smtp_port", String(port));
  }
  if (input.smtp_secure !== undefined) {
    await upsertSetting("smtp_secure", input.smtp_secure ? "true" : "false");
  }
  if (input.smtp_user !== undefined) {
    await upsertSetting("smtp_user", sanitizeHeaderValue(input.smtp_user));
  }
  if (input.smtp_from_name !== undefined) {
    await upsertSetting("smtp_from_name", sanitizeHeaderValue(input.smtp_from_name) || SMTP_DEFAULTS.smtp_from_name);
  }

  if (input.clear_smtp_pass) {
    await deleteAppSetting("smtp_pass_encrypted");
  } else if (
    typeof input.smtp_pass === "string" &&
    input.smtp_pass.trim().length > 0 &&
    input.smtp_pass.trim() !== MASKED_PASSWORD_SENTINEL
  ) {
    await setEncryptedAppSetting("smtp_pass_encrypted", input.smtp_pass.trim());
  }

  if (input.event_toggles) {
    const ev = input.event_toggles;
    if (ev.booking_confirmed) {
      if (ev.booking_confirmed.email !== undefined) {
        await upsertSetting("notify_booking_confirmed_email", ev.booking_confirmed.email ? "true" : "false");
      }
      if (ev.booking_confirmed.sms !== undefined) {
        await upsertSetting("notify_booking_confirmed_sms", ev.booking_confirmed.sms ? "true" : "false");
      }
    }
    if (ev.tech_en_route) {
      if (ev.tech_en_route.email !== undefined) {
        await upsertSetting("notify_tech_en_route_email", ev.tech_en_route.email ? "true" : "false");
      }
      if (ev.tech_en_route.sms !== undefined) {
        await upsertSetting("notify_tech_en_route_sms", ev.tech_en_route.sms ? "true" : "false");
      }
    }
    if (ev.job_completed) {
      if (ev.job_completed.email !== undefined) {
        await upsertSetting("notify_job_completed_email", ev.job_completed.email ? "true" : "false");
      }
      if (ev.job_completed.sms !== undefined) {
        await upsertSetting("notify_job_completed_sms", ev.job_completed.sms ? "true" : "false");
      }
    }
  }

  return getSafeSmtpSettingsForUi();
}

// ── Existing Webhook Config Resolvers (Preserved Compatibility) ────

async function resolveSmsHookConfig(): Promise<{
  url: string;
  token: string;
  fromNumber: string;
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
    };
  }
  return {
    url: envUrl,
    token: envToken,
    fromNumber: (vaultFromRow?.value || envFrom).trim(),
  };
}

async function resolveEmailHookConfig(): Promise<{
  url: string;
  token: string;
  fromAddress: string;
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
    };
  }
  return {
    url: envUrl,
    token: envToken,
    fromAddress: (vaultFromRow?.value || envFrom).trim(),
  };
}

// ── Managed vs. Custom Delivery Modes (Additive Safe Defaults) ─────

export function slugifyCompanyDomainSegment(companyName: string): string {
  const cleaned = String(companyName || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "workspace";
}

export function isManagedEmailRelayConfigured(): boolean {
  const hookUrl = (process.env.MANAGED_EMAIL_WEBHOOK_URL || "").trim();
  if (hookUrl) return true;
  const host = (process.env.MANAGED_SMTP_HOST || "").trim();
  const user = (process.env.MANAGED_SMTP_USER || "").trim();
  const pass = (process.env.MANAGED_SMTP_PASS || "").trim();
  return Boolean(host && user && pass);
}

export function isManagedSmsRelayConfigured(): boolean {
  return Boolean((process.env.MANAGED_SMS_WEBHOOK_URL || "").trim());
}

export async function getCommsDeliveryModes(): Promise<CommsDeliveryModes> {
  await ensureNotificationSchema();
  const [rows, ws, smtp, hasEmailHook, hasSmsHook] = await Promise.all([
    query<{ key: string; value: string }>(
      "SELECT key, value FROM app_settings WHERE key IN ('email_delivery_mode', 'managed_email_reply_to', 'sms_delivery_mode')",
    ),
    getWorkspaceSettings(),
    getLiveSmtpSettings(),
    hasEncryptedAppSetting("email_webhook_url"),
    hasEncryptedAppSetting("sms_webhook_url"),
  ]);

  const map = new Map(rows.map((r) => [r.key, r.value]));
  const hasCustomEmail =
    Boolean(smtp.email_enabled && smtp.smtp_host && smtp.smtp_user && smtp.has_smtp_pass) ||
    hasEmailHook ||
    Boolean((process.env.EMAIL_WEBHOOK_URL || "").trim());
  const hasCustomSms = hasSmsHook || Boolean((process.env.SMS_WEBHOOK_URL || "").trim());

  const storedEmailMode = (map.get("email_delivery_mode") || "").trim().toLowerCase();
  const emailMode: EmailDeliveryMode =
    storedEmailMode === "managed" || storedEmailMode === "custom"
      ? storedEmailMode
      : hasCustomEmail
        ? "custom"
        : "managed";

  const storedSmsMode = (map.get("sms_delivery_mode") || "").trim().toLowerCase();
  const smsMode: SmsDeliveryMode =
    storedSmsMode === "managed" || storedSmsMode === "custom"
      ? storedSmsMode
      : hasCustomSms
        ? "custom"
        : "managed";

  const slug = slugifyCompanyDomainSegment(ws.company_name);
  const managedSender = `noreply@${slug}.rikinops.com`;
  const savedReplyTo = (map.get("managed_email_reply_to") ?? "").trim();
  const replyTo = map.has("managed_email_reply_to") ? savedReplyTo : (ws.support_email || "").trim();

  return {
    email_delivery_mode: emailMode,
    managed_sender_address: managedSender,
    managed_email_reply_to: replyTo,
    managed_email_relay_configured: isManagedEmailRelayConfigured(),
    sms_delivery_mode: smsMode,
    managed_sms_relay_configured: isManagedSmsRelayConfigured(),
  };
}

export async function saveCommsDeliveryModes(input: {
  email_delivery_mode?: EmailDeliveryMode;
  managed_email_reply_to?: string;
  sms_delivery_mode?: SmsDeliveryMode;
}): Promise<CommsDeliveryModes> {
  await ensureNotificationSchema();
  if (input.email_delivery_mode === "managed" || input.email_delivery_mode === "custom") {
    await upsertSetting("email_delivery_mode", input.email_delivery_mode);
  }
  if (input.managed_email_reply_to !== undefined) {
    await upsertSetting("managed_email_reply_to", sanitizeHeaderValue(input.managed_email_reply_to));
  }
  if (input.sms_delivery_mode === "managed" || input.sms_delivery_mode === "custom") {
    await upsertSetting("sms_delivery_mode", input.sms_delivery_mode);
  }
  return getCommsDeliveryModes();
}

export async function deliverManagedEmail(params: {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: EmailAttachment[];
  jobId?: string;
  jobIdentifier?: string;
  customerId?: string;
  customerName?: string;
  templateKey?: string | null;
  portalUrl?: string;
  modes?: CommsDeliveryModes;
}): Promise<{
  status: "sent" | "failed" | "skipped";
  provider: string;
  providerMessageId: string;
  errorMessage: string;
}> {
  const [modes, ws] = await Promise.all([
    params.modes ? Promise.resolve(params.modes) : getCommsDeliveryModes(),
    getWorkspaceSettings(),
  ]);

  const safeTo = sanitizeHeaderValue(params.to);
  if (!isLikelyEmail(safeTo)) {
    return {
      status: "failed",
      provider: "rikin_managed_email",
      providerMessageId: "",
      errorMessage: `Invalid recipient email address: ${safeTo || "(empty)"}`,
    };
  }

  const fromAddress = modes.managed_sender_address;
  const replyTo = isLikelyEmail(modes.managed_email_reply_to) ? modes.managed_email_reply_to : undefined;
  const managedWebhookUrl = (process.env.MANAGED_EMAIL_WEBHOOK_URL || "").trim();
  const managedWebhookToken = (process.env.MANAGED_EMAIL_WEBHOOK_TOKEN || "").trim();

  if (managedWebhookUrl) {
    const check = await resolveAndValidateWebhookUrl(managedWebhookUrl, { isManagedEnvRelay: true });
    if (!check.valid || !check.normalized) {
      return {
        status: "failed",
        provider: "rikin_managed_email",
        providerMessageId: "",
        errorMessage: check.reason || "Blocked managed email relay URL",
      };
    }
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "User-Agent": "Rikin-ManagedComms/1.0",
        "X-Rikin-Channel": "email",
        "X-Rikin-Mode": "managed",
      };
      if (managedWebhookToken) headers["Authorization"] = `Bearer ${managedWebhookToken}`;
      const res = await fetch(check.normalized, {
        method: "POST",
        headers,
        body: JSON.stringify({
          channel: "email",
          mode: "managed",
          to: safeTo,
          from: fromAddress,
          from_name: ws.company_name || "Rikin",
          reply_to: replyTo,
          subject: sanitizeHeaderValue(params.subject),
          text: params.text,
          html: params.html || undefined,
          attachments:
            params.attachments && params.attachments.length > 0
              ? params.attachments.map((att) => ({
                  filename: att.filename,
                  content_type: att.contentType,
                  content_base64: att.content.toString("base64"),
                }))
              : undefined,
          job_id: params.jobId || "",
          job_identifier: params.jobIdentifier || "",
          customer_id: params.customerId || "",
          customer_name: params.customerName || "",
          template_key: params.templateKey ?? null,
          portal_url: params.portalUrl || "",
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
      });
      if (res.status >= 300 && res.status < 400) {
        return {
          status: "failed",
          provider: "rikin_managed_email",
          providerMessageId: "",
          errorMessage: `HTTP ${res.status} redirect blocked for security`,
        };
      }
      if (res.ok) {
        let providerMsgId = "";
        try {
          const ct = res.headers.get("content-type") || "";
          if (ct.includes("application/json")) {
            const json = (await res.json()) as Record<string, unknown>;
            providerMsgId = String(json.id || json.messageId || json.message_id || "");
          }
        } catch {
          // ignore non-json response body
        }
        return {
          status: "sent",
          provider: "rikin_managed_email",
          providerMessageId: providerMsgId || `http:${res.status}`,
          errorMessage: "",
        };
      }
      return {
        status: "failed",
        provider: "rikin_managed_email",
        providerMessageId: "",
        errorMessage: `HTTP ${res.status} from managed email relay`,
      };
    } catch (err) {
      return {
        status: "failed",
        provider: "rikin_managed_email",
        providerMessageId: "",
        errorMessage: ((err as Error)?.message || "Managed email relay request failed").slice(0, 260),
      };
    }
  }

  const smtpHost = (process.env.MANAGED_SMTP_HOST || "").trim();
  const smtpUser = (process.env.MANAGED_SMTP_USER || "").trim();
  const smtpPass = (process.env.MANAGED_SMTP_PASS || "").trim();
  const smtpPortRaw = parseInt(process.env.MANAGED_SMTP_PORT || "465", 10);
  const smtpPort = Number.isFinite(smtpPortRaw) && smtpPortRaw >= 1 && smtpPortRaw <= 65535 ? smtpPortRaw : 465;
  const smtpSecure = parseBoolSetting(process.env.MANAGED_SMTP_SECURE, smtpPort === 465);

  if (smtpHost && smtpUser && smtpPass) {
    try {
      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpSecure,
        requireTLS: !smtpSecure && smtpPort === 587,
        auth: { user: smtpUser, pass: smtpPass },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
      });
      const safeFromName = sanitizeHeaderValue(ws.company_name || "Rikin").replace(/"/g, "");
      const info = await transporter.sendMail({
        from: safeFromName ? `"${safeFromName}" <${fromAddress}>` : fromAddress,
        replyTo,
        to: safeTo,
        subject: sanitizeHeaderValue(params.subject),
        text: params.text,
        html: params.html || undefined,
        attachments:
          params.attachments && params.attachments.length > 0
            ? params.attachments.map((att) => ({
                filename: att.filename,
                content: att.content,
                contentType: att.contentType,
              }))
            : undefined,
      });
      return {
        status: "sent",
        provider: "rikin_managed_email",
        providerMessageId: String(info?.messageId || ""),
        errorMessage: "",
      };
    } catch (err) {
      return {
        status: "failed",
        provider: "rikin_managed_email",
        providerMessageId: "",
        errorMessage: ((err as Error)?.message || "Managed SMTP relay failed").slice(0, 300),
      };
    }
  }

  return {
    status: "skipped",
    provider: "rikin_managed_email",
    providerMessageId: "",
    errorMessage:
      "Managed Email relay is not configured on this server (set MANAGED_EMAIL_WEBHOOK_URL or MANAGED_SMTP_* env vars, or switch Email Delivery Mode to Custom SMTP / Webhook Relay).",
  };
}

export async function deliverManagedSms(params: {
  to: string;
  body: string;
  jobId: string;
  jobIdentifier: string;
  customerId: string;
  customerName: string;
  eventType: string;
  portalUrl: string;
}): Promise<{
  status: "sent" | "failed" | "skipped";
  provider: string;
  providerMessageId: string;
  errorMessage: string;
}> {
  const managedSmsUrl = (process.env.MANAGED_SMS_WEBHOOK_URL || "").trim();
  const managedSmsToken = (process.env.MANAGED_SMS_WEBHOOK_TOKEN || "").trim();
  const managedFrom = (process.env.MANAGED_SMS_FROM_NUMBER || "").trim();

  if (!managedSmsUrl) {
    return {
      status: "skipped",
      provider: "rikin_managed_sms",
      providerMessageId: "",
      errorMessage:
        "Managed SMS relay is not configured on this server (set MANAGED_SMS_WEBHOOK_URL env var, or switch SMS Delivery Mode to Bring Your Own Webhook Relay).",
    };
  }

  const check = await resolveAndValidateWebhookUrl(managedSmsUrl, { isManagedEnvRelay: true });
  if (!check.valid || !check.normalized) {
    return {
      status: "failed",
      provider: "rikin_managed_sms",
      providerMessageId: "",
      errorMessage: check.reason || "Blocked managed SMS relay URL",
    };
  }

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "Rikin-ManagedComms/1.0",
      "X-Rikin-Channel": "sms",
      "X-Rikin-Mode": "managed",
    };
    if (managedSmsToken) headers["Authorization"] = `Bearer ${managedSmsToken}`;
    const res = await fetch(check.normalized, {
      method: "POST",
      headers,
      body: JSON.stringify({
        channel: "sms",
        mode: "managed",
        to: params.to,
        from: managedFrom || undefined,
        body: params.body,
        job_id: params.jobId,
        job_identifier: params.jobIdentifier,
        customer_id: params.customerId,
        customer_name: params.customerName,
        template_key: params.eventType,
        portal_url: params.portalUrl,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    if (res.status >= 300 && res.status < 400) {
      return {
        status: "failed",
        provider: "rikin_managed_sms",
        providerMessageId: "",
        errorMessage: `HTTP ${res.status} redirect blocked for security`,
      };
    }
    if (res.ok) {
      let providerMsgId = "";
      try {
        const ct = res.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
          const json = (await res.json()) as Record<string, unknown>;
          providerMsgId = String(json.sid || json.id || json.messageId || json.message_id || "");
        }
      } catch {
        // ignore non-json body
      }
      return {
        status: "sent",
        provider: "rikin_managed_sms",
        providerMessageId: providerMsgId || `http:${res.status}`,
        errorMessage: "",
      };
    }
    return {
      status: "failed",
      provider: "rikin_managed_sms",
      providerMessageId: "",
      errorMessage: `HTTP ${res.status} from managed SMS relay`,
    };
  } catch (err) {
    return {
      status: "failed",
      provider: "rikin_managed_sms",
      providerMessageId: "",
      errorMessage: ((err as Error)?.message || "Managed SMS relay request failed").slice(0, 260),
    };
  }
}

// ── Direct SMTP Delivery via Nodemailer ────────────────────────────

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export async function sendSmtpEmailDirect(params: {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: EmailAttachment[];
  smtp?: LiveSmtpSettings;
}): Promise<{
  status: "sent" | "failed";
  provider: string;
  providerMessageId: string;
  errorMessage: string;
}> {
  const smtp = params.smtp ?? (await getLiveSmtpSettings());
  if (!smtp.smtp_host || !smtp.smtp_user || !smtp.smtp_pass) {
    return {
      status: "failed",
      provider: "smtp",
      providerMessageId: "",
      errorMessage: "SMTP host, username, and password are required to send via SMTP.",
    };
  }

  const safeTo = sanitizeHeaderValue(params.to);
  if (!isLikelyEmail(safeTo)) {
    return {
      status: "failed",
      provider: "smtp",
      providerMessageId: "",
      errorMessage: `Invalid recipient email address: ${safeTo || "(empty)"}`,
    };
  }

  const safeFromName = sanitizeHeaderValue(smtp.smtp_from_name || SMTP_DEFAULTS.smtp_from_name).replace(/"/g, "");
  const safeFromAddr = sanitizeHeaderValue(smtp.smtp_user);
  const safeSubject = sanitizeHeaderValue(params.subject);

  try {
    const transporter = nodemailer.createTransport({
      host: smtp.smtp_host,
      port: smtp.smtp_port,
      secure: smtp.smtp_secure,
      requireTLS: !smtp.smtp_secure && smtp.smtp_port === 587,
      auth: {
        user: smtp.smtp_user,
        pass: smtp.smtp_pass,
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });

    const info = await transporter.sendMail({
      from: safeFromName ? `"${safeFromName}" <${safeFromAddr}>` : safeFromAddr,
      to: safeTo,
      subject: safeSubject,
      text: params.text,
      html: params.html || undefined,
      attachments:
        params.attachments && params.attachments.length > 0
          ? params.attachments.map((att) => ({
              filename: att.filename,
              content: att.content,
              contentType: att.contentType,
            }))
          : undefined,
    });

    return {
      status: "sent",
      provider: `smtp (${smtp.smtp_host}:${smtp.smtp_port})`,
      providerMessageId: String(info?.messageId || ""),
      errorMessage: "",
    };
  } catch (err) {
    return {
      status: "failed",
      provider: `smtp (${smtp.smtp_host}:${smtp.smtp_port})`,
      providerMessageId: "",
      errorMessage: ((err as Error)?.message || "SMTP delivery failed").slice(0, 300),
    };
  }
}

/**
 * Helper used by both the unified lifecycle dispatcher and existing comms channels:
 * Prefers SMTP when enabled and configured, and seamlessly falls back to the existing Email Delivery Hook.
 */
export async function deliverEmailWithFallback(params: {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: EmailAttachment[];
  jobId?: string;
  jobIdentifier?: string;
  customerId?: string;
  customerName?: string;
  templateKey?: string | null;
  portalUrl?: string;
  smtp?: LiveSmtpSettings;
}): Promise<{
  status: "sent" | "failed" | "skipped";
  provider: string;
  providerMessageId: string;
  errorMessage: string;
}> {
  const modes = await getCommsDeliveryModes();
  if (modes.email_delivery_mode === "managed") {
    return deliverManagedEmail({
      to: params.to,
      subject: params.subject,
      text: params.text,
      html: params.html,
      attachments: params.attachments,
      jobId: params.jobId,
      jobIdentifier: params.jobIdentifier,
      customerId: params.customerId,
      customerName: params.customerName,
      templateKey: params.templateKey,
      portalUrl: params.portalUrl,
      modes,
    });
  }

  const smtp = params.smtp ?? (await getLiveSmtpSettings());
  const smtpConfigured = Boolean(smtp.smtp_host && smtp.smtp_user && smtp.smtp_pass);

  // 1. Prefer SMTP when email_enabled is true
  if (smtp.email_enabled && smtpConfigured) {
    return sendSmtpEmailDirect({
      to: params.to,
      subject: params.subject,
      text: params.text,
      html: params.html,
      attachments: params.attachments,
      smtp,
    });
  }

  // 2. Fallback to existing Email Delivery Hook when configured
  const hook = await resolveEmailHookConfig();
  if (hook.url) {
    const check = await resolveAndValidateWebhookUrl(hook.url);
    if (!check.valid || !check.normalized) {
      return {
        status: "failed",
        provider: "email_hook",
        providerMessageId: "",
        errorMessage: check.reason || "Blocked Email delivery hook URL",
      };
    }
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "User-Agent": "Rikin-Comms/1.0",
        "X-Rikin-Channel": "email",
      };
      if (hook.token) headers["Authorization"] = `Bearer ${hook.token}`;
      const res = await fetch(check.normalized, {
        method: "POST",
        headers,
        body: JSON.stringify({
          channel: "email",
          to: params.to,
          from: hook.fromAddress || smtp.smtp_user || undefined,
          subject: params.subject,
          text: params.text,
          html: params.html || undefined,
          attachments:
            params.attachments && params.attachments.length > 0
              ? params.attachments.map((att) => ({
                  filename: att.filename,
                  content_type: att.contentType,
                  content_base64: att.content.toString("base64"),
                }))
              : undefined,
          job_id: params.jobId || "",
          job_identifier: params.jobIdentifier || "",
          customer_id: params.customerId || "",
          customer_name: params.customerName || "",
          template_key: params.templateKey ?? null,
          portal_url: params.portalUrl || "",
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
      });
      if (res.status >= 300 && res.status < 400) {
        return {
          status: "failed",
          provider: "email_hook",
          providerMessageId: "",
          errorMessage: `HTTP ${res.status} redirect blocked for security`,
        };
      }
      if (res.ok) {
        let providerMsgId = "";
        try {
          const ct = res.headers.get("content-type") || "";
          if (ct.includes("application/json")) {
            const json = (await res.json()) as Record<string, unknown>;
            providerMsgId = String(json.id || json.messageId || json.message_id || "");
          }
        } catch {
          // ignore non-json response body
        }
        return {
          status: "sent",
          provider: "email_hook",
          providerMessageId: providerMsgId || `http:${res.status}`,
          errorMessage: "",
        };
      }
      return {
        status: "failed",
        provider: "email_hook",
        providerMessageId: "",
        errorMessage: `HTTP ${res.status} from Email delivery hook`,
      };
    } catch (err) {
      return {
        status: "failed",
        provider: "email_hook",
        providerMessageId: "",
        errorMessage: ((err as Error)?.message || "Email hook request failed").slice(0, 260),
      };
    }
  }

  return {
    status: "skipped",
    provider: "none",
    providerMessageId: "",
    errorMessage: smtp.email_enabled
      ? "SMTP enabled but host, username, or password is missing"
      : "SMTP Email is disabled and no Email delivery hook is configured",
  };
}

export async function deliverSmsWithMode(params: {
  to: string;
  body: string;
  jobId: string;
  jobIdentifier: string;
  customerId: string;
  customerName: string;
  eventType: string;
  portalUrl: string;
}): Promise<{
  status: "sent" | "failed" | "skipped";
  provider: string;
  providerMessageId: string;
  errorMessage: string;
}> {
  const modes = await getCommsDeliveryModes();
  if (modes.sms_delivery_mode === "managed") {
    return deliverManagedSms(params);
  }
  return deliverSmsViaExistingHook(params);
}

async function deliverSmsViaExistingHook(params: {
  to: string;
  body: string;
  jobId: string;
  jobIdentifier: string;
  customerId: string;
  customerName: string;
  eventType: string;
  portalUrl: string;
}): Promise<{
  status: "sent" | "failed" | "skipped";
  provider: string;
  providerMessageId: string;
  errorMessage: string;
}> {
  const cfg = await resolveSmsHookConfig();
  if (!cfg.url) {
    return {
      status: "skipped",
      provider: "sms_hook",
      providerMessageId: "",
      errorMessage: "SMS delivery hook not configured in Settings",
    };
  }
  const check = await resolveAndValidateWebhookUrl(cfg.url);
  if (!check.valid || !check.normalized) {
    return {
      status: "failed",
      provider: "sms_hook",
      providerMessageId: "",
      errorMessage: check.reason || "Blocked SMS hook URL",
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
        to: params.to,
        from: cfg.fromNumber || undefined,
        body: params.body,
        job_id: params.jobId,
        job_identifier: params.jobIdentifier,
        customer_id: params.customerId,
        customer_name: params.customerName,
        template_key: params.eventType,
        portal_url: params.portalUrl,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });

    if (res.status >= 300 && res.status < 400) {
      return {
        status: "failed",
        provider: "sms_hook",
        providerMessageId: "",
        errorMessage: `HTTP ${res.status} redirect blocked for security`,
      };
    }

    if (res.ok) {
      let providerMsgId = "";
      try {
        const ct = res.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
          const json = (await res.json()) as Record<string, unknown>;
          providerMsgId = String(json.sid || json.id || json.messageId || json.message_id || "");
        }
      } catch {
        // ignore non-json body
      }
      return {
        status: "sent",
        provider: "sms_hook",
        providerMessageId: providerMsgId || `http:${res.status}`,
        errorMessage: "",
      };
    }
    return {
      status: "failed",
      provider: "sms_hook",
      providerMessageId: "",
      errorMessage: `HTTP ${res.status} from SMS hook`,
    };
  } catch (err) {
    return {
      status: "failed",
      provider: "sms_hook",
      providerMessageId: "",
      errorMessage: ((err as Error)?.message || "SMS hook request failed").slice(0, 260),
    };
  }
}

// ── Brand Studio Styled HTML Email Builder ─────────────────────────

interface JobNotificationContext {
  jobId: string;
  identifier: string;
  status: string;
  scheduledDate: string;
  scheduledTime: string;
  duration: number;
  serviceAddress: string;
  serviceTypeName: string;
  completionNotes: string;
  jobPrice: number;
  technicianName: string;
  etaMinutes: number;
  applianceLabel: string;
  customerId: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  emailOptIn: boolean;
  smsOptIn: boolean;
  portalUrl: string;
  invoiceIdentifier: string | null;
  invoiceTotal: number;
  invoicePaid: number;
  invoiceBalance: number;
  invoiceStatus: string | null;
  serviceReportPublished: boolean;
  ws: WorkspaceSettings;
  logoAbsoluteUrl: string | null;
}

export function buildBrandEmailShell(params: {
  ws: WorkspaceSettings;
  logoAbsoluteUrl: string | null;
  preheader: string;
  eyebrow: string;
  headline: string;
  bodyHtml: string;
  ctaLabel?: string;
  ctaUrl?: string;
}): string {
  const accent = normalizeAccentColor(params.ws.brand_accent_color);
  const company = escapeHtml(params.ws.company_name || "Service Elite");
  const tagline = escapeHtml(params.ws.company_tagline || "");
  const supportPhone = escapeHtml(params.ws.support_phone || "");
  const supportEmail = escapeHtml(params.ws.support_email || "");
  const safeLogo = params.logoAbsoluteUrl ? sanitizeSafeUrl(params.logoAbsoluteUrl) : "";
  const safeCtaUrl = params.ctaUrl ? sanitizeSafeUrl(params.ctaUrl) : "";

  const headerBrand = safeLogo
    ? `<img src="${escapeHtml(safeLogo)}" alt="${company}" style="max-height:36px;max-width:180px;display:block;border:0;" />`
    : `<div style="font-size:18px;font-weight:700;letter-spacing:-0.01em;color:#ffffff;">${company}</div>`;

  const ctaHtml =
    params.ctaLabel && safeCtaUrl
      ? `<div style="margin:24px 0 8px 0;">
           <a href="${escapeHtml(safeCtaUrl)}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:6px;">
             ${escapeHtml(params.ctaLabel)}
           </a>
         </div>
         <div style="font-size:12px;color:#64748b;word-break:break-all;margin-top:8px;">
           Direct link: <a href="${escapeHtml(safeCtaUrl)}" style="color:${accent};">${escapeHtml(safeCtaUrl)}</a>
         </div>`
      : "";

  const contactBits = [supportPhone, supportEmail].filter(Boolean).join(" · ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(params.headline)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(params.preheader)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f4f5f7;padding:28px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;">
          <tr>
            <td style="background:${accent};padding:22px 28px;">
              ${headerBrand}
              ${tagline ? `<div style="font-size:12px;color:rgba(255,255,255,0.85);margin-top:4px;">${tagline}</div>` : ""}
            </td>
          </tr>
          <tr>
            <td style="padding:26px 28px;">
              <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${accent};margin-bottom:6px;">
                ${escapeHtml(params.eyebrow)}
              </div>
              <h1 style="margin:0 0 16px 0;font-size:21px;line-height:1.3;color:#0f172a;">
                ${escapeHtml(params.headline)}
              </h1>
              ${params.bodyHtml}
              ${ctaHtml}
            </td>
          </tr>
          <tr>
            <td style="background:#f8fafc;border-top:1px solid #e5e7eb;padding:16px 28px;font-size:12px;color:#64748b;">
              <div style="font-weight:600;color:#334155;">${company}</div>
              ${contactBits ? `<div style="margin-top:3px;">${contactBits}</div>` : ""}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function buildKeyValueRowsHtml(rows: Array<[string, string]>): string {
  const filtered = rows.filter(([, v]) => v.trim().length > 0);
  if (filtered.length === 0) return "";
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:16px 0;border:1px solid #e5e7eb;border-radius:6px;">
    ${filtered
      .map(
        ([label, val], idx) => `<tr>
      <td style="padding:9px 12px;font-size:12px;font-weight:600;color:#475569;background:#f8fafc;width:36%;${idx > 0 ? "border-top:1px solid #e5e7eb;" : ""}">${escapeHtml(label)}</td>
      <td style="padding:9px 12px;font-size:13px;color:#0f172a;${idx > 0 ? "border-top:1px solid #e5e7eb;" : ""}">${escapeHtml(val)}</td>
    </tr>`,
      )
      .join("")}
  </table>`;
}

function composeLifecycleContent(
  eventType: LifecycleNotificationEvent,
  ctx: JobNotificationContext,
): { subject: string; text: string; html: string } {
  const company = ctx.ws.company_name || "Service Elite";
  const cur = ctx.ws.currency_symbol || "$";
  const windowLabel = [
    ctx.scheduledDate,
    ctx.scheduledTime ? `at ${ctx.scheduledTime}` : "",
    ctx.duration ? `(${ctx.duration} min)` : "",
  ]
    .filter(Boolean)
    .join(" ");

  if (eventType === "booking_confirmed") {
    const subject = `Booking Confirmed: ${ctx.identifier} on ${ctx.scheduledDate || "Scheduled Visit"} — ${company}`;
    const text = [
      `Hi ${ctx.customerName}, your service appointment (${ctx.identifier}) with ${company} is confirmed.`,
      windowLabel ? `Scheduled Window: ${windowLabel}` : "",
      ctx.serviceAddress ? `Service Address: ${ctx.serviceAddress}` : "",
      ctx.applianceLabel ? `Equipment / System: ${ctx.applianceLabel}` : "",
      `View details or message us: ${ctx.portalUrl}`,
    ]
      .filter(Boolean)
      .join(" | ");

    const bodyHtml = `
      <p style="margin:0 0 12px 0;font-size:14px;line-height:1.55;color:#334155;">
        Hi ${escapeHtml(ctx.customerName)}, your service visit with <strong>${escapeHtml(company)}</strong> is confirmed. Here are your appointment details:
      </p>
      ${buildKeyValueRowsHtml([
        ["Ticket", ctx.identifier],
        ["Scheduled Window", windowLabel || "Scheduled"],
        ["Service Address", ctx.serviceAddress],
        ["Appliance / System", ctx.applianceLabel],
        ["Assigned Technician", ctx.technicianName],
      ])}
    `;

    return {
      subject,
      text,
      html: buildBrandEmailShell({
        ws: ctx.ws,
        logoAbsoluteUrl: ctx.logoAbsoluteUrl,
        preheader: `Appointment ${ctx.identifier} confirmed for ${windowLabel}`,
        eyebrow: "Booking Confirmed",
        headline: `Your Service Visit Is Confirmed (${ctx.identifier})`,
        bodyHtml,
        ctaLabel: "View Appointment Details",
        ctaUrl: ctx.portalUrl,
      }),
    };
  }

  if (eventType === "tech_en_route") {
    const subject = `${company}: ${ctx.technicianName} Is En Route (${ctx.identifier})`;
    const text = `Hi ${ctx.customerName}, ${ctx.technicianName} from ${company} is on the way for ${ctx.identifier} (ETA ~${ctx.etaMinutes} min) to ${ctx.serviceAddress || "your service address"}. Track or reply: ${ctx.portalUrl}`;

    const bodyHtml = `
      <p style="margin:0 0 12px 0;font-size:14px;line-height:1.55;color:#334155;">
        Hi ${escapeHtml(ctx.customerName)}, <strong>${escapeHtml(ctx.technicianName)}</strong> is on the way for your service visit.
      </p>
      ${buildKeyValueRowsHtml([
        ["Technician", ctx.technicianName],
        ["Estimated Arrival", `Approximately ${ctx.etaMinutes} minutes`],
        ["Ticket", ctx.identifier],
        ["Service Address", ctx.serviceAddress],
        ["Appliance / System", ctx.applianceLabel],
      ])}
    `;

    return {
      subject,
      text,
      html: buildBrandEmailShell({
        ws: ctx.ws,
        logoAbsoluteUrl: ctx.logoAbsoluteUrl,
        preheader: `${ctx.technicianName} is on the way — ETA ~${ctx.etaMinutes} min`,
        eyebrow: "Technician En Route",
        headline: `${ctx.technicianName} Is On The Way`,
        bodyHtml,
        ctaLabel: "Open Customer Portal",
        ctaUrl: ctx.portalUrl,
      }),
    };
  }

  // job_completed — Brand Studio HTML Receipt Summary + Invoice/Payment Link
  // Safeguard: NEVER include Service Report notes or report wording when service_report_published = 0
  const totalStr = `${cur}${ctx.invoiceTotal.toFixed(2)}`;
  const balanceStr = `${cur}${ctx.invoiceBalance.toFixed(2)}`;
  const subject = `Service Receipt & Invoice Ready: ${ctx.identifier} — ${company}`;
  const text = [
    `Hi ${ctx.customerName}, thank you for choosing ${company}! Your service visit (${ctx.identifier}) is complete.`,
    ctx.serviceReportPublished && ctx.completionNotes ? `Resolution: ${ctx.completionNotes}` : "",
    ctx.invoiceIdentifier
      ? `Invoice ${ctx.invoiceIdentifier} — Total: ${totalStr} (Balance Due: ${balanceStr})`
      : `Service Total: ${totalStr}`,
    `View invoice & receipt online: ${ctx.portalUrl}`,
  ]
    .filter(Boolean)
    .join(" ");

  const resolutionBlock =
    ctx.serviceReportPublished && ctx.completionNotes
      ? `<div style="margin:16px 0;padding:14px 16px;background:#f8fafc;border-left:3px solid ${normalizeAccentColor(ctx.ws.brand_accent_color)};border-radius:4px;">
         <div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#475569;margin-bottom:5px;">Resolution &amp; Technician Notes</div>
         <div style="font-size:13.5px;line-height:1.55;color:#0f172a;white-space:pre-line;">${escapeHtml(ctx.completionNotes)}</div>
       </div>`
      : "";

  const receiptRows: Array<[string, string]> = [
    ["Service Ticket", ctx.identifier],
    ["Service Date", ctx.scheduledDate],
    ["Technician", ctx.technicianName],
    ["Service Address", ctx.serviceAddress],
    ["Appliance / System", ctx.applianceLabel],
  ];
  if (ctx.invoiceIdentifier) {
    receiptRows.push(["Invoice Number", ctx.invoiceIdentifier]);
    receiptRows.push(["Invoice Total", totalStr]);
    if (ctx.invoicePaid > 0) {
      receiptRows.push(["Amount Paid", `${cur}${ctx.invoicePaid.toFixed(2)}`]);
    }
    receiptRows.push(["Balance Due", balanceStr]);
  } else if (ctx.invoiceTotal > 0) {
    receiptRows.push(["Service Amount", totalStr]);
  }

  const bodyHtml = `
    <p style="margin:0 0 12px 0;font-size:14px;line-height:1.55;color:#334155;">
      Hi ${escapeHtml(ctx.customerName)}, thank you for choosing <strong>${escapeHtml(company)}</strong>. Your service visit has been completed and your receipt is ready below.
    </p>
    ${buildKeyValueRowsHtml(receiptRows)}
    ${resolutionBlock}
  `;

  return {
    subject,
    text,
    html: buildBrandEmailShell({
      ws: ctx.ws,
      logoAbsoluteUrl: ctx.logoAbsoluteUrl,
      preheader: `Service receipt for ${ctx.identifier} — ${ctx.invoiceIdentifier ? `Balance ${balanceStr}` : "View in Customer Portal"}`,
      eyebrow: "Service Receipt & Invoice",
      headline: `Service Completed — ${ctx.identifier}`,
      bodyHtml,
      ctaLabel:
        ctx.invoiceBalance > 0
          ? "View Invoice & Pay Online"
          : ctx.serviceReportPublished
            ? "View Receipt & Service Report"
            : "View Invoice & Receipt",
      ctaUrl: ctx.portalUrl,
    }),
  };
}

// ── Notification Log Persistence ───────────────────────────────────

export async function insertNotificationLog(entry: {
  jobId: string | null;
  customerId: string | null;
  channel: NotificationChannel;
  eventType: string;
  recipient: string;
  status: NotificationLogStatus;
  providerMessageId: string;
  errorMessage: string;
}): Promise<NotificationLogRecord> {
  const row = await get<Record<string, unknown>>(
    `INSERT INTO notification_logs
      (job_id, customer_id, channel, event_type, recipient, status, provider_message_id, error_message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
    [
      entry.jobId,
      entry.customerId,
      entry.channel,
      entry.eventType,
      entry.recipient,
      entry.status,
      entry.providerMessageId,
      entry.errorMessage,
    ],
  );
  return {
    id: String(row?.id || ""),
    job_id: row?.job_id ? String(row.job_id) : null,
    customer_id: row?.customer_id ? String(row.customer_id) : null,
    channel: (row?.channel === "sms" ? "sms" : "email") as NotificationChannel,
    event_type: String(row?.event_type || entry.eventType),
    recipient: String(row?.recipient || entry.recipient),
    status: (row?.status || entry.status) as NotificationLogStatus,
    provider_message_id: String(row?.provider_message_id || ""),
    error_message: String(row?.error_message || ""),
    created_at: String(row?.created_at || new Date().toISOString()),
  };
}

async function loadJobNotificationContext(
  jobId: string,
  options?: { etaMinutes?: number; origin?: string },
): Promise<JobNotificationContext | null> {
  await ensureServiceReportSchema();
  const row = await get<{
    id: string;
    identifier: string;
    status: string;
    scheduled_date: string;
    scheduled_time: string;
    duration: number;
    address: string;
    completion_notes: string;
    price: number;
    drive_minutes: number | null;
    service_report_published: number;
    customer_id: string;
    customer_name: string;
    customer_email: string;
    customer_phone: string;
    email_opt_in: number | null;
    sms_opt_in: number | null;
    technician_name: string | null;
    service_type_name: string | null;
    asset_name: string | null;
    asset_manufacturer: string | null;
    asset_model: string | null;
    asset_serial: string | null;
  }>(
    `SELECT j.id, j.identifier, j.status, j.scheduled_date, j.scheduled_time, j.duration,
            COALESCE(j.address, '') AS address,
            COALESCE(j.completion_notes, '') AS completion_notes,
            COALESCE(j.price, 0) AS price,
            j.drive_minutes,
            COALESCE(j.service_report_published, 0) AS service_report_published,
            c.id AS customer_id,
            c.name AS customer_name,
            COALESCE(c.email, '') AS customer_email,
            COALESCE(c.phone, '') AS customer_phone,
            COALESCE(c.email_opt_in, 1) AS email_opt_in,
            COALESCE(c.sms_opt_in, 1) AS sms_opt_in,
            t.name AS technician_name,
            st.name AS service_type_name,
            a.name AS asset_name,
            a.manufacturer AS asset_manufacturer,
            a.model AS asset_model,
            a.serial_number AS asset_serial
     FROM jobs j
     JOIN customers c ON c.id = j.customer_id
     LEFT JOIN technicians t ON t.id = j.technician_id
     LEFT JOIN service_types st ON st.id = j.service_type_id
     LEFT JOIN assets a ON a.id = j.asset_id
     WHERE j.id = ?`,
    [jobId],
  );
  if (!row) return null;

  const [ws, portalToken, invoice] = await Promise.all([
    getWorkspaceSettings(),
    getOrCreatePortalToken(row.customer_id, row.id),
    get<{ id: string; identifier: string; total: number; status: string }>(
      "SELECT id, identifier, total, status FROM invoices WHERE job_id = ? AND status != 'cancelled' ORDER BY created_at DESC LIMIT 1",
      [jobId],
    ),
  ]);

  let invoicePaid = 0;
  if (invoice) {
    const paidRow = await get<{ paid: number }>(
      "SELECT COALESCE(SUM(amount), 0) AS paid FROM invoice_payments WHERE invoice_id = ?",
      [invoice.id],
    );
    invoicePaid = Number(paidRow?.paid || 0);
    if (invoicePaid === 0 && invoice.status === "paid") {
      invoicePaid = Number(invoice.total || 0);
    }
  }
  const invoiceTotal = invoice ? Number(invoice.total || 0) : Number(row.price || 0);
  const invoiceBalance = Math.max(0, Math.round((invoiceTotal - invoicePaid) * 100) / 100);

  const cleanOrigin = (options?.origin || "").replace(/\/+$/, "");
  const relativePortal = `/portal/${portalToken}`;
  const portalUrl = cleanOrigin ? `${cleanOrigin}${relativePortal}` : relativePortal;
  const effectiveLogoPath = ws.logo_light_url || "/assets/aistudio/1797393625025_5df67f48.jpg";
  const logoAbsoluteUrl = cleanOrigin ? `${cleanOrigin}${effectiveLogoPath}` : effectiveLogoPath;

  const assetBits = [row.asset_manufacturer, row.asset_model].filter(Boolean).join(" ").trim();
  const serialBit = row.asset_serial ? `(S/N ${row.asset_serial})` : "";
  const applianceLabel =
    [row.asset_name, assetBits, serialBit].filter(Boolean).join(" ").trim() ||
    row.service_type_name ||
    "General Service";

  const etaMinutes =
    options?.etaMinutes ?? (Number(row.drive_minutes || 0) > 0 ? Number(row.drive_minutes) : 15);

  return {
    jobId: row.id,
    identifier: row.identifier,
    status: row.status,
    scheduledDate: row.scheduled_date || "",
    scheduledTime: row.scheduled_time || "",
    duration: Number(row.duration || 60),
    serviceAddress: row.address || "",
    serviceTypeName: row.service_type_name || "Service",
    completionNotes: row.completion_notes || "",
    jobPrice: Number(row.price || 0),
    technicianName: row.technician_name || "Your technician",
    etaMinutes,
    applianceLabel,
    customerId: row.customer_id,
    customerName: row.customer_name || "Customer",
    customerEmail: (row.customer_email || "").trim(),
    customerPhone: (row.customer_phone || "").trim(),
    emailOptIn: Number(row.email_opt_in ?? 1) === 1,
    smsOptIn: Number(row.sms_opt_in ?? 1) === 1,
    portalUrl,
    invoiceIdentifier: invoice?.identifier || null,
    invoiceTotal,
    invoicePaid,
    invoiceBalance,
    invoiceStatus: invoice?.status || null,
    serviceReportPublished: Number(row.service_report_published || 0) === 1,
    ws,
    logoAbsoluteUrl,
  };
}

// ── Unified Non-Blocking Email + SMS Lifecycle Dispatcher ──────────

export async function dispatchLifecycleNotification(params: {
  jobId: string;
  eventType: LifecycleNotificationEvent;
  etaMinutes?: number;
  origin?: string;
  triggeredBy: string;
  triggeredByUserId?: string | null;
  triggeredByName?: string;
  triggeredByRole?: string;
  channels?: "email" | "sms" | "both";
  manualResend?: boolean;
  postToPortalThread?: boolean;
}): Promise<{
  ok: boolean;
  logs: NotificationLogRecord[];
  portalUrl: string;
}> {
  await ensureNotificationSchema();

  const [smtp, ctx] = await Promise.all([
    getLiveSmtpSettings(),
    loadJobNotificationContext(params.jobId, {
      etaMinutes: params.etaMinutes,
      origin: params.origin,
    }),
  ]);

  if (!ctx) {
    return { ok: false, logs: [], portalUrl: "" };
  }

  const content = composeLifecycleContent(params.eventType, ctx);
  const toggles = smtp.event_toggles[params.eventType];
  const requestedChannels: NotificationChannel[] =
    params.channels === "email"
      ? ["email"]
      : params.channels === "sms"
        ? ["sms"]
        : ["email", "sms"];

  const recordOutboundCompat = async (
    channel: NotificationChannel,
    recipient: string,
    status: NotificationLogStatus,
    provider: string,
    responseText: string,
  ): Promise<void> => {
    try {
      const mappedStatus = status === "sent" ? "sent" : status === "failed" ? "failed" : "logged";
      const templateKey =
        params.eventType === "booking_confirmed" ? "appointment_confirmed" : params.eventType;
      const row = await get<Record<string, unknown>>(
        `INSERT INTO outbound_messages
          (job_id, customer_id, template_key, channel, recipient, subject, body, status, provider, provider_response, triggered_by, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         RETURNING *`,
        [
          ctx.jobId,
          ctx.customerId,
          templateKey,
          channel,
          recipient || "Customer Portal",
          content.subject,
          content.text,
          mappedStatus,
          provider || "portal_only",
          responseText,
          params.triggeredBy,
        ],
      );
      if (row) {
        const payload: OutboundMessagePayload = {
          id: String(row.id),
          job_id: row.job_id ? String(row.job_id) : null,
          job_identifier: ctx.identifier,
          customer_id: String(row.customer_id),
          customer_name: ctx.customerName,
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
        broadcastOutboundLogged(payload);
      }
    } catch {
      // Never let legacy outbound log failure interrupt notification dispatch
    }
  };

  const runEmailChannel = async (): Promise<NotificationLogRecord> => {
    const recipient = ctx.customerEmail;

    if (!params.manualResend && !toggles.email) {
      return insertNotificationLog({
        jobId: ctx.jobId,
        customerId: ctx.customerId,
        channel: "email",
        eventType: params.eventType,
        recipient,
        status: "skipped",
        providerMessageId: "",
        errorMessage: "Email notifications disabled for this event in Admin Settings",
      });
    }

    if (!ctx.emailOptIn) {
      return insertNotificationLog({
        jobId: ctx.jobId,
        customerId: ctx.customerId,
        channel: "email",
        eventType: params.eventType,
        recipient,
        status: "skipped",
        providerMessageId: "",
        errorMessage: "Customer opted out of Email notifications",
      });
    }

    if (!recipient || !isLikelyEmail(recipient)) {
      return insertNotificationLog({
        jobId: ctx.jobId,
        customerId: ctx.customerId,
        channel: "email",
        eventType: params.eventType,
        recipient,
        status: "skipped",
        providerMessageId: "",
        errorMessage: "Customer has no valid email address on file",
      });
    }

    const delivery = await deliverEmailWithFallback({
      to: recipient,
      subject: content.subject,
      text: content.text,
      html: content.html,
      jobId: ctx.jobId,
      jobIdentifier: ctx.identifier,
      customerId: ctx.customerId,
      customerName: ctx.customerName,
      templateKey: params.eventType,
      portalUrl: ctx.portalUrl,
      smtp,
    });

    const log = await insertNotificationLog({
      jobId: ctx.jobId,
      customerId: ctx.customerId,
      channel: "email",
      eventType: params.eventType,
      recipient,
      status: delivery.status,
      providerMessageId: delivery.providerMessageId,
      errorMessage: delivery.errorMessage,
    });

    await recordOutboundCompat(
      "email",
      recipient,
      delivery.status,
      delivery.provider,
      delivery.errorMessage || delivery.providerMessageId || "Delivered",
    );

    return log;
  };

  const runSmsChannel = async (): Promise<NotificationLogRecord> => {
    const recipient = ctx.customerPhone;

    if (!params.manualResend && !toggles.sms) {
      return insertNotificationLog({
        jobId: ctx.jobId,
        customerId: ctx.customerId,
        channel: "sms",
        eventType: params.eventType,
        recipient,
        status: "skipped",
        providerMessageId: "",
        errorMessage: "SMS notifications disabled for this event in Admin Settings",
      });
    }

    if (!ctx.smsOptIn) {
      return insertNotificationLog({
        jobId: ctx.jobId,
        customerId: ctx.customerId,
        channel: "sms",
        eventType: params.eventType,
        recipient,
        status: "skipped",
        providerMessageId: "",
        errorMessage: "Customer opted out of SMS notifications",
      });
    }

    if (!recipient) {
      return insertNotificationLog({
        jobId: ctx.jobId,
        customerId: ctx.customerId,
        channel: "sms",
        eventType: params.eventType,
        recipient,
        status: "skipped",
        providerMessageId: "",
        errorMessage: "Customer has no phone number on file",
      });
    }

    const delivery = await deliverSmsWithMode({
      to: recipient,
      body: content.text,
      jobId: ctx.jobId,
      jobIdentifier: ctx.identifier,
      customerId: ctx.customerId,
      customerName: ctx.customerName,
      eventType: params.eventType,
      portalUrl: ctx.portalUrl,
    });

    const log = await insertNotificationLog({
      jobId: ctx.jobId,
      customerId: ctx.customerId,
      channel: "sms",
      eventType: params.eventType,
      recipient,
      status: delivery.status,
      providerMessageId: delivery.providerMessageId,
      errorMessage: delivery.errorMessage,
    });

    await recordOutboundCompat(
      "sms",
      recipient,
      delivery.status,
      delivery.provider,
      delivery.errorMessage || delivery.providerMessageId || "Delivered",
    );

    return log;
  };

  // Fire Email and SMS completely independently in parallel so one failure never blocks the other
  const tasks: Array<Promise<NotificationLogRecord>> = [];
  if (requestedChannels.includes("email")) tasks.push(runEmailChannel());
  if (requestedChannels.includes("sms")) tasks.push(runSmsChannel());

  const settled = await Promise.allSettled(tasks);
  const logs: NotificationLogRecord[] = [];
  for (const res of settled) {
    if (res.status === "fulfilled") {
      logs.push(res.value);
    }
  }

  // Post concise update to Customer Portal message thread when enabled
  if (params.postToPortalThread !== false) {
    try {
      const senderType = params.manualResend ? "staff" : "system";
      const inserted = await get<Record<string, unknown>>(
        `INSERT INTO job_messages (job_id, audience, sender_type, sender_user_id, sender_username, sender_name, sender_role, body, pinned, mentions_json)
         VALUES (?, 'customer', ?, ?, ?, ?, ?, ?, 0, '[]')
         RETURNING *`,
        [
          ctx.jobId,
          senderType,
          params.triggeredByUserId ?? null,
          params.triggeredBy,
          params.triggeredByName || (senderType === "system" ? ctx.ws.company_name : params.triggeredBy),
          params.triggeredByRole || (senderType === "system" ? "Automated Alert" : "Staff"),
          content.text,
        ],
      );
      if (inserted) {
        const portalMessage: JobMessagePayload = {
          id: String(inserted.id),
          job_id: String(inserted.job_id),
          job_identifier: ctx.identifier,
          customer_name: ctx.customerName,
          client_msg_id: null,
          audience: "customer",
          sender_type: senderType,
          sender_user_id: inserted.sender_user_id ? String(inserted.sender_user_id) : null,
          sender_username: String(inserted.sender_username || ""),
          sender_name: String(inserted.sender_name || ctx.ws.company_name),
          sender_role: String(inserted.sender_role || ""),
          body: String(inserted.body || ""),
          pinned: 0,
          mentions: [],
          created_at: String(inserted.created_at || ""),
        };
        broadcastJobMessage(portalMessage, ctx.customerId);
      }
    } catch {
      // non-blocking
    }
  }

  void emitWebhookEvent("notification.sent", {
    job_id: ctx.jobId,
    identifier: ctx.identifier,
    customer_id: ctx.customerId,
    customer_name: ctx.customerName,
    event_type: params.eventType,
    channels: requestedChannels,
    subject: content.subject,
    portal_url: ctx.portalUrl,
  });

  return { ok: true, logs, portalUrl: ctx.portalUrl };
}

export async function sendTestSmtpEmail(params: {
  to: string;
  origin?: string;
}): Promise<{
  ok: boolean;
  status: "sent" | "failed" | "skipped";
  provider: string;
  providerMessageId: string;
  errorMessage: string;
}> {
  const [smtp, ws, modes] = await Promise.all([
    getLiveSmtpSettings(),
    getWorkspaceSettings(),
    getCommsDeliveryModes(),
  ]);
  const cleanOrigin = (params.origin || "").replace(/\/+$/, "");
  const effectiveLogoPath = ws.logo_light_url || "/assets/aistudio/1797393625025_5df67f48.jpg";
  const logoAbsoluteUrl = cleanOrigin ? `${cleanOrigin}${effectiveLogoPath}` : effectiveLogoPath;

  if (modes.email_delivery_mode === "managed") {
    const subject = `${ws.company_name || "Service Elite"} — Managed Email Test`;
    const text = `This is a test email from ${ws.company_name || "Service Elite"} via Rikin Managed Email (${modes.managed_sender_address}).`;
    const html = buildBrandEmailShell({
      ws,
      logoAbsoluteUrl,
      preheader: "Managed Email test succeeded",
      eyebrow: "Managed Email Verification",
      headline: "Rikin Managed Email Verified",
      bodyHtml: `
        <p style="margin:0 0 12px 0;font-size:14px;line-height:1.55;color:#334155;">
          Your Managed Email delivery configuration in Admin Settings successfully delivered this test email.
        </p>
        ${buildKeyValueRowsHtml([
          ["Sender Address", modes.managed_sender_address],
          ["Reply-To", modes.managed_email_reply_to || "(workspace default)"],
        ])}
      `,
    });
    const res = await deliverManagedEmail({
      to: params.to,
      subject,
      text,
      html,
      modes,
    });
    return {
      ok: res.status === "sent",
      ...res,
    };
  }

  const subject = `${ws.company_name || "Service Elite"} — SMTP Test Email`;
  const text = `This is a test email from ${ws.company_name || "Service Elite"} confirming your SMTP settings (${smtp.smtp_host}:${smtp.smtp_port}, ${smtp.smtp_secure ? "SSL/TLS" : "STARTTLS"}) are working.`;
  const html = buildBrandEmailShell({
    ws,
    logoAbsoluteUrl,
    preheader: "SMTP configuration test succeeded",
    eyebrow: "SMTP Verification",
    headline: "SMTP Email Connection Verified",
    bodyHtml: `
      <p style="margin:0 0 12px 0;font-size:14px;line-height:1.55;color:#334155;">
        Your SMTP configuration in Admin Settings successfully delivered this test email.
      </p>
      ${buildKeyValueRowsHtml([
        ["SMTP Host", smtp.smtp_host],
        ["Port", String(smtp.smtp_port)],
        ["Encryption", smtp.smtp_secure ? "SSL / TLS" : "STARTTLS"],
        ["Sender Name", smtp.smtp_from_name],
        ["Sender Account", smtp.smtp_user],
        ["Live Customer Emails", smtp.email_enabled ? "Enabled" : "Disabled (toggle On when ready)"],
      ])}
    `,
  });

  const res = await sendSmtpEmailDirect({
    to: params.to,
    subject,
    text,
    html,
    smtp,
  });

  return {
    ok: res.status === "sent",
    ...res,
  };
}

export async function getJobNotificationLogs(jobId: string): Promise<NotificationLogRecord[]> {
  await ensureNotificationSchema();
  const rows = await query<Record<string, unknown>>(
    "SELECT * FROM notification_logs WHERE job_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50",
    [jobId],
  );
  return rows.map((r) => ({
    id: String(r.id),
    job_id: r.job_id ? String(r.job_id) : null,
    customer_id: r.customer_id ? String(r.customer_id) : null,
    channel: (r.channel === "sms" ? "sms" : "email") as NotificationChannel,
    event_type: String(r.event_type || ""),
    recipient: String(r.recipient || ""),
    status: (r.status === "sent" || r.status === "failed" ? r.status : "skipped") as NotificationLogStatus,
    provider_message_id: String(r.provider_message_id || ""),
    error_message: String(r.error_message || ""),
    created_at: String(r.created_at || ""),
  }));
}
