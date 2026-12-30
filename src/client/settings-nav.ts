import {
  Bell,
  Building2,
  CreditCard,
  Landmark,
  Mail,
  Map as MapIcon,
  Palette,
  Plug,
  Receipt,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Star,
  Tag,
  UserCog,
  Webhook,
  Wrench,
} from "lucide-preact";

export type SettingsTopTabId =
  | "preferences"
  | "account"
  | "company"
  | "billing"
  | "workflow"
  | "fields-tags"
  | "communications"
  | "field-app"
  | "integrations";

export type BillingSubTabId = "tax" | "payments" | "accounting" | "payers";
export type WorkflowSubTabId = "services" | "statuses";
export type CommunicationsSubTabId = "channels" | "templates" | "reviews";
export type IntegrationsSubTabId = "ai" | "maps" | "browser-bridge" | "webhooks";

export type SettingsSubTabId =
  | BillingSubTabId
  | WorkflowSubTabId
  | CommunicationsSubTabId
  | IntegrationsSubTabId;

export type SettingsAccessLevel = "all" | "settings" | "admin";

export interface SettingsAccessPerms {
  canManageSettings: boolean;
  isSystemAdmin: boolean;
  canManageUsers?: boolean;
}

export interface SettingsSubTabDef {
  id: SettingsSubTabId;
  label: string;
  description: string;
  path: string;
  icon: typeof Palette;
  access: SettingsAccessLevel;
  legacyTourId?: string;
}

export interface SettingsTopTabDef {
  id: SettingsTopTabId;
  label: string;
  description: string;
  section: "personal" | "workspace";
  defaultPath: string;
  icon: typeof Palette;
  access: SettingsAccessLevel;
  legacyTourId?: string;
  subTabs?: readonly SettingsSubTabDef[];
}

