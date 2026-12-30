import { useEffect, useMemo, useState } from "preact/hooks";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  Edit3,
  Eye,
  Lock,
  Plus,
  RotateCcw,
  Save,
  Shield,
  Sliders,
  Tag,
  Trash2,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import {
  CORE_FIELD_REGISTRY,
  CUSTOM_FIELD_TYPES,
  ENTITY_LABELS,
  ENTITY_TYPES,
  slugifyCustomFieldKey,
  TAG_COLOR_PRESETS,
  VISIBILITY_OPERATORS,
  type CoreFieldOverride,
  type CustomFieldDefinition,
  type CustomFieldType,
  type EntityType,
  type RoleSummary,
  type TagDefinition,
  type VisibilityCondition,
  type VisibilityOperator,
  type VisibilityRulesConfig,
} from "../../shared/field-rules";

interface AdminCustomizationPayload {
  coreOverrides: CoreFieldOverride[];
  customFields: CustomFieldDefinition[];
  tags: TagDefinition[];
  tagUsageCounts: Record<string, number>;
  fieldUsageCounts: Record<string, number>;
  roles?: RoleSummary[];
}

interface CoreDraft {
  custom_label: string;
  placeholder: string;
  is_required: boolean;
  is_hidden: boolean;
  show_on_hud_card: boolean;
  editable_role_ids: string[];
  options: string[];
  optionInput: string;
  dirty: boolean;
}

interface CustomFieldFormState {
  id: string | null;
  entity_type: EntityType;
  display_label: string;
  field_key: string;
  field_type: CustomFieldType;
  options: string[];
  optionInput: string;
  default_value: string;
  placeholder: string;
  is_required: boolean;
  show_on_hud_card: boolean;
  show_on_portal_pdf: boolean;
  editable_role_ids: string[];
  conditionalEnabled: boolean;
  match: "ALL" | "ANY";
  conditions: VisibilityCondition[];
}

function emptyCustomFieldForm(entityType: EntityType): CustomFieldFormState {
  return {
    id: null,
    entity_type: entityType,
    display_label: "",
    field_key: "",
    field_type: "text",
    options: [],
    optionInput: "",
    default_value: "",
    placeholder: "",
    is_required: false,
    show_on_hud_card: false,
    show_on_portal_pdf: false,
    editable_role_ids: [],
    conditionalEnabled: false,
    match: "ALL",
    conditions: [{ source_field: "__tags", operator: "contains", value: "" }],
  };
}

