export type EntityType = "job" | "customer" | "equipment" | "inventory";
export type TagMatchMode = "any" | "all";

export const ENTITY_TYPES: readonly EntityType[] = ["job", "customer", "equipment", "inventory"] as const;

export const ENTITY_LABELS: Record<EntityType, string> = {
  job: "Jobs / Tickets",
  customer: "Customers",
  equipment: "Equipment",
  inventory: "Inventory",
};

export type CustomFieldType =
  | "text"
  | "textarea"
  | "number"
  | "select"
  | "multiselect"
  | "checkbox"
  | "date";

export const CUSTOM_FIELD_TYPES: readonly { value: CustomFieldType; label: string }[] = [
  { value: "text", label: "Text" },
  { value: "textarea", label: "Textarea" },
  { value: "number", label: "Number" },
  { value: "select", label: "Dropdown Select" },
  { value: "multiselect", label: "Multi-Select" },
  { value: "checkbox", label: "Checkbox" },
  { value: "date", label: "Date" },
] as const;

export type VisibilityOperator =
  | "equals"
  | "not_equals"
  | "contains"
  | "in"
  | "is_checked"
  | "is_empty";

export const VISIBILITY_OPERATORS: readonly { value: VisibilityOperator; label: string; needsValue: boolean }[] = [
  { value: "equals", label: "equals", needsValue: true },
  { value: "not_equals", label: "does not equal", needsValue: true },
  { value: "contains", label: "contains", needsValue: true },
  { value: "in", label: "is one of (comma-separated)", needsValue: true },
  { value: "is_checked", label: "is checked", needsValue: false },
  { value: "is_empty", label: "is empty", needsValue: false },
] as const;

export interface VisibilityCondition {
  source_field: string;
  operator: VisibilityOperator;
  value?: unknown;
}

export interface VisibilityRulesConfig {
  match: "ALL" | "ANY";
  conditions: VisibilityCondition[];
}

export interface CoreFieldSpec {
  entity_type: EntityType;
  field_key: string;
  default_label: string;
  default_placeholder: string;
  default_required: boolean;
  /** Default selectable options for built-in dropdown core fields (e.g., dispatch_source). */
  default_options?: readonly string[];
  /** True for system-mandatory columns that Admins are blocked from hiding. */
  system_locked?: boolean;
}

export interface RoleSummary {
  id: string;
  name: string;
  is_system?: boolean;
  is_system_admin?: boolean;
}

export interface CoreFieldOverride {
  id?: string;
  entity_type: EntityType;
  field_key: string;
  custom_label: string | null;
  placeholder: string | null;
  is_required: boolean;
  is_hidden: boolean;
  show_on_hud_card?: boolean;
  editable_role_ids?: string[];
  options?: string[];
  updated_at?: string;
}

export interface ResolvedCoreFieldMeta {
  field_key: string;
  label: string;
  placeholder: string;
  is_required: boolean;
  is_hidden: boolean;
  show_on_hud_card: boolean;
  system_locked: boolean;
  editable_role_ids: string[];
  editable_role_names: string[];
  options: string[];
  can_edit: boolean;
}

export interface CustomFieldDefinition {
  id: string;
  entity_type: EntityType;
  field_key: string;
  display_label: string;
  field_type: CustomFieldType;
  options: string[];
  default_value: string | null;
  placeholder: string | null;
  is_required: boolean;
  show_on_hud_card?: boolean;
  show_on_portal_pdf?: boolean;
  sort_order: number;
  visibility_rules: VisibilityRulesConfig | null;
  editable_role_ids?: string[];
  is_active: boolean;
  created_at?: string;
}

export interface TagDefinition {
  id: string;
  name: string;
  color: string;
  allowed_entities: EntityType[];
  sort_order: number;
  is_active: boolean;
  created_by_username?: string;
  created_at?: string;
}

export interface EntityTagBadge {
  id: string;
  name: string;
  color: string;
  assigned_by_username?: string;
  created_at?: string;
}

export interface CustomizationBootstrap {
  coreOverrides: CoreFieldOverride[];
  customFields: CustomFieldDefinition[];
  archivedCustomFields?: CustomFieldDefinition[];
  tags: TagDefinition[];
  roles?: RoleSummary[];
  updatedAt: string;
}

