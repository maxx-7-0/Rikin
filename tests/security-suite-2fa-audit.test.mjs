import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Security Suite: RFC 6238 TOTP 2FA, 8 hashed backup codes, self-service email/sessions, Admin Reset 2FA & Audit Log CSV", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-security-suite-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  const prevAdminPw = process.env.ADMIN_PASSWORD;
  const prevAdminPin = process.env.ADMIN_PIN;

  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-security-suite-encryption-key-256b";
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PIN;

  try {
    const { closeLocalDatabase, initDB, openLocalDatabase, get, query } = await import("../src/server/db.ts");
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema, clearPasswordResetRateLimitForTests } = await import(
      "../src/server/lib/auth-store.ts"
    );
    const { generateTotpCode, generateTotpSecret, verifyTotpCode } = await import("../src/server/lib/crypto.ts");

    clearPasswordResetRateLimitForTests();

    const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(sqlite);
    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();

    const reqRaw = async (method, path, body, token) => {
      const headers = { "X-Requested-With": "Rikin" };
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const init = { method, headers };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      return app.request(new Request(`http://localhost${path}`, init));
    };

    const reqJson = async (method, path, body, token) => {
      const res = await reqRaw(method, path, body, token);
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data, headers: res.headers };
    };

    // ── 1. Unit test RFC 6238 TOTP generation, clock-skew tolerance & replay protection ──
    const unitSecret = generateTotpSecret(20);
    const fixedStep = 55000000;
    const fixedNowMs = fixedStep * 30 * 1000 + 5000;
    const codeCurrent = generateTotpCode(unitSecret, fixedStep);
    const codePrev = generateTotpCode(unitSecret, fixedStep - 1);
    const codeTooOld = generateTotpCode(unitSecret, fixedStep - 2);
    assert.match(codeCurrent, /^\d{6}$/, "TOTP code must be 6 digits");
    const okCurr = verifyTotpCode({ base32Secret: unitSecret, code: codeCurrent, nowMs: fixedNowMs });
    assert.equal(okCurr.valid, true);
    assert.equal(okCurr.matchedStep, fixedStep);
    const okSkew = verifyTotpCode({ base32Secret: unitSecret, code: codePrev, nowMs: fixedNowMs });
    assert.equal(okSkew.valid, true, "±1 step clock-skew tolerance should accept previous window");
    const failOld = verifyTotpCode({ base32Secret: unitSecret, code: codeTooOld, nowMs: fixedNowMs });
    assert.equal(failOld.valid, false, "±2 steps should be rejected");
    const replayBlocked = verifyTotpCode({
      base32Secret: unitSecret,
      code: codeCurrent,
      lastUsedStep: fixedStep,
      nowMs: fixedNowMs,
    });
    assert.equal(replayBlocked.valid, false, "Same TOTP time step replay must be rejected");

    // ── 2. Verify schema tables & columns exist ──
    const userCols = await query("PRAGMA table_info(users)");
    for (const col of [
      "totp_secret_enc",
      "totp_pending_secret_enc",
      "totp_enabled",
      "totp_enabled_at",
      "totp_last_step",
    ]) {
      assert.ok(userCols.some((c) => c.name === col), `users.${col} column should exist`);
    }
    assert.ok(
      await get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_backup_codes'"),
      "user_backup_codes table should exist",
    );
    assert.ok(
      await get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auth_2fa_challenges'"),
      "auth_2fa_challenges table should exist",
    );

    // ── 3. Sign in as Admin & create a Technician account ──
    const adminLogin = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "admin1234",
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.data.user.totpEnabled, false);
    const adminToken = adminLogin.data.token;

    // Unlock Admin PIN
    const pinUnlock = await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "1234" }, adminToken);
    assert.equal(pinUnlock.status, 200);

    const rolesRes = await reqJson("GET", "/api/admin/roles", undefined, adminToken);
    const techRole = rolesRes.data.roles.find((r) => r.name.toLowerCase().includes("tech"));
    assert.ok(techRole, "Technician role should exist");

    const createTech = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "samtech",
        display_name: "Sam FieldTech",
        role_id: techRole.id,
        password: "TechPassword1!",
        email: "sam@example.com",
      },
      adminToken,
    );
    assert.equal(createTech.status, 201);
    const techId = createTech.data.user.id;
    assert.equal(createTech.data.user.totp_enabled, false);

    // ── 4. Self-service Email Update (PUT /api/auth/email) ──
    // Admin cannot clear email
    const adminClearEmail = await reqJson("PUT", "/api/auth/email", { email: null }, adminToken);
    assert.equal(adminClearEmail.status, 400, "Admin cannot clear required recovery email");

    // Admin duplicate email rejected with 409
    const adminDupEmail = await reqJson("PUT", "/api/auth/email", { email: "SAM@example.com" }, adminToken);
    assert.equal(adminDupEmail.status, 409, "Case-insensitive duplicate email must return 409");

    // Admin sets valid email
    const adminSetEmail = await reqJson("PUT", "/api/auth/email", { email: "owner@rikin.test" }, adminToken);
    assert.equal(adminSetEmail.status, 200);
    assert.equal(adminSetEmail.data.email, "owner@rikin.test");

    // Tech logs in (two devices for active session testing) and updates/clears email
    const techLogin1 = await reqJson("POST", "/api/auth/login", {
      username: "samtech",
      password: "TechPassword1!",
    });
    assert.equal(techLogin1.status, 200);
    const techToken1 = techLogin1.data.token;

    const techLogin2 = await reqJson("POST", "/api/auth/login", {
      username: "samtech",
      password: "TechPassword1!",
    });
    assert.equal(techLogin2.status, 200);
    const techToken2 = techLogin2.data.token;

    const techUpdateEmail = await reqJson("PUT", "/api/auth/email", { email: "sam.new@rikin.test" }, techToken1);
    assert.equal(techUpdateEmail.status, 200);
    const syncedTechRow = await get("SELECT email FROM technicians WHERE user_id = ?", [techId]);
    assert.equal(syncedTechRow?.email, "sam.new@rikin.test", "technicians.email should stay synced");

    const techClearEmail = await reqJson("PUT", "/api/auth/email", { email: null }, techToken1);
    assert.equal(techClearEmail.status, 200, "Field technician can clear optional email");
    assert.equal(techClearEmail.data.email, null);

    // ── 5. Self-service Active Sessions (GET/DELETE /api/auth/sessions) ──
    const techSessionsRes = await reqJson("GET", "/api/auth/sessions", undefined, techToken1);
    assert.equal(techSessionsRes.status, 200);
    assert.equal(techSessionsRes.data.sessions.length, 2, "Tech should have 2 active sessions");
    const currentSession = techSessionsRes.data.sessions.find((s) => s.is_current);
    const otherSession = techSessionsRes.data.sessions.find((s) => !s.is_current);
    assert.ok(currentSession && otherSession);

    // Cross-user ownership check: Tech cannot revoke Admin's session
    const adminSessionsRes = await reqJson("GET", "/api/auth/sessions", undefined, adminToken);
    const adminSessionId = adminSessionsRes.data.sessions[0].id;
    const crossRevoke = await reqJson("DELETE", `/api/auth/sessions/${adminSessionId}`, undefined, techToken1);
    assert.equal(crossRevoke.status, 404, "Users must never be able to revoke another user's session");

    // Sign out other devices
    const signOutOthers = await reqJson("DELETE", "/api/auth/sessions", undefined, techToken1);
    assert.equal(signOutOthers.status, 200);
    assert.equal(signOutOthers.data.revokedCount, 1);

    // Revoked session token2 is no longer authenticated
    const techMe2 = await reqJson("GET", "/api/auth/me", undefined, techToken2);
    assert.equal(techMe2.data.authenticated, false);
    const techMe1 = await reqJson("GET", "/api/auth/me", undefined, techToken1);
    assert.equal(techMe1.data.authenticated, true);

    // ── 6. Tech 2FA Setup, Enable, Encrypted Secret, 8 Hashed Backup Codes ──
    const setupRes = await reqJson("POST", "/api/auth/2fa/setup", {}, techToken1);
    assert.equal(setupRes.status, 200);
    assert.ok(setupRes.data.secret && setupRes.data.secret.length >= 24);
    assert.ok(setupRes.data.otpauthUrl.startsWith("otpauth://totp/"));

    const techDbPending = await get("SELECT totp_pending_secret_enc, totp_secret_enc, totp_enabled FROM users WHERE id = ?", [
      techId,
    ]);
    assert.ok(techDbPending.totp_pending_secret_enc, "Pending secret should be stored encrypted");
    assert.ok(
      !techDbPending.totp_pending_secret_enc.includes(setupRes.data.secret),
      "TOTP secret must never be stored in plaintext in SQLite",
    );
    assert.equal(Number(techDbPending.totp_enabled), 0);

    // Reject wrong 6-digit code
    const badEnable = await reqJson("POST", "/api/auth/2fa/enable", { code: "000000" }, techToken1);
    if (badEnable.status === 200) {
      // astronomically unlikely 1-in-1,000,000 collision; guard just in case
      assert.fail("Unexpected collision with 000000");
    } else {
      assert.equal(badEnable.status, 400);
    }

    // Enable with valid TOTP code for current step
    const currentStep = Math.floor(Date.now() / 1000 / 30);
    const validEnableCode = generateTotpCode(setupRes.data.secret, currentStep);
    const enableRes = await reqJson("POST", "/api/auth/2fa/enable", { code: validEnableCode }, techToken1);
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.data.enabled, true);
    assert.equal(enableRes.data.backupCodes.length, 8, "Should return exactly 8 one-time backup codes");
    for (const bc of enableRes.data.backupCodes) {
      assert.match(bc, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/, `Backup code ${bc} must match XXXXX-XXXXX format`);
    }

    // Verify backup codes are hashed (no plaintext in DB)
    const storedCodes = await query("SELECT code_salt, code_hash, used_at FROM user_backup_codes WHERE user_id = ?", [
      techId,
    ]);
    assert.equal(storedCodes.length, 8);
    for (const row of storedCodes) {
      assert.ok(!enableRes.data.backupCodes.includes(row.code_hash), "Backup code must be stored hashed");
    }

    // ── 7. Two-Step Login Challenge (No Session Cookie Before 2FA) + Replay Rejection + Backup Code ──
    const step1Login = await reqJson("POST", "/api/auth/login", {
      username: "samtech",
      password: "TechPassword1!",
    });
    assert.equal(step1Login.status, 200);
    assert.equal(step1Login.data.requiresTwoFactor, true);
    assert.ok(step1Login.data.challengeToken);
    assert.equal(step1Login.data.token, undefined, "Must NOT issue session token before 2FA verification");
    assert.equal(step1Login.headers.get("set-cookie"), null, "Must NOT set session cookie before 2FA verification");

    // Replaying the exact same TOTP code used at enable time in the same 30s step MUST fail!
    const replayLogin = await reqJson("POST", "/api/auth/login/verify-2fa", {
      challenge_token: step1Login.data.challengeToken,
      code: validEnableCode,
    });
    assert.equal(replayLogin.status, 401, "Replaying same TOTP step must be rejected");

    // Next-step TOTP code (+1 window tolerance) succeeds and issues a 30-day session cookie!
    const nextStepCode = generateTotpCode(setupRes.data.secret, currentStep + 1);
    const verifyTotpLogin = await reqJson("POST", "/api/auth/login/verify-2fa", {
      challenge_token: step1Login.data.challengeToken,
      code: nextStepCode,
    });
    assert.equal(verifyTotpLogin.status, 200);
    assert.ok(verifyTotpLogin.data.token);
    assert.equal(verifyTotpLogin.data.user.totpEnabled, true);
    assert.ok(verifyTotpLogin.headers.get("set-cookie")?.includes("rikin_session="));

    // Reusing the same challenge token must fail
    const reuseChallenge = await reqJson("POST", "/api/auth/login/verify-2fa", {
      challenge_token: step1Login.data.challengeToken,
      code: nextStepCode,
    });
    assert.equal(reuseChallenge.status, 401);

    // Login using a single-use backup code
    const step1BackupLogin = await reqJson("POST", "/api/auth/login", {
      username: "samtech",
      password: "TechPassword1!",
    });
    assert.equal(step1BackupLogin.status, 200);
    const firstBackupCode = enableRes.data.backupCodes[0];
    const verifyBackupLogin = await reqJson("POST", "/api/auth/login/verify-2fa", {
      challenge_token: step1BackupLogin.data.challengeToken,
      code: firstBackupCode,
      use_backup_code: true,
    });
    assert.equal(verifyBackupLogin.status, 200);
    assert.equal(verifyBackupLogin.data.backupCodesRemaining, 7, "Remaining backup codes should decrement to 7");
    const techTokenAfterBackup = verifyBackupLogin.data.token;

    // Reusing the same backup code MUST fail
    const step1BackupReuse = await reqJson("POST", "/api/auth/login", {
      username: "samtech",
      password: "TechPassword1!",
    });
    const reuseBackup = await reqJson("POST", "/api/auth/login/verify-2fa", {
      challenge_token: step1BackupReuse.data.challengeToken,
      code: firstBackupCode,
      use_backup_code: true,
    });
    assert.equal(reuseBackup.status, 401, "Consumed backup code must not work a second time");

    // Verify 2FA status reflects 7 remaining codes
    const statusRes = await reqJson("GET", "/api/auth/2fa/status", undefined, techTokenAfterBackup);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.data.enabled, true);
    assert.equal(statusRes.data.backupCodesRemaining, 7);

    // ── 8. Admin Reset 2FA (PIN-gated, self-reset blocked, revokes target sessions) ──
    const adminRow = await get("SELECT id FROM users WHERE lower(username) = 'admin'");
    const selfReset2fa = await reqJson("POST", `/api/admin/users/${adminRow.id}/reset-2fa`, {}, adminToken);
    assert.equal(selfReset2fa.status, 400, "Admin must not reset own 2FA via admin rescue route");
    assert.equal(selfReset2fa.data.code, "SELF_RESET_FORBIDDEN");

    // Lock Admin PIN -> reset-2fa must return 403
    await reqJson("POST", "/api/auth/lock-admin-pin", {}, adminToken);
    const lockedReset2fa = await reqJson("POST", `/api/admin/users/${techId}/reset-2fa`, {}, adminToken);
    assert.equal(lockedReset2fa.status, 403, "Admin Reset 2FA must require unlocked Admin PIN");

    // Re-unlock Admin PIN and execute Reset 2FA for Sam
    await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "1234" }, adminToken);
    const adminReset2fa = await reqJson("POST", `/api/admin/users/${techId}/reset-2fa`, {}, adminToken);
    assert.equal(adminReset2fa.status, 200);

    // Sam's sessions are revoked and 2FA is disabled
    const techMeAfterReset = await reqJson("GET", "/api/auth/me", undefined, techTokenAfterBackup);
    assert.equal(techMeAfterReset.data.authenticated, false, "Admin Reset 2FA must revoke all target sessions");
    const techLoginAfterReset = await reqJson("POST", "/api/auth/login", {
      username: "samtech",
      password: "TechPassword1!",
    });
    assert.equal(techLoginAfterReset.status, 200);
    assert.equal(techLoginAfterReset.data.requiresTwoFactor, undefined, "2FA should now be disabled");
    assert.equal(techLoginAfterReset.data.user.totpEnabled, false);

    // ── 9. Self-service Disable 2FA flow (re-enable then self-disable with backup code) ──
    const techFreshToken = techLoginAfterReset.data.token;
    const setup2 = await reqJson("POST", "/api/auth/2fa/setup", {}, techFreshToken);
    const enable2 = await reqJson(
      "POST",
      "/api/auth/2fa/enable",
      { code: generateTotpCode(setup2.data.secret) },
      techFreshToken,
    );
    assert.equal(enable2.status, 200);
    const disableSelf = await reqJson(
      "POST",
      "/api/auth/2fa/disable",
      {
        current_password: "TechPassword1!",
        code: enable2.data.backupCodes[0],
      },
      techFreshToken,
    );
    assert.equal(disableSelf.status, 200);
    assert.equal(disableSelf.data.enabled, false);

    // ── 10. Admin Security Audit Log API (JSON filtering, CSV export, zero secret leakage) ──
    const auditJson = await reqJson("GET", "/api/admin/audit-log?limit=50", undefined, adminToken);
    assert.equal(auditJson.status, 200);
    assert.ok(auditJson.data.entries.length >= 6);
    const loggedActions = new Set(auditJson.data.entries.map((e) => e.action));
    for (const expectedAction of [
      "self_email_updated",
      "self_session_revoked",
      "totp_enabled",
      "totp_backup_code_used",
      "admin_totp_reset",
      "totp_disabled",
    ]) {
      assert.ok(loggedActions.has(expectedAction), `Audit log should record ${expectedAction}`);
    }

    // Filter by action
    const filteredAudit = await reqJson("GET", "/api/admin/audit-log?action=admin_totp_reset", undefined, adminToken);
    assert.equal(filteredAudit.status, 200);
    assert.equal(filteredAudit.data.entries.length, 1);
    assert.equal(filteredAudit.data.entries[0].target_username, "samtech");

    // Verify ZERO secrets/passwords/TOTP keys/backup codes appear anywhere in auth_audit_log
    const rawAuditRows = await query("SELECT metadata_json FROM auth_audit_log");
    const allMetaText = rawAuditRows.map((r) => r.metadata_json).join("\n");
    assert.ok(!allMetaText.includes(setupRes.data.secret), "Audit log must never contain TOTP secret");
    assert.ok(!allMetaText.includes(setup2.data.secret), "Audit log must never contain TOTP secret");
    assert.ok(!allMetaText.includes(firstBackupCode), "Audit log must never contain backup code");
    assert.ok(!allMetaText.includes("TechPassword1!"), "Audit log must never contain passwords");

    // CSV export
    const csvRes = await reqRaw("GET", "/api/admin/audit-log?format=csv&limit=50", undefined, adminToken);
    assert.equal(csvRes.status, 200);
    assert.ok((csvRes.headers.get("content-type") || "").includes("text/csv"));
    const csvText = await csvRes.text();
    assert.ok(csvText.startsWith("Timestamp,Action,Actor,Target Username,Target Name,Details"));
    assert.ok(csvText.includes("admin_totp_reset"));
    assert.ok(csvText.includes("totp_enabled"));

    closeLocalDatabase();
  } finally {
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevUploads === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = prevUploads;
    if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    if (prevAdminPw === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPw;
    if (prevAdminPin === undefined) delete process.env.ADMIN_PIN;
    else process.env.ADMIN_PIN = prevAdminPin;
    rmSync(dir, { recursive: true, force: true });
  }
});
