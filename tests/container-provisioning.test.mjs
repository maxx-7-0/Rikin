import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENV_KEYS = [
  "DATABASE_PATH",
  "UPLOADS_DIR",
  "APP_URL",
  "TRUST_PROXY",
  "CORS_ALLOWED_ORIGINS",
  "COMPANY_NAME",
  "COMPANY_TAGLINE",
  "SUPPORT_PHONE",
  "SUPPORT_EMAIL",
  "DEFAULT_TAX_RATE",
  "CREDIT_BEFORE_TAX_DEFAULT",
  "DEFAULT_PAYMENT_TERMS_DAYS",
  "CURRENCY_SYMBOL",
  "BRAND_ACCENT_COLOR",
  "JOB_PREFIX",
  "INVOICE_PREFIX",
  "QUOTE_PREFIX",
  "GOOGLE_REVIEW_URL",
  "SHOP_PRESET",
  "ADMIN_EMAIL",
  "ADMIN_NAME",
  "ADMIN_USERNAME",
  "ADMIN_PASSWORD",
  "ADMIN_PIN",
  "SETTINGS_ENCRYPTION_KEY",
  "MAX_USERS",
  "MAX_ADMIN_USERS",
  "MEDIA_RETENTION_DAYS",
  "BIGCAPITAL_ENABLED",
  "TAP_TO_PAY_ENABLED",
  "STRIPE_MODE",
  "STRIPE_SECRET_KEY",
  "STRIPE_PUBLISHABLE_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_TERMINAL_LOCATION_ID",
  "GOOGLE_MAPS_API_KEY",
  "AI_API_KEY",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASS",
  "RIKIN_STRIPE_SECRET_KEY",
  "RIKIN_STRIPE_PUBLISHABLE_KEY",
  "RIKIN_STRIPE_WEBHOOK_SECRET",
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

function clearProvisionEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

async function loginWith(app, identifier, password) {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ username: identifier, password }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, `Expected login 200, got ${res.status}: ${JSON.stringify(body)}`);
  return body.token;
}

async function unlockAdminPin(app, token, pin) {
  const res = await app.request("/api/auth/verify-admin-pin", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "X-Requested-With": "Rikin",
    },
    body: JSON.stringify({ pin }),
  });
  assert.equal(res.status, 200, `Expected admin PIN verify 200, got ${res.status}`);
}

