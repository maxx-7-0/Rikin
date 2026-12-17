import type { Context } from "hono";
import { get, getRawDatabase, query, run } from "../db.js";
import {
  ALL_PERMISSION_KEYS,
  SYSTEM_ROLE_SEEDS,
  buildEmptyPermissionsMap,
  isValidPermissionKey,
  resolveEffectivePermissions,
  type EffectivePermissionsMap,
  type PermissionKey,
} from "../../shared/permissions.js";
import {
  constantTimeStringEqual,
  generateSessionToken,
  hashSecret,
  sha256Hex,
  verifySecret,
} from "./crypto.js";
import { backfillUsersAndTechnicians } from "./technician-sync.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export const SESSION_COOKIE_NAME = "rikin_session";
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days (2592000)
export const ADMIN_STEP_UP_MINUTES = 15;
export const BRUTE_FORCE_MAX_FAILURES = 5;
export const BRUTE_FORCE_WINDOW_MINUTES = 15;

export type LegacyStaffRole = "admin" | "dispatcher" | "technician";

export interface AuthenticatedSession {
  sessionId: string;
  userId: string;
  username: string;
  displayName: string;
  /** Legacy compatibility field mirroring displayName */
  name: string;
  roleId: string;
  roleName: string;
  /** Legacy lowercase role slug for backwards-compatible UI checks */
  role: LegacyStaffRole;
  isSystemAdmin: boolean;
  technicianId: string | null;
  assignedBoxId: string | null;
  mustChangePassword: boolean;
  effectivePermissions: EffectivePermissionsMap;
  adminUnlocked: boolean;
  adminUnlockedUntil: string | null;
  sessionExpiresAt: string;
  authSource: "cookie" | "bearer";
}

export interface RoleRecord {
  id: string;
  name: string;
  description: string;
  is_system: number;
  created_at: string;
  permissions: EffectivePermissionsMap;
  user_count?: number;
}

export interface UserSummaryRecord {
  id: string;
  username: string;
  display_name: string;
  role_id: string;
  role_name: string;
  is_system_role: number;
  technician_id: string | null;
  technician_name: string | null;
  assigned_box_id: string | null;
  assigned_box_identifier: string | null;
  is_active: number;
  has_admin_pin: boolean;
  must_change_password: number;
  created_at: string;
  last_login_at: string | null;
  active_session_count: number;
}

let authSchemaDbRef: unknown = null;
let authSchemaPromise: Promise<void> | null = null;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function normalizeUsername(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "")
    .slice(0, 64);
}

export function mapRoleNameToLegacyRole(roleName: string): LegacyStaffRole {
  const lower = (roleName || "").trim().toLowerCase();
  if (lower === "admin" || lower === "administrator") return "admin";
  if (lower === "technician" || lower.includes("tech")) return "technician";
  return "dispatcher";
}