export const SETTINGS_TOP_TABS: readonly SettingsTopTabDef[] = [
  {
    id: "preferences",
    label: "Preferences",
    description: "Color mode, interface density, personal accent override, keyboard shortcuts, and offline storage.",
    section: "personal",
    defaultPath: "/settings/preferences",
    icon: Palette,
    access: "all",
    legacyTourId: "appearance",
  },
  {
    id: "account",
    label: "Account",
    description: "Signed-in profile, password, recovery email, two-factor authentication, active devices, and Admin PIN.",
    section: "personal",
    defaultPath: "/settings/account",
    icon: UserCog,
    access: "all",
    legacyTourId: "account",
  },
  {
    id: "company",
    label: "Company & Brand",
    description: "Logos, favicon, primary brand accent color, browser title suffix, and legal/dispatch company identity.",
    section: "workspace",
    defaultPath: "/settings/company",
    icon: Building2,
    access: "settings",
    legacyTourId: "branding",
  },
  {
    id: "billing",
    label: "Billing & Accounting",
    description: "Tax rules, document numbering and terms, Stripe payments, and Bigcapital accounting sync.",
    section: "workspace",
    defaultPath: "/settings/billing/tax",
    icon: Receipt,
    access: "settings",
    subTabs: [
      {
        id: "tax",
        label: "Tax & Documents",
        description: "Default tax rate, parts/labor taxability, multi-zone tax rates, prefixes, starting sequence numbers, and legal terms.",
        path: "/settings/billing/tax",
        icon: Receipt,
        access: "settings",
      },
      {
        id: "payments",
        label: "Payments (Stripe)",
        description: "Stripe Connect Standard, Tap to Pay Terminal locations, Scan-to-Pay QR checkout, and manual API key vault (BYOK).",
        path: "/settings/billing/payments",
        icon: CreditCard,
        access: "settings",
      },
      {
        id: "accounting",
        label: "Accounting (Bigcapital)",
        description: "Bigcapital ledger connection, Chart of Accounts mapping, invoice/customer/payment sync, and failed queue diagnostics.",
        path: "/settings/billing/accounting",
        icon: Landmark,
        access: "admin",
        legacyTourId: "accounting",
      },
      {
        id: "payers",
        label: "Payers & Warranties",
        description: "Master switch for third-party payers, warranty claim profiles, auto-trigger rules, split billing, and OEM Distributor RMA staging.",
        path: "/settings/billing/payers",
        icon: ShieldCheck,
        access: "admin",
      },
    ],
  },
  {
    id: "workflow",
    label: "Job Workflow",
    description: "Service catalog, append-only industry presets, job templates, ticket statuses, and field quick-note chips.",
    section: "workspace",
    defaultPath: "/settings/workflow/services",
    icon: Wrench,
    access: "settings",
    legacyTourId: "services",
    subTabs: [
      {
        id: "services",
        label: "Services & Templates",
        description: "Service types, flat-rate labor defaults, append-only industry preset packs, and reusable job templates.",
        path: "/settings/workflow/services",
        icon: Wrench,
        access: "settings",
        legacyTourId: "services",
      },
      {
        id: "statuses",
        label: "Statuses & HUD Chips",
        description: "Workflow stages, dispatch lifecycle triggers, timer behavior, custom badges, and one-tap Field Quick-Note Presets.",
        path: "/settings/workflow/statuses",
        icon: SlidersHorizontal,
        access: "admin",
        legacyTourId: "ticket-statuses",
      },
    ],
  },
  {
    id: "fields-tags",
    label: "Fields & Tags",
    description: "Core field labels, dispatch source options, custom fields, conditional visibility, Portal/PDF flags, and custom tags.",
    section: "workspace",
    defaultPath: "/settings/fields-tags",
    icon: Tag,
    access: "admin",
    legacyTourId: "customization",
  },
  {
    id: "communications",
    label: "Communications",
    description: "Email & SMS delivery channels, automated customer notification templates, and Google Reviews.",
    section: "workspace",
    defaultPath: "/settings/communications/channels",
    icon: Mail,
    access: "admin",
    legacyTourId: "comms",
    subTabs: [
      {
        id: "channels",
        label: "Channels",
        description: "Managed vs. Custom Email & SMS delivery modes, direct SMTP credentials, webhook relays, and test sends.",
        path: "/settings/communications/channels",
        icon: Mail,
        access: "admin",
        legacyTourId: "comms",
      },
      {
        id: "templates",
        label: "Templates",
        description: "Customer notification templates with inline Email and SMS auto-send controls, status badges, and dynamic tokens.",
        path: "/settings/communications/templates",
        icon: Bell,
        access: "admin",
      },
      {
        id: "reviews",
        label: "Google Reviews",
        description: "Automated post-service review invitations, delay cadence, templates, and Google/FTC policy settings.",
        path: "/settings/communications/reviews",
        icon: Star,
        access: "admin",
      },
    ],
  },
  {
    id: "field-app",
    label: "Field App",
    description: "Workspace pairing QR code, photo compression, GPS tracking policy, and self-hosted Android APK distribution.",
    section: "workspace",
    defaultPath: "/settings/field-app",
    icon: Smartphone,
    access: "settings",
    legacyTourId: "mobile",
  },
  {
    id: "integrations",
    label: "Integrations",
    description: "AI Document Intake, Maps & Routing, Chrome Browser Bridge, and automated lifecycle webhooks.",
    section: "workspace",
    defaultPath: "/settings/integrations/ai",
    icon: Sparkles,
    access: "settings",
    legacyTourId: "field",
    subTabs: [
      {
        id: "ai",
        label: "AI & Intake",
        description: "Managed AI Gateway vs. BYOK direct provider keys, Pre-Call PII Redaction, document parser config, and ingestion logs.",
        path: "/settings/integrations/ai",
        icon: Sparkles,
        access: "settings",
        legacyTourId: "field",
      },
      {
        id: "maps",
        label: "Maps & Routing",
        description: "OpenStreetMap + Leaflet + Nominatim vs. Google Maps Platform geocoding, autocomplete, and route optimization.",
        path: "/settings/integrations/maps",
        icon: MapIcon,
        access: "settings",
      },
      {
        id: "browser-bridge",
        label: "Browser Bridge",
        description: "Chrome extension toggle, Manifest V3 ZIP download, named access tokens, and warranty portal selector profiles.",
        path: "/settings/integrations/browser-bridge",
        icon: Plug,
        access: "admin",
        legacyTourId: "bridge",
      },
      {
        id: "webhooks",
        label: "Webhooks",
        description: "Automated lifecycle webhooks for Zapier, Make, n8n, or custom CRMs plus recent event delivery logs.",
        path: "/settings/integrations/webhooks",
        icon: Webhook,
        access: "settings",
      },
    ],
  },
] as const;

