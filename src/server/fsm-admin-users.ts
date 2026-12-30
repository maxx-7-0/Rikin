import type { Context } from "hono";
import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { get, query, run, runInTransactionSync } from "./db.js";
import { getRuntimeConfig } from "./config.js";
import {
  ALL_PERMISSION_KEYS,
  PERMISSIONS_CATALOG,
  canUserOptInAboveRole,
  getDefaultLandingRoute,
  isValidPermissionKey,
  syncConsolidatedPermissionRecord,
  type PermissionKey,
} from "../shared/permissions.js";
import {
  buildTotpOtpAuthUri,
  generateTemporaryPassword,
  generateTotpSecret,
  hashSecret,
  verifySecret,
  verifyTotpCode,
} from "./lib/crypto.js";
import {
  TWO_FACTOR_CHALLENGE_MAX_ATTEMPTS,
  buildSessionCookieHeader,
  checkAndRecordPasswordResetRateLimit,
  checkAuthLockout,
  consumePasswordResetToken,
  consumeTwoFactorChallenge,
  consumeUserBackupCode,
  countActiveAdminUsers,
  countRemainingBackupCodes,
  createPasswordResetToken,
  createTwoFactorChallenge,
  createUserSession,
  disableUserTotp,
  ensureAuthRbacSchema,
  extractRequestIp,
  extractRequestUserAgent,
  extractSessionTokenFromContext,
  getRolePermissionsMap,
  getUserEffectivePermissions,
  incrementTwoFactorChallengeAttempts,
  invalidateUserPasswordResetTokens,
  isEmailRequiredRoleName,
  isRequestSecure,
  isValidEmail,
  lockAdminSudoWindow,
  lookupTwoFactorChallenge,
  normalizeEmail,
  normalizeUsername,
  recordAuthAttempt,
  recordAuthAuditLog,
  replaceUserBackupCodes,
  revokeAllUserSessions,
  revokeSessionByToken,
  unlockAdminSudoWindow,
  verifyAdminPinForUser,
  type AuthenticatedSession,
} from "./lib/auth-store.js";
import { decryptSecretValue, encryptSecretValue } from "./fsm-auth-webhooks.js";
import { deliverEmailWithFallback } from "./lib/notifications.js";
import {
  deactivateTechnicianForDeletedUser,
  syncUserTechnicianProfile,
} from "./lib/technician-sync.js";
import { emitRealtimeEvent } from "./lib/realtime-bus.js";
import { checkPermission, getSessionFromContext } from "./middleware/permissions.js";
import { isAccountingActive } from "./services/bigcapitalSync.js";

