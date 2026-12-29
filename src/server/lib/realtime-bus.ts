import { OpenAPIHono } from "../app-factory.js";
import { get, getRawDatabase, query, run } from "../db.js";
import { getSessionFromContext, isAgentBypassRequest } from "../middleware/permissions.js";

export type RealtimeEventType =
  | "ticket.updated"
  | "ticket.created"
  | "ticket.status_changed"
  | "ticket.conflict"
  | "ticket.note_added"
  | "ticket.photo_added"
  | "ticket.signature_added"
  | "ticket.timer_logged"
  | "ticket.part_added"
  | "parts_queue.updated"
  | "inventory.updated"
  | "ticket_statuses.updated"
  | "technician.updated"
  | "user.updated"
  | "notification.created";

export interface RealtimeInvalidationEvent {
  type: RealtimeEventType;
  id: string;
  version: number | null;
  seq: number;
  actor_mutation_id: string | null;
}

type Subscriber = (event: RealtimeInvalidationEvent) => void;
interface SubscriberEntry {
  listener: Subscriber;
  userId: string | null;
}

const subscribers = new Set<SubscriberEntry>();
let realtimeSchemaDbRef: unknown = null;
let writesSincePrune = 0;

export const DEFAULT_RETENTION_DAYS = 7;
export const DEFAULT_RETENTION_MAX_ROWS = 10_000;

