import { AppNav } from "@clawnify/app/client";
import { useEffect, useState } from "preact/hooks";
import { useApp } from "../context";
import {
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
import type { AuthStatusState, CommsUnreadSummary, View } from "../types";
import { PWAInstallButton } from "./pwa-install-button";
import { BrandLogo } from "./brand-logo";

interface NavItem {
  view: View;
  path: string;
  label: string;
  icon: typeof LayoutDashboard;
  appNavIcon: string;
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
      { view: "dashboard", path: "/", label: "Dashboard", icon: LayoutDashboard, appNavIcon: "home", permissions: ["tab.dispatch", "tab.jobs"] },
      { view: "dispatch", path: "/dispatch", label: "Dispatch Board", icon: MapIcon, appNavIcon: "map", permissions: ["tab.dispatch"] },
      { view: "schedule", path: "/schedule", label: "Schedule", icon: CalendarDays, appNavIcon: "calendar-days", permissions: ["tab.dispatch", "tab.jobs"] },
      { view: "field", path: "/field", label: "Field HUD", icon: Smartphone, appNavIcon: "smartphone", permissions: ["tab.jobs"] },
    ],
  },
  {
    title: "Work",
    items: [
      { view: "jobs", path: "/jobs", label: "Jobs", icon: Briefcase, appNavIcon: "briefcase", permissions: ["tab.jobs"] },
      { view: "messages", path: "/messages", label: "Messages", icon: MessageSquare, appNavIcon: "message-square", permissions: ["action.comms.internal_chat", "action.comms.send_customer", "tab.jobs", "tab.dispatch"] },
      { view: "quotes", path: "/quotes", label: "Quotes & Estimates", icon: FileSpreadsheet, appNavIcon: "file-text", permissions: ["tab.jobs", "action.quotes.create_send"] },
      { view: "recurring", path: "/recurring", label: "Recurring PM", icon: CalendarSync, appNavIcon: "calendar-days", permissions: ["tab.recurring"] },
      { view: "customers", path: "/customers", label: "Customers", icon: Users, appNavIcon: "users", permissions: ["tab.customers"] },
      { view: "timesheets", path: "/timesheets", label: "Timesheets", icon: Clock, appNavIcon: "clock", permissions: ["tab.jobs", "tab.dispatch"] },
    ],
  },
  {
    title: "Catalog",
    items: [
      { view: "pricebook", path: "/pricebook", label: "Pricebook", icon: BookOpen, appNavIcon: "package", permissions: ["tab.pricebook"] },
      { view: "materials", path: "/materials", label: "Materials & Vans", icon: Package, appNavIcon: "package", permissions: ["tab.inventory", "tab.boxes", "tab.rmas"] },
      { view: "parts-queue", path: "/parts-queue", label: "Parts Queue", icon: ClipboardList, appNavIcon: "package", permissions: ["tab.inventory", "tab.boxes", "tab.rmas"] },
      { view: "technicians", path: "/technicians", label: "Technicians", icon: Wrench, appNavIcon: "settings", permissions: ["tab.dispatch"] },
    ],
  },
  {
    title: "Finance",
    items: [
      { view: "invoices", path: "/invoices", label: "Invoices", icon: FileText, appNavIcon: "file-text", permissions: ["tab.jobs", "action.quotes.create_send"] },
      { view: "analytics", path: "/analytics", label: "Executive KPIs", icon: BarChart3, appNavIcon: "home", permissions: ["tab.analytics"] },
    ],
  },
];