export const TAG_COLOR_PRESETS: readonly { label: string; value: string }[] = [
  { label: "Slate", value: "#475569" },
  { label: "Blue", value: "#2563eb" },
  { label: "Teal", value: "#0d9488" },
  { label: "Emerald", value: "#16a34a" },
  { label: "Amber", value: "#d97706" },
  { label: "Orange", value: "#ea580c" },
  { label: "Crimson", value: "#dc2626" },
  { label: "Violet", value: "#7c3aed" },
] as const;

export const CORE_FIELD_REGISTRY: Record<EntityType, readonly CoreFieldSpec[]> = {
  job: [
    { entity_type: "job", field_key: "customer_name", default_label: "Customer", default_placeholder: "Customer name", default_required: true, system_locked: true },
    { entity_type: "job", field_key: "scheduled_date", default_label: "Scheduled Date", default_placeholder: "YYYY-MM-DD", default_required: true, system_locked: true },
    { entity_type: "job", field_key: "scheduled_time", default_label: "Arrival Time", default_placeholder: "09:00", default_required: false },
    { entity_type: "job", field_key: "service_type", default_label: "Service Type", default_placeholder: "Select service type", default_required: false },
    { entity_type: "job", field_key: "priority", default_label: "Priority", default_placeholder: "normal / high / urgent", default_required: false },
    {
      entity_type: "job",
      field_key: "dispatch_source",
      default_label: "Dispatch Source",
      default_placeholder: "Select dispatch source",
      default_required: false,
      default_options: [
        "Direct Phone",
        "Customer Portal",
        "Manufacturer Warranty",
        "Home Warranty",
        "Repeat Customer",
        "Referral",
        "Google / Web",
        "Other",
      ],
    },
    { entity_type: "job", field_key: "warranty_claim_number", default_label: "Warranty #", default_placeholder: "Claim / Dispatch #", default_required: false },
    { entity_type: "job", field_key: "approval_number", default_label: "Approval #", default_placeholder: "Authorization #", default_required: false },
    { entity_type: "job", field_key: "address", default_label: "Service Address", default_placeholder: "Street address, city, state", default_required: false },
    { entity_type: "job", field_key: "duration", default_label: "Duration (min)", default_placeholder: "60", default_required: false },
    { entity_type: "job", field_key: "price", default_label: "Estimated Price", default_placeholder: "0.00", default_required: false },
    { entity_type: "job", field_key: "notes", default_label: "Customer Issue & Job Notes", default_placeholder: "Describe symptoms, access notes, or instructions", default_required: false },
    { entity_type: "job", field_key: "completion_notes", default_label: "Completion Notes", default_placeholder: "Resolution summary for customer & billing", default_required: false },
  ],
  customer: [
    { entity_type: "customer", field_key: "customer_name", default_label: "Customer Name", default_placeholder: "Full name or company", default_required: true, system_locked: true },
    { entity_type: "customer", field_key: "phone", default_label: "Phone", default_placeholder: "(555) 123-4567", default_required: false },
    { entity_type: "customer", field_key: "email", default_label: "Email", default_placeholder: "customer@example.com", default_required: false },
    { entity_type: "customer", field_key: "address", default_label: "Street Address", default_placeholder: "123 Main St", default_required: false },
    { entity_type: "customer", field_key: "city", default_label: "City", default_placeholder: "City", default_required: false },
    { entity_type: "customer", field_key: "state", default_label: "State / Province", default_placeholder: "TX", default_required: false },
    { entity_type: "customer", field_key: "zip", default_label: "Postal / ZIP", default_placeholder: "78701", default_required: false },
    { entity_type: "customer", field_key: "notes", default_label: "Account Notes", default_placeholder: "Gate codes, billing preferences, VIP notes", default_required: false },
  ],
  equipment: [
    { entity_type: "equipment", field_key: "name", default_label: "Equipment Name", default_placeholder: "e.g., Rooftop Unit 2, Refrigerator", default_required: true, system_locked: true },
    { entity_type: "equipment", field_key: "serial_number", default_label: "Serial Number", default_placeholder: "Unique serial #", default_required: true, system_locked: true },
    { entity_type: "equipment", field_key: "manufacturer", default_label: "Brand / Manufacturer", default_placeholder: "e.g., Carrier, Whirlpool, Trane", default_required: false },
    { entity_type: "equipment", field_key: "model", default_label: "Model Number", default_placeholder: "Model #", default_required: false },
    { entity_type: "equipment", field_key: "status", default_label: "Status", default_placeholder: "in_service", default_required: false },
    { entity_type: "equipment", field_key: "installation_date", default_label: "Installation Date", default_placeholder: "YYYY-MM-DD", default_required: false },
    { entity_type: "equipment", field_key: "commissioning_date", default_label: "Commissioning Date", default_placeholder: "YYYY-MM-DD", default_required: false },
    { entity_type: "equipment", field_key: "warranty_start", default_label: "Warranty Start", default_placeholder: "YYYY-MM-DD", default_required: false },
    { entity_type: "equipment", field_key: "warranty_end", default_label: "Warranty End", default_placeholder: "YYYY-MM-DD", default_required: false },
    { entity_type: "equipment", field_key: "notes", default_label: "Equipment Notes", default_placeholder: "Filter sizes, specs, location details", default_required: false },
  ],
  inventory: [
    { entity_type: "inventory", field_key: "name", default_label: "Part Name", default_placeholder: "Descriptive part title", default_required: true, system_locked: true },
    { entity_type: "inventory", field_key: "mpn", default_label: "Manufacturer Part Number (MPN)", default_placeholder: "e.g., WPW10312695", default_required: true, system_locked: true },
    { entity_type: "inventory", field_key: "sku", default_label: "Internal SKU", default_placeholder: "Optional SKU", default_required: false },
    { entity_type: "inventory", field_key: "supplier", default_label: "Preferred Distributor", default_placeholder: "e.g., Marcone, Johnstone", default_required: false },
    { entity_type: "inventory", field_key: "unit", default_label: "Unit of Measure", default_placeholder: "ea / ft / lb / kit", default_required: false },
    { entity_type: "inventory", field_key: "unit_cost", default_label: "Default Unit Cost", default_placeholder: "0.00", default_required: false },
    { entity_type: "inventory", field_key: "reorder_point", default_label: "Reorder Point", default_placeholder: "5", default_required: false },
  ],
} as const;

