export type PermissionGroup = "tab" | "action";

export type PermissionKey =
  // Group A: Tab & Screen Visibility
  | "tab.dispatch"
  | "tab.jobs"
  | "tab.customers"
  | "tab.inventory"
  | "tab.boxes"
  | "tab.rmas"
  | "tab.pricebook"
  | "tab.recurring"
  | "tab.analytics"
  | "tab.ai_import"
  | "tab.settings"
  | "can_access_accounting"
  // Group B: Operational & Financial Actions
  | "action.jobs.create_edit"
  | "action.jobs.assign_dispatch"
  | "action.jobs.dispatch_notes"
  | "action.field_assignable"
  | "action.fleet.manage_technicians"
  | "action.fleet.manage_vans"
  | "action.fleet.manage_warehouses"
  | "action.dispatch.view_live_location"
  | "action.jobs.delete"
  | "action.inventory.receive_mint"
  | "action.inventory.manage_boxes"
  | "action.inventory.scan_use"
  | "action.inventory.manage_rmas"
  | "action.financials.view_costs"
  | "action.view_part_cost"
  | "action.quotes.create_send"
  | "action.payments.collect"
  | "action.payments.void_refund"
  | "action.invoice.apply_credit"
  | "action.timesheets.approve_pay"
  | "action.accounting.executive_kpis"
  | "action.report.publish"
  | "action.report.send"
  | "action.pricebook.edit"
  | "action.data.export"
  | "action.tags.assign"
  | "action.comms.internal_chat"
  | "action.comms.send_customer"
  | "action.users.manage";

export interface PermissionDefinition {
  key: PermissionKey;
  group: PermissionGroup;
  label: string;
  description: string;
  adminOnly?: boolean;
  /** Legacy/duplicate key superseded by a consolidated permission in the UI matrix. */
  deprecatedAliasFor?: PermissionKey;
}

export type EffectivePermissionsMap = Record<PermissionKey, boolean>;

