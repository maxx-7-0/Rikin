import { randomUUID } from "node:crypto";
import { OpenAPIHono } from "../app-factory.js";
import { get, getRawDatabase, query, run } from "../db.js";
import { getSessionFromContext } from "../middleware/permissions.js";
import { emitRealtimeEvent } from "../lib/realtime-bus.js";

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

let notificationsSchemaDbRef: unknown = null;

export async function ensureInAppNotificationsSchema(): Promise<void> {
  const db = getRawDatabase();
  if (notificationsSchemaDbRef === db) return;

  await run(`
    CREATE TABLE IF NOT EXISTS in_app_notifications (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL DEFAULT 'part_received',
      job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
      box_code TEXT NOT NULL DEFAULT '',
      customer_name TEXT NOT NULL DEFAULT '',
      mpn TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      read_at TEXT
    )
  `);
  await run(
    "CREATE INDEX IF NOT EXISTS idx_in_app_notifications_user ON in_app_notifications(user_id, read_at, created_at DESC)",
  );
  notificationsSchemaDbRef = db;
}

export interface PartReceivedNotificationInput {
  jobId: string;
  jobIdentifier?: string;
  boxCode?: string;
  customerName?: string;
  mpn?: string;
  partName?: string;
  assignedTechnicianId?: string | null;
  message?: string;
  actorMutationId?: string | null;
}

/**
 * Resolves all active Admins/Dispatchers plus the user linked to `assignedTechnicianId` (if any),
 * inserts user-scoped `in_app_notifications` rows, and emits user-scoped SSE invalidation pings.
 */
export async function createPartReceivedNotifications(
  input: PartReceivedNotificationInput,
): Promise<{ recipientUserIds: string[]; notificationIds: string[] }> {
  await ensureInAppNotificationsSchema();

  // 1. Active Admins & Dispatchers (by system role name or dispatch/admin permission)
  const adminDispatcherRows = await query<{ id: string }>(
    `SELECT DISTINCT u.id
     FROM users u
     JOIN roles r ON r.id = u.role_id
     LEFT JOIN role_permissions rp ON rp.role_id = r.id
     LEFT JOIN user_permissions up ON up.user_id = u.id
     WHERE u.is_active = 1
       AND (
         lower(r.name) IN ('admin', 'administrator', 'owner', 'dispatcher', 'dispatch', 'office manager', 'manager')
         OR (rp.permission_key = 'action.jobs.assign_dispatch' AND rp.enabled = 1)
         OR (up.permission_key = 'action.jobs.assign_dispatch' AND up.enabled = 1)
       )`,
  );

  const recipientSet = new Set<string>(adminDispatcherRows.map((r) => r.id));

  // 2. Assigned Technician's user account (if assigned)
  if (input.assignedTechnicianId) {
    const techUsers = await query<{ id: string }>(
      "SELECT id FROM users WHERE is_active = 1 AND technician_id = ?",
      [input.assignedTechnicianId],
    );
    for (const u of techUsers) {
      recipientSet.add(u.id);
    }
  }

  const recipientUserIds = Array.from(recipientSet);
  if (recipientUserIds.length === 0) {
    return { recipientUserIds: [], notificationIds: [] };
  }

  const boxLabel = (input.boxCode || "").trim();
  const jobLabel = (input.jobIdentifier || "").trim() || "Job";
  const custLabel = (input.customerName || "").trim();
  const mpnLabel = (input.mpn || "").trim();
  const partLabel = (input.partName || mpnLabel || "Part").trim();

  const message =
    (input.message || "").trim() ||
    [
      `Part received for ${jobLabel}`,
      custLabel ? `(${custLabel})` : "",
      `— ${partLabel}${mpnLabel && partLabel !== mpnLabel ? ` [${mpnLabel}]` : ""}`,
      boxLabel ? `packed in ${boxLabel}` : "",
    ]
      .filter(Boolean)
      .join(" ");

  const notificationIds: string[] = [];
  for (const userId of recipientUserIds) {
    const id = randomUUID();
    await run(
      `INSERT INTO in_app_notifications (id, user_id, type, job_id, box_code, customer_name, mpn, message)
       VALUES (?, ?, 'part_received', ?, ?, ?, ?, ?)`,
      [id, userId, input.jobId || null, boxLabel, custLabel, mpnLabel, message],
    );
    notificationIds.push(id);
    // Guardrail #2: user-scoped SSE invalidation ping (id = recipient userId, filtered strictly on wire)
    await emitRealtimeEvent({
      type: "notification.created",
      id: userId,
      actor_mutation_id: input.actorMutationId || null,
    });
  }

  return { recipientUserIds, notificationIds };
}