const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });
const OkSchema = z.object({ ok: z.boolean() });
const IdParam = z.object({ id: z.string().uuid() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

export const fsmAdminUsersApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

function formatClientSessionUser(session: AuthenticatedSession) {
  return {
    userId: session.userId,
    username: session.username,
    email: session.email,
    displayName: session.displayName,
    name: session.displayName,
    roleId: session.roleId,
    roleName: session.roleName,
    role: session.role,
    isSystemAdmin: session.isSystemAdmin,
    technicianId: session.technicianId,
    assignedBoxId: session.assignedBoxId,
    mustChangePassword: session.mustChangePassword,
    totpEnabled: session.totpEnabled,
    effectivePermissions: session.effectivePermissions,
    adminUnlocked: session.adminUnlocked,
    adminUnlockedUntil: session.adminUnlockedUntil,
    expires_at: session.adminUnlockedUntil,
    sessionExpiresAt: session.sessionExpiresAt,
    defaultOfflineStorage: Boolean(session.defaultOfflineStorage),
    default_offline_storage: Boolean(session.defaultOfflineStorage),
  };
}

function csvSafeCell(value: unknown): string {
  let str = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

async function recordRequestAuditLog(
  c: Context,
  params: Parameters<typeof recordAuthAuditLog>[0],
): Promise<void> {
  await recordAuthAuditLog({
    ...params,
    ipAddress: params.ipAddress ?? extractRequestIp(c),
    userAgent: params.userAgent ?? extractRequestUserAgent(c),
  });
}

async function safeTableCount(sql: string, params: unknown[]): Promise<number> {
  try {
    const row = await get<{ n: number }>(sql, params);
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

async function countUserHistoricalRecords(
  userId: string,
  technicianId: string | null,
  username: string,
): Promise<number> {
  const counts = await Promise.all([
    technicianId
      ? safeTableCount("SELECT COUNT(*) AS n FROM jobs WHERE technician_id = ?", [technicianId])
      : Promise.resolve(0),
    safeTableCount(
      "SELECT COUNT(*) AS n FROM ticket_payments WHERE collected_by_user_id = ? OR voided_by_user_id = ?",
      [userId, userId],
    ),
    safeTableCount(
      "SELECT COUNT(*) AS n FROM jobs WHERE service_report_published_by_user_id = ? OR service_report_sent_by_user_id = ?",
      [userId, userId],
    ),
    username
      ? safeTableCount("SELECT COUNT(*) AS n FROM job_audit_log WHERE lower(actor_name) = lower(?)", [username])
      : Promise.resolve(0),
    username
      ? safeTableCount("SELECT COUNT(*) AS n FROM ai_ingestion_logs WHERE lower(username) = lower(?)", [username])
      : Promise.resolve(0),
    technicianId
      ? safeTableCount("SELECT COUNT(*) AS n FROM parts_boxes WHERE technician_id = ?", [technicianId])
      : Promise.resolve(0),
  ]);
  return counts.reduce((sum, n) => sum + n, 0);
}

function resolvePublicBaseUrl(c: { req: { url: string; header: (name: string) => string | undefined } }): string {
  const configured = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured;
  }
  const forwardedProto = (c.req.header("x-forwarded-proto") || "").split(",")[0]?.trim();
  const forwardedHost = (c.req.header("x-forwarded-host") || c.req.header("host") || "")
    .split(",")[0]
    ?.trim();
  if (forwardedHost) {
    const proto = forwardedProto || (new URL(c.req.url).protocol.replace(":", "") || "http");
    return `${proto}://${forwardedHost}`;
  }
  return new URL(c.req.url).origin;
}

const GENERIC_FORGOT_PASSWORD_MESSAGE =
  "If an active account with an email address matches what you entered, a password reset link has been sent. If you are a technician without an email on file, ask dispatch or an administrator for a temporary password reset.";

// ════════════════════════════════════════════════════════════════════
// 1. AUTHENTICATION, 30-DAY SESSIONS & ADMIN STEP-UP PIN ("SUDO MODE")
// ════════════════════════════════════════════════════════════════════

fsmAdminUsersApp.openapi(
  createRoute({
    method: "get",
    path: "/api/auth/me",
    responses: { 200: { description: "Current authenticated user & effective permissions", content: json(z.any()) } },
  }),
  async (c) => {
    await ensureAuthRbacSchema();
    const session = await getSessionFromContext(c);
    const envAdminConfigured = (process.env.ADMIN_PIN || "").trim().length >= 4;
    const accountingEnabled = session ? await isAccountingActive() : false;
    return c.json(
      {
        rbacEnabled: true,
        envAdminConfigured,
        needsAdminSetup: false,
        authenticated: Boolean(session),
        accounting_enabled: accountingEnabled,
        user: session ? formatClientSessionUser(session) : null,
        effectivePermissions: session ? session.effectivePermissions : null,
        adminUnlocked: session ? session.adminUnlocked : false,
        adminUnlockedUntil: session ? session.adminUnlockedUntil : null,
        expires_at: session ? session.adminUnlockedUntil : null,
        sessionExpiresAt: session ? session.sessionExpiresAt : null,
        default_offline_storage: session ? Boolean(session.defaultOfflineStorage) : false,
        defaultOfflineStorage: session ? Boolean(session.defaultOfflineStorage) : false,
        can_manage_dispatch_notes: Boolean(
          session && (session.isSystemAdmin || session.effectivePermissions["action.jobs.dispatch_notes"] === true),
        ),
        permissionsCatalog: PERMISSIONS_CATALOG,
      },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/login",
    request: {
      body: {
        content: json(
          z.object({
            username: z.string().trim().min(1, "Username is required").max(64),
            password: z.string().min(1, "Password is required").max(128),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Authenticated with 30-day session cookie", content: json(z.any()) },
      401: { description: "Invalid credentials", content: json(ErrorSchema) },
      429: { description: "Too many failed attempts", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureAuthRbacSchema();
    const { username: rawUsername, password } = c.req.valid("json");
    const username = normalizeUsername(rawUsername);
    const ip = extractRequestIp(c);

    if (!username) {
      return c.json({ error: "Invalid username or password." }, 401);
    }

    const lockout = await checkAuthLockout({
      attemptType: "login",
      identifier: username,
      ipAddress: ip,
    });
    if (lockout.locked) {
      const mins = Math.max(1, Math.ceil(lockout.retryAfterSec / 60));
      c.header("Retry-After", String(lockout.retryAfterSec));
      return c.json(
        {
          error: `Too many failed sign-in attempts. Account temporarily locked for ${mins} minute${mins === 1 ? "" : "s"}.`,
          code: "RATE_LIMITED",
        },
        429,
      );
    }

    const userRow = await get<{
      id: string;
      username: string;
      email: string | null;
      display_name: string;
      role_id: string;
      role_name: string;
      technician_id: string | null;
      assigned_box_id: string | null;
      password_hash: string;
      is_active: number;
      must_change_password: number;
      totp_enabled: number;
      totp_secret_enc: string | null;
    }>(
      `SELECT u.id, u.username, u.email, u.display_name, u.role_id, r.name AS role_name,
              u.technician_id, u.assigned_box_id, u.password_hash, u.is_active,
              u.must_change_password, u.totp_enabled, u.totp_secret_enc
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE lower(u.username) = lower(?)`,
      [username],
    );

    let passwordValid = false;
    if (userRow && Number(userRow.is_active) === 1) {
      passwordValid = await verifySecret(password, userRow.password_hash);
    }

    if (!userRow || Number(userRow.is_active) !== 1 || !passwordValid) {
      await recordAuthAttempt({
        attemptType: "login",
        identifier: username,
        ipAddress: ip,
        success: false,
      });
      return c.json({ error: "Invalid username or password." }, 401);
    }

    // Two-Factor Authentication step: never mint a session cookie before TOTP/backup verification
    if (Number(userRow.totp_enabled) === 1 && userRow.totp_secret_enc) {
      const challenge = await createTwoFactorChallenge(userRow.id);
      return c.json(
        {
          requiresTwoFactor: true,
          challengeToken: challenge.rawToken,
          challengeExpiresAt: challenge.expiresAt,
          username: userRow.username,
          displayName: userRow.display_name,
        },
        200,
      );
    }

    await recordAuthAttempt({
      attemptType: "login",
      identifier: username,
      ipAddress: ip,
      success: true,
    });

    const created = await createUserSession({
      userId: userRow.id,
      userAgent: c.req.header("user-agent") || "",
      ipAddress: ip,
    });

    const { effectivePermissions } = await getUserEffectivePermissions(userRow.id, userRow.role_id);
    const isSystemAdmin = userRow.role_name.trim().toLowerCase() === "admin";
    if (isSystemAdmin) effectivePermissions["action.users.manage"] = true;
    const roleMeta = await get<{ default_offline_storage: number }>(
      "SELECT default_offline_storage FROM roles WHERE id = ?",
      [userRow.role_id],
    );

    const sessionUser: AuthenticatedSession = {
      sessionId: created.sessionId,
      userId: userRow.id,
      username: userRow.username,
      email: normalizeEmail(userRow.email),
      displayName: userRow.display_name,
      name: userRow.display_name,
      roleId: userRow.role_id,
      roleName: userRow.role_name,
      role: isSystemAdmin
        ? "admin"
        : userRow.role_name.toLowerCase().includes("tech")
          ? "technician"
          : "dispatcher",
      isSystemAdmin,
      technicianId: userRow.technician_id || null,
      assignedBoxId: userRow.assigned_box_id || null,
      mustChangePassword: Number(userRow.must_change_password) === 1,
      totpEnabled: false,
      effectivePermissions,
      adminUnlocked: false,
      adminUnlockedUntil: null,
      sessionExpiresAt: created.expiresAt,
      authSource: "cookie",
      defaultOfflineStorage: Number(roleMeta?.default_offline_storage ?? 0) === 1,
    };

    const cookieHeader = buildSessionCookieHeader(created.rawToken, isRequestSecure(c), false);
    c.header("Set-Cookie", cookieHeader);

    const landingRoute = getDefaultLandingRoute(effectivePermissions, userRow.role_name);

    return c.json(
      {
        token: created.rawToken,
        user: formatClientSessionUser(sessionUser),
        effectivePermissions,
        sessionExpiresAt: created.expiresAt,
        landingRoute,
      },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/login/verify-2fa",
    request: {
      body: {
        content: json(
          z.object({
            challenge_token: z.string().trim().min(10, "Challenge token is required").max(200),
            code: z.string().trim().min(4, "Verification code is required").max(32),
            use_backup_code: z.boolean().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "2FA verified and 30-day session cookie issued", content: json(z.any()) },
      401: { description: "Invalid or expired verification code/challenge", content: json(ErrorSchema) },
      429: { description: "Too many failed attempts", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureAuthRbacSchema();
    const { challenge_token, code, use_backup_code } = c.req.valid("json");
    const ip = extractRequestIp(c);

    const challenge = await lookupTwoFactorChallenge(challenge_token);
    if (
      !challenge ||
      challenge.usedAt ||
      Date.parse(challenge.expiresAt) <= Date.now() ||
      challenge.attempts >= TWO_FACTOR_CHALLENGE_MAX_ATTEMPTS
    ) {
      return c.json(
        {
          error: "Your verification session expired or exceeded the attempt limit. Please sign in again.",
          code: "TWO_FACTOR_CHALLENGE_EXPIRED",
        },
        401,
      );
    }

    const userRow = await get<{
      id: string;
      username: string;
      email: string | null;
      display_name: string;
      role_id: string;
      role_name: string;
      technician_id: string | null;
      assigned_box_id: string | null;
      is_active: number;
      must_change_password: number;
      totp_enabled: number;
      totp_secret_enc: string | null;
      totp_last_step: number | null;
    }>(
      `SELECT u.id, u.username, u.email, u.display_name, u.role_id, r.name AS role_name,
              u.technician_id, u.assigned_box_id, u.is_active, u.must_change_password,
              u.totp_enabled, u.totp_secret_enc, u.totp_last_step
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.id = ?`,
      [challenge.userId],
    );

    if (!userRow || Number(userRow.is_active) !== 1 || Number(userRow.totp_enabled) !== 1 || !userRow.totp_secret_enc) {
      return c.json({ error: "Two-factor verification is no longer valid. Please sign in again." }, 401);
    }

    const lockout = await checkAuthLockout({
      attemptType: "login",
      identifier: userRow.username,
      ipAddress: ip,
    });
    if (lockout.locked) {
      const mins = Math.max(1, Math.ceil(lockout.retryAfterSec / 60));
      c.header("Retry-After", String(lockout.retryAfterSec));
      return c.json(
        {
          error: `Too many failed sign-in attempts. Account temporarily locked for ${mins} minute${mins === 1 ? "" : "s"}.`,
          code: "RATE_LIMITED",
        },
        429,
      );
    }

    const cleanedCode = code.trim();
    const treatAsBackup = Boolean(use_backup_code) || !/^\d{6}$/.test(cleanedCode.replace(/[\s-]+/g, ""));
    let verified = false;
    let usedBackupCode = false;
    let backupCodesRemaining: number | undefined;

    if (treatAsBackup) {
      const backupRes = await consumeUserBackupCode(userRow.id, cleanedCode);
      if (backupRes.ok) {
        verified = true;
        usedBackupCode = true;
        backupCodesRemaining = backupRes.remainingCount;
      }
    } else {
      const decryptedSecret = await decryptSecretValue(userRow.totp_secret_enc);
      if (decryptedSecret) {
        const totpRes = verifyTotpCode({
          base32Secret: decryptedSecret,
          code: cleanedCode,
          lastUsedStep: userRow.totp_last_step,
        });
        if (totpRes.valid && totpRes.matchedStep != null) {
          verified = true;
          await run("UPDATE users SET totp_last_step = ? WHERE id = ?", [totpRes.matchedStep, userRow.id]);
        }
      }
    }

    if (!verified) {
      await incrementTwoFactorChallengeAttempts(challenge.id);
      await recordAuthAttempt({
        attemptType: "login",
        identifier: userRow.username,
        ipAddress: ip,
        success: false,
      });
      return c.json(
        {
          error: treatAsBackup
            ? "Invalid or already used backup recovery code."
            : "Invalid 6-digit authenticator code.",
          code: "INVALID_2FA_CODE",
        },
        401,
      );
    }

    const consumed = await consumeTwoFactorChallenge(challenge.id);
    if (!consumed) {
      return c.json({ error: "Verification session was already used. Please sign in again." }, 401);
    }

    await recordAuthAttempt({
      attemptType: "login",
      identifier: userRow.username,
      ipAddress: ip,
      success: true,
    });

    if (usedBackupCode) {
      await recordRequestAuditLog(c, {
        actorUserId: userRow.id,
        actorUsername: userRow.username,
        targetUserId: userRow.id,
        action: "totp_backup_code_used",
        metadata: { remaining_codes: backupCodesRemaining ?? 0, ip_address: ip },
      });
    }

    const created = await createUserSession({
      userId: userRow.id,
      userAgent: c.req.header("user-agent") || "",
      ipAddress: ip,
    });

    const { effectivePermissions } = await getUserEffectivePermissions(userRow.id, userRow.role_id);
    const isSystemAdmin = userRow.role_name.trim().toLowerCase() === "admin";
    if (isSystemAdmin) effectivePermissions["action.users.manage"] = true;
    const roleMeta = await get<{ default_offline_storage: number }>(
      "SELECT default_offline_storage FROM roles WHERE id = ?",
      [userRow.role_id],
    );

    const sessionUser: AuthenticatedSession = {
      sessionId: created.sessionId,
      userId: userRow.id,
      username: userRow.username,
      email: normalizeEmail(userRow.email),
      displayName: userRow.display_name,
      name: userRow.display_name,
      roleId: userRow.role_id,
      roleName: userRow.role_name,
      role: isSystemAdmin
        ? "admin"
        : userRow.role_name.toLowerCase().includes("tech")
          ? "technician"
          : "dispatcher",
      isSystemAdmin,
      technicianId: userRow.technician_id || null,
      assignedBoxId: userRow.assigned_box_id || null,
      mustChangePassword: Number(userRow.must_change_password) === 1,
      totpEnabled: true,
      effectivePermissions,
      adminUnlocked: false,
      adminUnlockedUntil: null,
      sessionExpiresAt: created.expiresAt,
      authSource: "cookie",
      defaultOfflineStorage: Number(roleMeta?.default_offline_storage ?? 0) === 1,
    };

    const cookieHeader = buildSessionCookieHeader(created.rawToken, isRequestSecure(c), false);
    c.header("Set-Cookie", cookieHeader);

    const landingRoute = getDefaultLandingRoute(effectivePermissions, userRow.role_name);
    const remaining =
      backupCodesRemaining !== undefined ? backupCodesRemaining : await countRemainingBackupCodes(userRow.id);

    return c.json(
      {
        token: created.rawToken,
        user: formatClientSessionUser(sessionUser),
        effectivePermissions,
        sessionExpiresAt: created.expiresAt,
        landingRoute,
        backupCodesRemaining: remaining,
      },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/logout",
    responses: { 200: { description: "Signed out and session revoked", content: json(OkSchema) } },
  }),
  async (c) => {
    const extracted = extractSessionTokenFromContext(c);
    if (extracted) {
      await revokeSessionByToken(extracted.rawToken);
    }
    c.header("Set-Cookie", buildSessionCookieHeader("", isRequestSecure(c), true));
    return c.json({ ok: true }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/verify-admin-pin",
    request: {
      body: {
        content: json(
          z.object({
            pin: z.string().trim().min(4, "Admin PIN must be at least 4 characters").max(32),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Admin sudo mode unlocked for 20 minutes (sliding)", content: json(z.any()) },
      401: { description: "Invalid PIN or unauthenticated", content: json(ErrorSchema) },
      403: { description: "Admin role required", content: json(ErrorSchema) },
      429: { description: "Too many failed PIN attempts", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
    });
    if (errorResponse || !session) return errorResponse as never;

    const { pin } = c.req.valid("json");
    const ip = extractRequestIp(c);
    const lockout = await checkAuthLockout({
      attemptType: "admin_pin",
      identifier: session.username,
      ipAddress: ip,
    });
    if (lockout.locked) {
      const mins = Math.max(1, Math.ceil(lockout.retryAfterSec / 60));
      c.header("Retry-After", String(lockout.retryAfterSec));
      return c.json(
        {
          error: `Too many failed Admin PIN attempts. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`,
          code: "RATE_LIMITED",
        },
        429,
      );
    }

    const valid = await verifyAdminPinForUser(session.userId, pin);
    if (!valid) {
      await recordAuthAttempt({
        attemptType: "admin_pin",
        identifier: session.username,
        ipAddress: ip,
        success: false,
      });
      return c.json({ error: "Incorrect Admin PIN." }, 401);
    }

    await recordAuthAttempt({
      attemptType: "admin_pin",
      identifier: session.username,
      ipAddress: ip,
      success: true,
    });

    const until = await unlockAdminSudoWindow(session.sessionId);
    c.header("X-Admin-Unlocked-Until", until);
    return c.json(
      { ok: true, adminUnlocked: true, adminUnlockedUntil: until, expires_at: until },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/lock-admin-pin",
    responses: {
      200: { description: "Admin sudo mode locked", content: json(OkSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    await lockAdminSudoWindow(session.sessionId);
    return c.json({ ok: true }, 200);
  },
);

const ChangeOwnPasswordSchema = z.object({
  current_password: z.string().min(1, "Current password is required").max(128),
  new_password: z.string().min(12, "New password must be at least 12 characters").max(128),
});

async function handleChangeOwnPassword(
  c: Parameters<Parameters<typeof fsmAdminUsersApp.openapi>[1]>[0],
  body: { current_password: string; new_password: string },
) {
  const session = await getSessionFromContext(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const { current_password, new_password } = body;

  const row = await get<{ password_hash: string; must_change_password: number }>(
    "SELECT password_hash, must_change_password FROM users WHERE id = ?",
    [session.userId],
  );
  if (!row || !(await verifySecret(current_password, row.password_hash))) {
    return c.json({ error: "Current password is incorrect." }, 400);
  }
  if (Number(row.must_change_password) === 1 && current_password === new_password) {
    return c.json({ error: "New password must be different from your temporary password." }, 400);
  }

  const nextHash = await hashSecret(new_password);
  await run("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?", [
    nextHash,
    session.userId,
  ]);
  // Revoke other active sessions for this user, keep current session alive
  await run("DELETE FROM user_sessions WHERE user_id = ? AND id != ?", [session.userId, session.sessionId]);
  await invalidateUserPasswordResetTokens(session.userId);
  await recordRequestAuditLog(c, {
    actorUserId: session.userId,
    actorUsername: session.username,
    targetUserId: session.userId,
    action: "self_password_change",
    metadata: { forced: Number(row.must_change_password) === 1 },
  });
  return c.json({ ok: true }, 200);
}

fsmAdminUsersApp.openapi(
  createRoute({
    method: "put",
    path: "/api/auth/password",
    request: {
      body: {
        content: json(ChangeOwnPasswordSchema),
      },
    },
    responses: {
      200: { description: "Password updated", content: json(OkSchema) },
      400: { description: "Invalid current password", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const body = c.req.valid("json");
    return (await handleChangeOwnPassword(c, body)) as never;
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/change-password",
    request: {
      body: {
        content: json(ChangeOwnPasswordSchema),
      },
    },
    responses: {
      200: { description: "Password updated", content: json(OkSchema) },
      400: { description: "Invalid current password", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const body = c.req.valid("json");
    return (await handleChangeOwnPassword(c, body)) as never;
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/forgot-password",
    request: {
      body: {
        content: json(
          z
            .object({
              identifier: z.string().trim().min(1).max(160).optional(),
              email: z.string().trim().min(1).max(160).optional(),
            })
            .refine((d) => Boolean(d.identifier || d.email), {
              message: "Username or email is required.",
            }),
        ),
      },
    },
    responses: {
      200: {
        description: "Generic password reset acknowledgement (prevents account enumeration)",
        content: json(z.object({ ok: z.boolean(), message: z.string() })),
      },
      400: { description: "Invalid input", content: json(ErrorSchema) },
      429: { description: "Too many reset requests", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureAuthRbacSchema();
    const body = c.req.valid("json");
    const rawIdentifier = (body.identifier || body.email || "").trim();
    const ip = extractRequestIp(c);

    const rate = checkAndRecordPasswordResetRateLimit({
      scope: "forgot",
      identifier: rawIdentifier,
      ipAddress: ip,
    });
    if (rate.limited) {
      const mins = Math.max(1, Math.ceil(rate.retryAfterSec / 60));
      c.header("Retry-After", String(rate.retryAfterSec));
      return c.json(
        {
          error: `Too many password reset requests. Please try again in ${mins} minute${mins === 1 ? "" : "s"}.`,
          code: "RATE_LIMITED",
        },
        429,
      );
    }

    let matchedUser: { id: string; username: string; display_name: string; email: string } | null = null;

    if (rawIdentifier.includes("@")) {
      const normalized = normalizeEmail(rawIdentifier);
      if (normalized && isValidEmail(normalized)) {
        const matches = await query<{ id: string; username: string; display_name: string; email: string }>(
          `SELECT id, username, display_name, email
           FROM users
           WHERE is_active = 1 AND lower(trim(email)) = lower(?)
           LIMIT 2`,
          [normalized],
        );
        // Only issue a reset token when the email resolves unambiguously to a single user
        if (matches.length === 1 && matches[0].email && isValidEmail(matches[0].email)) {
          matchedUser = matches[0];
        }
      }
    } else {
      const cleanUsername = normalizeUsername(rawIdentifier);
      if (cleanUsername) {
        const candidate = await get<{ id: string; username: string; display_name: string; email: string | null }>(
          `SELECT id, username, display_name, email
           FROM users
           WHERE is_active = 1 AND lower(username) = lower(?)`,
          [cleanUsername],
        );
        if (candidate?.email && isValidEmail(candidate.email)) {
          matchedUser = {
            id: candidate.id,
            username: candidate.username,
            display_name: candidate.display_name,
            email: candidate.email.trim().toLowerCase(),
          };
        }
      }
    }

    if (matchedUser) {
      const { rawToken } = await createPasswordResetToken(matchedUser.id, 30);
      const baseUrl = resolvePublicBaseUrl(c);
      const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(rawToken)}`;

      const subject = "Password Reset Request";
      const text = [
        `Hi ${matchedUser.display_name || matchedUser.username},`,
        "",
        "We received a request to reset your password.",
        `Use this link within 30 minutes to choose a new password:`,
        resetUrl,
        "",
        "This link can only be used once. If you did not request a password reset, you can safely ignore this email.",
      ].join("\n");

      let deliveryStatus = "skipped";
      let deliveryProvider = "none";
      try {
        const result = await deliverEmailWithFallback({
          to: matchedUser.email,
          subject,
          text,
          templateKey: "password_reset",
        });
        deliveryStatus = result.status;
        deliveryProvider = result.provider;
      } catch {
        deliveryStatus = "failed";
      }

      await recordRequestAuditLog(c, {
        actorUserId: null,
        actorUsername: "self_service",
        targetUserId: matchedUser.id,
        action: "password_reset_requested",
        metadata: {
          target_username: matchedUser.username,
          delivery_status: deliveryStatus,
          delivery_provider: deliveryProvider,
          ip_address: ip,
        },
      });
    }

    return c.json({ ok: true, message: GENERIC_FORGOT_PASSWORD_MESSAGE }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/reset-password",
    request: {
      body: {
        content: json(
          z.object({
            token: z.string().trim().min(10, "Reset token is required").max(200),
            new_password: z.string().min(12, "New password must be at least 12 characters").max(128),
          }),
        ),
      },
    },
    responses: {
      200: {
        description: "Password reset succeeded",
        content: json(z.object({ ok: z.boolean(), message: z.string() })),
      },
      400: { description: "Invalid or expired reset token", content: json(ErrorSchema) },
      429: { description: "Too many attempts", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureAuthRbacSchema();
    const { token, new_password } = c.req.valid("json");
    const ip = extractRequestIp(c);

    const rate = checkAndRecordPasswordResetRateLimit({
      scope: "reset",
      identifier: ip || "reset",
      ipAddress: ip,
    });
    if (rate.limited) {
      const mins = Math.max(1, Math.ceil(rate.retryAfterSec / 60));
      c.header("Retry-After", String(rate.retryAfterSec));
      return c.json(
        {
          error: `Too many password reset attempts. Please try again in ${mins} minute${mins === 1 ? "" : "s"}.`,
          code: "RATE_LIMITED",
        },
        429,
      );
    }

    const consumed = await consumePasswordResetToken(token);
    if (!consumed.ok) {
      return c.json(
        {
          error: "This password reset link is invalid or has expired. Please request a new reset link.",
          code: "INVALID_RESET_TOKEN",
        },
        400,
      );
    }

    const nextHash = await hashSecret(new_password);
    await run("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?", [
      nextHash,
      consumed.userId,
    ]);
    await revokeAllUserSessions(consumed.userId);
    await invalidateUserPasswordResetTokens(consumed.userId);

    await recordRequestAuditLog(c, {
      actorUserId: consumed.userId,
      actorUsername: consumed.username,
      targetUserId: consumed.userId,
      action: "self_password_reset_completed",
      metadata: { sessions_revoked: true, ip_address: ip },
    });

    return c.json(
      { ok: true, message: "Your password has been updated. Please sign in with your new password." },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "put",
    path: "/api/auth/admin-pin",
    request: {
      body: {
        content: json(
          z.object({
            new_pin: z.string().trim().min(4, "Admin PIN must be at least 4 characters").max(32),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Admin PIN updated", content: json(OkSchema) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse || !session) return errorResponse as never;
    const { new_pin } = c.req.valid("json");
    const nextHash = await hashSecret(new_pin);
    await run("UPDATE users SET admin_pin_hash = ? WHERE id = ?", [nextHash, session.userId]);
    return c.json({ ok: true }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 1B. SELF-SERVICE 2FA (RFC 6238 TOTP), BACKUP CODES, EMAIL & SESSIONS
// ════════════════════════════════════════════════════════════════════

fsmAdminUsersApp.openapi(
  createRoute({
    method: "get",
    path: "/api/auth/2fa/status",
    responses: {
      200: {
        description: "Current user's 2FA status and remaining backup codes count",
        content: json(
          z.object({
            enabled: z.boolean(),
            enabledAt: z.string().nullable(),
            backupCodesRemaining: z.number(),
          }),
        ),
      },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const row = await get<{ totp_enabled: number; totp_enabled_at: string | null }>(
      "SELECT totp_enabled, totp_enabled_at FROM users WHERE id = ?",
      [session.userId],
    );
    const enabled = Number(row?.totp_enabled ?? 0) === 1;
    const backupCodesRemaining = enabled ? await countRemainingBackupCodes(session.userId) : 0;
    return c.json(
      {
        enabled,
        enabledAt: enabled ? row?.totp_enabled_at || null : null,
        backupCodesRemaining,
      },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/2fa/setup",
    responses: {
      200: {
        description: "Generated pending TOTP secret and otpauth URI",
        content: json(z.object({ secret: z.string(), otpauthUrl: z.string(), issuer: z.string() })),
      },
      400: { description: "2FA already enabled", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const user = await get<{ totp_enabled: number; username: string; email: string | null }>(
      "SELECT totp_enabled, username, email FROM users WHERE id = ?",
      [session.userId],
    );
    if (!user) return c.json({ error: "Account not found." }, 401);
    if (Number(user.totp_enabled) === 1) {
      return c.json({ error: "Two-factor authentication is already enabled on this account." }, 400);
    }

    const secret = generateTotpSecret(20);
    const encryptedPending = await encryptSecretValue(secret);
    await run("UPDATE users SET totp_pending_secret_enc = ? WHERE id = ?", [encryptedPending, session.userId]);

    let issuer = "Rikin";
    try {
      const ws = await get<{ company_name: string | null }>("SELECT company_name FROM workspace_settings WHERE id = 1");
      if (ws?.company_name && ws.company_name.trim()) {
        issuer = ws.company_name.trim();
      }
    } catch {
      // Fallback to default issuer
    }

    const accountName = normalizeEmail(user.email) || user.username;
    const otpauthUrl = buildTotpOtpAuthUri({ issuer, accountName, base32Secret: secret });
    return c.json({ secret, otpauthUrl, issuer }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/2fa/enable",
    request: {
      body: {
        content: json(
          z.object({
            code: z.string().trim().min(6, "Enter the 6-digit code from your authenticator app").max(16),
          }),
        ),
      },
    },
    responses: {
      200: {
        description: "2FA enabled and 8 single-use backup codes returned once",
        content: json(z.object({ ok: z.boolean(), enabled: z.boolean(), backupCodes: z.array(z.string()) })),
      },
      400: { description: "Invalid code or setup not initiated", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const { code } = c.req.valid("json");

    const user = await get<{ totp_enabled: number; totp_pending_secret_enc: string | null }>(
      "SELECT totp_enabled, totp_pending_secret_enc FROM users WHERE id = ?",
      [session.userId],
    );
    if (!user) return c.json({ error: "Account not found." }, 401);
    if (Number(user.totp_enabled) === 1) {
      return c.json({ error: "Two-factor authentication is already enabled." }, 400);
    }
    if (!user.totp_pending_secret_enc) {
      return c.json({ error: "Start 2FA setup first before verifying a code." }, 400);
    }

    const pendingSecret = await decryptSecretValue(user.totp_pending_secret_enc);
    if (!pendingSecret) {
      return c.json({ error: "Pending 2FA setup secret could not be decrypted. Please restart setup." }, 400);
    }

    const verified = verifyTotpCode({ base32Secret: pendingSecret, code });
    if (!verified.valid || verified.matchedStep == null) {
      return c.json({ error: "Invalid 6-digit verification code. Check your authenticator app and try again." }, 400);
    }

    const nowIso = new Date().toISOString();
    await run(
      `UPDATE users
       SET totp_secret_enc = ?,
           totp_pending_secret_enc = NULL,
           totp_enabled = 1,
           totp_enabled_at = ?,
           totp_last_step = ?
       WHERE id = ?`,
      [user.totp_pending_secret_enc, nowIso, verified.matchedStep, session.userId],
    );

    const backupCodes = await replaceUserBackupCodes(session.userId, 8);
    await recordRequestAuditLog(c, {
      actorUserId: session.userId,
      actorUsername: session.username,
      targetUserId: session.userId,
      action: "totp_enabled",
      metadata: { codes_generated: backupCodes.length },
    });

    return c.json({ ok: true, enabled: true, backupCodes }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/2fa/backup-codes/regenerate",
    request: {
      body: {
        content: json(
          z.object({
            current_password: z.string().min(1, "Current password is required").max(128),
            code: z.string().trim().min(6, "Current 6-digit authenticator code is required").max(16),
          }),
        ),
      },
    },
    responses: {
      200: {
        description: "New set of 8 single-use backup codes generated",
        content: json(z.object({ ok: z.boolean(), backupCodes: z.array(z.string()) })),
      },
      400: { description: "Invalid password or TOTP code", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const { current_password, code } = c.req.valid("json");

    const user = await get<{
      password_hash: string;
      totp_enabled: number;
      totp_secret_enc: string | null;
      totp_last_step: number | null;
    }>(
      "SELECT password_hash, totp_enabled, totp_secret_enc, totp_last_step FROM users WHERE id = ?",
      [session.userId],
    );
    if (!user || Number(user.totp_enabled) !== 1 || !user.totp_secret_enc) {
      return c.json({ error: "Two-factor authentication is not enabled on this account." }, 400);
    }
    if (!(await verifySecret(current_password, user.password_hash))) {
      return c.json({ error: "Current password is incorrect." }, 400);
    }

    const secret = await decryptSecretValue(user.totp_secret_enc);
    const totpCheck = secret
      ? verifyTotpCode({ base32Secret: secret, code, lastUsedStep: user.totp_last_step })
      : { valid: false, matchedStep: null };
    if (!totpCheck.valid || totpCheck.matchedStep == null) {
      return c.json({ error: "Invalid 6-digit authenticator code." }, 400);
    }

    await run("UPDATE users SET totp_last_step = ? WHERE id = ?", [totpCheck.matchedStep, session.userId]);
    const backupCodes = await replaceUserBackupCodes(session.userId, 8);
    await recordRequestAuditLog(c, {
      actorUserId: session.userId,
      actorUsername: session.username,
      targetUserId: session.userId,
      action: "totp_backup_codes_regenerated",
      metadata: { codes_generated: backupCodes.length },
    });

    return c.json({ ok: true, backupCodes }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/auth/2fa/disable",
    request: {
      body: {
        content: json(
          z.object({
            current_password: z.string().min(1, "Current password is required").max(128),
            code: z.string().trim().min(6, "Authenticator or backup code is required").max(32),
          }),
        ),
      },
    },
    responses: {
      200: { description: "2FA disabled", content: json(z.object({ ok: z.boolean(), enabled: z.boolean() })) },
      400: { description: "Invalid password or verification code", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const { current_password, code } = c.req.valid("json");

    const user = await get<{
      password_hash: string;
      totp_enabled: number;
      totp_secret_enc: string | null;
      totp_last_step: number | null;
    }>(
      "SELECT password_hash, totp_enabled, totp_secret_enc, totp_last_step FROM users WHERE id = ?",
      [session.userId],
    );
    if (!user || Number(user.totp_enabled) !== 1 || !user.totp_secret_enc) {
      return c.json({ error: "Two-factor authentication is not enabled." }, 400);
    }
    if (!(await verifySecret(current_password, user.password_hash))) {
      return c.json({ error: "Current password is incorrect." }, 400);
    }

    const cleanedCode = code.trim();
    let codeOk = false;
    let verificationMethod: "totp" | "backup" = "totp";

    if (/^\d{6}$/.test(cleanedCode.replace(/[\s-]+/g, ""))) {
      const secret = await decryptSecretValue(user.totp_secret_enc);
      if (secret) {
        const totpCheck = verifyTotpCode({ base32Secret: secret, code: cleanedCode, lastUsedStep: user.totp_last_step });
        codeOk = totpCheck.valid;
      }
    }
    if (!codeOk) {
      const backupCheck = await consumeUserBackupCode(session.userId, cleanedCode);
      if (backupCheck.ok) {
        codeOk = true;
        verificationMethod = "backup";
      }
    }
    if (!codeOk) {
      return c.json({ error: "Invalid authenticator or backup recovery code." }, 400);
    }

    await disableUserTotp(session.userId);
    await recordRequestAuditLog(c, {
      actorUserId: session.userId,
      actorUsername: session.username,
      targetUserId: session.userId,
      action: "totp_disabled",
      metadata: { verification_method: verificationMethod },
    });

    return c.json({ ok: true, enabled: false }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "put",
    path: "/api/auth/email",
    request: {
      body: {
        content: json(
          z.object({
            email: z.string().trim().max(160).nullable(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Account email updated", content: json(z.object({ ok: z.boolean(), email: z.string().nullable() })) },
      400: { description: "Validation error", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
      409: { description: "Duplicate email address", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const { email } = c.req.valid("json");
    const normalized = normalizeEmail(email);

    if (normalized && !isValidEmail(normalized)) {
      return c.json({ error: "Please enter a valid email address." }, 400);
    }
    if (isEmailRequiredRoleName(session.roleName) && !normalized) {
      return c.json({ error: `A valid email address is required for ${session.roleName} accounts.` }, 400);
    }
    if (normalized) {
      const dup = await get<{ id: string }>(
        "SELECT id FROM users WHERE lower(trim(email)) = lower(?) AND id != ?",
        [normalized, session.userId],
      );
      if (dup) {
        return c.json({ error: `Email "${normalized}" is already assigned to another account.` }, 409);
      }
    }

    await run("UPDATE users SET email = ? WHERE id = ?", [normalized, session.userId]);
    await syncUserTechnicianProfile(session.userId, { email: normalized ?? "" });
    await recordRequestAuditLog(c, {
      actorUserId: session.userId,
      actorUsername: session.username,
      targetUserId: session.userId,
      action: "self_email_updated",
      metadata: { has_email: Boolean(normalized) },
    });
    void emitRealtimeEvent({ type: "user.updated", id: session.userId });
    void emitRealtimeEvent({ type: "technician.updated", id: session.userId });

    return c.json({ ok: true, email: normalized }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "get",
    path: "/api/auth/sessions",
    responses: {
      200: { description: "Active sessions for the currently logged-in user", content: json(z.any()) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const rows = await query<{
      id: string;
      user_agent: string;
      ip_address: string;
      admin_unlocked_until: string | null;
      expires_at: string;
      created_at: string;
    }>(
      `SELECT id, user_agent, ip_address, admin_unlocked_until, expires_at, created_at
       FROM user_sessions
       WHERE user_id = ? AND expires_at > datetime('now')
       ORDER BY created_at DESC`,
      [session.userId],
    );

    return c.json(
      {
        sessions: rows.map((s) => ({
          ...s,
          is_current: s.id === session.sessionId,
        })),
      },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/auth/sessions/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Own session revoked", content: json(OkSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
      404: { description: "Session not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const { id } = c.req.valid("param");

    const res = await run("DELETE FROM user_sessions WHERE id = ? AND user_id = ?", [id, session.userId]);
    if (Number(res.changes ?? 0) === 0) {
      return c.json({ error: "Active session not found." }, 404);
    }

    await recordRequestAuditLog(c, {
      actorUserId: session.userId,
      actorUsername: session.username,
      targetUserId: session.userId,
      action: "self_session_revoked",
      metadata: { scope: id === session.sessionId ? "current_device" : "single_device" },
    });

    if (id === session.sessionId) {
      c.header("Set-Cookie", buildSessionCookieHeader("", isRequestSecure(c), true));
    }
    return c.json({ ok: true }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/auth/sessions",
    responses: {
      200: { description: "All other sessions revoked", content: json(z.object({ ok: z.boolean(), revokedCount: z.number() })) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const res = await run("DELETE FROM user_sessions WHERE user_id = ? AND id != ?", [
      session.userId,
      session.sessionId,
    ]);
    const revokedCount = Number(res.changes ?? 0);
    if (revokedCount > 0) {
      await recordRequestAuditLog(c, {
        actorUserId: session.userId,
        actorUsername: session.username,
        targetUserId: session.userId,
        action: "self_session_revoked",
        metadata: { scope: "other_devices", revoked_count: revokedCount },
      });
    }
    return c.json({ ok: true, revokedCount }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 2. ADMIN-ONLY ROLE PRESETS & CUSTOM ROLES (`/api/admin/roles`)
// ════════════════════════════════════════════════════════════════════

async function loadAllRolesWithPermissions() {
  const roles = await query<{
    id: string;
    name: string;
    description: string;
    is_system: number;
    default_offline_storage: number;
    created_at: string;
    user_count: number;
  }>(
    `SELECT r.id, r.name, r.description, r.is_system, r.default_offline_storage, r.created_at,
            (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id) AS user_count
     FROM roles r
     ORDER BY r.is_system DESC, r.name ASC`,
  );

  return Promise.all(
    roles.map(async (r) => {
      const permissions = await getRolePermissionsMap(r.id);
      if (r.name.trim().toLowerCase() === "admin") {
        permissions["action.users.manage"] = true;
      }
      return {
        ...r,
        is_system: Number(r.is_system) === 1,
        default_offline_storage: Number(r.default_offline_storage) === 1,
        user_count: Number(r.user_count || 0),
        permissions,
      };
    }),
  );
}

fsmAdminUsersApp.openapi(
  createRoute({
    method: "get",
    path: "/api/admin/roles",
    responses: {
      200: { description: "All roles and permission matrices", content: json(z.any()) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const roles = await loadAllRolesWithPermissions();
    return c.json({ roles, catalog: PERMISSIONS_CATALOG }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/admin/roles",
    request: {
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(2, "Role name must be at least 2 characters").max(60),
            description: z.string().trim().max(240).optional().default(""),
            clone_from_role_id: z.string().uuid().nullable().optional(),
            default_offline_storage: z.boolean().optional(),
            permissions: z.record(z.string(), z.boolean()).optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Role created", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
      409: { description: "Duplicate role name", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const b = c.req.valid("json");
    const dup = await get<{ id: string }>("SELECT id FROM roles WHERE lower(name) = lower(?)", [b.name]);
    if (dup) return c.json({ error: `A role named "${b.name}" already exists.` }, 409);

    let defaultOffline = b.default_offline_storage;
    let basePerms: Partial<Record<PermissionKey, boolean>> = {};
    if (b.clone_from_role_id) {
      basePerms = await getRolePermissionsMap(b.clone_from_role_id);
      if (defaultOffline === undefined) {
        const srcRole = await get<{ default_offline_storage: number }>(
          "SELECT default_offline_storage FROM roles WHERE id = ?",
          [b.clone_from_role_id],
        );
        defaultOffline = Number(srcRole?.default_offline_storage ?? 0) === 1;
      }
    }
    const defaultOfflineInt = defaultOffline ? 1 : 0;

    const created = await get<{
      id: string;
      name: string;
      description: string;
      is_system: number;
      default_offline_storage: number;
      created_at: string;
    }>(
      "INSERT INTO roles (name, description, is_system, default_offline_storage) VALUES (?, ?, 0, ?) RETURNING id, name, description, is_system, default_offline_storage, created_at",
      [b.name, b.description || "", defaultOfflineInt],
    );
    const roleId = created!.id;

    for (const key of ALL_PERMISSION_KEYS) {
      const explicitVal = b.permissions && typeof b.permissions[key] === "boolean" ? b.permissions[key] : undefined;
      const enabled = explicitVal !== undefined ? explicitVal : Boolean(basePerms[key]);
      await run(
        "INSERT INTO role_permissions (role_id, permission_key, enabled) VALUES (?, ?, ?)",
        [roleId, key, enabled ? 1 : 0],
      );
    }

    const permissions = await getRolePermissionsMap(roleId);
    await recordRequestAuditLog(c, {
      actorUserId: session?.userId ?? null,
      actorUsername: session?.username || "admin",
      targetUserId: null,
      action: "role_created",
      metadata: {
        role_name: created!.name,
        cloned: Boolean(b.clone_from_role_id),
        default_offline_storage: Boolean(defaultOfflineInt),
      },
    });
    return c.json(
      {
        role: {
          ...created!,
          is_system: false,
          default_offline_storage: Number(created!.default_offline_storage) === 1,
          user_count: 0,
          permissions,
        },
      },
      201,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "put",
    path: "/api/admin/roles/{id}",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            name: z.string().trim().min(2).max(60).optional(),
            description: z.string().trim().max(240).optional(),
            default_offline_storage: z.boolean().optional(),
            permissions: z.record(z.string(), z.boolean()).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Role updated", content: json(z.any()) },
      400: { description: "Invalid update", content: json(ErrorSchema) },
      404: { description: "Role not found", content: json(ErrorSchema) },
      409: { description: "Duplicate role name", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const role = await get<{
      id: string;
      name: string;
      description: string;
      is_system: number;
      default_offline_storage: number;
      created_at: string;
    }>(
      "SELECT id, name, description, is_system, default_offline_storage, created_at FROM roles WHERE id = ?",
      [id],
    );
    if (!role) return c.json({ error: "Role not found." }, 404);

    const isBuiltInAdmin = role.name.trim().toLowerCase() === "admin" && Number(role.is_system) === 1;
    if (b.name !== undefined && b.name.toLowerCase() !== role.name.toLowerCase()) {
      if (Number(role.is_system) === 1) {
        return c.json({ error: "Built-in system roles cannot be renamed." }, 400);
      }
      const dup = await get<{ id: string }>("SELECT id FROM roles WHERE lower(name) = lower(?) AND id != ?", [
        b.name,
        id,
      ]);
      if (dup) return c.json({ error: `Role "${b.name}" already exists.` }, 409);
      await run("UPDATE roles SET name = ? WHERE id = ?", [b.name, id]);
    }
    if (b.description !== undefined) {
      await run("UPDATE roles SET description = ? WHERE id = ?", [b.description, id]);
    }
    if (b.default_offline_storage !== undefined) {
      await run("UPDATE roles SET default_offline_storage = ? WHERE id = ?", [
        b.default_offline_storage ? 1 : 0,
        id,
      ]);
    }

    if (b.permissions) {
      const normalizedPerms = syncConsolidatedPermissionRecord(b.permissions);
      for (const [key, val] of Object.entries(normalizedPerms)) {
        if (!isValidPermissionKey(key)) continue;
        // Lock action.users.manage ON for built-in Admin role so Admins can never lock themselves out
        const effectiveVal = isBuiltInAdmin && key === "action.users.manage" ? true : Boolean(val);
        await run(
          `INSERT INTO role_permissions (role_id, permission_key, enabled)
           VALUES (?, ?, ?)
           ON CONFLICT(role_id, permission_key) DO UPDATE SET enabled = excluded.enabled`,
          [id, key, effectiveVal ? 1 : 0],
        );
      }
    }

    if (isBuiltInAdmin) {
      await run(
        "INSERT INTO role_permissions (role_id, permission_key, enabled) VALUES (?, 'action.users.manage', 1) ON CONFLICT(role_id, permission_key) DO UPDATE SET enabled = 1",
        [id],
      );
    }

    const updated = await get<{
      id: string;
      name: string;
      description: string;
      is_system: number;
      default_offline_storage: number;
      created_at: string;
    }>(
      "SELECT id, name, description, is_system, default_offline_storage, created_at FROM roles WHERE id = ?",
      [id],
    );
    const affectedUsers = await query<{ id: string }>("SELECT id FROM users WHERE role_id = ?", [id]);
    for (const u of affectedUsers) {
      await syncUserTechnicianProfile(u.id);
    }
    void emitRealtimeEvent({ type: "technician.updated", id: `role:${id}` });
    void emitRealtimeEvent({ type: "user.updated", id: `role:${id}` });

    const permissions = await getRolePermissionsMap(id);
    await recordRequestAuditLog(c, {
      actorUserId: session?.userId ?? null,
      actorUsername: session?.username || "admin",
      targetUserId: null,
      action: "role_updated",
      metadata: {
        role_name: updated!.name,
        affected_users: affectedUsers.length,
        default_offline_storage: Number(updated!.default_offline_storage) === 1,
      },
    });
    return c.json(
      {
        role: {
          ...updated!,
          is_system: Number(updated!.is_system) === 1,
          default_offline_storage: Number(updated!.default_offline_storage) === 1,
          permissions,
        },
      },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/admin/roles/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Custom role deleted", content: json(OkSchema) },
      400: { description: "Cannot delete system role or role with users", content: json(ErrorSchema) },
      404: { description: "Role not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const { id } = c.req.valid("param");
    const role = await get<{ id: string; name: string; is_system: number }>(
      "SELECT id, name, is_system FROM roles WHERE id = ?",
      [id],
    );
    if (!role) return c.json({ error: "Role not found." }, 404);
    if (Number(role.is_system) === 1) {
      return c.json({ error: "Built-in system roles cannot be deleted." }, 400);
    }
    const assigned = await get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role_id = ?", [id]);
    if (Number(assigned?.n ?? 0) > 0) {
      return c.json({ error: "Reassign all users out of this role before deleting it." }, 400);
    }
    await run("DELETE FROM roles WHERE id = ?", [id]);
    await recordRequestAuditLog(c, {
      actorUserId: session?.userId ?? null,
      actorUsername: session?.username || "admin",
      targetUserId: null,
      action: "role_deleted",
      metadata: {
        role_name: role.name,
      },
    });
    return c.json({ ok: true }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 3. ADMIN-ONLY USER ACCOUNTS, PER-USER OVERRIDES & SESSION REVOCATION
// ════════════════════════════════════════════════════════════════════

async function loadAllUsersSummary() {
  const rows = await query<{
    id: string;
    username: string;
    email: string | null;
    display_name: string;
    role_id: string;
    role_name: string;
    is_system_role: number;
    technician_id: string | null;
    technician_name: string | null;
    technician_email: string | null;
    technician_phone: string | null;
    technician_color: string | null;
    technician_active: number | null;
    assigned_box_id: string | null;
    assigned_box_identifier: string | null;
    is_active: number;
    has_admin_pin: number;
    must_change_password: number;
    totp_enabled: number;
    totp_enabled_at: string | null;
    created_at: string;
    last_login_at: string | null;
    active_session_count: number;
    override_count: number;
    is_field_assignable: number;
  }>(
    `SELECT
       u.id, u.username, u.email, u.display_name, u.role_id,
       r.name AS role_name, r.is_system AS is_system_role,
       u.technician_id, t.name AS technician_name,
       t.email AS technician_email, t.phone AS technician_phone,
       t.color AS technician_color, t.active AS technician_active,
       u.assigned_box_id, b.identifier AS assigned_box_identifier,
       u.is_active,
       CASE WHEN u.admin_pin_hash IS NOT NULL AND u.admin_pin_hash != '' THEN 1 ELSE 0 END AS has_admin_pin,
       u.must_change_password,
       u.totp_enabled,
       u.totp_enabled_at,
       u.created_at, u.last_login_at,
       (SELECT COUNT(*) FROM user_sessions s WHERE s.user_id = u.id AND s.expires_at > datetime('now')) AS active_session_count,
       (SELECT COUNT(*) FROM user_permissions up WHERE up.user_id = u.id) AS override_count,
       COALESCE(
         (SELECT up.enabled FROM user_permissions up WHERE up.user_id = u.id AND up.permission_key = 'action.field_assignable'),
         (SELECT rp.enabled FROM role_permissions rp WHERE rp.role_id = u.role_id AND rp.permission_key = 'action.field_assignable'),
         0
       ) AS is_field_assignable
     FROM users u
     JOIN roles r ON r.id = u.role_id
     LEFT JOIN technicians t ON t.id = u.technician_id
     LEFT JOIN parts_boxes b ON b.id = u.assigned_box_id
     ORDER BY CASE WHEN lower(r.name) = 'admin' THEN 0 ELSE 1 END, u.username ASC`,
  );

  return Promise.all(
    rows.map(async (u) => ({
      ...u,
      email: normalizeEmail(u.email),
      is_system_admin: u.role_name.trim().toLowerCase() === "admin",
      is_active: Number(u.is_active) === 1,
      has_admin_pin: Number(u.has_admin_pin) === 1,
      must_change_password: Number(u.must_change_password) === 1,
      totp_enabled: Number(u.totp_enabled) === 1,
      totp_enabled_at: u.totp_enabled_at || null,
      active_session_count: Number(u.active_session_count || 0),
      override_count: Number(u.override_count || 0),
      is_field_assignable: Number(u.is_field_assignable) === 1,
      technician_active: u.technician_active != null ? Number(u.technician_active) === 1 : null,
      historical_record_count: await countUserHistoricalRecords(u.id, u.technician_id, u.username),
    })),
  );
}

fsmAdminUsersApp.openapi(
  createRoute({
    method: "get",
    path: "/api/admin/users",
    responses: {
      200: { description: "All user accounts", content: json(z.any()) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const users = await loadAllUsersSummary();
    const cfg = getRuntimeConfig();
    const activeUsers = users.filter((u) => Boolean(u.is_active)).length;
    const activeAdmins = users.filter(
      (u) => Boolean(u.is_active) && (u.role_name || "").trim().toLowerCase() === "admin",
    ).length;
    return c.json(
      {
        users,
        seatLimits: {
          activeUsers,
          maxUsers: cfg.maxUsers,
          activeAdmins,
          maxAdminUsers: cfg.maxAdminUsers,
        },
      },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/admin/users",
    request: {
      body: {
        content: json(
          z.object({
            username: z.string().trim().min(2, "Username must be at least 2 characters").max(64),
            display_name: z.string().trim().min(1, "Display name is required").max(120),
            role_id: z.string().uuid(),
            password: z.string().min(4, "Password must be at least 4 characters").max(128),
            admin_pin: z.string().trim().min(4).max(32).nullable().optional(),
            technician_id: z.string().uuid().nullable().optional(),
            assigned_box_id: z.string().uuid().nullable().optional(),
            email: z.string().trim().max(160).optional(),
            phone: z.string().trim().max(64).optional(),
            color: z.string().trim().max(32).optional(),
            is_active: z.boolean().optional().default(true),
          }),
        ),
      },
    },
    responses: {
      201: { description: "User created", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
      403: { description: "Forbidden or seat limit reached", content: json(z.any()) },
      409: { description: "Duplicate username", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const b = c.req.valid("json");
    const cleanUsername = normalizeUsername(b.username);
    if (cleanUsername.length < 2) {
      return c.json({ error: "Username must contain at least 2 alphanumeric characters." }, 400);
    }

    const dup = await get<{ id: string }>("SELECT id FROM users WHERE lower(username) = lower(?)", [cleanUsername]);
    if (dup) return c.json({ error: `Username "${cleanUsername}" is already taken.` }, 409);

    const role = await get<{ id: string; name: string }>("SELECT id, name FROM roles WHERE id = ?", [b.role_id]);
    if (!role) return c.json({ error: "Selected role does not exist." }, 400);

    const normalizedEmail = normalizeEmail(b.email);
    if (normalizedEmail && !isValidEmail(normalizedEmail)) {
      return c.json({ error: "Please enter a valid email address." }, 400);
    }
    if (isEmailRequiredRoleName(role.name) && !normalizedEmail) {
      return c.json({ error: `A valid email address is required for ${role.name} accounts.` }, 400);
    }
    if (normalizedEmail) {
      const emailDup = await get<{ id: string }>(
        "SELECT id FROM users WHERE lower(trim(email)) = lower(?)",
        [normalizedEmail],
      );
      if (emailDup) {
        return c.json({ error: `Email "${normalizedEmail}" is already assigned to another user.` }, 409);
      }
    }

    const passwordHash = await hashSecret(b.password);
    let adminPinHash: string | null = null;
    if (b.admin_pin && b.admin_pin.trim().length >= 4) {
      adminPinHash = await hashSecret(b.admin_pin.trim());
    } else if (role.name.trim().toLowerCase() === "admin") {
      adminPinHash = await hashSecret((process.env.ADMIN_PIN || "1234").trim());
    }

    const cfg = getRuntimeConfig();
    const isAdminTarget = role.name.trim().toLowerCase() === "admin";
    const txResult = runInTransactionSync((db) => {
      if (b.is_active) {
        if (cfg.maxUsers > 0) {
          const row = db.prepare("SELECT COUNT(*) AS n FROM users WHERE is_active = 1").get() as
            | { n: number }
            | undefined;
          const activeUsers = Number(row?.n ?? 0);
          if (activeUsers >= cfg.maxUsers) {
            return {
              blocked: {
                error: "user_limit_reached" as const,
                message: `Active user limit reached (${activeUsers}/${cfg.maxUsers}). Deactivate an existing user to free a seat.`,
                activeUsers,
                maxUsers: cfg.maxUsers,
              },
            };
          }
        }
        if (isAdminTarget && cfg.maxAdminUsers > 0) {
          const row = db
            .prepare(
              `SELECT COUNT(*) AS n FROM users u
               JOIN roles r ON r.id = u.role_id
               WHERE u.is_active = 1 AND lower(r.name) = 'admin'`,
            )
            .get() as { n: number } | undefined;
          const activeAdmins = Number(row?.n ?? 0);
          if (activeAdmins >= cfg.maxAdminUsers) {
            return {
              blocked: {
                error: "admin_limit_reached" as const,
                message: `Active Admin limit reached (${activeAdmins}/${cfg.maxAdminUsers}). Demote or deactivate an existing Admin to free a seat.`,
                activeAdmins,
                maxAdminUsers: cfg.maxAdminUsers,
                activeUsers: activeAdmins,
                maxUsers: cfg.maxAdminUsers,
              },
            };
          }
        }
      }

      const row = db
        .prepare(
          `INSERT INTO users (username, email, display_name, role_id, technician_id, assigned_box_id, password_hash, admin_pin_hash, is_active, must_change_password)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0) RETURNING id`,
        )
        .get(
          cleanUsername,
          normalizedEmail,
          b.display_name,
          b.role_id,
          b.technician_id ?? null,
          b.assigned_box_id ?? null,
          passwordHash,
          adminPinHash,
          b.is_active ? 1 : 0,
        ) as { id: string };
      return { createdId: row.id };
    });

    if ("blocked" in txResult && txResult.blocked) {
      return c.json(txResult.blocked, 403);
    }
    const created = { id: txResult.createdId };

    await syncUserTechnicianProfile(created!.id, {
      email: normalizedEmail ?? "",
      phone: b.phone,
      color: b.color,
      preferredTechnicianId: b.technician_id,
    });
    void emitRealtimeEvent({ type: "technician.updated", id: created!.id });
    void emitRealtimeEvent({ type: "user.updated", id: created!.id });

    const allUsers = await loadAllUsersSummary();
    const user = allUsers.find((u) => u.id === created!.id);
    return c.json({ user }, 201);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "put",
    path: "/api/admin/users/{id}",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            display_name: z.string().trim().min(1).max(120).optional(),
            role_id: z.string().uuid().optional(),
            password: z.string().min(4).max(128).optional(),
            admin_pin: z.string().trim().min(4).max(32).nullable().optional(),
            technician_id: z.string().uuid().nullable().optional(),
            assigned_box_id: z.string().uuid().nullable().optional(),
            email: z.string().trim().max(160).nullable().optional(),
            phone: z.string().trim().max(64).optional(),
            color: z.string().trim().max(32).optional(),
            is_active: z.boolean().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "User updated", content: json(z.any()) },
      400: { description: "Validation or last-admin protection error", content: json(ErrorSchema) },
      403: { description: "Forbidden or seat limit reached", content: json(z.any()) },
      404: { description: "User not found", content: json(ErrorSchema) },
      409: { description: "Duplicate email address", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const { id } = c.req.valid("param");
    const b = c.req.valid("json");

    const existing = await get<{
      id: string;
      username: string;
      email: string | null;
      role_id: string;
      role_name: string;
      is_active: number;
      admin_pin_hash: string | null;
    }>(
      `SELECT u.id, u.username, u.email, u.role_id, r.name AS role_name, u.is_active, u.admin_pin_hash
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.id = ?`,
      [id],
    );
    if (!existing) return c.json({ error: "User not found." }, 404);

    const currentlyActiveAdmin =
      Number(existing.is_active) === 1 && existing.role_name.trim().toLowerCase() === "admin";

    let nextRoleName = existing.role_name;
    if (b.role_id && b.role_id !== existing.role_id) {
      const targetRole = await get<{ id: string; name: string }>("SELECT id, name FROM roles WHERE id = ?", [
        b.role_id,
      ]);
      if (!targetRole) return c.json({ error: "Target role does not exist." }, 400);
      nextRoleName = targetRole.name;
    }
    const nextIsActive = b.is_active !== undefined ? b.is_active : Number(existing.is_active) === 1;
    const willBeActiveAdmin = nextIsActive && nextRoleName.trim().toLowerCase() === "admin";

    if (session?.userId === id && b.is_active === false) {
      return c.json({ error: "You cannot deactivate your own active account." }, 400);
    }

    if (currentlyActiveAdmin && !willBeActiveAdmin) {
      const otherAdmins = await countActiveAdminUsers(id);
      if (otherAdmins === 0) {
        return c.json(
          { error: "Cannot deactivate or demote the last remaining active Admin account." },
          400,
        );
      }
    }

    const nextEmail = b.email !== undefined ? normalizeEmail(b.email) : normalizeEmail(existing.email);
    if (b.email !== undefined && nextEmail && !isValidEmail(nextEmail)) {
      return c.json({ error: "Please enter a valid email address." }, 400);
    }

    const isProfileEdit =
      b.email !== undefined || b.display_name !== undefined || b.role_id !== undefined;
    if (isProfileEdit && isEmailRequiredRoleName(nextRoleName) && (!nextEmail || !isValidEmail(nextEmail))) {
      return c.json({ error: `A valid email address is required for ${nextRoleName} accounts.` }, 400);
    }

    if (b.email !== undefined && nextEmail) {
      const emailDup = await get<{ id: string }>(
        "SELECT id FROM users WHERE lower(trim(email)) = lower(?) AND id != ?",
        [nextEmail, id],
      );
      if (emailDup) {
        return c.json({ error: `Email "${nextEmail}" is already assigned to another user.` }, 409);
      }
    }

    const updates: string[] = [];
    const params: unknown[] = [];

    if (b.display_name !== undefined) {
      updates.push("display_name = ?");
      params.push(b.display_name);
    }
    if (b.email !== undefined) {
      updates.push("email = ?");
      params.push(nextEmail);
    }
    if (b.role_id !== undefined) {
      updates.push("role_id = ?");
      params.push(b.role_id);
    }
    if (b.technician_id !== undefined) {
      updates.push("technician_id = ?");
      params.push(b.technician_id);
    }
    if (b.assigned_box_id !== undefined) {
      updates.push("assigned_box_id = ?");
      params.push(b.assigned_box_id);
    }
    if (b.is_active !== undefined) {
      updates.push("is_active = ?");
      params.push(b.is_active ? 1 : 0);
    }
    if (b.password) {
      updates.push("password_hash = ?");
      params.push(await hashSecret(b.password));
      updates.push("must_change_password = 0");
    }
    if (b.admin_pin) {
      updates.push("admin_pin_hash = ?");
      params.push(await hashSecret(b.admin_pin));
    } else if (willBeActiveAdmin && !existing.admin_pin_hash) {
      updates.push("admin_pin_hash = ?");
      params.push(await hashSecret((process.env.ADMIN_PIN || "1234").trim()));
    }

    const cfg = getRuntimeConfig();
    const wasActive = Number(existing.is_active) === 1;
    // Transition-only guards: only block edits that actually consume a NEW seat.
    const consumesUserSeat = !wasActive && nextIsActive;
    const consumesAdminSeat = !currentlyActiveAdmin && willBeActiveAdmin;

    const updateBlocked = runInTransactionSync((db) => {
      if (consumesUserSeat && cfg.maxUsers > 0) {
        const row = db.prepare("SELECT COUNT(*) AS n FROM users WHERE is_active = 1").get() as
          | { n: number }
          | undefined;
        const activeUsers = Number(row?.n ?? 0);
        if (activeUsers >= cfg.maxUsers) {
          return {
            error: "user_limit_reached" as const,
            message: `Active user limit reached (${activeUsers}/${cfg.maxUsers}). Deactivate an existing user to free a seat.`,
            activeUsers,
            maxUsers: cfg.maxUsers,
          };
        }
      }
      if (consumesAdminSeat && cfg.maxAdminUsers > 0) {
        const row = db
          .prepare(
            `SELECT COUNT(*) AS n FROM users u
             JOIN roles r ON r.id = u.role_id
             WHERE u.is_active = 1 AND lower(r.name) = 'admin'`,
          )
          .get() as { n: number } | undefined;
        const activeAdmins = Number(row?.n ?? 0);
        if (activeAdmins >= cfg.maxAdminUsers) {
          return {
            error: "admin_limit_reached" as const,
            message: `Active Admin limit reached (${activeAdmins}/${cfg.maxAdminUsers}). Demote or deactivate an existing Admin to free a seat.`,
            activeAdmins,
            maxAdminUsers: cfg.maxAdminUsers,
            activeUsers: activeAdmins,
            maxUsers: cfg.maxAdminUsers,
          };
        }
      }

      if (updates.length > 0) {
        const boundParams = [...params, id].map((v) =>
          v === undefined || v === null ? null : typeof v === "boolean" ? (v ? 1 : 0) : v,
        ) as Array<string | number | null>;
        db.prepare(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`).run(...boundParams);
      }
      return null;
    });

    if (updateBlocked) {
      return c.json(updateBlocked, 403);
    }

    // Revoke active sessions immediately if user was deactivated or password was reset
    if (b.is_active === false || Boolean(b.password)) {
      await revokeAllUserSessions(id);
    }

    if (b.is_active !== undefined && b.is_active !== wasActive) {
      await recordRequestAuditLog(c, {
        actorUserId: session?.userId ?? null,
        actorUsername: session?.username || "admin",
        targetUserId: id,
        action: b.is_active ? "user_reactivated" : "user_deactivated",
        metadata: {
          target_username: existing.username,
          sessions_revoked: !b.is_active,
        },
      });
    }

    if (b.password) {
      await invalidateUserPasswordResetTokens(id);
      await recordRequestAuditLog(c, {
        actorUserId: session?.userId ?? null,
        actorUsername: session?.username || "admin",
        targetUserId: id,
        action: "admin_password_set",
        metadata: {
          target_username: existing.username,
          sessions_revoked: true,
        },
      });
    }

    await syncUserTechnicianProfile(id, {
      email: b.email !== undefined ? (nextEmail ?? "") : undefined,
      phone: b.phone,
      color: b.color,
      preferredTechnicianId: b.technician_id,
    });
    void emitRealtimeEvent({ type: "technician.updated", id });
    void emitRealtimeEvent({ type: "user.updated", id });

    const allUsers = await loadAllUsersSummary();
    const user = allUsers.find((u) => u.id === id);
    return c.json({ user }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/admin/users/{id}/reset-password",
    request: { params: IdParam },
    responses: {
      200: {
        description: "Temporary password generated and user sessions revoked",
        content: json(z.object({ ok: z.boolean(), tempPassword: z.string() })),
      },
      400: { description: "Self-reset disallowed", content: json(ErrorSchema) },
      403: { description: "Admin role, permission, and Admin PIN required", content: json(ErrorSchema) },
      404: { description: "User not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const { id } = c.req.valid("param");
    if (session && session.userId === id) {
      return c.json(
        {
          error:
            "You cannot reset your own currently logged-in account here. Use Change Password in Account Settings instead.",
          code: "SELF_RESET_FORBIDDEN",
        },
        400,
      );
    }

    const target = await get<{ id: string; username: string; display_name: string }>(
      "SELECT id, username, display_name FROM users WHERE id = ?",
      [id],
    );
    if (!target) {
      return c.json({ error: "User not found." }, 404);
    }

    const tempPassword = generateTemporaryPassword(12);
    const passwordHash = await hashSecret(tempPassword);

    await run("UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?", [
      passwordHash,
      id,
    ]);
    await revokeAllUserSessions(id);
    await invalidateUserPasswordResetTokens(id);

    await recordRequestAuditLog(c, {
      actorUserId: session?.userId ?? null,
      actorUsername: session?.username || "admin",
      targetUserId: id,
      action: "admin_password_reset",
      metadata: {
        target_username: target.username,
        sessions_revoked: true,
        must_change_password: true,
      },
    });

    void emitRealtimeEvent({ type: "user.updated", id });
    return c.json({ ok: true, tempPassword }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/admin/users/{id}/reset-2fa",
    request: { params: IdParam },
    responses: {
      200: { description: "Target user's 2FA disabled and active sessions revoked", content: json(OkSchema) },
      400: { description: "Self-reset disallowed", content: json(ErrorSchema) },
      403: { description: "Admin role, permission, and Admin PIN required", content: json(ErrorSchema) },
      404: { description: "User not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const { id } = c.req.valid("param");
    if (session && session.userId === id) {
      return c.json(
        {
          error: "You cannot reset 2FA on your own currently logged-in account here. Use Account & Security settings instead.",
          code: "SELF_RESET_FORBIDDEN",
        },
        400,
      );
    }

    const target = await get<{ id: string; username: string; display_name: string; totp_enabled: number }>(
      "SELECT id, username, display_name, totp_enabled FROM users WHERE id = ?",
      [id],
    );
    if (!target) {
      return c.json({ error: "User not found." }, 404);
    }

    await disableUserTotp(id);
    await revokeAllUserSessions(id);
    await recordRequestAuditLog(c, {
      actorUserId: session?.userId ?? null,
      actorUsername: session?.username || "admin",
      targetUserId: id,
      action: "admin_totp_reset",
      metadata: {
        target_username: target.username,
        was_enabled: Number(target.totp_enabled) === 1,
        sessions_revoked: true,
      },
    });

    void emitRealtimeEvent({ type: "user.updated", id });
    return c.json({ ok: true }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/admin/users/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "User deleted", content: json(OkSchema) },
      400: { description: "Cannot delete self or last active Admin", content: json(ErrorSchema) },
      404: { description: "User not found", content: json(ErrorSchema) },
      409: { description: "User has linked historical records", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse || !session) return errorResponse as never;

    const { id } = c.req.valid("param");
    if (session.userId === id) {
      return c.json({ error: "You cannot delete your own active Admin account." }, 400);
    }
    const existing = await get<{
      id: string;
      username: string;
      technician_id: string | null;
      role_name: string;
      is_active: number;
    }>(
      `SELECT u.id, u.username, u.technician_id, r.name AS role_name, u.is_active
       FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?`,
      [id],
    );
    if (!existing) return c.json({ error: "User not found." }, 404);
    if (Number(existing.is_active) === 1 && existing.role_name.trim().toLowerCase() === "admin") {
      const otherAdmins = await countActiveAdminUsers(id);
      if (otherAdmins === 0) {
        return c.json({ error: "Cannot delete the last remaining active Admin account." }, 400);
      }
    }

    const historicalCount = await countUserHistoricalRecords(id, existing.technician_id, existing.username);
    if (historicalCount > 0) {
      return c.json(
        {
          error: `Cannot permanently delete @${existing.username}: ${historicalCount} linked historical record${historicalCount === 1 ? "" : "s"} exist. Deactivate the account instead to revoke access while preserving history.`,
          code: "USER_HAS_HISTORY",
          historical_record_count: historicalCount,
        },
        409,
      );
    }

    await deactivateTechnicianForDeletedUser(id);
    await revokeAllUserSessions(id);
    await run("DELETE FROM users WHERE id = ?", [id]);
    await recordRequestAuditLog(c, {
      actorUserId: session.userId,
      actorUsername: session.username,
      targetUserId: id,
      action: "user_deleted",
      metadata: {
        target_username: existing.username,
      },
    });
    void emitRealtimeEvent({ type: "technician.updated", id });
    void emitRealtimeEvent({ type: "user.updated", id });
    return c.json({ ok: true }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "get",
    path: "/api/admin/users/{id}/permissions",
    request: { params: IdParam },
    responses: {
      200: { description: "User permission override matrix & effective permissions", content: json(z.any()) },
      404: { description: "User not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const { id } = c.req.valid("param");
    const user = await get<{
      id: string;
      username: string;
      display_name: string;
      role_id: string;
      role_name: string;
    }>(
      `SELECT u.id, u.username, u.display_name, u.role_id, r.name AS role_name
       FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?`,
      [id],
    );
    if (!user) return c.json({ error: "User not found." }, 404);

    const { rolePermissions, userOverrides, effectivePermissions } = await getUserEffectivePermissions(
      user.id,
      user.role_id,
    );

    return c.json(
      {
        user,
        rolePermissions,
        userOverrides,
        effectivePermissions,
        catalog: PERMISSIONS_CATALOG,
      },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "put",
    path: "/api/admin/users/{id}/permissions",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            overrides: z.record(z.string(), z.boolean()),
          }),
        ),
      },
    },
    responses: {
      200: { description: "User permission overrides saved", content: json(z.any()) },
      400: { description: "Role-ceiling violation or invalid input", content: json(ErrorSchema) },
      404: { description: "User not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const { id } = c.req.valid("param");
    const { overrides } = c.req.valid("json");
    const user = await get<{
      id: string;
      username: string;
      display_name: string;
      role_id: string;
      role_name: string;
    }>(
      `SELECT u.id, u.username, u.display_name, u.role_id, r.name AS role_name
       FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?`,
      [id],
    );
    if (!user) return c.json({ error: "User not found." }, 404);

    const rolePerms = await getRolePermissionsMap(user.role_id);
    const isAdminUser = user.role_name.trim().toLowerCase() === "admin";

    const normalizedOverrides = syncConsolidatedPermissionRecord(overrides);
    for (const [key, desired] of Object.entries(normalizedOverrides)) {
      if (!isValidPermissionKey(key)) continue;

      if (canUserOptInAboveRole(key)) {
        // Opt-in capable permissions (e.g. action.field_assignable) may be toggled ON or OFF relative to role default
        const roleDefault = rolePerms[key] === true;
        if (Boolean(desired) === roleDefault) {
          await run("DELETE FROM user_permissions WHERE user_id = ? AND permission_key = ?", [id, key]);
        } else {
          await run(
            `INSERT INTO user_permissions (user_id, permission_key, enabled)
             VALUES (?, ?, ?)
             ON CONFLICT(user_id, permission_key) DO UPDATE SET enabled = excluded.enabled`,
            [id, key, desired ? 1 : 0],
          );
        }
        continue;
      }

      // Strict Role-Ceiling Enforcement for all other permissions: ignore or keep false if role has it disabled
      if (!rolePerms[key]) {
        await run("DELETE FROM user_permissions WHERE user_id = ? AND permission_key = ?", [id, key]);
        continue;
      }
      if (isAdminUser && key === "action.users.manage" && desired === false) {
        const otherAdmins = await countActiveAdminUsers(id);
        if (otherAdmins === 0) {
          return c.json({ error: "Cannot disable user management for the last active Admin." }, 400);
        }
      }
      if (desired === false) {
        await run(
          `INSERT INTO user_permissions (user_id, permission_key, enabled)
           VALUES (?, ?, 0)
           ON CONFLICT(user_id, permission_key) DO UPDATE SET enabled = 0`,
          [id, key],
        );
      } else {
        // Default when allowed by role is enabled=true (clean override row)
        await run("DELETE FROM user_permissions WHERE user_id = ? AND permission_key = ?", [id, key]);
      }
    }

    await syncUserTechnicianProfile(id);
    void emitRealtimeEvent({ type: "technician.updated", id });
    void emitRealtimeEvent({ type: "user.updated", id });

    const updated = await getUserEffectivePermissions(user.id, user.role_id);
    return c.json({ user, ...updated }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "post",
    path: "/api/admin/users/{id}/permissions/reset",
    request: { params: IdParam },
    responses: {
      200: { description: "User overrides cleared to role defaults", content: json(z.any()) },
      404: { description: "User not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const { id } = c.req.valid("param");
    const user = await get<{ id: string; username: string; display_name: string; role_id: string; role_name: string }>(
      `SELECT u.id, u.username, u.display_name, u.role_id, r.name AS role_name
       FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?`,
      [id],
    );
    if (!user) return c.json({ error: "User not found." }, 404);

    await run("DELETE FROM user_permissions WHERE user_id = ?", [id]);
    await syncUserTechnicianProfile(id);
    void emitRealtimeEvent({ type: "technician.updated", id });
    void emitRealtimeEvent({ type: "user.updated", id });

    const updated = await getUserEffectivePermissions(user.id, user.role_id);
    return c.json({ user, ...updated }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "get",
    path: "/api/admin/users/{id}/sessions",
    request: { params: IdParam },
    responses: {
      200: { description: "Active sessions for user", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    const sessions = await query<{
      id: string;
      user_id: string;
      user_agent: string;
      ip_address: string;
      admin_unlocked_until: string | null;
      expires_at: string;
      created_at: string;
    }>(
      `SELECT id, user_id, user_agent, ip_address, admin_unlocked_until, expires_at, created_at
       FROM user_sessions
       WHERE user_id = ? AND expires_at > datetime('now')
       ORDER BY created_at DESC`,
      [id],
    );
    return c.json(
      {
        sessions: sessions.map((s) => ({
          ...s,
          is_current: session?.sessionId === s.id,
        })),
      },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/admin/users/{id}/sessions",
    request: { params: IdParam },
    responses: {
      200: { description: "All active sessions revoked for user", content: json(OkSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    await revokeAllUserSessions(id);
    return c.json({ ok: true }, 200);
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/admin/sessions/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Session revoked", content: json(OkSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    await run("DELETE FROM user_sessions WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);

// ════════════════════════════════════════════════════════════════════
// 4. ADMIN SECURITY AUDIT LOG VIEWER & CSV EXPORT (`/api/admin/audit-log`)
// ════════════════════════════════════════════════════════════════════

fsmAdminUsersApp.openapi(
  createRoute({
    method: "get",
    path: "/api/admin/audit-log",
    request: {
      query: z.object({
        action: z.string().trim().max(80).optional(),
        q: z.string().trim().max(120).optional(),
        from: z.string().trim().max(40).optional(),
        to: z.string().trim().max(40).optional(),
        limit: z.string().trim().optional(),
        format: z.enum(["json", "csv"]).optional(),
      }),
    },
    responses: {
      200: { description: "Security audit log entries (JSON or CSV)", content: json(z.any()) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const qParams = c.req.valid("query");
    const parsedLimit = Number.parseInt(qParams.limit || "100", 10);
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(500, parsedLimit)) : 100;

    const where: string[] = [];
    const params: unknown[] = [];

    if (qParams.action && qParams.action !== "all") {
      where.push("l.action = ?");
      params.push(qParams.action);
    }
    if (qParams.q) {
      const like = `%${qParams.q.toLowerCase()}%`;
      where.push(
        "(lower(l.actor_username) LIKE ? OR lower(COALESCE(tu.username, '')) LIKE ? OR lower(COALESCE(tu.display_name, '')) LIKE ? OR lower(l.action) LIKE ?)",
      );
      params.push(like, like, like, like);
    }
    if (qParams.from) {
      where.push("l.created_at >= ?");
      params.push(qParams.from);
    }
    if (qParams.to) {
      where.push("l.created_at <= ?");
      params.push(qParams.to.length === 10 ? `${qParams.to} 23:59:59` : qParams.to);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = await query<{
      id: string;
      actor_user_id: string | null;
      actor_username: string;
      target_user_id: string | null;
      target_username: string | null;
      target_display_name: string | null;
      action: string;
      metadata_json: string;
      ip_address: string;
      user_agent: string;
      created_at: string;
    }>(
      `SELECT
         l.id,
         l.actor_user_id,
         l.actor_username,
         l.target_user_id,
         tu.username AS target_username,
         tu.display_name AS target_display_name,
         l.action,
         l.metadata_json,
         COALESCE(l.ip_address, '') AS ip_address,
         COALESCE(l.user_agent, '') AS user_agent,
         l.created_at
       FROM auth_audit_log l
       LEFT JOIN users tu ON tu.id = l.target_user_id
       ${whereClause}
       ORDER BY l.created_at DESC, l.rowid DESC
       LIMIT ?`,
      [...params, limit],
    );

    const countRow = await get<{ n: number }>(
      `SELECT COUNT(*) AS n
       FROM auth_audit_log l
       LEFT JOIN users tu ON tu.id = l.target_user_id
       ${whereClause}`,
      params,
    );

    if (qParams.format === "csv") {
      const header = [
        "Timestamp",
        "Action",
        "Actor",
        "Target Username",
        "Target Name",
        "Details",
        "IP Address",
        "Device / User-Agent",
      ].join(",");
      const lines = rows.map((r) =>
        [
          csvSafeCell(r.created_at),
          csvSafeCell(r.action),
          csvSafeCell(r.actor_username || "system"),
          csvSafeCell(r.target_username || ""),
          csvSafeCell(r.target_display_name || ""),
          csvSafeCell(r.metadata_json || "{}"),
          csvSafeCell(r.ip_address || ""),
          csvSafeCell(r.user_agent || ""),
        ].join(","),
      );
      const csv = [header, ...lines].join("\r\n");
      return new Response(csv, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="rikin-security-audit-log.csv"',
          "Cache-Control": "no-store",
        },
      }) as never;
    }

    const actionRows = await query<{ action: string }>(
      "SELECT DISTINCT action FROM auth_audit_log ORDER BY action ASC",
    );

    return c.json(
      {
        entries: rows.map((r) => {
          let metadata: Record<string, unknown> = {};
          try {
            metadata = JSON.parse(r.metadata_json || "{}") as Record<string, unknown>;
          } catch {
            metadata = {};
          }
          return {
            id: r.id,
            actor_user_id: r.actor_user_id,
            actor_username: r.actor_username,
            target_user_id: r.target_user_id,
            target_username: r.target_username,
            target_display_name: r.target_display_name,
            action: r.action,
            metadata,
            ip_address: r.ip_address || "",
            user_agent: r.user_agent || "",
            created_at: r.created_at,
          };
        }),
        total: Number(countRow?.n ?? rows.length),
        actions: actionRows.map((a) => a.action),
      },
      200,
    );
  },
);

fsmAdminUsersApp.openapi(
  createRoute({
    method: "get",
    path: "/api/admin/audit-log/billing-credits",
    request: {
      query: z.object({
        limit: z.string().trim().optional(),
      }),
    },
    responses: {
      200: { description: "Recent billing credit issuance and application audit entries", content: json(z.any()) },
      403: { description: "Admin sudo required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const parsedLimit = Number.parseInt(c.req.valid("query").limit || "100", 10);
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(250, parsedLimit)) : 100;

    type BillingCreditAuditRow = {
      id: string;
      event_type: "credit_issued" | "credit_applied";
      actor: string;
      customer_name: string;
      invoice_number: string;
      amount_cents: number;
      reason: string;
      created_at: string;
    };

    const entries: BillingCreditAuditRow[] = [];

    try {
      const issuedRows = await query<{
        id: string;
        created_by_name: string;
        actor_username: string | null;
        customer_name: string | null;
        invoice_number: string | null;
        amount_cents: number;
        reason: string;
        created_at: string;
      }>(
        `SELECT
           cc.id,
           cc.created_by_name,
           u.username AS actor_username,
           cust.name AS customer_name,
           inv.invoice_number AS invoice_number,
           cc.amount_cents,
           cc.reason,
           cc.created_at
         FROM customer_credits cc
         LEFT JOIN users u ON u.id = cc.created_by_user_id
         LEFT JOIN customers cust ON cust.id = cc.customer_id
         LEFT JOIN invoices inv ON inv.id = cc.source_invoice_id
         ORDER BY cc.created_at DESC
         LIMIT ?`,
        [limit],
      );
      for (const r of issuedRows) {
        entries.push({
          id: `credit-issued-${r.id}`,
          event_type: "credit_issued",
          actor: r.actor_username ? `@${r.actor_username}` : r.created_by_name || "system",
          customer_name: r.customer_name || "Customer",
          invoice_number: r.invoice_number || "",
          amount_cents: Number(r.amount_cents || 0),
          reason: r.reason || "",
          created_at: r.created_at,
        });
      }
    } catch {
      // Table may not be initialized on brand-new instances before billing pipeline runs
    }

    try {
      const appliedRows = await query<{
        id: string;
        actor_username: string | null;
        actor_display_name: string | null;
        customer_name: string | null;
        invoice_number: string | null;
        amount_cents: number;
        reason: string | null;
        created_at: string;
      }>(
        `SELECT
           cca.id,
           u.username AS actor_username,
           u.display_name AS actor_display_name,
           cust.name AS customer_name,
           inv.invoice_number AS invoice_number,
           cca.amount_cents,
           cc.reason AS reason,
           cca.created_at
         FROM customer_credit_applications cca
         JOIN customer_credits cc ON cc.id = cca.credit_id
         LEFT JOIN users u ON u.id = cca.applied_by_user_id
         LEFT JOIN customers cust ON cust.id = cc.customer_id
         LEFT JOIN invoices inv ON inv.id = cca.invoice_id
         ORDER BY cca.created_at DESC
         LIMIT ?`,
        [limit],
      );
      for (const r of appliedRows) {
        entries.push({
          id: `credit-applied-${r.id}`,
          event_type: "credit_applied",
          actor: r.actor_username ? `@${r.actor_username}` : r.actor_display_name || "system",
          customer_name: r.customer_name || "Customer",
          invoice_number: r.invoice_number || "",
          amount_cents: Number(r.amount_cents || 0),
          reason: r.reason || "",
          created_at: r.created_at,
        });
      }
    } catch {
      // Ignore if table not initialized yet
    }

    entries.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));

    return c.json({ entries: entries.slice(0, limit) }, 200);
  },
);
