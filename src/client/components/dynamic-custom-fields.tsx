import { useMemo } from "preact/hooks";
import { Lock } from "lucide-preact";
import { useApp } from "../context";
import {
  getVisibleCustomFields,
  type CustomFieldDefinition,
  type EntityTagBadge,
  type EntityType,
} from "../../shared/field-rules";

export interface DynamicCustomFieldsProps {
  entityType: EntityType;
  values: Record<string, unknown>;
  onChange?: (nextValues: Record<string, unknown>) => void;
  /** Current core field values used for live conditional visibility evaluation. */
  coreValues?: Record<string, unknown>;
  /** Currently assigned tags (badges or tag names/IDs) used for `__tags` conditional rules. */
  assignedTags?: Array<EntityTagBadge | string>;
  /** Optional field-level validation error messages keyed by field_key. */
  errors?: Record<string, string>;
  /** Read-only summary display mode (e.g., on detail cards when not editing). */
  readOnly?: boolean;
  /** Optional section title; pass null to omit heading. */
  title?: string | null;
  /** Only suppress legacy Warranty # custom fields when the native input is rendered on this form. */
  hasNativeWarrantyNumber?: boolean;
  /** Only suppress legacy Approval # custom fields when the native input is rendered on this form. */
  hasNativeApprovalNumber?: boolean;
}

function formatReadOnlyValue(field: CustomFieldDefinition, raw: unknown): string {
  if (field.field_type === "checkbox") {
    return raw === true || raw === "true" || raw === 1 ? "Yes" : "No";
  }
  if (Array.isArray(raw)) {
    return raw.length > 0 ? raw.join(", ") : "—";
  }
  if (raw === null || raw === undefined || String(raw).trim() === "") return "—";
  return String(raw);
}

function hasLegacyCustomFieldValue(field: CustomFieldDefinition, raw: unknown): boolean {
  if (raw === null || raw === undefined) return false;
  if (field.field_type === "checkbox") {
    return raw === true || raw === "true" || raw === 1;
  }
  if (Array.isArray(raw)) {
    return raw.some((item) => String(item ?? "").trim() !== "");
  }
  return String(raw).trim() !== "";
}

