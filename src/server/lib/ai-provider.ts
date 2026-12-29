import { spawn } from "node:child_process";
import { isIP } from "node:net";
import path from "node:path";
import { z } from "../app-factory.js";
import { get, query, run } from "../db.js";
import {
  deleteAppSetting,
  getEncryptedAppSetting,
  getEncryptedSettingStatus,
  setEncryptedAppSetting,
  type EncryptedSettingVaultStatus,
} from "../fsm-auth-webhooks.js";
import { isObviousPlaceholder, isValidFirstBootApiKey } from "./first-boot-provision.js";

export type AiProviderMode = "openai_compat" | "ollama" | "cli";
export type AiRoutingMode = "managed_gateway" | "byok";

export interface AiPresetDefinition {
  id: string;
  label: string;
  provider_mode: AiProviderMode;
  base_url: string;
  model: string;
  cli_command: string;
  requires_key: boolean;
  vision_capable: boolean;
  notes: string;
}

export const ALLOWED_CLI_EXECUTABLES = [
  "ollama",
  "llm",
  "claude",
  "llama-cli",
  "llama-mtmd-cli",
  "gemini",
] as const;

export const AI_PRESETS: AiPresetDefinition[] = [
  {
    id: "ollama_local",
    label: "Ollama (Local SLM)",
    provider_mode: "ollama",
    base_url: "http://127.0.0.1:11434",
    model: "qwen3:8b",
    cli_command: "",
    requires_key: false,
    vision_capable: true,
    notes: "Uses native Ollama /api/chat grammar-constrained decoding on 3B–9B models (use qwen2.5vl or llama3.2-vision for scans).",
  },
  {
    id: "lm_studio",
    label: "LM Studio / llama.cpp",
    provider_mode: "openai_compat",
    base_url: "http://127.0.0.1:1234/v1",
    model: "local-model",
    cli_command: "",
    requires_key: false,
    vision_capable: true,
    notes: "Connects to local OpenAI-compatible inference servers on ports 1234 or 8080.",
  },
  {
    id: "google_gemini",
    label: "Google Gemini API",
    provider_mode: "openai_compat",
    base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    cli_command: "",
    requires_key: true,
    vision_capable: true,
    notes: "Fast cloud extraction with full scanned PDF and image vision support via Gemini OpenAI-compatible API.",
  },
  {
    id: "openai_api",
    label: "OpenAI API",
    provider_mode: "openai_compat",
    base_url: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    cli_command: "",
    requires_key: true,
    vision_capable: true,
    notes: "Structured JSON schema extraction with vision support.",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    provider_mode: "openai_compat",
    base_url: "https://openrouter.ai/api/v1",
    model: "google/gemini-2.5-flash",
    cli_command: "",
    requires_key: true,
    vision_capable: true,
    notes: "Route across hosted open or commercial models through a single API key.",
  },
  {
    id: "local_cli",
    label: "Local CLI Command",
    provider_mode: "cli",
    base_url: "",
    model: "qwen3:8b",
    cli_command: "ollama run qwen3:8b --format json",
    requires_key: false,
    vision_capable: false,
    notes: "Pipes extracted text + schema prompt via stdin to an allowlisted local CLI tool (text-only PDFs).",
  },
  {
    id: "custom",
    label: "Custom Endpoint",
    provider_mode: "openai_compat",
    base_url: "",
    model: "",
    cli_command: "",
    requires_key: false,
    vision_capable: true,
    notes: "Configure any vLLM, Together, Groq, or self-hosted OpenAI-compatible server.",
  },
];

export type AiPlaintextSettingKey =
  | "ai_provider_mode"
  | "ai_base_url"
  | "ai_model"
  | "ai_cli_command";

export interface AiPlaintextFieldWarning {
  key: AiPlaintextSettingKey;
  label: string;
  value_preview: string;
  reason: string;
}

export interface AiSettingsPublic {
  enabled: boolean;
  configured: boolean;
  routing_mode: AiRoutingMode;
  managed_gateway_url: string;
  has_managed_virtual_api_key: boolean;
  managed_monthly_budget_usd: number;
  managed_fallback_model: string;
  pii_redaction_enabled: boolean;
  provider_mode: AiProviderMode;
  base_url: string;
  model: string;
  cli_command: string;
  timeout_sec: number;
  has_saved_key: boolean;
  has_env_key: boolean;
  has_env_gemini_fallback: boolean;
  using_env_fallback: boolean;
  env_overrides: {
    provider_mode: boolean;
    base_url: boolean;
    api_key: boolean;
    model: boolean;
    cli_command: boolean;
  };
  cli_available: boolean;
  cli_unavailable_reason: string;
  allowed_cli_executables: string[];
  presets: AiPresetDefinition[];
  ai_api_key_vault_status: EncryptedSettingVaultStatus;
  ai_managed_virtual_api_key_vault_status: EncryptedSettingVaultStatus;
  vault_status: {
    ai_api_key: EncryptedSettingVaultStatus;
    ai_managed_virtual_api_key: EncryptedSettingVaultStatus;
  };
  vault_env_fallback: {
    ai_api_key: boolean;
    ai_managed_virtual_api_key: boolean;
  };
  field_warnings: AiPlaintextFieldWarning[];
}

export interface AiResolvedConfig {
  enabled: boolean;
  configured: boolean;
  routingMode: AiRoutingMode;
  managedGatewayUrl: string;
  managedVirtualApiKey: string;
  managedMonthlyBudgetUsd: number;
  managedFallbackModel: string;
  piiRedactionEnabled: boolean;
  providerMode: AiProviderMode;
  baseUrl: string;
  apiKey: string;
  model: string;
  cliCommand: string;
  timeoutSec: number;
  usingEnvGeminiFallback: boolean;
}

export interface AiSettingsPatch {
  enabled?: boolean;
  routing_mode?: AiRoutingMode;
  managed_gateway_url?: string;
  managed_virtual_api_key?: string;
  clear_managed_virtual_api_key?: boolean;
  managed_monthly_budget_usd?: number;
  managed_fallback_model?: string;
  pii_redaction_enabled?: boolean;
  provider_mode?: AiProviderMode;
  base_url?: string;
  api_key?: string;
  clear_api_key?: boolean;
  model?: string;
  cli_command?: string;
  timeout_sec?: number;
  reset_fields?: AiPlaintextSettingKey[];
}

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

