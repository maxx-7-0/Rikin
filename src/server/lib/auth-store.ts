import { randomBytes } from "node:crypto";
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
  generateBackupCodes,
  generatePasswordResetToken,
  generateSessionToken,
  hashSecret,
  sha256Hex,
  verifyBackupCodeHash,
  verifySecret,
} from "./crypto.js";
import { backfillUsersAndTechnicians } from "./technician-sync.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export const SESSION_COOKIE_NAME = "rikin_session";
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days (2592000)
export const ADMIN_STEP_UP_MINUTES = 20;
export const BRUTE_FORCE_MAX_FAILURES = 5;
export const BRUTE_FORCE_WINDOW_MINUTES = 15;

export type LegacyStaffRole = "admin" | "dispatcher" | "technician";

export interface AuthenticatedSession {
  sessionId: string;
  userId: string;
  username: string;
  email: string | null;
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
  totpEnabled: boolean;
  effectivePermissions: EffectivePermissionsMap;
  adminUnlocked: boolean;
  adminUnlockedUntil: string | null;
  sessionExpiresAt: string;
  authSource: "cookie" | "bearer";
  defaultOfflineStorage: boolean;
}

export interface RoleRecord {
  id: string;
  name: string;
  description: string;
  is_system: number;
  default_offline_storage: number;
  created_at: string;
  permissions: EffectivePermissionsMap;
  user_count?: number;
}

