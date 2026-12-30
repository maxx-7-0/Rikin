import type { EffectivePermissionsMap } from "../shared/permissions";
import type {
  CoreFieldOverride,
  CustomFieldDefinition,
  CustomFieldType,
  CustomizationBootstrap,
  EntityTagBadge,
  EntityType,
  ResolvedCoreFieldMeta,
  RoleSummary,
  TagDefinition,
  TagMatchMode,
  VisibilityCondition,
  VisibilityOperator,
  VisibilityRulesConfig,
} from "../shared/field-rules";

export type {
  CoreFieldOverride,
  CustomFieldDefinition,
  CustomFieldType,
  CustomizationBootstrap,
  EntityTagBadge,
  EntityType,
  ResolvedCoreFieldMeta,
  RoleSummary,
  TagDefinition,
  TagMatchMode,
  VisibilityCondition,
  VisibilityOperator,
  VisibilityRulesConfig,
};

export type View =
  | "assets"
  | "dashboard"
  | "dispatch"
  | "field"
  | "timesheets"
  | "schedule"
  | "jobs"
  | "customers"
  | "technicians"
  | "services"
  | "invoices"
  | "materials"
  | "pricebook"
  | "quotes"
  | "parts-queue"
  | "recurring"
  | "analytics"
  | "messages"
  | "portal"
  | "rate"
  | "payment-complete"
  | "settings"
  | "users"
  | "users-roles"
  | "audit-log"
  | "accounting"
  | "login"
  | "reset-password";

export type StaffRole = "admin" | "dispatcher" | "technician";

export interface StaffSessionUser {
  userId: string;
  username: string;
  email?: string | null;
  displayName: string;
  name: string;
  roleId: string;
  roleName: string;
  role: StaffRole;
  isSystemAdmin: boolean;
  technicianId: string | null;
  assignedBoxId: string | null;
  mustChangePassword?: boolean;
  totpEnabled?: boolean;
  effectivePermissions: EffectivePermissionsMap;
  adminUnlocked: boolean;
  adminUnlockedUntil: string | null;
  sessionExpiresAt: string;
  defaultOfflineStorage?: boolean;
  default_offline_storage?: boolean;
  offlineCached?: boolean;
}

export interface AuthStatusState {
  rbacEnabled: boolean;
  envAdminConfigured: boolean;
  needsAdminSetup: boolean;
  authenticated: boolean;
  offlineCached?: boolean;
  adminUnlocked?: boolean;
  adminUnlockedUntil?: string | null;
  expires_at?: string | null;
  sessionExpiresAt?: string | null;
  defaultOfflineStorage?: boolean;
  default_offline_storage?: boolean;
  landingRoute?: string;
  accounting_enabled?: boolean;
  user: StaffSessionUser | null;
}

export interface AdminRoleRecord {
  id: string;
  name: string;
  description: string;
  is_system: boolean;
  default_offline_storage?: boolean;
  user_count: number;
  permissions: EffectivePermissionsMap;
  created_at: string;
}

export interface AdminUserRecord {
  id: string;
  username: string;
  email?: string | null;
  display_name: string;
  role_id: string;
  role_name: string;
  is_system_admin: boolean;
  is_active: boolean;
  technician_id: string | null;
  technician_name: string | null;
  technician_email?: string;
  technician_phone?: string;
  technician_color?: string;
  technician_active?: boolean;
  is_field_assignable?: boolean;
  assigned_box_id: string | null;
  assigned_box_identifier: string | null;
  must_change_password: boolean;
  totp_enabled?: boolean;
  totp_enabled_at?: string | null;
  has_admin_pin: boolean;
  override_count: number;
  active_session_count: number;
  historical_record_count?: number;
  created_at: string;
  last_login_at: string;
}

export interface AdminUserSessionRecord {
  id: string;
  user_agent: string;
  ip_address: string;
  admin_unlocked_until: string | null;
  expires_at: string;
  created_at: string;
  is_current?: boolean;
}

export interface AuthAuditLogEntry {
  id: string;
  actor_user_id: string | null;
  actor_username: string;
  target_user_id: string | null;
  target_username: string | null;
  target_display_name: string | null;
  action: string;
  metadata: Record<string, unknown>;
  ip_address?: string;
  user_agent?: string;
  created_at: string;
}

export interface TaxZoneRecord {
  id: string;
  name: string;
  rate_percent: number;
  is_default: boolean;
  active: boolean;
  created_at?: string;
  updated_at?: string;
}

export type FieldGpsTrackingMode = "always_on" | "clocked_in_only" | "en_route_only" | "off";

export interface WorkspaceSettings {
  company_name: string;
  company_tagline: string;
  support_phone: string;
  support_email: string;
  company_address?: string;
  company_timezone?: string;
  company_business_hours?: string;
  company_license_number?: string;
  company_epa_number?: string;
  default_tax_rate: number;
  credit_before_tax_default?: boolean;
  tax_parts_default?: boolean;
  tax_labor_default?: boolean;
  tax_zones?: TaxZoneRecord[];
  default_payment_terms_days: number;
  currency_symbol: string;
  job_prefix: string;
  invoice_prefix: string;
  quote_prefix: string;
  job_next_number?: number;
  invoice_next_number?: number;
  quote_next_number?: number;
  job_min_next_number?: number;
  invoice_min_next_number?: number;
  quote_min_next_number?: number;
  terms_estimate_authorization?: string;
  terms_diagnostic_fee?: string;
  terms_invoice_warranty?: string;
  field_photo_compression_enabled?: boolean;
  field_gps_tracking_mode?: FieldGpsTrackingMode;
  brand_accent_color?: string;
  browser_title_suffix?: string;
  logo_light_url?: string | null;
  logo_dark_url?: string | null;
  favicon_url?: string | null;
  app_icon_180_url?: string | null;
  app_icon_192_url?: string | null;
  app_icon_512_url?: string | null;
  accounting_enabled?: boolean;
  warranty_billing_enabled?: boolean;
}

export type PayerType = "home_warranty" | "oem_warranty" | "recall" | "commercial_third_party";
export type PartsPricingMode = "retail_pricebook" | "exact_distributor_cost" | "cost_plus_percent";
export type TaxTreatment = "tax_inclusive_payout" | "tax_exempt_resale" | "standard_taxable";
export type JobBillingMode = "cod" | "home_warranty" | "oem_warranty" | "recall";
export type PartBillingMode = "customer_billable" | "payer_billable" | "distributor_rma" | "no_charge";
export type InvoiceBillToType = "customer" | "payer";
export type PayerAuthStatus =
  | "none"
  | "pending_estimate"
  | "submitted"
  | "approved_full"
  | "approved_partial"
  | "denied"
  | "claim_submitted"
  | "paid";