export const CORE_FIELD_DB_ALIAS_MAP: Record<EntityType, Record<string, string>> = {
  job: {
    customer_id: "customer_name",
    customer_name: "customer_name",
    service_type_id: "service_type",
    service_type: "service_type",
    scheduled_date: "scheduled_date",
    scheduled_time: "scheduled_time",
    priority: "priority",
    dispatch_source: "dispatch_source",
    warranty_claim_number: "warranty_claim_number",
    approval_number: "approval_number",
    address: "address",
    duration: "duration",
    price: "price",
    notes: "notes",
    completion_notes: "completion_notes",
  },
  customer: {
    name: "customer_name",
    customer_name: "customer_name",
    phone: "phone",
    email: "email",
    address: "address",
    city: "city",
    state: "state",
    zip: "zip",
    notes: "notes",
  },
  equipment: {
    name: "name",
    serial_number: "serial_number",
    manufacturer: "manufacturer",
    model: "model",
    status: "status",
    installation_date: "installation_date",
    commissioning_date: "commissioning_date",
    warranty_start: "warranty_start",
    warranty_end: "warranty_end",
    notes: "notes",
  },
  inventory: {
    name: "name",
    part_number: "mpn",
    mpn: "mpn",
    sku: "sku",
    supplier: "supplier",
    unit: "unit",
    unit_cost: "unit_cost",
    reorder_point: "reorder_point",
  },
};

export function resolveCoreFieldKeyAlias(entityType: EntityType, fieldKey: string): string {
  return CORE_FIELD_DB_ALIAS_MAP[entityType]?.[fieldKey] || fieldKey;
}

export function normalizeEditableRoleIds(raw: unknown): string[] {
  if (!raw) return [];
  let parsed = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "[]" || trimmed === "null") return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return Array.from(new Set(parsed.map((v) => String(v || "").trim()).filter(Boolean)));
}

export function canRoleEditField(params: {
  editableRoleIds?: ReadonlyArray<string> | null;
  roleId?: string | null;
  isSystemAdmin?: boolean;
  bypass?: boolean;
}): boolean {
  if (params.bypass || params.isSystemAdmin) return true;
  const list = params.editableRoleIds;
  if (!list || list.length === 0) return true;
  if (!params.roleId) return false;
  return list.includes(params.roleId);
}

export function resolveEditableRoleNames(
  editableRoleIds: ReadonlyArray<string> | null | undefined,
  roles: ReadonlyArray<RoleSummary> | null | undefined,
): string[] {
  if (!editableRoleIds || editableRoleIds.length === 0) return [];
  const byId = new Map((roles || []).map((r) => [r.id, r.name]));
  return editableRoleIds.map((id) => byId.get(id) || id).filter(Boolean);
}