export interface UserSummaryRecord {
  id: string;
  username: string;
  email: string | null;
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

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeEmail(raw: string | null | undefined): string | null {
  const cleaned = (raw || "").trim().toLowerCase();
  return cleaned.length > 0 ? cleaned : null;
}

export function isValidEmail(raw: string): boolean {
  const cleaned = raw.trim();
  return cleaned.length >= 5 && cleaned.length <= 160 && SIMPLE_EMAIL_RE.test(cleaned);
}

export function isEmailRequiredRoleName(roleName: string): boolean {
  const lower = (roleName || "").trim().toLowerCase();
  return lower === "admin" || lower === "owner" || lower === "administrator";
}

export function mapRoleNameToLegacyRole(roleName: string): LegacyStaffRole {
  const lower = (roleName || "").trim().toLowerCase();
  if (lower === "admin" || lower === "administrator") return "admin";
  if (lower === "technician" || lower.includes("tech")) return "technician";
  return "dispatcher";
}

export function getSeedDefaultOfflineStorageForRole(roleName: string): boolean {
  const lower = (roleName || "").trim().toLowerCase();
  if (lower === "technician" || lower === "field" || lower === "field tech" || lower === "field technician") {
    return true;
  }
  return false;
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
        default_offline_storage INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        email TEXT,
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

    await run(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_password_reset_tokens_hash ON password_reset_tokens(token_hash)",
    );
    await run(
      "CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens(user_id, created_at DESC)",
    );

    await run(`
      CREATE TABLE IF NOT EXISTS auth_audit_log (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        actor_user_id TEXT,
        actor_username TEXT NOT NULL DEFAULT '',
        target_user_id TEXT,
        action TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        ip_address TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await ensureColumn("auth_audit_log", "ip_address", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("auth_audit_log", "user_agent", "TEXT NOT NULL DEFAULT ''");
    await run(
      "CREATE INDEX IF NOT EXISTS idx_auth_audit_log_target ON auth_audit_log(target_user_id, created_at DESC)",
    );
    await run("CREATE INDEX IF NOT EXISTS idx_auth_audit_log_created ON auth_audit_log(created_at DESC)");

    await run(`
      CREATE TABLE IF NOT EXISTS user_backup_codes (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_salt TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_user_backup_codes_user ON user_backup_codes(user_id, used_at)");

    await run(`
      CREATE TABLE IF NOT EXISTS auth_2fa_challenges (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_2fa_challenges_hash ON auth_2fa_challenges(token_hash)",
    );
    await run(
      "CREATE INDEX IF NOT EXISTS idx_auth_2fa_challenges_user ON auth_2fa_challenges(user_id, created_at DESC)",
    );

    // Additive columns if tables already existed from earlier builds
    await ensureColumn("roles", "default_offline_storage", "INTEGER NOT NULL DEFAULT 0");
    await ensureColumn("users", "email", "TEXT");
    await ensureColumn("users", "technician_id", "TEXT");
    await ensureColumn("users", "assigned_box_id", "TEXT");
    await ensureColumn("users", "admin_pin_hash", "TEXT");
    await ensureColumn("users", "must_change_password", "INTEGER NOT NULL DEFAULT 0");
    await ensureColumn("users", "totp_secret_enc", "TEXT");
    await ensureColumn("users", "totp_pending_secret_enc", "TEXT");
    await ensureColumn("users", "totp_enabled", "INTEGER NOT NULL DEFAULT 0");
    await ensureColumn("users", "totp_enabled_at", "TEXT");
    await ensureColumn("users", "totp_last_step", "INTEGER");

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
        const defaultOffline = getSeedDefaultOfflineStorageForRole(seed.name) ? 1 : 0;
        existing = await get<{ id: string }>(
          "INSERT INTO roles (name, description, is_system, default_offline_storage) VALUES (?, ?, 1, ?) RETURNING id",
          [seed.name, seed.description, defaultOffline],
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

    // One-time backfill for existing databases: Technician/Field built-in roles ON, Owner/Admin/Dispatcher/custom OFF
    const hasAppSettings = await get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'",
    );
    const backfillKey = "roles_default_offline_storage_backfilled_v1";
    const alreadyBackfilled = hasAppSettings
      ? await get<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", [backfillKey])
      : null;
    if (!alreadyBackfilled) {
      await run(
        `UPDATE roles
         SET default_offline_storage = 1
         WHERE is_system = 1 AND lower(name) IN ('technician', 'field', 'field tech', 'field technician')`,
      );
      await run(
        `UPDATE roles
         SET default_offline_storage = 0
         WHERE lower(name) IN ('owner', 'admin', 'administrator', 'dispatcher') OR is_system = 0`,
      );
      if (hasAppSettings) {
        await run(
          "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, '1', datetime('now'))",
          [backfillKey],
        );
      }
    }

    // One-time backfill for existing databases: action.jobs.dispatch_notes ON for built-in Owner/Admin/Dispatcher, OFF for Technician/Warehouse/custom
    const dispatchNotesBackfillKey = "roles_dispatch_notes_perm_backfilled_v1";
    const dispatchNotesBackfilled = hasAppSettings
      ? await get<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", [dispatchNotesBackfillKey])
      : null;
    if (!dispatchNotesBackfilled) {
      const allRoles = await query<{ id: string; name: string; is_system: number }>(
        "SELECT id, name, is_system FROM roles",
      );
      for (const r of allRoles) {
        const lower = r.name.trim().toLowerCase();
        const defaultOn =
          r.is_system === 1 && (lower === "owner" || lower === "admin" || lower === "administrator" || lower === "dispatcher");
        await run(
          "INSERT OR IGNORE INTO role_permissions (role_id, permission_key, enabled) VALUES (?, 'action.jobs.dispatch_notes', ?)",
          [r.id, defaultOn ? 1 : 0],
        );
        if (defaultOn) {
          await run(
            "UPDATE role_permissions SET enabled = 1 WHERE role_id = ? AND permission_key = 'action.jobs.dispatch_notes'",
            [r.id],
          );
        }
      }
      if (hasAppSettings) {
        await run(
          "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, '1', datetime('now'))",
          [dispatchNotesBackfillKey],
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

    // 3. Seed initial Admin account if no active Admin user exists yet
    const activeAdmins = await get<{ n: number }>(
      `SELECT COUNT(*) AS n
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.is_active = 1 AND lower(r.name) = 'admin'`,
    );
    if ((activeAdmins?.n ?? 0) === 0) {
      const envEmail = normalizeEmail(process.env.ADMIN_EMAIL || "");
      const envName = (process.env.ADMIN_NAME || process.env.ADMIN_DISPLAY_NAME || "").trim();
      const rawEnvUsername = (process.env.ADMIN_USERNAME || "").trim();
      const envPassword = (process.env.ADMIN_PASSWORD || "").trim();
      const envPin = (process.env.ADMIN_PIN || "").trim();

      const derivedFromEmail = envEmail ? envEmail.split("@")[0] : "";
      const targetUsername = normalizeUsername(rawEnvUsername || derivedFromEmail || "admin");
      const safeUsername = targetUsername.length >= 2 ? targetUsername : "admin";
      const safeDisplayName = envName || "System Admin";

      const existingAdminUsername = await get<{ id: string }>(
        "SELECT id FROM users WHERE lower(username) = lower(?)",
        [safeUsername],
      );

      let initialPassword: string;
      let mustChangePassword = 0;
      if (envPassword.length >= 4) {
        initialPassword = envPassword;
      } else if (envEmail) {
        // Never assign a weak hardcoded password when provisioning a named admin via ADMIN_EMAIL without ADMIN_PASSWORD.
        initialPassword = randomBytes(18).toString("base64url");
        mustChangePassword = 1;
        console.warn(
          `[config] ADMIN_EMAIL (${envEmail}) is set without ADMIN_PASSWORD (min 4 chars). Generated a random bootstrap password; set ADMIN_PASSWORD and reset the user password before sign-in.`,
        );
      } else {
        initialPassword = "admin1234";
      }

      const initialPin = envPin.length >= 4 ? envPin : "1234";
      const [pwHash, pinHash] = await Promise.all([hashSecret(initialPassword), hashSecret(initialPin)]);

      if (existingAdminUsername) {
        await run(
          `UPDATE users
           SET role_id = ?, password_hash = ?, admin_pin_hash = ?, is_active = 1, must_change_password = ?,
               email = COALESCE(NULLIF(trim(email), ''), ?),
               display_name = CASE WHEN ? != '' THEN ? ELSE display_name END
           WHERE id = ?`,
          [adminRoleId, pwHash, pinHash, mustChangePassword, envEmail, envName, safeDisplayName, existingAdminUsername.id],
        );
      } else {
        await run(
          `INSERT INTO users (username, email, display_name, role_id, password_hash, admin_pin_hash, is_active, must_change_password)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
          [safeUsername, envEmail, safeDisplayName, adminRoleId, pwHash, pinHash, mustChangePassword],
        );
      }
    }

    // 4. Idempotent backfill & sync of assignable users <-> technicians (+ default van locations)
    await backfillUsersAndTechnicians();

    // 5. Idempotently backfill users.email from linked technicians.email (skipping duplicates)
    const techTable = await get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'technicians'",
    );
    if (techTable) {
      const candidates = await query<{ user_id: string; tech_email: string }>(
        `SELECT u.id AS user_id, t.email AS tech_email
         FROM users u
         JOIN technicians t ON (u.technician_id = t.id OR t.user_id = u.id)
         WHERE (u.email IS NULL OR trim(u.email) = '')
           AND t.email IS NOT NULL AND trim(t.email) != ''
         ORDER BY u.created_at ASC`,
      );
      for (const row of candidates) {
        const normalized = normalizeEmail(row.tech_email);
        if (!normalized || !isValidEmail(normalized)) continue;
        const collision = await get<{ id: string }>(
          "SELECT id FROM users WHERE lower(trim(email)) = lower(?) AND id != ?",
          [normalized, row.user_id],
        );
        if (!collision) {
          await run("UPDATE users SET email = ? WHERE id = ?", [normalized, row.user_id]);
        }
      }
    }