export function hasSettingsAccess(access: SettingsAccessLevel, perms: SettingsAccessPerms): boolean {
  if (access === "all") return true;
  if (access === "admin") return perms.isSystemAdmin;
  return perms.canManageSettings || perms.isSystemAdmin;
}

export function getVisibleSettingsTabs(perms: SettingsAccessPerms): SettingsTopTabDef[] {
  return SETTINGS_TOP_TABS.map((tab) => {
    if (!hasSettingsAccess(tab.access, perms)) return null;
    if (!tab.subTabs) return tab;
    const allowedSubTabs = tab.subTabs.filter((sub) => hasSettingsAccess(sub.access, perms));
    if (allowedSubTabs.length === 0) return null;
    return {
      ...tab,
      defaultPath: allowedSubTabs[0].path,
      subTabs: allowedSubTabs,
    };
  }).filter((t): t is SettingsTopTabDef => t !== null);
}

export function getSettingsTabDef(tabId: SettingsTopTabId): SettingsTopTabDef {
  return SETTINGS_TOP_TABS.find((t) => t.id === tabId) || SETTINGS_TOP_TABS[0];
}

export type ResolvedSettingsRoute =
  | {
      kind: "external";
      path: "/users-roles" | "/audit-log";
    }
  | {
      kind: "settings";
      tab: SettingsTopTabId;
      subTab: SettingsSubTabId | null;
      canonicalPath: string;
      needsRedirect: boolean;
    };

