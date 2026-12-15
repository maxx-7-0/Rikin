import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { get, query, run } from "./db.js";
import { checkPermission, getSessionFromContext, isAgentBypassRequest } from "./middleware/permissions.js";
import { broadcastTechnicianLocation } from "./lib/realtime-hub.js";

const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });
const IdParam = z.object({ id: z.string().uuid() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

const BREADCRUMB_MIN_INTERVAL_SEC = 15;
const BREADCRUMB_MIN_DISTANCE_METERS = 20;

let liveGpsReady = false;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((col) => col.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function ensureLiveGpsSchema(): Promise<void> {
  if (liveGpsReady) return;
  liveGpsReady = true;
  try {
    await ensureColumn("technicians", "last_lat", "REAL");
    await ensureColumn("technicians", "last_lng", "REAL");
    await ensureColumn("technicians", "last_accuracy_m", "REAL");
    await ensureColumn("technicians", "last_heading", "REAL");
    await ensureColumn("technicians", "last_speed_mps", "REAL");
    await ensureColumn("technicians", "location_updated_at", "TEXT DEFAULT ''");

    await run(`
      CREATE TABLE IF NOT EXISTS technician_location_history (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        technician_id TEXT NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        accuracy_m REAL,
        heading REAL,
        speed_mps REAL,
        captured_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run(
      "CREATE INDEX IF NOT EXISTS idx_tech_loc_history_lookup ON technician_location_history(technician_id, captured_at DESC)",
    );
  } catch (err) {
    console.error("Live GPS schema initialization error:", err);
    liveGpsReady = false;
  }
}

export async function pruneExpiredTechnicianLocations(): Promise<void> {
  await run("DELETE FROM technician_location_history WHERE captured_at < datetime('now', '-24 hours')");
  await run(
    `UPDATE technicians
     SET last_lat = NULL,
         last_lng = NULL,
         last_accuracy_m = NULL,
         last_heading = NULL,
         last_speed_mps = NULL,
         location_updated_at = ''
     WHERE location_updated_at != '' AND location_updated_at < datetime('now', '-24 hours')`,
  );
}

function toSqliteUtcTimestamp(raw?: string): string {
  const nowMs = Date.now();
  if (!raw) {
    return new Date(nowMs).toISOString().replace("T", " ").slice(0, 19);
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    return new Date(nowMs).toISOString().replace("T", " ").slice(0, 19);
  }
  // Clamp to within the last 24h and never more than 2 minutes in the future
  const minMs = nowMs - 24 * 60 * 60 * 1000;
  const maxMs = nowMs + 2 * 60 * 1000;
  const clamped = Math.min(maxMs, Math.max(minMs, parsed));
  return new Date(clamped).toISOString().replace("T", " ").slice(0, 19);
}

function parseSqliteUtcMs(ts: string): number {
  if (!ts) return 0;
  const iso = ts.includes("T") ? ts : `${ts.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function haversineMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export const fsmLiveGpsApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

fsmLiveGpsApp.openapi(
  createRoute({
    method: "post",
    path: "/api/technicians/location",
    request: {
      body: {
        content: json(
          z.object({
            technician_id: z.string().uuid().optional(),
            lat: z.number().finite().min(-90).max(90),
            lng: z.number().finite().min(-180).max(180),
            accuracy_m: z.number().finite().min(0).max(50000).nullable().optional(),
            heading: z.number().finite().min(0).max(360).nullable().optional(),
            speed_mps: z.number().finite().min(0).max(200).nullable().optional(),
            captured_at: z.string().max(64).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Live GPS fix recorded and broadcast to authorized dispatchers", content: json(z.any()) },
      400: { description: "Validation or missing technician link", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
      403: { description: "Not permitted to report location for this technician", content: json(ErrorSchema) },
      404: { description: "Technician not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureLiveGpsSchema();
    const isAgent = isAgentBypassRequest(c);
    const session = await getSessionFromContext(c);

    if (!isAgent && !session) {
      return c.json({ error: "Authentication required. Please sign in.", code: "AUTH_REQUIRED" }, 401);
    }

    const body = c.req.valid("json");
    let targetTechId = body.technician_id || session?.technicianId || null;

    if (!isAgent && session) {
      if (session.role === "technician") {
        if (!session.technicianId) {
          return c.json(
            { error: "Your account is not linked to a technician profile.", code: "TECH_UNLINKED" },
            403,
          );
        }
        if (body.technician_id && body.technician_id !== session.technicianId) {
          return c.json(
            { error: "Technicians can only update their own GPS location.", code: "FORBIDDEN" },
            403,
          );
        }
        targetTechId = session.technicianId;
      } else {
        const canAssignDispatch =
          session.isSystemAdmin || session.effectivePermissions["action.jobs.assign_dispatch"] === true;
        if (body.technician_id && body.technician_id !== session.technicianId && !canAssignDispatch) {
          return c.json(
            { error: "Permission denied to report location for another technician.", code: "FORBIDDEN" },
            403,
          );
        }
        if (!targetTechId) {
          return c.json({ error: "technician_id is required when user has no linked technician." }, 400);
        }
      }
    } else if (!targetTechId) {
      return c.json({ error: "technician_id is required." }, 400);
    }

    const tech = await get<{ id: string; name: string; color: string; active: number }>(
      "SELECT id, name, color, active FROM technicians WHERE id = ?",
      [targetTechId],
    );
    if (!tech) {
      return c.json({ error: "Technician not found." }, 404);
    }

    const capturedAt = toSqliteUtcTimestamp(body.captured_at);
    const accuracy = body.accuracy_m ?? null;
    const heading = body.heading ?? null;
    const speed = body.speed_mps ?? null;

    await run(
      `UPDATE technicians
       SET last_lat = ?,
           last_lng = ?,
           last_accuracy_m = ?,
           last_heading = ?,
           last_speed_mps = ?,
           location_updated_at = ?
       WHERE id = ?`,
      [body.lat, body.lng, accuracy, heading, speed, capturedAt, tech.id],
    );

    const lastPoint = await get<{ lat: number; lng: number; captured_at: string }>(
      `SELECT lat, lng, captured_at
       FROM technician_location_history
       WHERE technician_id = ?
       ORDER BY captured_at DESC
       LIMIT 1`,
      [tech.id],
    );

    let storedBreadcrumb = false;
    if (!lastPoint) {
      storedBreadcrumb = true;
    } else {
      const elapsedSec = (parseSqliteUtcMs(capturedAt) - parseSqliteUtcMs(lastPoint.captured_at)) / 1000;
      const movedMeters = haversineMeters({ lat: lastPoint.lat, lng: lastPoint.lng }, { lat: body.lat, lng: body.lng });
      if (elapsedSec >= BREADCRUMB_MIN_INTERVAL_SEC || movedMeters >= BREADCRUMB_MIN_DISTANCE_METERS) {
        storedBreadcrumb = true;
      }
    }

    if (storedBreadcrumb) {
      await run(
        `INSERT INTO technician_location_history (technician_id, lat, lng, accuracy_m, heading, speed_mps, captured_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [tech.id, body.lat, body.lng, accuracy, heading, speed, capturedAt],
      );
    }

    await pruneExpiredTechnicianLocations();

    void broadcastTechnicianLocation({
      technician_id: tech.id,
      technician_name: tech.name,
      technician_color: tech.color,
      lat: body.lat,
      lng: body.lng,
      accuracy_m: accuracy,
      heading,
      speed_mps: speed,
      updated_at: capturedAt,
    });

    return c.json(
      {
        ok: true,
        technician_id: tech.id,
        updated_at: capturedAt,
        stored_breadcrumb: storedBreadcrumb,
      },
      200,
    );
  },
);

fsmLiveGpsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/technicians/locations",
    responses: {
      200: { description: "Latest live GPS positions for active technicians", content: json(z.any()) },
      403: { description: "Permission denied", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureLiveGpsSchema();
    const { errorResponse } = await checkPermission(c, "action.dispatch.view_live_location");
    if (errorResponse) return errorResponse as never;

    await pruneExpiredTechnicianLocations();
    const technicians = await query<Record<string, unknown>>(
      `SELECT id, name, color, active,
              last_lat, last_lng, last_accuracy_m, last_heading, last_speed_mps, location_updated_at
       FROM technicians
       WHERE active = 1
       ORDER BY name ASC`,
    );

    return c.json({ technicians }, 200);
  },
);

fsmLiveGpsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/technicians/{id}/locations",
    request: {
      params: IdParam,
      query: z.object({
        hours: z.coerce.number().int().min(1).max(24).optional(),
      }),
    },
    responses: {
      200: { description: "Rolling 24-hour route breadcrumbs for a technician", content: json(z.any()) },
      403: { description: "Permission denied", content: json(ErrorSchema) },
      404: { description: "Technician not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureLiveGpsSchema();
    const { errorResponse } = await checkPermission(c, "action.dispatch.view_live_location");
    if (errorResponse) return errorResponse as never;

    await pruneExpiredTechnicianLocations();
    const { id } = c.req.valid("param");
    const { hours = 24 } = c.req.valid("query");

    const tech = await get<Record<string, unknown>>(
      `SELECT id, name, color, active,
              last_lat, last_lng, last_accuracy_m, last_heading, last_speed_mps, location_updated_at
       FROM technicians
       WHERE id = ?`,
      [id],
    );
    if (!tech) {
      return c.json({ error: "Technician not found." }, 404);
    }

    const breadcrumbs = await query<Record<string, unknown>>(
      `SELECT id, technician_id, lat, lng, accuracy_m, heading, speed_mps, captured_at
       FROM technician_location_history
       WHERE technician_id = ?
         AND captured_at >= datetime('now', ?)
       ORDER BY captured_at ASC`,
      [id, `-${hours} hours`],
    );

    return c.json({ technician: tech, hours, breadcrumbs }, 200);
  },
);
