import { useEffect, useState } from "preact/hooks";
import { useApp } from "../context";
import { useAdminPinCountdown } from "../hooks/use-admin-pin-countdown";
import {
  getShortcutLabels,
  resolveEffectiveTheme,
  subscribeDisplayPreferences,
  toggleLightDarkTheme,
  loadDisplayPreferences,
} from "../preferences";
import {
  BarChart3,
  BookOpen,
  Briefcase,
  CalendarClock,
  CalendarDays,
  CalendarSync,
  ClipboardList,
  Clock,
  FileSpreadsheet,
  FileText,
  History,
  Landmark,
  LayoutDashboard,
  Lock,
  LogOut,
  Map as MapIcon,
  MessageSquare,
  Moon,
  Package,
  PanelLeft,
  QrCode,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  Smartphone,
  Sun,
  Unlock,
  Users,
  Wrench,
  X,
  Zap,
} from "lucide-preact";
import { api } from "../api";
import { useStaffRealtime } from "../hooks/use-realtime";
import type { PermissionKey } from "../../shared/permissions";
import type { AuthStatusState, CommsUnreadSummary, MobileAppVersionInfo, View } from "../types";
import { PWAInstallButton } from "./pwa-install-button";
import { BrandLogo } from "./brand-logo";
import { NotificationBell } from "./notification-bell";

interface NavItem {
  view: View;
  path: string;
  label: string;
  icon: typeof LayoutDashboard;
  permissions: PermissionKey[];
}

interface NavGroup {
  title: string;
  items: NavItem[];
}

const navGroups: NavGroup[] = [
  {
    title: "Dispatch",
    items: [
      { view: "dashboard", path: "/", label: "Dashboard", icon: LayoutDashboard, permissions: ["tab.dispatch", "tab.jobs"] },
      { view: "dispatch", path: "/dispatch", label: "Dispatch Board", icon: MapIcon, permissions: ["tab.dispatch"] },
      { view: "schedule", path: "/schedule", label: "Schedule", icon: CalendarDays, permissions: ["tab.dispatch", "tab.jobs"] },
      { view: "field", path: "/field", label: "Field HUD", icon: Smartphone, permissions: ["tab.jobs"] },
    ],
  },
  {
    title: "Work",
    items: [
      { view: "jobs", path: "/jobs", label: "Jobs", icon: Briefcase, permissions: ["tab.jobs"] },
      { view: "messages", path: "/messages", label: "Messages", icon: MessageSquare, permissions: ["action.comms.internal_chat", "action.comms.send_customer", "tab.jobs", "tab.dispatch"] },
      { view: "quotes", path: "/quotes", label: "Quotes & Estimates", icon: FileSpreadsheet, permissions: ["tab.jobs", "action.quotes.create_send"] },
      { view: "recurring", path: "/recurring", label: "Recurring PM", icon: CalendarSync, permissions: ["tab.recurring"] },
      { view: "customers", path: "/customers", label: "Customers", icon: Users, permissions: ["tab.customers"] },
      { view: "timesheets", path: "/timesheets", label: "Timesheets", icon: Clock, permissions: ["tab.jobs", "tab.dispatch"] },
    ],
  },
  {
    title: "Catalog",
    items: [
      { view: "pricebook", path: "/pricebook", label: "Pricebook", icon: BookOpen, permissions: ["tab.pricebook"] },
      { view: "materials", path: "/materials", label: "Materials & Vans", icon: Package, permissions: ["tab.inventory", "tab.boxes", "tab.rmas"] },
      { view: "parts-queue", path: "/parts-queue", label: "Parts Queue", icon: ClipboardList, permissions: ["tab.inventory", "tab.boxes", "tab.rmas"] },
      { view: "technicians", path: "/technicians", label: "Team & Fleet", icon: Wrench, permissions: ["tab.dispatch"] },
    ],
  },
  {
    title: "Finance",
    items: [
      { view: "invoices", path: "/invoices", label: "Invoices", icon: FileText, permissions: ["tab.jobs", "action.quotes.create_send"] },
      { view: "analytics", path: "/analytics", label: "Executive KPIs", icon: BarChart3, permissions: ["tab.analytics"] },
    ],
  },
];

