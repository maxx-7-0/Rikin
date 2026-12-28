import {
  CORE_FIELD_REGISTRY,
  evaluateVisibilityRules,
  parseCustomFieldsJson,
  resolveCoreFieldMeta,
  type CoreFieldOverride,
  type CustomFieldDefinition,
} from "../../shared/field-rules";
import type { Job } from "../types";

export interface HudCardFieldChip {
  key: string;
  label: string;
  value: string;
  isLong?: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatHourMinute12h(hour24: number, minute: number): string {
  const period = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const minStr = String(minute).padStart(2, "0");
  return `${hour12}:${minStr} ${period}`;
}

interface ParsedTimeToken {
  hour: number;
  minute: number;
  meridian: "AM" | "PM" | null;
}

const SINGLE_TIME_RE = /^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(a\.?m\.?|p\.?m\.?)?$/i;

function parseTimeToken(raw: string): ParsedTimeToken | null {
  const clean = String(raw || "").trim();
  if (!clean) return null;
  const match = clean.match(SINGLE_TIME_RE);
  if (!match) return null;
  const hour = Number.parseInt(match[1], 10);
  const minute = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) return null;
  const rawMeridian = match[3]?.replace(/\./g, "").toUpperCase();
  const meridian: "AM" | "PM" | null = rawMeridian === "AM" ? "AM" : rawMeridian === "PM" ? "PM" : null;
  if (meridian) {
    if (hour < 1 || hour > 12) return null;
    return { hour, minute, meridian };
  }
  if (hour < 0 || hour > 23) return null;
  return { hour, minute, meridian: null };
}

function tokenTo12h(token: ParsedTimeToken, inferredMeridian?: "AM" | "PM" | null): string {
  const effectiveMeridian = token.meridian ?? inferredMeridian ?? null;
  if (effectiveMeridian) {
    const h12 = token.hour === 0 ? 12 : token.hour > 12 ? token.hour % 12 : token.hour;
    return `${h12}:${String(token.minute).padStart(2, "0")} ${effectiveMeridian}`;
  }
  return formatHourMinute12h(token.hour, token.minute);
}

/**
 * Formats a single time string (e.g. "09:00", "17:30", "00:00", "9:00 am") into
 * 12-hour format with uppercase AM/PM ("9:00 AM", "5:30 PM", "12:00 AM") using
 * pure string/integer parsing so scheduled times never shift across time zones.
 */
export function formatTime12h(raw?: string | null): string {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  const token = parseTimeToken(clean);
  if (!token) return clean;
  return tokenTo12h(token);
}

