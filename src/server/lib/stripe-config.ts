import Stripe from "stripe";
import { get, run } from "../db.js";
import {
  deleteAppSetting,
  getEncryptedAppSetting,
  getEncryptedSettingStatus,
  hasEncryptedAppSetting,
} from "../fsm-auth-webhooks.js";
import {
  isValidFirstBootStripePublishableKey,
  isValidFirstBootStripeSecretKey,
  isValidFirstBootStripeWebhookSecret,
} from "./first-boot-provision.js";

export type StripeMode = "byok" | "connect" | "unconfigured";

export interface StripeConnectSettings {
  storedMode: StripeMode | "";
  connectAccountId: string | null;
  connectDetailsSubmitted: boolean;
  connectChargesEnabled: boolean;
  terminalLocationId: string | null;
}

export interface StripeClientContext {
  stripe: Stripe | null;
  stripeAccount: string | undefined;
  requestOptions: Stripe.RequestOptions | undefined;
  mode: StripeMode;
  publishableKey: string;
  terminalLocationId: string | null;
  connectAccountId: string | null;
  connectDetailsSubmitted: boolean;
  connectChargesEnabled: boolean;
}

type StripeClientFactory = (secretKey: string) => Stripe;

let stripeClientFactory: StripeClientFactory = (secretKey: string) => new Stripe(secretKey);

/**
 * Test-only hook allowing automated tests to inspect exact Stripe SDK calls & `{ stripeAccount }` options.
 */
export function setStripeClientFactoryForTests(factory: StripeClientFactory | null): void {
  stripeClientFactory = factory || ((secretKey: string) => new Stripe(secretKey));
}

async function getPlainAppSetting(key: string): Promise<string> {
  const row = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", [key]);
  return (row?.value || "").trim();
}

async function setPlainAppSetting(key: string, value: string | null | undefined): Promise<void> {
  const clean = (value || "").trim();
  if (!clean) {
    await run("DELETE FROM app_settings WHERE key = ?", [key]);
    return;
  }
  await run(
    "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    [key, clean],
  );
}

// ── Existing BYOK Credential Helpers (preserved intact) ───────────────

export async function getStripeSecretKey(): Promise<string> {
  const saved = await getEncryptedAppSetting("stripe_secret_key");
  if (saved) return saved;
  return (process.env.STRIPE_SECRET_KEY || "").trim();
}

export async function getStripePublishableKey(): Promise<string> {
  const saved = await getEncryptedAppSetting("stripe_publishable_key");
  if (saved) return saved;
  return (process.env.STRIPE_PUBLISHABLE_KEY || "").trim();
}

export async function getStripeWebhookSecret(): Promise<string> {
  const saved = await getEncryptedAppSetting("stripe_webhook_secret");
  if (saved) return saved;
  return (process.env.STRIPE_WEBHOOK_SECRET || "").trim();
}

// ── Platform Stripe Connect Credential Helpers (env-only) ─────────────

export function getPlatformStripeSecretKey(): string {
  return (process.env.RIKIN_STRIPE_SECRET_KEY || "").trim();
}

export function getPlatformStripePublishableKey(): string {
  return (process.env.RIKIN_STRIPE_PUBLISHABLE_KEY || "").trim();
}

export function getPlatformStripeWebhookSecret(): string {
  return (process.env.RIKIN_STRIPE_WEBHOOK_SECRET || "").trim();
}

export function getPlatformStripeClient(): Stripe | null {
  const key = getPlatformStripeSecretKey();
  if (!key) return null;
  return stripeClientFactory(key);
}

// ── Additive Connect & Terminal Settings Helpers ──────────────────────