function summarizeRoleScope(roleIds: string[] | undefined, roles: RoleSummary[]): string {
  if (!roleIds || roleIds.length === 0) return "All Roles";
  const names = roleIds
    .map((id) => roles.find((r) => r.id === id)?.name)
    .filter((n): n is string => Boolean(n));
  if (names.length === 0) return "Admin only";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]}, ${names[1]}`;
  return `${names[0]} +${names.length - 1}`;
}

function toggleRoleIdInScope(
  current: string[],
  targetRoleId: string,
  checked: boolean,
  allRoles: RoleSummary[],
): string[] {
  const adminIds = allRoles.filter((r) => r.is_system_admin).map((r) => r.id);
  const allIds = allRoles.map((r) => r.id);
  const effectiveSet = new Set(current.length === 0 ? allIds : [...current, ...adminIds]);
  if (checked) {
    effectiveSet.add(targetRoleId);
  } else {
    effectiveSet.delete(targetRoleId);
  }
  const allChecked = allRoles.length > 0 && allRoles.every((r) => effectiveSet.has(r.id));
  if (allChecked) return [];
  const next = Array.from(effectiveSet);
  if (next.length === 0 && adminIds.length > 0) return adminIds;
  return next;
}

function describeRule(rule: VisibilityRulesConfig | null): string {
  if (!rule || rule.conditions.length === 0) return "Always visible";
  const parts = rule.conditions.map((c) => {
    const src = c.source_field === "__tags" ? "Tags" : c.source_field;
    if (c.operator === "is_checked" || c.operator === "is_empty") {
      return `${src} ${c.operator.replace("_", " ")}`;
    }
    const val = Array.isArray(c.value) ? c.value.join(", ") : String(c.value ?? "");
    return `${src} ${c.operator.replace("_", " ")} "${val}"`;
  });
  return `Show if ${rule.match}: ${parts.join(rule.match === "ALL" ? " AND " : " OR ")}`;
}

export function FieldsTagsManager({
  onBanner,
}: {
  onBanner?: (msg: string) => void;
}) {
  const { customization, setError, refreshCustomization, workspace } = useApp();
  const warrantyBillingEnabled = Boolean(workspace.warranty_billing_enabled);
  const [subTab, setSubTab] = useState<"fields" | "tags">("fields");
  const [entityType, setEntityType] = useState<EntityType>("job");
  const [loading, setLoading] = useState(true);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [recentlySavedCoreKey, setRecentlySavedCoreKey] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [openCoreRoleKey, setOpenCoreRoleKey] = useState<string | null>(null);
  const [openCoreOptionsKey, setOpenCoreOptionsKey] = useState<string | null>(null);

  const [data, setData] = useState<AdminCustomizationPayload>({
    coreOverrides: [],
    customFields: [],
    tags: [],
    tagUsageCounts: {},
    fieldUsageCounts: {},
    roles: [],
  });
  const [customFieldStatusFilter, setCustomFieldStatusFilter] = useState<"active" | "archived">("active");
  const [deleteTargetField, setDeleteTargetField] = useState<CustomFieldDefinition | null>(null);
  const [deletingField, setDeletingField] = useState(false);

  // Inline drafts for core fields of the currently active entity
  const [coreDrafts, setCoreDrafts] = useState<Record<string, CoreDraft>>({});

  // Custom field builder modal/drawer state
  const [fieldModalOpen, setFieldModalOpen] = useState(false);
  const [fieldForm, setFieldForm] = useState<CustomFieldFormState>(() => emptyCustomFieldForm("job"));
  const [savingField, setSavingField] = useState(false);

  useBackLayer({
    open: fieldModalOpen,
    id: "custom-field-modal",
    onClose: () => setFieldModalOpen(false),
    disabled: savingField,
  });

  useBackLayer({
    open: deleteTargetField !== null,
    id: "delete-custom-field-modal",
    onClose: () => setDeleteTargetField(null),
    disabled: deletingField,
  });

  // Tag create/edit form state
  const [editingTagId, setEditingTagId] = useState<string | null>(null);
  const [tagName, setTagName] = useState("");
  const [tagColor, setTagColor] = useState<string>(TAG_COLOR_PRESETS[1].value);
  const [tagEntities, setTagEntities] = useState<EntityType[]>([...ENTITY_TYPES]);
  const [savingTag, setSavingTag] = useState(false);

  const notify = (msg: string) => {
    setBanner(msg);
    onBanner?.(msg);
  };

  const loadAdminCustomization = async () => {
    setLoading(true);
    try {
      const res = await api<AdminCustomizationPayload>("GET", "/api/admin/customization");
      setData({
        coreOverrides: res.coreOverrides || [],
        customFields: res.customFields || [],
        tags: res.tags || [],
        tagUsageCounts: res.tagUsageCounts || {},
        fieldUsageCounts: res.fieldUsageCounts || {},
        roles: res.roles || [],
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAdminCustomization();
  }, []);

  const availableRoles = useMemo(
    () => (data.roles && data.roles.length > 0 ? data.roles : customization.roles) || [],
    [data.roles, customization.roles],
  );

  // Rebuild core field drafts whenever entityType, server overrides, or warranty toggle change
  useEffect(() => {
    setOpenCoreRoleKey(null);
    setOpenCoreOptionsKey(null);
    const specs = (CORE_FIELD_REGISTRY[entityType] || []).filter(
      (spec) =>
        !(
          entityType === "job" &&
          !warrantyBillingEnabled &&
          (spec.field_key === "warranty_claim_number" || spec.field_key === "approval_number")
        ),
    );
    const next: Record<string, CoreDraft> = {};
    for (const spec of specs) {
      const ov = data.coreOverrides.find(
        (o) => o.entity_type === entityType && o.field_key === spec.field_key,
      );
      const resolvedOptions =
        Array.isArray(ov?.options) && ov.options.length > 0
          ? [...ov.options]
          : spec.default_options
            ? [...spec.default_options]
            : [];
      next[spec.field_key] = {
        custom_label: ov?.custom_label ?? "",
        placeholder: ov?.placeholder ?? "",
        is_required: spec.system_locked ? true : ov ? Boolean(ov.is_required) : spec.default_required,
        is_hidden: spec.system_locked ? false : Boolean(ov?.is_hidden),
        show_on_hud_card: Boolean(ov?.show_on_hud_card),
        editable_role_ids: Array.isArray(ov?.editable_role_ids) ? [...ov.editable_role_ids] : [],
        options: resolvedOptions,
        optionInput: "",
        dirty: false,
      };
    }
    setCoreDrafts(next);
  }, [entityType, data.coreOverrides, warrantyBillingEnabled]);

  const entityCustomFields = useMemo(
    () =>
      data.customFields
        .filter((f) => {
          if (f.entity_type !== entityType) return false;
          // Retired legacy duplicate consolidated into built-in `dispatch_source` core field
          if (f.entity_type === "job" && f.field_key === "cf_dispatch_source" && !f.is_active) {
            return false;
          }
          return true;
        })
        .sort((a, b) => a.sort_order - b.sort_order),
    [data.customFields, entityType],
  );

  const activeEntityCustomFields = useMemo(
    () => entityCustomFields.filter((f) => f.is_active),
    [entityCustomFields],
  );

  const archivedEntityCustomFields = useMemo(
    () => entityCustomFields.filter((f) => !f.is_active),
    [entityCustomFields],
  );

  const displayedEntityCustomFields =
    customFieldStatusFilter === "active" ? activeEntityCustomFields : archivedEntityCustomFields;

  const sortedTags = useMemo(
    () => [...data.tags].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)),
    [data.tags],
  );

  const activeTagsForEntity = useMemo(
    () => sortedTags.filter((t) => t.is_active && t.allowed_entities.includes(entityType)),
    [sortedTags, entityType],
  );

  const updateCoreDraft = (fieldKey: string, patch: Partial<CoreDraft>, markDirty = true) => {
    setCoreDrafts((prev) => ({
      ...prev,
      [fieldKey]: {
        ...(prev[fieldKey] || {
          custom_label: "",
          placeholder: "",
          is_required: false,
          is_hidden: false,
          show_on_hud_card: false,
          editable_role_ids: [],
          options: [],
          optionInput: "",
          dirty: false,
        }),
        ...patch,
        dirty: markDirty ? true : Boolean(prev[fieldKey]?.dirty),
      },
    }));
  };

  const handleAddCoreOption = (fieldKey: string) => {
    const draft = coreDrafts[fieldKey];
    if (!draft) return;
    const val = draft.optionInput.trim();
    if (!val) return;
    if (draft.options.includes(val)) {
      updateCoreDraft(fieldKey, { optionInput: "" }, false);
      return;
    }
    updateCoreDraft(fieldKey, { options: [...draft.options, val], optionInput: "" }, true);
  };

  const handleRemoveCoreOption = (fieldKey: string, opt: string) => {
    const draft = coreDrafts[fieldKey];
    if (!draft) return;
    updateCoreDraft(
      fieldKey,
      { options: draft.options.filter((item) => item !== opt) },
      true,
    );
  };

  const handleSaveCoreField = async (fieldKey: string) => {
    const draft = coreDrafts[fieldKey];
    if (!draft) return;
    const spec = (CORE_FIELD_REGISTRY[entityType] || []).find((s) => s.field_key === fieldKey);
    const hasDefaultOptions = Boolean(spec?.default_options && spec.default_options.length > 0);
    setSavingKey(`core:${fieldKey}`);
    setBanner(null);
    try {
      await api("PUT", "/api/admin/fields/core", {
        entity_type: entityType,
        field_key: fieldKey,
        custom_label: draft.custom_label.trim() || null,
        placeholder: draft.placeholder.trim() || null,
        is_required: draft.is_required,
        is_hidden: draft.is_hidden,
        show_on_hud_card: entityType === "job" ? draft.show_on_hud_card : false,
        editable_role_ids: draft.editable_role_ids,
        ...(hasDefaultOptions ? { options: draft.options } : {}),
      });
      setOpenCoreRoleKey(null);
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
      setRecentlySavedCoreKey(`${entityType}:${fieldKey}`);
      window.setTimeout(() => {
        setRecentlySavedCoreKey((prev) => (prev === `${entityType}:${fieldKey}` ? null : prev));
      }, 3000);
      notify(`Saved core field "${fieldKey}" for ${ENTITY_LABELS[entityType]}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(null);
    }
  };

  const handleSaveAllDirtyCoreFields = async () => {
    const dirtyKeys = Object.entries(coreDrafts)
      .filter(([, draft]) => draft.dirty)
      .map(([key]) => key);
    if (dirtyKeys.length === 0) return;
    setSavingKey("core:__all");
    setBanner(null);
    try {
      for (const fieldKey of dirtyKeys) {
        const draft = coreDrafts[fieldKey];
        const spec = (CORE_FIELD_REGISTRY[entityType] || []).find((s) => s.field_key === fieldKey);
        const hasDefaultOptions = Boolean(spec?.default_options && spec.default_options.length > 0);
        await api("PUT", "/api/admin/fields/core", {
          entity_type: entityType,
          field_key: fieldKey,
          custom_label: draft.custom_label.trim() || null,
          placeholder: draft.placeholder.trim() || null,
          is_required: draft.is_required,
          is_hidden: draft.is_hidden,
          show_on_hud_card: entityType === "job" ? draft.show_on_hud_card : false,
          editable_role_ids: draft.editable_role_ids,
          ...(hasDefaultOptions ? { options: draft.options } : {}),
        });
      }
      setOpenCoreRoleKey(null);
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
      notify(`Saved ${dirtyKeys.length} core field ${dirtyKeys.length === 1 ? "change" : "changes"} for ${ENTITY_LABELS[entityType]}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(null);
    }
  };

  const handleResetCoreField = async (fieldKey: string) => {
    setSavingKey(`reset:${fieldKey}`);
    setBanner(null);
    try {
      await api("DELETE", `/api/admin/fields/core/${entityType}/${encodeURIComponent(fieldKey)}`);
      setOpenCoreRoleKey(null);
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
      notify(`Reset "${fieldKey}" back to default label, permissions, and visibility.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(null);
    }
  };

  const openCreateField = () => {
    setFieldForm(emptyCustomFieldForm(entityType));
    setFieldModalOpen(true);
  };

  const openEditField = (field: CustomFieldDefinition) => {
    const rules = field.visibility_rules;
    setFieldForm({
      id: field.id,
      entity_type: field.entity_type,
      display_label: field.display_label,
      field_key: field.field_key,
      field_type: field.field_type,
      options: [...field.options],
      optionInput: "",
      default_value: field.default_value ?? "",
      placeholder: field.placeholder ?? "",
      is_required: field.is_required,
      show_on_hud_card: Boolean(field.show_on_hud_card),
      show_on_portal_pdf: Boolean(field.show_on_portal_pdf),
      editable_role_ids: Array.isArray(field.editable_role_ids) ? [...field.editable_role_ids] : [],
      conditionalEnabled: Boolean(rules && rules.conditions.length > 0),
      match: rules?.match || "ALL",
      conditions:
        rules && rules.conditions.length > 0
          ? rules.conditions.map((c) => ({
              source_field: c.source_field,
              operator: c.operator,
              value: Array.isArray(c.value) ? c.value.join(", ") : c.value ?? "",
            }))
          : [{ source_field: "__tags", operator: "contains", value: "" }],
    });
    setFieldModalOpen(true);
  };

  const handleAddOption = () => {
    const val = fieldForm.optionInput.trim();
    if (!val) return;
    if (fieldForm.options.includes(val)) {
      setFieldForm((f) => ({ ...f, optionInput: "" }));
      return;
    }
    setFieldForm((f) => ({ ...f, options: [...f.options, val], optionInput: "" }));
  };

  const handleSaveCustomField = async (e: Event) => {
    e.preventDefault();
    if (savingField) return;
    const label = fieldForm.display_label.trim();
    if (!label) return;
    if (
      (fieldForm.field_type === "select" || fieldForm.field_type === "multiselect") &&
      fieldForm.options.length === 0
    ) {
      setError("Add at least one option for Dropdown Select or Multi-Select fields.");
      return;
    }

    let visibility_rules: VisibilityRulesConfig | null = null;
    if (fieldForm.conditionalEnabled) {
      const cleaned = fieldForm.conditions
        .filter((c) => c.source_field.trim())
        .map((c) => {
          const opMeta = VISIBILITY_OPERATORS.find((o) => o.value === c.operator);
          if (!opMeta?.needsValue) {
            return { source_field: c.source_field, operator: c.operator };
          }
          if (c.operator === "in") {
            const arr = String(c.value ?? "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            return { source_field: c.source_field, operator: c.operator, value: arr };
          }
          return { source_field: c.source_field, operator: c.operator, value: String(c.value ?? "").trim() };
        });
      if (cleaned.length > 0) {
        visibility_rules = { match: fieldForm.match, conditions: cleaned };
      }
    }

    setSavingField(true);
    setBanner(null);
    try {
      const payload = {
        entity_type: fieldForm.entity_type,
        display_label: label,
        field_type: fieldForm.field_type,
        options: fieldForm.field_type === "select" || fieldForm.field_type === "multiselect" ? fieldForm.options : [],
        default_value: fieldForm.default_value.trim() || null,
        placeholder: fieldForm.placeholder.trim() || null,
        is_required: fieldForm.is_required,
        show_on_hud_card: fieldForm.entity_type === "job" ? fieldForm.show_on_hud_card : false,
        show_on_portal_pdf: fieldForm.show_on_portal_pdf,
        editable_role_ids: fieldForm.editable_role_ids,
        visibility_rules,
      };
      if (fieldForm.id) {
        await api("PUT", `/api/admin/fields/custom/${fieldForm.id}`, payload);
        notify(`Updated custom field "${label}".`);
      } else {
        await api("POST", "/api/admin/fields/custom", payload);
        notify(`Created custom field "${label}" on ${ENTITY_LABELS[fieldForm.entity_type]}.`);
      }
      setFieldModalOpen(false);
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingField(false);
    }
  };

  const handleToggleFieldActive = async (field: CustomFieldDefinition) => {
    setSavingKey(`field:${field.id}`);
    try {
      await api("PUT", `/api/admin/fields/custom/${field.id}`, { is_active: !field.is_active });
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
      notify(field.is_active ? `Archived "${field.display_label}" (existing saved values preserved).` : `Restored "${field.display_label}".`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(null);
    }
  };

  const handleToggleFieldHudCard = async (field: CustomFieldDefinition, checked: boolean) => {
    setSavingKey(`hud:${field.id}`);
    try {
      await api("PUT", `/api/admin/fields/custom/${field.id}`, { show_on_hud_card: checked });
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
      notify(
        checked
          ? `"${field.display_label}" will now show on Field HUD cards when populated.`
          : `Removed "${field.display_label}" from Field HUD cards.`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(null);
    }
  };

  const handleToggleFieldPortalPdf = async (field: CustomFieldDefinition, checked: boolean) => {
    setSavingKey(`portal:${field.id}`);
    try {
      await api("PUT", `/api/admin/fields/custom/${field.id}`, { show_on_portal_pdf: checked });
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
      notify(
        checked
          ? `"${field.display_label}" will now appear on Customer Portal & Service Report PDFs.`
          : `"${field.display_label}" is now internal-only (hidden from Customer Portal & PDFs).`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(null);
    }
  };

  const handleDeleteFieldPermanently = async () => {
    if (!deleteTargetField || deletingField) return;
    setDeletingField(true);
    try {
      const res = await api<{ ok: boolean; purged_records?: number }>(
        "DELETE",
        `/api/admin/fields/custom/${deleteTargetField.id}`,
      );
      const purgedCount = Number(res.purged_records || 0);
      const deletedLabel = deleteTargetField.display_label;
      setDeleteTargetField(null);
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
      notify(
        purgedCount > 0
          ? `Permanently deleted "${deletedLabel}" and purged stored values from ${purgedCount} ${purgedCount === 1 ? "record" : "records"}.`
          : `Permanently deleted "${deletedLabel}".`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setDeletingField(false);
    }
  };

  const handleMoveCustomField = async (index: number, delta: -1 | 1) => {
    const list = activeEntityCustomFields;
    const target = index + delta;
    if (target < 0 || target >= list.length) return;
    const reordered = [...list];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(target, 0, moved);
    setSavingKey(`reorder:${moved.id}`);
    try {
      await api("POST", "/api/admin/fields/custom/reorder", {
        entity_type: entityType,
        ordered_ids: [...reordered.map((f) => f.id), ...archivedEntityCustomFields.map((f) => f.id)],
      });
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(null);
    }
  };

  // ── Admin Tags Handlers ──

  const resetTagForm = () => {
    setEditingTagId(null);
    setTagName("");
    setTagColor(TAG_COLOR_PRESETS[1].value);
    setTagEntities([...ENTITY_TYPES]);
  };

  const startEditTag = (tag: TagDefinition) => {
    setEditingTagId(tag.id);
    setTagName(tag.name);
    setTagColor(tag.color);
    setTagEntities([...tag.allowed_entities]);
  };

  const toggleTagEntity = (et: EntityType) => {
    setTagEntities((prev) => {
      if (prev.includes(et)) {
        if (prev.length === 1) return prev; // Keep at least one entity selected
        return prev.filter((x) => x !== et);
      }
      return [...prev, et];
    });
  };

  const handleSaveTag = async (e: Event) => {
    e.preventDefault();
    if (savingTag || !tagName.trim()) return;
    setSavingTag(true);
    setBanner(null);
    try {
      if (editingTagId) {
        await api("PUT", `/api/admin/tags/${editingTagId}`, {
          name: tagName.trim(),
          color: tagColor,
          allowed_entities: tagEntities,
        });
        notify(`Updated Admin tag "${tagName.trim()}".`);
      } else {
        await api("POST", "/api/admin/tags", {
          name: tagName.trim(),
          color: tagColor,
          allowed_entities: tagEntities,
        });
        notify(`Created Admin tag "${tagName.trim()}".`);
      }
      resetTagForm();
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingTag(false);
    }
  };

  const handleToggleTagActive = async (tag: TagDefinition) => {
    setSavingKey(`tag:${tag.id}`);
    try {
      await api("PUT", `/api/admin/tags/${tag.id}`, { is_active: !tag.is_active });
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
      notify(tag.is_active ? `Archived tag "${tag.name}".` : `Reactivated tag "${tag.name}".`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(null);
    }
  };

  const handleMoveTag = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= sortedTags.length) return;
    const reordered = [...sortedTags];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(target, 0, moved);
    setSavingKey(`reorder-tag:${moved.id}`);
    try {
      await api("POST", "/api/admin/tags/reorder", {
        ordered_ids: reordered.map((t) => t.id),
      });
      await Promise.all([loadAdminCustomization(), refreshCustomization()]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(null);
    }
  };

  if (loading) {
    return <div class="loading-text">Loading field definitions and Admin tags...</div>;
  }

  const otherCustomFieldsForRules = entityCustomFields.filter(
    (f) => f.is_active && f.id !== fieldForm.id,
  );
  const coreSpecsForEntity = (CORE_FIELD_REGISTRY[entityType] || []).filter(
    (spec) =>
      !(
        entityType === "job" &&
        !warrantyBillingEnabled &&
        (spec.field_key === "warranty_claim_number" || spec.field_key === "approval_number")
      ),
  );

  return (
    <div class="customization-manager">
      <div class="settings-sub-tabs customization-subtabs" role="tablist" aria-label="Fields and Tags management">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "fields"}
          class={`settings-sub-tab${subTab === "fields" ? " is-active" : ""}`}
          onClick={() => setSubTab("fields")}
        >
          <Sliders size={15} /> Core Labels &amp; Custom Fields
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "tags"}
          class={`settings-sub-tab${subTab === "tags" ? " is-active" : ""}`}
          onClick={() => setSubTab("tags")}
        >
          <Tag size={15} /> Custom Tags ({sortedTags.filter((t) => t.is_active).length})
        </button>
      </div>

      {banner && (
        <div class="settings-saved-banner" role="status">
          <CheckCircle2 size={16} />
          <span>{banner}</span>
        </div>
      )}

      {subTab === "fields" && (
        <div class="customization-section-stack">
          <div class="entity-switcher-bar" role="tablist" aria-label="Select entity type">
            {ENTITY_TYPES.map((et) => (
              <button
                key={et}
                type="button"
                role="tab"
                aria-selected={entityType === et}
                class={`entity-switcher-btn${entityType === et ? " active" : ""}`}
                onClick={() => setEntityType(et)}
              >
                {ENTITY_LABELS[et]}
              </button>
            ))}
          </div>

          {/* ── Core Field Label & Visibility Customizer ── */}
          <section class="settings-card settings-card-full">
            <div class="settings-card-head core-fields-card-head">
              <div style={{ display: "flex", gap: "10px", alignItems: "flex-start" }}>
                <Sliders size={18} />
                <div>
                  <h2>Core Field Labels — {ENTITY_LABELS[entityType]}</h2>
                  <p class="text-muted">
                    Rename built-in labels, configure built-in dropdown options (like Dispatch Source), set custom placeholders, or hide optional fields across forms and details.
                  </p>
                </div>
              </div>
              <div class="core-fields-header-status">
                {Object.values(coreDrafts).some((d) => d.dirty) ? (
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    disabled={savingKey !== null}
                    onClick={() => void handleSaveAllDirtyCoreFields()}
                  >
                    <Save size={13} /> {savingKey === "core:__all" ? "Saving..." : "Save All Changes"}
                  </button>
                ) : (
                  <span class="core-saved-pill" role="status">
                    <CheckCircle2 size={13} /> All Saved
                  </span>
                )}
              </div>
            </div>

            <div class="core-fields-scroll-hint text-muted" aria-hidden="true">
              Scroll horizontally to view Hidden, HUD Card, Editable By, and Save actions →
            </div>
            <div class="table-wrap core-fields-table-wrap">
              <table class="data-table core-fields-table">
                <thead>
                  <tr>
                    <th style={{ minWidth: "165px" }}>Built-in Field</th>
                    <th style={{ minWidth: "190px" }}>Display Label Override</th>
                    <th style={{ minWidth: "210px" }}>Placeholder</th>
                    <th style={{ minWidth: "78px", textAlign: "center" }}>Required</th>
                    <th style={{ minWidth: "96px", textAlign: "center" }}>Hidden</th>
                    {entityType === "job" && (
                      <th
                        style={{ minWidth: "96px", textAlign: "center" }}
                        title="Show this field on collapsed Field HUD job cards when populated"
                      >
                        HUD Card
                      </th>
                    )}
                    <th style={{ minWidth: "165px" }}>Editable By</th>
                    <th style={{ minWidth: "165px", textAlign: "right" }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {coreSpecsForEntity.map((spec) => {
                    const hasDefaultOptions = Boolean(spec.default_options && spec.default_options.length > 0);
                    const draft = coreDrafts[spec.field_key] || {
                      custom_label: "",
                      placeholder: "",
                      is_required: spec.default_required,
                      is_hidden: false,
                      show_on_hud_card: false,
                      editable_role_ids: [],
                      options: spec.default_options ? [...spec.default_options] : [],
                      optionInput: "",
                      dirty: false,
                    };
                    const hasOverride = data.coreOverrides.some(
                      (o) => o.entity_type === entityType && o.field_key === spec.field_key,
                    );
                    const busy =
                      savingKey === `core:${spec.field_key}` ||
                      savingKey === `reset:${spec.field_key}` ||
                      savingKey === "core:__all";
                    const roleMenuOpen = openCoreRoleKey === spec.field_key;
                    const optionsOpen = openCoreOptionsKey === spec.field_key;
                    const isRestricted = draft.editable_role_ids.length > 0;
                    const roleSummary = summarizeRoleScope(draft.editable_role_ids, availableRoles);
                    const adminIds = availableRoles.filter((r) => r.is_system_admin).map((r) => r.id);
                    const isRecentlySaved = recentlySavedCoreKey === `${entityType}:${spec.field_key}`;
                    const colCount = entityType === "job" ? 8 : 7;
                    return (
                      <>
                        <tr key={spec.field_key}>
                          <td>
                            <div class="core-field-name">{spec.default_label}</div>
                            <div class="mono-num text-muted" style={{ fontSize: "11.5px" }}>{spec.field_key}</div>
                            {hasDefaultOptions && (
                              <button
                                type="button"
                                class="core-options-toggle-link"
                                aria-expanded={optionsOpen}
                                onClick={() =>
                                  setOpenCoreOptionsKey((prev) => (prev === spec.field_key ? null : spec.field_key))
                                }
                              >
                                {optionsOpen ? "Hide dropdown options" : `Dropdown options (${draft.options.length})`}
                              </button>
                            )}
                          </td>
                          <td>
                            <input
                              type="text"
                              class="compact-input core-field-text-input"
                              placeholder={spec.default_label}
                              value={draft.custom_label}
                              onInput={(e) =>
                                updateCoreDraft(spec.field_key, { custom_label: (e.target as HTMLInputElement).value })
                              }
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              class="compact-input core-field-text-input"
                              placeholder={spec.default_placeholder}
                              value={draft.placeholder}
                              onInput={(e) =>
                                updateCoreDraft(spec.field_key, { placeholder: (e.target as HTMLInputElement).value })
                              }
                            />
                          </td>
                          <td style={{ textAlign: "center" }}>
                            <input
                              type="checkbox"
                              checked={draft.is_required}
                              disabled={Boolean(spec.system_locked)}
                              aria-label={`Require ${spec.default_label}`}
                              onChange={(e) =>
                                updateCoreDraft(spec.field_key, { is_required: (e.target as HTMLInputElement).checked })
                              }
                            />
                          </td>
                          <td style={{ textAlign: "center" }}>
                            {spec.system_locked ? (
                              <span class="system-locked-hint" title="Mandatory system field cannot be hidden">
                                <Lock size={12} /> System
                              </span>
                            ) : (
                              <input
                                type="checkbox"
                                checked={draft.is_hidden}
                                aria-label={`Hide ${spec.default_label}`}
                                onChange={(e) =>
                                  updateCoreDraft(spec.field_key, { is_hidden: (e.target as HTMLInputElement).checked })
                                }
                              />
                            )}
                          </td>
                          {entityType === "job" && (
                            <td style={{ textAlign: "center" }}>
                              <input
                                type="checkbox"
                                checked={draft.show_on_hud_card}
                                aria-label={`Show ${spec.default_label} on Field HUD Card`}
                                title="Show on Field HUD Card"
                                onChange={(e) =>
                                  updateCoreDraft(spec.field_key, {
                                    show_on_hud_card: (e.target as HTMLInputElement).checked,
                                  })
                                }
                              />
                            </td>
                          )}
                          <td>
                            <div class="role-perm-cell">
                              <button
                                type="button"
                                class={`btn btn-sm role-perm-trigger${isRestricted ? " is-restricted" : ""}`}
                                aria-expanded={roleMenuOpen}
                                onClick={() =>
                                  setOpenCoreRoleKey((prev) => (prev === spec.field_key ? null : spec.field_key))
                                }
                              >
                                {isRestricted && <Lock size={12} />}
                                <span class="role-perm-trigger-label">{roleSummary}</span>
                                <ChevronDown size={12} />
                              </button>
                              {roleMenuOpen && (
                                <div class="role-perm-popover" role="region" aria-label={`Editable roles for ${spec.default_label}`}>
                                  <div class="role-perm-popover-actions">
                                    <button
                                      type="button"
                                      class="btn btn-sm"
                                      onClick={() => updateCoreDraft(spec.field_key, { editable_role_ids: [] })}
                                    >
                                      All Roles
                                    </button>
                                    {adminIds.length > 0 && (
                                      <button
                                        type="button"
                                        class="btn btn-sm"
                                        onClick={() => updateCoreDraft(spec.field_key, { editable_role_ids: adminIds })}
                                      >
                                        Admin Only
                                      </button>
                                    )}
                                  </div>
                                  <div class="role-perm-checks">
                                    {availableRoles.map((role) => {
                                      const checked =
                                        Boolean(role.is_system_admin) ||
                                        draft.editable_role_ids.length === 0 ||
                                        draft.editable_role_ids.includes(role.id);
                                      return (
                                        <label key={role.id} class="role-perm-check">
                                          <input
                                            type="checkbox"
                                            checked={checked}
                                            disabled={Boolean(role.is_system_admin)}
                                            onChange={(e) =>
                                              updateCoreDraft(spec.field_key, {
                                                editable_role_ids: toggleRoleIdInScope(
                                                  draft.editable_role_ids,
                                                  role.id,
                                                  (e.target as HTMLInputElement).checked,
                                                  availableRoles,
                                                ),
                                              })
                                            }
                                          />
                                          <span>
                                            {role.name}
                                            {role.is_system_admin ? " (always)" : ""}
                                          </span>
                                        </label>
                                      );
                                    })}
                                  </div>
                                  <div class="role-perm-popover-foot">
                                    <span class="text-muted">Blocked roles see read-only.</span>
                                    <button
                                      type="button"
                                      class="btn btn-sm"
                                      onClick={() => setOpenCoreRoleKey(null)}
                                    >
                                      Done
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          </td>
                          <td style={{ textAlign: "right" }}>
                            <div class="action-btns" style={{ justifyContent: "flex-end", alignItems: "center" }}>
                              {!draft.dirty && (hasOverride || isRecentlySaved) && (
                                <span class="core-saved-pill" role="status">
                                  <CheckCircle2 size={11} /> Saved
                                </span>
                              )}
                              <button
                                type="button"
                                class="btn btn-primary btn-sm"
                                disabled={busy || !draft.dirty}
                                onClick={() => void handleSaveCoreField(spec.field_key)}
                              >
                                <Save size={13} /> {savingKey === `core:${spec.field_key}` ? "Saving..." : "Save"}
                              </button>
                              {hasOverride && (
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  title="Reset to default"
                                  disabled={busy}
                                  onClick={() => void handleResetCoreField(spec.field_key)}
                                >
                                  <RotateCcw size={13} />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                        {hasDefaultOptions && optionsOpen && (
                          <tr key={`${spec.field_key}-options`} class="core-field-options-row">
                            <td colSpan={colCount}>
                              <div class="core-field-options-editor">
                                <div class="core-field-options-header">
                                  <strong>{spec.default_label} Dropdown Options</strong>
                                  <span class="text-muted">
                                    Configure choices shown on ticket forms. Existing historical ticket values are preserved automatically.
                                  </span>
                                </div>
                                <div class="core-field-options-chips">
                                  {draft.options.map((opt) => (
                                    <span key={opt} class="core-option-chip">
                                      <span>{opt}</span>
                                      <button
                                        type="button"
                                        class="core-option-remove"
                                        aria-label={`Remove ${opt}`}
                                        onClick={() => handleRemoveCoreOption(spec.field_key, opt)}
                                      >
                                        <X size={11} />
                                      </button>
                                    </span>
                                  ))}
                                  {draft.options.length === 0 && (
                                    <span class="text-muted" style={{ fontSize: "12px" }}>No options configured yet.</span>
                                  )}
                                </div>
                                <div class="core-field-options-add">
                                  <input
                                    type="text"
                                    class="compact-input"
                                    placeholder="Add option (e.g., Partner Referral, Website)..."
                                    value={draft.optionInput}
                                    onInput={(e) =>
                                      updateCoreDraft(
                                        spec.field_key,
                                        { optionInput: (e.target as HTMLInputElement).value },
                                        false,
                                      )
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        handleAddCoreOption(spec.field_key);
                                      }
                                    }}
                                  />
                                  <button
                                    type="button"
                                    class="btn btn-sm"
                                    disabled={!draft.optionInput.trim()}
                                    onClick={() => handleAddCoreOption(spec.field_key)}
                                  >
                                    <Plus size={13} /> Add Option
                                  </button>
                                  <button
                                    type="button"
                                    class="btn btn-primary btn-sm"
                                    disabled={busy || !draft.dirty}
                                    onClick={() => void handleSaveCoreField(spec.field_key)}
                                  >
                                    <Save size={13} /> Save Options
                                  </button>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* ── Dynamic Custom Fields Builder ── */}
          <section class="settings-card settings-card-full">
            <div class="settings-card-head" style={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
              <div style={{ display: "flex", gap: "10px", alignItems: "flex-start" }}>
                <Eye size={18} />
                <div>
                  <h2>Custom Fields &amp; Conditional Visibility — {ENTITY_LABELS[entityType]}</h2>
                  <p class="text-muted">
                    Add custom inputs with per-role edit permissions and live conditional show/hide rules. Archive a field first before permanently deleting it.
                  </p>
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <div class="entity-subtabs" role="tablist" aria-label="Custom field status filter">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={customFieldStatusFilter === "active"}
                    class={`entity-subtab${customFieldStatusFilter === "active" ? " active" : ""}`}
                    onClick={() => setCustomFieldStatusFilter("active")}
                  >
                    Active ({activeEntityCustomFields.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={customFieldStatusFilter === "archived"}
                    class={`entity-subtab${customFieldStatusFilter === "archived" ? " active" : ""}`}
                    onClick={() => setCustomFieldStatusFilter("archived")}
                  >
                    Archived ({archivedEntityCustomFields.length})
                  </button>
                </div>
                <button type="button" class="btn btn-primary btn-sm" onClick={openCreateField}>
                  <Plus size={14} /> Add Custom Field
                </button>
              </div>
            </div>

            {displayedEntityCustomFields.length === 0 ? (
              <div class="empty-state-inline">
                {customFieldStatusFilter === "active" ? (
                  <>
                    No active custom fields configured for {ENTITY_LABELS[entityType]} yet. Click{" "}
                    <strong>Add Custom Field</strong> to create one.
                  </>
                ) : (
                  <>
                    No archived custom fields for {ENTITY_LABELS[entityType]}. Archived fields are hidden from active forms and can be restored or permanently deleted here.
                  </>
                )}
              </div>
            ) : (
              <div class="custom-fields-admin-list">
                {displayedEntityCustomFields.map((field, idx) => {
                  const restrictedRoles = field.editable_role_ids || [];
                  const usageCount = data.fieldUsageCounts[field.id] ?? 0;
                  return (
                  <div
                    key={field.id}
                    class={`custom-field-admin-row${field.is_active ? "" : " is-archived"}`}
                  >
                    <div class="custom-field-admin-main">
                      <div class="custom-field-admin-title">
                        <strong>{field.display_label}</strong>
                        <span class="mono-num text-muted">{field.field_key}</span>
                        <span class="field-meta-chip">{field.field_type}</span>
                        <span class="field-meta-chip tabular-nums" title="Records with a saved value for this custom field">
                          Used on {usageCount} {usageCount === 1 ? "record" : "records"}
                        </span>
                        {field.is_required && <span class="field-meta-chip chip-required">Required</span>}
                        {entityType === "job" && field.show_on_hud_card && (
                          <span class="field-meta-chip chip-hud-card">HUD Card</span>
                        )}
                        {field.show_on_portal_pdf && (
                          <span class="field-meta-chip chip-portal-pdf">PDF / Portal</span>
                        )}
                        {restrictedRoles.length > 0 && (
                          <span class="field-meta-chip chip-role-lock">
                            <Lock size={11} /> Editable: {summarizeRoleScope(restrictedRoles, availableRoles)}
                          </span>
                        )}
                        {!field.is_active && <span class="field-meta-chip chip-archived">Archived</span>}
                      </div>
                      <div class="custom-field-admin-rule text-muted">
                        {describeRule(field.visibility_rules)}
                        {field.options.length > 0 && ` · Options: ${field.options.join(", ")}`}
                      </div>
                    </div>
                    <div class="custom-field-admin-controls">
                      {entityType === "job" && field.is_active && (
                        <label
                          class={`field-toggle-chip${field.show_on_hud_card ? " is-checked" : ""}`}
                          title="Show on Field HUD Card"
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(field.show_on_hud_card)}
                            disabled={savingKey === `hud:${field.id}`}
                            aria-label={`Show ${field.display_label} on Field HUD Card`}
                            onChange={(e) =>
                              void handleToggleFieldHudCard(field, (e.target as HTMLInputElement).checked)
                            }
                          />
                          <span>HUD Card</span>
                        </label>
                      )}
                      {field.is_active && (
                        <label
                          class={`field-toggle-chip${field.show_on_portal_pdf ? " is-checked" : ""}`}
                          title="Show non-empty values on Customer Portal & Service Report PDFs (unchecked stays internal-only)"
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(field.show_on_portal_pdf)}
                            disabled={savingKey === `portal:${field.id}`}
                            aria-label={`Show ${field.display_label} on PDF / Portal`}
                            onChange={(e) =>
                              void handleToggleFieldPortalPdf(field, (e.target as HTMLInputElement).checked)
                            }
                          />
                          <span>PDF / Portal</span>
                        </label>
                      )}
                      <div class="custom-field-row-actions">
                        {field.is_active && (
                          <>
                            <button
                              type="button"
                              class="btn-icon"
                              title="Move up"
                              aria-label={`Move ${field.display_label} up`}
                              disabled={idx === 0 || savingKey !== null}
                              onClick={() => void handleMoveCustomField(idx, -1)}
                            >
                              <ArrowUp size={14} />
                            </button>
                            <button
                              type="button"
                              class="btn-icon"
                              title="Move down"
                              aria-label={`Move ${field.display_label} down`}
                              disabled={idx === displayedEntityCustomFields.length - 1 || savingKey !== null}
                              onClick={() => void handleMoveCustomField(idx, 1)}
                            >
                              <ArrowDown size={14} />
                            </button>
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() => openEditField(field)}
                            >
                              <Edit3 size={13} /> Edit
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={savingKey === `field:${field.id}` || deletingField}
                          onClick={() => void handleToggleFieldActive(field)}
                        >
                          <Archive size={13} /> {field.is_active ? "Archive" : "Restore"}
                        </button>
                        {!field.is_active && (
                          <button
                            type="button"
                            class="btn btn-sm btn-danger"
                            disabled={savingKey !== null || deletingField}
                            onClick={() => setDeleteTargetField(field)}
                          >
                            <Trash2 size={13} /> Delete Permanently
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {subTab === "tags" && (
        <div class="customization-section-stack">
          <section class="settings-card settings-card-full">
            <div class="settings-card-head">
              <Tag size={18} />
              <div>
                <h2>{editingTagId ? "Edit Admin Tag" : "Create Admin Tag"}</h2>
                <p class="text-muted">
                  Tags are strictly Admin-curated. Staff with the <strong>Assign / Remove Tags</strong> permission can apply these tags; users without it see read-only chips.
                </p>
              </div>
            </div>

            <form class="settings-form" onSubmit={(e) => void handleSaveTag(e)}>
              <div class="tag-editor-grid">
                <div class="form-group">
                  <label htmlFor="admin-tag-name">Tag Name</label>
                  <input
                    id="admin-tag-name"
                    type="text"
                    required
                    maxLength={40}
                    placeholder="e.g., VIP, Warranty, Parts Hold, Commercial"
                    value={tagName}
                    onInput={(e) => setTagName((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Color</label>
                  <div class="tag-color-picker-row">
                    {TAG_COLOR_PRESETS.map((preset) => (
                      <button
                        key={preset.value}
                        type="button"
                        title={preset.label}
                        class={`tag-color-swatch${tagColor.toLowerCase() === preset.value.toLowerCase() ? " is-selected" : ""}`}
                        style={{ backgroundColor: preset.value }}
                        onClick={() => setTagColor(preset.value)}
                      />
                    ))}
                    <input
                      type="color"
                      aria-label="Custom tag color"
                      class="tag-color-native"
                      value={tagColor.startsWith("#") ? tagColor : "#2563eb"}
                      onInput={(e) => setTagColor((e.target as HTMLInputElement).value)}
                    />
                  </div>
                </div>
              </div>

              <div class="form-group">
                <label>Allowed Record Types</label>
                <div class="tag-scope-checks">
                  {ENTITY_TYPES.map((et) => (
                    <label key={et} class="tag-scope-check-item">
                      <input
                        type="checkbox"
                        checked={tagEntities.includes(et)}
                        onChange={() => toggleTagEntity(et)}
                      />
                      <span>{ENTITY_LABELS[et]}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div class="settings-actions">
                <button type="submit" class="btn btn-primary btn-sm" disabled={savingTag || !tagName.trim()}>
                  <Save size={14} /> {savingTag ? "Saving..." : editingTagId ? "Update Tag" : "Create Tag"}
                </button>
                {editingTagId && (
                  <button type="button" class="btn btn-sm" onClick={resetTagForm}>
                    Cancel Edit
                  </button>
                )}
              </div>
            </form>
          </section>

          <section class="settings-card settings-card-full">
            <div class="settings-card-head">
              <Tag size={18} />
              <div>
                <h2>Admin-Curated Tag Library</h2>
                <p class="text-muted">Reorder display priority, edit labels/colors, or archive tags without breaking historical assignments.</p>
              </div>
            </div>

            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Tag Preview</th>
                    <th>Allowed Entities</th>
                    <th style={{ width: "90px", textAlign: "right" }}>Assigned</th>
                    <th style={{ width: "95px" }}>Status</th>
                    <th style={{ width: "210px", textAlign: "right" }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedTags.map((tag, idx) => (
                    <tr key={tag.id} class={tag.is_active ? "" : "row-archived"}>
                      <td>
                        <span class="entity-tag-chip" style={{ "--tag-color": tag.color } as Record<string, string>}>
                          <span class="entity-tag-dot" />
                          <span>{tag.name}</span>
                        </span>
                      </td>
                      <td>
                        <div class="tag-scope-pills">
                          {tag.allowed_entities.map((et) => (
                            <span key={et} class="field-meta-chip">{ENTITY_LABELS[et]}</span>
                          ))}
                        </div>
                      </td>
                      <td class="mono-num" style={{ textAlign: "right" }}>
                        {data.tagUsageCounts[tag.id] ?? 0}
                      </td>
                      <td>
                        <span class={`field-meta-chip${tag.is_active ? "" : " chip-archived"}`}>
                          {tag.is_active ? "Active" : "Archived"}
                        </span>
                      </td>
                      <td style={{ textAlign: "right" }}>
                        <div class="action-btns" style={{ justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            class="btn btn-sm"
                            title="Move up"
                            disabled={idx === 0 || savingKey !== null}
                            onClick={() => void handleMoveTag(idx, -1)}
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            title="Move down"
                            disabled={idx === sortedTags.length - 1 || savingKey !== null}
                            onClick={() => void handleMoveTag(idx, 1)}
                          >
                            <ArrowDown size={13} />
                          </button>
                          <button type="button" class="btn btn-sm" onClick={() => startEditTag(tag)}>
                            <Edit3 size={13} /> Edit
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={savingKey === `tag:${tag.id}`}
                            onClick={() => void handleToggleTagActive(tag)}
                          >
                            <Archive size={13} /> {tag.is_active ? "Archive" : "Restore"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* ── Custom Field Create / Edit Modal with Visual Rule Builder ── */}
      {fieldModalOpen && (
        <div class="modal-overlay" onClick={() => !savingField && setFieldModalOpen(false)}>
          <div class="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>
                {fieldForm.id ? "Edit Custom Field" : `Add Custom Field — ${ENTITY_LABELS[fieldForm.entity_type]}`}
              </h2>
              <button
                type="button"
                class="modal-close"
                aria-label="Close"
                onClick={() => !savingField && setFieldModalOpen(false)}
              >
                <X size={18} />
              </button>
            </div>

            <form class="form" onSubmit={(e) => void handleSaveCustomField(e)}>
              <div class="form-row">
                <div class="form-group">
                  <label htmlFor="cf-label">Display Label *</label>
                  <input
                    id="cf-label"
                    type="text"
                    required
                    maxLength={80}
                    placeholder="e.g., Warranty Claim #, Refrigerant Type, Gate Code"
                    value={fieldForm.display_label}
                    onInput={(e) =>
                      setFieldForm((f) => ({ ...f, display_label: (e.target as HTMLInputElement).value }))
                    }
                  />
                  <span class="field-key-preview mono-num text-muted">
                    Internal key:{" "}
                    {fieldForm.id
                      ? `${fieldForm.field_key} (immutable)`
                      : slugifyCustomFieldKey(fieldForm.display_label || "custom_field")}
                  </span>
                </div>

                <div class="form-group">
                  <label htmlFor="cf-type">Field Type</label>
                  <select
                    id="cf-type"
                    value={fieldForm.field_type}
                    onChange={(e) =>
                      setFieldForm((f) => ({
                        ...f,
                        field_type: (e.target as HTMLSelectElement).value as CustomFieldType,
                      }))
                    }
                  >
                    {CUSTOM_FIELD_TYPES.map((t) => (
                      <option key={t.value} value={t.value}>{t.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              {(fieldForm.field_type === "select" || fieldForm.field_type === "multiselect") && (
                <div class="form-group">
                  <label>Selectable Options *</label>
                  <div class="option-input-row">
                    <input
                      type="text"
                      placeholder="Type an option and press Add..."
                      value={fieldForm.optionInput}
                      onInput={(e) =>
                        setFieldForm((f) => ({ ...f, optionInput: (e.target as HTMLInputElement).value }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddOption();
                        }
                      }}
                    />
                    <button type="button" class="btn btn-sm" onClick={handleAddOption}>
                      <Plus size={14} /> Add
                    </button>
                  </div>
                  {fieldForm.options.length > 0 && (
                    <div class="option-chips-list">
                      {fieldForm.options.map((opt) => (
                        <span key={opt} class="option-chip">
                          <span>{opt}</span>
                          <button
                            type="button"
                            aria-label={`Remove ${opt}`}
                            onClick={() =>
                              setFieldForm((f) => ({ ...f, options: f.options.filter((x) => x !== opt) }))
                            }
                          >
                            <X size={12} />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div class="form-row">
                <div class="form-group">
                  <label htmlFor="cf-placeholder">Placeholder</label>
                  <input
                    id="cf-placeholder"
                    type="text"
                    maxLength={160}
                    placeholder="Optional input hint"
                    value={fieldForm.placeholder}
                    onInput={(e) =>
                      setFieldForm((f) => ({ ...f, placeholder: (e.target as HTMLInputElement).value }))
                    }
                  />
                </div>
                <div class="form-group">
                  <label htmlFor="cf-default">Default Value</label>
                  <input
                    id="cf-default"
                    type="text"
                    maxLength={200}
                    placeholder={fieldForm.field_type === "checkbox" ? "true or false" : "Optional default"}
                    value={fieldForm.default_value}
                    onInput={(e) =>
                      setFieldForm((f) => ({ ...f, default_value: (e.target as HTMLInputElement).value }))
                    }
                  />
                </div>
              </div>

              <label class="checkbox-inline-row">
                <input
                  type="checkbox"
                  checked={fieldForm.is_required}
                  onChange={(e) =>
                    setFieldForm((f) => ({ ...f, is_required: (e.target as HTMLInputElement).checked }))
                  }
                />
                <span>Required when visible (skipped automatically if hidden by a conditional rule)</span>
              </label>

              {fieldForm.entity_type === "job" && (
                <label class="checkbox-inline-row">
                  <input
                    type="checkbox"
                    checked={fieldForm.show_on_hud_card}
                    onChange={(e) =>
                      setFieldForm((f) => ({ ...f, show_on_hud_card: (e.target as HTMLInputElement).checked }))
                    }
                  />
                  <span>Show on Field HUD Card (display non-empty value on collapsed mobile job cards)</span>
                </label>
              )}

              <label class="checkbox-inline-row">
                <input
                  type="checkbox"
                  checked={fieldForm.show_on_portal_pdf}
                  onChange={(e) =>
                    setFieldForm((f) => ({ ...f, show_on_portal_pdf: (e.target as HTMLInputElement).checked }))
                  }
                />
                <span>
                  Show on PDF / Customer Portal (default off — unchecked fields stay internal-only)
                </span>
              </label>

              {/* ── Who Can Edit This Field (Role Permissions) ── */}
              <div class="role-perm-modal-box">
                <div class="role-perm-modal-head">
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <Shield size={15} />
                    <strong>Who Can Edit This Field</strong>
                  </div>
                  <div class="action-btns">
                    <button
                      type="button"
                      class={`btn btn-sm${fieldForm.editable_role_ids.length === 0 ? " btn-primary" : ""}`}
                      onClick={() => setFieldForm((f) => ({ ...f, editable_role_ids: [] }))}
                    >
                      All Authorized Roles
                    </button>
                    {availableRoles.some((r) => r.is_system_admin) && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() =>
                          setFieldForm((f) => ({
                            ...f,
                            editable_role_ids: availableRoles.filter((r) => r.is_system_admin).map((r) => r.id),
                          }))
                        }
                      >
                        Admin Only
                      </button>
                    )}
                  </div>
                </div>
                <p class="text-muted" style={{ fontSize: "12px", margin: "2px 0 8px" }}>
                  Blocked roles still see this field as read-only on tickets and record forms.
                </p>
                <div class="role-perm-modal-grid">
                  {availableRoles.map((role) => {
                    const checked =
                      Boolean(role.is_system_admin) ||
                      fieldForm.editable_role_ids.length === 0 ||
                      fieldForm.editable_role_ids.includes(role.id);
                    return (
                      <label key={role.id} class="role-perm-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={Boolean(role.is_system_admin)}
                          onChange={(e) =>
                            setFieldForm((f) => ({
                              ...f,
                              editable_role_ids: toggleRoleIdInScope(
                                f.editable_role_ids,
                                role.id,
                                (e.target as HTMLInputElement).checked,
                                availableRoles,
                              ),
                            }))
                          }
                        />
                        <span>
                          {role.name}
                          {role.is_system_admin ? " (always)" : ""}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* ── Visual Conditional Visibility Rules Builder ── */}
              <div class="rule-builder-panel">
                <div class="rule-builder-header">
                  <label class="checkbox-inline-row" style={{ margin: 0 }}>
                    <input
                      type="checkbox"
                      checked={fieldForm.conditionalEnabled}
                      onChange={(e) =>
                        setFieldForm((f) => ({
                          ...f,
                          conditionalEnabled: (e.target as HTMLInputElement).checked,
                        }))
                      }
                    />
                    <strong>Conditional Visibility Rules</strong>
                  </label>
                  {fieldForm.conditionalEnabled && (
                    <div class="rule-match-select">
                      <span>Show when</span>
                      <select
                        value={fieldForm.match}
                        onChange={(e) =>
                          setFieldForm((f) => ({
                            ...f,
                            match: ((e.target as HTMLSelectElement).value === "ANY" ? "ANY" : "ALL"),
                          }))
                        }
                      >
                        <option value="ALL">ALL conditions match (AND)</option>
                        <option value="ANY">ANY condition matches (OR)</option>
                      </select>
                    </div>
                  )}
                </div>

                {fieldForm.conditionalEnabled && (
                  <div class="rule-conditions-list">
                    {fieldForm.conditions.map((cond, idx) => {
                      const opSpec = VISIBILITY_OPERATORS.find((o) => o.value === cond.operator);
                      const isTagSource = cond.source_field === "__tags";
                      return (
                        <div key={idx} class="rule-condition-row">
                          <select
                            aria-label="Rule source field"
                            value={cond.source_field}
                            onChange={(e) => {
                              const val = (e.target as HTMLSelectElement).value;
                              setFieldForm((f) => ({
                                ...f,
                                conditions: f.conditions.map((c, i) =>
                                  i === idx ? { ...c, source_field: val } : c,
                                ),
                              }));
                            }}
                          >
                            <optgroup label="Tags">
                              <option value="__tags">Assigned Tags (__tags)</option>
                            </optgroup>
                            <optgroup label="Core Fields">
                              {coreSpecsForEntity.map((spec) => (
                                <option key={spec.field_key} value={spec.field_key}>
                                  {spec.default_label} ({spec.field_key})
                                </option>
                              ))}
                            </optgroup>
                            {otherCustomFieldsForRules.length > 0 && (
                              <optgroup label="Custom Fields">
                                {otherCustomFieldsForRules.map((cf) => (
                                  <option key={cf.field_key} value={cf.field_key}>
                                    {cf.display_label} ({cf.field_key})
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>

                          <select
                            aria-label="Rule operator"
                            value={cond.operator}
                            onChange={(e) => {
                              const val = (e.target as HTMLSelectElement).value as VisibilityOperator;
                              setFieldForm((f) => ({
                                ...f,
                                conditions: f.conditions.map((c, i) =>
                                  i === idx ? { ...c, operator: val } : c,
                                ),
                              }));
                            }}
                          >
                            {VISIBILITY_OPERATORS.map((op) => (
                              <option key={op.value} value={op.value}>{op.label}</option>
                            ))}
                          </select>

                          {opSpec?.needsValue && (
                            isTagSource && cond.operator !== "in" ? (
                              <select
                                aria-label="Tag value"
                                value={String(cond.value ?? "")}
                                onChange={(e) => {
                                  const val = (e.target as HTMLSelectElement).value;
                                  setFieldForm((f) => ({
                                    ...f,
                                    conditions: f.conditions.map((c, i) =>
                                      i === idx ? { ...c, value: val } : c,
                                    ),
                                  }));
                                }}
                              >
                                <option value="">Select tag...</option>
                                {activeTagsForEntity.map((t) => (
                                  <option key={t.id} value={t.name}>{t.name}</option>
                                ))}
                              </select>
                            ) : (
                              <input
                                type="text"
                                placeholder={
                                  cond.operator === "in"
                                    ? "Value 1, Value 2"
                                    : isTagSource
                                      ? "Warranty, VIP..."
                                      : "Expected value"
                                }
                                value={String(cond.value ?? "")}
                                onInput={(e) => {
                                  const val = (e.target as HTMLInputElement).value;
                                  setFieldForm((f) => ({
                                    ...f,
                                    conditions: f.conditions.map((c, i) =>
                                      i === idx ? { ...c, value: val } : c,
                                    ),
                                  }));
                                }}
                              />
                            )
                          )}

                          <button
                            type="button"
                            class="btn btn-sm"
                            aria-label="Remove condition"
                            disabled={fieldForm.conditions.length <= 1}
                            onClick={() =>
                              setFieldForm((f) => ({
                                ...f,
                                conditions: f.conditions.filter((_, i) => i !== idx),
                              }))
                            }
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      );
                    })}

                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() =>
                        setFieldForm((f) => ({
                          ...f,
                          conditions: [...f.conditions, { source_field: "__tags", operator: "contains", value: "" }],
                        }))
                      }
                    >
                      <Plus size={13} /> Add Condition
                    </button>
                  </div>
                )}
              </div>

              <div class="form-actions">
                <button type="button" class="btn" disabled={savingField} onClick={() => setFieldModalOpen(false)}>
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={savingField || !fieldForm.display_label.trim()}>
                  <Save size={14} /> {savingField ? "Saving..." : fieldForm.id ? "Save Changes" : "Create Field"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── Permanent Custom Field Delete Confirmation Modal ── */}
      {deleteTargetField && (
        <div
          class="modal-overlay"
          onClick={() => !deletingField && setDeleteTargetField(null)}
        >
          <div
            class="modal"
            style={{ maxWidth: "460px" }}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-cf-modal-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div class="modal-header">
              <h2 id="delete-cf-modal-title">Delete Custom Field Permanently?</h2>
              <button
                type="button"
                class="modal-close"
                aria-label="Close"
                disabled={deletingField}
                onClick={() => setDeleteTargetField(null)}
              >
                <X size={18} />
              </button>
            </div>
            <div class="form" style={{ gap: "12px" }}>
              <p style={{ margin: 0, lineHeight: 1.5 }}>
                You are about to permanently delete <strong>{deleteTargetField.display_label}</strong>{" "}
                (<span class="mono-num">{deleteTargetField.field_key}</span>) from{" "}
                <strong>{ENTITY_LABELS[deleteTargetField.entity_type]}</strong>.
              </p>
              {(() => {
                const affectedCount = data.fieldUsageCounts[deleteTargetField.id] ?? 0;
                return (
                  <div
                    class="rounded-lg border p-3 text-sm"
                    style={{
                      background: "color-mix(in srgb, var(--danger) 8%, var(--surface))",
                      borderColor: "color-mix(in srgb, var(--danger) 30%, var(--border))",
                      color: "var(--text)",
                    }}
                  >
                    {affectedCount > 0 ? (
                      <>
                        This will permanently remove the field definition and purge its stored values from{" "}
                        <strong class="tabular-nums">
                          {affectedCount} {affectedCount === 1 ? "record" : "records"}
                        </strong>
                        . This action cannot be undone.
                      </>
                    ) : (
                      <>
                        No records currently have a saved value for this field. The field definition will be permanently removed and cannot be undone.
                      </>
                    )}
                  </div>
                );
              })()}
              <div class="form-actions">
                <button
                  type="button"
                  class="btn"
                  disabled={deletingField}
                  onClick={() => setDeleteTargetField(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="btn btn-danger"
                  disabled={deletingField}
                  onClick={() => void handleDeleteFieldPermanently()}
                >
                  <Trash2 size={14} /> {deletingField ? "Deleting..." : "Delete Permanently"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