    // Enforce case-insensitive uniqueness on non-empty users.email when no legacy collisions exist
    const emailDup = await get<{ e: string }>(
      `SELECT lower(trim(email)) AS e
       FROM users
       WHERE email IS NOT NULL AND trim(email) != ''
       GROUP BY lower(trim(email))
       HAVING COUNT(*) > 1
       LIMIT 1`,
    );
    if (!emailDup) {
      await run(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique ON users(lower(trim(email))) WHERE email IS NOT NULL AND trim(email) != ''",
      );
    } else {
      await run("CREATE INDEX IF NOT EXISTS idx_users_email_lookup ON users(lower(trim(email)))");
    }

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
  const cfIp = (c.req.header("cf-connecting-ip") || "").trim();
  const realIp = (c.req.header("x-real-ip") || "").trim();
  return (xff || cfIp || realIp || "127.0.0.1").slice(0, 64);
}

export function extractRequestUserAgent(c: Context): string {
  return (c.req.header("user-agent") || "").trim().slice(0, 240);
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
    email: string | null;
    display_name: string;
    role_id: string;
    role_name: string;
    role_is_system: number;
    role_default_offline_storage: number;
    technician_id: string | null;
    assigned_box_id: string | null;
    is_active: number;
    must_change_password: number;
    totp_enabled: number;
    admin_unlocked_until: string | null;
    expires_at: string;
  }>(
    `SELECT
       s.id AS session_id,
       s.user_id,
       u.username,
       u.email,
       u.display_name,
       u.role_id,
       r.name AS role_name,
       r.is_system AS role_is_system,
       r.default_offline_storage AS role_default_offline_storage,
       u.technician_id,
       u.assigned_box_id,
       u.is_active,
       u.must_change_password,
       u.totp_enabled,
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
    email: normalizeEmail(row.email),
    displayName: row.display_name,
    name: row.display_name,
    roleId: row.role_id,
    roleName: row.role_name,
    role: mapRoleNameToLegacyRole(row.role_name),
    isSystemAdmin,
    technicianId: row.technician_id || null,
    assignedBoxId: row.assigned_box_id || null,
    mustChangePassword: Number(row.must_change_password) === 1,
    totpEnabled: Number(row.totp_enabled) === 1,
    effectivePermissions,
    adminUnlocked,
    adminUnlockedUntil: adminUnlocked ? row.admin_unlocked_until : null,
    sessionExpiresAt: row.expires_at,
    authSource,
    defaultOfflineStorage: Number(row.role_default_offline_storage) === 1,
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

// ── Auth Audit Logging (Never records plaintext secrets or raw tokens) ──

const REDACTED_AUDIT_KEY_RE = /password|passphrase|secret|token|pin|totp|backup_code|recovery_code|otp/i;

function sanitizeAuditMetadata(meta: Record<string, unknown> | undefined): string {
  if (!meta) return "{}";
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (REDACTED_AUDIT_KEY_RE.test(k)) continue;
    clean[k] = v;
  }
  return JSON.stringify(clean);
}

export async function recordAuthAuditLog(params: {
  actorUserId?: string | null;
  actorUsername?: string;
  targetUserId?: string | null;
  action: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<void> {
  await ensureAuthRbacSchema();
  const actorUserId = params.actorUserId ?? null;
  const actorUsername = (params.actorUsername || "").trim();
  const targetUserId = params.targetUserId ?? null;
  const metadataJson = sanitizeAuditMetadata(params.metadata);
  const ipAddress = (params.ipAddress || "").trim().slice(0, 64);
  const userAgent = (params.userAgent || "").trim().slice(0, 240);

  // Deduplicate rapid identical audit events (e.g., double-clicks or duplicate client requests)
  // occurring within a 3-second window for the same actor, target, action, and payload.
  const recentDuplicate = await get<{ id: number }>(
    `SELECT id
     FROM auth_audit_log
     WHERE COALESCE(actor_user_id, '') = COALESCE(?, '')
       AND COALESCE(target_user_id, '') = COALESCE(?, '')
       AND action = ?
       AND metadata_json = ?
       AND created_at >= datetime('now', '-3 seconds')
     ORDER BY id DESC
     LIMIT 1`,
    [actorUserId, targetUserId, params.action, metadataJson],
  );
  if (recentDuplicate) {
    return;
  }

  await run(
    `INSERT INTO auth_audit_log (actor_user_id, actor_username, target_user_id, action, metadata_json, ip_address, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [actorUserId, actorUsername, targetUserId, params.action, metadataJson, ipAddress, userAgent],
  );
}

