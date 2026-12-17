/**
 * Generic, role-agnostic LIFO Back-Button Bridge (`window.__rikinHandleBack`),
 * browser history layer coordinator, and ref-counted scroll lock.
 *
 * Exclusion guarantee: `/accounting`, `/accounting/*`, and proxied `/assets/*`
 * paths are never rewritten via `history.pushState` / `history.replaceState` / `history.back`.
 */

export type BackHandlerFn = () => boolean;

export interface HistoryLayerOptions {
  id?: string;
  onClose: () => void;
  pushHistory?: boolean;
  lockScroll?: boolean;
  stopMedia?: () => void;
  priorityHandler?: BackHandlerFn;
}

interface RegisteredBackHandler {
  id: number;
  fn: BackHandlerFn;
}

interface RegisteredHistoryLayer {
  id: number;
  token: string;
  label?: string;
  onClose: () => void;
  stopMedia?: () => void;
  pushHistory: boolean;
  depthAssigned: number;
  extraSlots: number;
  closedByPop: boolean;
  superseded: boolean;
  closedHandled: boolean;
}

interface WindowLike {
  __rikinHandleBack?: () => boolean;
  location?: { pathname?: string; href?: string; search?: string; hash?: string };
  history?: {
    state?: unknown;
    pushState?: (data: unknown, unused: string, url?: string | URL | null) => void;
    replaceState?: (data: unknown, unused: string, url?: string | URL | null) => void;
    back?: () => void;
    go?: (delta?: number) => void;
  };
  addEventListener?: (type: string, listener: (ev: Event) => void) => void;
  removeEventListener?: (type: string, listener: (ev: Event) => void) => void;
}

const LAYER_DEPTH_KEY = "__rikinLayerDepth";
const LAYER_TOKEN_KEY = "__rikinLayerToken";
const ROUTE_STATE_KEY = "__rikinRoute";

let nextHandlerId = 1;
let nextLayerId = 1;
let backHandlers: RegisteredBackHandler[] = [];
let activeLayers: RegisteredHistoryLayer[] = [];

let committedLayerDepth = 0;
let pendingUnwindSlots = 0;
let unwindScheduled = false;
let ignoreNextPopstateCount = 0;
let consumingViaBackBridge = false;

let scrollLockCount = 0;
let savedScrollStyles: {
  bodyOverflow: string;
  bodyOverscroll: string;
  htmlOverscroll: string;
} | null = null;

function getWindowObj(): WindowLike | undefined {
  if (typeof globalThis === "undefined") return undefined;
  return (globalThis as unknown as { window?: WindowLike }).window;
}

/**
 * Paths belonging to the embedded Bigcapital accounting workspace or its proxied
 * dynamic asset chunks must never have their history entries manipulated by Rikin.
 */
export function isAccountingExcludedPath(pathname?: string | null): boolean {
  const raw =
    typeof pathname === "string"
      ? pathname
      : (getWindowObj()?.location?.pathname ?? "");
  const clean = raw.split("?")[0].split("#")[0];
  return (
    clean === "/accounting" ||
    clean.startsWith("/accounting/") ||
    clean.startsWith("/assets/") ||
    clean.startsWith("/favicons/") ||
    clean === "/manifest.json"
  );
}

function scheduleHistoryUnwind(): void {
  if (unwindScheduled || pendingUnwindSlots <= 0) return;
  unwindScheduled = true;
  queueMicrotask(() => {
    unwindScheduled = false;
    if (pendingUnwindSlots <= 0) return;
    const w = getWindowObj();
    if (!w?.history || isAccountingExcludedPath(w.location?.pathname)) {
      committedLayerDepth = Math.max(0, committedLayerDepth - pendingUnwindSlots);
      pendingUnwindSlots = 0;
      return;
    }
    const delta = pendingUnwindSlots;
    pendingUnwindSlots = 0;
    committedLayerDepth = Math.max(0, committedLayerDepth - delta);
    ignoreNextPopstateCount += delta;
    if (delta === 1 && typeof w.history.back === "function") {
      w.history.back();
    } else if (typeof w.history.go === "function") {
      w.history.go(-delta);
    } else if (typeof w.history.back === "function") {
      for (let i = 0; i < delta; i++) w.history.back();
    }
  });
}

function buildLayerHistoryState(depth: number, token: string): Record<string, unknown> {
  const w = getWindowObj();
  const base =
    w?.history?.state && typeof w.history.state === "object"
      ? { ...(w.history.state as Record<string, unknown>) }
      : {};
  base[LAYER_DEPTH_KEY] = depth;
  base[LAYER_TOKEN_KEY] = token;
  return base;
}

/**
 * Ref-counted background scroll lock (`overflow: hidden` + `overscroll-behavior: contain`)
 * so nested drawers and modals never unlock scrolling prematurely while another layer remains open.
 */
