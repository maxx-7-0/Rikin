import { get, getRawDatabase, run } from "../db.js";
import { getRuntimeConfig } from "../config.js";
import { setEncryptedAppSetting } from "../fsm-auth-webhooks.js";

const SHOP_PROFILE_KEYS_SQL = `'company_name','company_tagline','support_phone','support_email','default_tax_rate','credit_before_tax_default','default_payment_terms_days','currency_symbol','brand_accent_color','browser_title_suffix','stripe_mode','stripe_connect_account_id','stripe_terminal_location_id','stripe_secret_key','stripe_publishable_key'`;

let provisionedDbRef: unknown = null;
let provisioningPromise: Promise<boolean> | null = null;

async function upsertPlainAppSetting(key: string, value: string): Promise<void> {
  const clean = value.trim();
  if (!clean) return;
  await run(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [key, clean],
  );
}

async function upsertMetaSetting(key: string, value: string): Promise<void> {
  const clean = value.trim();
  if (!clean) return;
  await run(
    `INSERT INTO _meta (key, value)
     VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, clean],
  );
}

/**
 * Checks whether the database already has a provisioned shop profile or user rows.
 * Must be called BEFORE `ensureAuthRbacSchema()` seeds the default admin user.
 */
export async function detectFreshDatabaseForProvisioning(): Promise<boolean> {
  const settingsTable = await get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'",
  );
  if (settingsTable) {
    const profileRow = await get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM app_settings
       WHERE key IN (${SHOP_PROFILE_KEYS_SQL})
         AND trim(value) != ''`,
    );
    if ((profileRow?.n ?? 0) > 0) return false;
  }

  const usersTable = await get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'",
  );
  if (usersTable) {
    const userCount = await get<{ n: number }>("SELECT COUNT(*) AS n FROM users");
    if ((userCount?.n ?? 0) > 0) return false;
  }

  return true;
}

/**
 * Runs idempotent, one-time first-boot provisioning from environment variables.
 * - On existing populated databases (e.g. Service Elite), skips completely and modifies zero rows.
 * - On genuinely fresh databases, writes non-secret settings and passes ALL credentials
 *   through `setEncryptedAppSetting` (AES-256-GCM) so no plaintext secrets hit SQLite.
 */