// ── Self-Service Password Reset Tokens (SHA-256 hashed, 30-min single-use) ──

export const PASSWORD_RESET_TTL_MINUTES = 30;

export async function invalidateUserPasswordResetTokens(userId: string): Promise<void> {
  await ensureAuthRbacSchema();
  await run(
    `UPDATE password_reset_tokens
     SET used_at = datetime('now')
     WHERE user_id = ? AND used_at IS NULL`,
    [userId],
  );
}

export async function createPasswordResetToken(
  userId: string,
  ttlMinutes = PASSWORD_RESET_TTL_MINUTES,
): Promise<{ id: string; rawToken: string; expiresAt: string }> {
  await ensureAuthRbacSchema();
  await invalidateUserPasswordResetTokens(userId);
  const { rawToken, tokenHash } = generatePasswordResetToken();
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
  const inserted = await get<{ id: string }>(
    `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
     VALUES (?, ?, ?)
     RETURNING id`,
    [userId, tokenHash, expiresAt],
  );
  return { id: inserted!.id, rawToken, expiresAt };
}

export async function consumePasswordResetToken(
  rawToken: string,
): Promise<
  | { ok: true; userId: string; username: string; tokenId: string }
  | { ok: false; reason: "invalid" | "expired" | "used" | "inactive" }
