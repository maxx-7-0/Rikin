import { reportLocation } from "@clawnify/app/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { AppContext } from "./context";
import { useAppState } from "./hooks/use-app";
import { useConnectivity } from "./hooks/use-connectivity";
import { useRouter } from "./hooks/use-router";
import { shouldRedirectToScheduleOffline } from "./offline";
import { api, setAuthToken } from "./api";
import { Sidebar } from "./components/sidebar";
import { Dashboard } from "./components/dashboard";
import { DispatchBoard } from "./components/dispatch-board";
import { FieldHud } from "./components/field-hud";
import { TimesheetsView } from "./components/timesheets-view";
import { SettingsView } from "./components/settings-view";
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
import { PartsQueueView } from "./components/parts-queue-view";
import { RecurringView } from "./components/recurring-view";
import { RapidIntakeDrawer } from "./components/rapid-intake-drawer";
import { AnalyticsView } from "./components/analytics-view";
import { AuthModal, type AuthStatusState } from "./components/auth-modal";
import { GlobalSearchModal } from "./components/global-search-modal";
import { GMP_QUOTA_EVENT } from "./maps/google-loader";
import { CalendarClock, Menu, Search, Zap } from "lucide-preact";
import type { StaffSessionUser } from "./types";

const INITIAL_AUTH: AuthStatusState = {
  rbacEnabled: false,
  envAdminConfigured: false,
  needsAdminSetup: true,
  authenticated: false,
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
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [authStatus, setAuthStatus] = useState<AuthStatusState>(INITIAL_AUTH);
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);
  const openAuthModal = useCallback(() => setShowAuthModal(true), []);
  const appState = useAppState(isAgent, navigate, authStatus, openAuthModal);

  const refreshAuthStatus = useCallback(async () => {
    try {
      const res = await api<AuthStatusState>("GET", "/api/auth/me");
      setAuthStatus(res);
    } catch {
      // Offline or uninitialized
    }
  }, []);

  useEffect(() => {
    if (view !== "portal") {
      void refreshAuthStatus();
    }
  }, [view, refreshAuthStatus]);

  useEffect(() => {
    reportLocation(window.location.pathname + window.location.search);
  }, [view, id]);

  // Global `Cmd/Ctrl + K` search & `N` quick intake shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (view === "portal") return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowGlobalSearch((prev) => !prev);
        return;
      }
      if (e.key === "Escape" && mobileNavOpen) {
        setMobileNavOpen(false);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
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
      if (e.key === "n" || e.key === "N") {
        if (authStatus.user?.role === "technician") return;
        e.preventDefault();
        setShowRapidIntake(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [view, authStatus.user?.role, mobileNavOpen]);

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
      !appState.loading &&
      !appState.liveDataLoaded &&
      readOnly &&
      !userNavigatedRef.current &&
      shouldRedirectToScheduleOffline(window.location.pathname, true)
    ) {
      replace("/schedule");
    }
  }, [view, appState.loading, appState.liveDataLoaded, readOnly, replace]);

  // Load detail when URL has an ID
  useEffect(() => {
    setDetailError(null);
    if (view === "jobs" && id) {
      appState.selectJob(id).catch((err) => setDetailError((err as Error).message));
    } else if (view === "customers" && id) {
      appState.selectCustomer(id).catch((err) => setDetailError((err as Error).message));
    } else if (view === "invoices" && id) {
      appState.selectInvoice(id).catch((err) => setDetailError((err as Error).message));
    }
  }, [view, id]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleAuthenticated = async (user: StaffSessionUser) => {
    await refreshAuthStatus();
    if (user.role === "technician" && (view === "analytics" || view === "dispatch" || view === "dashboard")) {
      navigate("/field");
    }
  };

  const handleLogout = async () => {
    try {
      await api("POST", "/api/auth/logout", {});
    } catch {
      // Ignore network errors on sign out
    }
    setAuthToken(null);
    await refreshAuthStatus();
  };

  // Zero-Login Standalone Customer Portal (/portal/:token)
  if (view === "portal" && id) {
    return <CustomerPortalView token={id} />;
  }

  const renderMain = () => {
    if (view === "dispatch") return <DispatchBoard />;
    if (view === "field") return <FieldHud jobId={id} />;
    if (view === "timesheets") return <TimesheetsView />;
    if (view === "pricebook") return <PricebookView />;
    if (view === "quotes") return <QuotesView />;
    if (view === "parts-queue") return <PartsQueueView />;
    if (view === "recurring") return <RecurringView />;
    if (view === "analytics") return <AnalyticsView />;
    if (view === "settings" || view === "services") {
      const canManageAdmin = !authStatus.rbacEnabled || authStatus.user?.role === "admin";
      return (
        <SettingsView
          initialTab={view === "services" && canManageAdmin ? "services" : "appearance"}
          authStatus={authStatus}
          onOpenAuth={() => setShowAuthModal(true)}
          onLogout={handleLogout}
          onRefreshAuth={refreshAuthStatus}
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
      case "schedule": return <ScheduleView />;
      case "jobs": return <JobList />;
      case "customers": return <CustomerList />;
      case "technicians": return <TechnicianList />;
      case "materials": return <MaterialList />;
      case "invoices": return <InvoiceList />;
      default: return <Dashboard />;
    }
  };

  const canRapidIntake = authStatus.user?.role !== "technician";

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
            onClick={() => navigate("/")}
          >
            <span class="sidebar-brand-icon">
              <CalendarClock size={14} />
            </span>
            <span class="mobile-topbar-title">
              {appState.workspace.company_name || "OpenFieldService"}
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
          onOpenAuth={() => setShowAuthModal(true)}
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
      {showRapidIntake && (
        <RapidIntakeDrawer onClose={() => setShowRapidIntake(false)} />
      )}
      {showAuthModal && (
        <AuthModal
          authStatus={authStatus}
          onClose={() => setShowAuthModal(false)}
          onAuthenticated={(u) => void handleAuthenticated(u)}
        />
      )}
      <ErrorBanner />
    </AppContext.Provider>
  );
}
