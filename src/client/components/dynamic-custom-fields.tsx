import { useMemo } from "preact/hooks";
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

export function DynamicCustomFields({
  entityType,
  values,
  onChange,
  coreValues = {},
  assignedTags = [],
  errors = {},
  readOnly = false,
  title = "Additional Fields",
}: DynamicCustomFieldsProps) {
  const { getCustomFields } = useApp();
  const definitions = useMemo(() => getCustomFields(entityType), [getCustomFields, entityType]);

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

  if (visibleFields.length === 0) return null;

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

          return (
            <div key={field.id} class={`form-group${isWide ? " dynamic-field-full" : ""}`}>
              {field.field_type !== "checkbox" && (
                <label htmlFor={inputId}>
                  {field.display_label}
                  {field.is_required ? " *" : ""}
                </label>
              )}

              {field.field_type === "text" && (
                <input
                  id={inputId}
                  type="text"
                  required={field.is_required}
                  placeholder={field.placeholder || ""}
                  value={String(rawVal ?? "")}
                  onInput={(e) => setFieldValue(field.field_key, (e.target as HTMLInputElement).value)}
                />
              )}

              {field.field_type === "textarea" && (
                <textarea
                  id={inputId}
                  rows={2}
                  required={field.is_required}
                  placeholder={field.placeholder || ""}
                  value={String(rawVal ?? "")}
                  onInput={(e) => setFieldValue(field.field_key, (e.target as HTMLTextAreaElement).value)}
                />
              )}

              {field.field_type === "number" && (
                <input
                  id={inputId}
                  type="number"
                  step="any"
                  required={field.is_required}
                  placeholder={field.placeholder || "0"}
                  value={rawVal === "" || rawVal === null || rawVal === undefined ? "" : String(rawVal)}
                  onInput={(e) => {
                    const s = (e.target as HTMLInputElement).value;
                    setFieldValue(field.field_key, s === "" ? "" : Number(s));
                  }}
                />
              )}

              {field.field_type === "date" && (
                <input
                  id={inputId}
                  type="date"
                  required={field.is_required}
                  value={String(rawVal ?? "")}
                  onInput={(e) => setFieldValue(field.field_key, (e.target as HTMLInputElement).value)}
                />
              )}

              {field.field_type === "select" && (
                <select
                  id={inputId}
                  required={field.is_required}
                  value={String(rawVal ?? "")}
                  onChange={(e) => setFieldValue(field.field_key, (e.target as HTMLSelectElement).value)}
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
                      <label key={opt} class={`dynamic-multiselect-chip${checked ? " is-checked" : ""}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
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
                    required={field.is_required}
                    checked={rawVal === true || rawVal === "true" || rawVal === 1}
                    onChange={(e) => setFieldValue(field.field_key, (e.target as HTMLInputElement).checked)}
                  />
                  <span>
                    {field.display_label}
                    {field.is_required ? " *" : ""}
                  </span>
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