export function isValidEntityType(value: string): value is EntityType {
  return value === "job" || value === "customer" || value === "equipment" || value === "inventory";
}

export function isSystemLockedCoreField(entityType: EntityType, fieldKey: string): boolean {
  const canonical = resolveCoreFieldKeyAlias(entityType, fieldKey);
  const spec = CORE_FIELD_REGISTRY[entityType]?.find((f) => f.field_key === canonical);
  return Boolean(spec?.system_locked);
}

export function resolveCoreFieldMeta(
  entityType: EntityType,
  fieldKey: string,
  overrides: ReadonlyArray<CoreFieldOverride>,
  roleCtx?: {
    roleId?: string | null;
    isSystemAdmin?: boolean;
    bypass?: boolean;
    roles?: ReadonlyArray<RoleSummary>;
  },
): ResolvedCoreFieldMeta {
  const canonical = resolveCoreFieldKeyAlias(entityType, fieldKey);
  const spec = CORE_FIELD_REGISTRY[entityType]?.find((f) => f.field_key === canonical);
  const ov = overrides.find((o) => o.entity_type === entityType && o.field_key === canonical);
  const systemLocked = Boolean(spec?.system_locked);
  const editableRoleIds = normalizeEditableRoleIds(ov?.editable_role_ids);
  const resolvedOptions =
    Array.isArray(ov?.options) && ov.options.length > 0
      ? ov.options
      : Array.isArray(spec?.default_options)
        ? [...spec.default_options]
        : [];
  return {
    field_key: canonical,
    label: (ov?.custom_label && ov.custom_label.trim()) || spec?.default_label || canonical,
    placeholder: (ov?.placeholder !== null && ov?.placeholder !== undefined ? ov.placeholder : spec?.default_placeholder) || "",
    is_required: systemLocked ? true : ov ? Boolean(ov.is_required) : Boolean(spec?.default_required),
    is_hidden: systemLocked ? false : Boolean(ov?.is_hidden),
    show_on_hud_card: Boolean(ov?.show_on_hud_card),
    system_locked: systemLocked,
    editable_role_ids: editableRoleIds,
    editable_role_names: resolveEditableRoleNames(editableRoleIds, roleCtx?.roles),
    options: resolvedOptions,
    can_edit: canRoleEditField({
      editableRoleIds,
      roleId: roleCtx?.roleId,
      isSystemAdmin: roleCtx?.isSystemAdmin,
      bypass: roleCtx?.bypass,
    }),
  };
}

export function slugifyCustomFieldKey(displayLabel: string): string {
  const slug = String(displayLabel || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const base = slug || "field";
  return base.startsWith("cf_") ? base : `cf_${base}`;
}

export function normalizeVisibilityRules(raw: unknown): VisibilityRulesConfig | null {
  if (!raw) return null;
  let parsed = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "null" || trimmed === "[]" || trimmed === "{}") return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (Array.isArray(parsed)) {
    const conditions = parsed.filter(isConditionLike);
    return conditions.length > 0 ? { match: "ALL", conditions } : null;
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const rawConds = Array.isArray(obj.conditions) ? obj.conditions : [];
    const conditions = rawConds.filter(isConditionLike);
    if (conditions.length === 0) return null;
    const match = String(obj.match || "ALL").toUpperCase() === "ANY" ? "ANY" : "ALL";
    return { match, conditions };
  }
  return null;
}

function isConditionLike(item: unknown): item is VisibilityCondition {
  if (!item || typeof item !== "object") return false;
  const c = item as Record<string, unknown>;
  const op = String(c.operator || "");
  const validOp =
    op === "equals" ||
    op === "not_equals" ||
    op === "contains" ||
    op === "in" ||
    op === "is_checked" ||
    op === "is_empty";
  return typeof c.source_field === "string" && c.source_field.trim().length > 0 && validOp;
}

export interface RuleEvaluationContext {
  coreValues?: Record<string, unknown>;
  customValues?: Record<string, unknown>;
  /** Tag names and/or tag IDs currently assigned to the record. */
  assignedTags?: ReadonlyArray<string | { id?: string; name?: string }>;
}

function normalizeComparable(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "boolean") return val ? "true" : "false";
  return String(val).trim().toLowerCase();
}