export function acquireScrollLock(): () => void {
  if (typeof document === "undefined") return () => {};
  if (scrollLockCount === 0) {
    savedScrollStyles = {
      bodyOverflow: document.body.style.overflow || "",
      bodyOverscroll: document.body.style.overscrollBehavior || "",
      htmlOverscroll: document.documentElement.style.overscrollBehavior || "",
    };
    document.body.style.overflow = "hidden";
    document.body.style.overscrollBehavior = "contain";
    document.documentElement.style.overscrollBehavior = "contain";
    document.documentElement.classList.add("rikin-scroll-locked");
    document.body.classList.add("rikin-scroll-locked");
  }
  scrollLockCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    scrollLockCount = Math.max(0, scrollLockCount - 1);
    if (scrollLockCount === 0 && typeof document !== "undefined") {
      document.documentElement.classList.remove("rikin-scroll-locked");
      document.body.classList.remove("rikin-scroll-locked");
      if (savedScrollStyles) {
        document.body.style.overflow = savedScrollStyles.bodyOverflow;
        document.body.style.overscrollBehavior = savedScrollStyles.bodyOverscroll;
        document.documentElement.style.overscrollBehavior = savedScrollStyles.htmlOverscroll;
        savedScrollStyles = null;
      } else {
        document.body.style.overflow = "";
        document.body.style.overscrollBehavior = "";
        document.documentElement.style.overscrollBehavior = "";
      }
    }
  };
}

/**
 * Push a LIFO back-button handler. Returning `true` from `fn` indicates the back event
 * was consumed and stops further handlers from running.
 * Returns an idempotent unregister function.
 */
export function pushBackHandler(fn: BackHandlerFn): () => void {
  const id = nextHandlerId++;
  backHandlers.push({ id, fn });
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    backHandlers = backHandlers.filter((entry) => entry.id !== id);
  };
}

/**
 * Invoke registered back handlers from newest (top of stack) to oldest.
 * Returns `true` if any handler consumed Back, or `false` when already at root.
 */
export function handleRikinBack(): boolean {
  consumingViaBackBridge = true;
  try {
    for (let i = backHandlers.length - 1; i >= 0; i--) {
      const handler = backHandlers[i];
      if (!handler) continue;
      let consumed = false;
      try {
        consumed = Boolean(handler.fn());
      } catch {
        consumed = false;
      }
      if (consumed) return true;
    }
    return false;
  } finally {
    consumingViaBackBridge = false;
  }
}

export function isConsumingBackBridge(): boolean {
  return consumingViaBackBridge;
}

/**
 * Register a mounted UI layer (modal, drawer, lightbox, scanner, sheet) with the
 * LIFO back stack, browser history tagger, and ref-counted scroll lock.
 */
export function registerHistoryLayer(options: HistoryLayerOptions): () => void {
  const id = nextLayerId++;
  const token = `${options.id || "layer"}-${id}`;
  const wantHistory = options.pushHistory !== false && !isAccountingExcludedPath();
  const w = getWindowObj();

  const layer: RegisteredHistoryLayer = {
    id,
    token,
    label: options.id,
    onClose: options.onClose,
    stopMedia: options.stopMedia,
    pushHistory: Boolean(wantHistory && w?.history?.pushState),
    depthAssigned: committedLayerDepth,
    extraSlots: 0,
    closedByPop: false,
    superseded: false,
    closedHandled: false,
  };

  if (layer.pushHistory && w?.history) {
    const currentUrl = w.location?.href || w.location?.pathname || "/";
    if (pendingUnwindSlots > 0) {
      // Transitioning directly from a closing layer into a new layer (e.g., Status Picker -> Confirm Complete):
      // reuse the closing history entry via replaceState instead of calling async history.back().
      pendingUnwindSlots -= 1;
      layer.depthAssigned = committedLayerDepth;
      w.history.replaceState?.(
        buildLayerHistoryState(layer.depthAssigned, layer.token),
        "",
        currentUrl,
      );
    } else {
      committedLayerDepth += 1;
      layer.depthAssigned = committedLayerDepth;
      w.history.pushState?.(
        buildLayerHistoryState(layer.depthAssigned, layer.token),
        "",
        currentUrl,
      );
    }
  }

  activeLayers.push(layer);

  const releaseScroll = options.lockScroll !== false ? acquireScrollLock() : () => {};
  const unregisterBack = pushBackHandler(
    options.priorityHandler ||
      (() => {
        if (layer.closedHandled) return false;
        layer.closedHandled = true;
        layer.stopMedia?.();
        layer.onClose();
        return true;
      }),
  );

  let cleanedUp = false;
  return () => {
    if (cleanedUp) return;
    cleanedUp = true;
    unregisterBack();
    releaseScroll();
    activeLayers = activeLayers.filter((entry) => entry.id !== layer.id);
    if (layer.pushHistory && !layer.closedByPop && !layer.superseded) {
      const above = activeLayers.find(
        (entry) => entry.id > layer.id && entry.pushHistory && !entry.superseded,
      );
      if (above) {
        above.extraSlots += 1 + layer.extraSlots;
      } else {
        pendingUnwindSlots += 1 + layer.extraSlots;
        scheduleHistoryUnwind();
      }
    }
  };
}