> {
  await ensureAuthRbacSchema();
  const trimmed = (rawToken || "").trim();
  if (!trimmed || !/^[A-Za-z0-9_-]{20,160}$/.test(trimmed)) {
    return { ok: false, reason: "invalid" };
  }
  const tokenHash = sha256Hex(trimmed);
  const row = await get<{
    id: string;
    user_id: string;
    expires_at: string;
    used_at: string | null;
    username: string;
    is_active: number;
  }>(
    `SELECT t.id, t.user_id, t.expires_at, t.used_at, u.username, u.is_active
     FROM password_reset_tokens t
     JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ?`,
    [tokenHash],
  );
  if (!row) return { ok: false, reason: "invalid" };
  if (row.used_at) return { ok: false, reason: "used" };
  if (Date.parse(row.expires_at) <= Date.now()) return { ok: false, reason: "expired" };
  if (Number(row.is_active) !== 1) return { ok: false, reason: "inactive" };

  const usedAtIso = new Date().toISOString();
  const res = await run(
    `UPDATE password_reset_tokens
     SET used_at = ?
     WHERE id = ? AND used_at IS NULL`,
    [usedAtIso, row.id],
  );
  if (Number(res.changes ?? 0) !== 1) {
    return { ok: false, reason: "used" };
  }
  return { ok: true, userId: row.user_id, username: row.username, tokenId: row.id };
}

// ── Sliding-Window Rate Limiter for Password Reset Public Routes ──

const RESET_RATE_WINDOW_MS = 15 * 60 * 1000;
const RESET_RATE_LIMIT_PER_KEY = 6;
const RESET_RATE_LIMIT_PER_IP = 25;
const resetRateBuckets = new Map<string, number[]>();

function pruneBucket(key: string, now: number): number[] {
  const existing = resetRateBuckets.get(key) || [];
  const fresh = existing.filter((ts) => now - ts < RESET_RATE_WINDOW_MS);
  if (fresh.length === 0) {
    resetRateBuckets.delete(key);
  } else {
    resetRateBuckets.set(key, fresh);
  }
  return fresh;
}

export function checkAndRecordPasswordResetRateLimit(params: {
  scope: "forgot" | "reset";
  identifier: string;
  ipAddress: string;
}): { limited: boolean; retryAfterSec: number } {
  const now = Date.now();
  const idKey = `${params.scope}:id:${params.identifier.trim().toLowerCase()}`;
  const ipKey = `${params.scope}:ip:${(params.ipAddress || "unknown").trim()}`;

  const idHits = pruneBucket(idKey, now);
  if (idHits.length >= RESET_RATE_LIMIT_PER_KEY) {
    const retryAfterSec = Math.max(1, Math.ceil((idHits[0] + RESET_RATE_WINDOW_MS - now) / 1000));
    return { limited: true, retryAfterSec };
  }

  const ipHits = pruneBucket(ipKey, now);
  if (ipHits.length >= RESET_RATE_LIMIT_PER_IP) {
    const retryAfterSec = Math.max(1, Math.ceil((ipHits[0] + RESET_RATE_WINDOW_MS - now) / 1000));
    return { limited: true, retryAfterSec };
  }

  idHits.push(now);
  ipHits.push(now);
  resetRateBuckets.set(idKey, idHits);
  resetRateBuckets.set(ipKey, ipHits);

  if (resetRateBuckets.size > 5000) {
    for (const key of resetRateBuckets.keys()) {
      pruneBucket(key, now);
    }
  }
  return { limited: false, retryAfterSec: 0 };
}

export function clearPasswordResetRateLimitForTests(): void {
  resetRateBuckets.clear();
}

// ── TOTP Backup Codes & 2FA Login Challenges ──

export const TWO_FACTOR_CHALLENGE_TTL_MINUTES = 5;
export const TWO_FACTOR_CHALLENGE_MAX_ATTEMPTS = 5;

export async function replaceUserBackupCodes(userId: string, count = 8): Promise<string[]> {
  await ensureAuthRbacSchema();
  const generated = generateBackupCodes(count);
  await run("DELETE FROM user_backup_codes WHERE user_id = ?", [userId]);
  for (const item of generated) {
    await run(
      `INSERT INTO user_backup_codes (user_id, code_salt, code_hash)
       VALUES (?, ?, ?)`,
      [userId, item.salt, item.hash],
    );
  }
  return generated.map((g) => g.plaintext);
}