const LEGACY_REDIRECT_MAP: Record<string, ResolvedSettingsRoute> = {
  // Standalone ADMIN pages moved out of Settings
  "users-roles": { kind: "external", path: "/users-roles" },
  users: { kind: "external", path: "/users-roles" },
  roles: { kind: "external", path: "/users-roles" },
  access: { kind: "external", path: "/users-roles" },
  "audit-log": { kind: "external", path: "/audit-log" },
  audit: { kind: "external", path: "/audit-log" },

  // Tab 1: Preferences
  "": { kind: "settings", tab: "preferences", subTab: null, canonicalPath: "/settings/preferences", needsRedirect: true },
  preferences: { kind: "settings", tab: "preferences", subTab: null, canonicalPath: "/settings/preferences", needsRedirect: false },
  appearance: { kind: "settings", tab: "preferences", subTab: null, canonicalPath: "/settings/preferences", needsRedirect: true },
  "my-preferences": { kind: "settings", tab: "preferences", subTab: null, canonicalPath: "/settings/preferences", needsRedirect: true },

  // Tab 2: Account
  account: { kind: "settings", tab: "account", subTab: null, canonicalPath: "/settings/account", needsRedirect: false },
  "account-security": { kind: "settings", tab: "account", subTab: null, canonicalPath: "/settings/account", needsRedirect: true },

  // Tab 3: Company & Brand
  company: { kind: "settings", tab: "company", subTab: null, canonicalPath: "/settings/company", needsRedirect: false },
  "company-branding": { kind: "settings", tab: "company", subTab: null, canonicalPath: "/settings/company", needsRedirect: true },
  branding: { kind: "settings", tab: "company", subTab: null, canonicalPath: "/settings/company", needsRedirect: true },

  // Tab 4: Billing & Accounting
  billing: { kind: "settings", tab: "billing", subTab: "tax", canonicalPath: "/settings/billing/tax", needsRedirect: true },
  "billing/tax": { kind: "settings", tab: "billing", subTab: "tax", canonicalPath: "/settings/billing/tax", needsRedirect: false },
  "billing-tax": { kind: "settings", tab: "billing", subTab: "tax", canonicalPath: "/settings/billing/tax", needsRedirect: true },
  "billing/payments": { kind: "settings", tab: "billing", subTab: "payments", canonicalPath: "/settings/billing/payments", needsRedirect: false },
  payments: { kind: "settings", tab: "billing", subTab: "payments", canonicalPath: "/settings/billing/payments", needsRedirect: true },
  stripe: { kind: "settings", tab: "billing", subTab: "payments", canonicalPath: "/settings/billing/payments", needsRedirect: true },
  "billing/accounting": { kind: "settings", tab: "billing", subTab: "accounting", canonicalPath: "/settings/billing/accounting", needsRedirect: false },
  accounting: { kind: "settings", tab: "billing", subTab: "accounting", canonicalPath: "/settings/billing/accounting", needsRedirect: true },
  bigcapital: { kind: "settings", tab: "billing", subTab: "accounting", canonicalPath: "/settings/billing/accounting", needsRedirect: true },
  "billing/payers": { kind: "settings", tab: "billing", subTab: "payers", canonicalPath: "/settings/billing/payers", needsRedirect: false },
  payers: { kind: "settings", tab: "billing", subTab: "payers", canonicalPath: "/settings/billing/payers", needsRedirect: true },
  warranties: { kind: "settings", tab: "billing", subTab: "payers", canonicalPath: "/settings/billing/payers", needsRedirect: true },

  // Tab 5: Job Workflow
  workflow: { kind: "settings", tab: "workflow", subTab: "services", canonicalPath: "/settings/workflow/services", needsRedirect: true },
  "workflow/services": { kind: "settings", tab: "workflow", subTab: "services", canonicalPath: "/settings/workflow/services", needsRedirect: false },
  "service-types": { kind: "settings", tab: "workflow", subTab: "services", canonicalPath: "/settings/workflow/services", needsRedirect: true },
  services: { kind: "settings", tab: "workflow", subTab: "services", canonicalPath: "/settings/workflow/services", needsRedirect: true },
  "workflow/statuses": { kind: "settings", tab: "workflow", subTab: "statuses", canonicalPath: "/settings/workflow/statuses", needsRedirect: false },
  "ticket-statuses": { kind: "settings", tab: "workflow", subTab: "statuses", canonicalPath: "/settings/workflow/statuses", needsRedirect: true },
  statuses: { kind: "settings", tab: "workflow", subTab: "statuses", canonicalPath: "/settings/workflow/statuses", needsRedirect: true },

  // Tab 6: Fields & Tags
  "fields-tags": { kind: "settings", tab: "fields-tags", subTab: null, canonicalPath: "/settings/fields-tags", needsRedirect: false },
  customization: { kind: "settings", tab: "fields-tags", subTab: null, canonicalPath: "/settings/fields-tags", needsRedirect: true },

  // Tab 7: Communications
  communications: { kind: "settings", tab: "communications", subTab: "channels", canonicalPath: "/settings/communications/channels", needsRedirect: true },
  "communications/channels": { kind: "settings", tab: "communications", subTab: "channels", canonicalPath: "/settings/communications/channels", needsRedirect: false },
  channels: { kind: "settings", tab: "communications", subTab: "channels", canonicalPath: "/settings/communications/channels", needsRedirect: true },
  comms: { kind: "settings", tab: "communications", subTab: "channels", canonicalPath: "/settings/communications/channels", needsRedirect: true },
  "communications/templates": { kind: "settings", tab: "communications", subTab: "templates", canonicalPath: "/settings/communications/templates", needsRedirect: false },
  templates: { kind: "settings", tab: "communications", subTab: "templates", canonicalPath: "/settings/communications/templates", needsRedirect: true },
  "templates-automations": { kind: "settings", tab: "communications", subTab: "templates", canonicalPath: "/settings/communications/templates", needsRedirect: true },
  "communications/reviews": { kind: "settings", tab: "communications", subTab: "reviews", canonicalPath: "/settings/communications/reviews", needsRedirect: false },
  "google-reviews": { kind: "settings", tab: "communications", subTab: "reviews", canonicalPath: "/settings/communications/reviews", needsRedirect: true },
  reviews: { kind: "settings", tab: "communications", subTab: "reviews", canonicalPath: "/settings/communications/reviews", needsRedirect: true },

  // Tab 8: Field App
  "field-app": { kind: "settings", tab: "field-app", subTab: null, canonicalPath: "/settings/field-app", needsRedirect: false },
  mobile: { kind: "settings", tab: "field-app", subTab: null, canonicalPath: "/settings/field-app", needsRedirect: true },
  "mobile-app": { kind: "settings", tab: "field-app", subTab: null, canonicalPath: "/settings/field-app", needsRedirect: true },

  // Tab 9: Integrations
  integrations: { kind: "settings", tab: "integrations", subTab: "ai", canonicalPath: "/settings/integrations/ai", needsRedirect: true },
  "integrations/ai": { kind: "settings", tab: "integrations", subTab: "ai", canonicalPath: "/settings/integrations/ai", needsRedirect: false },
  "ai-intake": { kind: "settings", tab: "integrations", subTab: "ai", canonicalPath: "/settings/integrations/ai", needsRedirect: true },
  field: { kind: "settings", tab: "integrations", subTab: "ai", canonicalPath: "/settings/integrations/ai", needsRedirect: true },
  ai: { kind: "settings", tab: "integrations", subTab: "ai", canonicalPath: "/settings/integrations/ai", needsRedirect: true },
  "integrations/maps": { kind: "settings", tab: "integrations", subTab: "maps", canonicalPath: "/settings/integrations/maps", needsRedirect: false },
  "maps-routing": { kind: "settings", tab: "integrations", subTab: "maps", canonicalPath: "/settings/integrations/maps", needsRedirect: true },
  maps: { kind: "settings", tab: "integrations", subTab: "maps", canonicalPath: "/settings/integrations/maps", needsRedirect: true },
  "integrations/browser-bridge": { kind: "settings", tab: "integrations", subTab: "browser-bridge", canonicalPath: "/settings/integrations/browser-bridge", needsRedirect: false },
  "browser-bridge": { kind: "settings", tab: "integrations", subTab: "browser-bridge", canonicalPath: "/settings/integrations/browser-bridge", needsRedirect: true },
  bridge: { kind: "settings", tab: "integrations", subTab: "browser-bridge", canonicalPath: "/settings/integrations/browser-bridge", needsRedirect: true },
  "integrations/webhooks": { kind: "settings", tab: "integrations", subTab: "webhooks", canonicalPath: "/settings/integrations/webhooks", needsRedirect: false },
  webhooks: { kind: "settings", tab: "integrations", subTab: "webhooks", canonicalPath: "/settings/integrations/webhooks", needsRedirect: true },
  "webhooks-api": { kind: "settings", tab: "integrations", subTab: "webhooks", canonicalPath: "/settings/integrations/webhooks", needsRedirect: true },
};

