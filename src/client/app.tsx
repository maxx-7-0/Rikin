import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { AppContext } from "./context";
import { useAppState } from "./hooks/use-app";
import { useConnectivity } from "./hooks/use-connectivity";
import { useRouter } from "./hooks/use-router";
import { useBackLayer } from "./hooks/use-back-layer";
import { useRealtimeSync } from "./hooks/use-realtime-sync";
import { TechLocationContext, useTechLocationTracker } from "./hooks/use-tech-location-tracker";
import {
  canCompleteSyncFirstLogout,
  evaluateLogoutQueueAction,
  getPendingOutboxCount,
  listOfflineMutations,
  purgeCostReadCachesOnly,
  shouldRedirectToScheduleOffline,
  syncOfflineStoragePolicy,
  wipeOfflineWorkspaceOnSignOut,
} from "./offline";
import {
  ADMIN_UNLOCKED_UNTIL_EVENT,
  AUTH_EXPIRED_EVENT,
  api,
  isAdminPinLockEpochCurrent,
  markAdminPinLocked,
  setAuthToken,
} from "./api";
import { clearCachedSession, loadCachedSession, saveCachedSession } from "./offline-auth";
import { resetNativeTerminalSafely } from "./lib/rikin-terminal-bridge";
import { getDefaultLandingRoute } from "../shared/permissions";
import { NeedsReviewDrawer } from "./components/needs-review-drawer";
import { PortalModal } from "./components/portal-modal";
import { Sidebar } from "./components/sidebar";
import { Dashboard } from "./components/dashboard";
import { DispatchBoard } from "./components/dispatch-board";
import { FieldHud } from "./components/field-hud";
import { TimesheetsView } from "./components/timesheets-view";
import { SettingsView } from "./components/settings-view";
import { UsersRolesView } from "./components/users-roles-view";
import { AuditLogPage } from "./components/audit-log-page";
import { resolveSettingsRoute } from "./settings-nav";
import { ScheduleView } from "./components/schedule-view";
import { JobList } from "./components/job-list";
import { JobDetail } from "./components/job-detail";
import { CustomerList } from "./components/customer-list";
import { CustomerDetail } from "./components/customer-detail";
import { TechnicianList } from "./components/technician-list";
import { MaterialList } from "./components/material-list";
import { InvoiceList } from "./components/invoice-list";
import { InvoiceDetail } from "./components/invoice-detail";
import { AssetDetail } from "./components/asset-detail";
import { BarcodeScannerModal } from "./components/barcode-scanner-modal";
import { ErrorBanner } from "./components/error-banner";
import { OfflineBanner } from "./components/offline-banner";
import { PricebookView } from "./components/pricebook-view";
import { QuotesView } from "./components/quotes-view";
import { CustomerPortalView } from "./components/customer-portal";
import { PublicRateView } from "./components/public-rate-view";
import { PublicPaymentCompleteView } from "./components/public-payment-complete";
import { PartsQueueView } from "./components/parts-queue-view";
import { RecurringView } from "./components/recurring-view";
import { RapidIntakeDrawer } from "./components/rapid-intake-drawer";
import { AnalyticsView } from "./components/analytics-view";
import { AccountingView } from "./components/accounting-view";
import { LoginView } from "./components/login-view";
import { ForcePasswordChangeView } from "./components/force-password-change-view";
import { AdminPinModal } from "./components/admin-pin-modal";
import { GlobalSearchModal } from "./components/global-search-modal";
import { MessagesInboxView } from "./components/messages-inbox-view";
import { GMP_QUOTA_EVENT } from "./maps/google-loader";
import { BrandLogo } from "./components/brand-logo";
import { AndroidAppModal } from "./components/android-app-modal";
import { NativeUpdateBanner } from "./components/native-update-banner";
import { NotificationBell } from "./components/notification-bell";
import { MatchConfirmSheet } from "./components/match-confirm-sheet";
import { MOBILE_APK_UPDATED_EVENT } from "./components/mobile-app-settings-tab";
import { syncDocumentBranding } from "./branding";
import { loadDisplayPreferences, subscribeDisplayPreferences } from "./preferences";
import { Menu, Search, ShieldAlert, Zap } from "lucide-preact";
import type { AuthStatusState, MobileAppVersionInfo, PartUnit, StaffSessionUser, StockLocation } from "./types";

const INITIAL_AUTH: AuthStatusState = {
  rbacEnabled: true,
  envAdminConfigured: false,
  needsAdminSetup: false,
  authenticated: false,
  adminUnlocked: false,
  adminUnlockedUntil: null,
  sessionExpiresAt: null,
  user: null,
};