let aiSchemaReady = false;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function ensureAiSchema(): Promise<void> {
  if (aiSchemaReady) return;
  aiSchemaReady = true;
  try {
    await run(`
      CREATE TABLE IF NOT EXISTS document_attachments (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        record_type TEXT NOT NULL DEFAULT 'unlinked',
        record_id TEXT NOT NULL DEFAULT '',
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL DEFAULT 0,
        storage_key TEXT NOT NULL UNIQUE,
        uploaded_by TEXT NOT NULL DEFAULT 'Staff',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run(
      "CREATE INDEX IF NOT EXISTS idx_doc_attachments_record ON document_attachments(record_type, record_id, created_at DESC)",
    );

    await run(`
      CREATE TABLE IF NOT EXISTS ai_ingestion_logs (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        doc_type TEXT NOT NULL CHECK(doc_type IN ('invoice','dispatch','test')),
        filename TEXT NOT NULL DEFAULT '',
        provider_mode TEXT NOT NULL DEFAULT '',
        model_used TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('success','failed','disabled','unconfigured')),
        error_message TEXT NOT NULL DEFAULT '',
        raw_json TEXT NOT NULL DEFAULT '',
        attachment_id TEXT REFERENCES document_attachments(id) ON DELETE SET NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        username TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await ensureColumn("ai_ingestion_logs", "username", "TEXT NOT NULL DEFAULT ''");
    await run(
      "CREATE INDEX IF NOT EXISTS idx_ai_logs_created ON ai_ingestion_logs(created_at DESC)",
    );

    await ensureColumn("part_units", "attachment_id", "TEXT");
    await ensureColumn("purchase_orders", "attachment_id", "TEXT");
    await ensureColumn("jobs", "attachment_id", "TEXT");
    await run("CREATE INDEX IF NOT EXISTS idx_part_units_attachment ON part_units(attachment_id)");
    await run("CREATE INDEX IF NOT EXISTS idx_jobs_attachment ON jobs(attachment_id)");
  } catch (err) {
    console.error("AI ingestion schema migration error:", err);
    aiSchemaReady = false;
  }
}

export function isCliExecutionAvailable(): { available: boolean; reason: string } {
  if (process.env.DISABLE_AI_CLI === "1" || process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.CLOUDFLARE_WORKERS) {
    return {
      available: false,
      reason: "Local CLI execution is disabled in this restricted serverless environment.",
    };
  }
  if (typeof spawn !== "function") {
    return { available: false, reason: "Process spawning is unavailable in this runtime." };
  }
  return { available: true, reason: "" };
}

export function validateAiBaseUrl(rawUrl: string): { valid: boolean; normalized?: string; reason?: string } {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return { valid: false, reason: "Base URL is required for HTTP provider modes." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: "Invalid Base URL format. Use http:// or https://." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: false, reason: "Base URL must use http:// or https://" };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "metadata.google.internal" || host === "metadata") {
    return { valid: false, reason: "Cloud metadata hostnames are blocked." };
  }
  if (isIP(host) === 4) {
    const parts = host.split(".").map(Number);
    if (parts[0] === 169 && parts[1] === 254) {
      return { valid: false, reason: "Link-local metadata addresses (169.254.0.0/16) are blocked." };
    }
  }
  return { valid: true, normalized: trimmed.replace(/\/+$/, "") };
}

function passesLuhnCheck(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/**
 * Strips Social Security Numbers and Luhn-valid payment card numbers from outbound text prompts
 * prior to sending documents to external AI models.
 * Preserves appliance/HVAC serials, model codes, US phone numbers, and non-Luhn digit sequences.
 */
export function redactPiiText(input: string): string {
  if (!input) return input;
  let out = input;

  // 1. Standard hyphenated or spaced SSNs (e.g. 123-45-6789 or 123 45 6789),
  //    guarded against matching inside alphanumeric/hyphenated serial or model codes.
  out = out.replace(
    /(?<![A-Za-z0-9-])(?!000|666|9\d{2})\d{3}[-\s](?!00)\d{2}[-\s](?!0000)\d{4}(?![A-Za-z0-9-])/g,
    "[REDACTED-SSN]",
  );

  // 2. Explicitly labeled contiguous 9-digit SSNs (e.g. "SSN: 123456789" or "Social Security # 123456789").
  out = out.replace(
    /\b(SSN|SS#|Social\s+Security(?:\s+(?:Number|No\.?|#))?)(\s*[:#=-]?\s*)\d{9}(?![A-Za-z0-9-])/gi,
    "$1$2[REDACTED-SSN]",
  );

  // 3. Payment card numbers (13–19 digits, contiguous, spaced, or hyphenated),
  //    strictly verified via Luhn checksum to avoid redacting serials or non-Luhn digit strings.
  out = out.replace(/(?<![A-Za-z0-9-])\d(?:[ -]?\d){12,18}(?![A-Za-z0-9-])/g, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length < 13 || digits.length > 19) return match;
    if (passesLuhnCheck(digits)) {
      return "[REDACTED-CARD]";
    }
    return match;
  });

  return out;
}

/**
 * Scrubs active API keys, bearer tokens, and common credential prefixes from error messages
 * before returning them to the UI or storing them in ingestion logs.
 */
export function scrubSecretText(text: string, secretValues?: Array<string | undefined>): string {
  let out = String(text || "");
  if (!out) return out;
  for (const secret of secretValues || []) {
    const trimmed = (secret || "").trim();
    if (trimmed.length >= 6) {
      out = out.split(trimmed).join("[REDACTED-KEY]");
    }
  }
  out = out.replace(/\bBearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED-KEY]");
  out = out.replace(/\b(?:sk|mllm|vk|gsk)[_-][A-Za-z0-9._-]{8,}\b/g, "[REDACTED-KEY]");
  out = out.replace(/\bAIza[0-9A-Za-z_\-]{16,}\b/g, "[REDACTED-KEY]");
  return out;
}

