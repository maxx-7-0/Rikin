import type { IncomingMessage } from "node:http";
import type http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { get } from "../db.js";
import {
  SESSION_COOKIE_NAME,
  getUserEffectivePermissions,
  resolveUserSessionByRawToken,
  type AuthenticatedSession,
} from "./auth-store.js";

export interface TechnicianLocationPayload {
  technician_id: string;
  technician_name: string;
  technician_color: string;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  heading: number | null;
  speed_mps: number | null;
  updated_at: string;
}

export interface JobMessagePayload {
  id: string;
  job_id: string;
  job_identifier?: string;
  customer_name?: string;
  client_msg_id?: string | null;
  audience: "internal" | "customer";
  sender_type: "staff" | "customer" | "system";
  sender_user_id: string | null;
  sender_username: string;
  sender_name: string;
  sender_role: string;
  body: string;
  pinned: number;
  mentions: string[];
  created_at: string;
}

export interface OutboundMessagePayload {
  id: string;
  job_id: string | null;
  job_identifier?: string | null;
  customer_id: string;
  customer_name?: string;
  template_key: string | null;
  channel: string;
  recipient: string;
  subject: string;
  body: string;
  status: string;
  provider: string;
  provider_response: string;
  retry_count: number;
  triggered_by: string;
  created_at: string;
  sent_at: string;
}

type ClientMeta =
  | {
      kind: "staff";
      ws: WebSocket;
      userId: string;
      roleId: string;
      username: string;
      roleName: string;
      rooms: Set<string>;
      alive: boolean;
    }
  | {
      kind: "portal";
      ws: WebSocket;
      customerId: string;
      scopedJobId: string | null;
      rooms: Set<string>;
      alive: boolean;
    };

const clients = new Set<ClientMeta>();
let wssInstance: WebSocketServer | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

async function authenticateUpgrade(req: IncomingMessage): Promise<
  | { kind: "staff"; session: AuthenticatedSession }
  | { kind: "portal"; customerId: string; scopedJobId: string | null }
  | null
> {
  const url = new URL(req.url || "/api/ws", `http://${req.headers.host || "localhost"}`);

  // 1. Scoped Customer Portal token (strictly customer-audience only)
  const portalToken = (url.searchParams.get("portal_token") || "").trim();
  if (portalToken) {
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(portalToken)) return null;
    const link = await get<{ customer_id: string; job_id: string | null; revoked: number; expires_at: string }>(
      "SELECT customer_id, job_id, revoked, expires_at FROM portal_tokens WHERE token = ?",
      [portalToken],
    );
    if (!link || Number(link.revoked) === 1) return null;
    if (link.expires_at && Date.parse(link.expires_at) < Date.now()) return null;
    return { kind: "portal", customerId: link.customer_id, scopedJobId: link.job_id ?? null };
  }

  // 2. Staff session via HttpOnly cookie or Authorization / ?token=
  const authHeader = (req.headers.authorization || "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) {
      const session = await resolveUserSessionByRawToken(token, "bearer");
      if (session) return { kind: "staff", session };
    }
  }

  const queryToken = (url.searchParams.get("token") || "").trim();
  if (queryToken) {
    const session = await resolveUserSessionByRawToken(queryToken, "bearer");
    if (session) return { kind: "staff", session };
  }

  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = (cookies[SESSION_COOKIE_NAME] || "").trim();
  if (cookieToken) {
    const session = await resolveUserSessionByRawToken(cookieToken, "cookie");
    if (session) return { kind: "staff", session };
  }

  return null;
}

function safeSend(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Ignore transient socket close race
  }
}