export async function getStripeConnectSettings(): Promise<StripeConnectSettings> {
  const [rawMode, rawAccountId, rawDetails, rawCharges, rawLocationId] = await Promise.all([
    getPlainAppSetting("stripe_mode"),
    getPlainAppSetting("stripe_connect_account_id"),
    getPlainAppSetting("stripe_connect_details_submitted"),
    getPlainAppSetting("stripe_connect_charges_enabled"),
    getPlainAppSetting("stripe_terminal_location_id"),
  ]);

  const storedMode: StripeMode | "" =
    rawMode === "byok" || rawMode === "connect" || rawMode === "unconfigured" ? rawMode : "";

  return {
    storedMode,
    connectAccountId: rawAccountId || null,
    connectDetailsSubmitted: rawDetails === "true" || rawDetails === "1",
    connectChargesEnabled: rawCharges === "true" || rawCharges === "1",
    terminalLocationId: rawLocationId || null,
  };
}

export async function setStripeMode(mode: StripeMode): Promise<void> {
  await setPlainAppSetting("stripe_mode", mode);
}

export async function saveStripeConnectAccount(params: {
  accountId: string;
  detailsSubmitted?: boolean;
  chargesEnabled?: boolean;
}): Promise<void> {
  await setPlainAppSetting("stripe_connect_account_id", params.accountId);
  if (params.detailsSubmitted !== undefined) {
    await setPlainAppSetting("stripe_connect_details_submitted", params.detailsSubmitted ? "true" : "false");
  }
  if (params.chargesEnabled !== undefined) {
    await setPlainAppSetting("stripe_connect_charges_enabled", params.chargesEnabled ? "true" : "false");
  }
}

export async function updateStripeConnectStatus(params: {
  detailsSubmitted: boolean;
  chargesEnabled: boolean;
}): Promise<void> {
  await Promise.all([
    setPlainAppSetting("stripe_connect_details_submitted", params.detailsSubmitted ? "true" : "false"),
    setPlainAppSetting("stripe_connect_charges_enabled", params.chargesEnabled ? "true" : "false"),
  ]);
}

export async function clearStripeConnectSettings(): Promise<StripeMode> {
  await Promise.all([
    deleteAppSetting("stripe_connect_account_id"),
    deleteAppSetting("stripe_connect_details_submitted"),
    deleteAppSetting("stripe_connect_charges_enabled"),
  ]);
  // Confirmed fallback behavior: if manual BYOK keys are still present, automatically fall back to 'byok'.
  const hasByok = Boolean(await getStripeSecretKey());
  const nextMode: StripeMode = hasByok ? "byok" : "unconfigured";
  await setPlainAppSetting("stripe_mode", nextMode);
  return nextMode;
}

export async function setStripeTerminalLocationId(locationId: string | null): Promise<void> {
  await setPlainAppSetting("stripe_terminal_location_id", locationId);
}

/**
 * Resolves the effective Stripe mode while strictly preserving backward compatibility:
 * - Pre-existing BYOK keys (DB or env) stay in 'byok' automatically unless an Admin
 *   explicitly saved stripe_mode = 'connect' with a connected account ID.
 */
export async function resolveEffectiveStripeMode(): Promise<StripeMode> {
  const [settings, byokSecret] = await Promise.all([
    getStripeConnectSettings(),
    getStripeSecretKey(),
  ]);
  const hasByokKey = Boolean(byokSecret);

  if (settings.storedMode === "connect" && settings.connectAccountId) {
    return "connect";
  }
  if (settings.storedMode === "byok" && hasByokKey) {
    return "byok";
  }
  if (hasByokKey) {
    return "byok";
  }
  if (settings.connectAccountId) {
    return "connect";
  }
  return "unconfigured";
}

/**
 * Single server helper routing ALL Stripe SDK calls (Card, Scan QR, Customer Portal,
 * status checks, cancellations, and Terminal):
 * - Connect mode (`stripe_mode === 'connect'` + `stripe_connect_account_id` set):
 *   returns platform Stripe client + `{ stripeAccount }`.
 * - BYOK mode (default whenever manual keys exist):
 *   returns shop BYOK Stripe client + `stripeAccount: undefined`.
 */
