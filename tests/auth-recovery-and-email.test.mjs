import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Auth recovery, users.email rules, PIN-gated admin reset, forced password change & forgot-password flow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-auth-recovery-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  const prevAdminPw = process.env.ADMIN_PASSWORD;
  const prevAdminPin = process.env.ADMIN_PIN;

  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-auth-recovery-encryption-key-256b";
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PIN;

  try {
    const { closeLocalDatabase, initDB, openLocalDatabase, get, query, run } = await import("../src/server/db.ts");
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const {
      ensureAuthRbacSchema,
      createUserSession,
      createPasswordResetToken,
      clearPasswordResetRateLimitForTests,
    } = await import("../src/server/lib/auth-store.ts");
    const { sha256Hex } = await import("../src/server/lib/crypto.ts");

    clearPasswordResetRateLimitForTests();

    const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(sqlite);
    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();

    const reqJson = async (method, path, body, token) => {
      const headers = { "X-Requested-With": "Rikin" };
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const init = { method, headers };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await app.request(new Request(`http://localhost${path}`, init));
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    };

    // ── 1. Verify schema columns & tables exist ──
    const userCols = await query("PRAGMA table_info(users)");
    assert.ok(userCols.some((c) => c.name === "email"), "users.email column should exist");
    assert.ok(userCols.some((c) => c.name === "must_change_password"), "users.must_change_password column should exist");

    const resetTable = await get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'password_reset_tokens'");
    assert.ok(resetTable, "password_reset_tokens table should exist");
    const auditTable = await get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auth_audit_log'");
    assert.ok(auditTable, "auth_audit_log table should exist");

    // ── 2. Existing email-less Admin login works normally, and must_change_password === 1
    //       still allows login, gates workspace APIs until changed, and restores full session once cleared ──
    const adminRow = await get("SELECT id, username, email, must_change_password FROM users WHERE lower(username) = 'admin'");
    assert.ok(adminRow, "Seeded admin should exist");
    assert.equal(adminRow.email, null, "Seeded admin initially has no email");

    // Normal login works for existing email-less Admin
    const normalAdminLogin = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "admin1234",
    });
    assert.equal(normalAdminLogin.status, 200, "Existing email-less Admin must log in normally");
    assert.equal(normalAdminLogin.data.user.mustChangePassword, false);
    const jobsNormal = await reqJson("GET", "/api/jobs", undefined, normalAdminLogin.data.token);
    assert.equal(jobsNormal.status, 200);

    // Flag the email-less Admin with must_change_password = 1 (simulating forced rotation)
    await run("UPDATE users SET must_change_password = 1 WHERE id = ?", [adminRow.id]);

    const adminLogin1 = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "admin1234",
    });
    assert.equal(adminLogin1.status, 200, "Email-less Admin with must_change_password=1 must still log in cleanly");
    assert.equal(adminLogin1.data.user.mustChangePassword, true);
    const adminToken = adminLogin1.data.token;
    assert.ok(adminToken);

    // /api/auth/me works while must_change_password = 1
    const meBlocked = await reqJson("GET", "/api/auth/me", undefined, adminToken);
    assert.equal(meBlocked.status, 200);
    assert.equal(meBlocked.data.user.mustChangePassword, true);

    // Workspace APIs are blocked with 403 PASSWORD_CHANGE_REQUIRED
    const blockedJobs = await reqJson("GET", "/api/jobs", undefined, adminToken);
    assert.equal(blockedJobs.status, 403);
    assert.equal(blockedJobs.data.code, "PASSWORD_CHANGE_REQUIRED");

    // Reusing the temporary/default password is rejected
    const samePwRes = await reqJson(
      "POST",
      "/api/auth/change-password",
      { current_password: "admin1234", new_password: "admin1234" },
      adminToken,
    );
    assert.equal(samePwRes.status, 400);

    // Change password via POST /api/auth/change-password clears must_change_password and unlocks workspace
    const changePwRes = await reqJson(
      "POST",
      "/api/auth/change-password",
      { current_password: "admin1234", new_password: "AdminStrong!2026" },
      adminToken,
    );
    assert.equal(changePwRes.status, 200);

    const meCleared = await reqJson("GET", "/api/auth/me", undefined, adminToken);
    assert.equal(meCleared.status, 200);
    assert.equal(meCleared.data.user.mustChangePassword, false);
    assert.ok(meCleared.data.user.sessionExpiresAt, "Session remains valid & offline-cacheable after password change");
    assert.ok(meCleared.data.user.effectivePermissions, "Effective permissions preserved for offline session caching");

    // Workspace API now succeeds (and email-less Admin can still log in again without email!)
    const jobsAfterClear = await reqJson("GET", "/api/jobs", undefined, adminToken);
    assert.equal(jobsAfterClear.status, 200);

    const reloginAdmin = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "AdminStrong!2026",
    });
    assert.equal(reloginAdmin.status, 200, "Existing email-less Admin login is never blocked");
    const unlockedAdminToken = reloginAdmin.data.token;

    // ── 3. Unlock Admin PIN & test role-based email validation + case-insensitive uniqueness ──
    const unlockPin = await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "1234" }, unlockedAdminToken);
    assert.equal(unlockPin.status, 200);

    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin'");
    const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician'");

    // Creating a new Admin without email is rejected
    const adminNoEmail = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "admin2",
        display_name: "Second Admin",
        role_id: adminRole.id,
        password: "Password123",
      },
      unlockedAdminToken,
    );
    assert.equal(adminNoEmail.status, 400, "Admin creation without email must be rejected");

    // Creating a new Admin with invalid email is rejected
    const adminBadEmail = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "admin2",
        display_name: "Second Admin",
        role_id: adminRole.id,
        password: "Password123",
        email: "not-an-email",
      },
      unlockedAdminToken,
    );
    assert.equal(adminBadEmail.status, 400);

    // Creating a new Admin with valid email succeeds
    const admin2Res = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "admin2",
        display_name: "Second Admin",
        role_id: adminRole.id,
        password: "Password123",
        email: "Owner@AcmeHVAC.com",
      },
      unlockedAdminToken,
    );
    assert.equal(admin2Res.status, 201);
    assert.equal(admin2Res.data.user.email, "owner@acmehvac.com", "Email normalized to lowercase");

    // Creating a Technician WITHOUT email succeeds (optional for tech)
    const techNoEmailRes = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "tech_noemail",
        display_name: "Tech Without Email",
        role_id: techRole.id,
        password: "TechPassword1",
      },
      unlockedAdminToken,
    );
    assert.equal(techNoEmailRes.status, 201);
    assert.equal(techNoEmailRes.data.user.email, null);
    const techNoEmailId = techNoEmailRes.data.user.id;

    // Creating a Technician WITH email succeeds and syncs technicians.email
    const techWithEmailRes = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "tech_alice",
        display_name: "Alice Tech",
        role_id: techRole.id,
        password: "TechPassword1",
        email: "Alice@AcmeHVAC.com",
      },
      unlockedAdminToken,
    );
    assert.equal(techWithEmailRes.status, 201);
    assert.equal(techWithEmailRes.data.user.email, "alice@acmehvac.com");
    assert.equal(techWithEmailRes.data.user.technician_email, "alice@acmehvac.com");
    const techAliceId = techWithEmailRes.data.user.id;

    // Case-insensitive duplicate email is rejected with 409
    const dupEmailRes = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "tech_dup",
        display_name: "Dup Tech",
        role_id: techRole.id,
        password: "TechPassword1",
        email: "ALICE@acmehvac.com",
      },
      unlockedAdminToken,
    );
    assert.equal(dupEmailRes.status, 409, "Case-insensitive duplicate email must be rejected");

    // Editing an existing email-less Admin profile requires adding a valid email
    const editAdminWithoutEmail = await reqJson(
      "PUT",
      `/api/admin/users/${adminRow.id}`,
      { display_name: "Primary System Admin" },
      unlockedAdminToken,
    );
    assert.equal(editAdminWithoutEmail.status, 400, "Editing Admin profile without email must require valid email");

    const editAdminWithEmail = await reqJson(
      "PUT",
      `/api/admin/users/${adminRow.id}`,
      { display_name: "Primary System Admin", email: "admin@acmehvac.com" },
      unlockedAdminToken,
    );
    assert.equal(editAdminWithEmail.status, 200);
    assert.equal(editAdminWithEmail.data.user.email, "admin@acmehvac.com");

    // ── 4. Admin one-click password reset endpoint & guardrails ──
    // Self-reset disallowed (400)
    const selfResetRes = await reqJson(
      "POST",
      `/api/admin/users/${adminRow.id}/reset-password`,
      {},
      unlockedAdminToken,
    );
    assert.equal(selfResetRes.status, 400);
    assert.equal(selfResetRes.data.code, "SELF_RESET_FORBIDDEN");

    // Tech user cannot call admin reset (403)
    const techLogin = await reqJson("POST", "/api/auth/login", {
      username: "tech_noemail",
      password: "TechPassword1",
    });
    assert.equal(techLogin.status, 200);
    const techSessionToken = techLogin.data.token;

    const techTriesReset = await reqJson(
      "POST",
      `/api/admin/users/${techAliceId}/reset-password`,
      {},
      techSessionToken,
    );
    assert.equal(techTriesReset.status, 403);

    // Locked Admin (without PIN step-up) is rejected (403 ADMIN_PIN_REQUIRED)
    const lockedAdminSess = await createUserSession({ userId: adminRow.id });
    const lockedReset = await reqJson(
      "POST",
      `/api/admin/users/${techNoEmailId}/reset-password`,
      {},
      lockedAdminSess.rawToken,
    );
    assert.equal(lockedReset.status, 403);
    assert.equal(lockedReset.data.code, "ADMIN_PIN_REQUIRED");

    // Unlocked Admin resets tech_noemail password
    const resetRes = await reqJson(
      "POST",
      `/api/admin/users/${techNoEmailId}/reset-password`,
      {},
      unlockedAdminToken,
    );
    assert.equal(resetRes.status, 200);
    const tempPassword = resetRes.data.tempPassword;
    assert.equal(typeof tempPassword, "string");
    assert.equal(tempPassword.length, 12, "Temp password must be 12 characters");
    assert.ok(!/[0Oo1lI]/.test(tempPassword), `Temp password must avoid ambiguous chars: ${tempPassword}`);

    // All existing sessions for tech_noemail were immediately revoked
    const revokedMe = await reqJson("GET", "/api/auth/me", undefined, techSessionToken);
    assert.equal(revokedMe.data.authenticated, false, "Existing tech session must be revoked on admin reset");

    // Audit log recorded the reset WITHOUT plaintext temp password
    const resetAudit = await get(
      "SELECT action, actor_username, target_user_id, metadata_json FROM auth_audit_log WHERE target_user_id = ? AND action = 'admin_password_reset' ORDER BY created_at DESC LIMIT 1",
      [techNoEmailId],
    );
    assert.ok(resetAudit, "admin_password_reset audit log entry must exist");
    assert.equal(resetAudit.actor_username, "admin");
    assert.ok(!resetAudit.metadata_json.includes(tempPassword), "Audit log must never contain plaintext temp password");

    // Manual password update via PUT /api/admin/users/:id also logs to auth_audit_log without plaintext
    const manualPwRes = await reqJson(
      "PUT",
      `/api/admin/users/${techAliceId}`,
      { password: "ManualSetPassword99" },
      unlockedAdminToken,
    );
    assert.equal(manualPwRes.status, 200);
    const manualAudit = await get(
      "SELECT action, metadata_json FROM auth_audit_log WHERE target_user_id = ? AND action = 'admin_password_set' ORDER BY created_at DESC LIMIT 1",
      [techAliceId],
    );
    assert.ok(manualAudit, "Manual admin password update must be audit logged");
    assert.ok(!manualAudit.metadata_json.includes("ManualSetPassword99"), "Manual password must never appear in audit log");

    // Tech logs in with temp password -> mustChangePassword === true, blocked until changed
    const techTempLogin = await reqJson("POST", "/api/auth/login", {
      username: "tech_noemail",
      password: tempPassword,
    });
    assert.equal(techTempLogin.status, 200);
    assert.equal(techTempLogin.data.user.mustChangePassword, true);
    const techTempToken = techTempLogin.data.token;

    const techBlockedWorkspace = await reqJson("GET", "/api/jobs", undefined, techTempToken);
    assert.equal(techBlockedWorkspace.status, 403);
    assert.equal(techBlockedWorkspace.data.code, "PASSWORD_CHANGE_REQUIRED");

    const techChangePw = await reqJson(
      "POST",
      "/api/auth/change-password",
      { current_password: tempPassword, new_password: "TechPermanent#2026" },
      techTempToken,
    );
    assert.equal(techChangePw.status, 200);

    const techAfterClearMe = await reqJson("GET", "/api/auth/me", undefined, techTempToken);
    assert.equal(techAfterClearMe.data.user.mustChangePassword, false);

    // ── 5. Self-service Forgot Password & Reset Password (30-min single-use SHA-256 token) ──
    const forgotUnknown = await reqJson("POST", "/api/auth/forgot-password", {
      identifier: "nobody@unknown.example",
    });
    assert.equal(forgotUnknown.status, 200);

    const forgotNoEmailTech = await reqJson("POST", "/api/auth/forgot-password", {
      identifier: "tech_noemail",
    });
    assert.equal(forgotNoEmailTech.status, 200);
    assert.equal(
      forgotNoEmailTech.data.message,
      forgotUnknown.data.message,
      "Forgot-password must return identical generic message to prevent enumeration",
    );

    // Request reset for tech_alice (who has an email)
    const forgotAlice = await reqJson("POST", "/api/auth/forgot-password", {
      identifier: "ALICE@acmehvac.com",
    });
    assert.equal(forgotAlice.status, 200);
    assert.equal(forgotAlice.data.message, forgotUnknown.data.message);

    // Verify token row created in password_reset_tokens with SHA-256 hash (~30 min expiry)
    const aliceTokenRow = await get(
      "SELECT id, token_hash, expires_at, used_at FROM password_reset_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 1",
      [techAliceId],
    );
    assert.ok(aliceTokenRow, "Reset token row must be created for user with email");
    assert.equal(aliceTokenRow.token_hash.length, 64, "token_hash must be SHA-256 hex (64 chars)");
    assert.equal(aliceTokenRow.used_at, null);
    const ttlMs = Date.parse(aliceTokenRow.expires_at) - Date.now();
    assert.ok(ttlMs > 25 * 60 * 1000 && ttlMs <= 31 * 60 * 1000, "Reset token TTL should be ~30 minutes");

    // Sign Alice in so we can verify session revocation on self-service reset
    const aliceSessBeforeReset = await reqJson("POST", "/api/auth/login", {
      username: "tech_alice",
      password: "ManualSetPassword99",
    });
    assert.equal(aliceSessBeforeReset.status, 200);

    // Create a known token directly via createPasswordResetToken to test redemption, single-use, and expiry
    const { rawToken: validRawToken } = await createPasswordResetToken(techAliceId, 30);
    const storedHashRow = await get("SELECT token_hash FROM password_reset_tokens WHERE token_hash = ?", [
      sha256Hex(validRawToken),
    ]);
    assert.ok(storedHashRow, "Raw token must be stored only as SHA-256 hash");

    // Redeem token via POST /api/auth/reset-password
    const redeemRes = await reqJson("POST", "/api/auth/reset-password", {
      token: validRawToken,
      new_password: "AliceNewSecret!2026",
    });
    assert.equal(redeemRes.status, 200);

    // Previous session for Alice was revoked
    const aliceMeRevoked = await reqJson("GET", "/api/auth/me", undefined, aliceSessBeforeReset.data.token);
    assert.equal(aliceMeRevoked.data.authenticated, false);

    // Reusing the same token fails (single-use enforcement)
    const reuseRes = await reqJson("POST", "/api/auth/reset-password", {
      token: validRawToken,
      new_password: "AnotherPassword123",
    });
    assert.equal(reuseRes.status, 400);

    // Expired token is rejected
    const { rawToken: expiredToken } = await createPasswordResetToken(techAliceId, -5);
    const expiredRes = await reqJson("POST", "/api/auth/reset-password", {
      token: expiredToken,
      new_password: "AnotherPassword123",
    });
    assert.equal(expiredRes.status, 400);

    // Alice can log in with her newly reset password
    const aliceNewLogin = await reqJson("POST", "/api/auth/login", {
      username: "tech_alice",
      password: "AliceNewSecret!2026",
    });
    assert.equal(aliceNewLogin.status, 200);
    assert.equal(aliceNewLogin.data.user.mustChangePassword, false);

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