export interface BillingPayer {
  id: string;
  name: string;
  payer_type: PayerType;
  linked_customer_id: string;
  parts_pricing_mode: PartsPricingMode;
  cost_markup_percent: number;
  tax_treatment: TaxTreatment;
  default_diagnostic_fee: number;
  diagnostic_credits_toward_repair: boolean;
  allow_variable_copay_split: boolean;
  requires_pre_authorization: boolean;
  suppress_auto_customer_invoice: boolean;
  auto_apply_tags: string[];
  match_dispatch_sources: string[];
  match_when_warranty_number_present: boolean;
  active: boolean;
  email?: string;
  phone?: string;
  notes?: string;
  created_at?: string;
  updated_at?: string;
}

export interface JobBillingRmaUnit {
  id: string;
  unit_code: string;
  part_number: string;
  status: PartUnitStatus;
  rma_reason: string;
  distributor_name: string;
  distributor_invoice_number: string;
  rma_credit_amount: number;
  rma_requested_at: string;
}

export interface JobBillingSummary {
  warranty_billing_enabled: boolean;
  job_id: string;
  billing_mode: JobBillingMode;
  payer_id: string | null;
  payer: BillingPayer | null;
  warranty_claim_number: string;
  approval_number: string;
  diagnostic_total_fee: number;
  customer_copay_amount: number;
  payer_diagnostic_share: number;
  has_split_diagnostic_line?: boolean;
  labor_billing_mode?: "customer_billable" | "covered";
  customer_invoices: Invoice[];
  payer_invoices: Invoice[];
  materials: JobMaterial[];
  rma_units?: JobBillingRmaUnit[];
  estimated_contractor_tax_hint: {
    applicable: boolean;
    workspace_tax_rate: number;
    estimated_implied_tax: number;
    note: string;
  } | null;
}

export type AccountingEntityType = "customer" | "invoice" | "payment" | "bill";

export interface AccountingAccountMappingSlot {
  id: string;
  name: string;
}

export interface AccountingAccountMappings {
  parts_revenue?: AccountingAccountMappingSlot;
  labor_revenue?: AccountingAccountMappingSlot;
  diagnostic_fees?: AccountingAccountMappingSlot;
  sales_tax_liability?: AccountingAccountMappingSlot;
  clearing_stripe?: AccountingAccountMappingSlot;
  clearing_cash?: AccountingAccountMappingSlot;
  clearing_check?: AccountingAccountMappingSlot;
}

export interface BigcapitalAccountOption {
  id: string;
  name: string;
  code?: string;
  account_type?: string;
}

export interface AccountingSyncRecord {
  id: string;
  entity_type: AccountingEntityType;
  local_id: string;
  external_id: string;
  sync_status: "synced" | "failed";
  last_synced_at: string;
  error_message: string | null;
}

export interface AccountingSyncLogSummary {
  failed: AccountingSyncRecord[];
  recent: AccountingSyncRecord[];
  counts: {
    synced: number;
    failed: number;
  };
}

export interface AccountingSettingsPublic {
  enabled: boolean;
  accounting_enabled: boolean;
  bigcapital_url: string;
  api_key_masked: string;
  has_api_key: boolean;
  auto_sync_invoices: boolean;
  auto_sync_customers: boolean;
  auto_sync_bills: boolean;
  account_mappings?: AccountingAccountMappings;
  last_sync_at: string | null;
  last_error: string | null;
  sync_log?: AccountingSyncLogSummary;
}

export interface AccountingConnectionTestResult {
  ok: boolean;
  status?: number;
  endpoint?: string;
  organization?: string | null;
  message?: string;
  error?: string;
  latency_ms: number;
}

export interface MobileAppVersionInfo {
  nativeVersion: string | null;
  minSupportedVersion: string | null;
  apkAvailable: boolean;
  originalFilename?: string | null;
  fileSizeBytes: number;
  updatedAt: string | null;
  downloadPath: string;
  publicOrigin?: string;
  fieldPhotoCompressionEnabled?: boolean;
  fieldGpsTrackingMode?: FieldGpsTrackingMode;
}

export interface PricebookLinkedPart {
  id?: string;
  material_id: string;
  part_unit_id?: string | null;
  resolved_part_unit_id?: string | null;
  resolved_unit_code?: string | null;
  material_name?: string;
  part_number?: string;
  sku?: string;
  unit?: string;
  quantity: number;
  in_stock?: number;
  cost_source?: "p_unit" | "mpn_default" | "manual";
  resolved_unit_cost?: number;
  line_cost?: number;
  distributor_name?: string;
  distributor_invoice_number?: string;
}

export interface PricebookItem {
  id: string;
  code: string;
  name: string;
  description: string;
  category: string;
  labor_minutes: number;
  labor_cost?: number;
  flat_fee?: number;
  parts_cost?: number;
  parts_cost_source?: "p_unit" | "mpn_default" | "manual";
  unit_cost?: number;
  retail_price: number;
  taxable: number;
  margin_dollars?: number;
  margin_percent?: number;
  linked_parts?: PricebookLinkedPart[];
}

export interface QuoteOptionItem {
  id: string;
  option_id: string;
  pricebook_item_id: string | null;
  material_id?: string | null;
  part_unit_id?: string | null;
  description: string;
  quantity: number;
  unit_cost?: number;
  unit_price: number;
  taxable: number;
  total: number;
}

export interface QuoteOption {
  id: string;
  quote_id: string;
  tier: "good" | "better" | "best";
  name: string;
  summary: string;
  recommended: number;
  subtotal: number;
  tax_amount: number;
  total: number;
  total_cost?: number;
  margin_percent?: number;
  items: QuoteOptionItem[];
}

export interface QuoteRecord {
  id: string;
  identifier: string;
  customer_id: string;
  customer_name?: string;
  customer_email?: string;
  customer_phone?: string;
  job_id: string | null;
  job_identifier?: string | null;
  asset_id: string | null;
  title: string;
  status: "draft" | "sent" | "approved" | "declined" | "converted";
  approved_option_id: string | null;
  approved_by?: string;
  converted_job_id: string | null;
  converted_invoice_id: string | null;
  invoice_identifier?: string | null;
  tax_rate: number;
  notes: string;
  sent_at: string;
  approved_at: string;
  created_at: string;
  options: QuoteOption[];
}

