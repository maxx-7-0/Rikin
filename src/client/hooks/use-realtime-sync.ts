import { useEffect, useRef, useState } from "preact/hooks";
import { api, getAuthToken } from "../api";
import { isRecentLocalMutationId } from "../offline";
import { PARTS_QUEUE_REFRESH_EVENT } from "../components/parts-queue-view";

export const TECHNICIANS_REFRESH_EVENT = "rikin:technicians-updated";
export const NOTIFICATIONS_REFRESH_EVENT = "rikin:notifications-updated";

export type RealtimeConnectionStatus = "connected" | "connecting" | "disconnected";

interface RealtimeEventPayload {
  seq: number;
  type?: string;
  event_type?: string;
  id?: string | null;
  entity_id?: string | null;
  version?: number | null;
  actor_mutation_id?: string | null;
  created_at?: string;
}

const SEQ_STORAGE_KEY = "rikin:realtime-last-seq";

function readStoredSeq(): number {
  try {
    const raw = sessionStorage.getItem(SEQ_STORAGE_KEY);
    const num = Number(raw || 0);
    return Number.isFinite(num) && num > 0 ? num : 0;
  } catch {
    return 0;
  }
}

function saveStoredSeq(seq: number): void {
  try {
    if (seq > 0) sessionStorage.setItem(SEQ_STORAGE_KEY, String(seq));
  } catch {
    // ignore storage errors
  }
}