export const PERMISSIONS_CATALOG: readonly PermissionDefinition[] = [
  // Group A: Tab & Screen Visibility
  {
    key: "tab.dispatch",
    group: "tab",
    label: "Dispatch Board & Map",
    description: "View the geospatial dispatch board, live routes, and dashboard overview.",
  },
  {
    key: "tab.jobs",
    group: "tab",
    label: "Jobs & Work Orders",
    description: "Access jobs list, schedule calendar, field HUD, and work order details.",
  },
  {
    key: "tab.customers",
    group: "tab",
    label: "Customers & Equipment",
    description: "Browse customer accounts, service sites, and serialized equipment assets.",
  },
  {
    key: "tab.inventory",
    group: "tab",
    label: "Inventory & P-xxxx Units",
    description: "View MPN catalog, warehouse/van stock, POs, and serialized P-xxxx units.",
  },
  {
    key: "tab.boxes",
    group: "tab",
    label: "BO-xxxx Parts Boxes",
    description: "View and manage BO-xxxx job parts boxes and unconfirmed tech stock.",
  },
  {
    key: "tab.rmas",
    group: "tab",
    label: "Distributor RMAs",
    description: "View distributor returns, vendor RMA authorizations, and credit tracking.",
  },
  {
    key: "tab.pricebook",
    group: "tab",
    label: "Pricebook & Quotes",
    description: "Access the flat-rate pricebook, Good-Better-Best quotes, and invoices.",
  },
  {
    key: "tab.recurring",
    group: "tab",
    label: "Recurring Maintenance",
    description: "Access recurring PM agreements and scheduled maintenance plans.",
  },
  {
    key: "tab.analytics",
    group: "tab",
    label: "Operations & Analytics",
    description: "View executive KPIs, gross margins, and technician performance metrics.",
  },
  {
    key: "tab.ai_import",
    group: "tab",
    label: "AI Document Uploader",
    description: "Upload distributor invoice PDFs/images and dispatch sheets for extraction.",
  },
  {
    key: "tab.settings",
    group: "tab",
    label: "System & AI Settings",
    description: "Access system configuration, webhooks, AI providers, and workspace defaults.",
  },
  {
    key: "can_access_accounting",
    group: "tab",
    label: "Bigcapital Accounting Workspace",
    description: "View the Accounting sidebar tab and access the integrated accounting workspace when enabled.",
  },

  // Group B: Operational & Financial Actions
  {
    key: "action.jobs.create_edit",
    group: "action",
    label: "Create & Edit Jobs",
    description: "Create new work orders, update job statuses, notes, checklists, and intake forms.",
  },
  {
    key: "action.jobs.assign_dispatch",
    group: "action",
    label: "Assign & Optimize Dispatch",
    description: "Assign technicians, drag-and-drop jobs, and optimize geospatial routes.",
  },
  {
    key: "action.jobs.dispatch_notes",
    group: "action",
    label: "Internal Dispatch Notes",
    description: "View and edit internal office scheduling notes on jobs and the Dispatch Map. Always hidden from customers, Service Reports, and Tech Field HUD.",
  },
  {
    key: "action.field_assignable",
    group: "action",
    label: "Assignable to jobs (Team & Fleet → Technicians)",
    description: "Sync user to the Team & Fleet → Technicians tab and ticket assignee dropdowns. Can be opted in per user even if off for the role.",
  },
  {
    key: "action.fleet.manage_technicians",
    group: "action",
    label: "Manage Technicians (Add, Edit & Remove)",
    description: "Add, edit, activate/deactivate, assign vans or home warehouses for, and remove technicians in Team & Fleet.",
  },
  {
    key: "action.fleet.manage_vans",
    group: "action",
    label: "Manage Vans (Add, Edit & Remove)",
    description: "Add, edit, assign technicians or warehouses to, archive/restore, and remove service vans in Team & Fleet and Materials & Vans.",
  },
  {
    key: "action.fleet.manage_warehouses",
    group: "action",
    label: "Manage Warehouses (Add, Edit & Remove)",
    description: "Add, edit, archive/restore, and remove warehouse locations in Team & Fleet and Materials & Vans.",
  },
  {
    key: "action.dispatch.view_live_location",
    group: "action",
    label: "View Live Technician Locations",
    description: "View live GPS pins and 24-hour route breadcrumbs for technicians on the Dispatch Board.",
  },
  {
    key: "action.jobs.delete",
    group: "action",
    label: "Delete Customers & Jobs",
    description: "Permanently delete customers, jobs, equipment, or core operational records.",
  },
  {
    key: "action.inventory.receive_mint",
    group: "action",
    label: "Receive POs & Mint P-xxxx",
    description: "Receive purchase orders, intake stock, approve AI invoices, and mint P-xxxx QR labels.",
  },
  {
    key: "action.inventory.manage_boxes",
    group: "action",
    label: "Manage BO-xxxx Parts Boxes",
    description: "Create BO-xxxx boxes, pick P-xxxx units, and check in returned parts at the warehouse.",
  },
  {
    key: "action.inventory.scan_use",
    group: "action",
    label: "Scan & Use Parts on Jobs",
    description: "Scan P-xxxx units or confirm parts used/unused on assigned jobs.",
  },
  {
    key: "action.inventory.manage_rmas",
    group: "action",
    label: "Manage Distributor RMAs",
    description: "Open, ship, credit, and close distributor RMA claims.",
  },
  {
    key: "action.financials.view_costs",
    group: "action",
    label: "View Wholesale Costs, Margins & Supplier Bills",
    description: "Legacy alias consolidated into View Wholesale Costs, Margins & Supplier Bills.",
    deprecatedAliasFor: "action.view_part_cost",
  },
  {
    key: "action.view_part_cost",
    group: "action",
    label: "View Wholesale Costs, Margins & Supplier Bills",
    description: "View wholesale P-xxxx unit costs, markup %, profit margins, and distributor/supplier invoice totals across Materials, Vans, Tickets, Quotes, and Parts Queue.",
  },
  {
    key: "action.quotes.create_send",
    group: "action",
    label: "Build & Send Quotes / Invoices",
    description: "Create Good-Better-Best quotes, send customer portal links, and manage invoices.",
  },
  {
    key: "action.payments.collect",
    group: "action",
    label: "Collect Payments on Tickets",
    description: "Collect Cash, Check, Stripe Card, and Scan-to-Pay QR payments inside open tickets. Voiding or refunding payments is controlled separately by Void / Refund Payments.",
  },
  {
    key: "action.payments.void_refund",
    group: "action",
    label: "Void / Refund Payments",
    description: "Void, reverse, or refund recorded ticket and invoice payments (decoupled from Collect Payments).",
  },
  {
    key: "action.invoice.apply_credit",
    group: "action",
    label: "Apply Fee / Diagnostic Credits on Draft Invoices",
    description: "Apply auditable diagnostic or prior-invoice fee credits to draft invoices (linked to a paid source invoice).",
  },
  {
    key: "action.timesheets.approve_pay",
    group: "action",
    label: "Approve Timesheets & Manage Tech Pay",
    description: "Approve or reject technician timesheets, lock payroll periods, and manage technician pay rates.",
  },
  {
    key: "action.accounting.executive_kpis",
    group: "action",
    label: "Access Bigcapital Accounting & Executive KPIs",
    description: "Access the integrated Bigcapital accounting workspace, executive revenue/margin KPIs, and financial analytics.",
  },
  {
    key: "action.report.publish",
    group: "action",
    label: "Publish / Hide Service Reports in Portal",
    description: "Control whether a ticket's Service Report PDF and photos are visible to the customer in their Customer Portal.",
  },
  {
    key: "action.report.send",
    group: "action",
    label: "Email Service Report PDF to Customer",
    description: "Generate and email the Service Report PDF to the customer (also publishes the report to the Customer Portal).",
  },
  {
    key: "action.pricebook.edit",
    group: "action",
    label: "Edit Flat-Rate Pricebook",
    description: "Add, edit, or delete pricebook items, linked MPNs, and retail pricing.",
  },
  {
    key: "action.data.export",
    group: "action",
    label: "Export Reports & CSV Data",
    description: "Download CSV exports, financial summaries, and printable PDF reports.",
  },
  {
    key: "action.tags.assign",
    group: "action",
    label: "Assign & Remove Custom Tags",
    description: "Assign or remove Admin-defined tags on jobs, customers, equipment, and inventory.",
  },
  {
    key: "action.comms.internal_chat",
    group: "action",
    label: "Internal Staff Job Chat",
    description: "Post internal staff-only messages, @mentions, and pinned handoff notes on work orders.",
  },
  {
    key: "action.comms.send_customer",
    group: "action",
    label: "Send Customer Alerts & Portal Messages",
    description: "Send template notifications (On My Way, reminders) and reply to customers in portal threads.",
  },
  {
    key: "action.users.manage",
    group: "action",
    label: "Manage Users, Roles & Permissions",
    description: "Create users, configure role presets, override permissions, and revoke sessions.",
    adminOnly: true,
  },
] as const;