export function DynamicCustomFields({
  entityType,
  values,
  onChange,
  coreValues = {},
  assignedTags = [],
  errors = {},
  readOnly = false,
  title = "Additional Fields",
  hasNativeWarrantyNumber = false,
  hasNativeApprovalNumber = false,
}: DynamicCustomFieldsProps) {
  const { getCustomFields, getArchivedCustomFields, canEditCustomField, workspace } = useApp();
  const filterLegacyWarrantyFields = (list: CustomFieldDefinition[]) => {
    if (
      entityType !== "job" ||
      !workspace.warranty_billing_enabled ||
      (!hasNativeWarrantyNumber && !hasNativeApprovalNumber)
    ) {
      return list;
    }
    return list.filter((field) => {
      const normKey = String(field.field_key || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
      const normLabel = String(field.display_label || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
      const isLegacyWarranty =
        hasNativeWarrantyNumber &&
        (normKey === "warranty" ||
          normKey === "warrantynumber" ||
          normKey === "warrantyclaimnumber" ||
          normKey === "cfwarranty" ||
          normKey === "cfwarrantynumber" ||
          normLabel === "warranty" ||
          normLabel === "warrantynumber" ||
          normLabel === "warrantyclaimnumber");
      const isLegacyApproval =
        hasNativeApprovalNumber &&
        (normKey === "approval" ||
          normKey === "approvalnumber" ||
          normKey === "authnumber" ||
          normKey === "cfapproval" ||
          normKey === "cfapprovalnumber" ||
          normLabel === "approval" ||
          normLabel === "approvalnumber");
      return !isLegacyWarranty && !isLegacyApproval;
    });
  };

  const definitions = useMemo(
    () => filterLegacyWarrantyFields(getCustomFields(entityType).filter((f) => f.is_active)),
    [
      getCustomFields,
      entityType,
      workspace.warranty_billing_enabled,
      hasNativeWarrantyNumber,
      hasNativeApprovalNumber,
    ],
  );

  const archivedLegacyFields = useMemo(() => {
    if (!readOnly) return [];
    const archivedDefs = filterLegacyWarrantyFields(getArchivedCustomFields(entityType));
    return archivedDefs.filter((field) => hasLegacyCustomFieldValue(field, values[field.field_key]));
  }, [
    readOnly,
    getArchivedCustomFields,
    entityType,
    workspace.warranty_billing_enabled,
    hasNativeWarrantyNumber,
    hasNativeApprovalNumber,
    values,
  ]);

  const tagTokens = useMemo(() => {
    const out: string[] = [];
    for (const item of assignedTags) {
      if (typeof item === "string") {
        if (item.trim()) out.push(item.trim());
      } else if (item) {
        if (item.name) out.push(item.name);
        if (item.id) out.push(item.id);
      }
    }
    return out;
  }, [assignedTags]);

  const visibleFields = useMemo(
    () =>
      getVisibleCustomFields(definitions, {
        coreValues,
        customValues: values,
        assignedTags: tagTokens,
      }),
    [definitions, coreValues, values, tagTokens],
  );

  if (visibleFields.length === 0 && archivedLegacyFields.length === 0) return null;

  const setFieldValue = (fieldKey: string, nextVal: unknown) => {
    if (!onChange) return;
    onChange({
      ...values,
      [fieldKey]: nextVal,
    });
  };

  if (readOnly) {
    return (
      <div class="dynamic-fields-readonly">
        {title && <div class="dynamic-fields-heading">{title}</div>}
        <div class="dynamic-fields-kv-grid">
          {visibleFields.map((field) => {
            const raw = values[field.field_key] ?? field.default_value ?? "";
            return (
              <div key={field.id} class="dynamic-fields-kv-item">
                <span class="dynamic-fields-kv-label">{field.display_label}</span>
                <span class="dynamic-fields-kv-val">{formatReadOnlyValue(field, raw)}</span>
              </div>
            );
          })}
          {archivedLegacyFields.map((field) => {
            const raw = values[field.field_key];
            return (
              <div key={`archived-${field.id}`} class="dynamic-fields-kv-item">
                <span class="dynamic-fields-kv-label" style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                  <span>{field.display_label}</span>
                  <span class="field-meta-chip chip-archived" style={{ fontSize: "10px", padding: "1px 5px" }}>
                    Archived
                  </span>
                </span>
                <span class="dynamic-fields-kv-val">{formatReadOnlyValue(field, raw)}</span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div class="dynamic-fields-section">
      {title && <div class="dynamic-fields-heading">{title}</div>}
      <div class="dynamic-fields-grid">
        {visibleFields.map((field) => {
          const inputId = `cf-${entityType}-${field.field_key}`;
          const rawVal =
            values[field.field_key] !== undefined
              ? values[field.field_key]
              : field.default_value ?? (field.field_type === "checkbox" ? false : field.field_type === "multiselect" ? [] : "");
          const errMsg = errors[field.field_key];
          const isWide = field.field_type === "textarea" || field.field_type === "multiselect";
          const fieldLocked = !canEditCustomField(entityType, field.field_key);

          return (
            <div key={field.id} class={`form-group${isWide ? " dynamic-field-full" : ""}${fieldLocked ? " is-field-locked" : ""}`}>
              {field.field_type !== "checkbox" && (
                <label htmlFor={inputId} class="field-label-with-lock">
                  <span>
                    {field.display_label}
                    {field.is_required ? " *" : ""}
                  </span>
                  {fieldLocked && (
                    <span class="field-lock-hint" title="Read-only for your role">
                      <Lock size={11} /> Read-only
                    </span>
                  )}
                </label>
              )}

              {field.field_type === "text" && (
                <input
                  id={inputId}
                  type="text"
                  disabled={fieldLocked}
                  required={field.is_required && !fieldLocked}
                  placeholder={field.placeholder || ""}
                  value={String(rawVal ?? "")}
                  onInput={(e) => !fieldLocked && setFieldValue(field.field_key, (e.target as HTMLInputElement).value)}
                />
              )}

              {field.field_type === "textarea" && (
                <textarea
                  id={inputId}
                  rows={2}
                  disabled={fieldLocked}
                  required={field.is_required && !fieldLocked}
                  placeholder={field.placeholder || ""}
                  value={String(rawVal ?? "")}
                  onInput={(e) => !fieldLocked && setFieldValue(field.field_key, (e.target as HTMLTextAreaElement).value)}
                />
              )}

              {field.field_type === "number" && (
                <input
                  id={inputId}
                  type="number"
                  step="any"
                  disabled={fieldLocked}
                  required={field.is_required && !fieldLocked}
                  placeholder={field.placeholder || "0"}
                  value={rawVal === "" || rawVal === null || rawVal === undefined ? "" : String(rawVal)}
                  onInput={(e) => {
                    if (fieldLocked) return;
                    const s = (e.target as HTMLInputElement).value;
                    setFieldValue(field.field_key, s === "" ? "" : Number(s));
                  }}
                />
              )}

              {field.field_type === "date" && (
                <input
                  id={inputId}
                  type="date"
                  disabled={fieldLocked}
                  required={field.is_required && !fieldLocked}
                  value={String(rawVal ?? "")}
                  onInput={(e) => !fieldLocked && setFieldValue(field.field_key, (e.target as HTMLInputElement).value)}
                />
              )}

              {field.field_type === "select" && (
                <select
                  id={inputId}
                  disabled={fieldLocked}
                  required={field.is_required && !fieldLocked}
                  value={String(rawVal ?? "")}
                  onChange={(e) => !fieldLocked && setFieldValue(field.field_key, (e.target as HTMLSelectElement).value)}
                >
                  <option value="">{field.placeholder || "Select..."}</option>
                  {field.options.map((opt) => (
                    <option key={opt} value={opt}>{opt}</option>
                  ))}
                </select>
              )}

              {field.field_type === "multiselect" && (
                <div class="dynamic-multiselect-group" role="group" aria-label={field.display_label}>
                  {field.options.map((opt) => {
                    const arr = Array.isArray(rawVal) ? rawVal.map(String) : [];
                    const checked = arr.includes(opt);
                    return (
                      <label key={opt} class={`dynamic-multiselect-chip${checked ? " is-checked" : ""}${fieldLocked ? " is-disabled" : ""}`}>
                        <input
                          type="checkbox"
                          disabled={fieldLocked}
                          checked={checked}
                          onChange={(e) => {
                            if (fieldLocked) return;
                            const isOn = (e.target as HTMLInputElement).checked;
                            const nextArr = isOn
                              ? Array.from(new Set([...arr, opt]))
                              : arr.filter((x) => x !== opt);
                            setFieldValue(field.field_key, nextArr);
                          }}
                        />
                        <span>{opt}</span>
                      </label>
                    );
                  })}
                </div>
              )}

              {field.field_type === "checkbox" && (
                <label class="checkbox-inline-row" htmlFor={inputId}>
                  <input
                    id={inputId}
                    type="checkbox"
                    disabled={fieldLocked}
                    required={field.is_required && !fieldLocked}
                    checked={rawVal === true || rawVal === "true" || rawVal === 1}
                    onChange={(e) => !fieldLocked && setFieldValue(field.field_key, (e.target as HTMLInputElement).checked)}
                  />
                  <span>
                    {field.display_label}
                    {field.is_required ? " *" : ""}
                  </span>
                  {fieldLocked && (
                    <span class="field-lock-hint" title="Read-only for your role">
                      <Lock size={11} /> Read-only
                    </span>
                  )}
                </label>
              )}

              {errMsg && <div class="field-error-text">{errMsg}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