const TIME_RANGE_RE =
  /(\d{1,2}(?::\d{2})?(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)\s*(?:-|–|—|\bto\b)\s*(\d{1,2}(?::\d{2})?(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)/i;

function parseTimeRangeText(raw: string): { start: string; end: string } | null {
  const match = String(raw || "").match(TIME_RANGE_RE);
  if (!match) return null;
  const startToken = parseTimeToken(match[1]);
  const endToken = parseTimeToken(match[2]);
  if (!startToken || !endToken) return null;

  let startMeridian = startToken.meridian;
  const endMeridian = endToken.meridian;

  // Handle shorthand windows like "9:00 - 11:00 AM", "1:00 - 4:00 PM", or "8:00 - 12:00 PM"
  if (!startMeridian && endMeridian && startToken.hour >= 1 && startToken.hour <= 12) {
    if (endMeridian === "PM") {
      if (endToken.hour === 12) {
        startMeridian = startToken.hour === 12 ? "PM" : "AM";
      } else {
        startMeridian = startToken.hour <= endToken.hour ? "PM" : "AM";
      }
    } else {
      startMeridian = "AM";
    }
  }

  return {
    start: tokenTo12h(startToken, startMeridian),
    end: tokenTo12h(endToken, endMeridian),
  };
}

const NOTES_WINDOW_LINE_RE =
  /(?:^|\r?\n)\s*(?:arrival\s*window|time\s*window|service\s*window|scheduled\s*window|appointment\s*window|window)\s*[:=-]\s*([^\r\n]+)/i;

/**
 * Formats the Field HUD scheduled time:
 * - If an explicit arrival window exists (either in `scheduledTime` or as an
 *   `Arrival window: ...` line in `notes`), returns `"8:00 AM - 12:00 PM"`.
 * - Otherwise formats `scheduledTime` in 12-hour uppercase AM/PM (`"9:00 AM"`).
 */
export function formatScheduledTimeDisplay(
  scheduledTime?: string | null,
  notes?: string | null,
): string {
  const rawTime = String(scheduledTime || "").trim();
  if (rawTime) {
    const directRange = parseTimeRangeText(rawTime);
    if (directRange) {
      return `${directRange.start} - ${directRange.end}`;
    }
  }

  if (notes) {
    const noteMatch = String(notes).match(NOTES_WINDOW_LINE_RE);
    if (noteMatch?.[1]) {
      const noteRange = parseTimeRangeText(noteMatch[1]);
      if (noteRange) {
        return `${noteRange.start} - ${noteRange.end}`;
      }
    }
  }

  return formatTime12h(rawTime);
}

export interface JobAddressParts {
  address?: string | null;
  customer_address?: string | null;
  customer_city?: string | null;
  customer_state?: string | null;
  customer_zip?: string | null;
}

/**
 * Assembles a complete formatted street address (`street, city, state zip`) for
 * native map navigation links without duplicating city/state/zip when already
 * included in `job.address`.
 */
export function formatJobNavigationAddress(job?: JobAddressParts | null): string {
  if (!job) return "";
  const street = String(job.address || "").trim() || String(job.customer_address || "").trim();
  const city = String(job.customer_city || "").trim();
  const state = String(job.customer_state || "").trim();
  const zip = String(job.customer_zip || "").trim();

  if (!street) {
    const stateZip = [state, zip].filter(Boolean).join(" ");
    return [city, stateZip].filter(Boolean).join(", ");
  }

  const hasCity = Boolean(city && new RegExp(`\\b${escapeRegExp(city)}\\b`, "i").test(street));
  const hasState = Boolean(state && new RegExp(`(?:,|\\s)${escapeRegExp(state)}(?:\\s|,|$)`, "i").test(street));
  const hasZip = Boolean(zip && street.toLowerCase().includes(zip.toLowerCase()));

  const parts: string[] = [street];
  if (city && !hasCity) {
    parts.push(city);
  }
  const stateZipParts: string[] = [];
  if (state && !hasState) stateZipParts.push(state);
  if (zip && !hasZip) stateZipParts.push(zip);
  if (stateZipParts.length > 0) {
    parts.push(stateZipParts.join(" "));
  }
  return parts.join(", ");
}

function formatPriorityLabel(priority?: string | null): string {
  const clean = String(priority || "").trim();
  if (!clean) return "";
  return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
}

function formatCoreJobFieldValue(
  fieldKey: string,
  job: Job,
  currencySymbol: string,
): { value: string; isLong?: boolean } {
  switch (fieldKey) {
    case "customer_name":
      return { value: String(job.customer_name || "").trim() };
    case "scheduled_date":
      return { value: String(job.scheduled_date || "").trim() };
    case "scheduled_time":
      return { value: formatScheduledTimeDisplay(job.scheduled_time, job.notes) };
    case "service_type":
      return { value: String(job.service_type_name || "").trim() };
    case "priority":
      return { value: formatPriorityLabel(job.priority) };
    case "dispatch_source": {
      const direct = String((job as unknown as Record<string, unknown>).dispatch_source || "").trim();
      if (direct) return { value: direct };
      const cf = parseCustomFieldsJson(job.custom_fields);
      return { value: String(cf.dispatch_source || cf.cf_dispatch_source || "").trim() };
    }
    case "address":
      return { value: formatJobNavigationAddress(job) || String(job.address || "").trim(), isLong: true };
    case "duration":
      return { value: job.duration ? `${job.duration}m` : "" };
    case "price":
      return {
        value: typeof job.price === "number" && Number.isFinite(job.price) && job.price > 0
          ? `${currencySymbol}${job.price.toFixed(2)}`
          : "",
      };
    case "notes": {
      const notes = String(job.notes || "").replace(/\s+/g, " ").trim();
      return { value: notes, isLong: true };
    }
    case "completion_notes": {
      const done = String(job.completion_notes || "").replace(/\s+/g, " ").trim();
      return { value: done, isLong: true };
    }
    default: {
      const raw = (job as unknown as Record<string, unknown>)[fieldKey];
      return { value: raw === null || raw === undefined ? "" : String(raw).trim() };
    }
  }
}

function formatCustomFieldValue(field: CustomFieldDefinition, raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (field.field_type === "checkbox") {
    const checked =
      raw === true ||
      raw === 1 ||
      String(raw).trim().toLowerCase() === "true" ||
      String(raw).trim() === "1" ||
      String(raw).trim().toLowerCase() === "yes";
    return checked ? "Yes" : "";
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item ?? "").trim()).filter(Boolean).join(", ");
  }
  return String(raw).replace(/\s+/g, " ").trim();
}

/**
 * Resolves all Core and Custom Job fields that have `show_on_hud_card` enabled
 * in Admin Settings and currently hold a non-empty value on the given job.
 */
export function getHudCardFieldChips(params: {
  job: Job;
  coreOverrides: ReadonlyArray<CoreFieldOverride>;
  customFields: ReadonlyArray<CustomFieldDefinition>;
  currencySymbol?: string;
}): HudCardFieldChip[] {
  const { job, coreOverrides, customFields, currencySymbol = "$" } = params;
  const chips: HudCardFieldChip[] = [];

  for (const spec of CORE_FIELD_REGISTRY.job) {
    const meta = resolveCoreFieldMeta("job", spec.field_key, coreOverrides);
    if (!meta.show_on_hud_card || meta.is_hidden) continue;
    const formatted = formatCoreJobFieldValue(spec.field_key, job, currencySymbol);
    if (!formatted.value) continue;
    chips.push({
      key: `core:${spec.field_key}`,
      label: meta.label,
      value: formatted.value,
      isLong: formatted.isLong || formatted.value.length > 48,
    });
  }

  const customValues = parseCustomFieldsJson(job.custom_fields);
  const evalCtx = {
    coreValues: {
      customer_name: job.customer_name || "",
      scheduled_date: job.scheduled_date || "",
      scheduled_time: job.scheduled_time || "",
      service_type: job.service_type_name || "",
      service_type_name: job.service_type_name || "",
      priority: job.priority || "",
      address: job.address || "",
      duration: job.duration,
      price: job.price,
      notes: job.notes || "",
      completion_notes: job.completion_notes || "",
      status: job.status || "",
    },
    customValues,
    assignedTags: job.tags || [],
  };

  const jobCustomFields = customFields
    .filter((f) => f.entity_type === "job" && f.is_active && f.show_on_hud_card)
    .sort((a, b) => a.sort_order - b.sort_order);

  for (const field of jobCustomFields) {
    if (!evaluateVisibilityRules(field.visibility_rules, evalCtx)) continue;
    const value = formatCustomFieldValue(field, customValues[field.field_key]);
    if (!value) continue;
    chips.push({
      key: `cf:${field.field_key}`,
      label: field.display_label,
      value,
      isLong: field.field_type === "textarea" || value.length > 48,
    });
  }

  return chips;
}