export async function ensureFirstBootProvisioning(wasFreshBeforeAuthSeed: boolean): Promise<boolean> {
  const currentDb = getRawDatabase();
  if (provisionedDbRef === currentDb) return false;
  if (provisioningPromise) return provisioningPromise;

  provisioningPromise = (async () => {
    const cfg = getRuntimeConfig();

    if (!wasFreshBeforeAuthSeed) {
      console.info("[config] Existing database detected; skipping first-boot seed.");
      provisionedDbRef = currentDb;
      provisioningPromise = null;
      return false;
    }

    const hasAnySeedValue = Boolean(
      cfg.companyName ||
        cfg.companyTagline ||
        cfg.supportPhone ||
        cfg.supportEmail ||
        cfg.defaultTaxRate !== null ||
        cfg.creditBeforeTaxDefault !== null ||
        cfg.defaultPaymentTermsDays !== null ||
        cfg.currencySymbol ||
        cfg.brandAccentColor ||
        cfg.browserTitleSuffix ||
        cfg.jobPrefix ||
        cfg.invoicePrefix ||
        cfg.quotePrefix ||
        cfg.googleReviewUrl ||
        cfg.stripeMode ||
        cfg.stripeSecretKey ||
        cfg.stripePublishableKey ||
        cfg.stripeWebhookSecret ||
        cfg.stripeTerminalLocationId ||
        cfg.googleMapsApiKey ||
        cfg.aiProviderMode ||
        cfg.aiBaseUrl ||
        cfg.aiApiKey ||
        cfg.aiModel ||
        cfg.aiCliCommand ||
        cfg.webhookUrl ||
        cfg.smsWebhookUrl ||
        cfg.smsWebhookToken ||
        cfg.smsFromNumber ||
        cfg.emailWebhookUrl ||
        cfg.emailWebhookToken ||
        cfg.emailFromAddress ||
        cfg.smtpHost ||
        cfg.smtpPort !== null ||
        cfg.smtpSecure !== null ||
        cfg.smtpUser ||
        cfg.smtpPass ||
        cfg.smtpFromAddress ||
        cfg.shopPreset,
    );

    if (!hasAnySeedValue) {
      provisionedDbRef = currentDb;
      provisioningPromise = null;
      return false;
    }

    if (cfg.shopPreset) {
      console.info(
        `[config] SHOP_PRESET="${cfg.shopPreset}" requested, but no built-in preset packs exist in this build; skipping cleanly.`,
      );
    }

    // 1. Non-secret company identity & billing defaults
    if (cfg.companyName) await upsertPlainAppSetting("company_name", cfg.companyName);
    if (cfg.companyTagline) await upsertPlainAppSetting("company_tagline", cfg.companyTagline);
    if (cfg.supportPhone) await upsertPlainAppSetting("support_phone", cfg.supportPhone);
    if (cfg.supportEmail) await upsertPlainAppSetting("support_email", cfg.supportEmail);
    if (cfg.defaultTaxRate !== null) {
      await upsertPlainAppSetting("default_tax_rate", String(cfg.defaultTaxRate));
    }
    if (cfg.creditBeforeTaxDefault !== null) {
      await upsertPlainAppSetting(
        "credit_before_tax_default",
        cfg.creditBeforeTaxDefault ? "true" : "false",
      );
    }
    if (cfg.defaultPaymentTermsDays !== null) {
      await upsertPlainAppSetting("default_payment_terms_days", String(cfg.defaultPaymentTermsDays));
    }
    if (cfg.currencySymbol) await upsertPlainAppSetting("currency_symbol", cfg.currencySymbol);
    if (cfg.brandAccentColor) await upsertPlainAppSetting("brand_accent_color", cfg.brandAccentColor);
    if (cfg.browserTitleSuffix) {
      await upsertPlainAppSetting("browser_title_suffix", cfg.browserTitleSuffix);
    }

    // 2. Document numbering prefixes
    if (cfg.jobPrefix) await upsertMetaSetting("identifier_prefix", cfg.jobPrefix.toUpperCase());
    if (cfg.invoicePrefix) await upsertMetaSetting("invoice_prefix", cfg.invoicePrefix.toUpperCase());
    if (cfg.quotePrefix) await upsertMetaSetting("quote_prefix", cfg.quotePrefix.toUpperCase());

    // 3. Google Review URL (stored in review_settings table when present)
    if (cfg.googleReviewUrl) {
      const reviewTable = await get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'review_settings'",
      );
      if (reviewTable) {
        const existing = await get<{ id: number }>("SELECT id FROM review_settings WHERE id = 1");
        if (existing) {
          await run(
            "UPDATE review_settings SET google_review_url = ?, updated_at = datetime('now') WHERE id = 1",
            [cfg.googleReviewUrl],
          );
        } else {
          await run(
            "INSERT OR IGNORE INTO review_settings (id, google_review_url, updated_at) VALUES (1, ?, datetime('now'))",
            [cfg.googleReviewUrl],
          );
        }
      }
    }

    // 4. Stripe first-boot defaults (BYOK keys strictly encrypted at rest!)
    if (cfg.stripeMode) {
      await upsertPlainAppSetting("stripe_mode", cfg.stripeMode);
    } else if (cfg.stripeSecretKey) {
      await upsertPlainAppSetting("stripe_mode", "byok");
    }
    if (cfg.stripeTerminalLocationId) {
      await upsertPlainAppSetting("stripe_terminal_location_id", cfg.stripeTerminalLocationId);
    }
    if (cfg.stripeSecretKey) {
      await setEncryptedAppSetting("stripe_secret_key", cfg.stripeSecretKey);
    }
    if (cfg.stripePublishableKey) {
      await setEncryptedAppSetting("stripe_publishable_key", cfg.stripePublishableKey);
    }
    if (cfg.stripeWebhookSecret) {
      await setEncryptedAppSetting("stripe_webhook_secret", cfg.stripeWebhookSecret);
    }

    // 5. Maps & AI first-boot defaults (API key encrypted at rest)
    if (cfg.googleMapsApiKey) {
      await setEncryptedAppSetting("google_maps_api_key", cfg.googleMapsApiKey);
    }
    if (cfg.aiProviderMode) await upsertPlainAppSetting("ai_provider_mode", cfg.aiProviderMode);
    if (cfg.aiBaseUrl) await upsertPlainAppSetting("ai_base_url", cfg.aiBaseUrl);
    if (cfg.aiModel) await upsertPlainAppSetting("ai_model", cfg.aiModel);
    if (cfg.aiCliCommand) await upsertPlainAppSetting("ai_cli_command", cfg.aiCliCommand);
    if (cfg.aiApiKey) {
      await setEncryptedAppSetting("ai_api_key", cfg.aiApiKey);
    }

    // 6. Comms / webhooks / SMTP first-boot defaults (URLs, tokens, SMTP pass encrypted at rest)
    if (cfg.webhookUrl) {
      await setEncryptedAppSetting("webhook_url", cfg.webhookUrl);
    }
    if (cfg.smsWebhookUrl) {
      await setEncryptedAppSetting("sms_webhook_url", cfg.smsWebhookUrl);
    }
    if (cfg.smsWebhookToken) {
      await setEncryptedAppSetting("sms_webhook_token", cfg.smsWebhookToken);
    }
    if (cfg.smsFromNumber) await upsertPlainAppSetting("sms_from_number", cfg.smsFromNumber);
    if (cfg.emailWebhookUrl) {
      await setEncryptedAppSetting("email_webhook_url", cfg.emailWebhookUrl);
    }
    if (cfg.emailWebhookToken) {
      await setEncryptedAppSetting("email_webhook_token", cfg.emailWebhookToken);
    }
    if (cfg.emailFromAddress) {
      await upsertPlainAppSetting("email_from_address", cfg.emailFromAddress);
    }
    if (cfg.smtpHost) {
      await upsertPlainAppSetting("smtp_host", cfg.smtpHost);
      await upsertPlainAppSetting("email_enabled", "true");
    }
    if (cfg.smtpPort !== null) {
      await upsertPlainAppSetting("smtp_port", String(cfg.smtpPort));
    }
    if (cfg.smtpSecure !== null) {
      await upsertPlainAppSetting("smtp_secure", cfg.smtpSecure ? "true" : "false");
    }
    if (cfg.smtpUser) await upsertPlainAppSetting("smtp_user", cfg.smtpUser);
    if (cfg.smtpFromAddress) {
      await upsertPlainAppSetting("email_from_address", cfg.smtpFromAddress);
    }
    if (cfg.smtpPass) {
      await setEncryptedAppSetting("smtp_pass_encrypted", cfg.smtpPass);
    }

    console.info("[config] First-boot provisioning applied to fresh database.");
    provisionedDbRef = currentDb;
    provisioningPromise = null;
    return true;
  })().catch((err) => {
    provisioningPromise = null;
    console.error("[config] First-boot provisioning error:", err);
    return false;
  });

  return provisioningPromise;
}

/**
 * Test-only hook to reset first-boot guard between isolated SQLite database instances.
 */
export function resetFirstBootProvisionStateForTests(): void {
  provisionedDbRef = null;
  provisioningPromise = null;
}
