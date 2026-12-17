import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { get, query, run } from "./db.js";
import {
  ALL_PERMISSION_KEYS,
  PERMISSIONS_CATALOG,
  canUserOptInAboveRole,
  getDefaultLandingRoute,
  isValidPermissionKey,
  type PermissionKey,
} from "../shared/permissions.js";
import { hashSecret, verifySecret } from "./lib/crypto.js";
import {
  buildSessionCookieHeader,
  checkAuthLockout,
  countActiveAdminUsers,
  createUserSession,
  ensureAuthRbacSchema,
  extractRequestIp,
  extractSessionTokenFromContext,
  getRolePermissionsMap,
  getUserEffectivePermissions,
  isRequestSecure,
  lockAdminSudoWindow,
  normalizeUsername,
  recordAuthAttempt,
  revokeAllUserSessions,
  revokeSessionByToken,
  unlockAdminSudoWindow,
  verifyAdminPinForUser,
  type AuthenticatedSession,
} from "./lib/auth-store.js";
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
    displayName: session.displayName,
    name: session.displayName,
    roleId: session.roleId,
    roleName: session.roleName,
    role: session.role,
    isSystemAdmin: session.isSystemAdmin,
    technicianId: session.technicianId,
    assignedBoxId: session.assignedBoxId,
    mustChangePassword: session.mustChangePassword,
    effectivePermissions: session.effectivePermissions,
    adminUnlocked: session.adminUnlocked,
    adminUnlockedUntil: session.adminUnlockedUntil,
    sessionExpiresAt: session.sessionExpiresAt,
  };
}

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
        sessionExpiresAt: session ? session.sessionExpiresAt : null,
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
      display_name: string;
      role_id: string;
      role_name: string;
      technician_id: string | null;
      assigned_box_id: string | null;
      password_hash: string;
      is_active: number;
      must_change_password: number;
    }>(
      `SELECT u.id, u.username, u.display_name, u.role_id, r.name AS role_name,
              u.technician_id, u.assigned_box_id, u.password_hash, u.is_active, u.must_change_password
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

    const sessionUser: AuthenticatedSession = {
      sessionId: created.sessionId,
      userId: userRow.id,
      username: userRow.username,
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
      effectivePermissions,
      adminUnlocked: false,
      adminUnlockedUntil: null,
      sessionExpiresAt: created.expiresAt,
      authSource: "cookie",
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
      200: { description: "Admin sudo mode unlocked for 15 minutes", content: json(z.any()) },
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
    return c.json({ ok: true, adminUnlocked: true, adminUnlockedUntil: until }, 200);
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

fsmAdminUsersApp.openapi(
  createRoute({
    method: "put",
    path: "/api/auth/password",
    request: {
      body: {
        content: json(
          z.object({
            current_password: z.string().min(1).max(128),
            new_password: z.string().min(6, "New password must be at least 6 characters").max(128),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Password updated", content: json(OkSchema) },
      400: { description: "Invalid current password", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const session = await getSessionFromContext(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const { current_password, new_password } = c.req.valid("json");

    const row = await get<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", [session.userId]);
    if (!row || !(await verifySecret(current_password, row.password_hash))) {
      return c.json({ error: "Current password is incorrect." }, 400);
    }

    const nextHash = await hashSecret(new_password);
    await run("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?", [
      nextHash,
      session.userId,
    ]);
    // Revoke other active sessions for this user, keep current session alive
    await run("DELETE FROM user_sessions WHERE user_id = ? AND id != ?", [session.userId, session.sessionId]);
    return c.json({ ok: true }, 200);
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
// 2. ADMIN-ONLY ROLE PRESETS & CUSTOM ROLES (`/api/admin/roles`)
// ════════════════════════════════════════════════════════════════════

async function loadAllRolesWithPermissions() {
  const roles = await query<{
    id: string;
    name: string;
    description: string;
    is_system: number;
    created_at: string;
    user_count: number;
  }>(
    `SELECT r.id, r.name, r.description, r.is_system, r.created_at,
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
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const b = c.req.valid("json");
    const dup = await get<{ id: string }>("SELECT id FROM roles WHERE lower(name) = lower(?)", [b.name]);
    if (dup) return c.json({ error: `A role named "${b.name}" already exists.` }, 409);

    const created = await get<{ id: string; name: string; description: string; is_system: number; created_at: string }>(
      "INSERT INTO roles (name, description, is_system) VALUES (?, ?, 0) RETURNING id, name, description, is_system, created_at",
      [b.name, b.description || ""],
    );
    const roleId = created!.id;

    let basePerms: Partial<Record<PermissionKey, boolean>> = {};
    if (b.clone_from_role_id) {
      basePerms = await getRolePermissionsMap(b.clone_from_role_id);
    }

    for (const key of ALL_PERMISSION_KEYS) {
      const explicitVal = b.permissions && typeof b.permissions[key] === "boolean" ? b.permissions[key] : undefined;
      const enabled = explicitVal !== undefined ? explicitVal : Boolean(basePerms[key]);
      await run(
        "INSERT INTO role_permissions (role_id, permission_key, enabled) VALUES (?, ?, ?)",
        [roleId, key, enabled ? 1 : 0],
      );
    }

    const permissions = await getRolePermissionsMap(roleId);
    return c.json(
      {
        role: {
          ...created!,
          is_system: false,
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
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const role = await get<{ id: string; name: string; description: string; is_system: number; created_at: string }>(
      "SELECT id, name, description, is_system, created_at FROM roles WHERE id = ?",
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

    if (b.permissions) {
      for (const [key, val] of Object.entries(b.permissions)) {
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

    const updated = await get<{ id: string; name: string; description: string; is_system: number; created_at: string }>(
      "SELECT id, name, description, is_system, created_at FROM roles WHERE id = ?",
      [id],
    );
    const affectedUsers = await query<{ id: string }>("SELECT id FROM users WHERE role_id = ?", [id]);
    for (const u of affectedUsers) {
      await syncUserTechnicianProfile(u.id);
    }
    void emitRealtimeEvent({ type: "technician.updated", id: `role:${id}` });
    void emitRealtimeEvent({ type: "user.updated", id: `role:${id}` });

    const permissions = await getRolePermissionsMap(id);
    return c.json({ role: { ...updated!, is_system: Number(updated!.is_system) === 1, permissions } }, 200);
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
    const { errorResponse } = await checkPermission(c, "action.users.manage", {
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
    created_at: string;
    last_login_at: string | null;
    active_session_count: number;
    override_count: number;
    is_field_assignable: number;
  }>(
    `SELECT
       u.id, u.username, u.display_name, u.role_id,
       r.name AS role_name, r.is_system AS is_system_role,
       u.technician_id, t.name AS technician_name,
       t.email AS technician_email, t.phone AS technician_phone,
       t.color AS technician_color, t.active AS technician_active,
       u.assigned_box_id, b.identifier AS assigned_box_identifier,
       u.is_active,
       CASE WHEN u.admin_pin_hash IS NOT NULL AND u.admin_pin_hash != '' THEN 1 ELSE 0 END AS has_admin_pin,
       u.must_change_password,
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

  return rows.map((u) => ({
    ...u,
    is_active: Number(u.is_active) === 1,
    has_admin_pin: Number(u.has_admin_pin) === 1,
    must_change_password: Number(u.must_change_password) === 1,
    active_session_count: Number(u.active_session_count || 0),
    override_count: Number(u.override_count || 0),
    is_field_assignable: Number(u.is_field_assignable) === 1,
    technician_active: u.technician_active != null ? Number(u.technician_active) === 1 : null,
  }));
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
    return c.json({ users }, 200);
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

    const passwordHash = await hashSecret(b.password);
    let adminPinHash: string | null = null;
    if (b.admin_pin && b.admin_pin.trim().length >= 4) {
      adminPinHash = await hashSecret(b.admin_pin.trim());
    } else if (role.name.trim().toLowerCase() === "admin") {
      adminPinHash = await hashSecret((process.env.ADMIN_PIN || "1234").trim());
    }

    const created = await get<{ id: string }>(
      `INSERT INTO users (username, display_name, role_id, technician_id, assigned_box_id, password_hash, admin_pin_hash, is_active, must_change_password)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0) RETURNING id`,
      [
        cleanUsername,
        b.display_name,
        b.role_id,
        b.technician_id ?? null,
        b.assigned_box_id ?? null,
        passwordHash,
        adminPinHash,
        b.is_active ? 1 : 0,
      ],
    );

    await syncUserTechnicianProfile(created!.id, {
      email: b.email,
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
            email: z.string().trim().max(160).optional(),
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
    const b = c.req.valid("json");

    const existing = await get<{
      id: string;
      username: string;
      role_id: string;
      role_name: string;
      is_active: number;
      admin_pin_hash: string | null;
    }>(
      `SELECT u.id, u.username, u.role_id, r.name AS role_name, u.is_active, u.admin_pin_hash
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

    if (currentlyActiveAdmin && !willBeActiveAdmin) {
      const otherAdmins = await countActiveAdminUsers(id);
      if (otherAdmins === 0) {
        return c.json(
          { error: "Cannot deactivate or demote the last remaining active Admin account." },
          400,
        );
      }
    }

    const updates: string[] = [];
    const params: unknown[] = [];

    if (b.display_name !== undefined) {
      updates.push("display_name = ?");
      params.push(b.display_name);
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

    if (updates.length > 0) {
      params.push(id);
      await run(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`, params);
    }

    // Revoke active sessions immediately if user was deactivated or password was reset
    if (b.is_active === false || Boolean(b.password)) {
      await revokeAllUserSessions(id);
    }

    await syncUserTechnicianProfile(id, {
      email: b.email,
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
    method: "delete",
    path: "/api/admin/users/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "User deleted", content: json(OkSchema) },
      400: { description: "Cannot delete self or last active Admin", content: json(ErrorSchema) },
      404: { description: "User not found", content: json(ErrorSchema) },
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
    const existing = await get<{ id: string; role_name: string; is_active: number }>(
      `SELECT u.id, r.name AS role_name, u.is_active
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
    await deactivateTechnicianForDeletedUser(id);
    await revokeAllUserSessions(id);
    await run("DELETE FROM users WHERE id = ?", [id]);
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

    for (const [key, desired] of Object.entries(overrides)) {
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
