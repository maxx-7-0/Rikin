export type ConfiguredStripeMode = "byok" | "connect" | "";

export interface RuntimeConfig {
  // Core & server
  nodeEnv: string;
  isProduction: boolean;
  host: string;
  port: number;
  databasePath: string;
  uploadsDir: string;
  mobileApkPath: string;
  appUrl: string;
  allowAgentBypass: boolean;
  trustProxy: boolean;
  corsAllowedOrigins: string[];

  // First-boot shop identity & billing defaults
  companyName: string;
  companyTagline: string;
  supportPhone: string;
  supportEmail: string;
  defaultTaxRate: number | null;
  creditBeforeTaxDefault: boolean | null;
  defaultPaymentTermsDays: number | null;
  currencySymbol: string;
  brandAccentColor: string;
  browserTitleSuffix: string;
  jobPrefix: string;
  invoicePrefix: string;
  quotePrefix: string;
  googleReviewUrl: string;
  shopPreset: string;

  // First-boot admin seed
  adminEmail: string;
  adminName: string;
  adminUsername: string;
  adminPassword: string;
  adminPin: string;

  // Vault encryption key (empty = existing SQLite _meta fallback key)
  settingsEncryptionKey: string;

  // Limits & feature flags
  maxUsers: number;
  maxAdminUsers: number;
  mediaRetentionDays: number;
  bigcapitalEnabled: boolean | null;
  tapToPayEnabled: boolean;

  // Stripe (BYOK + Connect + Terminal first-boot defaults)
  stripeMode: ConfiguredStripeMode;
  stripeSecretKey: string;
  stripePublishableKey: string;
  stripeWebhookSecret: string;
  stripeCardPmcId: string;
  stripeTerminalLocationId: string;
  platformStripeSecretKey: string;
  platformStripePublishableKey: string;
  platformStripeWebhookSecret: string;

  // Maps & AI
  googleMapsApiKey: string;
  geminiApiKey: string;
  aiProviderMode: string;
  aiBaseUrl: string;
  aiApiKey: string;
  aiModel: string;
  aiCliCommand: string;
  disableAiCli: boolean;

  // Comms / webhooks / SMTP first-boot defaults
  webhookUrl: string;
  smsWebhookUrl: string;
  smsWebhookToken: string;
  smsFromNumber: string;
  emailWebhookUrl: string;
  emailWebhookToken: string;
  emailFromAddress: string;
  smtpHost: string;
  smtpPort: number | null;
  smtpSecure: boolean | null;
  smtpUser: string;
  smtpPass: string;
  smtpFromAddress: string;
}

export interface PublicRuntimeConfig {
  appUrl: string | null;
  maxUsers: number;
  maxAdminUsers: number;
  mediaRetentionDays: number;
  tapToPayEnabled: boolean;
  bigcapitalEnvDisabled: boolean;
  corsConfigured: boolean;
}