function isValueEmpty(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === "boolean") return !val;
  if (Array.isArray(val)) return val.length === 0;
  return String(val).trim() === "";
}

function isValueChecked(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  const s = normalizeComparable(val);
  return s === "true" || s === "1" || s === "yes" || s === "on";
}

function extractTagTokens(tags?: ReadonlyArray<string | { id?: string; name?: string }>): string[] {
  if (!tags || tags.length === 0) return [];
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t === "string") {
      const clean = t.trim().toLowerCase();
      if (clean) out.push(clean);
    } else if (t && typeof t === "object") {
      if (t.name && t.name.trim()) out.push(t.name.trim().toLowerCase());
      if (t.id && t.id.trim()) out.push(t.id.trim().toLowerCase());
    }
  }
  return out;
}

function resolveSourceValue(sourceField: string, ctx: RuleEvaluationContext): unknown {
  const key = sourceField.trim();
  if (key === "__tags" || key === "tags") {
    return extractTagTokens(ctx.assignedTags);
  }
  if (ctx.customValues && key in ctx.customValues) {
    return ctx.customValues[key];
  }
  if (ctx.coreValues && key in ctx.coreValues) {
    return ctx.coreValues[key];
  }
  // Friendly aliases between registry keys and DB column names
  if (ctx.coreValues) {
    if (key === "customer_name") return ctx.coreValues.customer_name ?? ctx.coreValues.name;
    if (key === "mpn") return ctx.coreValues.mpn ?? ctx.coreValues.part_number;
    if (key === "brand" || key === "equipment_type") {
      return ctx.coreValues[key] ?? ctx.coreValues.manufacturer ?? ctx.coreValues.name;
    }
    if (key === "service_type") return ctx.coreValues.service_type ?? ctx.coreValues.service_type_name;
  }
  return undefined;
}

function evaluateSingleCondition(cond: VisibilityCondition, ctx: RuleEvaluationContext): boolean {
  const sourceVal = resolveSourceValue(cond.source_field, ctx);
  const op = cond.operator;

  if (op === "is_empty") {
    return isValueEmpty(sourceVal);
  }
  if (op === "is_checked") {
    return isValueChecked(sourceVal);
  }

  const targetList: string[] = Array.isArray(cond.value)
    ? cond.value.map(normalizeComparable).filter(Boolean)
    : typeof cond.value === "string"
      ? cond.value
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      : cond.value !== null && cond.value !== undefined
        ? [normalizeComparable(cond.value)]
        : [];
  const targetSingle = normalizeComparable(cond.value);

  if (Array.isArray(sourceVal)) {
    const arrNorm = sourceVal.map(normalizeComparable).filter(Boolean);
    if (op === "equals") {
      return targetSingle !== "" && arrNorm.includes(targetSingle);
    }
    if (op === "not_equals") {
      return targetSingle === "" ? arrNorm.length > 0 : !arrNorm.includes(targetSingle);
    }
    if (op === "contains") {
      if (!targetSingle) return false;
      return arrNorm.some((item) => item === targetSingle || item.includes(targetSingle));
    }
    if (op === "in") {
      return targetList.some((t) => arrNorm.includes(t));
    }
    return false;
  }

  const sourceNorm = normalizeComparable(sourceVal);
  if (op === "equals") {
    return sourceNorm === targetSingle;
  }
  if (op === "not_equals") {
    return sourceNorm !== targetSingle;
  }
  if (op === "contains") {
    if (!targetSingle) return false;
    return sourceNorm.includes(targetSingle);
  }
  if (op === "in") {
    return targetList.includes(sourceNorm);
  }
  return false;
}

/**
 * Evaluates a field's visibility rule against current core values, custom values, and assigned tags.
 * Returns `true` when there are no rules configured or when the rule condition(s) pass.
 */
export function evaluateVisibilityRules(
  rules: VisibilityRulesConfig | VisibilityCondition[] | string | null | undefined,
  ctx: RuleEvaluationContext,
): boolean {
  const normalized = normalizeVisibilityRules(rules);
  if (!normalized || normalized.conditions.length === 0) return true;
  if (normalized.match === "ANY") {
    return normalized.conditions.some((cond) => evaluateSingleCondition(cond, ctx));
  }
  return normalized.conditions.every((cond) => evaluateSingleCondition(cond, ctx));
}