export function Sidebar({
  currentView,
  currentId = null,
  authStatus,
  mobileOpen = false,
  onCloseMobile = () => {},
  onOpenScanner,
  onOpenIntake,
  onOpenAdminPin,
  onLockAdminPin,
  onLogout,
  onOpenSearch,
  mobileAppVersion,
  onOpenAndroidModal,
}: {
  currentView: View;
  currentId?: string | null;
  authStatus: AuthStatusState;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onOpenScanner: () => void;
  onOpenIntake: () => void;
  onOpenAdminPin: () => void;
  onLockAdminPin: () => void;
  onLogout: () => void;
  onOpenSearch: () => void;
  mobileAppVersion?: MobileAppVersionInfo | null;
  onOpenAndroidModal?: () => void;
}) {
  const { navigate, stats, liveDataLoaded, workspace, hasPermission } = useApp();
  const [collapsed, setCollapsed] = useState(false);
  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">(() =>
    resolveEffectiveTheme(loadDisplayPreferences().theme),
  );
  const [shortcutsEnabled, setShortcutsEnabled] = useState<boolean>(
    () => loadDisplayPreferences().keyboardShortcutsEnabled,
  );
  const shortcutLabels = getShortcutLabels();

  useEffect(() => {
    return subscribeDisplayPreferences((prefs) => {
      setResolvedTheme(resolveEffectiveTheme(prefs.theme));
      setShortcutsEnabled(prefs.keyboardShortcutsEnabled);
    });
  }, []);

  const canAccessAccounting =
    Boolean(workspace.accounting_enabled) &&
    Boolean(
      authStatus.user?.isSystemAdmin ||
        (hasPermission("can_access_accounting") && hasPermission("action.view_part_cost")),
    );

  const visibleGroups = navGroups
    .map((group) => {
      const filtered = group.items.filter((item) => item.permissions.some((p) => hasPermission(p)));
      if (group.title === "Finance" && canAccessAccounting) {
        filtered.push({
          view: "accounting",
          path: "/accounting",
          label: "Accounting",
          icon: Landmark,
          permissions: ["can_access_accounting"],
        });
      }
      return {
        ...group,
        items: filtered,
      };
    })
    .filter((group) => group.items.length > 0);

  const canRapidIntake = hasPermission("action.jobs.create_edit");
  const canSeeSettings = hasPermission("tab.settings");
  const isSystemAdmin = Boolean(authStatus.user?.isSystemAdmin);
  const canManageUsers = Boolean(isSystemAdmin && hasPermission("action.users.manage"));
  const canViewAuditLog = isSystemAdmin;
  const usersActive = currentView === "users-roles" || currentView === "users";
  const auditActive = currentView === "audit-log";
  const settingsActive = currentView === "settings" || currentView === "services";
  const adminUnlocked = Boolean(authStatus.adminUnlocked || authStatus.user?.adminUnlocked);
  const adminUnlockedUntil =
    authStatus.adminUnlockedUntil ?? authStatus.expires_at ?? authStatus.user?.adminUnlockedUntil ?? null;
  const adminPinCountdown = useAdminPinCountdown(adminUnlocked, adminUnlockedUntil);

  const [unreadMessages, setUnreadMessages] = useState(0);

  const refreshUnread = () => {
    if (!authStatus.authenticated || !navigator.onLine) return;
    void api<CommsUnreadSummary>("GET", "/api/comms/summary")
      .then((res) => setUnreadMessages(Number(res.total_unread || 0)))
      .catch(() => undefined);
  };

  useEffect(() => {
    refreshUnread();
  }, [authStatus.authenticated, authStatus.user?.userId]);

  useStaffRealtime(authStatus.authenticated, (ev) => {
    if (ev.type === "message:created" || ev.type === "message:read") {
      refreshUnread();
    }
  });

  const getItemCount = (view: View) => {
    if (view === "messages" && unreadMessages > 0) return unreadMessages;
    if (view === "jobs" && stats.jobs > 0) return stats.jobs;
    if (view === "customers" && stats.customers > 0) return stats.customers;
    if (view === "invoices" && stats.invoices_outstanding > 0) return stats.invoices_outstanding;
    return undefined;
  };

  return (
    <aside class={`sidebar ${collapsed ? "collapsed" : ""} ${mobileOpen ? "mobile-open" : ""}`}>
          <div class="sidebar-brand">
            <BrandLogo branding={workspace} variant={collapsed ? "collapsed" : "sidebar"} />
            <div class="sidebar-brand-copy">
              <span class="sidebar-brand-name" title={workspace.company_name}>
                {workspace.company_name || "Rikin"}
              </span>
            </div>
            <NotificationBell
              authenticated={authStatus.authenticated}
              userId={authStatus.user?.userId}
              variant="sidebar"
              collapsed={collapsed}
              onNavigateDone={onCloseMobile}
            />
            <button
              type="button"
              class="btn-icon sidebar-collapse-btn"
              aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
              onClick={() => setCollapsed(!collapsed)}
            >
              <PanelLeft size={16} />
            </button>
            <button
              type="button"
              class="btn-icon sidebar-mobile-close"
              aria-label="Close navigation menu"
              onClick={onCloseMobile}
            >
              <X size={18} />
            </button>
          </div>

          <nav class="sidebar-nav" aria-label="Primary navigation">
            <button
              type="button"
              title={
                shortcutsEnabled
                  ? `Search Jobs, Customers, Assets & Invoices (${shortcutLabels.searchLabel})`
                  : "Search Jobs, Customers, Assets & Invoices"
              }
              class="sidebar-search-btn"
              onClick={() => {
                onCloseMobile();
                onOpenSearch();
              }}
            >
              <Search size={15} />
              <span>Search Workspace...</span>
              {shortcutsEnabled && <kbd class="sidebar-kbd">{shortcutLabels.searchKbd}</kbd>}
            </button>

            {canRapidIntake && (
              <button
                type="button"
                title={
                  shortcutsEnabled
                    ? `Rapid Call Intake (${shortcutLabels.intakeLabel})`
                    : "Rapid Call Intake"
                }
                data-tour="rapid-intake-btn"
                class="sidebar-intake-btn"
                onClick={() => {
                  onCloseMobile();
                  onOpenIntake();
                }}
              >
                <Zap size={15} />
                <span>Quick Intake</span>
                {shortcutsEnabled && <kbd class="sidebar-kbd">{shortcutLabels.intakeKbd}</kbd>}
              </button>
            )}

            {visibleGroups.map((group, gi) => (
              <div key={group.title} class={`sidebar-group${gi > 0 ? " has-sep" : ""}`}>
                <div class="sidebar-section-title">{group.title}</div>
                {group.items.map((item) => {
                  const isActive =
                    currentView === item.view || (currentView === "assets" && item.view === "customers");
                  const count = getItemCount(item.view);
                  return (
                    <button
                      key={item.view}
                      type="button"
                      title={item.label}
                      data-tour={`nav-${item.view}`}
                      aria-current={isActive ? "page" : undefined}
                      class={`sidebar-item ${isActive ? "active" : ""}`}
                      onClick={() => {
                        navigate(item.path);
                        onCloseMobile();
                      }}
                    >
                      <item.icon size={15} />
                      <span>{item.label}</span>
                      {count !== undefined && <span class="sidebar-count">{count}</span>}
                    </button>
                  );
                })}
              </div>
            ))}

            {(canManageUsers || canViewAuditLog) && (
              <div class="sidebar-group has-sep">
                <div class="sidebar-section-title">Admin</div>
                {canManageUsers && (
                  <button
                    type="button"
                    title="Users, Roles & Permissions"
                    data-tour="nav-users-roles"
                    aria-current={usersActive ? "page" : undefined}
                    class={`sidebar-item ${usersActive ? "active" : ""}`}
                    onClick={() => {
                      navigate("/users-roles");
                      onCloseMobile();
                    }}
                  >
                    <Shield size={15} />
                    <span>Users &amp; Roles</span>
                  </button>
                )}
                {canViewAuditLog && (
                  <button
                    type="button"
                    title="Unified Security, Compliance & Billing Audit Log"
                    data-tour="nav-audit-log"
                    aria-current={auditActive ? "page" : undefined}
                    class={`sidebar-item ${auditActive ? "active" : ""}`}
                    onClick={() => {
                      navigate("/audit-log");
                      onCloseMobile();
                    }}
                  >
                    <History size={15} />
                    <span>Audit Log</span>
                  </button>
                )}
              </div>
            )}

            <div class="sidebar-group has-sep">
              <div class="sidebar-section-title">Tools</div>
              <button
                type="button"
                title="Scan Equipment / Part Unit / Box QR"
                data-tour="nav-scanner"
                class="sidebar-item"
                onClick={() => {
                  onCloseMobile();
                  onOpenScanner();
                }}
              >
                <QrCode size={15} />
                <span>Scan Barcode / QR</span>
              </button>
              <div class="sidebar-pwa-wrap">
                <PWAInstallButton />
              </div>
            </div>
          </nav>

          <div class="sidebar-utility-dock">
            <div class="sidebar-utility-row">
              {canSeeSettings ? (
                <button
                  type="button"
                  title="Settings & Customization"
                  data-tour="nav-settings"
                  aria-current={settingsActive ? "page" : undefined}
                  class={`sidebar-item sidebar-settings-link ${settingsActive ? "active" : ""}`}
                  onClick={() => {
                    navigate("/settings/preferences");
                    onCloseMobile();
                  }}
                >
                  <Settings size={15} />
                  <span>Settings</span>
                </button>
              ) : (
                <button
                  type="button"
                  title="Account & Display Preferences"
                  data-tour="nav-settings"
                  aria-current={settingsActive ? "page" : undefined}
                  class={`sidebar-item sidebar-settings-link ${settingsActive ? "active" : ""}`}
                  onClick={() => {
                    navigate("/settings/preferences");
                    onCloseMobile();
                  }}
                >
                  <Settings size={15} />
                  <span>Preferences</span>
                </button>
              )}
              <button
                type="button"
                class="sidebar-theme-btn"
                title={resolvedTheme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"}
                aria-label={resolvedTheme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"}
                onClick={() => toggleLightDarkTheme()}
              >
                {resolvedTheme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
              </button>
            </div>

            {authStatus.authenticated && authStatus.user && (
              <div class="sidebar-user-card">
                <div class="sidebar-user-main">
                  <ShieldCheck size={15} style={{ flexShrink: 0, color: "var(--accent)" }} />
                  <span class="sidebar-auth-text">
                    <strong title={authStatus.user.displayName}>{authStatus.user.displayName}</strong>
                    <small>
                      @{authStatus.user.username} · {authStatus.user.roleName}
                    </small>
                  </span>
                  <button
                    type="button"
                    class="btn-icon sidebar-signout-btn"
                    title="Sign Out"
                    aria-label="Sign Out"
                    onClick={() => {
                      onCloseMobile();
                      onLogout();
                    }}
                  >
                    <LogOut size={14} />
                  </button>
                </div>

                {mobileAppVersion?.apkAvailable && onOpenAndroidModal && (
                  <button
                    type="button"
                    class="sidebar-android-btn"
                    onClick={() => {
                      onCloseMobile();
                      onOpenAndroidModal();
                    }}
                    title="Download the Rikin Android Field App"
                  >
                    <Smartphone size={13} />
                    <span>Get Android App</span>
                  </button>
                )}

                {authStatus.user.isSystemAdmin && (
                  <button
                    type="button"
                    data-tour="admin-pin-unlock"
                    class={`sidebar-sudo-btn ${adminPinCountdown.active ? "unlocked is-unlocked" : ""}`}
                    onClick={() => {
                      onCloseMobile();
                      if (adminPinCountdown.active) onLockAdminPin();
                      else onOpenAdminPin();
                    }}
                    title={adminPinCountdown.tooltip}
                  >
                    {adminPinCountdown.active ? <Unlock size={12} /> : <Lock size={12} />}
                    <span class="tabular-nums">{adminPinCountdown.sidebarLabel}</span>
                  </button>
                )}
              </div>
            )}

            <div class="sidebar-footer">
              <div class="sidebar-stat">
                <span class="sidebar-stat-value mono-num">{liveDataLoaded ? stats.today_jobs : "—"}</span>
                <span class="sidebar-stat-label">Today</span>
              </div>
              <div class="sidebar-stat">
                <span class="sidebar-stat-value mono-num">{liveDataLoaded ? stats.upcoming_jobs : "—"}</span>
                <span class="sidebar-stat-label">Upcoming</span>
              </div>
            </div>
          </div>
    </aside>
  );
}
