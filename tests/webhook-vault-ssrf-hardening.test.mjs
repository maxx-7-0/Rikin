import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENV_KEYS = [
  "DATABASE_PATH",
  "UPLOADS_DIR",
  "NODE_ENV",
  "SETTINGS_ENCRYPTION_KEY",
  "ALLOW_INTERNAL_WEBHOOK_HOSTS",
  "WEBHOOK_URL",
  "WEBHOOK_SIGNING_SECRET",
  "SMS_WEBHOOK_URL",
  "SMS_WEBHOOK_TOKEN",
  "EMAIL_WEBHOOK_URL",
  "EMAIL_WEBHOOK_TOKEN",
  "STRIPE_MODE",
  "STRIPE_SECRET_KEY",
  "STRIPE_PUBLISHABLE_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "GOOGLE_MAPS_API_KEY",
  "AI_API_KEY",
  "AI_BASE_URL",
  "AI_MODEL",
  "AI_PROVIDER_MODE",
  "AI_CLI_COMMAND",
  "COMPANY_NAME",
  "ADMIN_EMAIL",
  "ADMIN_PASSWORD",
  "ADMIN_PIN",
];

function snapshotEnv() {
  const snap = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap) {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

async function loginAndVerifyPin(app, username = "owner", password = "StrongOwnerPassword!2026", pin = "9876") {
  const loginRes = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(loginRes.status, 200, `Admin login failed (${loginRes.status})`);
  const loginData = await loginRes.json();
  const token = loginData.token;
  assert.ok(token, "Expected auth token");

  const pinRes = await app.request("/api/auth/verify-admin-pin", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "X-Requested-With": "Rikin",
    },
    body: JSON.stringify({ pin }),
  });
  assert.equal(pinRes.status, 200, `Admin PIN verify failed (${pinRes.status})`);
  return token;
}