export interface LocationDependencies {
  stock_sku_count: number;
  stock_total_qty: number;
  active_unit_count: number;
  open_parts_orders: number;
  open_parts_boxes: number;
  open_purchase_orders: number;
  open_jobs: number;
  linked_van_count: number;
  linked_technician_count: number;
  assigned_technician_id: string | null;
  assigned_technician_name: string | null;
  can_hard_delete: boolean;
}

export interface LinkedVanSummary {
  id: string;
  name: string;
  technician_id: string | null;
  technician_name: string | null;
}

export interface LinkedTechnicianSummary {
  id: string;
  name: string;
  color: string;
  van_id: string | null;
  van_name: string | null;
  source: "van" | "direct";
}

export interface StockLocation {
  id: string;
  name: string;
  type: "warehouse" | "van";
  technician_id: string | null;
  assigned_technician_id?: string | null;
  technician_name?: string | null;
  technician_color?: string | null;
  warehouse_id?: string | null;
  warehouse_name?: string | null;
  warehouse_address?: string | null;
  address?: string;
  notes?: string;
  active?: number;
  created_at?: string;
  stock_sku_count?: number;
  stock_total_qty?: number;
  active_unit_count?: number;
  van_count?: number;
  linked_vans?: LinkedVanSummary[];
  technician_count?: number;
  linked_technicians?: LinkedTechnicianSummary[];
  dependencies?: LocationDependencies | null;
}

export type TicketStatusSystemEffect =
  | "open"
  | "in_progress"
  | "waiting_parts"
  | "rescheduled"
  | "completed"
  | "cancelled";

export interface TicketStatus {
  id: string;
  key: string;
  label: string;
  color_hex: string;
  sort_order: number;
  is_active: number;
  system_effect: TicketStatusSystemEffect;
  triggers_review: number;
  requires_note: number;
  prompts_invoice: number;
  tech_selectable: number;
  created_at?: string;
  updated_at?: string;
}

export interface TicketStatusHistoryEntry {
  id: string;
  ticket_id: string;
  status_id: string;
  from_status_id: string | null;
  status_label?: string;
  status_color?: string;
  status_key?: string;
  status_system_effect?: TicketStatusSystemEffect;
  from_status_label?: string | null;
  note: string;
  changed_by: string;
  client_mutation_id: string | null;
  occurred_at: string;
  synced_at: string;
  sync_conflict: number;
  resolved_at: string | null;
  resolved_by: string | null;
}

export interface TicketTimerLog {
  id: string;
  ticket_id: string;
  technician_id: string | null;
  action?: "start" | "stop" | "pause" | "log";
  started_at: string;
  ended_at?: string;
  stopped_at: string | null;
  duration_seconds?: number;
  duration_minutes: number;
  is_active?: boolean;
  note: string;
  created_by?: string;
  client_mutation_id: string | null;
  occurred_at: string;
  synced_at: string;
}

export interface PartsOrderLiveStockUnit {
  id: string;
  unit_code: string;
  material_id: string;
  location_id: string | null;
  location_name: string;
  quantity: number;
  received_at: string;
}

export interface PartsOrderLiveStock {
  main_warehouse_qty: number;
  vans_qty: number;
  total_available_qty: number;
  by_location: Array<{ location_id: string; location_name: string; location_type: string; quantity: number }>;
  matched_material_ids: string[];
  available_units: PartsOrderLiveStockUnit[];
}

export interface PartsQueueWatchdogs {
  overdue_in_transit_count: number;
  ready_unscheduled_count: number;
  ready_unscheduled_job_ids: string[];
}

export interface PartsOrder {
  id: string;
  job_id: string;
  job_identifier?: string;
  job_status?: string;
  job_date?: string;
  customer_name?: string;
  material_id: string | null;
  part_name: string;
  part_number: string;
  superseded_part_number?: string;
  quantity: number;
  technician_id?: string | null;
  technician_name?: string | null;
  destination_location_id?: string | null;
  destination_location_name?: string | null;
  status: "requested" | "ordered" | "partially_received" | "received" | "fulfilled_from_stock" | "cancelled";
  supplier: string;
  vendor_name?: string;
  po_invoice_number?: string;
  invoice_attachment_id?: string | null;
  attachment_id?: string | null;
  invoice_pending?: number;
  eta_date?: string;
  tracking_number?: string;
  carrier?: string;
  unit_cost?: number;
  retail_price?: number;
  equipment_model?: string;
  equipment_serial?: string;
  urgency?: "low" | "normal" | "high" | "urgent" | string;
  destination_type?: "reserve_for_ticket" | "direct_to_van" | "main_warehouse" | "transfer_to_van" | "" | string;
  received_qty?: number;
  backorder_parent_id?: string | null;
  external_accounting_id?: string | null;
  notes: string;
  dispatch_notified: number;
  requested_at: string;
  ordered_at: string;
  received_at: string;
  overdue_in_transit?: boolean;
  ready_unscheduled?: boolean;
  live_stock?: PartsOrderLiveStock | null;
}

export interface InAppNotification {
  id: string;
  user_id: string;
  type: string;
  job_id: string | null;
  job_identifier?: string | null;
  box_code: string;
  customer_name: string;
  mpn: string;
  message: string;
  created_at: string;
  read_at: string | null;
}

export interface IncomingMatchCandidate {
  part_request_id: string;
  job_id: string;
  job_identifier: string;
  customer_name: string;
  part_name: string;
  part_number: string;
  superseded_part_number: string;
  status: string;
  urgency: string;
  urgency_rank: number;
  requested_at: string;
  vendor_name: string;
  po_invoice_number: string;
  quantity: number;
  received_qty: number;
  remaining_qty: number;
  in_transit_unit_count: number;
  match_tier: 1 | 2 | 3;
  match_reason: string;
}

export interface IncomingProposedAllocation {
  destination: "job_box" | "main_warehouse";
  part_request_id: string | null;
  job_id: string | null;
  job_identifier: string | null;
  customer_name: string | null;
  quantity: number;
  match_tier: 1 | 2 | 3 | 4;
  match_reason: string;
}