export async function getStripeClientContext(
  _shop?: {
    stripe_mode?: StripeMode;
    stripe_connect_account_id?: string | null;
    stripe_terminal_location_id?: string | null;
  },
): Promise<StripeClientContext> {
  const [settings, byokSecret, byokPublishable] = await Promise.all([
    getStripeConnectSettings(),
    getStripeSecretKey(),
    getStripePublishableKey(),
  ]);

  const effectiveMode = await resolveEffectiveStripeMode();
  const mode: StripeMode = _shop?.stripe_mode || effectiveMode;
  const connectAccountId =
    _shop?.stripe_connect_account_id !== undefined
      ? _shop.stripe_connect_account_id
      : settings.connectAccountId;
  const terminalLocationId =
    _shop?.stripe_terminal_location_id !== undefined
      ? _shop.stripe_terminal_location_id
      : settings.terminalLocationId;

  if (mode === "connect" && connectAccountId) {
    const platformClient = getPlatformStripeClient();
    const requestOptions: Stripe.RequestOptions = { stripeAccount: connectAccountId };
    return {
      stripe: platformClient,
      stripeAccount: connectAccountId,
      requestOptions,
      mode: "connect",
      publishableKey: getPlatformStripePublishableKey(),
      terminalLocationId,
      connectAccountId,
      connectDetailsSubmitted: settings.connectDetailsSubmitted,
      connectChargesEnabled: settings.connectChargesEnabled,
    };
  }

  if (byokSecret) {
    return {
      stripe: stripeClientFactory(byokSecret),
      stripeAccount: undefined,
      requestOptions: undefined,
      mode: "byok",
      publishableKey: byokPublishable,
      terminalLocationId,
      connectAccountId,
      connectDetailsSubmitted: settings.connectDetailsSubmitted,
      connectChargesEnabled: settings.connectChargesEnabled,
    };
  }

  return {
    stripe: null,
    stripeAccount: undefined,
    requestOptions: undefined,
    mode: "unconfigured",
    publishableKey: "",
    terminalLocationId,
    connectAccountId,
    connectDetailsSubmitted: settings.connectDetailsSubmitted,
    connectChargesEnabled: settings.connectChargesEnabled,
  };
}

/**
 * Legacy convenience helper kept for backward compatibility.
 * Prefer `getStripeClientContext()` so Connect `{ stripeAccount }` options are passed automatically.
 */
export async function getStripeClient(): Promise<Stripe | null> {
  const ctx = await getStripeClientContext();
  return ctx.stripe;
}

export function resolveStripeCurrency(symbol?: string): string {
  const s = (symbol || "$").trim();
  if (s === "€") return "eur";
  if (s === "£") return "gbp";
  if (s === "¥") return "jpy";
  if (s === "CA$" || s === "C$") return "cad";
  if (s === "A$") return "aud";
  return "usd";
}

