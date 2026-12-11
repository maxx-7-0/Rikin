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
  KeyRound,
  LayoutDashboard,
  Map as MapIcon,
  Moon,
  Package,
  PanelLeft,
  QrCode,
  Search,
  Settings,
  ShieldCheck,
  Smartphone,
  Sun,
  Users,
  Wrench,
  X,
  Zap,
} from "lucide-preact";
import type { StaffRole, View } from "../types";
import type { AuthStatusState } from "./auth-modal";
import { PWAInstallButton } from "./pwa-install-button";

interface NavItem {
  view: View;
  path: string;
  label: string;
  icon: typeof LayoutDashboard;
  appNavIcon: string;
  roles?: StaffRole[];
}

interface NavGroup {
  title: string;
  items: NavItem[];
}

const navGroups: NavGroup[] = [
  {
    title: "Dispatch",
    items: [
      { view: "dashboard", path: "/", label: "Dashboard", icon: LayoutDashboard, appNavIcon: "home", roles: ["admin", "dispatcher"] },
      { view: "dispatch", path: "/dispatch", label: "Dispatch Board", icon: MapIcon, appNavIcon: "map", roles: ["admin", "dispatcher"] },
      { view: "schedule", path: "/schedule", label: "Schedule", icon: CalendarDays, appNavIcon: "calendar-days", roles: ["admin", "dispatcher", "technician"] },
      { view: "field", path: "/field", label: "Field HUD", icon: Smartphone, appNavIcon: "smartphone", roles: ["admin", "dispatcher", "technician"] },
    ],
  },
  {
    title: "Work",
    items: [
      { view: "jobs", path: "/jobs", label: "Jobs", icon: Briefcase, appNavIcon: "briefcase", roles: ["admin", "dispatcher", "technician"] },
      { view: "quotes", path: "/quotes", label: "Quotes & Estimates", icon: FileSpreadsheet, appNavIcon: "file-text", roles: ["admin", "dispatcher", "technician"] },
      { view: "recurring", path: "/recurring", label: "Recurring PM", icon: CalendarSync, appNavIcon: "calendar-days", roles: ["admin", "dispatcher"] },
      { view: "customers", path: "/customers", label: "Customers", icon: Users, appNavIcon: "users", roles: ["admin", "dispatcher"] },
      { view: "timesheets", path: "/timesheets", label: "Timesheets", icon: Clock, appNavIcon: "clock", roles: ["admin", "dispatcher"] },
    ],
  },
  {
    title: "Catalog",
    items: [
      { view: "pricebook", path: "/pricebook", label: "Pricebook", icon: BookOpen, appNavIcon: "package", roles: ["admin", "dispatcher"] },
      { view: "materials", path: "/materials", label: "Materials & Vans", icon: Package, appNavIcon: "package", roles: ["admin", "dispatcher", "technician"] },
      { view: "parts-queue", path: "/parts-queue", label: "Parts Queue", icon: ClipboardList, appNavIcon: "package", roles: ["admin", "dispatcher"] },
      { view: "technicians", path: "/technicians", label: "Technicians", icon: Wrench, appNavIcon: "settings", roles: ["admin", "dispatcher"] },
    ],
  },
  {
    title: "Finance",
    items: [
      { view: "invoices", path: "/invoices", label: "Invoices", icon: FileText, appNavIcon: "file-text", roles: ["admin", "dispatcher"] },
      { view: "analytics", path: "/analytics", label: "Executive KPIs", icon: BarChart3, appNavIcon: "home", roles: ["admin"] },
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
  onOpenAuth,
  onOpenSearch,
}: {
  currentView: View;
  authStatus: AuthStatusState;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onOpenScanner: () => void;
  onOpenIntake: () => void;
  onOpenAuth: () => void;
  onOpenSearch: () => void;
}) {
  const { navigate, stats, liveDataLoaded, workspace } = useApp();
  const [collapsed, setCollapsed] = useState(false);
  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">(() =>
    resolveEffectiveTheme(loadDisplayPreferences().theme),
  );

  useEffect(() => {
    return subscribeDisplayPreferences((prefs) => {
      setResolvedTheme(resolveEffectiveTheme(prefs.theme));
    });
  }, []);

  const activeRole = authStatus.user?.role || null;
  const visibleGroups = navGroups
    .map((group) => ({
      ...group,
      items: activeRole
        ? group.items.filter((item) => !item.roles || item.roles.includes(activeRole))
        : group.items,
    }))
    .filter((group) => group.items.length > 0);

  const canRapidIntake = !activeRole || activeRole === "admin" || activeRole === "dispatcher";
  const settingsActive = currentView === "settings" || currentView === "services";

  const getItemCount = (view: View) => {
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
        {
          items: [{ id: "settings", label: "Settings", href: "/settings", icon: "settings" }],
        },
      ]}
      onNavigate={(item) => {
        navigate(item.href ?? "/");
        onCloseMobile();
      }}
      standalone={(nav) => (
        <aside class={`sidebar ${collapsed ? "collapsed" : ""} ${mobileOpen ? "mobile-open" : ""}`}>
          <div class="sidebar-brand">
            <div class="sidebar-brand-icon">
              <CalendarClock size={16} />
            </div>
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

            <div class="sidebar-group has-sep">
              <div class="sidebar-section-title">Tools</div>
              <button
                type="button"
                title="Scan Equipment / SKU"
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

            <button
              type="button"
              class="sidebar-auth-btn"
              onClick={() => {
                onCloseMobile();
                onOpenAuth();
              }}
              title="Staff Role / PIN Authentication"
            >
              {authStatus.authenticated && authStatus.user ? (
                <>
                  <ShieldCheck size={15} />
                  <span class="sidebar-auth-text">
                    <strong>{authStatus.user.name}</strong>
                    <small>{authStatus.user.role}</small>
                  </span>
                </>
              ) : (
                <>
                  <KeyRound size={15} />
                  <span class="sidebar-auth-text">
                    <strong>{authStatus.needsAdminSetup ? "Set Admin PIN" : "Staff PIN Sign-In"}</strong>
                    <small>{authStatus.rbacEnabled ? "Locked" : "Open Mode"}</small>
                  </span>
                </>
              )}
            </button>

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