export async function ensureAuthRbacSchema(): Promise<void> {
  const currentDb = getRawDatabase();
  if (authSchemaDbRef === currentDb) return;
  if (authSchemaPromise) return authSchemaPromise;

  authSchemaPromise = (async () => {
    await run(`
      CREATE TABLE IF NOT EXISTS roles (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description TEXT NOT NULL DEFAULT '',
        is_system INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL,
        role_id TEXT NOT NULL REFERENCES roles(id),
        technician_id TEXT REFERENCES technicians(id) ON DELETE SET NULL,
        password_hash TEXT NOT NULL,
        admin_pin_hash TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        assigned_box_id TEXT,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_login_at TEXT
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_users_role ON users(role_id)");
    await run("CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active)");

    await run(`
      CREATE TABLE IF NOT EXISTS role_permissions (
        role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
        permission_key TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (role_id, permission_key)
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS user_permissions (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        permission_key TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (user_id, permission_key)
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS user_sessions (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        user_agent TEXT NOT NULL DEFAULT '',
        ip_address TEXT NOT NULL DEFAULT '',
        admin_unlocked_until TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, expires_at DESC)");

    await run(`
      CREATE TABLE IF NOT EXISTS auth_attempts (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        attempt_type TEXT NOT NULL CHECK(attempt_type IN ('login','admin_pin')),
        identifier TEXT NOT NULL,
        ip_address TEXT NOT NULL DEFAULT '',
        success INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run(
      "CREATE INDEX IF NOT EXISTS idx_auth_attempts_lookup ON auth_attempts(attempt_type, identifier, created_at DESC)",
    );
    await run(
      "CREATE INDEX IF NOT EXISTS idx_auth_attempts_ip ON auth_attempts(attempt_type, ip_address, created_at DESC)",
    );

    await run(`
      CREATE TABLE IF NOT EXISTS processed_mutations (
        mutation_id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL DEFAULT '',
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        response_json TEXT NOT NULL DEFAULT '{}',
        processed_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    // Additive columns if tables already existed from earlier builds
    await ensureColumn("users", "technician_id", "TEXT");
    await ensureColumn("users", "assigned_box_id", "TEXT");
    await ensureColumn("users", "admin_pin_hash", "TEXT");
    await ensureColumn("users", "must_change_password", "INTEGER NOT NULL DEFAULT 0");

    // Optional additive attribution column on ai_ingestion_logs if present
    const aiLogTable = await get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_ingestion_logs'",
    );
    if (aiLogTable) {
      await ensureColumn("ai_ingestion_logs", "username", "TEXT NOT NULL DEFAULT ''");
    }

    // 1. Seed System Roles & Default Permissions (idempotent: never overwrites existing admin edits)
    const roleIdByName = new Map<string, string>();
    for (const seed of SYSTEM_ROLE_SEEDS) {
      let existing = await get<{ id: string }>("SELECT id FROM roles WHERE lower(name) = lower(?)", [seed.name]);
      if (!existing) {
        existing = await get<{ id: string }>(
          "INSERT INTO roles (name, description, is_system) VALUES (?, ?, 1) RETURNING id",
          [seed.name, seed.description],
        );
      } else {
        await run("UPDATE roles SET is_system = 1 WHERE id = ?", [existing.id]);
      }
      const roleId = existing!.id;
      roleIdByName.set(seed.name.toLowerCase(), roleId);

      for (const permKey of ALL_PERMISSION_KEYS) {
        const enabledVal = seed.permissions[permKey] ? 1 : 0;
        await run(
          "INSERT OR IGNORE INTO role_permissions (role_id, permission_key, enabled) VALUES (?, ?, ?)",
          [roleId, permKey, enabledVal],
        );
      }
    }

    // Always lock `action.users.manage` and `can_access_accounting` ON for built-in Admin role
    const adminRoleId = roleIdByName.get("admin")!;
    await run(
      "INSERT INTO role_permissions (role_id, permission_key, enabled) VALUES (?, 'action.users.manage', 1) ON CONFLICT(role_id, permission_key) DO UPDATE SET enabled = 1",
      [adminRoleId],
    );
    await run(
      "INSERT INTO role_permissions (role_id, permission_key, enabled) VALUES (?, 'can_access_accounting', 1) ON CONFLICT(role_id, permission_key) DO UPDATE SET enabled = 1",
      [adminRoleId],
    );

    // 2. Migrate any legacy staff_users into users once (additive, non-destructive)
    const legacyTable = await get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'staff_users'",
    );
    if (legacyTable) {
      const legacyUsers = await query<{
        id: string;
        name: string;
        role: string;
        technician_id: string | null;
        pin_hash: string;
        active: number;
      }>("SELECT id, name, role, technician_id, pin_hash, active FROM staff_users");

      for (const lu of legacyUsers) {
        const alreadyMigrated = await get<{ id: string }>("SELECT id FROM users WHERE id = ?", [lu.id]);
        if (alreadyMigrated) continue;
        const targetRoleName =
          lu.role === "admin" ? "admin" : lu.role === "technician" ? "technician" : "dispatcher";
        const targetRoleId = roleIdByName.get(targetRoleName) || roleIdByName.get("dispatcher")!;
        let baseUsername = normalizeUsername(lu.name.replace(/\s+/g, ".")) || `${targetRoleName}`;
        if (baseUsername === "admin" && targetRoleName !== "admin") baseUsername = `${targetRoleName}.user`;
        let candidate = baseUsername;
        let suffix = 2;
        while (await get<{ id: string }>("SELECT id FROM users WHERE lower(username) = lower(?)", [candidate])) {
          candidate = `${baseUsername}${suffix++}`;
        }
        await run(
          `INSERT OR IGNORE INTO users (id, username, display_name, role_id, technician_id, password_hash, admin_pin_hash, is_active, must_change_password)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          [
            lu.id,
            candidate,
            lu.name,
            targetRoleId,
            lu.technician_id ?? null,
            lu.pin_hash,
            targetRoleName === "admin" ? lu.pin_hash : null,
            lu.active ? 1 : 0,
          ],
        );
      }
    }

    // 3. Seed default `admin` account if no active Admin user exists yet
    const activeAdmins = await get<{ n: number }>(
      `SELECT COUNT(*) AS n
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.is_active = 1 AND lower(r.name) = 'admin'`,
    );
    if ((activeAdmins?.n ?? 0) === 0) {
      const existingAdminUsername = await get<{ id: string }>(
        "SELECT id FROM users WHERE lower(username) = 'admin'",
      );
      const envPassword = (process.env.ADMIN_PASSWORD || "").trim();
      const envPin = (process.env.ADMIN_PIN || "").trim();
      const initialPassword = envPassword.length >= 4 ? envPassword : "admin1234";
      const initialPin = envPin.length >= 4 ? envPin : "1234";
      const usingDefaultCreds = !envPassword && !envPin;
      const [pwHash, pinHash] = await Promise.all([hashSecret(initialPassword), hashSecret(initialPin)]);

      if (existingAdminUsername) {
        await run(
          `UPDATE users
           SET role_id = ?, password_hash = ?, admin_pin_hash = ?, is_active = 1, must_change_password = ?
           WHERE id = ?`,
          [adminRoleId, pwHash, pinHash, usingDefaultCreds ? 1 : 0, existingAdminUsername.id],
        );
      } else {
        await run(
          `INSERT INTO users (username, display_name, role_id, password_hash, admin_pin_hash, is_active, must_change_password)
           VALUES ('admin', 'System Admin', ?, ?, ?, 1, ?)`,
          [adminRoleId, pwHash, pinHash, usingDefaultCreds ? 1 : 0],
        );
      }
    }

    // 4. Idempotent backfill & sync of assignable users <-> technicians (+ default van locations)
    await backfillUsersAndTechnicians();

    authSchemaDbRef = currentDb;
    authSchemaPromise = null;
  })().catch((err) => {
    authSchemaPromise = null;
    authSchemaDbRef = null;
    console.error("Auth/RBAC schema migration error:", err);
    throw err;
  });

  return authSchemaPromise;
}

export async function getRolePermissionsMap(roleId: string): Promise<EffectivePermissionsMap> {
  const rows = await query<{ permission_key: string; enabled: number }>(
    "SELECT permission_key, enabled FROM role_permissions WHERE role_id = ?",
    [roleId],
  );
  const map = buildEmptyPermissionsMap(false);
  for (const row of rows) {
    if (isValidPermissionKey(row.permission_key)) {
      map[row.permission_key] = Number(row.enabled) === 1;
    }
  }
  return map;
}

export async function getUserPermissionOverridesMap(
  userId: string,
): Promise<Partial<Record<PermissionKey, boolean>>> {
  const rows = await query<{ permission_key: string; enabled: number }>(
    "SELECT permission_key, enabled FROM user_permissions WHERE user_id = ?",
    [userId],
  );
  const map: Partial<Record<PermissionKey, boolean>> = {};
  for (const row of rows) {
    if (isValidPermissionKey(row.permission_key)) {
      map[row.permission_key] = Number(row.enabled) !== 0;
    }
  }
  return map;
}

export async function getUserEffectivePermissions(
  userId: string,
  roleId: string,
): Promise<{
  rolePermissions: EffectivePermissionsMap;
  userOverrides: Partial<Record<PermissionKey, boolean>>;
  effectivePermissions: EffectivePermissionsMap;
}> {
  const [rolePermissions, userOverrides] = await Promise.all([
    getRolePermissionsMap(roleId),
    getUserPermissionOverridesMap(userId),
  ]);
  const effectivePermissions = resolveEffectivePermissions(rolePermissions, userOverrides);
  return { rolePermissions, userOverrides, effectivePermissions };
}

export function extractRequestIp(c: Context): string {
  const xff = (c.req.header("x-forwarded-for") || "").split(",")[0]?.trim();
  const realIp = (c.req.header("x-real-ip") || "").trim();
  return (xff || realIp || "127.0.0.1").slice(0, 64);
}

export function isRequestSecure(c: Context): boolean {
  const forwardedProto = (c.req.header("x-forwarded-proto") || "").split(",")[0]?.trim().toLowerCase();
  if (forwardedProto === "https") return true;
  if (forwardedProto === "http") return false;
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

export function buildSessionCookieHeader(rawToken: string, secure: boolean, clear = false): string {
  const value = clear ? "" : encodeURIComponent(rawToken);
  const maxAge = clear ? 0 : SESSION_TTL_SECONDS;
  // On HTTPS (including cross-site AI Studio preview iframes), use SameSite=None; Secure; Partitioned
  // so HttpOnly cookies are reliably persisted and sent. On plain HTTP localhost, use SameSite=Lax.
  if (secure) {
    return `${SESSION_COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAge}`;
  }
  return `${SESSION_COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

export async function createUserSession(params: {
  userId: string;
  userAgent?: string;
  ipAddress?: string;
}): Promise<{ sessionId: string; rawToken: string; expiresAt: string }> {
  await ensureAuthRbacSchema();
  const { rawToken, tokenHash } = generateSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
  const row = await get<{ id: string }>(
    `INSERT INTO user_sessions (user_id, token_hash, user_agent, ip_address, expires_at)
     VALUES (?, ?, ?, ?, ?) RETURNING id`,
    [
      params.userId,
      tokenHash,
      (params.userAgent || "").slice(0, 240),
      (params.ipAddress || "").slice(0, 64),
      expiresAt,
    ],
  );
  await run("UPDATE users SET last_login_at = datetime('now') WHERE id = ?", [params.userId]);
  return { sessionId: row!.id, rawToken, expiresAt };
}

export function extractSessionTokenFromContext(
  c: Context,
): { rawToken: string; authSource: "cookie" | "bearer" } | null {
  const authHeader = c.req.header("Authorization") || "";
  const bearerMatch = /^Bearer\s+([A-Za-z0-9_-]{20,160})$/.exec(authHeader.trim());
  if (bearerMatch) {
    return { rawToken: bearerMatch[1], authSource: "bearer" };
  }
  const cookieToken = parseCookieValue(c.req.header("Cookie"), SESSION_COOKIE_NAME);
  if (cookieToken && /^[A-Za-z0-9_-]{20,160}$/.test(cookieToken)) {
    return { rawToken: cookieToken, authSource: "cookie" };
  }
  return null;
}

export async function resolveUserSession(c: Context): Promise<AuthenticatedSession | null> {
  await ensureAuthRbacSchema();
  const extracted = extractSessionTokenFromContext(c);
  if (!extracted) return null;
  return resolveUserSessionByRawToken(extracted.rawToken, extracted.authSource);
}

export async function resolveUserSessionByRawToken(
  rawToken: string,
  authSource: "cookie" | "bearer",
): Promise<AuthenticatedSession | null> {
  await ensureAuthRbacSchema();
  if (!rawToken || !/^[A-Za-z0-9_-]{20,160}$/.test(rawToken)) return null;

  const tokenHash = sha256Hex(rawToken);
  const row = await get<{
    session_id: string;
    user_id: string;
    username: string;
    display_name: string;
    role_id: string;
    role_name: string;
    role_is_system: number;
    technician_id: string | null;
    assigned_box_id: string | null;
    is_active: number;
    must_change_password: number;
    admin_unlocked_until: string | null;
    expires_at: string;
  }>(
    `SELECT
       s.id AS session_id,
       s.user_id,
       u.username,
       u.display_name,
       u.role_id,
       r.name AS role_name,
       r.is_system AS role_is_system,
       u.technician_id,
       u.assigned_box_id,
       u.is_active,
       u.must_change_password,
       s.admin_unlocked_until,
       s.expires_at
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id
     JOIN roles r ON r.id = u.role_id
     WHERE s.token_hash = ?`,
    [tokenHash],
  );

  if (!row) return null;
  if (Number(row.is_active) !== 1 || Date.parse(row.expires_at) <= Date.now()) {
    await run("DELETE FROM user_sessions WHERE id = ?", [row.session_id]);
    return null;
  }

  const { effectivePermissions } = await getUserEffectivePermissions(row.user_id, row.role_id);
  const isSystemAdmin = row.role_name.trim().toLowerCase() === "admin";
  if (isSystemAdmin) {
    effectivePermissions["action.users.manage"] = true;
  }

  const unlockedUntilMs = row.admin_unlocked_until ? Date.parse(row.admin_unlocked_until) : 0;
  const adminUnlocked = Boolean(unlockedUntilMs && unlockedUntilMs > Date.now());

  return {
    sessionId: row.session_id,
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name,
    name: row.display_name,
    roleId: row.role_id,
    roleName: row.role_name,
    role: mapRoleNameToLegacyRole(row.role_name),
    isSystemAdmin,
    technicianId: row.technician_id || null,
    assignedBoxId: row.assigned_box_id || null,
    mustChangePassword: Number(row.must_change_password) === 1,
    effectivePermissions,
    adminUnlocked,
    adminUnlockedUntil: adminUnlocked ? row.admin_unlocked_until : null,
    sessionExpiresAt: row.expires_at,
    authSource,
  };
}

export async function revokeSessionByToken(rawToken: string): Promise<void> {
  await ensureAuthRbacSchema();
  await run("DELETE FROM user_sessions WHERE token_hash = ?", [sha256Hex(rawToken)]);
}

export async function revokeAllUserSessions(userId: string): Promise<void> {
  await ensureAuthRbacSchema();
  await run("DELETE FROM user_sessions WHERE user_id = ?", [userId]);
}

export async function unlockAdminSudoWindow(sessionId: string): Promise<string> {
  const until = new Date(Date.now() + ADMIN_STEP_UP_MINUTES * 60 * 1000).toISOString();
  await run("UPDATE user_sessions SET admin_unlocked_until = ? WHERE id = ?", [until, sessionId]);
  return until;
}

export async function lockAdminSudoWindow(sessionId: string): Promise<void> {
  await run("UPDATE user_sessions SET admin_unlocked_until = NULL WHERE id = ?", [sessionId]);
}

// ── Brute-Force Protection (5 consecutive failures -> 15 min lockout) ──

function parseSqliteUtcMs(ts: string): number {
  const normalized = ts.includes("T") ? ts : ts.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(normalized) ? normalized : `${normalized}Z`;
  return Date.parse(withTz);
}

export async function checkAuthLockout(params: {
  attemptType: "login" | "admin_pin";
  identifier: string;
  ipAddress: string;
}): Promise<{ locked: boolean; retryAfterSec: number }> {
  await ensureAuthRbacSchema();
  const windowIso = new Date(Date.now() - BRUTE_FORCE_WINDOW_MINUTES * 60 * 1000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);

  const checkDimension = async (
    column: "identifier" | "ip_address",
    value: string,
    limit: number,
  ) => {
    if (!value) return { locked: false, retryAfterSec: 0 };
    const rows = await query<{ success: number; created_at: string }>(
      `SELECT success, created_at
       FROM auth_attempts
       WHERE attempt_type = ? AND ${column} = ? AND created_at >= ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
      [params.attemptType, value, windowIso, limit],
    );
    if (rows.length < limit) return { locked: false, retryAfterSec: 0 };
    if (rows.some((r) => Number(r.success) === 1)) return { locked: false, retryAfterSec: 0 };
    const newestMs = parseSqliteUtcMs(rows[0].created_at);
    const unlockMs = newestMs + BRUTE_FORCE_WINDOW_MINUTES * 60 * 1000;
    const retryAfterSec = Math.max(1, Math.ceil((unlockMs - Date.now()) / 1000));
    return { locked: true, retryAfterSec };
  };

  // Enforce 5 consecutive failed attempts per username, and 25 per IP to block credential stuffing
  // without allowing one mistyped login on a shared office NAT IP to lock out other employees.
  const byId = await checkDimension("identifier", params.identifier.toLowerCase(), BRUTE_FORCE_MAX_FAILURES);
  if (byId.locked) return byId;
  return checkDimension("ip_address", params.ipAddress, BRUTE_FORCE_MAX_FAILURES * 5);
}

export async function recordAuthAttempt(params: {
  attemptType: "login" | "admin_pin";
  identifier: string;
  ipAddress: string;
  success: boolean;
}): Promise<void> {
  await ensureAuthRbacSchema();
  await run(
    `INSERT INTO auth_attempts (attempt_type, identifier, ip_address, success)
     VALUES (?, ?, ?, ?)`,
    [params.attemptType, params.identifier.toLowerCase(), params.ipAddress, params.success ? 1 : 0],
  );
}

export async function verifyAdminPinForUser(userId: string, candidatePin: string): Promise<boolean> {
  await ensureAuthRbacSchema();
  const user = await get<{
    id: string;
    username: string;
    admin_pin_hash: string | null;
    role_name: string;
  }>(
    `SELECT u.id, u.username, u.admin_pin_hash, r.name AS role_name
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = ? AND u.is_active = 1`,
    [userId],
  );
  if (!user || user.role_name.trim().toLowerCase() !== "admin") return false;

  // Check stored per-admin hashed PIN first
  if (user.admin_pin_hash) {
    if (await verifySecret(candidatePin, user.admin_pin_hash)) return true;
  }

  // Also honor ADMIN_PIN env secret for the primary seeded `admin` account if configured
  const envPin = (process.env.ADMIN_PIN || "").trim();
  if (envPin.length >= 4 && user.username.toLowerCase() === "admin") {
    if (constantTimeStringEqual(candidatePin, envPin)) return true;
  }

  return false;
}

export async function countActiveAdminUsers(excludeUserId?: string): Promise<number> {
  await ensureAuthRbacSchema();
  if (excludeUserId) {
    const row = await get<{ n: number }>(
      `SELECT COUNT(*) AS n
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.is_active = 1 AND lower(r.name) = 'admin' AND u.id != ?`,
      [excludeUserId],
    );
    return Number(row?.n ?? 0);
  }
  const row = await get<{ n: number }>(
    `SELECT COUNT(*) AS n
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.is_active = 1 AND lower(r.name) = 'admin'`,
  );
  return Number(row?.n ?? 0);
}
