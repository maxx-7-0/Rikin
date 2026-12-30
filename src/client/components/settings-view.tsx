import { useEffect, useMemo, useState } from "preact/hooks";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Lock,
  ShieldCheck,
  Unlock,
} from "lucide-preact";
import { useApp } from "../context";
import { useAdminPinCountdown } from "../hooks/use-admin-pin-countdown";
import {
  getSettingsTabDef,
  getVisibleSettingsTabs,
  hasSettingsAccess,
  resolveSettingsRoute,
  type SettingsSubTabId,
  type SettingsTopTabDef,
  type SettingsTopTabId,
} from "../settings-nav";
import type { AuthStatusState } from "../types";
import { ServiceTypeList } from "./service-type-list";
import { JobTemplatesManager } from "./job-templates-manager";
import { FieldsTagsManager } from "./fields-tags-manager";
import { CommsSettingsTab } from "./comms-settings-tab";
import { BrowserBridgeSettings } from "./browser-bridge-settings";
import { AccountingSettingsTab } from "./accounting-settings-tab";
import { TicketStatusesSettings } from "./ticket-statuses-settings";
import { GoogleReviewsSettingsCard } from "./google-reviews-settings-card";
import { MyPreferencesSection } from "./settings/my-preferences-section";
import { AccountSecuritySection } from "./settings/account-security-section";
import { CompanyBrandingSection } from "./settings/company-branding-section";
import { BillingDefaultsSection } from "./settings/billing-defaults-section";
import { StripePaymentsSection } from "./settings/stripe-payments-section";
import { FieldAppDevicesSection } from "./settings/field-app-devices-section";
import { AiIntakeSettingsSection } from "./settings/ai-intake-section";
import { MapsRoutingSettingsSection } from "./settings/maps-routing-section";
import { WebhooksApiSettingsSection } from "./settings/webhooks-api-section";
import { IndustryPresetLoaderCard } from "./settings/industry-preset-card";
import { QuickNotePresetsCard } from "./settings/quick-note-presets-card";
import { PayersWarrantiesSection } from "./settings/payers-warranties-section";

export type SettingsTab = SettingsTopTabId;