function readTrimmed(env: NodeJS.ProcessEnv, ...names: string[]): string {
  for (const name of names) {
    const raw = env[name];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return "";
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function parseOptionalBoolean(env: NodeJS.ProcessEnv, name: string): boolean | null {
  const raw = readTrimmed(env, name);
  if (!raw) return null;
  const lowered = raw.toLowerCase();
  if (lowered === "true" || lowered === "1" || lowered === "yes") return true;
  if (lowered === "false" || lowered === "0" || lowered === "no") return false;
  console.warn(`[config] Invalid boolean value for ${name} ("${raw}"); ignoring.`);
  return null;
}

function parseBooleanWithDefault(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const parsed = parseOptionalBoolean(env, name);
  return parsed === null ? fallback : parsed;
}

function parseOptionalInt(
  env: NodeJS.ProcessEnv,
  name: string,
  min: number,
  max: number,
): number | null {
  const raw = readTrimmed(env, name);
  if (!raw) return null;
  if (!/^-?\d+$/.test(raw)) {
    console.warn(`[config] Invalid integer value for ${name} ("${raw}"); ignoring.`);
    return null;
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    console.warn(`[config] Out-of-range integer for ${name} (${raw}); expected ${min}..${max}. Ignoring.`);
    return null;
  }
  return n;
}

function parseIntWithDefault(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = parseOptionalInt(env, name, min, max);
  return parsed === null ? fallback : parsed;
}

function parseOptionalFloat(
  env: NodeJS.ProcessEnv,
  name: string,
  min: number,
  max: number,
): number | null {
  const raw = readTrimmed(env, name);
  if (!raw) return null;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    console.warn(`[config] Invalid numeric value for ${name} ("${raw}"); expected ${min}..${max}. Ignoring.`);
    return null;
  }
  return n;
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "*") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseCorsOrigins(env: NodeJS.ProcessEnv, appUrl: string): string[] {
  const raw = readTrimmed(env, "CORS_ALLOWED_ORIGINS");
  if (!raw) return [];
  const seen = new Set<string>();
  const origins: string[] = [];

  const add = (candidate: string) => {
    if (candidate.trim() === "*") {
      console.warn("[config] Ignoring wildcard '*' entry in CORS_ALLOWED_ORIGINS; explicit origins are required.");
      return;
    }
    const normalized = normalizeOrigin(candidate);
    if (!normalized) {
      console.warn(`[config] Ignoring invalid origin in CORS_ALLOWED_ORIGINS ("${candidate}").`);
      return;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      origins.push(normalized);
    }
  };

  for (const part of raw.split(",")) {
    if (part.trim()) add(part);
  }
  if (appUrl) {
    add(appUrl);
  }
  return origins;
}

function parseStripeMode(env: NodeJS.ProcessEnv): ConfiguredStripeMode {
  const raw = readTrimmed(env, "STRIPE_MODE").toLowerCase();
  if (!raw) return "";
  if (raw === "byok" || raw === "connect") return raw;
  console.warn(`[config] Invalid STRIPE_MODE ("${raw}"); expected 'byok' or 'connect'. Ignoring.`);
  return "";
}

function parseAccentColor(env: NodeJS.ProcessEnv): string {
  const raw = readTrimmed(env, "BRAND_ACCENT_COLOR");
  if (!raw) return "";
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw.toLowerCase();
  console.warn(`[config] Invalid BRAND_ACCENT_COLOR ("${raw}"); expected #RRGGBB hex. Ignoring.`);
  return "";
}

function buildRuntimeConfig(env: NodeJS.ProcessEnv): RuntimeConfig {
  const nodeEnv = readTrimmed(env, "NODE_ENV") || "development";
  const appUrl = stripTrailingSlashes(readTrimmed(env, "APP_URL", "PUBLIC_BASE_URL"));

  return {
    nodeEnv,
    isProduction: nodeEnv === "production",
    host: readTrimmed(env, "HOST") || "0.0.0.0",
    port: parseIntWithDefault(env, "PORT", 3000, 1, 65535),
    databasePath: readTrimmed(env, "DATABASE_PATH") || "./data/rikin.db",
    uploadsDir: readTrimmed(env, "UPLOADS_DIR") || "./.data/uploads",
    mobileApkPath: readTrimmed(env, "MOBILE_APK_PATH") || "/data/mobile/rikin-locked.apk",
    appUrl,
    allowAgentBypass: parseBooleanWithDefault(env, "ALLOW_AGENT_BYPASS", false),
    trustProxy: parseBooleanWithDefault(env, "TRUST_PROXY", false),
    corsAllowedOrigins: parseCorsOrigins(env, appUrl),

    companyName: readTrimmed(env, "COMPANY_NAME"),
    companyTagline: readTrimmed(env, "COMPANY_TAGLINE"),
    supportPhone: readTrimmed(env, "SUPPORT_PHONE", "COMPANY_PHONE"),
    supportEmail: readTrimmed(env, "SUPPORT_EMAIL", "COMPANY_EMAIL"),
    defaultTaxRate: parseOptionalFloat(env, "DEFAULT_TAX_RATE", 0, 30),
    creditBeforeTaxDefault: parseOptionalBoolean(env, "CREDIT_BEFORE_TAX_DEFAULT"),
    defaultPaymentTermsDays: parseOptionalInt(env, "DEFAULT_PAYMENT_TERMS_DAYS", 0, 365),
    currencySymbol: readTrimmed(env, "CURRENCY_SYMBOL"),
    brandAccentColor: parseAccentColor(env),
    browserTitleSuffix: readTrimmed(env, "BROWSER_TITLE_SUFFIX"),
    jobPrefix: readTrimmed(env, "JOB_PREFIX", "IDENTIFIER_PREFIX"),
    invoicePrefix: readTrimmed(env, "INVOICE_PREFIX"),
    quotePrefix: readTrimmed(env, "QUOTE_PREFIX"),
    googleReviewUrl: readTrimmed(env, "GOOGLE_REVIEW_URL"),
    shopPreset: readTrimmed(env, "SHOP_PRESET"),

    adminEmail: readTrimmed(env, "ADMIN_EMAIL"),
    adminName: readTrimmed(env, "ADMIN_NAME", "ADMIN_DISPLAY_NAME"),
    adminUsername: readTrimmed(env, "ADMIN_USERNAME"),
    adminPassword: readTrimmed(env, "ADMIN_PASSWORD"),
    adminPin: readTrimmed(env, "ADMIN_PIN"),

    settingsEncryptionKey: readTrimmed(env, "SETTINGS_ENCRYPTION_KEY"),

    maxUsers: parseIntWithDefault(env, "MAX_USERS", 0, 0, 100000),
    maxAdminUsers: parseIntWithDefault(env, "MAX_ADMIN_USERS", 0, 0, 100000),
    mediaRetentionDays: parseIntWithDefault(env, "MEDIA_RETENTION_DAYS", 0, 0, 36500),
    bigcapitalEnabled: parseOptionalBoolean(env, "BIGCAPITAL_ENABLED"),
    tapToPayEnabled: parseBooleanWithDefault(env, "TAP_TO_PAY_ENABLED", true),

    stripeMode: parseStripeMode(env),
    stripeSecretKey: readTrimmed(env, "STRIPE_SECRET_KEY"),
    stripePublishableKey: readTrimmed(env, "STRIPE_PUBLISHABLE_KEY"),
    stripeWebhookSecret: readTrimmed(env, "STRIPE_WEBHOOK_SECRET"),
    stripeCardPmcId: readTrimmed(env, "STRIPE_CARD_PMC_ID"),
    stripeTerminalLocationId: readTrimmed(env, "STRIPE_TERMINAL_LOCATION_ID"),
    platformStripeSecretKey: readTrimmed(env, "RIKIN_STRIPE_SECRET_KEY"),
    platformStripePublishableKey: readTrimmed(env, "RIKIN_STRIPE_PUBLISHABLE_KEY"),
    platformStripeWebhookSecret: readTrimmed(env, "RIKIN_STRIPE_WEBHOOK_SECRET"),

    googleMapsApiKey: readTrimmed(env, "GOOGLE_MAPS_API_KEY", "VITE_GOOGLE_MAPS_API_KEY"),
    geminiApiKey: readTrimmed(env, "GEMINI_API_KEY"),
    aiProviderMode: readTrimmed(env, "AI_PROVIDER_MODE"),
    aiBaseUrl: readTrimmed(env, "AI_BASE_URL"),
    aiApiKey: readTrimmed(env, "AI_API_KEY"),
    aiModel: readTrimmed(env, "AI_MODEL"),
    aiCliCommand: readTrimmed(env, "AI_CLI_COMMAND"),
    disableAiCli: parseBooleanWithDefault(env, "DISABLE_AI_CLI", false),

    webhookUrl: readTrimmed(env, "WEBHOOK_URL"),
    smsWebhookUrl: readTrimmed(env, "SMS_WEBHOOK_URL"),
    smsWebhookToken: readTrimmed(env, "SMS_WEBHOOK_TOKEN"),
    smsFromNumber: readTrimmed(env, "SMS_FROM_NUMBER"),
    emailWebhookUrl: readTrimmed(env, "EMAIL_WEBHOOK_URL"),
    emailWebhookToken: readTrimmed(env, "EMAIL_WEBHOOK_TOKEN"),
    emailFromAddress: readTrimmed(env, "EMAIL_FROM_ADDRESS"),
    smtpHost: readTrimmed(env, "SMTP_HOST"),
    smtpPort: parseOptionalInt(env, "SMTP_PORT", 1, 65535),
    smtpSecure: parseOptionalBoolean(env, "SMTP_SECURE"),
    smtpUser: readTrimmed(env, "SMTP_USER"),
    smtpPass: readTrimmed(env, "SMTP_PASS"),
    smtpFromAddress: readTrimmed(env, "SMTP_FROM_ADDRESS"),
  };
}

let cachedConfig: RuntimeConfig | null = null;
let retentionNoteLogged = false;

export function getRuntimeConfig(): RuntimeConfig {
  if (!cachedConfig) {
    cachedConfig = buildRuntimeConfig(process.env);
    if (!retentionNoteLogged && cachedConfig.mediaRetentionDays > 0) {
      retentionNoteLogged = true;
      console.info(
        `[config] MEDIA_RETENTION_DAYS=${cachedConfig.mediaRetentionDays} configured. Automatic media purge is not enabled in this build; retention is recorded for operational awareness only.`,
      );
    }
  }
  return cachedConfig;
}

/**
 * Returns strictly non-secret runtime operational settings safe for authenticated clients.
 * Never include API keys, webhook secrets, passwords, hashes, encryption keys, or tokens here.
 */
export function getPublicRuntimeConfig(): PublicRuntimeConfig {
  const cfg = getRuntimeConfig();
  return {
    appUrl: cfg.appUrl || null,
    maxUsers: cfg.maxUsers,
    maxAdminUsers: cfg.maxAdminUsers,
    mediaRetentionDays: cfg.mediaRetentionDays,
    tapToPayEnabled: cfg.tapToPayEnabled,
    bigcapitalEnvDisabled: cfg.bigcapitalEnabled === false,
    corsConfigured: cfg.corsAllowedOrigins.length > 0,
  };
}

/**
 * Test-only helper to clear the cached runtime config after mutating `process.env`.
 */
export function resetRuntimeConfigCacheForTests(): void {
  cachedConfig = null;
  retentionNoteLogged = false;
}