export function attachRealtimeWebSocket(server: http.Server): void {
  if (wssInstance) return;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  wssInstance = wss;

  server.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`).pathname;
    if (pathname !== "/api/ws") {
      return;
    }

    void (async () => {
      try {
        const auth = await authenticateUpgrade(req);
        if (!auth) {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit("connection", ws, req, auth);
        });
      } catch {
        socket.write("HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n");
        socket.destroy();
      }
    })();
  });

  wss.on("connection", (ws: WebSocket, _req: IncomingMessage, auth: Awaited<ReturnType<typeof authenticateUpgrade>>) => {
    if (!auth) {
      ws.close(1008, "Unauthorized");
      return;
    }

    const meta: ClientMeta =
      auth.kind === "staff"
        ? {
            kind: "staff",
            ws,
            userId: auth.session.userId,
            username: auth.session.username,
            roleId: auth.session.roleId,
            roleName: auth.session.roleName,
            rooms: new Set(["staff:all", `user:${auth.session.userId}`]),
            alive: true,
          }
        : {
            kind: "portal",
            ws,
            customerId: auth.customerId,
            scopedJobId: auth.scopedJobId,
            rooms: new Set([`portal:customer:${auth.customerId}`]),
            alive: true,
          };

    clients.add(meta);

    safeSend(ws, {
      type: "connected",
      kind: meta.kind,
      server_time: new Date().toISOString(),
    });

    ws.on("pong", () => {
      meta.alive = true;
    });

    ws.on("message", (raw) => {
      let msg: { type?: string; job_id?: string };
      try {
        msg = JSON.parse(String(raw)) as { type?: string; job_id?: string };
      } catch {
        return;
      }
      if (msg.type === "ping") {
        safeSend(ws, { type: "pong" });
        return;
      }
      if (msg.type === "subscribe_job" && typeof msg.job_id === "string" && msg.job_id.length >= 10) {
        if (meta.kind === "staff") {
          meta.rooms.add(`job:${msg.job_id}:internal`);
          meta.rooms.add(`job:${msg.job_id}:customer`);
        } else {
          // Portal clients can ONLY subscribe to customer-facing rooms for jobs owned by their customer_id
          void get<{ id: string }>("SELECT id FROM jobs WHERE id = ? AND customer_id = ?", [
            msg.job_id,
            meta.customerId,
          ]).then((owned) => {
            if (owned) {
              meta.rooms.add(`job:${msg.job_id}:customer`);
            }
          });
        }
      } else if (msg.type === "unsubscribe_job" && typeof msg.job_id === "string") {
        meta.rooms.delete(`job:${msg.job_id}:internal`);
        meta.rooms.delete(`job:${msg.job_id}:customer`);
      }
    });

    ws.on("close", () => {
      clients.delete(meta);
    });

    ws.on("error", () => {
      clients.delete(meta);
    });
  });

  heartbeatTimer = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) {
        clients.delete(c);
        try {
          c.ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {
        clients.delete(c);
      }
    }
  }, 30_000);
  heartbeatTimer.unref?.();
}

export function closeRealtimeWebSocket(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  for (const client of clients) {
    try {
      client.ws.close(1001, "Server shutting down");
    } catch {
      try {
        client.ws.terminate();
      } catch {
        // ignore
      }
    }
  }
  clients.clear();
  if (wssInstance) {
    try {
      wssInstance.close();
    } catch {
      // ignore
    }
    wssInstance = null;
  }
}

export function broadcastJobMessage(message: JobMessagePayload, customerId?: string | null): void {
  const room = `job:${message.job_id}:${message.audience}`;
  const payload = { type: "message:created", message };

  for (const client of clients) {
    if (client.kind === "staff") {
      // Staff always receive job message events for live threads & unread counters
      if (client.rooms.has(room) || client.rooms.has("staff:all")) {
        safeSend(client.ws, payload);
      }
    } else if (client.kind === "portal") {
      // STRICT ISOLATION: Portal clients NEVER receive internal staff messages
      if (message.audience !== "customer") continue;
      if (
        (customerId && client.customerId === customerId) ||
        client.rooms.has(`job:${message.job_id}:customer`)
      ) {
        safeSend(client.ws, payload);
      }
    }
  }
}

export function broadcastMessagePinned(jobId: string, messageId: string, pinned: number): void {
  const payload = { type: "message:pinned", job_id: jobId, message_id: messageId, pinned };
  for (const client of clients) {
    if (client.kind === "staff") {
      safeSend(client.ws, payload);
    }
  }
}

export function broadcastOutboundLogged(entry: OutboundMessagePayload): void {
  const payload = { type: "outbound:logged", entry };
  for (const client of clients) {
    if (client.kind === "staff") {
      safeSend(client.ws, payload);
    }
  }
}

export function broadcastReadUpdated(userId: string, jobId: string, audience: "internal" | "customer"): void {
  const payload = { type: "message:read", job_id: jobId, audience };
  for (const client of clients) {
    if (client.kind === "staff" && client.userId === userId) {
      safeSend(client.ws, payload);
    }
  }
}

export async function broadcastTechnicianLocation(location: TechnicianLocationPayload): Promise<void> {
  const payload = { type: "technician:location", location };
  const staffClients = [...clients].filter((c): c is Extract<ClientMeta, { kind: "staff" }> => c.kind === "staff");
  for (const client of staffClients) {
    try {
      const { effectivePermissions } = await getUserEffectivePermissions(client.userId, client.roleId);
      if (effectivePermissions["action.dispatch.view_live_location"] === true) {
        safeSend(client.ws, payload);
      }
    } catch {
      // Skip if user/role resolution fails transiently
    }
  }
}