export function SettingsView({
  subPage = null,
  onNavigate,
  onReplace,
  authStatus,
  onRequestAdminPin,
  onLockAdminPin,
  onLogout,
  onRefreshAuth,
}: {
  subPage?: string | null;
  onNavigate: (path: string) => void;
  onReplace?: (path: string) => void;
  authStatus: AuthStatusState;
  onRequestAdminPin: () => void;
  onLockAdminPin: () => Promise<void>;
  onLogout: () => Promise<void>;
  onRefreshAuth: () => Promise<void>;
}) {
  const { setError, hasPermission, workspace, refreshWorkspace } = useApp();
  const [savedBanner, setSavedBanner] = useState<string | null>(null);
  const [dismissedDefaultPwBanner, setDismissedDefaultPwBanner] = useState(false);
  const [dismissed2faBanner, setDismissed2faBanner] = useState(false);
  const [templatesReloadKey, setTemplatesReloadKey] = useState(0);

  const isSystemAdmin = Boolean(authStatus.user?.isSystemAdmin);
  const isAdminUnlocked = Boolean(authStatus.adminUnlocked);
  const adminUnlockedUntil =
    authStatus.adminUnlockedUntil ?? authStatus.expires_at ?? authStatus.user?.adminUnlockedUntil ?? null;
  const adminPinCountdown = useAdminPinCountdown(isAdminUnlocked, adminUnlockedUntil, () => {
    void onRefreshAuth();
  });
  const canManageSettings = hasPermission("tab.settings") || isSystemAdmin;
  const requiresPinUnlock = isSystemAdmin && !isAdminUnlocked;

  const accessPerms = useMemo(
    () => ({
      canManageSettings,
      isSystemAdmin,
    }),
    [canManageSettings, isSystemAdmin],
  );

  const visibleTabs = useMemo(() => getVisibleSettingsTabs(accessPerms), [accessPerms]);
  const personalTabs = useMemo(() => visibleTabs.filter((t) => t.section === "personal"), [visibleTabs]);
  const workspaceTabs = useMemo(() => visibleTabs.filter((t) => t.section === "workspace"), [visibleTabs]);

  const rawSearch = typeof window !== "undefined" ? window.location.search : "";

  const resolvedRoute = useMemo(() => resolveSettingsRoute(subPage, rawSearch), [subPage, rawSearch]);

  // Resolve the active top tab and active sub-tab within the user's permitted set
  const { activeTabDef, activeSubTabId, canonicalPath, shouldNormalizeUrl } = useMemo(() => {
    if (resolvedRoute.kind === "external") {
      const fallback = getSettingsTabDef("preferences");
      return {
        activeTabDef: fallback,
        activeSubTabId: null as SettingsSubTabId | null,
        canonicalPath: fallback.defaultPath,
        shouldNormalizeUrl: false,
      };
    }

    const permittedTab = visibleTabs.find((t) => t.id === resolvedRoute.tab);
    if (!permittedTab) {
      const fallback = visibleTabs[0] || getSettingsTabDef("preferences");
      return {
        activeTabDef: fallback,
        activeSubTabId: fallback.subTabs?.[0]?.id ?? null,
        canonicalPath: fallback.defaultPath,
        shouldNormalizeUrl: true,
      };
    }

    if (!permittedTab.subTabs || permittedTab.subTabs.length === 0) {
      return {
        activeTabDef: permittedTab,
        activeSubTabId: null as SettingsSubTabId | null,
        canonicalPath: permittedTab.defaultPath,
        shouldNormalizeUrl: resolvedRoute.needsRedirect,
      };
    }

    const matchedSub =
      permittedTab.subTabs.find((s) => s.id === resolvedRoute.subTab && hasSettingsAccess(s.access, accessPerms)) ||
      permittedTab.subTabs[0];

    return {
      activeTabDef: permittedTab,
      activeSubTabId: matchedSub.id,
      canonicalPath: matchedSub.path,
      shouldNormalizeUrl: resolvedRoute.needsRedirect || matchedSub.id !== resolvedRoute.subTab,
    };
  }, [resolvedRoute, visibleTabs, accessPerms]);

  const activeSubTabDef = useMemo(
    () => activeTabDef.subTabs?.find((s) => s.id === activeSubTabId) ?? null,
    [activeTabDef, activeSubTabId],
  );

  // Normalize legacy `/settings`, `?tab=...`, Pass 2 slugs, and bare parent paths to canonical `/settings/<tab>[/<subtab>]`
  // while preserving `?stripe_connect=...` query params for StripePaymentsSection to consume.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (resolvedRoute.kind === "external") return;
    const params = new URLSearchParams(window.location.search);
    const hasStripeConnect = params.has("stripe_connect");
    const hasLegacyTab = params.has("tab");
    const currentPath = window.location.pathname.replace(/\/+$/, "");

    if (shouldNormalizeUrl || hasLegacyTab || currentPath !== canonicalPath) {
      const nextParams = new URLSearchParams(window.location.search);
      nextParams.delete("tab");
      const qs = nextParams.toString();
      const targetUrl = qs ? `${canonicalPath}?${qs}` : canonicalPath;
      if (hasStripeConnect) {
        window.history.replaceState({}, "", targetUrl);
      } else if (onReplace) {
        onReplace(targetUrl);
      } else {
        window.history.replaceState({}, "", targetUrl);
      }
    }
  }, [resolvedRoute.kind, shouldNormalizeUrl, canonicalPath, onReplace]);

  useEffect(() => {
    setSavedBanner(null);
  }, [activeTabDef.id, activeSubTabId]);

  const navigateToPath = (path: string) => {
    setSavedBanner(null);
    onNavigate(path);
  };

  const renderSudoGate = (sectionLabel: string) => (
    <div class="sudo-gate-card">
      <div class="sudo-gate-icon">
        <Lock size={24} />
      </div>
      <h2>Admin Step-Up PIN Required</h2>
      <p class="text-muted">
        Verify your Admin PIN to unlock <strong>{sectionLabel}</strong> and system credentials for 20 minutes (sliding while active).
      </p>
      <button type="button" data-tour="admin-pin-unlock" class="btn btn-primary" onClick={onRequestAdminPin}>
        <KeyRound size={15} /> Unlock with Admin PIN
      </button>
    </div>
  );

  const renderTopTabButton = (tab: SettingsTopTabDef) => {
    const Icon = tab.icon;
    const isActive = activeTabDef.id === tab.id;
    return (
      <button
        key={tab.id}
        type="button"
        role="tab"
        aria-selected={isActive}
        data-tour={tab.legacyTourId ? `settings-tab-${tab.legacyTourId}` : `settings-tab-${tab.id}`}
        class={`settings-top-tab${isActive ? " is-active" : ""}`}
        onClick={() => navigateToPath(tab.defaultPath)}
      >
        <Icon size={15} />
        <span>{tab.label}</span>
      </button>
    );
  };

  const renderActiveContent = () => {
    switch (activeTabDef.id) {
      case "preferences":
        return (
          <MyPreferencesSection
            workspace={workspace}
            onSavedBanner={(msg) => setSavedBanner(msg)}
          />
        );

      case "account":
        return (
          <AccountSecuritySection
            authStatus={authStatus}
            onRequestAdminPin={onRequestAdminPin}
            onLockAdminPin={onLockAdminPin}
            onLogout={onLogout}
            onRefreshAuth={onRefreshAuth}
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "company":
        return requiresPinUnlock ? (
          renderSudoGate("Company & Brand")
        ) : (
          <CompanyBrandingSection
            workspace={workspace}
            onWorkspaceUpdated={() => refreshWorkspace()}
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "billing": {
        if (activeSubTabId === "payments") {
          return requiresPinUnlock ? (
            renderSudoGate("Payments (Stripe & Tap to Pay)")
          ) : (
            <StripePaymentsSection
              onSavedBanner={setSavedBanner}
              onError={setError}
            />
          );
        }
        if (activeSubTabId === "accounting") {
          return requiresPinUnlock ? (
            renderSudoGate("Accounting Integration & Bigcapital Sync")
          ) : (
            <AccountingSettingsTab
              onSaved={() => refreshWorkspace()}
              onBanner={setSavedBanner}
              onError={setError}
            />
          );
        }
        if (activeSubTabId === "payers") {
          return requiresPinUnlock ? (
            renderSudoGate("Payers & Warranties")
          ) : (
            <PayersWarrantiesSection
              workspace={workspace}
              onWorkspaceUpdated={() => refreshWorkspace()}
              onSavedBanner={setSavedBanner}
              onError={setError}
            />
          );
        }
        return requiresPinUnlock ? (
          renderSudoGate("Billing, Tax & Numbering")
        ) : (
          <BillingDefaultsSection
            workspace={workspace}
            onWorkspaceUpdated={() => refreshWorkspace()}
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );
      }

      case "workflow": {
        if (activeSubTabId === "statuses") {
          return requiresPinUnlock ? (
            renderSudoGate("Ticket Statuses & Field Quick-Note Presets")
          ) : (
            <div class="settings-stack">
              <TicketStatusesSettings
                onBanner={setSavedBanner}
                onError={setError}
              />
              <QuickNotePresetsCard
                onSavedBanner={setSavedBanner}
                onError={setError}
              />
            </div>
          );
        }
        return requiresPinUnlock ? (
          renderSudoGate("Service Types & Job Templates")
        ) : (
          <div class="settings-stack">
            <IndustryPresetLoaderCard
              onApplied={() => setTemplatesReloadKey((k) => k + 1)}
              onSavedBanner={setSavedBanner}
              onError={setError}
            />
            <ServiceTypeList embedded />
            <JobTemplatesManager key={templatesReloadKey} />
          </div>
        );
      }

      case "fields-tags":
        return requiresPinUnlock ? (
          renderSudoGate("Fields, Labels & Custom Tags")
        ) : (
          <FieldsTagsManager onBanner={setSavedBanner} />
        );

      case "communications": {
        if (activeSubTabId === "templates") {
          return (
            <CommsSettingsTab
              adminUnlocked={isAdminUnlocked}
              onRequestAdminPin={onRequestAdminPin}
              section="templates"
            />
          );
        }
        if (activeSubTabId === "reviews") {
          return requiresPinUnlock ? (
            renderSudoGate("Google Reviews & Compliance")
          ) : (
            <GoogleReviewsSettingsCard adminUnlocked={isAdminUnlocked} showAuditLog={false} />
          );
        }
        return (
          <CommsSettingsTab
            adminUnlocked={isAdminUnlocked}
            onRequestAdminPin={onRequestAdminPin}
            section="channels"
          />
        );
      }

      case "field-app":
        return requiresPinUnlock ? (
          renderSudoGate("Field App, Pairing QR & Device Policies")
        ) : (
          <FieldAppDevicesSection
            isSystemAdmin={isSystemAdmin}
            workspace={workspace}
            onWorkspaceUpdated={() => refreshWorkspace()}
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "integrations": {
        if (activeSubTabId === "maps") {
          return requiresPinUnlock ? (
            renderSudoGate("Maps, Geocoding & Route Optimization")
          ) : (
            <MapsRoutingSettingsSection
              onSavedBanner={setSavedBanner}
              onError={setError}
            />
          );
        }
        if (activeSubTabId === "browser-bridge") {
          return requiresPinUnlock ? (
            renderSudoGate("Browser Bridge, Token Vault & Portal Profiles")
          ) : (
            <BrowserBridgeSettings onBanner={setSavedBanner} onError={setError} />
          );
        }
        if (activeSubTabId === "webhooks") {
          return requiresPinUnlock ? (
            renderSudoGate("Webhooks & API Integrations")
          ) : (
            <WebhooksApiSettingsSection
              onSavedBanner={setSavedBanner}
              onError={setError}
            />
          );
        }
        return requiresPinUnlock ? (
          renderSudoGate("AI Document Intake & Provider Vault")
        ) : (
          <AiIntakeSettingsSection
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );
      }

      default:
        return (
          <MyPreferencesSection
            workspace={workspace}
            onSavedBanner={(msg) => setSavedBanner(msg)}
          />
        );
    }
  };

  const paneTitle = activeSubTabDef ? activeSubTabDef.label : activeTabDef.label;
  const paneDescription = activeSubTabDef ? activeSubTabDef.description : activeTabDef.description;

  return (
    <div class="page settings-page">
      <div class="page-header">
        <div>
          <h1>{canManageSettings ? "Settings & Customization" : "Preferences & Account"}</h1>
          <p class="text-muted">
            {canManageSettings
              ? "Configure personal preferences, company branding, billing, job workflow, customer communications, and system integrations."
              : "Personalize color mode, interface density, accent color, and manage your account security."}
          </p>
        </div>
        {isSystemAdmin && (
          <div class="page-header-right">
            {isAdminUnlocked ? (
              <div class="admin-pin-status-group">
                <span class="sudo-active-pill tabular-nums" title={adminPinCountdown.tooltip}>
                  <Unlock size={13} /> {adminPinCountdown.badgeLabel}
                </span>
                <button
                  type="button"
                  data-tour="admin-pin-unlock"
                  class="btn btn-sm"
                  onClick={() => void onLockAdminPin()}
                >
                  <Lock size={14} /> Lock Admin PIN
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-tour="admin-pin-unlock"
                class="btn btn-primary btn-sm"
                onClick={onRequestAdminPin}
              >
                <Lock size={14} /> Unlock Admin PIN
              </button>
            )}
          </div>
        )}
      </div>

      {authStatus.user?.mustChangePassword && !dismissedDefaultPwBanner && (
        <div class="default-password-banner" role="status">
          <AlertTriangle size={16} />
          <span>
            You are signed in with the seeded default Admin password. Please update your password in{" "}
            <button
              type="button"
              class="btn-link-inline"
              onClick={() => navigateToPath("/settings/account")}
            >
              Account &amp; Security
            </button>{" "}
            before sharing this workspace.
          </span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => setDismissedDefaultPwBanner(true)}
          >
            Dismiss
          </button>
        </div>
      )}

      {isSystemAdmin &&
        authStatus.user &&
        !authStatus.user.totpEnabled &&
        !dismissed2faBanner &&
        activeTabDef.id !== "account" && (
          <div class="default-password-banner" role="status">
            <ShieldCheck size={16} />
            <span>
              <strong>Recommended for Administrators:</strong> Protect your account with Two-Factor Authentication
              (TOTP) and 8 backup recovery codes in{" "}
              <button
                type="button"
                class="btn-link-inline"
                onClick={() => navigateToPath("/settings/account")}
              >
                Account &amp; Security
              </button>
              .
            </span>
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => setDismissed2faBanner(true)}
            >
              Dismiss
            </button>
          </div>
        )}

      {/* Single-Row Horizontal 9-Tab Bar (Desktop & Mobile — Zero Dropdowns, Zero Inner Rail) */}
      <nav
        class="settings-top-tabs"
        role="tablist"
        aria-label="Settings sections"
        data-tour="settings-customization-access"
      >
        {personalTabs.map(renderTopTabButton)}
        {workspaceTabs.length > 0 && (
          <span class="settings-top-tabs-divider" aria-hidden="true" />
        )}
        {workspaceTabs.map(renderTopTabButton)}
      </nav>

      {/* Native Inner Sub-Tab Bar (rendered ONLY on multi-workflow tabs) */}
      {activeTabDef.subTabs && activeTabDef.subTabs.length > 1 && (
        <div class="settings-sub-tabs" role="tablist" aria-label={`${activeTabDef.label} views`}>
          {activeTabDef.subTabs.map((sub) => {
            const SubIcon = sub.icon;
            const isSubActive = activeSubTabId === sub.id;
            return (
              <button
                key={sub.id}
                type="button"
                role="tab"
                aria-selected={isSubActive}
                data-tour={sub.legacyTourId ? `settings-tab-${sub.legacyTourId}` : `settings-subtab-${sub.id}`}
                class={`settings-sub-tab${isSubActive ? " is-active" : ""}`}
                onClick={() => navigateToPath(sub.path)}
              >
                <SubIcon size={14} />
                <span>{sub.label}</span>
              </button>
            );
          })}
        </div>
      )}

      <div class="settings-shell">
        <div class="settings-content-pane">
          <div class="settings-pane-header">
            <h2>{paneTitle}</h2>
            <p class="text-muted">{paneDescription}</p>
          </div>

          {savedBanner && (
            <div class="settings-saved-banner" role="status">
              <CheckCircle2 size={16} />
              <span>{savedBanner}</span>
            </div>
          )}

          {renderActiveContent()}
        </div>
      </div>
    </div>
  );
}
