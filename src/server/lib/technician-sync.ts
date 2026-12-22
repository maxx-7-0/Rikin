import { get, query, run } from "../db.js";
import {
  ALL_PERMISSION_KEYS,
  buildEmptyPermissionsMap,
  isValidPermissionKey,
  resolveEffectivePermissions,
  type EffectivePermissionsMap,
  type PermissionKey,
} from "../../shared/permissions.js";

const TECH_COLORS = [
  "#16a34a",
  "#2563eb",
  "#0891b2",
  "#9333ea",
  "#ea580c",
  "#dc2626",
  "#ca8a04",
  "#0d9488",
];

function pickTechColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return TECH_COLORS[hash % TECH_COLORS.length];
}

export interface SyncTechnicianOptions {
  email?: string;
  phone?: string;
  color?: string;
  preferredTechnicianId?: string | null;
}

export interface SyncTechnicianResult {
  technicianId: string | null;
  active: boolean;
  created: boolean;
  vanCreated: boolean;
  action: "upserted" | "deactivated" | "unchanged";
}

async function tableExists(name: string): Promise<boolean> {
  const row = await get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    [name],
  );
  return Boolean(row?.name);
}

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function ensureTechnicianSyncSchema(): Promise<void> {
  if (!(await tableExists("technicians"))) return;
  await ensureColumn("technicians", "user_id", "TEXT");
  await run(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_technicians_user_id ON technicians(user_id) WHERE user_id IS NOT NULL",
  );
  if (await tableExists("users")) {
    await run("CREATE INDEX IF NOT EXISTS idx_users_technician_id ON users(technician_id)");
  }
}

async function resolveUserAssignableFlag(userId: string, roleId: string): Promise<boolean> {
  const roleRows = await query<{ permission_key: string; enabled: number }>(
    "SELECT permission_key, enabled FROM role_permissions WHERE role_id = ?",
    [roleId],
  );
  const roleMap = buildEmptyPermissionsMap(false) as EffectivePermissionsMap;
  for (const r of roleRows) {
    if (isValidPermissionKey(r.permission_key)) {
      roleMap[r.permission_key] = Number(r.enabled) === 1;
    }
  }
  const userRows = await query<{ permission_key: string; enabled: number }>(
    "SELECT permission_key, enabled FROM user_permissions WHERE user_id = ?",
    [userId],
  );
  const overrides: Partial<Record<PermissionKey, boolean>> = {};
  for (const r of userRows) {
    if (isValidPermissionKey(r.permission_key)) {
      overrides[r.permission_key] = Number(r.enabled) !== 0;
    }
  }
  const effective = resolveEffectivePermissions(roleMap, overrides);
  return effective["action.field_assignable"] === true;
}

async function ensureTechnicianVanLocation(techId: string, techName: string): Promise<boolean> {
  if (!(await tableExists("locations"))) return false;
  const existing = await get<{ id: string; active: number }>(
    "SELECT id, active FROM locations WHERE technician_id = ? LIMIT 1",
    [techId],
  );
  if (existing) {
    if (Number(existing.active) !== 1) {
      await run("UPDATE locations SET active = 1 WHERE id = ?", [existing.id]);
    }
    return false;
  }
  const vanName = `${techName.trim() || "Tech"} Van`.slice(0, 80);
  const cols = await query<{ name: string }>("PRAGMA table_info(locations)");
  const hasWarehouseCol = cols.some((c) => c.name === "warehouse_id");
  if (hasWarehouseCol) {
    const defaultWh = await get<{ id: string }>(
      "SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC, name ASC LIMIT 1",
    );
    await run(
      `INSERT INTO locations (name, type, technician_id, warehouse_id, notes, active)
       VALUES (?, 'van', ?, ?, 'Auto-created van stock location', 1)`,
      [vanName, techId, defaultWh?.id ?? null],
    );
  } else {
    await run(
      `INSERT INTO locations (name, type, technician_id, notes, active)
       VALUES (?, 'van', ?, 'Auto-created van stock location', 1)`,
      [vanName, techId],
    );
  }
  return true;
}

/**
 * Idempotently syncs a user account in `users` with their profile in `technicians`.
 * - Active + `action.field_assignable` ON -> upserts active `technicians` row, links bidirectional IDs,
 *   and ensures a van location exists (only if none is assigned yet).
 * - Inactive OR `action.field_assignable` OFF -> marks linked `technicians` row inactive (active = 0),
 *   preserving job history, van assignments, dispatch color, and parts box history.
 */