/**
 * Coordinate SPA route navigation (`navigate` / `replace`) when UI layers are open or
 * closing in the same tick. Ensures closing modals NEVER fire an async `history.back()`
 * that pops the newly navigated route, and avoids leaving orphaned modal history entries.
 */
export function prepareHistoryForNavigation(
  mode: "push" | "replace",
  to: string,
): { method: "pushState" | "replaceState"; state: Record<string, unknown> } | null {
  if (isAccountingExcludedPath(to)) {
    // Entering or navigating inside excluded accounting paths: mark any pending layers superseded
    // so they won't trigger a stray history.back() after leaving.
    for (const layer of activeLayers) {
      if (layer.pushHistory) layer.superseded = true;
    }
    pendingUnwindSlots = 0;
    committedLayerDepth = 0;
    return null;
  }

  // If navigating while currently inside an excluded path other than transitioning out intentionally,
  // still mark active layers cleanly.
  const hasClosingOrOpenLayers =
    pendingUnwindSlots > 0 ||
    committedLayerDepth > 0 ||
    activeLayers.some((layer) => layer.pushHistory && !layer.superseded);

  if (hasClosingOrOpenLayers) {
    for (const layer of activeLayers) {
      if (layer.pushHistory) layer.superseded = true;
    }
    pendingUnwindSlots = 0;
    committedLayerDepth = 0;
    return {
      method: "replaceState",
      state: { [ROUTE_STATE_KEY]: to },
    };
  }

  return {
    method: mode === "replace" ? "replaceState" : "pushState",
    state: { [ROUTE_STATE_KEY]: to },
  };
}

/**
 * Synchronize topmost history-tagged UI layers on browser `popstate`.
 * Returns whether the popstate was consumed by closing a UI layer (in which case the router
 * does not need to navigate) or should be ignored (accounting/self-unwind).
 */
export function handleLayerPopState(): {
  consumedByLayer: boolean;
  ignoreRouteChange: boolean;
} {
  const w = getWindowObj();
  if (ignoreNextPopstateCount > 0) {
    ignoreNextPopstateCount -= 1;
    return { consumedByLayer: false, ignoreRouteChange: true };
  }

  if (isAccountingExcludedPath(w?.location?.pathname) && committedLayerDepth === 0) {
    return { consumedByLayer: false, ignoreRouteChange: true };
  }

  const stateObj =
    w?.history?.state && typeof w.history.state === "object"
      ? (w.history.state as Record<string, unknown>)
      : null;
  const stateDepth = Number(stateObj?.[LAYER_DEPTH_KEY] ?? 0);
  const safeDepth = Number.isFinite(stateDepth) && stateDepth >= 0 ? stateDepth : 0;

  let closedAny = false;
  let extraDebtToUnwind = 0;
  while (activeLayers.length > 0) {
    const top = activeLayers[activeLayers.length - 1];
    if (!top.pushHistory || top.superseded || top.depthAssigned <= safeDepth) {
      break;
    }
    top.closedByPop = true;
    top.closedHandled = true;
    extraDebtToUnwind += top.extraSlots;
    activeLayers.pop();
    top.stopMedia?.();
    top.onClose();
    closedAny = true;
  }

  committedLayerDepth = safeDepth;
  if (extraDebtToUnwind > 0) {
    pendingUnwindSlots += extraDebtToUnwind;
    scheduleHistoryUnwind();
  }
  if (closedAny) {
    return { consumedByLayer: true, ignoreRouteChange: true };
  }
  return { consumedByLayer: false, ignoreRouteChange: false };
}

/**
 * Attach `window.__rikinHandleBack` and return the bridge function.
 */
export function installBackNavigationBridge(): () => boolean {
  const w = getWindowObj();
  if (w) {
    w.__rikinHandleBack = handleRikinBack;
  }
  return handleRikinBack;
}

/**
 * Reset internal state (for automated tests).
 */
export function __resetBackNavigationForTests(): void {
  backHandlers = [];
  activeLayers = [];
  committedLayerDepth = 0;
  pendingUnwindSlots = 0;
  unwindScheduled = false;
  ignoreNextPopstateCount = 0;
  consumingViaBackBridge = false;
  if (scrollLockCount > 0 && typeof document !== "undefined") {
    document.documentElement.classList.remove("rikin-scroll-locked");
    document.body.classList.remove("rikin-scroll-locked");
    document.body.style.overflow = "";
    document.body.style.overscrollBehavior = "";
    document.documentElement.style.overscrollBehavior = "";
  }
  scrollLockCount = 0;
  savedScrollStyles = null;
}

export function __getBackNavigationDebugState() {
  return {
    backHandlerCount: backHandlers.length,
    activeLayerCount: activeLayers.length,
    committedLayerDepth,
    pendingUnwindSlots,
    scrollLockCount,
  };
}

// Auto-install in browser environments
if (typeof window !== "undefined") {
  installBackNavigationBridge();
}