export interface IncomingMatchedLine {
  line_id: string;
  mpn: string;
  normalized_mpn: string;
  description: string;
  quantity: number;
  unit_cost?: number;
  list_price?: number | null;
  distributor_name: string;
  distributor_invoice_number: string;
  catalog_material: {
    id: string;
    name: string;
    part_number: string;
    sku: string;
    alternate_mpns: string;
    unit: string;
    unit_cost?: number;
    list_price?: number | null;
    retail_price?: number;
    pricing_mode?: MaterialPricingMode;
  } | null;
  scanned_unit: {
    id: string;
    unit_code: string;
    status: string;
    part_request_id: string | null;
    job_id: string | null;
  } | null;
  match_tier: 1 | 2 | 3 | 4;
  has_collision: boolean;
  total_open_demand: number;
  candidates: IncomingMatchCandidate[];
  allocations: IncomingProposedAllocation[];
  duplicate_warning: boolean;
  duplicate_details: {
    isDuplicate: boolean;
    existingReceivedQty: number;
    openInTransitQty: number;
    message: string;
  } | null;
}

export interface IncomingMatchResponse {
  ok: boolean;
  has_any_duplicate_warning: boolean;
  has_any_collision: boolean;
  lines: IncomingMatchedLine[];
}

export interface RecurringSchedule {
  id: string;
  customer_id: string;
  customer_name?: string;
  asset_id: string | null;
  asset_name?: string | null;
  service_type_id: string | null;
  service_type_name?: string | null;
  technician_id: string | null;
  technician_name?: string | null;
  title: string;
  interval: "monthly" | "quarterly" | "biannual" | "annual";
  next_due_date: string;
  lead_days: number;
  duration: number;
  price: number;
  address: string;
  notes: string;
  active: number;
  last_generated_at: string;
}

export type JobStatus =
  | "scheduled"
  | "confirmed"
  | "en_route"
  | "in_progress"
  | "parts_pending"
  | "completed"
  | "cancelled";

export type Priority = "low" | "normal" | "high" | "urgent";
export type InvoiceStatus = "draft" | "sent" | "partial" | "paid" | "overdue" | "cancelled";
export type PhotoCategory = "before" | "after" | "data_plate" | "damage";

export interface JobPhoto {
  id: string;
  job_id: string | null;
  asset_id: string | null;
  category: PhotoCategory;
  caption: string;
  mime_type: string;
  width: number;
  height: number;
  size_bytes: number;
  created_at: string;
  url: string;
  pending?: boolean;
}

export interface QuickNotePreset {
  id: string;
  label: string;
  content: string;
  category: string;
  sort_order: number;
  created_at: string;
}

export interface Job {
  id: string;
  identifier: string;
  customer_id: string;
  asset_id: string | null;
  technician_id: string | null;
  service_type_id: string | null;
  status: JobStatus;
  priority: Priority;
  scheduled_date: string;
  scheduled_time: string;
  duration: number;
  price: number;
  address: string;
  lat?: number | null;
  lng?: number | null;
  place_id?: string | null;
  geocoded_at?: string | null;
  en_route_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  drive_minutes?: number | null;
  route_order?: number | null;
  notes: string;
  dispatch_notes?: string | null;
  completion_notes: string;
  parts_readiness?: {
    state: "box_packed" | "with_tech" | "received" | "ordered" | "requested";
    label: string;
    box_code?: string;
    count?: number;
  } | null;
  is_recurring: number;
  recurrence_interval: string;
  next_recurrence_date: string;
  customer_name?: string;
  customer_email?: string;
  customer_phone?: string;
  customer_address?: string;
  customer_city?: string;
  customer_state?: string;
  customer_zip?: string;
  payment_status?: "unpaid" | "partial" | "paid";
  is_demo?: number;
  technician_name?: string | null;
  technician_color?: string | null;
  helper_technician_ids?: string[];
  helper_technicians?: TechnicianLookup[];
  service_type_name?: string | null;
  service_type_color?: string | null;
  asset_name?: string | null;
  asset_serial_number?: string | null;
  asset_manufacturer?: string | null;
  asset_model?: string | null;
  site_name?: string | null;
  site_access_instructions?: string | null;
  site_safety_notes?: string | null;
  customer_job_count?: number;
  customer_lifetime_revenue?: number;
  customer_last_service_id?: string | null;
  customer_last_service_identifier?: string | null;
  customer_last_service_date?: string | null;
  portal_url?: string | null;
  job_notes?: JobNote[];
  checklist?: ChecklistItem[];
  job_materials?: JobMaterial[];
  photos?: JobPhoto[];
  signature?: JobSignature | null;
  edit_history?: JobEditHistoryEntry[];
  parts_boxes?: PartsBox[];
  version?: number;
  status_id?: string | null;
  status_label?: string | null;
  status_color?: string | null;
  status_system_effect?: TicketStatusSystemEffect | null;
  has_sync_conflict?: number;
  model_number?: string;
  serial_number?: string;
  reschedule_date?: string | null;
  status_history?: TicketStatusHistoryEntry[];
  timer_logs?: TicketTimerLog[];
  attachment_id?: string | null;
  attachment_filename?: string | null;
  attachment_mime_type?: string | null;
  custom_fields?: Record<string, unknown>;
  tags?: EntityTagBadge[];
  warranty_status?: WarrantyStatus;
  warranty_end?: string | null;
  warranty_provider?: string | null;
  billing_mode?: JobBillingMode;
  payer_id?: string | null;
  payer_name?: string;
  warranty_claim_number?: string;
  approval_number?: string;
  diagnostic_total_fee?: number;
  customer_copay_amount?: number;
  payer_diagnostic_share?: number;
  labor_billing_mode?: "customer_billable" | "covered";
  repeat_repair_job?: RepeatRepairRef | null;
  sla_warning?: SlaWarningInfo;
  created_at: string;
  updated_at: string;
}

export interface SavedJobFilterView {
  id: string;
  user_id: string;
  entity_type: "job";
  name: string;
  filters: {
    search?: string;
    status?: string;
    sla?: string;
    tag_ids?: string[];
    tag_match?: TagMatchMode;
  };
  created_at: string;
}

export interface JobEditChange {
  field: string;
  label: string;
  before: string;
  after: string;
}

export interface JobEditHistoryEntry {
  id: string;
  job_id: string;
  actor_name: string;
  actor_role: string;
  action: string;
  summary: string;
  changes: JobEditChange[];
  created_at: string;
}