test("Container provisioning: fresh encrypted seed, non-overwrite, Service Elite preservation, transition-only seat caps, runtime-config, and CORS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-container-prov-"));
  const savedEnv = snapshotEnv();

  const { closeLocalDatabase, get, run } = await import("../src/server/db.ts");
  const { resetRuntimeConfigCacheForTests, getRuntimeConfig } = await import("../src/server/config.ts");
  const {
    detectFreshDatabaseForProvisioning,
    ensureFirstBootProvisioning,
    resetFirstBootProvisionStateForTests,
  } = await import("../src/server/lib/first-boot-provision.ts");
  const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
  const { ensureAuthRbacSchema } = await import("../src/server/lib/auth-store.ts");
  const { ensureReviewSchema } = await import("../src/server/routes/reviews.ts");
  const { getWorkspaceSettings, setEncryptedAppSetting } = await import("../src/server/fsm-auth-webhooks.ts");
  const { verifySecret } = await import("../src/server/lib/crypto.ts");

  try {
    // ── Scenario 1: Fresh DB + full env vars (new Coolify client) ──────────────
    clearProvisionEnv();
    process.env.DATABASE_PATH = join(dir, "new-client.sqlite");
    process.env.UPLOADS_DIR = join(dir, "uploads");
    process.env.APP_URL = "https://acme-hvac.example.com///";
    process.env.COMPANY_NAME = "Acme HVAC & Plumbing";
    process.env.COMPANY_TAGLINE = "24/7 Comfort Specialists";
    process.env.SUPPORT_PHONE = "555-0199";
    process.env.SUPPORT_EMAIL = "dispatch@acme-hvac.example.com";
    process.env.DEFAULT_TAX_RATE = "7.5";
    process.env.DEFAULT_PAYMENT_TERMS_DAYS = "30";
    process.env.JOB_PREFIX = "acm";
    process.env.INVOICE_PREFIX = "acmi";
    process.env.QUOTE_PREFIX = "acmq";
    process.env.GOOGLE_REVIEW_URL = "https://g.page/r/acme-test/review";
    process.env.SHOP_PRESET = "hvac_standard";
    process.env.ADMIN_EMAIL = "owner@acme-hvac.example.com";
    process.env.ADMIN_NAME = "Acme Owner";
    process.env.ADMIN_PASSWORD = "StrongOwnerPassword!2026";
    process.env.ADMIN_PIN = "9876";
    process.env.SETTINGS_ENCRYPTION_KEY = "unique-coolify-vault-key-0123456789abcdef";
    process.env.STRIPE_MODE = "byok";
    process.env.STRIPE_SECRET_KEY = "sk_test_acme_secret_value_001";
    process.env.STRIPE_PUBLISHABLE_KEY = "pk_test_acme_pub_value_001";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_acme_secret_001";
    process.env.STRIPE_TERMINAL_LOCATION_ID = "tml_acme_test_001";
    process.env.GOOGLE_MAPS_API_KEY = "maps_test_key_001";
    process.env.AI_API_KEY = "ai_test_key_001";
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.SMTP_PORT = "587";
    process.env.SMTP_USER = "mailer@acme-hvac.example.com";
    process.env.SMTP_PASS = "super-secret-smtp-pass";
    process.env.MEDIA_RETENTION_DAYS = "90";
    process.env.MAX_USERS = "2";
    process.env.MAX_ADMIN_USERS = "1";
    process.env.BIGCAPITAL_ENABLED = "false";
    process.env.TAP_TO_PAY_ENABLED = "true";

    resetRuntimeConfigCacheForTests();
    resetFirstBootProvisionStateForTests();

    const cfg = getRuntimeConfig();
    assert.equal(cfg.appUrl, "https://acme-hvac.example.com", "APP_URL trailing slashes must be stripped");
    assert.equal(cfg.corsAllowedOrigins.length, 0, "CORS allow-list must stay empty when unset");

    const { default: app } = await import("../src/server/index.ts");

    // First request triggers migrations + first-boot provisioning + auth seeding
    const healthRes = await app.request("/api/health");
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthRes.headers.get("access-control-allow-origin"), null, "No CORS headers when unset");

    // Verify workspace identity seeded
    const ws = await getWorkspaceSettings();
    assert.equal(ws.company_name, "Acme HVAC & Plumbing");
    assert.equal(ws.job_prefix, "ACM");
    assert.equal(ws.invoice_prefix, "ACMI");
    assert.equal(ws.quote_prefix, "ACMQ");
    assert.equal(ws.default_tax_rate, 7.5);
    assert.equal(ws.default_payment_terms_days, 30);
    assert.equal(ws.accounting_enabled, false, "BIGCAPITAL_ENABLED=false must hide accounting_enabled");

    // Verify Google Review URL seeded
    const revRow = await get("SELECT google_review_url FROM review_settings WHERE id = 1");
    assert.equal(revRow?.google_review_url, "https://g.page/r/acme-test/review");

    // Verify EVERY seeded credential is encrypted at rest (enc:v1:...), NEVER plaintext
    for (const [key, plaintext] of [
      ["stripe_secret_key", "sk_test_acme_secret_value_001"],
      ["stripe_publishable_key", "pk_test_acme_pub_value_001"],
      ["stripe_webhook_secret", "whsec_acme_secret_001"],
      ["google_maps_api_key", "maps_test_key_001"],
      ["ai_api_key", "ai_test_key_001"],
      ["smtp_pass_encrypted", "super-secret-smtp-pass"],
    ]) {
      const row = await get("SELECT value FROM app_settings WHERE key = ?", [key]);
      assert.ok(row?.value, `Expected encrypted setting ${key} to exist`);
      assert.ok(row.value.startsWith("enc:v1:"), `Expected ${key} to start with enc:v1:, got plaintext`);
      assert.ok(!row.value.includes(plaintext), `Expected ${key} not to contain plaintext value`);
    }

    // Verify Admin account seeded with hashed password
    const adminRow = await get("SELECT username, email, display_name, password_hash FROM users WHERE email = ?", [
      "owner@acme-hvac.example.com",
    ]);
    assert.ok(adminRow, "Expected provisioned admin user");
    assert.equal(adminRow.display_name, "Acme Owner");
    assert.ok(adminRow.password_hash !== "StrongOwnerPassword!2026");
    assert.equal(await verifySecret("StrongOwnerPassword!2026", adminRow.password_hash), true);

    // ── Scenario 2: Second startup must NOT overwrite Admin UI edits ───────────
    await run("UPDATE app_settings SET value = 'Renamed By Admin LLC' WHERE key = 'company_name'");
    resetFirstBootProvisionStateForTests();
    const stillFresh = await detectFreshDatabaseForProvisioning();
    assert.equal(stillFresh, false, "Populated DB must NOT be detected as fresh");
    const reseeded = await ensureFirstBootProvisioning(stillFresh);
    assert.equal(reseeded, false, "Second boot must skip provisioning");
    const afterRestart = await get("SELECT value FROM app_settings WHERE key = 'company_name'");
    assert.equal(afterRestart?.value, "Renamed By Admin LLC");

    // ── Scenario 3: /api/runtime-config auth + secret exclusion audit ──────────
    const unauthRc = await app.request("/api/runtime-config");
    assert.equal(unauthRc.status, 401, "/api/runtime-config must require auth");

    assert.equal(adminRow.username, "owner");
    const token = await loginWith(app, adminRow.username, "StrongOwnerPassword!2026");
    const rcRes = await app.request("/api/runtime-config", {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(rcRes.status, 200);
    const rcText = await rcRes.text();
    const rcJson = JSON.parse(rcText);
    assert.equal(rcJson.maxUsers, 2);
    assert.equal(rcJson.maxAdminUsers, 1);
    assert.equal(rcJson.mediaRetentionDays, 90);
    assert.equal(rcJson.bigcapitalEnvDisabled, true);
    assert.equal(rcJson.tapToPayEnabled, true);

    for (const secret of [
      "sk_test_acme_secret_value_001",
      "pk_test_acme_pub_value_001",
      "whsec_acme_secret_001",
      "maps_test_key_001",
      "ai_test_key_001",
      "super-secret-smtp-pass",
      "StrongOwnerPassword!2026",
      "unique-coolify-vault-key-0123456789abcdef",
      "enc:v1:",
    ]) {
      assert.ok(!rcText.includes(secret), `/api/runtime-config leaked secret substring: ${secret}`);
    }

    // ── Scenario 4: Transition-only seat caps (MAX_USERS=2, MAX_ADMIN_USERS=1) ─
    await unlockAdminPin(app, token, "9876");
    const rolesRes = await app.request("/api/admin/roles", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const { roles } = await rolesRes.json();
    const adminRole = roles.find((r) => r.name.toLowerCase() === "admin");
    const techRole = roles.find((r) => r.name.toLowerCase() === "technician");
    assert.ok(adminRole && techRole);

    // 4a. Second active Admin blocked (MAX_ADMIN_USERS=1)
    const blockAdminRes = await app.request("/api/admin/users", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({
        username: "admin2",
        display_name: "Second Admin",
        email: "admin2@acme-hvac.example.com",
        role_id: adminRole.id,
        password: "Password123!",
        is_active: true,
      }),
    });
    assert.equal(blockAdminRes.status, 403);
    const blockAdminBody = await blockAdminRes.json();
    assert.equal(blockAdminBody.error, "admin_limit_reached");

    // 4b. Routine edit of the ALREADY-ACTIVE Admin MUST SUCCEED at cap!
    const existingAdmin = await get("SELECT id FROM users WHERE email = ?", ["owner@acme-hvac.example.com"]);
    const editActiveAdminRes = await app.request(`/api/admin/users/${existingAdmin.id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({ display_name: "Acme Owner Edited" }),
    });
    assert.equal(editActiveAdminRes.status, 200, "Routine edit to active Admin at cap must succeed");

    // 4c. First active Technician succeeds (now 2/2 active seats used)
    const tech1Res = await app.request("/api/admin/users", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({
        username: "tech1",
        display_name: "Tech One",
        role_id: techRole.id,
        password: "Password123!",
        is_active: true,
      }),
    });
    assert.equal(tech1Res.status, 201);
    const tech1 = (await tech1Res.json()).user;

    // 4d. Routine edit of already-active tech1 MUST SUCCEED at 2/2 cap
    const editTech1Res = await app.request(`/api/admin/users/${tech1.id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({ display_name: "Tech One Renamed" }),
    });
    assert.equal(editTech1Res.status, 200, "Routine edit to active user at cap must succeed");

    // 4e. Promoting active tech1 -> Admin MUST BE BLOCKED (MAX_ADMIN_USERS=1)
    const promoteTech1Res = await app.request(`/api/admin/users/${tech1.id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({ role_id: adminRole.id, email: "tech1@acme-hvac.example.com" }),
    });
    assert.equal(promoteTech1Res.status, 403);
    assert.equal((await promoteTech1Res.json()).error, "admin_limit_reached");

    // 4f. 3rd active user MUST BE BLOCKED (MAX_USERS=2)
    const blockTech2Res = await app.request("/api/admin/users", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({
        username: "tech2",
        display_name: "Tech Two",
        role_id: techRole.id,
        password: "Password123!",
        is_active: true,
      }),
    });
    assert.equal(blockTech2Res.status, 403);
    const blockTech2Body = await blockTech2Res.json();
    assert.equal(blockTech2Body.error, "user_limit_reached");
    assert.equal(blockTech2Body.activeUsers, 2);
    assert.equal(blockTech2Body.maxUsers, 2);

    // 4g. Creating an INACTIVE user succeeds even at cap; reactivating it MUST BE BLOCKED
    const inactiveTechRes = await app.request("/api/admin/users", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({
        username: "tech_inactive",
        display_name: "Standby Tech",
        role_id: techRole.id,
        password: "Password123!",
        is_active: false,
      }),
    });
    assert.equal(inactiveTechRes.status, 201);
    const techInactive = (await inactiveTechRes.json()).user;

    const reactivateBlockedRes = await app.request(`/api/admin/users/${techInactive.id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({ is_active: true }),
    });
    assert.equal(reactivateBlockedRes.status, 403);
    assert.equal((await reactivateBlockedRes.json()).error, "user_limit_reached");

    // 4h. Deactivating tech1 frees a seat so techInactive can now be reactivated
    const deactivateRes = await app.request(`/api/admin/users/${tech1.id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({ is_active: false }),
    });
    assert.equal(deactivateRes.status, 200);

    const reactivateOkRes = await app.request(`/api/admin/users/${techInactive.id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Requested-With": "Rikin",
      },
      body: JSON.stringify({ is_active: true }),
    });
    assert.equal(reactivateOkRes.status, 200, "Reactivation must succeed after freeing a seat");

    // ── Scenario 5: Opt-in CORS allow-list (never wildcard '*') ────────────────
    process.env.CORS_ALLOWED_ORIGINS = "https://portal.acme-hvac.example.com, *";
    resetRuntimeConfigCacheForTests();
    const allowedCors = await app.request("/api/health", {
      headers: { Origin: "https://portal.acme-hvac.example.com" },
    });
    assert.equal(
      allowedCors.headers.get("access-control-allow-origin"),
      "https://portal.acme-hvac.example.com",
    );
    const appUrlCors = await app.request("/api/health", {
      headers: { Origin: "https://acme-hvac.example.com" },
    });
    assert.equal(
      appUrlCors.headers.get("access-control-allow-origin"),
      "https://acme-hvac.example.com",
    );
    const deniedCors = await app.request("/api/health", {
      headers: { Origin: "https://evil.example.net" },
    });
    assert.equal(deniedCors.headers.get("access-control-allow-origin"), null);

    // ── Scenario 6: Tap to Pay endpoints remain intact in OpenAPI spec ─────────
    const specRes = await app.request("/api/openapi.json");
    assert.equal(specRes.status, 200);
    const spec = await specRes.json();
    assert.ok(spec.paths?.["/api/terminal/connection-token"]?.post);
    assert.ok(spec.paths?.["/api/terminal/payment-intent"]?.post);

    // ── Scenario 7: Service Elite populated DB + zero new env vars (cold boot) ──
    const seDbPath = join(dir, "service-elite.sqlite");
    const seScript = `
      (async () => {
        const assert = (await import("node:assert/strict")).default;
        const { get, run, closeLocalDatabase } = await import("./src/server/db.ts");
        const { ensureFsmMigrations } = await import("./src/server/fsm-extensions.ts");
        const { ensureReviewSchema } = await import("./src/server/routes/reviews.ts");
        const { setEncryptedAppSetting } = await import("./src/server/fsm-auth-webhooks.ts");
        const { detectFreshDatabaseForProvisioning, ensureFirstBootProvisioning } = await import("./src/server/lib/first-boot-provision.ts");
        const { getRuntimeConfig } = await import("./src/server/config.ts");

        await ensureFsmMigrations();
        await ensureReviewSchema();
        await run("INSERT INTO app_settings (key, value, updated_at) VALUES ('company_name', 'Service Elite HVAC', datetime('now'))");
        await run("INSERT INTO app_settings (key, value, updated_at) VALUES ('stripe_mode', 'byok', datetime('now'))");
        await run("INSERT INTO app_settings (key, value, updated_at) VALUES ('stripe_terminal_location_id', 'tml_existing_se_001', datetime('now'))");
        await setEncryptedAppSetting("stripe_secret_key", "sk_live_se_existing");

        const seFresh = await detectFreshDatabaseForProvisioning();
        assert.equal(seFresh, false, "Service Elite DB must be detected as existing");
        const seSeeded = await ensureFirstBootProvisioning(seFresh);
        assert.equal(seSeeded, false, "Service Elite must skip first-boot seed");
        assert.equal((await get("SELECT value FROM app_settings WHERE key = 'company_name'"))?.value, "Service Elite HVAC");
        assert.equal((await get("SELECT value FROM app_settings WHERE key = 'stripe_terminal_location_id'"))?.value, "tml_existing_se_001");
        assert.equal(getRuntimeConfig().maxUsers, 0);
        assert.equal(getRuntimeConfig().maxAdminUsers, 0);
        assert.equal(getRuntimeConfig().corsAllowedOrigins.length, 0);
        closeLocalDatabase();
      })().catch((err) => { console.error(err); process.exit(1); });
    `;
    execFileSync(process.execPath, ["./node_modules/.bin/tsx", "-e", seScript], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "production",
        DATABASE_PATH: seDbPath,
        UPLOADS_DIR: join(dir, "se-uploads"),
      },
      stdio: "inherit",
    });

    // ── Scenario 8: ADMIN_EMAIL without ADMIN_PASSWORD never uses weak default ─
    const noPwDbPath = join(dir, "no-pw-admin.sqlite");
    const noPwScript = `
      (async () => {
        const assert = (await import("node:assert/strict")).default;
        const { get, closeLocalDatabase } = await import("./src/server/db.ts");
        const { ensureFsmMigrations } = await import("./src/server/fsm-extensions.ts");
        const { ensureAuthRbacSchema } = await import("./src/server/lib/auth-store.ts");
        const { verifySecret } = await import("./src/server/lib/crypto.ts");

        await ensureFsmMigrations();
        await ensureAuthRbacSchema();
        const safeAdmin = await get("SELECT password_hash, must_change_password FROM users WHERE email = ?", ["safe@example.com"]);
        assert.ok(safeAdmin, "Admin row should still be created without crashing");
        assert.equal(safeAdmin.must_change_password, 1);
        assert.equal(
          await verifySecret("admin1234", safeAdmin.password_hash),
          false,
          "Must NEVER assign weak hardcoded password when ADMIN_EMAIL is set without ADMIN_PASSWORD",
        );
        closeLocalDatabase();
      })().catch((err) => { console.error(err); process.exit(1); });
    `;
    execFileSync(process.execPath, ["./node_modules/.bin/tsx", "-e", noPwScript], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "production",
        DATABASE_PATH: noPwDbPath,
        UPLOADS_DIR: join(dir, "nopw-uploads"),
        ADMIN_EMAIL: "safe@example.com",
      },
      stdio: "inherit",
    });
  } finally {
    closeLocalDatabase();
    restoreEnv(savedEnv);
    resetRuntimeConfigCacheForTests();
    resetFirstBootProvisionStateForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});