export const VISIBLE_PERMISSIONS_CATALOG: readonly PermissionDefinition[] = PERMISSIONS_CATALOG.filter(
  (p) => !p.deprecatedAliasFor,
);

export type PermissionUiCategoryId =
  | "navigation"
  | "dispatch_jobs"
  | "inventory_parts"
  | "billing_finance"
  | "admin_security";

export interface PermissionUiGroup {
  id: PermissionUiCategoryId;
  title: string;
  description: string;
  keys: readonly PermissionKey[];
}

export const PERMISSION_UI_GROUPS: readonly PermissionUiGroup[] = [
  {
    id: "navigation",
    title: "Navigation & Screens",
    description: "Controls which workspace tabs and primary modules appear in the sidebar.",
    keys: [
      "tab.dispatch",
      "tab.jobs",
      "tab.customers",
      "tab.inventory",
      "tab.boxes",
      "tab.rmas",
      "tab.pricebook",
      "tab.recurring",
      "tab.analytics",
      "tab.ai_import",
      "tab.settings",
      "can_access_accounting",
    ],
  },
  {
    id: "dispatch_jobs",
    title: "Dispatch & Jobs",
    description: "Work order creation, technician scheduling, fleet management, reports, and messaging.",
    keys: [
      "action.jobs.create_edit",
      "action.jobs.assign_dispatch",
      "action.jobs.dispatch_notes",
      "action.field_assignable",
      "action.fleet.manage_technicians",
      "action.fleet.manage_vans",
      "action.fleet.manage_warehouses",
      "action.dispatch.view_live_location",
      "action.jobs.delete",
      "action.tags.assign",
      "action.comms.internal_chat",
      "action.comms.send_customer",
      "action.report.publish",
      "action.report.send",
    ],
  },
  {
    id: "inventory_parts",
    title: "Inventory & Parts",
    description: "PO receiving, P-xxxx QR minting, BO-xxxx parts boxes, field scanning, and vendor RMAs.",
    keys: [
      "action.inventory.receive_mint",
      "action.inventory.manage_boxes",
      "action.inventory.scan_use",
      "action.inventory.manage_rmas",
    ],
  },
  {
    id: "billing_finance",
    title: "Billing & Finance",
    description: "Wholesale cost visibility, quotes, payment collection, credits, pricebook, and exports.",
    keys: [
      "action.view_part_cost",
      "action.quotes.create_send",
      "action.payments.collect",
      "action.payments.void_refund",
      "action.invoice.apply_credit",
      "action.timesheets.approve_pay",
      "action.accounting.executive_kpis",
      "action.pricebook.edit",
      "action.data.export",
    ],
  },
  {
    id: "admin_security",
    title: "Admin & Security",
    description: "Staff accounts, role permission ceilings, per-user overrides, and session revocation.",
    keys: ["action.users.manage"],
  },
] as const;