function coerceErrorDetailText(value: unknown, depth = 0): string {
  if (depth > 4 || value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          const msg = coerceErrorDetailText(rec.msg ?? rec.message ?? rec.detail ?? rec.error, depth + 1);
          const loc = Array.isArray(rec.loc)
            ? rec.loc
                .map((p) => (typeof p === "string" || typeof p === "number" ? String(p) : ""))
                .filter(Boolean)
                .join(".")
            : "";
          if (loc && msg) return `${loc}: ${msg}`;
          if (msg) return msg;
        }
        return coerceErrorDetailText(item, depth + 1);
      })
      .filter(Boolean);
    return parts.join("; ");
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const message = coerceErrorDetailText(rec.message, depth + 1);
    if (message) return message;
    const detail = coerceErrorDetailText(rec.detail, depth + 1);
    if (detail) return detail;
    const nestedErr = coerceErrorDetailText(rec.error, depth + 1);
    if (nestedErr) return nestedErr;
    const code = typeof rec.code === "string" ? rec.code.trim() : "";
    const type = typeof rec.type === "string" ? rec.type.trim() : "";
    if (code && type && code !== type) return `${type} (${code})`;
    if (code) return code;
    if (type) return type;
    try {
      const jsonStr = JSON.stringify(rec);
      return jsonStr === "{}" ? "" : jsonStr;
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * Parses error bodies from OpenAI ({ error: { message } }), LiteLLM/FastAPI ({ detail }),
 * budget-exceeded, rate-limit (429), and auth (401/403) responses into readable text
 * without ever emitting `[object Object]` or leaking credentials.
 */
export function extractOpenAiCompatErrorMessage(
  status: number,
  rawText: string,
  secretValues?: Array<string | undefined>,
): string {
  let detail = "";
  const trimmed = String(rawText || "").trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        detail =
          coerceErrorDetailText(parsed.error) ||
          coerceErrorDetailText(parsed.detail) ||
          coerceErrorDetailText(parsed.message) ||
          "";
      } else {
        detail = coerceErrorDetailText(parsed);
      }
    } catch {
      detail = trimmed.slice(0, 320);
    }
  }

  detail = scrubSecretText(detail || `HTTP ${status} error`, secretValues)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 360);

  if (!detail || detail === "[object Object]") {
    detail = `Request failed with status ${status}.`;
  }

  const isBudgetExceeded =
    status === 402 || /budget.*exceed|exceed.*budget|insufficient_quota|quota.*exceed|hard.?limit/i.test(detail);
  if (isBudgetExceeded) {
    return `Budget exceeded (HTTP ${status}): ${detail}`;
  }
  if (status === 401 || status === 403) {
    return `Authentication failed (HTTP ${status}): ${detail}`;
  }
  if (status === 429) {
    return `Rate limited (HTTP 429): ${detail}`;
  }
  return `Provider HTTP ${status}: ${detail}`;
}

/**
 * Omits `metadata` when empty/invalid, or returns a sanitized plain JSON object
 * so LiteLLM and OpenAI-compatible proxies never fail metadata schema validation.
 */
