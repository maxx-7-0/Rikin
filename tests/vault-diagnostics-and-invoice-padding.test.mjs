import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENV_KEYS = [
  "DATABASE_PATH",
  "UPLOADS_DIR",
  "NODE_ENV",
  "SETTINGS_ENCRYPTION_KEY",
  "STRIPE_SECRET_KEY",
  "STRIPE_PUBLISHABLE_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "GOOGLE_MAPS_API_KEY",
  "AI_API_KEY",
  "MANAGED_AI_VIRTUAL_API_KEY",
  "AI_BASE_URL",
  "AI_MODEL",
  "AI_PROVIDER_MODE",
  "AI_CLI_COMMAND",
  "SMS_WEBHOOK_URL",
  "EMAIL_WEBHOOK_URL",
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
  const token = (await loginRes.json()).token;
  assert.ok(token);

  const pinRes = await app.request("/api/auth/verify-admin-pin", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "X-Requested-With": "Rikin",
    },
    body: JSON.stringify({ pin }),
  });
  assert.equal(pinRes.status, 200, `PIN verify failed (${pinRes.status})`);
  return token;
}

function authHeaders(token) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    "X-Requested-With": "Rikin",
  };
}

test("Vault status diagnostics cover Stripe, Maps, AI, Comms/SMTP, and non-destructive plaintext AI junk warnings", async () => {
  const savedEnv = snapshotEnv();
  const dir = mkdtempSync(join(tmpdir(), "rikin-vault-diag-"));
  const { closeLocalDatabase, get, run } = await import("../src/server/db.ts");
  const { resetRuntimeConfigCacheForTests } = await import("../src/server/config.ts");
  const { resetFirstBootProvisionStateForTests } = await import("../src/server/lib/first-boot-provision.ts");
  const { resetVaultCacheForTests, setEncryptedAppSetting } = await import("../src/server/fsm-auth-webhooks.ts");

  try {
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.DATABASE_PATH = join(dir, "vault-diag.sqlite");
    process.env.UPLOADS_DIR = join(dir, "uploads");
    process.env.NODE_ENV = "test";
    process.env.SETTINGS_ENCRYPTION_KEY = "vault-diag-primary-key-000000000001";
    process.env.COMPANY_NAME = "Vault Diag Co";
    process.env.ADMIN_EMAIL = "owner@vault-diag.example.com";
    process.env.ADMIN_PASSWORD = "StrongOwnerPassword!2026";
    process.env.ADMIN_PIN = "9876";

    resetRuntimeConfigCacheForTests();
    resetFirstBootProvisionStateForTests();
    resetVaultCacheForTests();

    const { default: app } = await import("../src/server/index.ts");
    const health = await app.request("/api/health");
    assert.equal(health.status, 200);
    const token = await loginAndVerifyPin(app);

    // Seed valid encrypted values across Stripe, Maps, AI, and Comms/SMTP
    await setEncryptedAppSetting("stripe_secret_key", "sk_test_1234567890abcdefghij");
    await setEncryptedAppSetting("stripe_publishable_key", "pk_test_1234567890abcdefghij");
    await setEncryptedAppSetting("stripe_webhook_secret", "whsec_1234567890abcdefghij");
    await setEncryptedAppSetting("google_maps_api_key", "AIzaSyFakeValidLengthKey123456");
    await setEncryptedAppSetting("ai_api_key", "sk-valid-length-ai-key-123456");
    await setEncryptedAppSetting("ai_managed_virtual_api_key", "mllm_valid_length_key_123456");
    await setEncryptedAppSetting("sms_webhook_url", "https://hooks.example.com/sms");
    await setEncryptedAppSetting("email_webhook_url", "https://hooks.example.com/email");
    await setEncryptedAppSetting("smtp_pass_encrypted", "super-secret-smtp-password");

    // Seed plaintext AI placeholder junk ("NA", "Na")
    for (const [k, v] of [
      ["ai_provider_mode", "NA"],
      ["ai_base_url", "Na"],
      ["ai_model", "NA"],
    ]) {
      await run(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [k, v],
      );
    }

    // Rotate encryption key so all stored encrypted rows become unreadable
    process.env.SETTINGS_ENCRYPTION_KEY = "vault-diag-rotated-key-999999999999";
    process.env.GOOGLE_MAPS_API_KEY = "AIzaSyEnvFallbackKey1234567890";
    resetVaultCacheForTests();

    // 1. Stripe settings surface unreadable_or_invalid for all 3 encrypted keys
    const payRes = await app.request("/api/settings/payments", { headers: authHeaders(token) });
    assert.equal(payRes.status, 200);
    const payJson = await payRes.json();
    assert.equal(payJson.stripe_secret_key_vault_status, "unreadable_or_invalid");
    assert.equal(payJson.stripe_publishable_key_vault_status, "unreadable_or_invalid");
    assert.equal(payJson.stripe_webhook_secret_vault_status, "unreadable_or_invalid");
    assert.equal(payJson.hasSavedStripeKey, false);

    // Clear stripe_secret_key -> unset
    const clearStripe = await app.request("/api/settings/payments", {
      method: "PUT",
      headers: authHeaders(token),
      body: JSON.stringify({ clear_stripe_key: true }),
    });
    assert.equal(clearStripe.status, 200);
    assert.equal((await clearStripe.json()).stripe_secret_key_vault_status, "unset");

    // 2. Google Maps surfaces unreadable_or_invalid even while env fallback is active
    const mapRes = await app.request("/api/settings/maps", { headers: authHeaders(token) });
    assert.equal(mapRes.status, 200);
    const mapJson = await mapRes.json();
    assert.equal(mapJson.vaultStatus, "unreadable_or_invalid");
    assert.equal(mapJson.hasEnvFallback, true);
    assert.equal(mapJson.hasSavedKey, false);

    // Clear stored Google Maps key -> transitions to env_fallback
    const clearMap = await app.request("/api/settings/maps", {
      method: "PUT",
      headers: authHeaders(token),
      body: JSON.stringify({ provider: "osm", clear_key: true }),
    });
    assert.equal(clearMap.status, 200);
    assert.equal((await clearMap.json()).vaultStatus, "env_fallback");

    // 3. AI settings surface vault unreadable_or_invalid AND plaintext junk warnings (non-destructively)
    const aiRes = await app.request("/api/settings/ai", { headers: authHeaders(token) });
    assert.equal(aiRes.status, 200);
    const aiJson = await aiRes.json();
    assert.equal(aiJson.ai_api_key_vault_status, "unreadable_or_invalid");
    assert.equal(aiJson.ai_managed_virtual_api_key_vault_status, "unreadable_or_invalid");
    assert.equal(aiJson.has_saved_key, false);
    const warnKeys = (aiJson.field_warnings || []).map((w) => w.key).sort();
    assert.deepEqual(warnKeys, ["ai_base_url", "ai_model", "ai_provider_mode"]);

    // Plaintext junk rows stay intact in DB until explicit reset
    const baseRowBefore = await get("SELECT value FROM app_settings WHERE key = 'ai_base_url'");
    assert.equal(baseRowBefore?.value, "Na");

    // Explicit reset clears only targeted fields + clear_api_key clears encrypted row
    const resetAi = await app.request("/api/settings/ai", {
      method: "PUT",
      headers: authHeaders(token),
      body: JSON.stringify({
        clear_api_key: true,
        clear_managed_virtual_api_key: true,
        reset_fields: ["ai_provider_mode", "ai_base_url", "ai_model"],
      }),
    });
    assert.equal(resetAi.status, 200);
    const resetAiJson = await resetAi.json();
    assert.equal(resetAiJson.ai_api_key_vault_status, "unset");
    assert.equal(resetAiJson.ai_managed_virtual_api_key_vault_status, "unset");
    assert.equal((resetAiJson.field_warnings || []).length, 0);

    // 4. Comms/SMTP surface unreadable_or_invalid for sms_webhook_url, email_webhook_url, smtp_pass_encrypted
    const commsRes = await app.request("/api/settings/comms", { headers: authHeaders(token) });
    assert.equal(commsRes.status, 200);
    const commsJson = await commsRes.json();
    assert.equal(commsJson.sms.urlVaultStatus, "unreadable_or_invalid");
    assert.equal(commsJson.email.urlVaultStatus, "unreadable_or_invalid");
    assert.equal(commsJson.smtp.smtp_pass_vault_status, "unreadable_or_invalid");
    assert.equal(commsJson.smtp.has_smtp_pass, false);

    // Ensure no raw secrets or ciphertext blobs leak in any response
    const combinedText = JSON.stringify({ payJson, mapJson, aiJson, commsJson });
    assert.equal(combinedText.includes("sk_test_1234567890"), false);
    assert.equal(combinedText.includes("super-secret-smtp-password"), false);
    assert.equal(combinedText.includes("enc:v1:"), false);

    // ── 5. Invoice 4-digit zero-padding + legacy INV-15 compatibility + draft consolidation ──
    const { query } = await import("../src/server/db.ts");
    const custRes = await app.request("/api/customers", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ name: "Padding Test Customer" }),
    });
    assert.equal(custRes.status, 201);
    const customerId = (await custRes.json()).id;

    // Seed legacy unpadded INV-14 and INV-15 rows directly
    await run(
      "INSERT INTO invoices (identifier, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date) VALUES ('INV-14', ?, 'sent', 100, 0, 0, 100, 'Legacy 14', '2026-12-31')",
      [customerId],
    );
    const legacy15 = await get(
      "INSERT INTO invoices (identifier, customer_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date) VALUES ('INV-15', ?, 'sent', 200, 0, 0, 200, 'Legacy 15', '2026-12-31') RETURNING id, identifier",
      [customerId],
    );

    // Next generated invoice must be 4-digit zero-padded INV-0016 (numeric max 15 -> 16)
    const nextInvRes = await app.request("/api/invoices", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({
        customer_id: customerId,
        lines: [{ description: "Diagnostic", quantity: 1, unit_price: 95 }],
      }),
    });
    assert.equal(nextInvRes.status, 201);
    const nextInv = await nextInvRes.json();
    assert.equal(nextInv.identifier, "INV-0016");

    // Legacy INV-15 remains readable, searchable, and payable
    const read15 = await app.request(`/api/invoices/${legacy15.id}`, { headers: authHeaders(token) });
    assert.equal(read15.status, 200);
    assert.equal((await read15.json()).invoice.identifier, "INV-15");

    const pay15 = await app.request(`/api/invoices/${legacy15.id}/payments`, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ amount: 200, method: "check" }),
    });
    assert.equal(pay15.status, 201);
    assert.equal((await pay15.json()).status, "paid");

    // Logging a material and then calling POST /api/jobs/:id/invoice consolidates into ONE draft invoice
    const svcRes = await app.request("/api/service-types", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ name: "Appliance Repair", default_price: 125 }),
    });
    const svcId = (await svcRes.json()).id;
    const matRes = await app.request("/api/materials", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ name: "Thermal Fuse", unit_cost: 10, retail_price: 35 }),
    });
    assert.equal(matRes.status, 201);
    const matsList = await (await app.request("/api/materials", { headers: authHeaders(token) })).json();
    const matId = (matsList.materials || []).find((m) => m.name === "Thermal Fuse")?.id;
    assert.ok(matId, "Expected created material id");
    const jobRes = await app.request("/api/jobs", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ customer_id: customerId, service_type_id: svcId, scheduled_date: "2026-12-28" }),
    });
    const jobId = (await jobRes.json()).id;
    const addMatRes = await app.request(`/api/jobs/${jobId}/materials`, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ material_id: matId, quantity: 2 }),
    });
    assert.equal(addMatRes.status, 201);
    const jobInvRes = await app.request(`/api/jobs/${jobId}/invoice`, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({}),
    });
    assert.equal(jobInvRes.status, 201);
    const jobInv = await jobInvRes.json();
    assert.equal(jobInv.identifier, "INV-0017");

    const jobInvoices = await query("SELECT id FROM invoices WHERE job_id = ?", [jobId]);
    assert.equal(jobInvoices.length, 1, "Must consolidate into a single Draft invoice without fragmenting");
    const detail = await (await app.request(`/api/invoices/${jobInv.invoice_id}`, { headers: authHeaders(token) })).json();
    assert.equal(detail.invoice.subtotal, 195); // $125 service + 2 × $35 retail
  } finally {
    closeLocalDatabase();
    restoreEnv(savedEnv);
    rmSync(dir, { recursive: true, force: true });
  }
});