export interface IntakeExtractedDocument {
  customer?: {
    name?: string;
    phone?: string;
    email?: string;
    address?: string;
    city?: string;
    state?: string;
    zip?: string;
  };
  unit?: {
    name?: string;
    product?: string;
    manufacturer?: string;
    model?: string;
    serial_number?: string;
    install_date?: string;
    site_name?: string;
    access_instructions?: string;
    warranty_end?: string;
  };
  equipment?: {
    name?: string;
    product?: string;
    manufacturer?: string;
    brand?: string;
    model?: string;
    serial_number?: string;
    install_date?: string;
    site_name?: string;
    access_instructions?: string;
    warranty_end?: string;
  };
  dispatch?: {
    warranty_number?: string;
    dispatch_source?: string;
    service_type?: string;
    complaint_or_notes?: string;
    issue_description?: string;
    notes?: string;
    service_type_hint?: string;
    priority?: Priority;
    preferred_date?: string;
    preferred_time?: string;
    scheduled_time_window?: string;
  };
}

export interface JobSignature {
  id: string;
  job_id: string;
  signer_name: string;
  signature_data: string;
  mime_type?: string;
  signed_at: string;
  pending?: boolean;
}

export interface Customer {
  id: string;
  name: string;
  email: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  notes: string;
  lat?: number | null;
  lng?: number | null;
  place_id?: string | null;
  geocoded_at?: string | null;
  email_opt_in?: number | boolean;
  sms_opt_in?: number | boolean;
  job_count?: number;
  customer_kind?: "customer" | "billing_payer";
  custom_fields?: Record<string, unknown>;
  tags?: EntityTagBadge[];
  created_at: string;
  updated_at: string;
}

export interface Technician {
  id: string;
  name: string;
  email: string;
  phone: string;
  color: string;
  active: number;
  user_id?: string | null;
  username?: string | null;
  user_display_name?: string | null;
  user_role_name?: string | null;
  user_is_active?: number | null;
  warehouse_id?: string | null;
  assigned_van_id?: string | null;
  assigned_van_name?: string | null;
  home_warehouse_id?: string | null;
  home_warehouse_name?: string | null;
  home_warehouse_address?: string | null;
  home_warehouse_source?: "van" | "direct" | null;
  job_count?: number;
  last_lat?: number | null;
  last_lng?: number | null;
  last_accuracy_m?: number | null;
  last_heading?: number | null;
  last_speed_mps?: number | null;
  location_updated_at?: string | null;
  created_at: string;
}

export interface TechnicianLocationPoint {
  id: string;
  technician_id: string;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  heading: number | null;
  speed_mps: number | null;
  captured_at: string;
}

export interface TechnicianLocationBroadcast {
  technician_id: string;
  technician_name: string;
  technician_color: string;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  heading: number | null;
  speed_mps: number | null;
  updated_at: string;
}

export interface ServiceTypeChecklistItem {
  id: string;
  service_type_id: string;
  label: string;
  sort_order: number;
}

export interface ServiceType {
  id: string;
  name: string;
  description: string;
  default_duration: number;
  default_price: number;
  color: string;
  checklist_items?: ServiceTypeChecklistItem[];
  created_at: string;
}

export interface JobNote {
  id: string;
  job_id: string;
  content: string;
  created_at: string;
  created_by?: string | null;
  pending?: boolean;
}

export interface ChecklistItem {
  id: string;
  job_id: string;
  label: string;
  checked: number;
  sort_order: number;
}

export interface MaterialActiveBoxRef {
  box_id: string;
  identifier: string;
  job_id: string | null;
  job_identifier: string | null;
  qty: number;
  item_status: string;
}

export type PartUnitStatus =
  | "in_transit"
  | "in_stock"
  | "with_tech"
  | "awaiting_return"
  | "used"
  | "rma_pending"
  | "rma_returned"
  | "rma_credited";

export interface PartUnitEvent {
  id: string;
  part_unit_id: string;
  event_type: string;
  actor_name: string;
  location_id: string | null;
  location_name?: string | null;
  box_id: string | null;
  box_identifier?: string | null;
  job_id: string | null;
  job_identifier?: string | null;
  asset_id: string | null;
  summary: string;
  details: string;
  created_at: string;
}

export interface PartUnit {
  id: string;
  unit_code: string;
  material_id: string;
  material_name?: string;
  material_unit?: string;
  part_number: string;
  distributor_name: string;
  distributor_invoice_number: string;
  purchase_order_id: string | null;
  purchase_order_identifier?: string | null;
  part_request_id?: string | null;
  expected_eta?: string;
  tracking_number?: string;
  unit_cost: number;
  list_price?: number | null;
  quantity: number;
  location_id: string | null;
  location_name?: string | null;
  status: PartUnitStatus;
  current_box_id: string | null;
  box_identifier?: string | null;
  job_id: string | null;
  job_identifier?: string | null;
  customer_name?: string | null;
  asset_id: string | null;
  asset_name?: string | null;
  asset_serial_number?: string | null;
  rma_number: string;
  rma_reason: string;
  rma_distributor: string;
  rma_requested_at: string;
  rma_shipped_at: string;
  rma_credited_at: string;
  rma_credit_amount: number;
  rma_credit_memo: string;
  received_at: string;
  used_at: string;
  notes: string;
  attachment_id?: string | null;
  attachment_filename?: string | null;
  attachment_mime_type?: string | null;
  created_at: string;
  updated_at: string;
  events?: PartUnitEvent[];
}

export type MaterialPricingMode = "msrp" | "custom_markup" | "custom_price";

export interface Material {
  id: string;
  part_code?: string;
  alternate_mpns?: string;
  name: string;
  sku?: string;
  part_number?: string;
  supplier?: string;
  unit: string;
  unit_cost?: number;
  list_price?: number | null;
  retail_price?: number;
  markup_pct?: number | null;
  pricing_mode?: MaterialPricingMode;
  needs_pricing?: boolean;
  in_stock: number;
  reorder_point?: number;
  with_tech_qty?: number;
  awaiting_return_qty?: number;
  active_box_refs?: MaterialActiveBoxRef[];
  total_units?: number;
  in_stock_units?: number;
  rma_open_units?: number;
  used_units?: number;
  custom_fields?: Record<string, unknown>;
  tags?: EntityTagBadge[];
  created_at: string;
}

export type PartsBoxStatus = "packed" | "checked_out" | "tech_confirmed" | "returned" | "closed";

export interface PartsBoxItem {
  id: string;
  box_id: string;
  material_id: string;
  part_unit_id?: string | null;
  unit_code?: string;
  part_code: string;
  part_name: string;
  part_number: string;
  supplier: string;
  distributor_invoice_number?: string;
  unit_status?: string;
  sku?: string;
  unit?: string;
  unit_cost?: number;
  qty_packed: number;
  qty_used: number;
  qty_unused: number;
  qty_returned: number;
  item_status: "with_tech" | "used" | "awaiting_return" | "returned";
  return_location_id?: string | null;
  return_location_name?: string | null;
  returned_at?: string;
}