export async function ensureRealtimeSchema(): Promise<void> {
  const db = getRawDatabase();
  if (realtimeSchemaDbRef === db) return;

  await run(`
    CREATE TABLE IF NOT EXISTS realtime_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      version INTEGER,
      actor_mutation_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_realtime_events_created ON realtime_events(created_at)");
  await run("INSERT OR IGNORE INTO _meta (key, value) VALUES ('realtime_min_retained_seq', '1')");
  realtimeSchemaDbRef = db;
}

export async function getRealtimeCursorBounds(): Promise<{
  latestSeq: number;
  minRetainedSeq: number;
}> {
  await ensureRealtimeSchema();
  const [maxRow, minRow, metaRow] = await Promise.all([
    get<{ max_seq: number | null }>("SELECT MAX(seq) AS max_seq FROM realtime_events"),
    get<{ min_seq: number | null }>("SELECT MIN(seq) AS min_seq FROM realtime_events"),
    get<{ value: string }>("SELECT value FROM _meta WHERE key = 'realtime_min_retained_seq'"),
  ]);
  const latestSeq = Number(maxRow?.max_seq ?? 0);
  const metaMin = Math.max(1, Number.parseInt(metaRow?.value || "1", 10) || 1);
  const tableMin = minRow?.min_seq != null ? Number(minRow.min_seq) : metaMin;
  return {
    latestSeq,
    minRetainedSeq: Math.max(metaMin, tableMin),
  };
}

export async function pruneRealtimeEvents(options?: {
  maxRows?: number;
  maxAgeDays?: number;
}): Promise<{ deleted: number; minRetainedSeq: number }> {
  await ensureRealtimeSchema();
  const maxRows = Math.max(1, Math.floor(options?.maxRows ?? DEFAULT_RETENTION_MAX_ROWS));
  const maxAgeDays = Math.max(0, Number(options?.maxAgeDays ?? DEFAULT_RETENTION_DAYS));

  let deleted = 0;

  if (maxAgeDays > 0) {
    const cutoffIso = new Date(Date.now() - maxAgeDays * 86_400_000)
      .toISOString()
      .replace("T", " ")
      .slice(0, 19);
    const r1 = await run("DELETE FROM realtime_events WHERE created_at < ?", [cutoffIso]);
    deleted += r1.changes;
  }

  const countRow = await get<{ n: number }>("SELECT COUNT(*) AS n FROM realtime_events");
  const total = Number(countRow?.n ?? 0);
  if (total > maxRows) {
    const cutoffRow = await get<{ seq: number }>(
      "SELECT seq FROM realtime_events ORDER BY seq DESC LIMIT 1 OFFSET ?",
      [maxRows - 1],
    );
    if (cutoffRow?.seq) {
      const r2 = await run("DELETE FROM realtime_events WHERE seq < ?", [cutoffRow.seq]);
      deleted += r2.changes;
    }
  }

  const [minRow, maxRow] = await Promise.all([
    get<{ min_seq: number | null }>("SELECT MIN(seq) AS min_seq FROM realtime_events"),
    get<{ max_seq: number | null }>("SELECT MAX(seq) AS max_seq FROM realtime_events"),
  ]);

  let nextMin = 1;
  if (minRow?.min_seq != null) {
    nextMin = Number(minRow.min_seq);
  } else if (maxRow?.max_seq != null) {
    nextMin = Number(maxRow.max_seq) + 1;
  } else {
    const seqRow = await get<{ seq: number }>(
      "SELECT seq FROM sqlite_sequence WHERE name = 'realtime_events'",
    ).catch(() => undefined);
    nextMin = seqRow?.seq ? Number(seqRow.seq) + 1 : 1;
  }

  const prevMeta = await get<{ value: string }>(
    "SELECT value FROM _meta WHERE key = 'realtime_min_retained_seq'",
  );
  const prevMin = Number.parseInt(prevMeta?.value || "1", 10) || 1;
  const effectiveMin = Math.max(prevMin, nextMin);

  await run(
    "INSERT INTO _meta (key, value) VALUES ('realtime_min_retained_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [String(effectiveMin)],
  );

  return { deleted, minRetainedSeq: effectiveMin };
}

/**
 * Persists a minimal invalidation event (zero PII, zero cost data) with a monotonic `seq`
 * and broadcasts it to connected SSE subscribers.
 */
export async function emitRealtimeEvent(params: {
  type: RealtimeEventType;
  id: string;
  version?: number | null;
  actor_mutation_id?: string | null;
}): Promise<RealtimeInvalidationEvent> {
  await ensureRealtimeSchema();
  const safeVersion = params.version != null && Number.isFinite(Number(params.version)) ? Number(params.version) : null;
  const safeMutationId = params.actor_mutation_id ? String(params.actor_mutation_id).trim().slice(0, 128) : null;

  const inserted = await get<{ seq: number }>(
    `INSERT INTO realtime_events (event_type, entity_id, version, actor_mutation_id)
     VALUES (?, ?, ?, ?) RETURNING seq`,
    [params.type, String(params.id || ""), safeVersion, safeMutationId],
  );

  const event: RealtimeInvalidationEvent = {
    type: params.type,
    id: String(params.id || ""),
    version: safeVersion,
    seq: Number(inserted?.seq ?? 0),
    actor_mutation_id: safeMutationId,
  };

  for (const sub of subscribers) {
    try {
      // Guardrail #2: user-scoped SSE notification invalidation — never leak another user's notification ping
      if (event.type === "notification.created") {
        if (!sub.userId || sub.userId !== event.id) continue;
        sub.listener({ ...event, id: "inbox" });
      } else {
        sub.listener(event);
      }
    } catch {
      // Never let a disconnected listener break broadcasting
    }
  }

  writesSincePrune += 1;
  if (writesSincePrune >= 100) {
    writesSincePrune = 0;
    void pruneRealtimeEvents().catch(() => undefined);
  }

  return event;
}

export async function fetchEventsSince(
  updatedSinceSeq: number,
  limit = 500,
  viewerUserId: string | null = null,
): Promise<{
  full_resync_required: boolean;
  latest_seq: number;
  min_retained_seq: number;
  events: RealtimeInvalidationEvent[];
}> {
  await ensureRealtimeSchema();
  const { latestSeq, minRetainedSeq } = await getRealtimeCursorBounds();
  const since = Math.max(0, Math.floor(Number(updatedSinceSeq) || 0));

  // If the client's cursor fell behind the pruned retention window, instruct a full resync
  if (since > 0 && minRetainedSeq > 1 && since < minRetainedSeq - 1) {
    return {
      full_resync_required: true,
      latest_seq: latestSeq,
      min_retained_seq: minRetainedSeq,
      events: [],
    };
  }

  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const rows = await query<{
    seq: number;
    event_type: string;
    entity_id: string;
    version: number | null;
    actor_mutation_id: string | null;
  }>(
    `SELECT seq, event_type, entity_id, version, actor_mutation_id
     FROM realtime_events
     WHERE seq > ?
       AND (event_type != 'notification.created' OR (? IS NOT NULL AND entity_id = ?))
     ORDER BY seq ASC
     LIMIT ?`,
    [since, viewerUserId, viewerUserId, safeLimit],
  );

  return {
    full_resync_required: false,
    latest_seq: latestSeq,
    min_retained_seq: minRetainedSeq,
    events: rows.map((r) => ({
      type: r.event_type as RealtimeEventType,
      id: r.event_type === "notification.created" ? "inbox" : r.entity_id,
      version: r.version != null ? Number(r.version) : null,
      seq: Number(r.seq),
      actor_mutation_id: r.actor_mutation_id || null,
    })),
  };
}

export function subscribeRealtimeEvents(listener: Subscriber, userId: string | null = null): () => void {
  const entry: SubscriberEntry = { listener, userId };
  subscribers.add(entry);
  return () => {
    subscribers.delete(entry);
  };
}

export const realtimeEventsApp = new OpenAPIHono();

/**
 * Catch-up cursor endpoint: GET /api/events/catch-up?updated_since=<seq>
 */
realtimeEventsApp.get("/api/events/catch-up", async (c) => {
  const session = await getSessionFromContext(c);
  if (!isAgentBypassRequest(c) && !session) {
    return c.json({ error: "Authentication required", code: "AUTH_REQUIRED" }, 401);
  }
  const rawSince = c.req.query("updated_since") || "0";
  const parsed = Number.parseInt(rawSince, 10);
  const result = await fetchEventsSince(Number.isFinite(parsed) ? parsed : 0, 500, session?.userId ?? null);
  return c.json(result, 200);
});

/**
 * Authenticated Server-Sent Events stream: GET /api/events
 * Emits minimal invalidation events ({ type, id, version, seq, actor_mutation_id })
 * with ~25s heartbeat pings and zero PII or cost fields.
 */
realtimeEventsApp.get("/api/events", async (c) => {
  const session = await getSessionFromContext(c);
  if (!isAgentBypassRequest(c) && !session) {
    return c.json({ error: "Authentication required", code: "AUTH_REQUIRED" }, 401);
  }
  const viewerUserId = session?.userId ?? null;

  await ensureRealtimeSchema();
  const rawSince = c.req.query("updated_since") || c.req.header("Last-Event-ID") || "";
  const parsedSince = rawSince ? Number.parseInt(rawSince, 10) : NaN;
  const encoder = new TextEncoder();

  let cleanup: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const enqueue = (chunk: string) => {
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup?.();
        }
      };

      const sendEvent = (ev: RealtimeInvalidationEvent) => {
        // Strictly minimal payload — never includes PII or financial/cost data
        const payload = JSON.stringify({
          type: ev.type,
          id: ev.id,
          version: ev.version,
          seq: ev.seq,
          actor_mutation_id: ev.actor_mutation_id,
        });
        enqueue(`id: ${ev.seq}\nevent: invalidation\ndata: ${payload}\n\n`);
      };

      const { latestSeq } = await getRealtimeCursorBounds();
      enqueue(`retry: 3000\nevent: connected\ndata: ${JSON.stringify({ seq: latestSeq })}\n\n`);

      if (Number.isFinite(parsedSince) && parsedSince > 0) {
        const catchUp = await fetchEventsSince(parsedSince, 500, viewerUserId);
        if (catchUp.full_resync_required) {
          enqueue(
            `event: full_resync\ndata: ${JSON.stringify({
              full_resync_required: true,
              latest_seq: catchUp.latest_seq,
            })}\n\n`,
          );
        } else {
          for (const ev of catchUp.events) {
            sendEvent(ev);
          }
        }
      }

      const unsubscribe = subscribeRealtimeEvents(sendEvent, viewerUserId);
      const heartbeat = setInterval(() => {
        enqueue(`: ping ${Date.now()}\n\n`);
      }, 25_000);
      if (typeof heartbeat === "object" && heartbeat && "unref" in heartbeat) {
        (heartbeat as NodeJS.Timeout).unref();
      }

      cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };

      c.req.raw.signal?.addEventListener("abort", () => {
        cleanup?.();
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      cleanup?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});
