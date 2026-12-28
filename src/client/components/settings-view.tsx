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
import {
  canAccessSettingsItem,
  getSettingsItemBySlug,
  getVisibleSettingsGroups,
  resolveSettingsSlug,
  type SettingsPageSlug,
} from "../settings-nav";
import type { AuthStatusState } from "../types";
import { ServiceTypeList } from "./service-type-list";
import { JobTemplatesManager } from "./job-templates-manager";
import { UsersRolesView } from "./users-roles-view";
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
import { UnifiedAuditLogSection } from "./settings/unified-audit-log-section";
import { IndustryPresetLoaderCard } from "./settings/industry-preset-card";

export type SettingsTab = SettingsPageSlug;

export function SettingsView({
  subPage = null,
  onNavigate,
  authStatus,
  onRequestAdminPin,
  onLockAdminPin,
  onLogout,
  onRefreshAuth,
}: {
  subPage?: string | null;
  onNavigate: (path: string) => void;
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
  const canManageSettings = hasPermission("tab.settings") || isSystemAdmin;
  const canManageUsers = isSystemAdmin && hasPermission("action.users.manage");
  const requiresPinUnlock = isSystemAdmin && !isAdminUnlocked;

  const accessPerms = useMemo(
    () => ({
      canManageSettings,
      isSystemAdmin,
      canManageUsers,
    }),
    [canManageSettings, isSystemAdmin, canManageUsers],
  );

  const visibleGroups = useMemo(() => getVisibleSettingsGroups(accessPerms), [accessPerms]);

  const requestedSlug = useMemo<SettingsPageSlug>(() => {
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      if (params.get("stripe_connect")) {
        return "payments";
      }
      if (!subPage) {
        const legacyTab = params.get("tab");
        if (legacyTab) {
          return resolveSettingsSlug(legacyTab);
        }
      }
    }
    return resolveSettingsSlug(subPage);
  }, [subPage]);

  const activeSlug = useMemo<SettingsPageSlug>(() => {
    const candidate = getSettingsItemBySlug(requestedSlug);
    if (canAccessSettingsItem(candidate, accessPerms)) {
      return candidate.slug;
    }
    return "preferences";
  }, [requestedSlug, accessPerms]);

  const activeItem = useMemo(() => getSettingsItemBySlug(activeSlug), [activeSlug]);

  // Normalize legacy `?tab=` URLs to clean `/settings/<slug>` paths while preserving Stripe Connect return params
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.has("stripe_connect")) return;
    if (params.has("tab")) {
      window.history.replaceState({}, "", `/settings/${activeSlug}`);
    }
  }, [activeSlug]);

  useEffect(() => {
    setSavedBanner(null);
  }, [activeSlug]);

  const navigateToSlug = (slug: SettingsPageSlug) => {
    setSavedBanner(null);
    onNavigate(`/settings/${slug}`);
  };

  const renderSudoGate = (sectionLabel: string) => (
    <div class="sudo-gate-card">
      <div class="sudo-gate-icon">
        <Lock size={24} />
      </div>
      <h2>Admin Step-Up PIN Required</h2>
      <p class="text-muted">
        Verify your Admin PIN to unlock <strong>{sectionLabel}</strong> and system credentials for 15 minutes.
      </p>
      <button type="button" data-tour="admin-pin-unlock" class="btn btn-primary" onClick={onRequestAdminPin}>
        <KeyRound size={15} /> Unlock with Admin PIN
      </button>
    </div>
  );

  const renderActiveContent = () => {
    switch (activeSlug) {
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

      case "company-branding":
        return requiresPinUnlock ? (
          renderSudoGate("Company & Branding")
        ) : (
          <CompanyBrandingSection
            workspace={workspace}
            onWorkspaceUpdated={() => refreshWorkspace()}
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "billing":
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

      case "payments":
        return requiresPinUnlock ? (
          renderSudoGate("Payments (Stripe & Tap to Pay)")
        ) : (
          <StripePaymentsSection
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "accounting":
        return requiresPinUnlock ? (
          renderSudoGate("Accounting Integration & Bigcapital Sync")
        ) : (
          <AccountingSettingsTab
            onSaved={() => refreshWorkspace()}
            onBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "service-types":
        return requiresPinUnlock ? (
          renderSudoGate("Service Types & Job Templates")
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
            <IndustryPresetLoaderCard
              onApplied={() => setTemplatesReloadKey((k) => k + 1)}
              onSavedBanner={setSavedBanner}
              onError={setError}
            />
            <ServiceTypeList embedded />
            <JobTemplatesManager key={templatesReloadKey} />
          </div>
        );

      case "ticket-statuses":
        return (
          <TicketStatusesSettings
            onBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "field-app":
        return requiresPinUnlock ? (
          renderSudoGate("Field App, Pairing QR & Quick Notes")
        ) : (
          <FieldAppDevicesSection
            isSystemAdmin={isSystemAdmin}
            workspace={workspace}
            onWorkspaceUpdated={() => refreshWorkspace()}
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "fields-tags":
        return requiresPinUnlock ? (
          renderSudoGate("Fields, Labels & Custom Tags")
        ) : (
          <FieldsTagsManager onBanner={setSavedBanner} />
        );

      case "channels":
        return (
          <CommsSettingsTab
            adminUnlocked={isAdminUnlocked}
            onRequestAdminPin={onRequestAdminPin}
            section="channels"
          />
        );

      case "templates":
        return (
          <CommsSettingsTab
            adminUnlocked={isAdminUnlocked}
            onRequestAdminPin={onRequestAdminPin}
            section="templates"
          />
        );

      case "google-reviews":
        return requiresPinUnlock ? (
          renderSudoGate("Google Reviews & Compliance")
        ) : (
          <GoogleReviewsSettingsCard adminUnlocked={isAdminUnlocked} showAuditLog={false} />
        );

      case "ai-intake":
        return requiresPinUnlock ? (
          renderSudoGate("AI Document Intake & Provider Vault")
        ) : (
          <AiIntakeSettingsSection
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "maps-routing":
        return requiresPinUnlock ? (
          renderSudoGate("Maps, Geocoding & Route Optimization")
        ) : (
          <MapsRoutingSettingsSection
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "browser-bridge":
        return requiresPinUnlock ? (
          renderSudoGate("Browser Bridge, Token Vault & Portal Profiles")
        ) : (
          <BrowserBridgeSettings onBanner={setSavedBanner} onError={setError} />
        );

      case "webhooks":
        return requiresPinUnlock ? (
          renderSudoGate("Webhooks & API Integrations")
        ) : (
          <WebhooksApiSettingsSection
            onSavedBanner={setSavedBanner}
            onError={setError}
          />
        );

      case "users-roles":
        return (
          <UsersRolesView
            embedded
            authStatus={authStatus}
            onRequestAdminPin={onRequestAdminPin}
            onRefreshAuth={onRefreshAuth}
          />
        );

      case "audit-log":
        return requiresPinUnlock ? (
          renderSudoGate("Unified Audit Log & Data")
        ) : (
          <UnifiedAuditLogSection />
        );

      default:
        return (
          <MyPreferencesSection
            workspace={workspace}
            onSavedBanner={(msg) => setSavedBanner(msg)}
          />
        );
    }
  };

  return (
    <div class="page settings-page">
      <div class="page-header">
        <div>
          <h1>{canManageSettings ? "Settings & Customization" : "Preferences & Account"}</h1>
          <p class="text-muted">
            {canManageSettings
              ? "Configure personal preferences, company branding, billing, dispatch operations, customer communications, and system integrations."
              : "Personalize color mode, interface density, accent color, and manage your account security."}
          </p>
        </div>
        {isSystemAdmin && (
          <div class="page-header-right">
            {isAdminUnlocked ? (
              <button
                type="button"
                data-tour="admin-pin-unlock"
                class="btn btn-sm"
                onClick={() => void onLockAdminPin()}
              >
                <Unlock size={14} /> Lock Admin PIN
              </button>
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
              onClick={() => navigateToSlug("account")}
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
        activeSlug !== "account" && (
          <div class="default-password-banner" role="status">
            <ShieldCheck size={16} />
            <span>
              <strong>Recommended for Administrators:</strong> Protect your account with Two-Factor Authentication
              (TOTP) and 8 backup recovery codes in{" "}
              <button
                type="button"
                class="btn-link-inline"
                onClick={() => navigateToSlug("account")}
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

      {/* Mobile sticky grouped dropdown navigation bar */}
      <div class="settings-mobile-nav-bar" aria-label="Settings navigation">
        <label htmlFor="settings-mobile-nav-select" class="settings-mobile-nav-label">
          Section
        </label>
        <select
          id="settings-mobile-nav-select"
          class="settings-mobile-nav-select"
          value={activeSlug}
          onChange={(e) => navigateToSlug((e.target as HTMLSelectElement).value as SettingsPageSlug)}
        >
          {visibleGroups.map((group) => (
            <optgroup key={group.id} label={group.title}>
              {group.items.map((item) => (
                <option key={item.slug} value={item.slug}>
                  {item.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>

      <div class="settings-shell" data-tour="settings-customization-access">
        {/* Desktop grouped sticky left rail */}
        <aside class="settings-rail" aria-label="Settings sections">
          {visibleGroups.map((group, idx) => (
            <div key={group.id} class={`settings-rail-group${idx > 0 ? " has-sep" : ""}`}>
              <div class="settings-rail-group-title">{group.title}</div>
              <div class="settings-rail-list">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = activeSlug === item.slug;
                  return (
                    <button
                      key={item.slug}
                      type="button"
                      data-tour={item.legacyTourId ? `settings-tab-${item.legacyTourId}` : `settings-tab-${item.slug}`}
                      aria-current={active ? "page" : undefined}
                      class={`settings-rail-item${active ? " is-active" : ""}`}
                      onClick={() => navigateToSlug(item.slug)}
                    >
                      <Icon size={15} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </aside>

        <div class="settings-content-pane">
          <div class="settings-pane-header">
            <h2>{activeItem.label}</h2>
            <p class="text-muted">{activeItem.description}</p>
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