export async function countRemainingBackupCodes(userId: string): Promise<number> {
  await ensureAuthRbacSchema();
  const row = await get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM user_backup_codes WHERE user_id = ? AND used_at IS NULL",
    [userId],
  );
  return Number(row?.n ?? 0);
}

export async function consumeUserBackupCode(
  userId: string,
  rawCode: string,
): Promise<{ ok: boolean; remainingCount: number }> {
  await ensureAuthRbacSchema();
  const unused = await query<{ id: string; code_salt: string; code_hash: string }>(
    "SELECT id, code_salt, code_hash FROM user_backup_codes WHERE user_id = ? AND used_at IS NULL",
    [userId],
  );
  for (const row of unused) {
    if (verifyBackupCodeHash(rawCode, row.code_salt, row.code_hash)) {
      const res = await run(
        "UPDATE user_backup_codes SET used_at = ? WHERE id = ? AND used_at IS NULL",
        [new Date().toISOString(), row.id],
      );
      if (Number(res.changes ?? 0) === 1) {
        const remainingCount = await countRemainingBackupCodes(userId);
        return { ok: true, remainingCount };
      }
      return { ok: false, remainingCount: unused.length };
    }
  }
  return { ok: false, remainingCount: unused.length };
}

export async function createTwoFactorChallenge(
  userId: string,
  ttlMinutes = TWO_FACTOR_CHALLENGE_TTL_MINUTES,
): Promise<{ id: string; rawToken: string; expiresAt: string }> {
  await ensureAuthRbacSchema();
  // Clean up expired challenges
  await run("DELETE FROM auth_2fa_challenges WHERE expires_at <= ? OR used_at IS NOT NULL", [
    new Date().toISOString(),
  ]);
  const { rawToken, tokenHash } = generatePasswordResetToken();
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
  const inserted = await get<{ id: string }>(
    `INSERT INTO auth_2fa_challenges (user_id, token_hash, expires_at)
     VALUES (?, ?, ?)
     RETURNING id`,
    [userId, tokenHash, expiresAt],
  );
  return { id: inserted!.id, rawToken, expiresAt };
}

export async function lookupTwoFactorChallenge(rawToken: string): Promise<{
  id: string;
  userId: string;
  attempts: number;
  expiresAt: string;
  usedAt: string | null;
} | null> {
  await ensureAuthRbacSchema();
  const trimmed = (rawToken || "").trim();
  if (!trimmed || !/^[A-Za-z0-9_-]{20,160}$/.test(trimmed)) return null;
  const row = await get<{
    id: string;
    user_id: string;
    attempts: number;
    expires_at: string;
    used_at: string | null;
  }>(
    `SELECT id, user_id, attempts, expires_at, used_at
     FROM auth_2fa_challenges
     WHERE token_hash = ?`,
    [sha256Hex(trimmed)],
  );
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    attempts: Number(row.attempts || 0),
    expiresAt: row.expires_at,
    usedAt: row.used_at,
  };
}

export async function incrementTwoFactorChallengeAttempts(challengeId: string): Promise<number> {
  await run("UPDATE auth_2fa_challenges SET attempts = attempts + 1 WHERE id = ?", [challengeId]);
  const row = await get<{ attempts: number }>("SELECT attempts FROM auth_2fa_challenges WHERE id = ?", [
    challengeId,
  ]);
  return Number(row?.attempts ?? 0);
}

export async function consumeTwoFactorChallenge(challengeId: string): Promise<boolean> {
  const res = await run(
    "UPDATE auth_2fa_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL",
    [new Date().toISOString(), challengeId],
  );
  return Number(res.changes ?? 0) === 1;
}

export async function disableUserTotp(userId: string): Promise<void> {
  await ensureAuthRbacSchema();
  await run(
    `UPDATE users
     SET totp_secret_enc = NULL,
         totp_pending_secret_enc = NULL,
         totp_enabled = 0,
         totp_enabled_at = NULL,
         totp_last_step = NULL
     WHERE id = ?`,
    [userId],
  );
  await run("DELETE FROM user_backup_codes WHERE user_id = ?", [userId]);
  await run("DELETE FROM auth_2fa_challenges WHERE user_id = ?", [userId]);
}