export async function syncUserTechnicianProfile(
  userId: string,
  options: SyncTechnicianOptions = {},
): Promise<SyncTechnicianResult> {
  await ensureTechnicianSyncSchema();

  const user = await get<{
    id: string;
    username: string;
    email: string | null;
    display_name: string;
    role_id: string;
    technician_id: string | null;
    is_active: number;
  }>(
    "SELECT id, username, email, display_name, role_id, technician_id, is_active FROM users WHERE id = ?",
    [userId],
  );
  if (!user) {
    return { technicianId: null, active: false, created: false, vanCreated: false, action: "unchanged" };
  }

  const isAssignable = await resolveUserAssignableFlag(user.id, user.role_id);
  const isActiveUser = Number(user.is_active) === 1;
  const shouldBeActiveTech = isActiveUser && isAssignable;

  let byUserId = await get<{
    id: string;
    name: string;
    email: string;
    phone: string;
    color: string;
    active: number;
    user_id: string | null;
  }>("SELECT id, name, email, phone, color, active, user_id FROM technicians WHERE user_id = ?", [user.id]);

  // Handle explicit relink if caller passed a different technician_id
  const requestedTechId =
    options.preferredTechnicianId !== undefined ? options.preferredTechnicianId : user.technician_id;

  if (requestedTechId && (!byUserId || byUserId.id !== requestedTechId)) {
    const candidate = await get<{
      id: string;
      name: string;
      email: string;
      phone: string;
      color: string;
      active: number;
      user_id: string | null;
    }>("SELECT id, name, email, phone, color, active, user_id FROM technicians WHERE id = ?", [
      requestedTechId,
    ]);
    if (candidate && (!candidate.user_id || candidate.user_id === user.id)) {
      if (byUserId && byUserId.id !== candidate.id) {
        await run("UPDATE technicians SET user_id = NULL WHERE id = ? AND user_id = ?", [
          byUserId.id,
          user.id,
        ]);
      }
      await run("UPDATE technicians SET user_id = ? WHERE id = ?", [user.id, candidate.id]);
      byUserId = { ...candidate, user_id: user.id };
    }
  }

  if (shouldBeActiveTech) {
    if (byUserId) {
      const nextName = user.display_name.trim() || user.username;
      const nextEmail =
        options.email !== undefined
          ? options.email.trim()
          : (user.email || "").trim() || byUserId.email;
      const nextPhone = options.phone !== undefined ? options.phone.trim() : byUserId.phone;
      const nextColor =
        options.color && options.color.trim() ? options.color.trim() : byUserId.color || pickTechColor(user.id);

      await run(
        `UPDATE technicians
         SET name = ?, email = ?, phone = ?, color = ?, active = 1, user_id = ?
         WHERE id = ?`,
        [nextName, nextEmail, nextPhone, nextColor, user.id, byUserId.id],
      );
      if (user.technician_id !== byUserId.id) {
        await run("UPDATE users SET technician_id = ? WHERE id = ?", [byUserId.id, user.id]);
      }
      const vanCreated = await ensureTechnicianVanLocation(byUserId.id, nextName);
      return {
        technicianId: byUserId.id,
        active: true,
        created: false,
        vanCreated,
        action: "upserted",
      };
    }

    const techName = user.display_name.trim() || user.username;
    const techColor = options.color && options.color.trim() ? options.color.trim() : pickTechColor(user.id);
    const techEmail = options.email !== undefined ? options.email.trim() : (user.email || "").trim();
    const techPhone = options.phone !== undefined ? options.phone.trim() : "";

    const inserted = await get<{ id: string }>(
      `INSERT INTO technicians (name, email, phone, color, active, user_id)
       VALUES (?, ?, ?, ?, 1, ?) RETURNING id`,
      [techName, techEmail, techPhone, techColor, user.id],
    );
    const newTechId = inserted!.id;
    await run("UPDATE users SET technician_id = ? WHERE id = ?", [newTechId, user.id]);
    const vanCreated = await ensureTechnicianVanLocation(newTechId, techName);
    return {
      technicianId: newTechId,
      active: true,
      created: true,
      vanCreated,
      action: "upserted",
    };
  }

  // User is inactive OR assignability permission is OFF -> mark linked technician inactive (preserve history & vans)
  if (byUserId) {
    if (Number(byUserId.active) !== 0) {
      await run("UPDATE technicians SET active = 0 WHERE id = ?", [byUserId.id]);
    }
    if (user.technician_id !== byUserId.id) {
      await run("UPDATE users SET technician_id = ? WHERE id = ?", [byUserId.id, user.id]);
    }
    return {
      technicianId: byUserId.id,
      active: false,
      created: false,
      vanCreated: false,
      action: Number(byUserId.active) !== 0 ? "deactivated" : "unchanged",
    };
  }

  return { technicianId: null, active: false, created: false, vanCreated: false, action: "unchanged" };
}

export async function deactivateTechnicianForDeletedUser(userId: string): Promise<string | null> {
  await ensureTechnicianSyncSchema();
  const linked = await get<{ id: string }>("SELECT id FROM technicians WHERE user_id = ?", [userId]);
  if (!linked) return null;
  await run("UPDATE technicians SET active = 0, user_id = NULL WHERE id = ?", [linked.id]);
  return linked.id;
}

