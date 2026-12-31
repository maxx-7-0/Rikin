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
            ? "mobile-topbar-btn notif-trigger"
            : `btn-icon notif-trigger${collapsed ? " sidebar-bell-collapsed" : ""}`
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
            class={`notif-badge tabular-nums${variant === "mobile" ? " is-mobile" : ""}`}
          >
            {badgeLabel}
          </span>
        )}
      </button>

      {/* Fixed portal popover stacked above Leaflet controls via --z-header-dropdown */}
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Notifications Inbox"
            class="notif-popover"
            style={{
              top: `${pos.top}px`,
              left: `${pos.left}px`,
              width: `${pos.width}px`,
              zIndex: "var(--z-header-dropdown)",
            }}
          >
            <div class="notif-popover-head">
              <div class="notif-popover-title-wrap">
                <Bell size={15} class="notif-popover-icon" />
                <span class="notif-popover-title">Notifications</span>
                {state.unreadCount > 0 && (
                  <span class="notif-popover-unread-count tabular-nums">
                    · {state.unreadCount} unread
                  </span>
                )}
              </div>
              <div class="notif-popover-actions">
                {state.unreadCount > 0 && (
                  <button
                    type="button"
                    disabled={busyAll}
                    onClick={() => void handleMarkAllRead()}
                    class="notif-mark-all-btn"
                  >
                    <CheckCheck size={13} />
                    Mark all read
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Close notifications"
                  onClick={() => setOpen(false)}
                  class="notif-close-btn"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div class="notif-popover-body">
              {state.loading && state.notifications.length === 0 ? (
                <div class="notif-state-loading">
                  <Loader2 size={15} class="spin" />
                  Loading notifications...
                </div>
              ) : state.error && state.notifications.length === 0 ? (
                <div class="notif-state-error">{state.error}</div>
              ) : state.notifications.length === 0 ? (
                <div class="notif-state-empty">
                  <p class="notif-state-empty-title">All caught up</p>
                  <p class="notif-state-empty-sub">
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
                      class={`notif-item${isUnread ? " is-unread" : ""}`}
                    >
                      <div class="notif-item-row">
                        <div class="notif-item-main">
                          <div class="notif-item-head">
                            {n.job_identifier && (
                              <span class="notif-item-job tabular-nums">
                                {n.job_identifier}
                              </span>
                            )}
                            {n.customer_name && (
                              <>
                                <span class="notif-item-dot">·</span>
                                <span class="notif-item-customer">
                                  {n.customer_name}
                                </span>
                              </>
                            )}
                            {isUnread && (
                              <span class="notif-new-badge">
                                · New
                              </span>
                            )}
                          </div>
                          <p class="notif-item-msg">
                            {n.message}
                          </p>
                          <div class="notif-item-meta">
                            {n.mpn && (
                              <span class="mono-num tabular-nums">MPN {n.mpn}</span>
                            )}
                            {n.box_code && (
                              <button
                                type="button"
                                onClick={(e) => handleBoxLinkClick(e, n)}
                                class="notif-box-chip tabular-nums"
                                title={`Open Parts Box ${n.box_code}`}
                              >
                                <Box size={11} />
                                {n.box_code}
                                <ExternalLink size={10} />
                              </button>
                            )}
                            <span class="notif-item-time tabular-nums">{formatNotifTime(n.created_at)}</span>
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