export const inAppNotificationsApp = new OpenAPIHono();

inAppNotificationsApp.get("/api/notifications", async (c) => {
  c.header("Cache-Control", "no-store");
  const session = await getSessionFromContext(c);
  if (!session) {
    return c.json({ error: "Authentication required", code: "AUTH_REQUIRED" }, 401);
  }
  await ensureInAppNotificationsSchema();

  const unreadOnly = c.req.query("unread_only") === "1" || c.req.query("unread_only") === "true";
  const rawLimit = Number.parseInt(c.req.query("limit") || "50", 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50;

  const whereUnread = unreadOnly ? "AND n.read_at IS NULL" : "";
  const [notifications, unreadRow] = await Promise.all([
    query<Record<string, unknown>>(
      `SELECT n.*, j.identifier AS job_identifier
       FROM in_app_notifications n
       LEFT JOIN jobs j ON j.id = n.job_id
       WHERE n.user_id = ? ${whereUnread}
       ORDER BY n.created_at DESC, n.rowid DESC
       LIMIT ?`,
      [session.userId, limit],
    ),
    get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM in_app_notifications WHERE user_id = ? AND read_at IS NULL",
      [session.userId],
    ),
  ]);

  return c.json(
    {
      notifications,
      unread_count: Number(unreadRow?.n ?? 0),
    },
    200,
  );
});

inAppNotificationsApp.patch("/api/notifications/:id/read", async (c) => {
  c.header("Cache-Control", "no-store");
  const session = await getSessionFromContext(c);
  if (!session) {
    return c.json({ error: "Authentication required", code: "AUTH_REQUIRED" }, 401);
  }
  await ensureInAppNotificationsSchema();

  const id = (c.req.param("id") || "").trim();
  const existing = await get<{ id: string; user_id: string; read_at: string | null }>(
    "SELECT id, user_id, read_at FROM in_app_notifications WHERE id = ? AND user_id = ?",
    [id, session.userId],
  );
  if (!existing) {
    return c.json({ error: "Notification not found" }, 404);
  }

  const readAt = existing.read_at || new Date().toISOString();
  if (!existing.read_at) {
    await run("UPDATE in_app_notifications SET read_at = ? WHERE id = ? AND user_id = ?", [
      readAt,
      id,
      session.userId,
    ]);
  }
  const unreadRow = await get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM in_app_notifications WHERE user_id = ? AND read_at IS NULL",
    [session.userId],
  );
  return c.json({ ok: true, id, read_at: readAt, unread_count: Number(unreadRow?.n ?? 0) }, 200);
});

inAppNotificationsApp.post("/api/notifications/read-all", async (c) => {
  c.header("Cache-Control", "no-store");
  const session = await getSessionFromContext(c);
  if (!session) {
    return c.json({ error: "Authentication required", code: "AUTH_REQUIRED" }, 401);
  }
  await ensureInAppNotificationsSchema();

  const nowIso = new Date().toISOString();
  const res = await run(
    "UPDATE in_app_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL",
    [nowIso, session.userId],
  );
  return c.json({ ok: true, marked_count: res.changes, unread_count: 0 }, 200);
});
