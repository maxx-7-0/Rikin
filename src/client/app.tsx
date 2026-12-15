import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { AppContext } from "./context";
import { useAppState } from "./hooks/use-app";
import { useConnectivity } from "./hooks/use-connectivity";
import { useRouter } from "./hooks/use-router";
import { shouldRedirectToScheduleOffline } from "./offline";
import { AUTH_EXPIRED_EVENT, api, setAuthToken } from "./api";
import { clearCachedSession, loadCachedSession, saveCachedSession } from "./offline-auth";
import { getDefaultLandingRoute } from "../shared/permissions";
import { Sidebar } from "./components/sidebar";
import { Dashboard } from "./components/dashboard";
import { DispatchBoard } from "./components/dispatch-board";
import { FieldHud } from "./components/field-hud";
import { TimesheetsView } from "./components/timesheets-view";
import { SettingsView } from "./components/settings-view";
import { UsersRolesView } from "./components/users-roles-view";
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
import { PartsQueueView } from "./components/parts-queue-view";
import { RecurringView } from "./components/recurring-view";
import { RapidIntakeDrawer } from "./components/rapid-intake-drawer";
import { AnalyticsView } from "./components/analytics-view";
import { LoginView } from "./components/login-view";
import { AdminPinModal } from "./components/admin-pin-modal";
import { GlobalSearchModal } from "./components/global-search-modal";
import { MessagesInboxView } from "./components/messages-inbox-view";
import { GMP_QUOTA_EVENT } from "./maps/google-loader";
import { BrandLogo } from "./components/brand-logo";
import { TutorialSpotlight } from "./components/TutorialSpotlight";
import { syncDocumentBranding } from "./branding";
import { loadDisplayPreferences, subscribeDisplayPreferences } from "./preferences";
import { Compass, Menu, Play, Search, ShieldAlert, Trash2, X, Zap } from "lucide-preact";
import type {
  AuthStatusState,
  StaffSessionUser,
  TutorialDemoRecords,
  TutorialStateResponse,
  TutorialTrackKey,
} from "./types";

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
  const { readOnly } = useConnectivity();
  const [detailError, setDetailError] = useState<string | null>(null);
  const [showGlobalScanner, setShowGlobalScanner] = useState(false);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [showRapidIntake, setShowRapidIntake] = useState(false);
  const [showAdminPinModal, setShowAdminPinModal] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [authStatus, setAuthStatus] = useState<AuthStatusState>(INITIAL_AUTH);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);
  const [tutorialState, setTutorialState] = useState<TutorialStateResponse | null>(null);
  const [activeTutorialTrack, setActiveTutorialTrack] = useState<TutorialTrackKey | null>(null);
  const [tutorialBusy, setTutorialBusy] = useState(false);

  const openAdminPinModal = useCallback(() => setShowAdminPinModal(true), []);
  const openAuthModal = useCallback(() => {
    if (authStatus.user?.isSystemAdmin) {
      setShowAdminPinModal(true);
    } else {
      navigate("/login");
    }
  }, [authStatus.user?.isSystemAdmin, navigate]);

  const appState = useAppState(isAgent, navigate, authStatus, openAuthModal, openAdminPinModal);

  const refreshTutorialState = useCallback(async () => {
    if (!authStatus.authenticated && !isAgent) {
      setTutorialState(null);
      setActiveTutorialTrack(null);
      return;
    }
    try {
      const res = await api<TutorialStateResponse>("GET", "/api/tutorial/state");
      setTutorialState(res);
      if (!res.workspace_enabled) {
        setActiveTutorialTrack(null);
      }
    } catch {
      // Offline or unauthenticated
    }
  }, [authStatus.authenticated, isAgent]);

  useEffect(() => {
    if (!authStatus.authenticated && !isAgent) {
      setTutorialState(null);
      setActiveTutorialTrack(null);
      return;
    }
    void refreshTutorialState();
  }, [authStatus.authenticated, authStatus.user?.userId, isAgent, refreshTutorialState]);

  const handleStartTutorial = useCallback(
    async (requestedTrack?: TutorialTrackKey) => {
      if (tutorialBusy) return;
      setTutorialBusy(true);
      try {
        const res = await api<{
          ok: boolean;
          track: TutorialTrackKey;
          demo_records: TutorialDemoRecords;
          progress: TutorialStateResponse["progress"];
        }>("POST", "/api/tutorial/start", requestedTrack ? { track: requestedTrack } : {});
        setTutorialState((prev) =>
          prev
            ? {
                ...prev,
                progress: res.progress,
                has_demo_data: true,
                demo_records: res.demo_records,
              }
            : prev,
        );
        setActiveTutorialTrack(res.track);
        appState.refreshAll();
      } catch (err) {
        appState.setError((err as Error).message);
      } finally {
        setTutorialBusy(false);
      }
    },
    [tutorialBusy, appState],
  );

  const handleExitTutorial = useCallback(
    async (cleanupDemo: boolean) => {
      setTutorialBusy(true);
      try {
        await api("POST", "/api/tutorial/exit", { cleanup_demo: cleanupDemo });
        setActiveTutorialTrack(null);
        await refreshTutorialState();
        appState.refreshAll();
        if (cleanupDemo && view === "jobs" && id && tutorialState?.demo_records.job_id === id) {
          navigate(authStatus.user ? getDefaultLandingRoute(authStatus.user.effectivePermissions, authStatus.user.roleName) : "/");
        }
      } catch (err) {
        appState.setError((err as Error).message);
      } finally {
        setTutorialBusy(false);
      }
    },
    [refreshTutorialState, appState, view, id, tutorialState?.demo_records.job_id, navigate, authStatus.user],
  );

  const handleCompleteTutorial = useCallback(
    async (track: TutorialTrackKey, cleanupDemo: boolean) => {
      setTutorialBusy(true);
      try {
        await api("POST", "/api/tutorial/complete", { track, cleanup_demo: cleanupDemo });
        setActiveTutorialTrack(null);
        await refreshTutorialState();
        appState.refreshAll();
        if (cleanupDemo && view === "jobs" && id && tutorialState?.demo_records.job_id === id) {
          navigate(authStatus.user ? getDefaultLandingRoute(authStatus.user.effectivePermissions, authStatus.user.roleName) : "/");
        }
      } catch (err) {
        appState.setError((err as Error).message);
      } finally {
        setTutorialBusy(false);
      }
    },
    [refreshTutorialState, appState, view, id, tutorialState?.demo_records.job_id, navigate, authStatus.user],
  );

  const handleDismissWelcomeBanner = useCallback(async () => {
    setTutorialState((prev) =>
      prev ? { ...prev, progress: { ...prev.progress, banner_dismissed: true } } : prev,
    );
    try {
      await api("PUT", "/api/tutorial/preferences", { banner_dismissed: true });
    } catch {
      // Keep dismissed locally
    }
  }, []);

  // Sync dynamic browser title, favicon, Apple Touch icon, PWA manifest, and brand accent color
  useEffect(() => {
    const sync = () => syncDocumentBranding({ workspace: appState.workspace, view });
    sync();
    return subscribeDisplayPreferences(() => sync());
  }, [appState.workspace, view]);

  const forceSignOutToLogin = useCallback(
    async (notice?: string) => {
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
          await saveCachedSession(res.user);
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
        if (opts?.redirectIfUnauth && !isAgent && view !== "portal" && view !== "rate") {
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
        if (opts?.redirectIfUnauth && !isAgent && view !== "portal" && view !== "rate") {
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
          await saveCachedSession(res.user);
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
    if (!isAgent && !authStatus.authenticated) return;
    setDetailError(null);
    if (view === "jobs" && id) {
      appState.selectJob(id).catch((err) => setDetailError((err as Error).message));
    } else if (view === "customers" && id) {
      appState.selectCustomer(id).catch((err) => setDetailError((err as Error).message));
    } else if (view === "invoices" && id) {
      appState.selectInvoice(id).catch((err) => setDetailError((err as Error).message));
    }
  }, [view, id, isAgent, authStatus.authenticated]); // eslint-disable-line react-hooks/exhaustive-deps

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

  const handleLogout = async () => {
    try {
      await api("POST", "/api/auth/logout", {});
    } catch {
      // Ignore network errors on sign out
    }
    await forceSignOutToLogin();
  };

  const handleLockAdminPin = async () => {
    try {
      await api("POST", "/api/auth/lock-admin-pin", {});
    } catch {
      // Ignore error
    }
    await refreshAuthStatus();
  };

  // Zero-Login Standalone Customer Portal (/portal/:token) & Public Rating Page (/rate/:token)
  if (view === "portal" && id) {
    return <CustomerPortalView token={id} />;
  }
  if (view === "rate" && id) {
    return <PublicRateView token={id} />;
  }

  // Full-screen company Login View (unless in ?agent mode)
  if (!isAgent) {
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
  }

  const landingFallback = authStatus.user
    ? getDefaultLandingRoute(authStatus.user.effectivePermissions, authStatus.user.roleName)
    : "/";
  const hideCosts = !appState.hasPermission("action.financials.view_costs");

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

  const renderMain = () => {
    if (view === "users") {
      return (
        <UsersRolesView
          authStatus={authStatus}
          onRequestAdminPin={openAdminPinModal}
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
      const canManageSettings = isAgent || appState.hasPermission("tab.settings");
      return (
        <SettingsView
          initialTab={view === "services" && canManageSettings ? "services" : "appearance"}
          authStatus={authStatus}
          tutorialState={tutorialState}
          onStartTutorial={handleStartTutorial}
          onExitTutorial={handleExitTutorial}
          onRefreshTutorial={refreshTutorialState}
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

        <Sidebar
          currentView={view}
          authStatus={authStatus}
          mobileOpen={mobileNavOpen}
          onCloseMobile={() => setMobileNavOpen(false)}
          onOpenScanner={() => setShowGlobalScanner(true)}
          onOpenIntake={() => setShowRapidIntake(true)}
          onOpenAdminPin={openAdminPinModal}
          onLockAdminPin={() => void handleLockAdminPin()}
          onLogout={() => void handleLogout()}
          onOpenSearch={() => setShowGlobalSearch(true)}
        />
        <main class="main-content">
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
          <OfflineBanner />
          {!isAgent &&
            tutorialState?.workspace_enabled &&
            tutorialState.progress.is_enabled &&
            !tutorialState.progress.banner_dismissed &&
            !tutorialState.progress.completed_tracks.includes(tutorialState.default_track) &&
            !activeTutorialTrack && (
              <div class="tutorial-welcome-banner" role="region" aria-label="Guided walkthrough welcome">
                <div class="tutorial-welcome-copy">
                  <Compass size={18} />
                  <div>
                    <strong>
                      Welcome to {appState.workspace.company_name || "Rikin"} — Take a 2-minute{" "}
                      {tutorialState.default_track.charAt(0).toUpperCase() + tutorialState.default_track.slice(1)} Walkthrough
                    </strong>
                    <span>
                      Practice with an isolated demo work order and DEMO-P-0001 part unit visible only to you. Live KPIs, inventory counts, and real records stay untouched.
                    </span>
                  </div>
                </div>
                <div class="tutorial-welcome-actions">
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    disabled={tutorialBusy}
                    onClick={() => void handleStartTutorial(tutorialState.default_track)}
                  >
                    <Play size={13} /> {tutorialBusy ? "Preparing Sandbox..." : "Start Walkthrough"}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => void handleDismissWelcomeBanner()}
                  >
                    <X size={13} /> Dismiss
                  </button>
                </div>
              </div>
            )}
          {tutorialState?.workspace_enabled && tutorialState.has_demo_data && !activeTutorialTrack && (
            <div class="tutorial-active-bar" role="status">
              <div class="tutorial-active-bar-left">
                <Compass size={15} />
                <span>
                  <strong>Demo Sandbox Active</strong> (visible only to you · excluded from KPIs &amp; Analytics)
                </span>
              </div>
              <div class="tutorial-active-bar-actions">
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={tutorialBusy}
                  onClick={() => void handleStartTutorial(tutorialState.default_track)}
                >
                  <Play size={12} /> Resume Walkthrough
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  disabled={tutorialBusy}
                  onClick={() => void handleExitTutorial(true)}
                >
                  <Trash2 size={12} /> Exit &amp; Clean Up Demo Data
                </button>
              </div>
            </div>
          )}
          {appState.loading ? (
            <div class="loading-text">Loading...</div>
          ) : (
            renderMain()
          )}
        </main>
      </div>
      {showGlobalSearch && (
        <GlobalSearchModal onClose={() => setShowGlobalSearch(false)} />
      )}
      {showGlobalScanner && (
        <BarcodeScannerModal
          onClose={() => setShowGlobalScanner(false)}
          onSelectAsset={(asset) => navigate(`/assets/${asset.id}`)}
          onSelectMaterial={() => navigate("/materials")}
        />
      )}
      {showRapidIntake && canRapidIntake && (
        <RapidIntakeDrawer
          demoMode={Boolean(activeTutorialTrack || tutorialState?.has_demo_data)}
          onClose={() => setShowRapidIntake(false)}
        />
      )}
      {showAdminPinModal && (
        <AdminPinModal
          onClose={() => setShowAdminPinModal(false)}
          onUnlocked={() => {
            setShowAdminPinModal(false);
            void refreshAuthStatus();
          }}
        />
      )}
      {activeTutorialTrack && tutorialState?.workspace_enabled && (
        <TutorialSpotlight
          track={activeTutorialTrack}
          demoRecords={tutorialState.demo_records}
          onOpenRapidIntake={() => {
            if (canRapidIntake) setShowRapidIntake(true);
          }}
          onCloseRapidIntake={() => setShowRapidIntake(false)}
          onOpenAdminPin={openAdminPinModal}
          onComplete={handleCompleteTutorial}
          onExit={handleExitTutorial}
        />
      )}
      <ErrorBanner />
    </AppContext.Provider>
  );
}