export function resolveSafeAppOrigin(c: { req: { header: (name: string) => string | undefined; url: string } }): string {
  const envOrigin = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
  const forwardedProto = (c.req.header("x-forwarded-proto") || "").split(",")[0]?.trim();
  const forwardedHost = (c.req.header("x-forwarded-host") || c.req.header("host") || "").split(",")[0]?.trim();
  if (forwardedHost && /^[A-Za-z0-9.:-]+$/.test(forwardedHost)) {
    const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : "https";
    return `${proto}://${forwardedHost}`;
  }
  try {
    const parsed = new URL(c.req.url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Fall back below
  }
  if (envOrigin && /^https?:\/\//i.test(envOrigin)) return envOrigin;
  return "http://localhost:3000";
}

export async function getPaymentSettingsSummary() {
  const envStripeKey = (process.env.STRIPE_SECRET_KEY || "").trim();
  const envPublishableKey = (process.env.STRIPE_PUBLISHABLE_KEY || "").trim();
  const envWebhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || "").trim();

  const [
    stripeKeyStatus,
    publishableKeyStatus,
    webhookSecretStatus,
    byokPublishableKey,
    connectSettings,
    ctx,
  ] = await Promise.all([
    getEncryptedSettingStatus("stripe_secret_key", {
      validator: isValidFirstBootStripeSecretKey,
      envValue: envStripeKey,
    }),
    getEncryptedSettingStatus("stripe_publishable_key", {
      validator: isValidFirstBootStripePublishableKey,
      envValue: envPublishableKey,
    }),
    getEncryptedSettingStatus("stripe_webhook_secret", {
      validator: isValidFirstBootStripeWebhookSecret,
      envValue: envWebhookSecret,
    }),
    getStripePublishableKey(),
    getStripeConnectSettings(),
    getStripeClientContext(),
  ]);

  const hasSavedStripeKey = stripeKeyStatus.isValid;
  const hasSavedPublishableKey = publishableKeyStatus.isValid;
  const hasSavedWebhookSecret = webhookSecretStatus.isValid;

  const hasEnvStripeKey = envStripeKey.length > 0;
  const hasEnvPublishableKey = envPublishableKey.length > 0;
  const hasEnvWebhookSecret = envWebhookSecret.length > 0;

  const byokConfigured = hasSavedStripeKey || stripeKeyStatus.envValid;
  const platformConnectConfigured = Boolean(getPlatformStripeSecretKey());
  const platformPublishableConfigured = Boolean(getPlatformStripePublishableKey());
  const platformWebhookConfigured = Boolean(getPlatformStripeWebhookSecret());
  const activePublishableKey = ctx.publishableKey || byokPublishableKey;

  return {
    // Additive Connect & Terminal fields
    stripe_mode: ctx.mode,
    stripe_connect_account_id: connectSettings.connectAccountId,
    stripe_connect_details_submitted: connectSettings.connectDetailsSubmitted,
    stripe_connect_charges_enabled: connectSettings.connectChargesEnabled,
    stripe_terminal_location_id: connectSettings.terminalLocationId,
    platformConnectConfigured,
    platformPublishableConfigured,
    platformWebhookConfigured,
    byokConfigured,
    // Existing summary fields (strictly preserved for backward compatibility)
    stripeConfigured:
      ctx.mode === "connect"
        ? Boolean(connectSettings.connectAccountId && platformConnectConfigured)
        : byokConfigured,
    hasSavedStripeKey,
    hasEnvStripeKey,
    publishableKeyConfigured:
      ctx.mode === "connect"
        ? platformPublishableConfigured
        : hasSavedPublishableKey || publishableKeyStatus.envValid,
    hasSavedPublishableKey,
    hasEnvPublishableKey,
    stripePublishableKeyPreview: activePublishableKey
      ? `${activePublishableKey.slice(0, 12)}••••${activePublishableKey.slice(-4)}`
      : "",
    webhookSecretConfigured:
      ctx.mode === "connect"
        ? platformWebhookConfigured || hasSavedWebhookSecret || webhookSecretStatus.envValid
        : hasSavedWebhookSecret || webhookSecretStatus.envValid,
    hasSavedWebhookSecret,
    hasEnvWebhookSecret,
    // Additive structured vault diagnostics
    stripe_secret_key_vault_status: stripeKeyStatus.vaultStatus,
    stripe_publishable_key_vault_status: publishableKeyStatus.vaultStatus,
    stripe_webhook_secret_vault_status: webhookSecretStatus.vaultStatus,
    vault_status: {
      stripe_secret_key: stripeKeyStatus.vaultStatus,
      stripe_publishable_key: publishableKeyStatus.vaultStatus,
      stripe_webhook_secret: webhookSecretStatus.vaultStatus,
    },
    vault_env_fallback: {
      stripe_secret_key: stripeKeyStatus.hasEnvFallback && stripeKeyStatus.envValid,
      stripe_publishable_key: publishableKeyStatus.hasEnvFallback && publishableKeyStatus.envValid,
      stripe_webhook_secret: webhookSecretStatus.hasEnvFallback && webhookSecretStatus.envValid,
    },
  };
}
