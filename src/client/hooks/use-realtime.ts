import { useEffect, useRef, useState } from "preact/hooks";
import { getAuthToken } from "../api";
import type { JobMessage, OutboundMessage, TechnicianLocationBroadcast } from "../types";

export type RealtimeEvent =
  | { type: "connected"; kind: "staff" | "portal"; server_time: string }
  | { type: "message:created"; message: JobMessage }
  | { type: "message:pinned"; job_id: string; message_id: string; pinned: number }
  | { type: "message:read"; job_id: string; audience: "internal" | "customer" }
  | { type: "outbound:logged"; entry: OutboundMessage }
  | { type: "technician:location"; location: TechnicianLocationBroadcast };

type RealtimeListener = (ev: RealtimeEvent) => void;

const staffListeners = new Set<RealtimeListener>();
let staffWs: WebSocket | null = null;
let staffReconnectTimer: number | null = null;
let staffActiveCount = 0;
let staffSubscribedJobs = new Set<string>();
let staffConnected = false;

function buildWsUrl(query?: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/api/ws${query ? `?${query}` : ""}`;
}

function sendStaffFrame(payload: unknown): void {
  if (staffWs && staffWs.readyState === WebSocket.OPEN) {
    try {
      staffWs.send(JSON.stringify(payload));
    } catch {
      // ignore transient error
    }
  }
}

function ensureStaffSocket(): void {
  if (typeof window === "undefined" || !navigator.onLine) return;
  if (staffWs && (staffWs.readyState === WebSocket.OPEN || staffWs.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const token = getAuthToken();
  const query = token ? `token=${encodeURIComponent(token)}` : "";
  try {
    const ws = new WebSocket(buildWsUrl(query));
    staffWs = ws;

    ws.onopen = () => {
      staffConnected = true;
      for (const jobId of staffSubscribedJobs) {
        sendStaffFrame({ type: "subscribe_job", job_id: jobId });
      }
    };

    ws.onmessage = (e) => {
      let data: RealtimeEvent;
      try {
        data = JSON.parse(String(e.data)) as RealtimeEvent;
      } catch {
        return;
      }
      for (const listener of staffListeners) {
        try {
          listener(data);
        } catch {
          // isolate listener errors
        }
      }
    };

    ws.onclose = () => {
      staffConnected = false;
      if (staffWs === ws) staffWs = null;
      if (staffActiveCount > 0 && navigator.onLine) {
        if (staffReconnectTimer) window.clearTimeout(staffReconnectTimer);
        staffReconnectTimer = window.setTimeout(() => {
          ensureStaffSocket();
        }, 3000);
      }
    };

    ws.onerror = () => {
      // Close handler schedules reconnect
    };
  } catch {
    // Ignore unsupported environment
  }
}

export function subscribeStaffJobRoom(jobId: string): () => void {
  staffSubscribedJobs.add(jobId);
  sendStaffFrame({ type: "subscribe_job", job_id: jobId });
  return () => {
    staffSubscribedJobs.delete(jobId);
    sendStaffFrame({ type: "unsubscribe_job", job_id: jobId });
  };
}

export function useStaffRealtime(enabled: boolean, onEvent: RealtimeListener): { connected: boolean } {
  const listenerRef = useRef(onEvent);
  listenerRef.current = onEvent;
  const [connected, setConnected] = useState(staffConnected);

  useEffect(() => {
    if (!enabled) return;
    staffActiveCount++;

    const wrapped: RealtimeListener = (ev) => {
      if (ev.type === "connected") setConnected(true);
      listenerRef.current(ev);
    };
    staffListeners.add(wrapped);
    ensureStaffSocket();

    const onOnline = () => ensureStaffSocket();
    window.addEventListener("online", onOnline);

    return () => {
      staffListeners.delete(wrapped);
      window.removeEventListener("online", onOnline);
      staffActiveCount = Math.max(0, staffActiveCount - 1);
      if (staffActiveCount === 0 && staffWs) {
        if (staffReconnectTimer) window.clearTimeout(staffReconnectTimer);
        staffWs.close();
        staffWs = null;
        staffConnected = false;
      }
    };
  }, [enabled]);

  return { connected };
}

export function usePortalRealtime(
  portalToken: string,
  jobId: string | null,
  onEvent: RealtimeListener,
): { connected: boolean } {
  const listenerRef = useRef(onEvent);
  listenerRef.current = onEvent;
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (!portalToken || typeof window === "undefined") return;
    let closed = false;
    let ws: WebSocket | null = null;
    let timer: number | null = null;

    const connect = () => {
      if (closed || !navigator.onLine) return;
      try {
        ws = new WebSocket(buildWsUrl(`portal_token=${encodeURIComponent(portalToken)}`));
        ws.onopen = () => {
          setConnected(true);
          if (jobId) {
            ws?.send(JSON.stringify({ type: "subscribe_job", job_id: jobId }));
          }
        };
        ws.onmessage = (e) => {
          try {
            const ev = JSON.parse(String(e.data)) as RealtimeEvent;
            listenerRef.current(ev);
          } catch {
            // ignore
          }
        };
        ws.onclose = () => {
          setConnected(false);
          if (!closed && navigator.onLine) {
            timer = window.setTimeout(connect, 4000);
          }
        };
      } catch {
        // ignore
      }
    };

    connect();
    const onOnline = () => connect();
    window.addEventListener("online", onOnline);

    return () => {
      closed = true;
      window.removeEventListener("online", onOnline);
      if (timer) window.clearTimeout(timer);
      ws?.close();
    };
  }, [portalToken, jobId]);

  return { connected };
}