export const WHOLESALE_COST_PRIMARY_KEY: PermissionKey = "action.view_part_cost";
export const WHOLESALE_COST_LEGACY_KEY: PermissionKey = "action.financials.view_costs";

export const ALL_PERMISSION_KEYS: readonly PermissionKey[] = PERMISSIONS_CATALOG.map((p) => p.key);

export const PERMISSION_KEY_SET = new Set<string>(ALL_PERMISSION_KEYS);

/**
 * Keeps the consolidated wholesale cost permission (`action.view_part_cost`) and its legacy
 * alias (`action.financials.view_costs`) in sync whenever roles or overrides are edited.
 */
export function syncConsolidatedPermissionRecord<T extends Record<string, boolean>>(input: T): T {
  const out: Record<string, boolean> = { ...input };
  const hasPrimary = typeof out[WHOLESALE_COST_PRIMARY_KEY] === "boolean";
  const hasLegacy = typeof out[WHOLESALE_COST_LEGACY_KEY] === "boolean";
  if (hasPrimary) {
    out[WHOLESALE_COST_LEGACY_KEY] = out[WHOLESALE_COST_PRIMARY_KEY];
  } else if (hasLegacy) {
    out[WHOLESALE_COST_PRIMARY_KEY] = out[WHOLESALE_COST_LEGACY_KEY];
  }
  return out as T;
}

export function isValidPermissionKey(key: string): key is PermissionKey {
  return PERMISSION_KEY_SET.has(key);
}

export function buildEmptyPermissionsMap(defaultValue = false): EffectivePermissionsMap {
  const map = {} as EffectivePermissionsMap;
  for (const key of ALL_PERMISSION_KEYS) {
    map[key] = defaultValue;
  }
  return map;
}

/**
 * Permissions that may be opted ON at the individual user level even when disabled on the role.
 * Security and financial permissions still follow strict role-ceiling enforcement.
 */
export const USER_OPT_IN_PERMISSION_KEYS = new Set<PermissionKey>(["action.field_assignable"]);

export function canUserOptInAboveRole(key: PermissionKey): boolean {
  return USER_OPT_IN_PERMISSION_KEYS.has(key);
}

/**
 * Effective Permission Resolution:
 * - Strict role-ceiling by default: effective = (role === true) && (userOverride !== false)
 * - Opt-in capable permissions (e.g. action.field_assignable): explicit user override (true/false) takes precedence over role default
 */
export function resolveEffectivePermissions(
  rolePermissions: Partial<Record<PermissionKey, boolean>>,
  userOverrides: Partial<Record<PermissionKey, boolean>> = {},
): EffectivePermissionsMap {
  const effective = {} as EffectivePermissionsMap;
  for (const key of ALL_PERMISSION_KEYS) {
    const roleEnabled = rolePermissions[key] === true;
    const userOverride = userOverrides[key];
    if (canUserOptInAboveRole(key) && typeof userOverride === "boolean") {
      effective[key] = userOverride;
    } else {
      effective[key] = roleEnabled && userOverride !== false;
    }
  }
  // Consolidated wholesale cost permission: preserve backwards compatibility if either
  // `action.view_part_cost` or legacy `action.financials.view_costs` is granted on the role.
  const roleAllowsWholesale =
    rolePermissions[WHOLESALE_COST_PRIMARY_KEY] === true ||
    rolePermissions[WHOLESALE_COST_LEGACY_KEY] === true;
  const userDeniesWholesale =
    userOverrides[WHOLESALE_COST_PRIMARY_KEY] === false ||
    (userOverrides[WHOLESALE_COST_PRIMARY_KEY] === undefined &&
      userOverrides[WHOLESALE_COST_LEGACY_KEY] === false);
  const effectiveWholesale = roleAllowsWholesale && !userDeniesWholesale;
  effective[WHOLESALE_COST_PRIMARY_KEY] = effectiveWholesale;
  effective[WHOLESALE_COST_LEGACY_KEY] = effectiveWholesale;
  return effective;
}