/**
 * Idempotent startup backfill:
 * 1. Links existing users <-> technicians where `users.technician_id` is already set.
 * 2. Unambiguously matches unlinked assignable users to unlinked technicians by exact name/username.
 * 3. Syncs every active assignable user (creating missing technician profiles & van locations)
 *    and deactivates any linked technician whose user was deactivated or lost assignability.
 */
export async function backfillUsersAndTechnicians(): Promise<{
  linkedExisting: number;
  syncedCount: number;
  deactivatedCount: number;
}> {
  await ensureTechnicianSyncSchema();
  if (!(await tableExists("users")) || !(await tableExists("technicians"))) {
    return { linkedExisting: 0, syncedCount: 0, deactivatedCount: 0 };
  }

  let linkedExisting = 0;
  let syncedCount = 0;
  let deactivatedCount = 0;

  const users = await query<{
    id: string;
    username: string;
    display_name: string;
    role_id: string;
    technician_id: string | null;
    is_active: number;
  }>("SELECT id, username, display_name, role_id, technician_id, is_active FROM users ORDER BY created_at ASC");

  // Pass 1: honor existing users.technician_id pointers
  for (const u of users) {
    if (!u.technician_id) continue;
    const tech = await get<{ id: string; user_id: string | null }>(
      "SELECT id, user_id FROM technicians WHERE id = ?",
      [u.technician_id],
    );
    if (!tech) {
      await run("UPDATE users SET technician_id = NULL WHERE id = ?", [u.id]);
      continue;
    }
    if (!tech.user_id) {
      const alreadyLinkedToAnother = await get<{ id: string }>(
        "SELECT id FROM technicians WHERE user_id = ?",
        [u.id],
      );
      if (!alreadyLinkedToAnother) {
        await run("UPDATE technicians SET user_id = ? WHERE id = ?", [u.id, tech.id]);
        linkedExisting += 1;
      }
    }
  }

  // Pass 2: match unlinked active assignable users to unlinked technicians by exact unambiguous name/username
  const unlinkedTechs = await query<{ id: string; name: string }>(
    `SELECT t.id, t.name
     FROM technicians t
     WHERE t.user_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM users u WHERE u.technician_id = t.id)`,
  );
  const unlinkedTechsByKey = new Map<string, Array<{ id: string; name: string }>>();
  for (const t of unlinkedTechs) {
    const key = t.name.trim().toLowerCase();
    if (!key) continue;
    const list = unlinkedTechsByKey.get(key) || [];
    list.push(t);
    unlinkedTechsByKey.set(key, list);
  }

  // Precompute assignability for all users
  const assignableUserIds = new Set<string>();
  const userMatchCandidates: Array<{ id: string; keys: string[] }> = [];
  for (const u of users) {
    const isAssignable = await resolveUserAssignableFlag(u.id, u.role_id);
    if (isAssignable) assignableUserIds.add(u.id);
    if (Number(u.is_active) !== 1 || !isAssignable || u.technician_id) continue;
    const alreadyLinked = await get<{ id: string }>("SELECT id FROM technicians WHERE user_id = ?", [u.id]);
    if (alreadyLinked) continue;
    const keys = Array.from(
      new Set([u.display_name.trim().toLowerCase(), u.username.trim().toLowerCase()].filter(Boolean)),
    );
    userMatchCandidates.push({ id: u.id, keys });
  }

  const keyUserCount = new Map<string, number>();
  for (const cand of userMatchCandidates) {
    for (const k of cand.keys) {
      keyUserCount.set(k, (keyUserCount.get(k) || 0) + 1);
    }
  }

  const claimedTechIds = new Set<string>();
  for (const cand of userMatchCandidates) {
    for (const k of cand.keys) {
      if ((keyUserCount.get(k) || 0) !== 1) continue;
      const matches = unlinkedTechsByKey.get(k) || [];
      if (matches.length !== 1) continue;
      const tech = matches[0];
      if (claimedTechIds.has(tech.id)) continue;
      claimedTechIds.add(tech.id);
      await run("UPDATE technicians SET user_id = ? WHERE id = ? AND user_id IS NULL", [cand.id, tech.id]);
      await run("UPDATE users SET technician_id = ? WHERE id = ?", [tech.id, cand.id]);
      linkedExisting += 1;
      break;
    }
  }

  // Pass 3: run idempotent sync for all assignable users and any user currently linked to a technician
  for (const u of users) {
    const hasLink =
      Boolean(u.technician_id) ||
      Boolean(await get<{ id: string }>("SELECT id FROM technicians WHERE user_id = ?", [u.id]));
    if (assignableUserIds.has(u.id) || hasLink) {
      const res = await syncUserTechnicianProfile(u.id);
      if (res.action === "upserted") syncedCount += 1;
      if (res.action === "deactivated") deactivatedCount += 1;
    }
  }

  return { linkedExisting, syncedCount, deactivatedCount };
}

export async function getAllAssignablePermissionKeys(): Promise<readonly PermissionKey[]> {
  return ALL_PERMISSION_KEYS;
}