export interface PartsBox {
  id: string;
  identifier: string;
  job_id: string | null;
  job_identifier?: string | null;
  customer_name?: string | null;
  technician_id: string | null;
  technician_name?: string | null;
  source_location_id: string | null;
  source_location_name?: string | null;
  title: string;
  notes: string;
  status: PartsBoxStatus;
  packed_by: string;
  packed_at: string;
  tech_confirmed_at: string;
  returned_at: string;
  created_at: string;
  updated_at: string;
  packed_total?: number;
  used_total?: number;
  unconfirmed_total?: number;
  awaiting_return_total?: number;
  items: PartsBoxItem[];
}

export interface JobMaterial {
  id: string;
  job_id: string;
  material_id: string;
  part_unit_id?: string | null;
  unit_code?: string;
  material_name?: string;
  material_unit?: string;
  material_sku?: string;
  material_part_number?: string;
  quantity: number;
  unit_cost?: number;
  unit_cost_snapshot?: number;
  retail_price_snapshot?: number;
  part_billing_mode?: PartBillingMode;
  stock_discrepancy?: number;
  pending?: boolean;
}

export type PaymentMethod =
  | "card"
  | "ach"
  | "check"
  | "cash"
  | "other"
  | "stripe_card"
  | "stripe_qr"
  | "stripe_portal"
  | "external"
  | "customer_credit";

export interface PaymentAllocationItem {
  invoice_id: string;
  invoice_identifier?: string | null;
  amount_cents: number;
}

export interface InvoicePayment {
  id: string;
  invoice_id: string | null;
  amount: number;
  amount_cents?: number;
  allocated_amount_cents?: number;
  method: PaymentMethod | string;
  status?: "succeeded" | "pending" | "failed" | "voided" | "refunded" | "expired" | string;
  allocation_mode?: "single" | "all_unpaid" | "custom" | string;
  allocations?: PaymentAllocationItem[];
  unallocated_excess_cents?: number;
  needs_admin_review?: boolean | number;
  stripe_payment_intent_id?: string | null;
  stripe_checkout_session_id?: string | null;
  reference: string;
  notes: string;
  void_reason?: string | null;
  voided_by_name?: string | null;
  paid_date: string;
  collected_at?: string;
  created_by: string;
  created_at: string;
}

export interface InvoiceUsedPartSummary {
  line_id: string;
  description: string;
  source_part_id?: string | null;
  source_part_log_id?: string | null;
  source_box_id?: string | null;
  source_box_identifier?: string | null;
  duplicate_of_invoice_id?: string | null;
  duplicate_of_invoice_identifier?: string | null;
}

export interface Invoice {
  id: string;
  identifier: string;
  customer_id: string;
  job_id: string | null;
  bill_to_type?: InvoiceBillToType;
  payer_id?: string | null;
  claim_number?: string;
  auth_number?: string;
  auth_status?: PayerAuthStatus;
  submitted_estimate_total?: number;
  approved_payout_amount?: number;
  claim_notes?: string;
  status: InvoiceStatus;
  subtotal: number;
  tax_rate: number;
  tax_amount: number;
  total: number;
  subtotal_cents?: number;
  tax_cents?: number;
  total_cents?: number;
  amount_paid?: number;
  amount_paid_cents?: number;
  balance_due?: number;
  balance_due_cents?: number;
  source_quote_id?: string | null;
  source_quote_identifier?: string | null;
  source_option_id?: string | null;
  cancel_reason?: string;
  cancelled_at?: string;
  is_demo?: boolean;
  has_succeeded_payments?: boolean;
  locked_used_parts_count?: number;
  duplicate_used_parts?: InvoiceUsedPartSummary[];
  unbilled_used_parts?: InvoiceUsedPartSummary[];
  all_locked_parts_are_duplicates?: boolean;
  notes: string;
  due_date: string;
  paid_date: string;
  customer_name?: string;
  job_identifier?: string;
  lines?: InvoiceLine[];
  payments?: InvoicePayment[];
  created_at: string;
  updated_at: string;
}

export type InvoiceLineSourceType =
  | "manual"
  | "labor"
  | "flat_rate"
  | "quote_line"
  | "used_part"
  | "fee"
  | "discount"
  | "prior_invoice_credit";

export interface InvoiceLine {
  id: string;
  invoice_id: string;
  description: string;
  quantity: number;
  unit_price: number;
  total: number;
  source_type?: InvoiceLineSourceType;
  source_part_id?: string | null;
  source_part_log_id?: string | null;
  source_box_id?: string | null;
  source_box_identifier?: string | null;
  source_quote_id?: string | null;
  source_invoice_id?: string | null;
  source_invoice_identifier?: string | null;
  duplicate_of_invoice_id?: string | null;
  duplicate_of_invoice_identifier?: string | null;
  is_locked_used_part?: number;
  is_taxable?: number;
}

export interface EligibleFeeCreditInvoice {
  id: string;
  identifier: string;
  job_id: string | null;
  job_identifier: string | null;
  total_cents: number;
  paid_cents: number;
  already_credited_cents: number;
  remaining_uncredited_cents: number;
  paid_date: string;
  created_at: string;
}

export interface CustomerCreditRecord {
  id: string;
  customer_id: string;
  source_invoice_id: string | null;
  source_invoice_identifier?: string | null;
  amount_cents: number;
  remaining_cents: number;
  reason: string;
  created_by_user_id: string | null;
  created_by_name: string;
  created_at: string;
}

export interface GlobalSearchResults {
  jobs: Array<{ id: string; identifier: string; status: string; scheduled_date: string; address: string; customer_name?: string; service_type_name?: string }>;
  customers: Array<{ id: string; name: string; phone: string; email: string; address: string; city: string }>;
  assets: Array<{ id: string; name: string; serial_number: string; manufacturer: string; model: string; status: string; customer_name?: string; site_name?: string }>;
  quotes: Array<{ id: string; identifier: string; title: string; status: string; customer_name?: string }>;
  invoices: Array<{ id: string; identifier: string; status: string; total: number; due_date: string; customer_name?: string }>;
}

export interface Stats {
  jobs: number;
  customers: number;
  technicians: number;
  service_types: number;
  today_jobs: number;
  upcoming_jobs: number;
  completed_jobs: number;
  revenue: number;
  invoices_outstanding: number;
  invoices_overdue: number;
}