/**
 * Permission-driven field scoping helper (replaces legacy role-name checks).
 * A user linked to a technician profile who lacks dispatch-wide assignment/board permissions
 * is scoped to their own assigned jobs, van stock, and parts boxes.
 */
export function isFieldScopedSession(
  user:
    | {
        isSystemAdmin?: boolean;
        technicianId?: string | null;
        effectivePermissions?: Partial<Record<PermissionKey, boolean>> | null;
      }
    | null
    | undefined,
): boolean {
  if (!user || !user.technicianId) return false;
  if (user.isSystemAdmin) return false;
  const perms = user.effectivePermissions || {};
  return perms["action.jobs.assign_dispatch"] !== true && perms["tab.dispatch"] !== true;
}

export interface SystemRoleSeed {
  name: "Admin" | "Dispatcher" | "Technician" | "Warehouse";
  description: string;
  permissions: EffectivePermissionsMap;
}

function makeRolePermissions(enabledKeys: PermissionKey[]): EffectivePermissionsMap {
  const set = new Set<PermissionKey>(enabledKeys);
  const map = {} as EffectivePermissionsMap;
  for (const key of ALL_PERMISSION_KEYS) {
    map[key] = set.has(key);
  }
  return map;
}

export const SYSTEM_ROLE_SEEDS: readonly SystemRoleSeed[] = [
  {
    name: "Admin",
    description: "Full operational, financial, settings, and user administration access.",
    permissions: {
      ...buildEmptyPermissionsMap(true),
      "action.field_assignable": false,
    },
  },
  {
    name: "Dispatcher",
    description: "Office dispatch, customer intake, scheduling, parts boxes, quoting, and RMAs.",
    permissions: makeRolePermissions([
      "tab.dispatch",
      "tab.jobs",
      "tab.customers",
      "tab.inventory",
      "tab.boxes",
      "tab.rmas",
      "tab.pricebook",
      "tab.recurring",
      "tab.ai_import",
      "action.jobs.create_edit",
      "action.jobs.assign_dispatch",
      "action.jobs.dispatch_notes",
      "action.dispatch.view_live_location",
      "action.inventory.receive_mint",
      "action.inventory.manage_boxes",
      "action.inventory.scan_use",
      "action.inventory.manage_rmas",
      "action.quotes.create_send",
      "action.payments.collect",
      "action.invoice.apply_credit",
      "action.report.publish",
      "action.report.send",
      "action.data.export",
      "action.tags.assign",
      "action.comms.internal_chat",
      "action.comms.send_customer",
    ]),
  },
  {
    name: "Technician",
    description: "Field HUD, assigned jobs, equipment history, parts box scanning, and mobile quoting.",
    permissions: makeRolePermissions([
      "tab.jobs",
      "tab.customers",
      "tab.inventory",
      "tab.boxes",
      "tab.pricebook",
      "action.jobs.create_edit",
      "action.field_assignable",
      "action.inventory.scan_use",
      "action.quotes.create_send",
      "action.payments.collect",
      "action.comms.internal_chat",
    ]),
  },
  {
    name: "Warehouse",
    description: "Receiving POs, AI invoice intake, P-xxxx QR minting, BO-xxxx packing, and vendor RMAs.",
    permissions: makeRolePermissions([
      "tab.inventory",
      "tab.boxes",
      "tab.rmas",
      "tab.ai_import",
      "action.inventory.receive_mint",
      "action.inventory.manage_boxes",
      "action.inventory.manage_rmas",
      "action.comms.internal_chat",
    ]),
  },
] as const;

export function getDefaultLandingRoute(perms: Partial<EffectivePermissionsMap>, _roleName?: string): string {
  if (perms["tab.dispatch"]) return "/";
  if (perms["tab.jobs"]) return "/field";
  if (perms["tab.inventory"]) return "/materials";
  if (perms["tab.boxes"]) return "/materials";
  if (perms["tab.rmas"]) return "/materials";
  if (perms["tab.customers"]) return "/customers";
  if (perms["tab.pricebook"]) return "/pricebook";
  if (perms["tab.recurring"]) return "/recurring";
  if (perms["tab.analytics"]) return "/analytics";
  if (perms["tab.settings"]) return "/settings";
  return "/settings";
}