/**
 * Resolves any `/settings/<subPath>` or legacy `?tab=...` / `?stripe_connect=...` query
 * into either a standalone ADMIN page redirect (`/users-roles`, `/audit-log`) or a canonical
 * 9-tab Settings destination.
 */
export function resolveSettingsRoute(
  rawSubPath?: string | null,
  rawSearch?: string | null,
): ResolvedSettingsRoute {
  const params = new URLSearchParams(rawSearch || "");
  if (params.get("stripe_connect")) {
    const cleanCurrent = (rawSubPath || "").trim().replace(/^\/+|\/+$/g, "").toLowerCase();
    return {
      kind: "settings",
      tab: "billing",
      subTab: "payments",
      canonicalPath: "/settings/billing/payments",
      needsRedirect: cleanCurrent !== "billing/payments",
    };
  }

  const cleanSub = (rawSubPath || "").trim().replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!cleanSub && params.get("tab")) {
    const legacyTab = (params.get("tab") || "").trim().toLowerCase();
    const mapped = LEGACY_REDIRECT_MAP[legacyTab];
    if (mapped) {
      return mapped.kind === "external"
        ? mapped
        : { ...mapped, needsRedirect: true };
    }
  }

  const mapped = LEGACY_REDIRECT_MAP[cleanSub];
  if (mapped) return mapped;

  // Fallback for unrecognized sub-paths under a known parent tab (e.g. /settings/billing/unknown)
  const firstSeg = cleanSub.split("/")[0] || "";
  const parentFallback = LEGACY_REDIRECT_MAP[firstSeg];
  if (parentFallback) {
    return parentFallback.kind === "external"
      ? parentFallback
      : { ...parentFallback, needsRedirect: true };
  }

  return {
    kind: "settings",
    tab: "preferences",
    subTab: null,
    canonicalPath: "/settings/preferences",
    needsRedirect: true,
  };
}