function isUserActivelyEditingInput(): boolean {
  if (typeof document === "undefined") return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

export function useRealtimeSync(options: {
  enabled: boolean;
  onRefreshTickets: () => Promise<void> | void;
  onRefreshInventory: () => Promise<void> | void;
  onRefreshTechnicians?: () => Promise<void> | void;
  onFullResync: () => Promise<void> | void;
  onTriggerOutboxFlush?: () => Promise<unknown> | void;
}): { status: RealtimeConnectionStatus; lastSeq: number } {
  const { enabled, onRefreshTickets, onRefreshInventory, onRefreshTechnicians, onFullResync, onTriggerOutboxFlush } = options;
  const [status, setStatus] = useState<RealtimeConnectionStatus>("disconnected");
  const lastSeqRef = useRef<number>(readStoredSeq());
  const [lastSeq, setLastSeq] = useState<number>(lastSeqRef.current);

  const callbacksRef = useRef({
    onRefreshTickets,
    onRefreshInventory,
    onRefreshTechnicians,
    onFullResync,
    onTriggerOutboxFlush,
  });
  callbacksRef.current = {
    onRefreshTickets,
    onRefreshInventory,
    onRefreshTechnicians,
    onFullResync,
    onTriggerOutboxFlush,
  };

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") {
      setStatus("disconnected");
      return;
    }

    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let fallbackPollTimer: number | null = null;
    let reconnectAttempt = 0;

    const handleEventPayload = (ev: RealtimeEventPayload) => {
      if (typeof ev.seq === "number" && ev.seq > lastSeqRef.current) {
        lastSeqRef.current = ev.seq;
        saveStoredSeq(ev.seq);
        setLastSeq(ev.seq);
      }
      const type = ev.type || ev.event_type || "";
      if (type === "notification.created") {
        // Opaque SSE invalidation ping — trigger fresh authenticated GET /api/notifications without reading SSE payload
        window.dispatchEvent(new Event(NOTIFICATIONS_REFRESH_EVENT));
        return;
      }
      if (ev.actor_mutation_id && isRecentLocalMutationId(ev.actor_mutation_id)) {
        return;
      }
      if (isUserActivelyEditingInput()) {
        // Avoid clobbering active user typing; refresh silently on next blur/tick
        return;
      }

      if (type.startsWith("ticket.")) {
        void callbacksRef.current.onRefreshTickets();
      } else if (type.startsWith("parts_queue.")) {
        window.dispatchEvent(new Event(PARTS_QUEUE_REFRESH_EVENT));
        void callbacksRef.current.onRefreshTickets();
      } else if (type.startsWith("inventory.")) {
        void callbacksRef.current.onRefreshInventory();
        window.dispatchEvent(new Event(PARTS_QUEUE_REFRESH_EVENT));
      } else if (type === "ticket_statuses.updated") {
        void callbacksRef.current.onRefreshTickets();
      } else if (type.startsWith("technician.") || type.startsWith("user.")) {
        window.dispatchEvent(new Event(TECHNICIANS_REFRESH_EVENT));
        void callbacksRef.current.onRefreshTechnicians?.();
      }
    };

    const runCatchUp = async () => {
      if (closed || !navigator.onLine) return;
      try {
        const res = await api<{
          events?: RealtimeEventPayload[];
          latest_seq?: number;
          full_resync_required?: boolean;
        }>("GET", `/api/events/catch-up?updated_since=${lastSeqRef.current}`);
        if (typeof res.latest_seq === "number" && res.latest_seq > lastSeqRef.current) {
          lastSeqRef.current = res.latest_seq;
          saveStoredSeq(res.latest_seq);
          setLastSeq(res.latest_seq);
        }
        if (res.full_resync_required) {
          if (!isUserActivelyEditingInput()) {
            void callbacksRef.current.onFullResync();
            window.dispatchEvent(new Event(PARTS_QUEUE_REFRESH_EVENT));
            window.dispatchEvent(new Event(TECHNICIANS_REFRESH_EVENT));
            window.dispatchEvent(new Event(NOTIFICATIONS_REFRESH_EVENT));
          }
          return;
        }
        if (Array.isArray(res.events) && res.events.length > 0) {
          for (const item of res.events) {
            handleEventPayload(item);
          }
        }
      } catch {
        // Ignore catch-up failure when offline
      }
    };

    const stopFallbackPoll = () => {
      if (fallbackPollTimer != null) {
        window.clearInterval(fallbackPollTimer);
        fallbackPollTimer = null;
      }
    };

    const startFallbackPoll = () => {
      if (fallbackPollTimer != null) return;
      // 60s fallback poll ONLY while SSE is disconnected
      fallbackPollTimer = window.setInterval(() => {
        if (closed || !navigator.onLine) return;
        void runCatchUp();
      }, 60_000);
    };

    const connect = () => {
      if (closed) return;
      if (source) {
        source.close();
        source = null;
      }
      if (!navigator.onLine) {
        setStatus("disconnected");
        startFallbackPoll();
        return;
      }

      setStatus("connecting");
      const params = new URLSearchParams();
      if (lastSeqRef.current > 0) params.set("updated_since", String(lastSeqRef.current));
      const token = getAuthToken();
      if (token) params.set("token", token);
      const url = `/api/events${params.toString() ? `?${params.toString()}` : ""}`;

      try {
        const es = new EventSource(url, { withCredentials: true });
        source = es;

        es.onopen = () => {
          if (closed) return;
          const wasReconnect = reconnectAttempt > 0;
          reconnectAttempt = 0;
          setStatus("connected");
          stopFallbackPoll();
          if (wasReconnect) {
            void runCatchUp();
          }
        };

        const onConnectedFrame = (e: Event) => {
          try {
            const parsed = JSON.parse((e as MessageEvent).data) as {
              seq?: number;
              latest_seq?: number;
              full_resync_required?: boolean;
            };
            const seqVal = typeof parsed.seq === "number" ? parsed.seq : parsed.latest_seq;
            if (typeof seqVal === "number" && seqVal > lastSeqRef.current) {
              lastSeqRef.current = seqVal;
              saveStoredSeq(seqVal);
              setLastSeq(seqVal);
            }
            if (parsed.full_resync_required && !isUserActivelyEditingInput()) {
              void callbacksRef.current.onFullResync();
              window.dispatchEvent(new Event(PARTS_QUEUE_REFRESH_EVENT));
              window.dispatchEvent(new Event(TECHNICIANS_REFRESH_EVENT));
            }
          } catch {
            // ignore
          }
        };

        es.addEventListener("connected", onConnectedFrame);
        es.addEventListener("ready", onConnectedFrame);
        es.addEventListener("full_resync", (e) => {
          try {
            const parsed = JSON.parse((e as MessageEvent).data) as { latest_seq?: number };
            if (typeof parsed.latest_seq === "number" && parsed.latest_seq > lastSeqRef.current) {
              lastSeqRef.current = parsed.latest_seq;
              saveStoredSeq(parsed.latest_seq);
              setLastSeq(parsed.latest_seq);
            }
          } catch {
            // ignore
          }
          if (!isUserActivelyEditingInput()) {
            void callbacksRef.current.onFullResync();
            window.dispatchEvent(new Event(PARTS_QUEUE_REFRESH_EVENT));
            window.dispatchEvent(new Event(TECHNICIANS_REFRESH_EVENT));
            window.dispatchEvent(new Event(NOTIFICATIONS_REFRESH_EVENT));
          }
        });

        es.addEventListener("invalidation", (e) => {
          try {
            const parsed = JSON.parse((e as MessageEvent).data) as RealtimeEventPayload;
            handleEventPayload(parsed);
          } catch {
            // ignore malformed event
          }
        });

        es.onerror = () => {
          if (closed) return;
          es.close();
          if (source === es) source = null;
          setStatus("disconnected");
          startFallbackPoll();
          reconnectAttempt += 1;
          const delay = Math.min(30_000, 1500 * Math.pow(2, Math.min(reconnectAttempt - 1, 4)));
          if (reconnectTimer != null) window.clearTimeout(reconnectTimer);
          reconnectTimer = window.setTimeout(connect, delay);
        };
      } catch {
        setStatus("disconnected");
        startFallbackPoll();
      }
    };

    connect();

    const onOnline = () => {
      void callbacksRef.current.onTriggerOutboxFlush?.();
      void runCatchUp();
      connect();
    };
    const onFocusOrVisible = () => {
      if (document.visibilityState === "hidden") return;
      if (navigator.onLine) {
        void callbacksRef.current.onTriggerOutboxFlush?.();
        if (!source || source.readyState === EventSource.CLOSED) {
          connect();
        }
      }
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);

    return () => {
      closed = true;
      if (source) source.close();
      if (reconnectTimer != null) window.clearTimeout(reconnectTimer);
      stopFallbackPoll();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [enabled]);

  return { status, lastSeq };
}