export function getVisibleCustomFields(
  definitions: ReadonlyArray<CustomFieldDefinition>,
  ctx: RuleEvaluationContext,
): CustomFieldDefinition[] {
  return definitions
    .filter((d) => d.is_active)
    .sort((a, b) => a.sort_order - b.sort_order)
    .filter((d) => evaluateVisibilityRules(d.visibility_rules, ctx));
}

export interface CustomFieldValidationResult {
  valid: boolean;
  sanitized: Record<string, unknown>;
  errors: Record<string, string>;
}

/**
 * Validates and sanitizes submitted custom field values against active definitions.
 * - Preserves values for hidden or archived fields without blocking validation (per user decision).
 * - Enforces required checks strictly on currently visible active fields.
 */
export function validateCustomFields(
  definitions: ReadonlyArray<CustomFieldDefinition>,
  incomingValues: Record<string, unknown> | null | undefined,
  ctx: {
    coreValues?: Record<string, unknown>;
    assignedTags?: ReadonlyArray<string | { id?: string; name?: string }>;
    existingValues?: Record<string, unknown>;
  } = {},
): CustomFieldValidationResult {
  const merged: Record<string, unknown> = {
    ...(ctx.existingValues && typeof ctx.existingValues === "object" ? ctx.existingValues : {}),
    ...(incomingValues && typeof incomingValues === "object" ? incomingValues : {}),
  };

  const sanitized: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  const defByKey = new Map<string, CustomFieldDefinition>();
  for (const d of definitions) {
    defByKey.set(d.field_key, d);
  }

  // First sanitize incoming typed fields and preserve existing/hidden values safely
  for (const [k, rawVal] of Object.entries(merged)) {
    if (!k || k.length > 80) continue;
    const def = defByKey.get(k);
    if (!def) {
      // Preserve archived/legacy custom field keys safely if primitive or string array
      if (
        rawVal === null ||
        typeof rawVal === "string" ||
        typeof rawVal === "number" ||
        typeof rawVal === "boolean" ||
        (Array.isArray(rawVal) && rawVal.every((x) => typeof x === "string"))
      ) {
        sanitized[k] = typeof rawVal === "string" ? rawVal.slice(0, 4000) : rawVal;
      }
      continue;
    }

    switch (def.field_type) {
      case "checkbox":
        sanitized[k] = isValueChecked(rawVal);
        break;
      case "number": {
        if (rawVal === "" || rawVal === null || rawVal === undefined) {
          sanitized[k] = "";
        } else {
          const n = typeof rawVal === "number" ? rawVal : Number(String(rawVal).trim());
          if (Number.isFinite(n)) {
            sanitized[k] = n;
          } else {
            sanitized[k] = String(rawVal).slice(0, 64);
            errors[k] = `${def.display_label} must be a valid number.`;
          }
        }
        break;
      }
      case "multiselect": {
        const arr = Array.isArray(rawVal)
          ? rawVal.map((v) => String(v).trim()).filter(Boolean)
          : typeof rawVal === "string" && rawVal.trim()
            ? rawVal
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        sanitized[k] = Array.from(new Set(arr)).slice(0, 100);
        break;
      }
      case "select":
      case "date":
      case "text":
      case "textarea":
      default: {
        sanitized[k] = rawVal === null || rawVal === undefined ? "" : String(rawVal).slice(0, 4000);
        break;
      }
    }
  }

  // Evaluate visibility and required constraints only on active visible fields
  const evalCtx: RuleEvaluationContext = {
    coreValues: ctx.coreValues,
    customValues: sanitized,
    assignedTags: ctx.assignedTags,
  };

  for (const def of definitions) {
    if (!def.is_active) continue;
    const isVisible = evaluateVisibilityRules(def.visibility_rules, evalCtx);
    if (!isVisible) {
      // Hidden fields never block submission; clear any type error on hidden fields
      delete errors[def.field_key];
      continue;
    }
    if (def.is_required && !errors[def.field_key]) {
      const val = sanitized[def.field_key];
      if (def.field_type === "checkbox") {
        if (!isValueChecked(val)) {
          errors[def.field_key] = `${def.display_label} is required.`;
        }
      } else if (isValueEmpty(val)) {
        errors[def.field_key] = `${def.display_label} is required.`;
      }
    }
  }

  return {
    valid: Object.keys(errors).length === 0,
    sanitized,
    errors,
  };
}

export function parseCustomFieldsJson(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "{}") return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}