export function serializeOpenAiMetadata(metadata: unknown): Record<string, unknown> | undefined {
  if (metadata === undefined || metadata === null) return undefined;
  let obj: unknown = metadata;
  if (typeof obj === "string") {
    const trimmed = obj.trim();
    if (!trimmed) return undefined;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (v !== undefined) cleaned[k] = v;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function parseCliCommandTemplate(command: string): {
  valid: boolean;
  executable?: string;
  args?: string[];
  reason?: string;
} {
  const trimmed = (command || "").trim();
  if (!trimmed) {
    return { valid: false, reason: "CLI command template is empty." };
  }
  if (/[;&|`$<>]/.test(trimmed) || /[\r\n]/.test(trimmed)) {
    return {
      valid: false,
      reason: "CLI commands cannot include shell operators (;, &, |, `, $, <, >) or line breaks.",
    };
  }

  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (quote) return { valid: false, reason: "Unclosed quote in CLI command template." };
  if (current.length > 0) tokens.push(current);
  if (tokens.length === 0) return { valid: false, reason: "CLI command template is empty." };

  const executable = tokens[0];
  const baseName = path.basename(executable).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  if (!ALLOWED_CLI_EXECUTABLES.includes(baseName as (typeof ALLOWED_CLI_EXECUTABLES)[number])) {
    return {
      valid: false,
      reason: `Executable '${baseName}' is not in the Admin CLI allowlist (${ALLOWED_CLI_EXECUTABLES.join(", ")}).`,
    };
  }
  return { valid: true, executable, args: tokens.slice(1) };
}

async function getPlainSetting(key: string): Promise<string> {
  const row = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", [key]);
  return (row?.value || "").trim();
}

async function setPlainSetting(key: string, value: string): Promise<void> {
  const trimmed = (value || "").trim();
  if (!trimmed) {
    await deleteAppSetting(key);
    return;
  }
  await run(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [key, trimmed],
  );
}

export async function getAiResolvedConfig(): Promise<AiResolvedConfig> {
  await ensureAiSchema();
  const [
    dbEnabled,
    dbRoutingMode,
    dbManagedGatewayUrl,
    dbManagedVirtualKey,
    dbManagedBudget,
    dbManagedFallbackModel,
    dbPiiRedaction,
    dbMode,
    dbBaseUrl,
    dbKey,
    dbModel,
    dbCli,
    dbTimeout,
  ] = await Promise.all([
    getPlainSetting("ai_enabled"),
    getPlainSetting("ai_routing_mode"),
    getPlainSetting("ai_managed_gateway_url"),
    getEncryptedAppSetting("ai_managed_virtual_api_key"),
    getPlainSetting("ai_managed_monthly_budget_usd"),
    getPlainSetting("ai_managed_fallback_model"),
    getPlainSetting("ai_pii_redaction_enabled"),
    getPlainSetting("ai_provider_mode"),
    getPlainSetting("ai_base_url"),
    getEncryptedAppSetting("ai_api_key"),
    getPlainSetting("ai_model"),
    getPlainSetting("ai_cli_command"),
    getPlainSetting("ai_timeout_sec"),
  ]);

  const envMode = (process.env.AI_PROVIDER_MODE || "").trim();
  const envBaseUrl = (process.env.AI_BASE_URL || "").trim();
  const envKey = (process.env.AI_API_KEY || "").trim();
  const envModel = (process.env.AI_MODEL || "").trim();
  const envCli = (process.env.AI_CLI_COMMAND || "").trim();
  const envGemini = (process.env.GEMINI_API_KEY || "").trim();
  const envManagedGatewayUrl = (process.env.MANAGED_AI_GATEWAY_URL || "").trim();
  const envManagedVirtualKey = (process.env.MANAGED_AI_VIRTUAL_API_KEY || "").trim();

  const routingMode: AiRoutingMode =
    dbRoutingMode === "managed_gateway" || dbRoutingMode === "byok" ? dbRoutingMode : "byok";
  const managedGatewayUrl = (dbManagedGatewayUrl || envManagedGatewayUrl).replace(/\/+$/, "");
  const managedVirtualApiKey = dbManagedVirtualKey || envManagedVirtualKey;
  const parsedBudget = Number(dbManagedBudget);
  const managedMonthlyBudgetUsd =
    Number.isFinite(parsedBudget) && parsedBudget >= 0 ? Math.min(100000, Math.round(parsedBudget * 100) / 100) : 25;
  const managedFallbackModel = dbManagedFallbackModel.trim();
  const piiRedactionEnabled = dbPiiRedaction === "0" || dbPiiRedaction === "false" ? false : true;

  const validModes = new Set<AiProviderMode>(["openai_compat", "ollama", "cli"]);
  const pickedMode = (validModes.has(envMode as AiProviderMode)
    ? envMode
    : validModes.has(dbMode as AiProviderMode)
      ? dbMode
      : "") as AiProviderMode | "";

  const baseUrl = (envBaseUrl || dbBaseUrl).replace(/\/+$/, "");
  const apiKey = envKey || dbKey;
  const model = envModel || dbModel;
  const cliCommand = envCli || dbCli;
  const timeoutParsed = parseInt(dbTimeout || "45", 10);
  const timeoutSec = Number.isFinite(timeoutParsed) ? Math.max(5, Math.min(180, timeoutParsed)) : 45;

  const enabled = dbEnabled === "0" || dbEnabled === "false" ? false : true;

  if (routingMode === "managed_gateway") {
    const effectiveModel = model.trim();
    const configured = Boolean(managedGatewayUrl && effectiveModel);
    return {
      enabled,
      configured,
      routingMode,
      managedGatewayUrl,
      managedVirtualApiKey,
      managedMonthlyBudgetUsd,
      managedFallbackModel,
      piiRedactionEnabled,
      providerMode: "openai_compat",
      baseUrl: managedGatewayUrl,
      apiKey: managedVirtualApiKey,
      model: effectiveModel,
      cliCommand,
      timeoutSec,
      usingEnvGeminiFallback: false,
    };
  }

  const explicitConfigured =
    pickedMode === "cli"
      ? Boolean(cliCommand)
      : pickedMode === "ollama"
        ? Boolean(baseUrl && model)
        : pickedMode === "openai_compat"
          ? Boolean(baseUrl && model)
          : Boolean((baseUrl && model) || cliCommand);

  let effectiveMode: AiProviderMode = pickedMode || (cliCommand ? "cli" : "ollama");
  let effectiveBaseUrl = baseUrl;
  let effectiveApiKey = apiKey;
  let effectiveModel = model;
  let usingEnvGeminiFallback = false;

  if (!explicitConfigured && envGemini) {
    effectiveMode = "openai_compat";
    effectiveBaseUrl = "https://generativelanguage.googleapis.com/v1beta/openai";
    effectiveApiKey = envGemini;
    effectiveModel = model || "gemini-2.5-flash";
    usingEnvGeminiFallback = true;
  }

  const configured = explicitConfigured || usingEnvGeminiFallback;

  return {
    enabled,
    configured,
    routingMode,
    managedGatewayUrl,
    managedVirtualApiKey,
    managedMonthlyBudgetUsd,
    managedFallbackModel,
    piiRedactionEnabled,
    providerMode: effectiveMode,
    baseUrl: effectiveBaseUrl,
    apiKey: effectiveApiKey,
    model: effectiveModel,
    cliCommand,
    timeoutSec,
    usingEnvGeminiFallback,
  };
}

function buildPlaintextAiFieldWarnings(fields: {
  dbMode: string;
  dbBaseUrl: string;
  dbModel: string;
  dbCli: string;
}): AiPlaintextFieldWarning[] {
  const warnings: AiPlaintextFieldWarning[] = [];
  const preview = (val: string) => (val.length > 40 ? `${val.slice(0, 37)}...` : val);

  const mode = (fields.dbMode || "").trim();
  if (mode && mode !== "openai_compat" && mode !== "ollama" && mode !== "cli") {
    warnings.push({
      key: "ai_provider_mode",
      label: "Provider Mode",
      value_preview: preview(mode),
      reason: isObviousPlaceholder(mode)
        ? "Contains a placeholder value instead of a valid provider mode."
        : "Value is not a recognized provider mode (openai_compat, ollama, or cli).",
    });
  }

  const baseUrl = (fields.dbBaseUrl || "").trim();
  if (baseUrl) {
    if (isObviousPlaceholder(baseUrl)) {
      warnings.push({
        key: "ai_base_url",
        label: "Base URL",
        value_preview: preview(baseUrl),
        reason: "Contains a placeholder value instead of a valid http:// or https:// endpoint.",
      });
    } else {
      const check = validateAiBaseUrl(baseUrl);
      if (!check.valid) {
        warnings.push({
          key: "ai_base_url",
          label: "Base URL",
          value_preview: preview(baseUrl),
          reason: check.reason || "Stored URL failed validation.",
        });
      }
    }
  }

  const model = (fields.dbModel || "").trim();
  if (model && (isObviousPlaceholder(model) || model.length < 3)) {
    warnings.push({
      key: "ai_model",
      label: "Model",
      value_preview: preview(model),
      reason: isObviousPlaceholder(model)
        ? "Contains a placeholder value instead of a model identifier."
        : "Model identifier is too short to be valid.",
    });
  }

  const cli = (fields.dbCli || "").trim();
  if (cli) {
    if (isObviousPlaceholder(cli)) {
      warnings.push({
        key: "ai_cli_command",
        label: "CLI Command",
        value_preview: preview(cli),
        reason: "Contains a placeholder value instead of a CLI command template.",
      });
    } else {
      const check = parseCliCommandTemplate(cli);
      if (!check.valid) {
        warnings.push({
          key: "ai_cli_command",
          label: "CLI Command",
          value_preview: preview(cli),
          reason: check.reason || "Stored CLI command failed validation.",
        });
      }
    }
  }

  return warnings;
}

export async function getAiPublicSettings(): Promise<AiSettingsPublic> {
  const envApiKey = (process.env.AI_API_KEY || "").trim();
  const envManagedKey = (process.env.MANAGED_AI_VIRTUAL_API_KEY || "").trim();

  const [resolved, apiKeyStatus, managedKeyStatus, dbMode, dbBaseUrl, dbModel, dbCli] = await Promise.all([
    getAiResolvedConfig(),
    getEncryptedSettingStatus("ai_api_key", {
      validator: isValidFirstBootApiKey,
      envValue: envApiKey,
    }),
    getEncryptedSettingStatus("ai_managed_virtual_api_key", {
      validator: isValidFirstBootApiKey,
      envValue: envManagedKey,
    }),
    getPlainSetting("ai_provider_mode"),
    getPlainSetting("ai_base_url"),
    getPlainSetting("ai_model"),
    getPlainSetting("ai_cli_command"),
  ]);
  const cliCheck = isCliExecutionAvailable();
  const fieldWarnings = buildPlaintextAiFieldWarnings({ dbMode, dbBaseUrl, dbModel, dbCli });

  return {
    enabled: resolved.enabled,
    configured: resolved.configured,
    routing_mode: resolved.routingMode,
    managed_gateway_url: resolved.managedGatewayUrl,
    has_managed_virtual_api_key: managedKeyStatus.isValid || managedKeyStatus.envValid,
    managed_monthly_budget_usd: resolved.managedMonthlyBudgetUsd,
    managed_fallback_model: resolved.managedFallbackModel,
    pii_redaction_enabled: resolved.piiRedactionEnabled,
    provider_mode: resolved.providerMode,
    base_url: resolved.routingMode === "managed_gateway" ? dbBaseUrl : resolved.usingEnvGeminiFallback ? dbBaseUrl : resolved.baseUrl,
    model: resolved.routingMode === "managed_gateway" ? dbModel : resolved.usingEnvGeminiFallback ? dbModel : resolved.model,
    cli_command: resolved.cliCommand || dbCli,
    timeout_sec: resolved.timeoutSec,
    has_saved_key: apiKeyStatus.isValid,
    has_env_key: envApiKey.length > 0,
    has_env_gemini_fallback: Boolean((process.env.GEMINI_API_KEY || "").trim()),
    using_env_fallback: resolved.usingEnvGeminiFallback,
    env_overrides: {
      provider_mode: Boolean((process.env.AI_PROVIDER_MODE || "").trim()) && (process.env.AI_PROVIDER_MODE || "").trim() !== dbMode,
      base_url: Boolean((process.env.AI_BASE_URL || "").trim()) && (process.env.AI_BASE_URL || "").trim() !== dbBaseUrl,
      api_key: envApiKey.length > 0,
      model: Boolean((process.env.AI_MODEL || "").trim()) && (process.env.AI_MODEL || "").trim() !== dbModel,
      cli_command: Boolean((process.env.AI_CLI_COMMAND || "").trim()) && (process.env.AI_CLI_COMMAND || "").trim() !== dbCli,
    },
    cli_available: cliCheck.available,
    cli_unavailable_reason: cliCheck.reason,
    allowed_cli_executables: [...ALLOWED_CLI_EXECUTABLES],
    presets: AI_PRESETS,
    ai_api_key_vault_status: apiKeyStatus.vaultStatus,
    ai_managed_virtual_api_key_vault_status: managedKeyStatus.vaultStatus,
    vault_status: {
      ai_api_key: apiKeyStatus.vaultStatus,
      ai_managed_virtual_api_key: managedKeyStatus.vaultStatus,
    },
    vault_env_fallback: {
      ai_api_key: apiKeyStatus.hasEnvFallback && apiKeyStatus.envValid,
      ai_managed_virtual_api_key: managedKeyStatus.hasEnvFallback && managedKeyStatus.envValid,
    },
    field_warnings: fieldWarnings,
  };
}

export async function saveAiSettings(patch: AiSettingsPatch): Promise<AiSettingsPublic> {
  await ensureAiSchema();
  if (patch.enabled !== undefined) {
    await setPlainSetting("ai_enabled", patch.enabled ? "1" : "0");
  }
  if (patch.routing_mode !== undefined) {
    await setPlainSetting("ai_routing_mode", patch.routing_mode);
  }
  if (patch.managed_gateway_url !== undefined) {
    const trimmedGw = (patch.managed_gateway_url || "").trim();
    if (trimmedGw) {
      const check = validateAiBaseUrl(trimmedGw);
      if (!check.valid) throw new Error(check.reason || "Invalid Managed AI Gateway URL");
      await setPlainSetting("ai_managed_gateway_url", check.normalized || "");
    } else {
      await deleteAppSetting("ai_managed_gateway_url");
    }
  }
  if (patch.clear_managed_virtual_api_key) {
    await deleteAppSetting("ai_managed_virtual_api_key");
  } else if (patch.managed_virtual_api_key !== undefined && (patch.managed_virtual_api_key || "").trim()) {
    await setEncryptedAppSetting("ai_managed_virtual_api_key", (patch.managed_virtual_api_key || "").trim());
  }
  if (patch.managed_monthly_budget_usd !== undefined) {
    const budget = Math.max(0, Math.min(100000, Math.round(Number(patch.managed_monthly_budget_usd) * 100) / 100));
    await setPlainSetting("ai_managed_monthly_budget_usd", String(budget));
  }
  if (patch.managed_fallback_model !== undefined) {
    await setPlainSetting("ai_managed_fallback_model", (patch.managed_fallback_model || "").trim());
  }
  if (patch.pii_redaction_enabled !== undefined) {
    await setPlainSetting("ai_pii_redaction_enabled", patch.pii_redaction_enabled ? "1" : "0");
  }
  if (patch.provider_mode !== undefined) {
    await setPlainSetting("ai_provider_mode", patch.provider_mode);
  }
  if (patch.base_url !== undefined) {
    const trimmedBaseUrl = (patch.base_url || "").trim();
    if (trimmedBaseUrl) {
      const check = validateAiBaseUrl(trimmedBaseUrl);
      if (!check.valid) throw new Error(check.reason || "Invalid AI Base URL");
      await setPlainSetting("ai_base_url", check.normalized || "");
    } else {
      await deleteAppSetting("ai_base_url");
    }
  }
  if (patch.clear_api_key) {
    await deleteAppSetting("ai_api_key");
  } else if (patch.api_key !== undefined && (patch.api_key || "").trim()) {
    await setEncryptedAppSetting("ai_api_key", (patch.api_key || "").trim());
  }
  if (patch.model !== undefined) {
    await setPlainSetting("ai_model", (patch.model || "").trim());
  }
  if (patch.cli_command !== undefined) {
    const trimmedCli = (patch.cli_command || "").trim();
    if (trimmedCli) {
      const check = parseCliCommandTemplate(trimmedCli);
      if (!check.valid) throw new Error(check.reason || "Invalid CLI command template");
    }
    await setPlainSetting("ai_cli_command", trimmedCli);
  }
  if (patch.timeout_sec !== undefined) {
    const clamped = Math.max(5, Math.min(180, Math.round(patch.timeout_sec)));
    await setPlainSetting("ai_timeout_sec", String(clamped));
  }
  if (Array.isArray(patch.reset_fields) && patch.reset_fields.length > 0) {
    const allowedResetKeys = new Set<AiPlaintextSettingKey>([
      "ai_provider_mode",
      "ai_base_url",
      "ai_model",
      "ai_cli_command",
    ]);
    for (const key of patch.reset_fields) {
      if (allowedResetKeys.has(key)) {
        await deleteAppSetting(key);
      }
    }
  }
  return getAiPublicSettings();
}

export async function logAiIngestionAttempt(entry: {
  docType: "invoice" | "dispatch" | "test";
  filename: string;
  providerMode: string;
  modelUsed: string;
  status: "success" | "failed" | "disabled" | "unconfigured";
  errorMessage?: string;
  rawJson?: string;
  attachmentId?: string | null;
  durationMs?: number;
  username?: string;
}): Promise<void> {
  try {
    await ensureAiSchema();
    await run(
      `INSERT INTO ai_ingestion_logs (doc_type, filename, provider_mode, model_used, status, error_message, raw_json, attachment_id, duration_ms, username)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.docType,
        (entry.filename || "").slice(0, 200),
        (entry.providerMode || "").slice(0, 40),
        (entry.modelUsed || "").slice(0, 120),
        entry.status,
        (entry.errorMessage || "").slice(0, 1000),
        (entry.rawJson || "").slice(0, 40000),
        entry.attachmentId ?? null,
        Math.max(0, Math.round(entry.durationMs || 0)),
        (entry.username || "").slice(0, 64),
      ],
    );
  } catch (err) {
    console.error("Failed writing ai_ingestion_logs:", err);
  }
}

export function extractAndParseJson(rawText: string): unknown {
  let trimmed = (rawText || "").trim();
  if (!trimmed) throw new Error("Provider returned an empty response.");

  // Strip accidental markdown fences such as ```json ... ``` or ``` ... ```
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    trimmed = fenceMatch[1].trim();
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Attempt to slice outermost JSON object if SLM added leading/trailing prose
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error("Response could not be parsed as valid JSON.");
  }
}

export interface ImagePayload {
  mimeType: string;
  base64: string;
}

async function callOpenAiCompat(params: {
  config: AiResolvedConfig;
  systemPrompt: string;
  userPrompt: string;
  schemaName: string;
  jsonSchema: Record<string, unknown>;
  imagePayload?: ImagePayload;
  metadata?: unknown;
}): Promise<string> {
  const urlCheck = validateAiBaseUrl(params.config.baseUrl);
  if (!urlCheck.valid || !urlCheck.normalized) {
    throw new Error(urlCheck.reason || "Invalid OpenAI-compatible Base URL.");
  }
  if (!params.config.model) {
    throw new Error("Model alias is required for OpenAI-compatible mode.");
  }

  const endpoint = urlCheck.normalized.endsWith("/chat/completions")
    ? urlCheck.normalized
    : `${urlCheck.normalized}/chat/completions`;

  const userContent: unknown = params.imagePayload
    ? [
        { type: "text", text: params.userPrompt },
        {
          type: "image_url",
          image_url: {
            url: `data:${params.imagePayload.mimeType};base64,${params.imagePayload.base64}`,
          },
        },
      ]
    : params.userPrompt;

  // Standard OpenAI-compatible headers only (LiteLLM manages routing, fallbacks & virtual-key budgets natively)
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (params.config.apiKey) {
    headers.Authorization = `Bearer ${params.config.apiKey}`;
  }

  const serializedMetadata = serializeOpenAiMetadata(params.metadata);

  const sendRequest = async (responseFormat: Record<string, unknown> | undefined) => {
    const bodyPayload: Record<string, unknown> = {
      model: params.config.model,
      temperature: 0,
      messages: [
        { role: "system", content: params.systemPrompt },
        { role: "user", content: userContent },
      ],
    };
    if (responseFormat) bodyPayload.response_format = responseFormat;
    if (serializedMetadata) bodyPayload.metadata = serializedMetadata;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.config.timeoutSec * 1000);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      });
      const text = await res.text();
      return { ok: res.ok, status: res.status, text };
    } finally {
      clearTimeout(timer);
    }
  };

  let attempt = await sendRequest({
    type: "json_schema",
    json_schema: {
      name: params.schemaName,
      strict: false,
      schema: params.jsonSchema,
    },
  });

  // Some OpenAI-compatible endpoints only accept json_object or plain text
  if (!attempt.ok && attempt.status === 400 && /response_format|json_schema/i.test(attempt.text)) {
    attempt = await sendRequest({ type: "json_object" });
    if (!attempt.ok && attempt.status === 400 && /response_format/i.test(attempt.text)) {
      attempt = await sendRequest(undefined);
    }
  }

  if (!attempt.ok) {
    if (params.imagePayload && /vision|image|multimodal|unsupported.*content/i.test(attempt.text)) {
      throw new Error(
        `The configured model (${params.config.model}) does not support image/scanned-PDF input. Switch to a vision model or use Manual Entry.`,
      );
    }
    throw new Error(
      extractOpenAiCompatErrorMessage(attempt.status, attempt.text, [params.config.apiKey]),
    );
  }

  const parsed = JSON.parse(attempt.text) as {
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
  };
  const content = parsed.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => part.text || "").join("\n");
  }
  return "";
}

async function callOllamaNative(params: {
  config: AiResolvedConfig;
  systemPrompt: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  imagePayload?: ImagePayload;
}): Promise<string> {
  const urlCheck = validateAiBaseUrl(params.config.baseUrl);
  if (!urlCheck.valid || !urlCheck.normalized) {
    throw new Error(urlCheck.reason || "Invalid Ollama Base URL.");
  }
  if (!params.config.model) {
    throw new Error("Model name is required for Ollama mode.");
  }

  const endpoint = urlCheck.normalized.endsWith("/api/chat")
    ? urlCheck.normalized
    : `${urlCheck.normalized}/api/chat`;

  if (params.imagePayload && params.imagePayload.mimeType === "application/pdf") {
    throw new Error(
      "Scanned PDF detected with no embedded PNG page image. Ollama requires an image or vision model; upload a PNG/JPG screenshot or switch to Manual Entry.",
    );
  }

  const userMsg: Record<string, unknown> = {
    role: "user",
    content: params.userPrompt,
  };
  if (params.imagePayload) {
    userMsg.images = [params.imagePayload.base64];
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.config.timeoutSec * 1000);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: params.config.model,
        stream: false,
        format: params.jsonSchema,
        options: { temperature: 0 },
        messages: [
          { role: "system", content: params.systemPrompt },
          userMsg,
        ],
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      if (params.imagePayload && /vision|image|missing/i.test(text)) {
        throw new Error(
          `Ollama model '${params.config.model}' rejected image input. Select a vision model (e.g. qwen2.5vl or llama3.2-vision) or switch to Manual Entry.`,
        );
      }
      throw new Error(`Ollama HTTP ${res.status}: ${text.slice(0, 260)}`);
    }
    const data = JSON.parse(text) as { message?: { content?: string }; response?: string };
    return data.message?.content || data.response || "";
  } finally {
    clearTimeout(timer);
  }
}

async function callLocalCli(params: {
  config: AiResolvedConfig;
  systemPrompt: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  hasVisionOnlyDocument: boolean;
}): Promise<string> {
  const cliAvail = isCliExecutionAvailable();
  if (!cliAvail.available) {
    throw new Error(cliAvail.reason);
  }
  if (params.hasVisionOnlyDocument) {
    throw new Error(
      "Scanned PDF or image uploaded, but Local CLI Command mode only supports text-based PDFs. Switch to a vision HTTP model or click Switch to Manual Entry (your file stays attached).",
    );
  }

  const parsedCmd = parseCliCommandTemplate(params.config.cliCommand);
  if (!parsedCmd.valid || !parsedCmd.executable) {
    throw new Error(parsedCmd.reason || "Invalid CLI command.");
  }

  const stdinPrompt = [
    params.systemPrompt,
    "",
    "REQUIRED JSON SCHEMA (reply with ONLY valid JSON matching this schema, using null when unknown):",
    JSON.stringify(params.jsonSchema),
    "",
    params.userPrompt,
  ].join("\n");

  return new Promise((resolve, reject) => {
    const child = spawn(parsedCmd.executable!, parsedCmd.args || [], {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`Local CLI timed out after ${params.config.timeoutSec}s.`));
    }, params.config.timeoutSec * 1000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err.code === "ENOENT") {
        reject(new Error(`CLI executable '${parsedCmd.executable}' was not found on the server PATH.`));
      } else {
        reject(new Error(`Failed to spawn CLI '${parsedCmd.executable}': ${err.message}`));
      }
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`CLI exited with code ${code}: ${(stderr || stdout).slice(0, 260)}`));
        return;
      }
      resolve(stdout.trim());
    });

    child.stdin.write(stdinPrompt);
    child.stdin.end();
  });
}

export async function runStructuredExtraction<T>(params: {
  docType: "invoice" | "dispatch" | "test";
  filename: string;
  systemPrompt: string;
  userPrompt: string;
  schemaName: string;
  jsonSchema: Record<string, unknown>;
  zodSchema: z.ZodType<T, z.ZodTypeDef, unknown>;
  imagePayload?: ImagePayload;
  hasVisionOnlyDocument?: boolean;
  metadata?: unknown;
  attachmentId?: string | null;
  username?: string;
  overrideConfig?: Partial<AiResolvedConfig>;
}): Promise<{
  status: "success" | "disabled" | "unconfigured" | "failed";
  data?: T;
  rawJson?: string;
  error?: string;
  providerMode: string;
  modelUsed: string;
  durationMs: number;
}> {
  const startedAt = Date.now();
  const baseConfig = await getAiResolvedConfig();
  const config: AiResolvedConfig = {
    ...baseConfig,
    ...(params.overrideConfig || {}),
  };
  if (params.overrideConfig) {
    config.configured =
      config.providerMode === "cli"
        ? Boolean(config.cliCommand)
        : Boolean(config.baseUrl && config.model);
  }

  const modelLabel = config.providerMode === "cli" ? config.cliCommand : config.model;

  if (!config.enabled && !params.overrideConfig) {
    const msg = "AI document parsing is turned off in Admin Settings. You can still attach the file and enter details manually.";
    await logAiIngestionAttempt({
      docType: params.docType,
      filename: params.filename,
      providerMode: config.providerMode,
      modelUsed: modelLabel,
      status: "disabled",
      errorMessage: msg,
      attachmentId: params.attachmentId,
      durationMs: Date.now() - startedAt,
      username: params.username,
    });
    return {
      status: "disabled",
      error: msg,
      providerMode: config.providerMode,
      modelUsed: modelLabel,
      durationMs: Date.now() - startedAt,
    };
  }

  if (!config.configured) {
    const msg =
      config.routingMode === "managed_gateway"
        ? !config.baseUrl
          ? "Gateway Base URL is required for Managed Gateway mode."
          : "Model Alias is required for Managed Gateway mode."
        : "No AI provider is configured in Admin Settings or environment variables. Attach the file and complete details manually, or configure AI in Settings.";
    await logAiIngestionAttempt({
      docType: params.docType,
      filename: params.filename,
      providerMode: config.providerMode,
      modelUsed: modelLabel,
      status: "unconfigured",
      errorMessage: msg,
      attachmentId: params.attachmentId,
      durationMs: Date.now() - startedAt,
      username: params.username,
    });
    return {
      status: "unconfigured",
      error: msg,
      providerMode: config.providerMode,
      modelUsed: modelLabel,
      durationMs: Date.now() - startedAt,
    };
  }

  const effectiveSystemPrompt = config.piiRedactionEnabled
    ? redactPiiText(params.systemPrompt)
    : params.systemPrompt;
  const effectiveUserPrompt = config.piiRedactionEnabled
    ? redactPiiText(params.userPrompt)
    : params.userPrompt;

  let rawText = "";
  try {
    if (config.providerMode === "ollama") {
      rawText = await callOllamaNative({
        config,
        systemPrompt: effectiveSystemPrompt,
        userPrompt: effectiveUserPrompt,
        jsonSchema: params.jsonSchema,
        imagePayload: params.imagePayload,
      });
    } else if (config.providerMode === "cli") {
      rawText = await callLocalCli({
        config,
        systemPrompt: effectiveSystemPrompt,
        userPrompt: effectiveUserPrompt,
        jsonSchema: params.jsonSchema,
        hasVisionOnlyDocument: Boolean(params.hasVisionOnlyDocument),
      });
    } else {
      rawText = await callOpenAiCompat({
        config,
        systemPrompt: effectiveSystemPrompt,
        userPrompt: effectiveUserPrompt,
        schemaName: params.schemaName,
        jsonSchema: params.jsonSchema,
        imagePayload: params.imagePayload,
        metadata: params.metadata,
      });
    }

    const parsedJson = extractAndParseJson(rawText);
    const validated = params.zodSchema.parse(parsedJson);
    const durationMs = Date.now() - startedAt;

    await logAiIngestionAttempt({
      docType: params.docType,
      filename: params.filename,
      providerMode: config.providerMode,
      modelUsed: modelLabel,
      status: "success",
      rawJson: JSON.stringify(validated),
      attachmentId: params.attachmentId,
      durationMs,
      username: params.username,
    });

    return {
      status: "success",
      data: validated,
      rawJson: rawText,
      providerMode: config.providerMode,
      modelUsed: modelLabel,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const rawErr = err instanceof Error ? err.message : String(err);
    const scrubbedErr = scrubSecretText(rawErr, [config.apiKey, config.managedVirtualApiKey]);
    const message =
      scrubbedErr.includes("aborted") || scrubbedErr.includes("AbortError")
        ? `AI request timed out after ${config.timeoutSec}s.`
        : scrubbedErr;

    await logAiIngestionAttempt({
      docType: params.docType,
      filename: params.filename,
      providerMode: config.providerMode,
      modelUsed: modelLabel,
      status: "failed",
      errorMessage: message,
      rawJson: rawText,
      attachmentId: params.attachmentId,
      durationMs,
      username: params.username,
    });

    return {
      status: "failed",
      error: message,
      rawJson: rawText,
      providerMode: config.providerMode,
      modelUsed: modelLabel,
      durationMs,
    };
  }
}

export async function testAiProviderConnection(
  draft?: AiSettingsPatch,
  username?: string,
): Promise<{
  ok: boolean;
  provider_mode: string;
  model_used: string;
  duration_ms: number;
  sample?: { status: string; echo: string };
  error?: string;
}> {
  const existing = await getAiResolvedConfig();
  const routingMode = draft?.routing_mode ?? existing.routingMode;
  const managedGatewayUrl =
    draft?.managed_gateway_url !== undefined
      ? (draft.managed_gateway_url || "").trim().replace(/\/+$/, "")
      : existing.managedGatewayUrl;
  const managedVirtualApiKey = draft?.clear_managed_virtual_api_key
    ? ""
    : (draft?.managed_virtual_api_key || "").trim()
      ? (draft?.managed_virtual_api_key || "").trim()
      : existing.managedVirtualApiKey;
  const explicitManagedModel =
    draft?.model !== undefined ? (draft.model || "").trim() : existing.model.trim();
  const override: Partial<AiResolvedConfig> =
    routingMode === "managed_gateway"
      ? {
          enabled: true,
          routingMode: "managed_gateway",
          managedGatewayUrl,
          managedVirtualApiKey,
          piiRedactionEnabled: draft?.pii_redaction_enabled ?? existing.piiRedactionEnabled,
          providerMode: "openai_compat",
          baseUrl: managedGatewayUrl,
          apiKey: managedVirtualApiKey,
          model: explicitManagedModel,
          timeoutSec: draft?.timeout_sec ?? existing.timeoutSec,
        }
      : {
          enabled: true,
          routingMode: "byok",
          piiRedactionEnabled: draft?.pii_redaction_enabled ?? existing.piiRedactionEnabled,
          providerMode: draft?.provider_mode ?? existing.providerMode,
          baseUrl: draft?.base_url !== undefined ? (draft.base_url || "").trim().replace(/\/+$/, "") : existing.baseUrl,
          apiKey: draft?.clear_api_key ? "" : (draft?.api_key || "").trim() ? (draft?.api_key || "").trim() : existing.apiKey,
          model: draft?.model !== undefined ? (draft.model || "").trim() : existing.model,
          cliCommand: draft?.cli_command !== undefined ? (draft.cli_command || "").trim() : existing.cliCommand,
          timeoutSec: draft?.timeout_sec ?? existing.timeoutSec,
        };

  const TestSchema = z.object({
    status: z.string(),
    echo: z.string(),
  });

  const result = await runStructuredExtraction({
    docType: "test",
    filename: "connection-test.json",
    systemPrompt: "Return valid JSON only.",
    userPrompt: 'Return {"status": "ok", "echo": "ready"} exactly.',
    schemaName: "connection_test",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        status: { type: "string" },
        echo: { type: "string" },
      },
      required: ["status", "echo"],
    },
    zodSchema: TestSchema,
    username,
    overrideConfig: override,
  });

  return {
    ok: result.status === "success",
    provider_mode: result.providerMode,
    model_used: result.modelUsed,
    duration_ms: result.durationMs,
    sample: result.data,
    error: result.error,
  };
}