export function Sidebar({
  currentView,
  authStatus,
  mobileOpen = false,
  onCloseMobile = () => {},
  onOpenScanner,
  onOpenIntake,
  onOpenAdminPin,
  onLockAdminPin,
  onLogout,
  onOpenSearch,
}: {
  currentView: View;
  authStatus: AuthStatusState;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onOpenScanner: () => void;
  onOpenIntake: () => void;
  onOpenAdminPin: () => void;
  onLockAdminPin: () => void;
  onLogout: () => void;
  onOpenSearch: () => void;
}) {
  const { navigate, stats, liveDataLoaded, workspace, hasPermission } = useApp();
  const [collapsed, setCollapsed] = useState(false);
  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">(() =>
    resolveEffectiveTheme(loadDisplayPreferences().theme),
  );

  useEffect(() => {
    return subscribeDisplayPreferences((prefs) => {
      setResolvedTheme(resolveEffectiveTheme(prefs.theme));
    });
  }, []);

  const visibleGroups = navGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => item.permissions.some((p) => hasPermission(p))),
    }))
    .filter((group) => group.items.length > 0);

  const canRapidIntake = hasPermission("action.jobs.create_edit");
  const canSeeSettings = hasPermission("tab.settings");
  const canManageUsers = Boolean(authStatus.user?.isSystemAdmin && hasPermission("action.users.manage"));
  const settingsActive = currentView === "settings" || currentView === "services";
  const usersActive = currentView === "users";
  const adminUnlocked = Boolean(authStatus.adminUnlocked || authStatus.user?.adminUnlocked);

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
    <AppNav
      title={workspace.company_name || "OpenFieldService"}
      icon="settings"
      active={
        currentView === "assets"
          ? "customers"
          : currentView === "services"
            ? "settings"
            : currentView
      }
      groups={[
        ...visibleGroups.map((group) => ({
          label: group.title,
          items: group.items.map((item) => ({
            id: item.view,
            label: item.label,
            href: item.path,
            icon: item.appNavIcon,
            home: item.view === "dashboard",
            count: getItemCount(item.view),
          })),
        })),
        ...(canManageUsers || canSeeSettings
          ? [
              {
                items: [
                  ...(canManageUsers
                    ? [{ id: "users", label: "Users & Roles", href: "/users", icon: "users" }]
                    : []),
                  ...(canSeeSettings
                    ? [{ id: "settings", label: "Settings", href: "/settings", icon: "settings" }]
                    : []),
                ],
              },
            ]
          : []),
      ]}
      onNavigate={(item) => {
        navigate(item.href ?? "/");
        onCloseMobile();
      }}
      standalone={(nav) => (
        <aside class={`sidebar ${collapsed ? "collapsed" : ""} ${mobileOpen ? "mobile-open" : ""}`}>
          <div class="sidebar-brand">
            <BrandLogo branding={workspace} variant={collapsed ? "collapsed" : "sidebar"} />
            <div class="sidebar-brand-copy">
              <span class="sidebar-brand-name" title={workspace.company_name}>
                {workspace.company_name || "OpenFieldService"}
              </span>
            </div>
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
              title="Search Jobs, Customers, Assets & Invoices (Cmd/Ctrl + K)"
              class="sidebar-search-btn"
              onClick={() => {
                onCloseMobile();
                onOpenSearch();
              }}
            >
              <Search size={15} />
              <span>Search Workspace...</span>
              <kbd class="sidebar-kbd">⌘K</kbd>
            </button>

            {canRapidIntake && (
              <button
                type="button"
                title="Rapid Call Intake (Shortcut: N)"
                class="sidebar-intake-btn"
                onClick={() => {
                  onCloseMobile();
                  onOpenIntake();
                }}
              >
                <Zap size={15} />
                <span>Quick Intake</span>
                <kbd class="sidebar-kbd">N</kbd>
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

            {canManageUsers && (
              <div class="sidebar-group has-sep">
                <div class="sidebar-section-title">Admin</div>
                <button
                  type="button"
                  title="Users, Roles & Permissions"
                  aria-current={usersActive ? "page" : undefined}
                  class={`sidebar-item ${usersActive ? "active" : ""}`}
                  onClick={() => {
                    navigate("/users");
                    onCloseMobile();
                  }}
                >
                  <Shield size={15} />
                  <span>Users &amp; Roles</span>
                </button>
              </div>
            )}

            <div class="sidebar-group has-sep">
              <div class="sidebar-section-title">Tools</div>
              <button
                type="button"
                title="Scan Equipment / Part Unit / Box QR"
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

          {nav.card && !collapsed && <div style={{ padding: "0 8px 8px" }}>{nav.card}</div>}

          <div class="sidebar-utility-dock">
            <div class="sidebar-utility-row">
              {canSeeSettings ? (
                <button
                  type="button"
                  title="Settings & Customization"
                  aria-current={settingsActive ? "page" : undefined}
                  class={`sidebar-item sidebar-settings-link ${settingsActive ? "active" : ""}`}
                  onClick={() => {
                    navigate("/settings");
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
                  aria-current={settingsActive ? "page" : undefined}
                  class={`sidebar-item sidebar-settings-link ${settingsActive ? "active" : ""}`}
                  onClick={() => {
                    navigate("/settings");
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

                {authStatus.user.isSystemAdmin && (
                  <button
                    type="button"
                    class={`sidebar-sudo-btn ${adminUnlocked ? "unlocked" : ""}`}
                    onClick={() => {
                      onCloseMobile();
                      if (adminUnlocked) onLockAdminPin();
                      else onOpenAdminPin();
                    }}
                    title={
                      adminUnlocked
                        ? "Admin settings unlocked (click to lock now)"
                        : "Verify Admin PIN to unlock sensitive settings"
                    }
                  >
                    {adminUnlocked ? <Unlock size={12} /> : <Lock size={12} />}
                    <span>{adminUnlocked ? "Admin Unlocked · Lock" : "Unlock Admin PIN"}</span>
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
      )}
    />
  );
}