export interface PaginatedState {
  page: number;
  limit: number;
  total: number;
}

export interface CustomerLookup {
  id: string;
  name: string;
  address: string;
}

export interface TechnicianLookup {
  id: string;
  name: string;
  color: string;
}

export interface Site {
  id: string;
  customer_id: string;
  name: string;
  address: string;
  contact_name: string;
  contact_phone: string;
  contact_email: string;
  timezone: string;
  access_instructions: string;
  safety_notes: string;
  lat?: number | null;
  lng?: number | null;
  place_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface Asset {
  id: string;
  customer_id: string;
  site_id: string;
  name: string;
  serial_number: string;
  manufacturer: string;
  model: string;
  status: "in_service" | "out_of_service" | "retired";
  installation_date: string;
  commissioning_date: string;
  warranty_start: string;
  warranty_end: string;
  notes: string;
  site_name: string;
  site_address: string;
  customer_name: string;
  custom_fields?: Record<string, unknown>;
  tags?: EntityTagBadge[];
  created_at: string;
  updated_at: string;
}

export interface AssetHistory {
  id: string;
  asset_id: string;
  job_id: string | null;
  available_job_id: string | null;
  summary: string;
  details: string;
  created_at: string;
}

export interface TimesheetEntry {
  id: string;
  identifier: string;
  scheduled_date: string;
  scheduled_time: string;
  status: JobStatus;
  duration: number;
  price: number;
  technician_id: string | null;
  technician_name: string | null;
  technician_color: string | null;
  customer_name: string | null;
  service_type_name: string | null;
  en_route_at: string;
  started_at: string;
  completed_at: string;
  drive_minutes: number;
  parts_cost: number;
  actual_drive_minutes: number | null;
  actual_wrench_minutes: number | null;
  tracked_drive_minutes: number;
  tracked_wrench_minutes: number;
  gross_margin: number;
}

export interface TimesheetTechSummary {
  technician_id: string | null;
  technician_name: string;
  technician_color: string;
  jobs_count: number;
  completed_count: number;
  drive_minutes: number;
  wrench_minutes: number;
  total_minutes: number;
  wrench_ratio: number;
  parts_cost: number;
  revenue: number;
  gross_margin: number;
}

export type PurchaseOrderStatus = "draft" | "submitted" | "partial" | "received" | "cancelled";

export interface PurchaseOrderItem {
  id: string;
  purchase_order_id: string;
  material_id: string | null;
  parts_order_id: string | null;
  part_name: string;
  part_number: string;
  qty_ordered: number;
  qty_received: number;
  unit_cost: number;
  total: number;
  material_sku?: string | null;
  material_unit?: string | null;
  job_identifier?: string | null;
  job_id?: string | null;
}

export interface PurchaseOrder {
  id: string;
  identifier: string;
  vendor_name: string;
  vendor_contact: string;
  vendor_email: string;
  vendor_invoice_number?: string;
  destination_location_id: string | null;
  destination_location_name?: string | null;
  status: PurchaseOrderStatus;
  expected_date: string;
  subtotal: number;
  tax_amount: number;
  shipping_cost: number;
  total: number;
  notes: string;
  created_by: string;
  ordered_at: string;
  received_at: string;
  attachment_id?: string | null;
  attachment_filename?: string | null;
  attachment_mime_type?: string | null;
  created_at: string;
  updated_at: string;
  items: PurchaseOrderItem[];
}

export interface WarrantyAlert {
  id: string;
  customer_id: string;
  site_id: string;
  name: string;
  serial_number: string;
  manufacturer: string;
  model: string;
  warranty_start: string;
  warranty_end: string;
  customer_name: string;
  site_name: string;
  days_remaining: number;
  alert_state: "expired" | "expiring_soon";
}

export type AiProviderMode = "openai_compat" | "ollama" | "cli";

export interface AiPresetDefinition {
  id: string;
  label: string;
  provider_mode: AiProviderMode;
  base_url: string;
  model: string;
  cli_command: string;
  requires_key: boolean;
  vision_capable: boolean;
  notes: string;
}

export type EncryptedSettingVaultStatus =
  | "valid"
  | "unreadable_or_invalid"
  | "env_fallback"
  | "unset";

export type AiPlaintextSettingKey =
  | "ai_provider_mode"
  | "ai_base_url"
  | "ai_model"
  | "ai_cli_command";

export interface AiPlaintextFieldWarning {
  key: AiPlaintextSettingKey;
  label: string;
  value_preview: string;
  reason: string;
}

export interface AiSettingsPublic {
  enabled: boolean;
  configured: boolean;
  routing_mode?: "managed_gateway" | "byok";
  managed_gateway_url?: string;
  has_managed_virtual_api_key?: boolean;
  managed_monthly_budget_usd?: number;
  managed_fallback_model?: string;
  pii_redaction_enabled?: boolean;
  provider_mode: AiProviderMode;
  base_url: string;
  model: string;
  cli_command: string;
  timeout_sec: number;
  has_saved_key: boolean;
  has_env_key: boolean;
  has_env_gemini_fallback: boolean;
  using_env_fallback: boolean;
  env_overrides: {
    provider_mode: boolean;
    base_url: boolean;
    api_key: boolean;
    model: boolean;
    cli_command: boolean;
  };
  cli_available: boolean;
  cli_unavailable_reason: string;
  allowed_cli_executables: string[];
  presets: AiPresetDefinition[];
  ai_api_key_vault_status?: EncryptedSettingVaultStatus;
  ai_managed_virtual_api_key_vault_status?: EncryptedSettingVaultStatus;
  vault_status?: {
    ai_api_key: EncryptedSettingVaultStatus;
    ai_managed_virtual_api_key: EncryptedSettingVaultStatus;
  };
  vault_env_fallback?: {
    ai_api_key: boolean;
    ai_managed_virtual_api_key: boolean;
  };
  field_warnings?: AiPlaintextFieldWarning[];
}

export interface AiIngestionLog {
  id: string;
  doc_type: "invoice" | "dispatch" | "test";
  filename: string;
  provider_mode: string;
  model_used: string;
  status: "success" | "failed" | "disabled" | "unconfigured";
  duration_ms: number;
  raw_json: string;
  error_message: string;
  attachment_id: string | null;
  attachment_filename?: string | null;
  attachment_mime_type?: string | null;
  created_at: string;
}

export interface DocumentAttachmentRef {
  id: string;
  record_type: string;
  record_id: string;
  filename: string;
  mime_type: string;
  byte_size: number;
  url: string;
  created_at: string;
}

export interface ParsedInvoiceLineItem {
  mpn: string;
  description: string | null;
  quantity: number;
  unit_cost: number;
  list_price?: number | null;
  extended_cost: number | null;
}

export interface ParsedInvoiceLineMatch {
  mpn: string;
  match_kind: "exact_mpn" | "fuzzy" | "new_mpn";
  material_id: string | null;
  matched_name: string | null;
  matched_part_number: string | null;
  matched_unit: string;
  current_stock: number;
  matched_list_price?: number | null;
  matched_retail_price?: number | null;
  matched_pricing_mode?: MaterialPricingMode | null;
}

export interface ParsedInvoiceResponse {
  ai_status: "parsed" | "disabled" | "unconfigured" | "failed";
  error?: string;
  provider_mode: string;
  model_used: string;
  duration_ms: number;
  attachment: DocumentAttachmentRef;
  extracted: {
    distributor_name: string | null;
    distributor_invoice_number: string | null;
    po_reference: string | null;
    invoice_date: string | null;
    tax_amount: number | null;
    shipping_amount: number | null;
    line_items: ParsedInvoiceLineItem[];
  } | null;
  line_matches: ParsedInvoiceLineMatch[];
  duplicate_invoice: {
    count: number;
    unit_codes: string[];
    po_identifiers: string[];
  } | null;
  suggested_custom_fields?: Record<string, unknown>;
  suggested_tags?: EntityTagBadge[];
}

export interface ParsedDispatchResponse {
  ai_status: "parsed" | "disabled" | "unconfigured" | "failed";
  error?: string;
  provider_mode: string;
  model_used: string;
  duration_ms: number;
  attachment: DocumentAttachmentRef;
  extracted: IntakeExtractedDocument | null;
  legacy_extracted: IntakeExtractedDocument | null;
  structured?: {
    customer_name: string | null;
    phone: string | null;
    email: string | null;
    service_address: string | null;
    dispatch_source: string | null;
    work_order_source?: string | null;
    external_reference_id: string | null;
    dispatch_warranty_number?: string | null;
    scheduled_date: string | null;
    arrival_window: string | null;
    scheduled_time_window?: string | null;
    service_type?: string | null;
    equipment_type: string | null;
    product?: string | null;
    brand: string | null;
    model_number: string | null;
    serial_number: string | null;
    install_date?: string | null;
    problem_description: string | null;
    issue_description?: string | null;
    notes?: string | null;
  } | null;
  matched_customer: Record<string, unknown> | null;
  matched_service_type_id: string | null;
  suggested_custom_fields?: Record<string, unknown>;
  suggested_tags?: EntityTagBadge[];
}

export interface JobMessage {
  id: string;
  job_id: string;
  job_identifier?: string;
  customer_name?: string;
  client_msg_id?: string | null;
  audience: "internal" | "customer";
  sender_type: "staff" | "customer" | "system";
  sender_user_id: string | null;
  sender_username: string;
  sender_name: string;
  sender_role: string;
  body: string;
  pinned: number;
  mentions: string[];
  created_at: string;
  pending?: boolean;
}

export interface MentionableUser {
  username: string;
  display_name: string;
  role_name: string;
}

export interface InboxThread {
  job_id: string;
  job_identifier: string;
  job_status: JobStatus;
  scheduled_date: string;
  scheduled_time: string;
  customer_id: string;
  customer_name: string;
  customer_phone: string;
  customer_email: string;
  technician_name: string | null;
  internal_count: number;
  customer_count: number;
  pinned_count: number;
  internal_unread: number;
  customer_unread: number;
  mention_unread: number;
  total_unread: number;
  last_message_body: string;
  last_sender_name: string;
  last_audience: "internal" | "customer";
  last_message_at: string;
}

export interface NotificationTemplate {
  id: string;
  template_key: string;
  name: string;
  description: string;
  channel: "sms" | "email" | "both";
  subject: string;
  body: string;
  auto_send: number;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface OutboundMessage {
  id: string;
  job_id: string | null;
  job_identifier?: string | null;
  customer_id: string;
  customer_name?: string;
  template_key: string | null;
  channel: "sms" | "email" | "webhook" | "portal";
  recipient: string;
  subject: string;
  body: string;
  status: "queued" | "sent" | "delivered" | "logged" | "failed" | "blocked";
  provider: string;
  provider_response: string;
  retry_count: number;
  triggered_by: string;
  created_at: string;
  sent_at: string;
}

export interface NotificationEventToggles {
  booking_confirmed: { email: boolean; sms: boolean };
  tech_en_route: { email: boolean; sms: boolean };
  job_completed: { email: boolean; sms: boolean };
}

export interface SafeSmtpSettings {
  email_enabled: boolean;
  smtp_host: string;
  smtp_port: number;
  smtp_secure: boolean;
  smtp_user: string;
  smtp_pass_masked: string;
  has_smtp_pass: boolean;
  smtp_pass_vault_status?: EncryptedSettingVaultStatus;
  smtp_from_name: string;
  event_toggles: NotificationEventToggles;
}

export interface NotificationLogRecord {
  id: string;
  job_id: string | null;
  customer_id: string | null;
  channel: "email" | "sms";
  event_type: string;
  recipient: string;
  status: "sent" | "failed" | "skipped";
  provider_message_id: string;
  error_message: string;
  created_at: string;
}

export interface CommsUnreadSummary {
  internal_unread: number;
  customer_unread: number;
  mentions_unread: number;
  total_unread: number;
  by_job: Record<string, { internal: number; customer: number; total: number }>;
}

export type WarrantyStatus = "active" | "expiring_soon" | "expired" | "none";

export interface RepeatRepairRef {
  id: string;
  identifier: string;
  scheduled_date: string;
  status: string;
  completed_at: string;
}

export interface SlaWarningInfo {
  level: "on_track" | "due_soon" | "overdue";
  reason: string;
}

export interface JobTemplate {
  id: string;
  name: string;
  description: string;
  service_type_id: string | null;
  service_type_name?: string | null;
  service_type_color?: string | null;
  default_priority: Priority;
  default_duration: number;
  default_price: number;
  default_notes: string;
  custom_fields: Record<string, unknown>;
  tag_ids: string[];
  checklist_items: string[];
  is_active: boolean;
  created_at: string;
  updated_at: string;
}
