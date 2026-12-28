import {
  Bell,
  Building2,
  CreditCard,
  FileSpreadsheet,
  History,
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

export type SettingsPageSlug =
  // Group 1: Personal
  | "preferences"
  | "account"
  // Group 2: Company & Finance
  | "company-branding"
  | "billing"
  | "payments"
  | "accounting"
  // Group 3: Operations
  | "service-types"
  | "ticket-statuses"
  | "field-app"
  | "fields-tags"
  // Group 4: Communications
  | "channels"
  | "templates"
  | "google-reviews"
  // Group 5: Integrations & System
  | "ai-intake"
  | "maps-routing"
  | "browser-bridge"
  | "webhooks"
  | "users-roles"
  | "audit-log";

export type SettingsGroupId =
  | "personal"
  | "company-finance"
  | "operations"
  | "communications"
  | "integrations-system";

export interface SettingsNavItem {
  slug: SettingsPageSlug;
  label: string;
  description: string;
  group: SettingsGroupId;
  icon: typeof Palette;
  access: "all" | "settings" | "admin" | "users";
  legacyTourId?: string;
}

export interface SettingsNavGroup {
  id: SettingsGroupId;
  title: string;
  items: SettingsNavItem[];
}

export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroup[] = [
  {
    id: "personal",
    title: "Personal",
    items: [
      {
        slug: "preferences",
        label: "My Preferences",
        description: "Color mode, interface density, keyboard shortcuts, personal accent override, and offline storage.",
        group: "personal",
        icon: Palette,
        access: "all",
        legacyTourId: "appearance",
      },
      {
        slug: "account",
        label: "Account & Security",
        description: "Signed-in profile, password, recovery email, two-factor authentication, active devices, and Admin PIN.",
        group: "personal",
        icon: UserCog,
        access: "all",
        legacyTourId: "account",
      },
    ],
  },
  {
    id: "company-finance",
    title: "Company & Finance",
    items: [
      {
        slug: "company-branding",
        label: "Company & Branding",
        description: "Logos, favicon, primary brand accent color, browser title suffix, and company contact identity.",
        group: "company-finance",
        icon: Building2,
        access: "settings",
        legacyTourId: "branding",
      },
      {
        slug: "billing",
        label: "Billing, Tax & Numbering",
        description: "Default tax rate, payment terms, currency symbol, credit tax rules, and job/invoice/quote prefixes.",
        group: "company-finance",
        icon: Receipt,
        access: "settings",
      },
      {
        slug: "payments",
        label: "Payments (Stripe)",
        description: "Stripe Connect Standard, Tap to Pay Terminal locations, and manual API key vault (BYOK).",
        group: "company-finance",
        icon: CreditCard,
        access: "settings",
      },
      {
        slug: "accounting",
        label: "Accounting (Bigcapital)",
        description: "Bigcapital ledger connection, invoice/customer/payment sync, and failed queue diagnostics.",
        group: "company-finance",
        icon: Landmark,
        access: "admin",
        legacyTourId: "accounting",
      },
    ],
  },
  {
    id: "operations",
    title: "Operations",
    items: [
      {
        slug: "service-types",
        label: "Service Types & Templates",
        description: "Service catalog categories, flat-rate labor defaults, and reusable job templates.",
        group: "operations",
        icon: Wrench,
        access: "settings",
        legacyTourId: "services",
      },
      {
        slug: "ticket-statuses",
        label: "Ticket Statuses",
        description: "Workflow stages, dispatch lifecycle triggers, timer behavior, and custom status badges.",
        group: "operations",
        icon: SlidersHorizontal,
        access: "admin",
        legacyTourId: "ticket-statuses",
      },
      {
        slug: "field-app",
        label: "Field App & Devices",
        description: "Workspace pairing QR code, one-tap field quick-note presets, and self-hosted Android APK distribution.",
        group: "operations",
        icon: Smartphone,
        access: "settings",
        legacyTourId: "mobile",
      },
      {
        slug: "fields-tags",
        label: "Fields & Tags",
        description: "Core field labels, dispatch source options, custom fields, conditional visibility, and admin tags.",
        group: "operations",
        icon: Tag,
        access: "admin",
        legacyTourId: "customization",
      },
    ],
  },
  {
    id: "communications",
    title: "Communications",
    items: [
      {
        slug: "channels",
        label: "Channels (Email & SMS)",
        description: "SMS and Email relay delivery hooks plus direct SMTP server credentials and test email delivery.",
        group: "communications",
        icon: Mail,
        access: "admin",
        legacyTourId: "comms",
      },
      {
        slug: "templates",
        label: "Templates & Automations",
        description: "Customer notification templates with inline Email and SMS auto-send controls and dynamic tokens.",
        group: "communications",
        icon: Bell,
        access: "admin",
      },
      {
        slug: "google-reviews",
        label: "Google Reviews",
        description: "Automated post-service review invitations, delay cadence, templates, and FTC/Google policy settings.",
        group: "communications",
        icon: Star,
        access: "admin",
      },
    ],
  },
  {
    id: "integrations-system",
    title: "Integrations & System",
    items: [
      {
        slug: "ai-intake",
        label: "AI & Rapid Intake",
        description: "AI Document Parser provider mode, model, encrypted API key vault, presets, and ingestion logs.",
        group: "integrations-system",
        icon: Sparkles,
        access: "settings",
        legacyTourId: "field",
      },
      {
        slug: "maps-routing",
        label: "Maps & Routing",
        description: "OpenStreetMap + Leaflet vs. Google Maps Platform geocoding, autocomplete, and route optimization.",
        group: "integrations-system",
        icon: MapIcon,
        access: "settings",
      },
      {
        slug: "browser-bridge",
        label: "Browser Bridge",
        description: "Chrome extension toggle, unpacked download, access tokens, and warranty portal selector profiles.",
        group: "integrations-system",
        icon: Plug,
        access: "admin",
        legacyTourId: "bridge",
      },
      {
        slug: "webhooks",
        label: "Webhooks & API",
        description: "Automated lifecycle webhooks for Zapier, Make, n8n, or custom CRMs plus recent delivery logs.",
        group: "integrations-system",
        icon: Webhook,
        access: "settings",
      },
      {
        slug: "users-roles",
        label: "Users & Roles",
        description: "Staff accounts, role permission ceilings, per-user overrides, and active device sessions.",
        group: "integrations-system",
        icon: ShieldCheck,
        access: "users",
        legacyTourId: "access",
      },
      {
        slug: "audit-log",
        label: "Audit Log & Data",
        description: "Unified security, compliance, billing/credit, and role audit trail with search and CSV export.",
        group: "integrations-system",
        icon: History,
        access: "admin",
      },
    ],
  },
] as const;

export const ALL_SETTINGS_ITEMS: readonly SettingsNavItem[] = SETTINGS_NAV_GROUPS.flatMap((g) => g.items);

const VALID_SLUGS = new Set<string>(ALL_SETTINGS_ITEMS.map((i) => i.slug));

const LEGACY_TAB_ALIAS_MAP: Record<string, SettingsPageSlug> = {
  // Legacy horizontal tab IDs
  appearance: "preferences",
  "my-preferences": "preferences",
  account: "account",
  "account-security": "account",
  branding: "company-branding",
  company: "company-branding",
  "company-branding": "company-branding",
  billing: "billing",
  "billing-tax": "billing",
  payments: "payments",
  stripe: "payments",
  accounting: "accounting",
  bigcapital: "accounting",
  services: "service-types",
  "service-types": "service-types",
  "ticket-statuses": "ticket-statuses",
  statuses: "ticket-statuses",
  mobile: "field-app",
  "mobile-app": "field-app",
  "field-app": "field-app",
  customization: "fields-tags",
  "fields-tags": "fields-tags",
  comms: "channels",
  channels: "channels",
  templates: "templates",
  "templates-automations": "templates",
  reviews: "google-reviews",
  "google-reviews": "google-reviews",
  field: "ai-intake",
  ai: "ai-intake",
  "ai-intake": "ai-intake",
  maps: "maps-routing",
  "maps-routing": "maps-routing",
  bridge: "browser-bridge",
  "browser-bridge": "browser-bridge",
  webhooks: "webhooks",
  "webhooks-api": "webhooks",
  access: "users-roles",
  users: "users-roles",
  roles: "users-roles",
  "users-roles": "users-roles",
  audit: "audit-log",
  "audit-log": "audit-log",
};

export function resolveSettingsSlug(raw?: string | null): SettingsPageSlug {
  const clean = (raw || "").trim().toLowerCase();
  if (!clean) return "preferences";
  if (VALID_SLUGS.has(clean)) return clean as SettingsPageSlug;
  return LEGACY_TAB_ALIAS_MAP[clean] || "preferences";
}

export function canAccessSettingsItem(
  item: SettingsNavItem,
  perms: {
    canManageSettings: boolean;
    isSystemAdmin: boolean;
    canManageUsers: boolean;
  },
): boolean {
  if (item.access === "all") return true;
  if (item.access === "users") return perms.canManageUsers;
  if (item.access === "admin") return perms.isSystemAdmin;
  return perms.canManageSettings;
}

export function getVisibleSettingsGroups(perms: {
  canManageSettings: boolean;
  isSystemAdmin: boolean;
  canManageUsers: boolean;
}): SettingsNavGroup[] {
  return SETTINGS_NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => canAccessSettingsItem(item, perms)),
  })).filter((group) => group.items.length > 0);
}

export function getSettingsItemBySlug(slug: SettingsPageSlug): SettingsNavItem {
  return ALL_SETTINGS_ITEMS.find((i) => i.slug === slug) || ALL_SETTINGS_ITEMS[0];
}

// Re-export FileSpreadsheet reference safeguard if ever needed for templates
export { FileSpreadsheet };
