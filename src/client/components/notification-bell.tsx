import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { createPortal } from "preact/compat";
import { Bell, Box, CheckCheck, ExternalLink, Loader2, X } from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { NOTIFICATIONS_REFRESH_EVENT } from "../hooks/use-realtime-sync";
import type { InAppNotification } from "../types";

// ── Shared Coalesced Notification Inbox Store (Safeguard #4) ──────────
// Coalesces back-to-back opaque SSE notification.created pings during
// multi-line receipts and keeps desktop sidebar + mobile topbar in sync.

interface NotificationStoreState {
  notifications: InAppNotification[];
  unreadCount: number;
  loading: boolean;
  loadedOnce: boolean;
  error: string | null;
}

const listeners = new Set<(state: NotificationStoreState) => void>();
let storeState: NotificationStoreState = {
  notifications: [],
  unreadCount: 0,
  loading: false,
  loadedOnce: false,
  error: null,
};

let activeFetch: Promise<void> | null = null;
let rerunQueued = false;
let debounceTimer: number | null = null;

function notifyListeners(): void {
  const snapshot = { ...storeState };
  for (const fn of listeners) fn(snapshot);
}

async function runFetchNotifications(): Promise<void> {
  if (typeof navigator !== "undefined" && !navigator.onLine) return;
  if (activeFetch) {
    rerunQueued = true;
    return activeFetch;
  }
  storeState = { ...storeState, loading: !storeState.loadedOnce, error: null };
  notifyListeners();

  activeFetch = (async () => {
    try {
      const res = await api<{ notifications: InAppNotification[]; unread_count: number }>(
        "GET",
        "/api/notifications?limit=40",
      );
      storeState = {
        notifications: Array.isArray(res.notifications) ? res.notifications : [],
        unreadCount: Number(res.unread_count ?? 0),
        loading: false,
        loadedOnce: true,
        error: null,
      };
    } catch (err) {
      storeState = {
        ...storeState,
        loading: false,
        error: (err as Error).message || "Could not load notifications",
      };
    } finally {
      activeFetch = null;
      notifyListeners();
      if (rerunQueued) {
        rerunQueued = false;
        void runFetchNotifications();
      }
    }
  })();

  return activeFetch;
}