test("Webhook hardening: SSRF blocks, metadata blocks, IPv4-mapped IPv6, prod HTTPS, DNS lookup, and managed relay escape hatch", async () => {
  const savedEnv = snapshotEnv();
  try {
    const {
      validateWebhookUrl,
      resolveAndValidateWebhookUrl,
      isCloudMetadataHostOrIp,
    } = await import("../src/server/fsm-auth-webhooks.ts");

    delete process.env.ALLOW_INTERNAL_WEBHOOK_HOSTS;
    process.env.NODE_ENV = "test";

    // Single-label Docker Compose hosts blocked by default
    for (const url of [
      "http://bigcapital-proxy:3001/hook",
      "https://rikin/api/webhooks/stripe",
      "http://postgres:5432/notify",
    ]) {
      const check = validateWebhookUrl(url);
      assert.equal(check.valid, false, `Expected single-label host to be blocked: ${url}`);
    }

    // IPv4-mapped IPv6 addresses (dotted and hex normalized) blocked
    for (const url of [
      "http://[::ffff:127.0.0.1]/hook",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[::ffff:7f00:1]/hook",
      "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
      "http://[::ffff:6464:64c8]/latest/meta-data/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://100.100.100.200/latest/meta-data/",
    ]) {
      const check = validateWebhookUrl(url);
      assert.equal(check.valid, false, `Expected IPv6/metadata address to be blocked: ${url}`);
    }

    // Cloud metadata hostnames & IPs blocked EVEN WHEN ALLOW_INTERNAL_WEBHOOK_HOSTS=true and isManagedEnvRelay=true
    process.env.ALLOW_INTERNAL_WEBHOOK_HOSTS = "true";
    process.env.NODE_ENV = "production";
    for (const url of [
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata/computeMetadata/v1/",
      "https://metadata.google.internal/computeMetadata/v1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://100.100.100.200/latest/meta-data/",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
    ]) {
      const checkUser = validateWebhookUrl(url);
      const checkManaged = validateWebhookUrl(url, { isManagedEnvRelay: true });
      assert.equal(checkUser.valid, false, `User webhook must block metadata ${url}`);
      assert.equal(checkManaged.valid, false, `Managed relay must STILL block metadata ${url}`);
    }
    assert.equal(isCloudMetadataHostOrIp("metadata.google.internal"), true);
    assert.equal(isCloudMetadataHostOrIp("metadata"), true);
    assert.equal(isCloudMetadataHostOrIp("fd00:ec2::254"), true);
    assert.equal(isCloudMetadataHostOrIp("100.100.100.200"), true);

    // Managed env relay exempt from prod HTTPS & internal host when ALLOW_INTERNAL_WEBHOOK_HOSTS=true
    const managedInternal = validateWebhookUrl("http://internal-comms-relay:8080/send", {
      isManagedEnvRelay: true,
    });
    assert.equal(managedInternal.valid, true, "Managed env relay should allow internal HTTP host with escape hatch");

    // Production HTTPS enforcement on user webhooks (even when ALLOW_INTERNAL_WEBHOOK_HOSTS=true)
    const prodHttpUser = validateWebhookUrl("http://hooks.example.com/events");
    assert.equal(prodHttpUser.valid, false, "Production must reject http:// for user webhooks");
    assert.match(prodHttpUser.reason || "", /https:\/\//i);

    const prodHttpsUser = validateWebhookUrl("https://hooks.example.com/events");
    assert.equal(prodHttpsUser.valid, true, "Production must allow https:// public host");

    // Async DNS resolution blocks private / loopback / metadata resolved IPs
    delete process.env.ALLOW_INTERNAL_WEBHOOK_HOSTS;
    const dnsLoopback = await resolveAndValidateWebhookUrl("https://rebind.example.com/hook", {
      dnsLookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    assert.equal(dnsLoopback.valid, false, "DNS resolving to 127.0.0.1 must be blocked");

    const dnsMetaV6 = await resolveAndValidateWebhookUrl("https://rebind-meta.example.com/hook", {
      dnsLookupFn: async () => [{ address: "::ffff:169.254.169.254", family: 6 }],
    });
    assert.equal(dnsMetaV6.valid, false, "DNS resolving to ::ffff:169.254.169.254 must be blocked");

    const dnsPublic = await resolveAndValidateWebhookUrl("https://hooks.example.com/hook", {
      dnsLookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    assert.equal(dnsPublic.valid, true, "DNS resolving to public IP must pass");
  } finally {
    restoreEnv(savedEnv);
  }
});

test("First-boot placeholder rejection, vault status precedence, HMAC signing, retries, pruning, reviews keys, and /api/settings/webhooks/test", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-webhook-hardening-"));
  const savedEnv = snapshotEnv();
  const originalFetch = globalThis.fetch;

  const { closeLocalDatabase, get, query, run } = await import("../src/server/db.ts");
  const { resetRuntimeConfigCacheForTests } = await import("../src/server/config.ts");
  const {
    ensureFirstBootProvisioning,
    resetFirstBootProvisionStateForTests,
  } = await import("../src/server/lib/first-boot-provision.ts");
  const {
    auditEncryptedVaultRowsOnce,
    computeWebhookSignature,
    emitWebhookEvent,
    getEncryptedSettingStatus,
    resetVaultCacheForTests,
    setEncryptedAppSetting,
    validateWebhookUrl,
  } = await import("../src/server/fsm-auth-webhooks.ts");
  const { isEmailDeliveryConfigured, isSmsProviderConfigured } = await import("../src/server/routes/reviews.ts");

  try {
    // ── 1. First-boot placeholder rejection ──────────────────────────────────
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.DATABASE_PATH = join(dir, "placeholder-test.sqlite");
    process.env.UPLOADS_DIR = join(dir, "uploads");
    process.env.NODE_ENV = "test";
    process.env.SETTINGS_ENCRYPTION_KEY = "test-vault-key-primary-000000000001";
    process.env.COMPANY_NAME = "Webhook Test Co";
    process.env.ADMIN_EMAIL = "owner@webhook-test.example.com";
    process.env.ADMIN_PASSWORD = "StrongOwnerPassword!2026";
    process.env.ADMIN_PIN = "9876";
    process.env.WEBHOOK_URL = "None";
    process.env.SMS_WEBHOOK_URL = "NA";
    process.env.EMAIL_WEBHOOK_URL = "http://bigcapital-proxy:3001/email";
    process.env.STRIPE_SECRET_KEY = "NA";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_too_short";
    process.env.GOOGLE_MAPS_API_KEY = "None";
    process.env.AI_API_KEY = "placeholder";
    process.env.AI_BASE_URL = "Na";
    process.env.AI_MODEL = "NA";
    process.env.AI_PROVIDER_MODE = "NA";

    resetRuntimeConfigCacheForTests();
    resetFirstBootProvisionStateForTests();
    resetVaultCacheForTests();

    const { default: app } = await import("../src/server/index.ts");
    const healthRes = await app.request("/api/health");
    assert.equal(healthRes.status, 200);

    // None of the placeholder secrets/URLs/AI junk should have been stored
    for (const key of [
      "webhook_url",
      "sms_webhook_url",
      "email_webhook_url",
      "stripe_secret_key",
      "stripe_webhook_secret",
      "stripe_mode",
      "google_maps_api_key",
      "ai_api_key",
      "ai_base_url",
      "ai_model",
      "ai_provider_mode",
    ]) {
      const row = await get("SELECT value FROM app_settings WHERE key = ?", [key]);
      assert.equal(row, undefined, `Placeholder env var must NOT be written for ${key}`);
    }

    // ── 2. Reviews.ts checks sms_webhook_url & email_webhook_url (not *_hook_url) ──
    delete process.env.SMS_WEBHOOK_URL;
    delete process.env.EMAIL_WEBHOOK_URL;
    await setEncryptedAppSetting("sms_hook_url", "https://hooks.example.com/wrong-sms-key");
    await setEncryptedAppSetting("email_hook_url", "https://hooks.example.com/wrong-email-key");
    assert.equal(await isSmsProviderConfigured(), false, "Legacy wrong sms_hook_url key must not report configured");
    assert.equal(await isEmailDeliveryConfigured(), false, "Legacy wrong email_hook_url key must not report configured");

    await setEncryptedAppSetting("sms_webhook_url", "https://hooks.example.com/real-sms");
    await setEncryptedAppSetting("email_webhook_url", "https://hooks.example.com/real-email");
    assert.equal(await isSmsProviderConfigured(), true, "sms_webhook_url must report SMS provider configured");
    assert.equal(await isEmailDeliveryConfigured(), true, "email_webhook_url must report Email provider configured");

    // ── 3. Dead /api/stripe/webhook allowlist removed, /api/webhooks/stripe kept ──
    const deadStripeRes = await app.request("/api/stripe/webhook", { method: "POST", body: "{}" });
    assert.equal(deadStripeRes.status, 401, "/api/stripe/webhook must NOT bypass global auth middleware");

    const realStripeRes = await app.request("/api/webhooks/stripe", { method: "POST", body: "{}" });
    assert.notEqual(realStripeRes.status, 401, "/api/webhooks/stripe must remain public for Stripe callbacks");

    // ── 4. Undecryptable vault row status + precedence over env fallback ─────
    await setEncryptedAppSetting("webhook_url", "https://hooks.example.com/initial");
    const validStatus = await getEncryptedSettingStatus("webhook_url", {
      validator: (v) => validateWebhookUrl(v).valid,
    });
    assert.equal(validStatus.vaultStatus, "valid");
    assert.equal(validStatus.decryptOk, true);
    assert.equal(validStatus.isValid, true);

    // Rotate key so stored row becomes undecryptable
    process.env.SETTINGS_ENCRYPTION_KEY = "different-rotated-vault-key-9999999999";
    process.env.WEBHOOK_URL = "https://env-fallback.example.com/events";
    resetVaultCacheForTests();

    const brokenWithEnv = await getEncryptedSettingStatus("webhook_url", {
      validator: (v) => validateWebhookUrl(v).valid,
      envValue: process.env.WEBHOOK_URL,
    });
    assert.equal(brokenWithEnv.hasStoredRow, true);
    assert.equal(brokenWithEnv.decryptOk, false);
    assert.equal(brokenWithEnv.isValid, false);
    assert.equal(
      brokenWithEnv.vaultStatus,
      "unreadable_or_invalid",
      "Unreadable DB row must surface unreadable_or_invalid even when env WEBHOOK_URL fallback is active",
    );
    assert.equal(brokenWithEnv.envValid, true);

    // Startup read-only audit flags decrypt_failed without deleting the row
    const auditIssues = await auditEncryptedVaultRowsOnce();
    assert.ok(
      auditIssues.some((i) => i.key === "webhook_url" && i.issue === "decrypt_failed"),
      "Audit must flag undecryptable webhook_url",
    );
    const stillPresent = await get("SELECT value FROM app_settings WHERE key = 'webhook_url'");
    assert.ok(stillPresent?.value, "Audit must NOT blindly wipe undecryptable vault rows");

    // Verify API GET /api/settings/webhooks reports unreadable_or_invalid + env fallback
    const adminToken = await loginAndVerifyPin(app);
    const getBrokenRes = await app.request("/api/settings/webhooks", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(getBrokenRes.status, 200);
    const getBrokenJson = await getBrokenRes.json();
    assert.equal(getBrokenJson.vaultStatus, "unreadable_or_invalid");
    assert.equal(getBrokenJson.hasSavedWebhook, true);
    assert.equal(getBrokenJson.hasEnvWebhook, true);
    assert.equal(getBrokenJson.activeConfigured, true);

    // Clearing an undecryptable row via PUT clear_webhook: true works cleanly
    delete process.env.WEBHOOK_URL;
    const clearRes = await app.request("/api/settings/webhooks", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({ clear_webhook: true }),
    });
    assert.equal(clearRes.status, 200);
    const clearJson = await clearRes.json();
    assert.equal(clearJson.vaultStatus, "unset");
    assert.equal(clearJson.hasSavedWebhook, false);
    assert.equal(clearJson.activeConfigured, false);

    // ── 5. POST /api/settings/webhooks/test real HTTP status codes (422 / 502 / 200) ──
    // 5A. Unconfigured -> 422
    const testUnconfigured = await app.request("/api/settings/webhooks/test", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "X-Requested-With": "Rikin" },
    });
    assert.equal(testUnconfigured.status, 422, "Unconfigured webhook test must return 422");
    const testUnconfJson = await testUnconfigured.json();
    assert.equal(testUnconfJson.status, "logged");
    assert.equal(testUnconfJson.ok, false);

    // Save a valid IP-literal public endpoint (avoids live DNS dependency in test) + generate signing secret
    const saveEndpointAndSecret = await app.request("/api/settings/webhooks", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({
        webhook_url: "https://93.184.216.34/rikin-events",
        generate_signing_secret: true,
      }),
    });
    assert.equal(saveEndpointAndSecret.status, 200);
    const saveJson = await saveEndpointAndSecret.json();
    assert.equal(saveJson.vaultStatus, "valid");
    assert.equal(saveJson.signingSecretStatus, "valid");
    assert.equal(saveJson.signingActive, true);
    assert.ok(
      typeof saveJson.generated_signing_secret === "string" && saveJson.generated_signing_secret.startsWith("whsec_"),
      "PUT generate_signing_secret must return generated secret once",
    );
    const generatedSecret = saveJson.generated_signing_secret;

    // Subsequent GET must NEVER return the signing secret
    const getAfterGen = await app.request("/api/settings/webhooks", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const getAfterGenText = await getAfterGen.text();
    assert.ok(!getAfterGenText.includes(generatedSecret), "GET /api/settings/webhooks must never leak signing secret");

    // 5B. 302 redirect on test endpoint -> 422 blocked, redirect: "manual", 0 retries (1 call)
    let fetchCalls = 0;
    let lastInit = null;
    globalThis.fetch = async (_input, init) => {
      fetchCalls++;
      lastInit = init;
      return new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest/meta-data/" } });
    };
    const testRedirect = await app.request("/api/settings/webhooks/test", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "X-Requested-With": "Rikin" },
    });
    assert.equal(testRedirect.status, 422, "3xx redirect during test must return 422 blocked");
    const testRedirJson = await testRedirect.json();
    assert.equal(testRedirJson.status, "blocked");
    assert.equal(testRedirJson.response_code, 302);
    assert.equal(fetchCalls, 1, "3xx redirect must NOT be retried");
    assert.equal(lastInit?.redirect, "manual", "Outbound webhook fetch must use redirect: manual");

    // 5C. 500 failure on manual test endpoint -> 502 failed with maxRetries: 0 (1 call only!)
    fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response("upstream error", { status: 500 });
    };
    const testFail = await app.request("/api/settings/webhooks/test", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "X-Requested-With": "Rikin" },
    });
    assert.equal(testFail.status, 502, "HTTP 500 on webhook test must return 502");
    const testFailJson = await testFail.json();
    assert.equal(testFailJson.status, "failed");
    assert.equal(testFailJson.response_code, 500);
    assert.equal(fetchCalls, 1, "Manual test endpoint must run with maxRetries: 0");

    // 5D. 200 delivered on manual test endpoint -> 200 AND verifies HMAC-SHA256 signature headers
    fetchCalls = 0;
    let capturedHeaders = null;
    let capturedBody = "";
    globalThis.fetch = async (_input, init) => {
      fetchCalls++;
      capturedHeaders = init?.headers;
      capturedBody = String(init?.body || "");
      return new Response(JSON.stringify({ received: true }), { status: 200 });
    };
    const testOk = await app.request("/api/settings/webhooks/test", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "X-Requested-With": "Rikin" },
    });
    assert.equal(testOk.status, 200, "Delivered webhook test must return 200");
    const testOkJson = await testOk.json();
    assert.equal(testOkJson.ok, true);
    assert.equal(testOkJson.status, "delivered");
    assert.equal(testOkJson.response_code, 200);
    assert.equal(fetchCalls, 1);

    const ts = capturedHeaders?.["X-Rikin-Timestamp"];
    const sig = capturedHeaders?.["X-Rikin-Signature-256"];
    assert.ok(ts && /^\d+$/.test(ts), "Expected numeric Unix timestamp in X-Rikin-Timestamp");
    const expectedSig = `sha256=${createHmac("sha256", generatedSecret).update(`${ts}.${capturedBody}`).digest("hex")}`;
    assert.equal(sig, expectedSig, "X-Rikin-Signature-256 must match HMAC-SHA256(secret, '<timestamp>.<rawBody>')");
    assert.equal(sig, computeWebhookSignature(generatedSecret, ts, capturedBody));

    // ── 6. Lifecycle emitWebhookEvent retries (5xx retried, 4xx NOT retried) & pruning ──
    let retryAttempts = 0;
    const retryResult = await emitWebhookEvent(
      "job.completed",
      { identifier: "JOB-RETRY-1" },
      {
        maxRetries: 2,
        retryDelayBaseMs: 1,
        fetchFn: async () => {
          retryAttempts++;
          if (retryAttempts < 3) return new Response("temp outage", { status: 503 });
          return new Response("ok", { status: 200 });
        },
      },
    );
    assert.equal(retryResult.ok, true);
    assert.equal(retryResult.status, "delivered");
    assert.equal(retryAttempts, 3, "Transient 503 should retry up to 2 times (3 total attempts)");

    let clientErrAttempts = 0;
    const clientErrResult = await emitWebhookEvent(
      "invoice.paid",
      { identifier: "INV-400" },
      {
        maxRetries: 2,
        retryDelayBaseMs: 1,
        fetchFn: async () => {
          clientErrAttempts++;
          return new Response("bad request", { status: 400 });
        },
      },
    );
    assert.equal(clientErrResult.ok, false);
    assert.equal(clientErrResult.status, "failed");
    assert.equal(clientErrResult.response_code, 400);
    assert.equal(clientErrAttempts, 1, "HTTP 4xx must NEVER be retried");

    // Seed >505 delivery rows + 1 old row (>30 days) and verify post-insert pruning caps at 500
    await run(
      "INSERT INTO webhook_deliveries (event_type, target_url, payload_json, status, response_code, error_message, created_at) VALUES ('job.scheduled', '', '{}', 'logged', 0, 'old', datetime('now', '-45 days'))",
    );
    for (let i = 0; i < 510; i++) {
      await run(
        "INSERT INTO webhook_deliveries (event_type, target_url, payload_json, status, response_code, error_message) VALUES ('job.scheduled', '', '{}', 'delivered', 200, '')",
      );
    }
    await emitWebhookEvent(
      "part.received",
      { identifier: "PO-PRUNE" },
      { maxRetries: 0, fetchFn: async () => new Response("ok", { status: 200 }) },
    );
    const countRow = await get("SELECT COUNT(*) AS n FROM webhook_deliveries");
    assert.equal(countRow?.n, 500, "webhook_deliveries must be pruned to at most 500 rows");
    const oldRows = await query("SELECT id FROM webhook_deliveries WHERE error_message = 'old'");
    assert.equal(oldRows.length, 0, "Rows older than 30 days must be pruned");

    // ── 7. UI contract verification ──────────────────────────────────────────
    const uiSrc = readFileSync(
      join(process.cwd(), "src/client/components/settings/webhooks-api-section.tsx"),
      "utf8",
    );
    assert.ok(!uiSrc.includes('"skipped"'), "Dead 'skipped' delivery badge branch must be removed");
    for (const ev of [
      "job.scheduled",
      "job.en_route",
      "quote.sent",
      "quote.approved",
      "job.completed",
      "invoice.paid",
      "invoice.overdue",
      "part.received",
      "notification.sent",
      "message.customer_received",
    ]) {
      assert.ok(uiSrc.includes(ev), `Webhooks UI must list emitted event ${ev}`);
    }
    assert.ok(uiSrc.includes("unreadable_or_invalid"), "Webhooks UI must render unreadable_or_invalid state");
    assert.ok(uiSrc.includes("env_fallback"), "Webhooks UI must render env_fallback state");
    assert.ok(uiSrc.includes("generate_signing_secret"), "Webhooks UI must support generating signing secrets");
  } finally {
    globalThis.fetch = originalFetch;
    await closeLocalDatabase();
    restoreEnv(savedEnv);
    resetRuntimeConfigCacheForTests();
    resetFirstBootProvisionStateForTests();
    resetVaultCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});
