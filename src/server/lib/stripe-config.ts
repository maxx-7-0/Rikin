import Stripe from "stripe";
import { getEncryptedAppSetting, hasEncryptedAppSetting } from "../fsm-auth-webhooks.js";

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

export async function getStripeClient(): Promise<Stripe | null> {
  const key = await getStripeSecretKey();
  if (!key) return null;
  return new Stripe(key);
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
  const hasSavedStripeKey = await hasEncryptedAppSetting("stripe_secret_key");
  const hasEnvStripeKey = Boolean((process.env.STRIPE_SECRET_KEY || "").trim());
  const hasSavedPublishableKey = await hasEncryptedAppSetting("stripe_publishable_key");
  const hasEnvPublishableKey = Boolean((process.env.STRIPE_PUBLISHABLE_KEY || "").trim());
  const hasSavedWebhookSecret = await hasEncryptedAppSetting("stripe_webhook_secret");
  const hasEnvWebhookSecret = Boolean((process.env.STRIPE_WEBHOOK_SECRET || "").trim());
  const publishableKey = await getStripePublishableKey();

  return {
    stripeConfigured: hasSavedStripeKey || hasEnvStripeKey,
    hasSavedStripeKey,
    hasEnvStripeKey,
    publishableKeyConfigured: hasSavedPublishableKey || hasEnvPublishableKey,
    hasSavedPublishableKey,
    hasEnvPublishableKey,
    stripePublishableKeyPreview: publishableKey
      ? `${publishableKey.slice(0, 12)}••••${publishableKey.slice(-4)}`
      : "",
    webhookSecretConfigured: hasSavedWebhookSecret || hasEnvWebhookSecret,
    hasSavedWebhookSecret,
    hasEnvWebhookSecret,
  };
}