export function requestNotificationsRefresh(immediate = false): void {
  if (immediate) {
    if (debounceTimer != null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    void runFetchNotifications();
    return;
  }
  if (debounceTimer != null) {
    window.clearTimeout(debounceTimer);
  }
  debounceTimer = window.setTimeout(() => {
    debounceTimer = null;
    void runFetchNotifications();
  }, 250);
}

export function resetNotificationsStore(): void {
  if (debounceTimer != null) {
    window.clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  rerunQueued = false;
  storeState = {
    notifications: [],
    unreadCount: 0,
    loading: false,
    loadedOnce: false,
    error: null,
  };
  notifyListeners();
}

function formatNotifTime(raw?: string | null): string {
  if (!raw) return "";
  const iso = raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 16);
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 60) return "Just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

interface PopoverPosition {
  top: number;
  left: number;
  width: number;
}

export function NotificationBell({
  authenticated,
  userId,
  variant = "sidebar",
  collapsed = false,
  onNavigateDone,
}: {
  authenticated: boolean;
  userId?: string | null;
  variant?: "sidebar" | "mobile";
  collapsed?: boolean;
  onNavigateDone?: () => void;
}) {
  const { navigate } = useApp();
  const [state, setState] = useState<NotificationStoreState>(storeState);
  const [open, setOpen] = useState(false);
  const [busyAll, setBusyAll] = useState(false);
  const [pos, setPos] = useState<PopoverPosition>({ top: 56, left: 12, width: 360 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listeners.add(setState);
    setState({ ...storeState });
    return () => {
      listeners.delete(setState);
    };
  }, []);

  // Fetch on initial mount, user change, opaque SSE invalidation ping, and window focus
  useEffect(() => {
    if (!authenticated) {
      resetNotificationsStore();
      return;
    }
    requestNotificationsRefresh(true);

    const onSsePing = () => {
      requestNotificationsRefresh(false);
    };
    const onFocusOrVisible = () => {
      if (document.visibilityState === "hidden") return;
      requestNotificationsRefresh(false);
    };

    window.addEventListener(NOTIFICATIONS_REFRESH_EVENT, onSsePing);
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      window.removeEventListener(NOTIFICATIONS_REFRESH_EVENT, onSsePing);
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [authenticated, userId]);

  const computePosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn || typeof window === "undefined") return;
    const rect = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popWidth = Math.min(372, vw - 24);
    const margin = 12;

    let left: number;
    let top: number;
    if (variant === "sidebar" && vw >= 768) {
      // Open cleanly beside the sidebar rail so it never clips inside sidebar overflow
      left = Math.min(vw - popWidth - margin, rect.right + 10);
      top = Math.min(vh - 380, Math.max(margin, rect.top));
    } else {
      left = Math.max(margin, Math.min(vw - popWidth - margin, rect.right - popWidth));
      top = Math.min(vh - 340, rect.bottom + 8);
    }
    setPos({ top: Math.max(margin, top), left: Math.max(margin, left), width: popWidth });
  }, [variant]);

  useEffect(() => {
    if (!open) return;
    computePosition();
    requestNotificationsRefresh(true);

    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onResize = () => computePosition();

    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
    };
  }, [open, computePosition]);

  const markSingleRead = async (notif: InAppNotification) => {
    if (notif.read_at) return;
    const nowIso = new Date().toISOString();
    storeState = {
      ...storeState,
      notifications: storeState.notifications.map((n) => (n.id === notif.id ? { ...n, read_at: nowIso } : n)),
      unreadCount: Math.max(0, storeState.unreadCount - 1),
    };
    notifyListeners();
    try {
      const res = await api<{ unread_count?: number }>("PATCH", `/api/notifications/${notif.id}/read`, {});
      if (typeof res.unread_count === "number") {
        storeState = { ...storeState, unreadCount: res.unread_count };
        notifyListeners();
      }
    } catch {
      requestNotificationsRefresh(true);
    }
  };

  const handleMarkAllRead = async () => {
    if (busyAll || state.unreadCount === 0) return;
    setBusyAll(true);
    const nowIso = new Date().toISOString();
    storeState = {
      ...storeState,
      notifications: storeState.notifications.map((n) => (n.read_at ? n : { ...n, read_at: nowIso })),
      unreadCount: 0,
    };
    notifyListeners();
    try {
      await api("POST", "/api/notifications/read-all", {});
    } catch {
      requestNotificationsRefresh(true);
    } finally {
      setBusyAll(false);
    }
  };

  const handleRowClick = (notif: InAppNotification) => {
    void markSingleRead(notif);
    setOpen(false);
    onNavigateDone?.();
    if (notif.job_id) {
      navigate(`/jobs/${notif.job_id}`);
    } else if (notif.box_code) {
      navigate(`/materials?tab=boxes&box=${encodeURIComponent(notif.box_code)}`);
    } else {
      navigate("/parts-queue");
    }
  };

  // Safeguard #3: Click isolation for inline BO-xxxx Parts Box quick link
  const handleBoxLinkClick = (e: MouseEvent, notif: InAppNotification) => {
    e.stopPropagation();
    e.preventDefault();
    void markSingleRead(notif);
    setOpen(false);
    onNavigateDone?.();
    navigate(`/materials?tab=boxes&box=${encodeURIComponent(notif.box_code)}`);
  };

  if (!authenticated) return null;

  const badgeLabel = state.unreadCount > 99 ? "99+" : String(state.unreadCount);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        class={
          variant === "mobile"
            ? "mobile-topbar-btn relative"
            : `btn-icon relative shrink-0 ${collapsed ? "sidebar-bell-collapsed" : ""}`
        }
        aria-label={
          state.unreadCount > 0 ? `Notifications (${state.unreadCount} unread)` : "Notifications"
        }
        aria-expanded={open}
        aria-haspopup="dialog"
        title={state.unreadCount > 0 ? `${state.unreadCount} unread notification(s)` : "Notifications"}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Bell size={variant === "mobile" ? 18 : 16} />
        {state.unreadCount > 0 && (
          <span
            class="tabular-nums pointer-events-none"
            style={{
              position: "absolute",
              top: variant === "mobile" ? "3px" : "-3px",
              right: variant === "mobile" ? "2px" : "-3px",
              minWidth: "16px",
              height: "16px",
              padding: "0 4px",
              borderRadius: "999px",
              background: "#dc2626",
              color: "#ffffff",
              fontSize: "10px",
              fontWeight: 700,
              lineHeight: "16px",
              textAlign: "center",
            }}
          >
            {badgeLabel}
          </span>
        )}
      </button>

      {/* Safeguard #2: Fixed portal popover at z-50+ so sidebar overflow never clips it */}
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Notifications Inbox"
            class="fixed z-50 flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
            style={{
              top: `${pos.top}px`,
              left: `${pos.left}px`,
              width: `${pos.width}px`,
              maxHeight: "min(460px, calc(100vh - 24px))",
              zIndex: 1200,
            }}
          >
            <div class="flex items-center justify-between gap-2 border-b border-slate-200 px-3.5 py-2.5 dark:border-slate-800">
              <div class="flex items-center gap-2 min-w-0">
                <Bell size={15} class="shrink-0 text-slate-600 dark:text-slate-300" />
                <span class="text-sm font-semibold truncate">Notifications</span>
                {state.unreadCount > 0 && (
                  <span class="text-xs font-medium text-slate-500 tabular-nums dark:text-slate-400">
                    · {state.unreadCount} unread
                  </span>
                )}
              </div>
              <div class="flex items-center gap-1 shrink-0">
                {state.unreadCount > 0 && (
                  <button
                    type="button"
                    disabled={busyAll}
                    onClick={() => void handleMarkAllRead()}
                    class="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white whitespace-nowrap"
                  >
                    <CheckCheck size={13} />
                    Mark all read
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Close notifications"
                  onClick={() => setOpen(false)}
                  class="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div class="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {state.loading && state.notifications.length === 0 ? (
                <div class="flex items-center justify-center gap-2 py-8 text-xs text-slate-500 dark:text-slate-400">
                  <Loader2 size={15} class="animate-spin" />
                  Loading notifications...
                </div>
              ) : state.error && state.notifications.length === 0 ? (
                <div class="px-4 py-6 text-center text-xs text-red-600 dark:text-red-400">{state.error}</div>
              ) : state.notifications.length === 0 ? (
                <div class="px-4 py-8 text-center">
                  <p class="text-sm font-medium text-slate-700 dark:text-slate-200">All caught up</p>
                  <p class="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Part Received alerts for your jobs will appear here.
                  </p>
                </div>
              ) : (
                state.notifications.map((n) => {
                  const isUnread = !n.read_at;
                  return (
                    <div
                      key={n.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => handleRowClick(n)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleRowClick(n);
                        }
                      }}
                      class={`w-full cursor-pointer px-3.5 py-2.5 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/70 ${
                        isUnread ? "bg-slate-50/90 dark:bg-slate-800/40" : ""
                      }`}
                    >
                      <div class="flex items-start justify-between gap-2">
                        <div class="min-w-0 flex-1">
                          <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                            {n.job_identifier && (
                              <span class="font-mono font-semibold text-slate-900 tabular-nums dark:text-white">
                                {n.job_identifier}
                              </span>
                            )}
                            {n.customer_name && (
                              <>
                                <span class="text-slate-400">·</span>
                                <span class="font-medium text-slate-700 truncate dark:text-slate-200">
                                  {n.customer_name}
                                </span>
                              </>
                            )}
                            {isUnread && (
                              <span class="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                                · New
                              </span>
                            )}
                          </div>
                          <p class="mt-0.5 text-xs leading-snug text-slate-600 dark:text-slate-300">
                            {n.message}
                          </p>
                          <div class="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
                            {n.mpn && (
                              <span class="font-mono tabular-nums">MPN {n.mpn}</span>
                            )}
                            {n.box_code && (
                              <button
                                type="button"
                                onClick={(e) => handleBoxLinkClick(e, n)}
                                class="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-700 hover:border-slate-300 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 tabular-nums"
                                title={`Open Parts Box ${n.box_code}`}
                              >
                                <Box size={11} />
                                {n.box_code}
                                <ExternalLink size={10} />
                              </button>
                            )}
                            <span class="ml-auto tabular-nums">{formatNotifTime(n.created_at)}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