export function App() {
  const isAgent = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return params.has("agent") || params.get("mode") === "agent";
  }, []);

  useEffect(() => {
    if (isAgent) {
      document.documentElement.setAttribute("data-agent", "");
    }
  }, [isAgent]);

  const { view, id, navigate: rawNavigate, replace } = useRouter();
  const userNavigatedRef = useRef(false);
  const navigate = useCallback((to: string) => {
    userNavigatedRef.current = true;
    rawNavigate(to);
  }, [rawNavigate]);
  const { readOnly, isOffline, syncNow } = useConnectivity();
  const [detailError, setDetailError] = useState<string | null>(null);
  const [showGlobalScanner, setShowGlobalScanner] = useState(false);
  const [scannedInTransitUnit, setScannedInTransitUnit] = useState<PartUnit | null>(null);
  const [globalLocations, setGlobalLocations] = useState<StockLocation[]>([]);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [showRapidIntake, setShowRapidIntake] = useState(false);
  const [showAdminPinModal, setShowAdminPinModal] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [authStatus, setAuthStatus] = useState<AuthStatusState>(INITIAL_AUTH);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);
  const [mobileAppVersion, setMobileAppVersion] = useState<MobileAppVersionInfo | null>(null);
  const [showAndroidAppModal, setShowAndroidAppModal] = useState(false);
  const [logoutOutboxPromptCount, setLogoutOutboxPromptCount] = useState<number>(0);
  const [logoutSyncError, setLogoutSyncError] = useState<string | null>(null);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const prevSessionRef = useRef<{ userId: string | null; canViewCost: boolean }>({
    userId: null,
    canViewCost: false,
  });

  const openAdminPinModal = useCallback(() => setShowAdminPinModal(true), []);
  const openAuthModal = useCallback(() => {
    if (authStatus.user?.isSystemAdmin) {
      setShowAdminPinModal(true);
    } else {
      navigate("/login");
    }
  }, [authStatus.user?.isSystemAdmin, navigate]);

  const openGlobalMatchConfirm = useCallback(async (unit: PartUnit) => {
    if (globalLocations.length === 0) {
      try {
        const res = await api<{ locations: StockLocation[] }>("GET", "/api/inventory/locations");
        setGlobalLocations(res.locations || []);
      } catch {
        setGlobalLocations([]);
      }
    }
    setScannedInTransitUnit(unit);
  }, [globalLocations.length]);

  const appState = useAppState(isAgent, navigate, authStatus, openAuthModal, openAdminPinModal);

  const mustChangePassword = Boolean(!isAgent && authStatus.authenticated && authStatus.user?.mustChangePassword);
  const isPublicAuthRoute = view === "login" || view === "reset-password";

  // Real-time SSE sync + catch-up + 60s disconnected fallback poll
  useRealtimeSync({
    enabled: Boolean(
      (isAgent || (authStatus.authenticated && !mustChangePassword)) &&
        view !== "portal" &&
        view !== "rate" &&
        !isPublicAuthRoute,
    ),
    onRefreshTickets: appState.refreshJobs,
    onRefreshInventory: appState.refreshMaterials,
    onRefreshTechnicians: appState.refreshTechnicians,
    onFullResync: () => appState.refreshAll().then(() => undefined),
    onTriggerOutboxFlush: appState.flushOutbox,
  });

  // Policy-driven app-wide GPS tracking for authenticated technicians
  const gpsTrackingMode = appState.workspace?.field_gps_tracking_mode || "clocked_in_only";
  const [alwaysOnGpsConsented, setAlwaysOnGpsConsented] = useState<boolean>(() => {
    try {
      return localStorage.getItem("rikin_gps_always_on_consent_v1") === "1";
    } catch {
      return false;
    }
  });
  const appTrackedTechId =
    authStatus.authenticated && !mustChangePassword && view !== "portal" && view !== "rate" && !isPublicAuthRoute
      ? authStatus.user?.technicianId || null
      : null;
  const techHasEnRouteJob = Boolean(
    appTrackedTechId &&
      (appState.jobs.some((j) => j.technician_id === appTrackedTechId && j.status === "en_route") ||
        appState.scheduleJobs.some((j) => j.technician_id === appTrackedTechId && j.status === "en_route")),
  );
  const gpsPolicyAllowsTracking =
    gpsTrackingMode === "off"
      ? false
      : gpsTrackingMode === "en_route_only"
        ? techHasEnRouteJob
        : gpsTrackingMode === "always_on"
          ? alwaysOnGpsConsented
          : true;
  const showAlwaysOnGpsDisclosure = Boolean(
    appTrackedTechId && gpsTrackingMode === "always_on" && !alwaysOnGpsConsented,
  );
  const globalGpsTracker = useTechLocationTracker({
    enabled: Boolean(appTrackedTechId && gpsPolicyAllowsTracking),
    technicianId: appTrackedTechId,
    isOnline: !isOffline,
  });

  // Safe cost read-cache purge on user switch or action.view_part_cost permission downgrade
  useEffect(() => {
    const nextUserId = authStatus.user?.userId || null;
    const nextCanViewCost = Boolean(
      authStatus.user?.isSystemAdmin ||
        authStatus.user?.effectivePermissions?.["action.view_part_cost"] === true,
    );
    const prev = prevSessionRef.current;
    const switchedUser = Boolean(prev.userId && nextUserId && prev.userId !== nextUserId);
    const downgradedCostPerm = prev.canViewCost && !nextCanViewCost;
    if (switchedUser || downgradedCostPerm) {
      void purgeCostReadCachesOnly();
    }
    prevSessionRef.current = { userId: nextUserId, canViewCost: nextCanViewCost };
  }, [authStatus.user]);

  // Sync dynamic browser title, favicon, Apple Touch icon, PWA manifest, and brand accent color
  useEffect(() => {
    const sync = () => syncDocumentBranding({ workspace: appState.workspace, view });
    sync();
    return subscribeDisplayPreferences(() => sync());
  }, [appState.workspace, view]);

  const roleDefaultOffline = Boolean(
    authStatus.user?.defaultOfflineStorage ??
      authStatus.user?.default_offline_storage ??
      authStatus.defaultOfflineStorage ??
      authStatus.default_offline_storage,
  );

  // Sync effective offline storage policy (role default vs per-device override) and request persistence when active
  useEffect(() => {
    if (!authStatus.authenticated || !authStatus.user) return;
    void syncOfflineStoragePolicy(roleDefaultOffline);
  }, [authStatus.authenticated, authStatus.user?.userId, roleDefaultOffline]);

  const forceSignOutToLogin = useCallback(
    async (notice?: string, options?: { wipeAllOfflineData?: boolean }) => {
      await resetNativeTerminalSafely();
      if (options?.wipeAllOfflineData) {
        await wipeOfflineWorkspaceOnSignOut();
      } else {
        await purgeCostReadCachesOnly();
      }
      await clearCachedSession();
      setAuthToken(null);
      setAuthStatus(INITIAL_AUTH);
      setShowAdminPinModal(false);
      if (notice) setLoginNotice(notice);
      if (window.location.pathname !== "/login") {
        replace("/login");
      }
    },
    [replace],
  );

  const refreshAuthStatus = useCallback(
    async (opts?: { allowOfflineCache?: boolean; redirectIfUnauth?: boolean }) => {
      try {
        const res = await api<AuthStatusState>("GET", "/api/auth/me");
        if (res.authenticated && res.user) {
          if (res.user.mustChangePassword) {
            await clearCachedSession();
          } else {
            await saveCachedSession(res.user);
          }
          setAuthStatus({
            ...res,
            offlineCached: false,
            adminUnlocked: res.adminUnlocked ?? res.user.adminUnlocked,
            adminUnlockedUntil: res.adminUnlockedUntil ?? res.user.adminUnlockedUntil,
            sessionExpiresAt: res.sessionExpiresAt ?? res.user.sessionExpiresAt,
          });
          setLoginNotice(null);
          if (window.location.pathname === "/login") {
            const target =
              res.landingRoute ||
              getDefaultLandingRoute(res.user.effectivePermissions, res.user.roleName);
            replace(target);
          }
          return true;
        }
        await clearCachedSession();
        setAuthToken(null);
        setAuthStatus({ ...INITIAL_AUTH, envAdminConfigured: res.envAdminConfigured });
        if (
          opts?.redirectIfUnauth &&
          !isAgent &&
          view !== "portal" &&
          view !== "rate" &&
          view !== "reset-password"
        ) {
          if (window.location.pathname !== "/login") {
            replace("/login");
          }
        }
        return false;
      } catch {
        // Network error / offline: allow PWA boot from valid IndexedDB cached session
        if (opts?.allowOfflineCache) {
          const cached = await loadCachedSession();
          if (cached) {
            setAuthStatus({
              rbacEnabled: true,
              envAdminConfigured: false,
              needsAdminSetup: false,
              authenticated: true,
              offlineCached: true,
              adminUnlocked: false,
              adminUnlockedUntil: null,
              sessionExpiresAt: cached.sessionExpiresAt,
              user: cached,
            });
            return true;
          }
        }
        if (
          opts?.redirectIfUnauth &&
          !isAgent &&
          view !== "portal" &&
          view !== "rate" &&
          view !== "reset-password"
        ) {
          setAuthStatus(INITIAL_AUTH);
          if (window.location.pathname !== "/login") {
            replace("/login");
          }
        }
        return false;
      }
    },
    [isAgent, view, replace],
  );

  // Initial auth bootstrap (with offline IndexedDB continuity)
  useEffect(() => {
    if (isAgent || view === "portal" || view === "rate") {
      setAuthReady(true);
      return;
    }
    let cancelled = false;
    void refreshAuthStatus({ allowOfflineCache: true, redirectIfUnauth: true }).finally(() => {
      if (!cancelled) setAuthReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [isAgent]); // eslint-disable-line react-hooks/exhaustive-deps

  // Silent session revalidation when device reconnects online
  useEffect(() => {
    if (isAgent || view === "portal" || view === "rate") return;
    const onOnline = async () => {
      try {
        const res = await api<AuthStatusState>("GET", "/api/auth/me");
        if (res.authenticated && res.user) {
          if (res.user.mustChangePassword) {
            await clearCachedSession();
          } else {
            await saveCachedSession(res.user);
          }
          setAuthStatus({
            ...res,
            offlineCached: false,
            adminUnlocked: res.adminUnlocked ?? res.user.adminUnlocked,
            adminUnlockedUntil: res.adminUnlockedUntil ?? res.user.adminUnlockedUntil,
            sessionExpiresAt: res.sessionExpiresAt ?? res.user.sessionExpiresAt,
          });
        } else {
          await forceSignOutToLogin("Your session expired or was revoked. Please sign in again.");
        }
      } catch {
        // Still unreachable
      }
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [isAgent, view, forceSignOutToLogin]);

  // Listen for global 401 session-expired events from API or offline outbox sync
  useEffect(() => {
    if (isAgent || view === "portal" || view === "rate") return;
    const onExpired = () => {
      void forceSignOutToLogin("Your session expired or was signed out. Please sign in again.");
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, [isAgent, view, forceSignOutToLogin]);

  // Keep Admin Step-Up PIN expiration synced from X-Admin-Unlocked-Until header with lock-race guard
  useEffect(() => {
    if (isAgent || view === "portal" || view === "rate") return;
    const onRefreshed = (ev: Event) => {
      const detail = (ev as CustomEvent<{ adminUnlockedUntil?: string; lockEpoch?: number }>).detail;
      const refreshedUntil = detail?.adminUnlockedUntil;
      if (!refreshedUntil) return;
      if (typeof detail.lockEpoch === "number" && !isAdminPinLockEpochCurrent(detail.lockEpoch)) {
        return;
      }
      setAuthStatus((prev) => {
        if (!prev.authenticated || !prev.user?.isSystemAdmin) return prev;
        return {
          ...prev,
          adminUnlocked: true,
          adminUnlockedUntil: refreshedUntil,
          expires_at: refreshedUntil,
          user: prev.user
            ? { ...prev.user, adminUnlocked: true, adminUnlockedUntil: refreshedUntil }
            : prev.user,
        };
      });
    };
    window.addEventListener(ADMIN_UNLOCKED_UNTIL_EVENT, onRefreshed);
    return () => window.removeEventListener(ADMIN_UNLOCKED_UNTIL_EVENT, onRefreshed);
  }, [isAgent, view]);

  const canRapidIntake = isAgent || appState.hasPermission("action.jobs.create_edit");
  const [shortcutsEnabled, setShortcutsEnabled] = useState<boolean>(
    () => loadDisplayPreferences().keyboardShortcutsEnabled,
  );

  useEffect(() => {
    return subscribeDisplayPreferences((prefs) => {
      setShortcutsEnabled(prefs.keyboardShortcutsEnabled);
    });
  }, []);

  // Global `Cmd/Ctrl + K` search & `Alt + Shift + N` quick intake shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (view === "portal" || view === "rate" || view === "login" || (!isAgent && !authStatus.authenticated)) return;
      if (e.key === "Escape" && mobileNavOpen) {
        setMobileNavOpen(false);
        return;
      }
      if (!shortcutsEnabled) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.code === "KeyK" || e.key.toLowerCase() === "k")) {
        e.preventDefault();
        setShowGlobalSearch((prev) => !prev);
        return;
      }
      if (e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && (e.code === "KeyN" || e.key.toLowerCase() === "n")) {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
        ) {
          return;
        }
        if (!canRapidIntake) return;
        e.preventDefault();
        setShowRapidIntake(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [view, isAgent, authStatus.authenticated, canRapidIntake, mobileNavOpen, shortcutsEnabled]);

  useBackLayer({
    open: mobileNavOpen,
    id: "mobile-nav-drawer",
    closeOnEscape: false,
    onClose: () => setMobileNavOpen(false),
  });

  // Close mobile drawer automatically on route change
  useEffect(() => {
    setMobileNavOpen(false);
  }, [view, id]);

  // Listen for Google Maps Platform Demo Key quota exceeded events
  useEffect(() => {
    const onQuota = () => setGmpQuotaExceeded(true);
    window.addEventListener(GMP_QUOTA_EVENT, onQuota);
    return () => window.removeEventListener(GMP_QUOTA_EVENT, onQuota);
  }, []);

  // Poll /api/public/app-version on launch, visibility resume, and Admin APK upload/delete events
  useEffect(() => {
    if (view === "portal" || view === "rate") return;
    let cancelled = false;
    const fetchVersion = async () => {
      try {
        const res = await fetch("/api/public/app-version", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as MobileAppVersionInfo;
        if (!cancelled) setMobileAppVersion(data);
      } catch {
        // Ignore transient offline/network errors
      }
    };
    void fetchVersion();

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void fetchVersion();
      }
    };
    const onApkUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<MobileAppVersionInfo | undefined>).detail;
      if (detail) {
        setMobileAppVersion(detail);
      } else {
        void fetchVersion();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener(MOBILE_APK_UPDATED_EVENT, onApkUpdated);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener(MOBILE_APK_UPDATED_EVENT, onApkUpdated);
    };
  }, [view]);

  // If the app booted on `/` while offline, land on the cached Schedule view
  useEffect(() => {
    if (
      view !== "portal" &&
      view !== "rate" &&
      view !== "login" &&
      (isAgent || authStatus.authenticated) &&
      !appState.loading &&
      !appState.liveDataLoaded &&
      readOnly &&
      !userNavigatedRef.current &&
      shouldRedirectToScheduleOffline(window.location.pathname, true)
    ) {
      replace("/schedule");
    }
  }, [view, isAgent, authStatus.authenticated, appState.loading, appState.liveDataLoaded, readOnly, replace]);

  // Load detail when URL has an ID
  useEffect(() => {
    if (!isAgent && (!authStatus.authenticated || mustChangePassword)) return;
    setDetailError(null);
    if (view === "jobs" && id) {
      appState.selectJob(id).catch((err) => setDetailError((err as Error).message));
    } else if (view === "customers" && id) {
      appState.selectCustomer(id).catch((err) => setDetailError((err as Error).message));
    } else if (view === "invoices" && id) {
      appState.selectInvoice(id).catch((err) => setDetailError((err as Error).message));
    }
  }, [view, id, isAgent, authStatus.authenticated, mustChangePassword]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleLoginSuccess = async (payload: {
    user: StaffSessionUser;
    landingRoute?: string;
  }) => {
    const resolvedLanding =
      payload.landingRoute ||
      getDefaultLandingRoute(payload.user.effectivePermissions, payload.user.roleName);
    setLoginNotice(null);
    setAuthStatus({
      rbacEnabled: true,
      envAdminConfigured: authStatus.envAdminConfigured,
      needsAdminSetup: false,
      authenticated: true,
      offlineCached: false,
      adminUnlocked: payload.user.adminUnlocked,
      adminUnlockedUntil: payload.user.adminUnlockedUntil,
      sessionExpiresAt: payload.user.sessionExpiresAt,
      landingRoute: resolvedLanding,
      user: payload.user,
    });
    replace(resolvedLanding || "/");
  };

  const executeLogout = async () => {
    setLogoutBusy(true);
    try {
      try {
        await api("POST", "/api/auth/logout", {});
      } catch {
        // Ignore network errors on sign out
      }
      setLogoutOutboxPromptCount(0);
      setLogoutSyncError(null);
      await forceSignOutToLogin(undefined, { wipeAllOfflineData: true });
    } finally {
      setLogoutBusy(false);
    }
  };

  const handleSyncFirstThenLogout = async () => {
    setLogoutSyncError(null);
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      const remaining = await getPendingOutboxCount();
      setLogoutOutboxPromptCount(Math.max(remaining, logoutOutboxPromptCount));
      setLogoutSyncError(
        "You are currently offline. Reconnect to sync queued changes, or choose Discard & Sign Out.",
      );
      return;
    }
    setLogoutBusy(true);
    try {
      const res = await syncNow();
      const remainingItems = await listOfflineMutations();
      const remainingPending = remainingItems.filter((m) => m.status === "pending").length;
      const failedCount = remainingItems.filter((m) => m.status === "failed").length;
      const conflictCount = remainingItems.filter((m) => m.status === "conflict").length;
      const totalRemaining = remainingItems.length;

      setLogoutOutboxPromptCount(totalRemaining);

      const safeToProceed = canCompleteSyncFirstLogout({
        isOnline: typeof navigator === "undefined" ? true : navigator.onLine,
        authFailed: res?.authFailed,
        remainingPending,
        failedCount,
        conflictCount,
      });
      if (!safeToProceed) {
        const parts: string[] = [];
        if (res?.authFailed) parts.push("session expired during sync");
        if (failedCount > 0) parts.push(`${failedCount} failed`);
        if (conflictCount > 0) parts.push(`${conflictCount} status/field conflict${conflictCount === 1 ? "" : "s"}`);
        if (remainingPending > 0) parts.push(`${remainingPending} still pending`);
        const summary = parts.length > 0 ? parts.join(", ") : "some items could not be uploaded";
        setLogoutSyncError(
          `Sign-out paused so local work is not lost (${summary}). Resolve items or choose Discard & Sign Out.`,
        );
        return;
      }

      // Queue is 100% clean — proceed with full sign-out & wipe
      try {
        await api("POST", "/api/auth/logout", {});
      } catch {
        // Ignore network errors on sign out
      }
      setLogoutOutboxPromptCount(0);
      setLogoutSyncError(null);
      await forceSignOutToLogin(undefined, { wipeAllOfflineData: true });
    } finally {
      setLogoutBusy(false);
    }
  };

  const handleLogout = async () => {
    setLogoutSyncError(null);
    const pendingCount = await getPendingOutboxCount();
    if (evaluateLogoutQueueAction(pendingCount) === "confirm_modal") {
      setLogoutOutboxPromptCount(pendingCount);
      return;
    }
    await executeLogout();
  };

  const handleLockAdminPin = async () => {
    markAdminPinLocked();
    setAuthStatus((prev) => ({
      ...prev,
      adminUnlocked: false,
      adminUnlockedUntil: null,
      expires_at: null,
      user: prev.user ? { ...prev.user, adminUnlocked: false, adminUnlockedUntil: null } : prev.user,
    }));
    try {
      await api("POST", "/api/auth/lock-admin-pin", {});
    } catch {
      // Ignore error
    }
    await refreshAuthStatus();
  };

  // Zero-Login Standalone Customer Portal (/portal/:token), Rating (/rate/:token) & QR Payment Complete (/payment-complete)
  if (view === "portal" && id) {
    return <CustomerPortalView token={id} />;
  }
  if (view === "rate" && id) {
    return <PublicRateView token={id} />;
  }
  if (view === "payment-complete") {
    return <PublicPaymentCompleteView />;
  }

  // Full-screen company Login / Password Reset / Forced Password Change Views (unless in ?agent mode)
  if (!isAgent) {
    if (view === "reset-password") {
      const resetToken =
        typeof window !== "undefined"
          ? new URLSearchParams(window.location.search).get("token") || ""
          : "";
      return (
        <LoginView
          companyName={appState.workspace.company_name || "Rikin"}
          branding={appState.workspace}
          notice={loginNotice}
          initialMode="reset"
          initialResetToken={resetToken}
          onClearResetRoute={() => replace("/login")}
          onSuccess={(payload) => void handleLoginSuccess(payload)}
        />
      );
    }
    if (!authReady) {
      return (
        <div class="login-screen">
          <div class="loading-text">Restoring workspace session...</div>
        </div>
      );
    }
    if (!authStatus.authenticated || view === "login") {
      return (
        <LoginView
          companyName={appState.workspace.company_name || "Rikin"}
          branding={appState.workspace}
          notice={loginNotice}
          onSuccess={(payload) => void handleLoginSuccess(payload)}
        />
      );
    }
    if (authStatus.user?.mustChangePassword) {
      return (
        <ForcePasswordChangeView
          companyName={appState.workspace.company_name || "Rikin"}
          branding={appState.workspace}
          user={authStatus.user}
          onSuccess={async () => {
            await refreshAuthStatus();
            const target = getDefaultLandingRoute(
              authStatus.user!.effectivePermissions,
              authStatus.user!.roleName,
            );
            replace(target || "/");
          }}
          onLogout={() => void executeLogout()}
        />
      );
    }
  }

  const landingFallback = authStatus.user
    ? getDefaultLandingRoute(authStatus.user.effectivePermissions, authStatus.user.roleName)
    : "/";
  const hideCosts = !appState.hasPermission("action.view_part_cost");

  const renderRestricted = (title: string, message: string) => (
    <div class="page">
      <div class="empty-state">
        <ShieldAlert size={34} />
        <h2>{title}</h2>
        <p>{message}</p>
        <button type="button" class="btn btn-primary" onClick={() => navigate(landingFallback)}>
          Return to Workspace
        </button>
      </div>
    </div>
  );

  const canAccessAccounting =
    Boolean(appState.workspace.accounting_enabled) &&
    Boolean(
      authStatus.user?.isSystemAdmin ||
        (appState.hasPermission("can_access_accounting") && appState.hasPermission("action.view_part_cost")),
    );

  useEffect(() => {
    if (appState.liveDataLoaded && view === "accounting" && !appState.workspace.accounting_enabled) {
      replace(landingFallback);
    }
  }, [appState.liveDataLoaded, appState.workspace.accounting_enabled, landingFallback, replace, view]);

  useEffect(() => {
    if (view === "users") {
      replace("/users-roles");
      return;
    }
    if (view === "services") {
      const canManageSettings = isAgent || appState.hasPermission("tab.settings") || Boolean(authStatus.user?.isSystemAdmin);
      replace(canManageSettings ? "/settings/workflow/services" : "/settings/preferences");
      return;
    }
    if (view === "settings") {
      const search = typeof window !== "undefined" ? window.location.search : "";
      const resolved = resolveSettingsRoute(id, search);
      if (resolved.kind === "external") {
        replace(resolved.path);
      }
    }
  }, [view, id, isAgent, appState, authStatus.user?.isSystemAdmin, replace]);

  const isAccountingActive = view === "accounting" && canAccessAccounting;

  const renderMain = () => {
    if (view === "accounting") {
      if (!appState.workspace.accounting_enabled) {
        return appState.hasPermission("tab.dispatch") ? <Dashboard /> : <FieldHud jobId={null} />;
      }
      if (!canAccessAccounting) {
        return renderRestricted(
          "Accounting Access Restricted",
          "Your role does not include permission to access the Accounting workspace.",
        );
      }
      return <AccountingView />;
    }
    if (view === "users-roles" || view === "users") {
      return (
        <UsersRolesView
          embedded={false}
          authStatus={authStatus}
          onRequestAdminPin={openAdminPinModal}
          onRefreshAuth={() => refreshAuthStatus().then(() => undefined)}
        />
      );
    }
    if (view === "audit-log") {
      return (
        <AuditLogPage
          authStatus={authStatus}
          onRequestAdminPin={openAdminPinModal}
          onLockAdminPin={handleLockAdminPin}
          onRefreshAuth={() => refreshAuthStatus().then(() => undefined)}
        />
      );
    }
    if (view === "dispatch") {
      if (!appState.hasPermission("tab.dispatch")) {
        return renderRestricted("Dispatch Access Restricted", "Your role does not include access to the Dispatch Board.");
      }
      return <DispatchBoard />;
    }
    if (view === "field") return <FieldHud jobId={id} />;
    if (view === "timesheets") return <TimesheetsView />;
    if (view === "pricebook") {
      if (!appState.hasPermission("tab.pricebook")) {
        return renderRestricted("Pricebook Restricted", "Your role does not include access to the Flat-Rate Pricebook.");
      }
      return <PricebookView hideCosts={hideCosts} />;
    }
    if (view === "quotes") {
      if (!appState.hasPermission("tab.pricebook") && !appState.hasPermission("action.quotes.create_send")) {
        return renderRestricted("Quotes Restricted", "Your role does not include access to Quotes & Estimates.");
      }
      return <QuotesView hideCosts={hideCosts} />;
    }
    if (view === "parts-queue") {
      if (!appState.hasPermission("tab.inventory") && !appState.hasPermission("tab.boxes") && !appState.hasPermission("tab.rmas")) {
        return renderRestricted("Inventory Restricted", "Your role does not include access to the Parts Queue.");
      }
      return <PartsQueueView />;
    }
    if (view === "recurring") {
      if (!appState.hasPermission("tab.recurring")) {
        return renderRestricted("Recurring Maintenance Restricted", "Your role does not include access to Recurring Maintenance.");
      }
      return <RecurringView />;
    }
    if (view === "analytics") {
      if (!appState.hasPermission("tab.analytics")) {
        return renderRestricted(
          "Analytics & Financials Restricted",
          "Executive KPIs and gross margin analytics are not enabled for your account.",
        );
      }
      return <AnalyticsView />;
    }
    if (view === "settings" || view === "services") {
      const canManageSettings = isAgent || appState.hasPermission("tab.settings") || Boolean(authStatus.user?.isSystemAdmin);
      const subPage = view === "services" ? (canManageSettings ? "workflow/services" : "preferences") : id;
      const search = typeof window !== "undefined" ? window.location.search : "";
      const resolved = resolveSettingsRoute(subPage, search);
      if (resolved.kind === "external") {
        if (resolved.path === "/users-roles") {
          return (
            <UsersRolesView
              embedded={false}
              authStatus={authStatus}
              onRequestAdminPin={openAdminPinModal}
              onRefreshAuth={() => refreshAuthStatus().then(() => undefined)}
            />
          );
        }
        return (
          <AuditLogPage
            authStatus={authStatus}
            onRequestAdminPin={openAdminPinModal}
            onLockAdminPin={handleLockAdminPin}
            onRefreshAuth={() => refreshAuthStatus().then(() => undefined)}
          />
        );
      }
      return (
        <SettingsView
          subPage={subPage}
          onNavigate={navigate}
          onReplace={replace}
          authStatus={authStatus}
          onRequestAdminPin={openAdminPinModal}
          onLockAdminPin={handleLockAdminPin}
          onLogout={handleLogout}
          onRefreshAuth={() => refreshAuthStatus().then(() => undefined)}
        />
      );
    }
    if (view === "assets" && id) return <AssetDetail key={id} id={id} />;
    if (view === "jobs" && id) {
      if (appState.selectedJob) return <JobDetail />;
      return (
        <div class="page">
          <div class="empty-state" role={detailError ? "alert" : "status"}>
            <h2>{detailError ? "Job unavailable" : "Loading job…"}</h2>
            {detailError && <p>{detailError}</p>}
            {detailError && <button class="btn" onClick={() => navigate("/schedule")}>Back to schedule</button>}
          </div>
        </div>
      );
    }
    if (view === "customers" && id) {
      if (!appState.hasPermission("tab.customers")) {
        return renderRestricted("Customer Directory Restricted", "Your role does not include access to Customer records.");
      }
      if (appState.selectedCustomer) return <CustomerDetail />;
      return (
        <div class="page">
          <div class="empty-state" role={detailError ? "alert" : "status"}>
            <h2>{detailError ? "Customer unavailable" : "Loading customer…"}</h2>
            {detailError && <p>{detailError}</p>}
            {detailError && <button class="btn" onClick={() => navigate("/schedule")}>Back to schedule</button>}
          </div>
        </div>
      );
    }
    if (view === "invoices" && id) {
      if (!appState.hasPermission("tab.jobs") && !appState.hasPermission("action.quotes.create_send")) {
        return renderRestricted("Invoices Restricted", "Your role does not include access to Invoices.");
      }
      if (appState.selectedInvoice) return <InvoiceDetail />;
      return (
        <div class="page">
          <div class="empty-state" role={detailError ? "alert" : "status"}>
            <h2>{detailError ? "Invoice unavailable" : "Loading invoice…"}</h2>
            {detailError && <p>{detailError}</p>}
            {detailError && <button class="btn" onClick={() => navigate("/schedule")}>Back to schedule</button>}
          </div>
        </div>
      );
    }
    switch (view) {
      case "schedule":
        return <ScheduleView />;
      case "jobs":
        return <JobList />;
      case "messages":
        return <MessagesInboxView initialJobId={id} />;
      case "customers":
        return appState.hasPermission("tab.customers")
          ? <CustomerList />
          : renderRestricted("Customer Directory Restricted", "Your role does not include access to Customer records.");
      case "technicians":
        return <TechnicianList />;
      case "materials":
        return appState.hasPermission("tab.inventory") || appState.hasPermission("tab.boxes") || appState.hasPermission("tab.rmas")
          ? <MaterialList />
          : renderRestricted("Inventory Restricted", "Your role does not include access to Parts Inventory.");
      case "invoices":
        return appState.hasPermission("tab.jobs") || appState.hasPermission("action.quotes.create_send")
          ? <InvoiceList />
          : renderRestricted("Invoices Restricted", "Your role does not include access to Invoices.");
      default:
        return appState.hasPermission("tab.dispatch") ? <Dashboard /> : <FieldHud jobId={null} />;
    }
  };

  return (
    <TechLocationContext.Provider value={globalGpsTracker}>
    <AppContext.Provider value={appState}>
      <div class="layout">
        <header class="mobile-topbar">
          <button
            type="button"
            class="mobile-topbar-btn"
            aria-label="Open navigation menu"
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen(true)}
          >
            <Menu size={20} />
          </button>
          <button
            type="button"
            class="mobile-topbar-brand"
            onClick={() => navigate(landingFallback)}
          >
            <BrandLogo branding={appState.workspace} variant="collapsed" iconSize={14} />
            <span class="mobile-topbar-title">
              {appState.workspace.company_name || "Rikin"}
            </span>
          </button>
          <div class="mobile-topbar-actions">
            <NotificationBell
              authenticated={Boolean(isAgent || (authStatus.authenticated && !mustChangePassword))}
              userId={authStatus.user?.userId || null}
              variant="mobile"
            />
            <button
              type="button"
              class="mobile-topbar-btn"
              aria-label="Global search"
              onClick={() => setShowGlobalSearch(true)}
            >
              <Search size={18} />
            </button>
            {canRapidIntake && (
              <button
                type="button"
                class="mobile-topbar-btn mobile-topbar-cta"
                aria-label="Quick Intake"
                onClick={() => setShowRapidIntake(true)}
              >
                <Zap size={18} />
              </button>
            )}
          </div>
        </header>

        {mobileNavOpen && (
          <div
            class="mobile-nav-backdrop"
            aria-hidden="true"
            onClick={() => setMobileNavOpen(false)}
          />
        )}

        {showAlwaysOnGpsDisclosure && (
          <div
            class="settings-inline-notice is-warn"
            role="dialog"
            aria-label="Background Location Disclosure"
            style={{
              position: "fixed",
              bottom: "16px",
              right: "16px",
              maxWidth: "440px",
              zIndex: "var(--z-floating-pill)",
              boxShadow: "0 10px 28px rgba(0,0,0,0.22)",
              display: "flex",
              flexDirection: "column",
              gap: "8px",
            }}
          >
            <strong>Background Location Disclosure</strong>
            <span style={{ fontSize: "12.5px" }}>
              Your workspace uses <strong>Always On</strong> GPS tracking for dispatch routing and live ETAs.
              Rikin Field collects location data while signed in (and in the background if you grant Android "Allow all the time" permission).
            </span>
            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                onClick={() => {
                  try {
                    localStorage.setItem("rikin_gps_always_on_consent_v1", "1");
                  } catch {
                    // ignore storage errors
                  }
                  setAlwaysOnGpsConsented(true);
                }}
              >
                Allow &amp; Continue
              </button>
            </div>
          </div>
        )}

        <Sidebar
          currentView={view}
          currentId={id}
          authStatus={authStatus}
          mobileOpen={mobileNavOpen}
          onCloseMobile={() => setMobileNavOpen(false)}
          onOpenScanner={() => setShowGlobalScanner(true)}
          onOpenIntake={() => setShowRapidIntake(true)}
          onOpenAdminPin={openAdminPinModal}
          onLockAdminPin={() => void handleLockAdminPin()}
          onLogout={() => void handleLogout()}
          onOpenSearch={() => setShowGlobalSearch(true)}
          mobileAppVersion={mobileAppVersion}
          onOpenAndroidModal={() => setShowAndroidAppModal(true)}
        />
        <main class={`main-content ${isAccountingActive ? "main-content-flush" : ""}`}>
          <NativeUpdateBanner versionInfo={mobileAppVersion} />
          {gmpQuotaExceeded && (
            <div class="gmp-quota-banner" role="status">
              <span>
                Google Maps daily demo quota reached — switched seamlessly to OpenStreetMap &amp; local route heuristics.{" "}
                <a
                  href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Upgrade to your own Google Cloud API key
                </a>
              </span>
              <button
                type="button"
                class="btn-icon"
                aria-label="Dismiss map quota notice"
                onClick={() => setGmpQuotaExceeded(false)}
              >
                ×
              </button>
            </div>
          )}
          <OfflineBanner
            roleDefaultOffline={roleDefaultOffline}
            isFieldRoute={view === "field"}
          />
          {appState.loading ? (
            <div class="loading-text">Loading...</div>
          ) : (
            renderMain()
          )}
        </main>
      </div>
      {showAndroidAppModal && mobileAppVersion?.apkAvailable && (
        <AndroidAppModal
          versionInfo={mobileAppVersion}
          onClose={() => setShowAndroidAppModal(false)}
        />
      )}
      {showGlobalSearch && (
        <GlobalSearchModal onClose={() => setShowGlobalSearch(false)} />
      )}
      {showGlobalScanner && (
        <BarcodeScannerModal
          onClose={() => setShowGlobalScanner(false)}
          onSelectAsset={(asset) => navigate(`/assets/${asset.id}`)}
          onSelectMaterial={() => navigate("/materials")}
          onReceiveInTransitUnit={(u) => void openGlobalMatchConfirm(u)}
        />
      )}
      {scannedInTransitUnit && (
        <MatchConfirmSheet
          mode="scanned_unit"
          materials={appState.materials}
          scannedUnit={scannedInTransitUnit}
          locations={globalLocations}
          onClose={() => setScannedInTransitUnit(null)}
          onCompleted={async () => {
            await appState.refreshMaterials();
          }}
        />
      )}
      {showRapidIntake && canRapidIntake && (
        <RapidIntakeDrawer
          onClose={() => setShowRapidIntake(false)}
        />
      )}
      {showAdminPinModal && (
        <AdminPinModal
          onClose={() => setShowAdminPinModal(false)}
          onUnlocked={(adminUnlockedUntil) => {
            setShowAdminPinModal(false);
            setAuthStatus((prev) => ({
              ...prev,
              adminUnlocked: true,
              adminUnlockedUntil,
              expires_at: adminUnlockedUntil,
              user: prev.user ? { ...prev.user, adminUnlocked: true, adminUnlockedUntil } : prev.user,
            }));
            void refreshAuthStatus();
          }}
        />
      )}
      <NeedsReviewDrawer />
      <PortalModal
        open={logoutOutboxPromptCount > 0}
        title="Unsynced Offline Changes"
        subtitle={`You have ${logoutOutboxPromptCount} unsynced offline item${logoutOutboxPromptCount === 1 ? "" : "s"} queued on this device.`}
        onClose={() => {
          if (!logoutBusy) {
            setLogoutOutboxPromptCount(0);
            setLogoutSyncError(null);
          }
        }}
        busy={logoutBusy}
        size="sm"
        testId="logout-outbox-warning-modal"
      >
        <p style={{ margin: "0 0 12px", fontSize: "13.5px", lineHeight: 1.5 }}>
          Signing out wipes local offline tables, cached packets, and resets this device&apos;s offline preference to follow role default.
        </p>
        {logoutSyncError && (
          <div class="portal-modal-error" role="alert" style={{ marginBottom: "12px" }}>
            <ShieldAlert size={16} />
            <span>{logoutSyncError}</span>
          </div>
        )}
        <div class="action-btns" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
          <button
            type="button"
            class="btn btn-primary"
            disabled={logoutBusy}
            onClick={() => void handleSyncFirstThenLogout()}
          >
            {logoutBusy ? "Syncing..." : "Sync Now First"}
          </button>
          <button
            type="button"
            class="btn"
            disabled={logoutBusy}
            onClick={() => {
              setLogoutOutboxPromptCount(0);
              setLogoutSyncError(null);
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-danger"
            disabled={logoutBusy}
            onClick={() => void executeLogout()}
          >
            Discard &amp; Sign Out
          </button>
        </div>
      </PortalModal>
      <ErrorBanner />
    </AppContext.Provider>
    </TechLocationContext.Provider>
  );
}
