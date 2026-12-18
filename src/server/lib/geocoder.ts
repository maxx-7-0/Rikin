/**
 * Server-side US-first geocoding pipeline with USPS street normalization,
 * structured upstream failure logging, and deterministic multi-provider fallback:
 *   1. Google Maps Geocoding API v4 (only when configured)
 *   2. US Census Geocoder API (free, no API key required)
 *   3. OpenStreetMap Nominatim (custom Rikin User-Agent)
 *   4. ZIP / City centroid fallback (Zippopotam.us -> Nominatim centroid, approximate: true)
 */

export const RIKIN_GEO_USER_AGENT = "Rikin-FSM/1.0 (Server-Side Dispatch Geocoder)";

export type GeocodeProvider =
  | "google"
  | "census"
  | "osm"
  | "osm_centroid"
  | "zip_centroid"
  | "cache"
  | "none";

export interface GeocodeProviderError {
  provider: string;
  status: number | null;
  reason: string;
  bodySnippet?: string;
}

export interface GeocodeResult {
  found: boolean;
  lat: number | null;
  lng: number | null;
  place_id: string;
  formatted_address: string;
  provider: GeocodeProvider;
  approximate: boolean;
  quotaExceeded: boolean;
  normalizedAddress: string;
  error?: string;
  providerErrors?: GeocodeProviderError[];
}

export interface GeocodeOptions {
  googleKey?: string;
  gmpAttributionId?: string;
  fetchFn?: typeof fetch;
  logger?: Pick<Console, "warn">;
}

const US_STATE_CODES = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA",
  "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD",
  "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ",
  "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC",
  "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY",
  "DC", "PR",
]);

const STREET_SUFFIX_MAP: Record<string, string> = {
  aly: "Alley",
  av: "Avenue",
  ave: "Avenue",
  blvd: "Boulevard",
  bnd: "Bend",
  cir: "Circle",
  crk: "Creek",
  ct: "Court",
  cv: "Cove",
  dr: "Drive",
  expy: "Expressway",
  fwy: "Freeway",
  gln: "Glen",
  grv: "Grove",
  hl: "Hill",
  hls: "Hills",
  holw: "Hollow",
  hwy: "Highway",
  ln: "Lane",
  loop: "Loop",
  mdw: "Meadow",
  mdws: "Meadows",
  pass: "Pass",
  pkwy: "Parkway",
  pl: "Place",
  plz: "Plaza",
  pt: "Point",
  rd: "Road",
  rdg: "Ridge",
  run: "Run",
  sq: "Square",
  st: "Street",
  ter: "Terrace",
  terr: "Terrace",
  trl: "Trail",
  vly: "Valley",
  vw: "View",
  way: "Way",
  xing: "Crossing",
};

const SECONDARY_UNIT_MARKERS = new Set([
  "apt",
  "apartment",
  "bldg",
  "building",
  "dept",
  "fl",
  "floor",
  "lot",
  "rm",
  "room",
  "ste",
  "suite",
  "unit",
]);

function expandStreetSegment(streetSegment: string): string {
  const tokens = streetSegment.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return streetSegment.trim();

  const out: string[] = [];
  let inSecondaryUnit = false;

  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    const stripped = raw.replace(/\.+$/, "");
    const lower = stripped.toLowerCase();

    if (raw.startsWith("#") || SECONDARY_UNIT_MARKERS.has(lower)) {
      inSecondaryUnit = true;
      out.push(raw);
      continue;
    }

    // Only expand street suffix abbreviations after the house number and leading name token
    // so names like "100 St Charles Ave" keep "St" while expanding "Ave" -> "Avenue",
    // and multi-word suffixes like "21 Skyler Vw Ln" expand both "Vw" -> "View" and "Ln" -> "Lane".
    if (!inSecondaryUnit && i >= 2 && lower in STREET_SUFFIX_MAP) {
      out.push(STREET_SUFFIX_MAP[lower]);
    } else {
      out.push(raw);
    }
  }

  return out.join(" ");
}

function insertCommasIfMissing(cleaned: string): string {
  if (cleaned.includes(",")) return cleaned;

  // Detect trailing US "<STATE> <ZIP>" e.g. "21 Skyler Vw Ln Uniontown PA 15401"
  const tailMatch = cleaned.match(/^(.*?)\s+([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/);
  if (!tailMatch) return cleaned;

  const stateUpper = tailMatch[2].toUpperCase();
  if (!US_STATE_CODES.has(stateUpper)) return cleaned;

  const beforeState = tailMatch[1].trim();
  const zip = tailMatch[3];
  const tokens = beforeState.split(/\s+/).filter(Boolean);
  if (tokens.length < 3) {
    return `${beforeState}, ${stateUpper} ${zip}`;
  }

  // Find the last street-type token before the city tokens (leaving at least 1 token for city)
  let splitIdx = -1;
  for (let i = tokens.length - 2; i >= 2; i--) {
    const lower = tokens[i].replace(/\.+$/, "").toLowerCase();
    if (lower in STREET_SUFFIX_MAP || Object.values(STREET_SUFFIX_MAP).some((v) => v.toLowerCase() === lower)) {
      splitIdx = i;
      break;
    }
  }

  if (splitIdx >= 2 && splitIdx < tokens.length - 1) {
    const street = tokens.slice(0, splitIdx + 1).join(" ");
    const city = tokens.slice(splitIdx + 1).join(" ");
    return `${street}, ${city}, ${stateUpper} ${zip}`;
  }

  return `${beforeState}, ${stateUpper} ${zip}`;
}

/**
 * Normalizes a US address string by expanding common USPS street abbreviations
 * (e.g., VW -> View, LN -> Lane) inside the street segment and formatting clean commas.
 */
export function normalizeUsAddress(raw: string): string {
  const collapsed = String(raw || "")
    .replace(/[\r\n\t]+/g, ", ")
    .replace(/\s+/g, " ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/,+/g, ",")
    .replace(/^,\s*|\s*,$/g, "")
    .trim();

  if (!collapsed) return "";

  const withCommas = insertCommasIfMissing(collapsed);
  const parts = withCommas
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0) return "";

  // Expand USPS street abbreviations on the street segment (first comma segment)
  parts[0] = expandStreetSegment(parts[0]);

  // Normalize trailing "PA, 15401" -> "PA 15401" and uppercase valid 2-letter US state codes
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    const prev = parts[parts.length - 2];
    if (/^\d{5}(?:-\d{4})?$/.test(last) && /^[A-Za-z]{2}$/.test(prev) && US_STATE_CODES.has(prev.toUpperCase())) {
      parts.splice(parts.length - 2, 2, `${prev.toUpperCase()} ${last}`);
    } else {
      const stateZipMatch = last.match(/^([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/);
      if (stateZipMatch && US_STATE_CODES.has(stateZipMatch[1].toUpperCase())) {
        parts[parts.length - 1] = `${stateZipMatch[1].toUpperCase()} ${stateZipMatch[2]}`;
      } else if (/^[A-Za-z]{2}$/.test(last) && US_STATE_CODES.has(last.toUpperCase())) {
        parts[parts.length - 1] = last.toUpperCase();
      }
    }
  }

  return parts.join(", ");
}

export function extractZipOrCityFallback(address: string): {
  zip5: string | null;
  state: string | null;
  city: string | null;
  cityState: string | null;
  cityStateZip: string | null;
} {
  const clean = normalizeUsAddress(address);
  const zipMatch = clean.match(/\b(\d{5})(?:-\d{4})?\b/);
  const zip5 = zipMatch ? zipMatch[1] : null;

  let state: string | null = null;
  let city: string | null = null;

  const parts = clean
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i];
    const stZip = seg.match(/^(?:(.*?)\s+)?([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/);
    if (stZip && US_STATE_CODES.has(stZip[2].toUpperCase())) {
      state = stZip[2].toUpperCase();
      if (stZip[1]?.trim()) {
        city = stZip[1].trim();
      } else if (i >= 1) {
        // Previous comma segment is usually the city when street + city + state/zip exist
        const prev = parts[i - 1];
        if (parts.length >= 3 || !/^\d/.test(prev)) {
          city = prev;
        }
      }
      break;
    }
  }

  const cityState = city && state ? `${city}, ${state}` : null;
  const cityStateZip = cityState && zip5 ? `${cityState} ${zip5}` : cityState || zip5;
  return { zip5, state, city, cityState, cityStateZip };
}

function sanitizeSnippet(raw: string, maxLen = 280): string {
  const flat = String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat;
}

export function isQuotaError(status: number, bodyText: string): boolean {
  if (status === 429) return true;
  const lower = bodyText.toLowerCase();
  return lower.includes("resource_exhausted") || lower.includes("quota") || lower.includes("over_query_limit");
}

function recordProviderFailure(
  errors: GeocodeProviderError[],
  logger: Pick<Console, "warn">,
  provider: string,
  status: number | null,
  reason: string,
  query: string,
  rawBody?: string,
): void {
  const bodySnippet = rawBody ? sanitizeSnippet(rawBody) : undefined;
  errors.push({ provider, status, reason, ...(bodySnippet ? { bodySnippet } : {}) });
  logger.warn(
    `[geo/geocode] provider=${provider} status=${status ?? "network_error"} reason=${JSON.stringify(reason)} query=${JSON.stringify(query)}${bodySnippet ? ` body=${JSON.stringify(bodySnippet)}` : ""}`,
  );
}

/**
 * Executes the multi-provider server geocoding chain and returns either coordinates
 * (street-level or approximate ZIP/city centroid) or a structured diagnostic failure.
 */
export async function geocodeAddressChain(
  rawAddress: string,
  options: GeocodeOptions = {},
): Promise<GeocodeResult> {
  const fetchFn = options.fetchFn || fetch;
  const logger = options.logger || console;
  const normalized = normalizeUsAddress(rawAddress);
  const providerErrors: GeocodeProviderError[] = [];
  let quotaExceeded = false;

  if (!normalized) {
    return {
      found: false,
      lat: null,
      lng: null,
      place_id: "",
      formatted_address: "",
      provider: "none",
      approximate: false,
      quotaExceeded: false,
      normalizedAddress: "",
      error: "Address is empty",
      providerErrors,
    };
  }

  // 1. Google Maps Geocoding API v4 (only if tenant/env API key is configured)
  const googleKey = (options.googleKey || "").trim();
  if (googleKey) {
    try {
      const url = `https://geocode.googleapis.com/v4/geocode/address/${encodeURIComponent(normalized)}`;
      const headers: Record<string, string> = {
        "X-Goog-Api-Key": googleKey,
        "X-Goog-FieldMask": "results.placeId,results.location,results.formattedAddress",
      };
      if (options.gmpAttributionId) {
        headers["X-Goog-Maps-Solution-ID"] = options.gmpAttributionId;
      }
      const res = await fetchFn(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(7000),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          results?: Array<{
            placeId?: string;
            formattedAddress?: string;
            location?: { latitude?: number; longitude?: number };
          }>;
        };
        const first = data.results?.[0];
        if (first?.location?.latitude != null && first?.location?.longitude != null) {
          const lat = Number(first.location.latitude);
          const lng = Number(first.location.longitude);
          if (Number.isFinite(lat) && Number.isFinite(lng)) {
            return {
              found: true,
              lat,
              lng,
              place_id: first.placeId || "",
              formatted_address: first.formattedAddress || normalized,
              provider: "google",
              approximate: false,
              quotaExceeded: false,
              normalizedAddress: normalized,
            };
          }
        }
        recordProviderFailure(providerErrors, logger, "google", res.status, "no matches", normalized);
      } else {
        const text = await res.text().catch(() => "");
        if (isQuotaError(res.status, text)) quotaExceeded = true;
        recordProviderFailure(
          providerErrors,
          logger,
          "google",
          res.status,
          `HTTP ${res.status}`,
          normalized,
          text,
        );
      }
    } catch (err) {
      recordProviderFailure(
        providerErrors,
        logger,
        "google",
        null,
        err instanceof Error ? err.message : String(err),
        normalized,
      );
    }
  }

  // 2. US Census Geocoder API (free, no API key required)
  try {
    const censusUrl = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=${encodeURIComponent(normalized)}&benchmark=Public_AR_Current&format=json`;
    const res = await fetchFn(censusUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": RIKIN_GEO_USER_AGENT,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        result?: {
          addressMatches?: Array<{
            matchedAddress?: string;
            coordinates?: { x?: number; y?: number };
            tigerLine?: { tigerLineId?: string };
          }>;
        };
      };
      const match = data?.result?.addressMatches?.[0];
      const lat = match?.coordinates?.y != null ? Number(match.coordinates.y) : NaN;
      const lng = match?.coordinates?.x != null ? Number(match.coordinates.x) : NaN;
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return {
          found: true,
          lat,
          lng,
          place_id: match?.tigerLine?.tigerLineId ? `census:${match.tigerLine.tigerLineId}` : "",
          formatted_address: match?.matchedAddress || normalized,
          provider: "census",
          approximate: false,
          quotaExceeded,
          normalizedAddress: normalized,
        };
      }
      recordProviderFailure(providerErrors, logger, "census", res.status, "no addressMatches", normalized);
    } else {
      const text = await res.text().catch(() => "");
      recordProviderFailure(
        providerErrors,
        logger,
        "census",
        res.status,
        `HTTP ${res.status}`,
        normalized,
        text,
      );
    }
  } catch (err) {
    recordProviderFailure(
      providerErrors,
      logger,
      "census",
      null,
      err instanceof Error ? err.message : String(err),
      normalized,
    );
  }

  // 3. OpenStreetMap Nominatim (street-level lookup with custom Rikin User-Agent)
  try {
    const osmUrl = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(normalized)}`;
    const res = await fetchFn(osmUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": RIKIN_GEO_USER_AGENT,
      },
      signal: AbortSignal.timeout(7000),
    });
    if (res.ok) {
      const rows = (await res.json()) as Array<{
        lat?: string;
        lon?: string;
        display_name?: string;
        place_id?: number;
      }>;
      const first = rows?.[0];
      const lat = first?.lat != null ? Number(first.lat) : NaN;
      const lng = first?.lon != null ? Number(first.lon) : NaN;
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return {
          found: true,
          lat,
          lng,
          place_id: first?.place_id ? `osm:${first.place_id}` : "",
          formatted_address: first?.display_name || normalized,
          provider: "osm",
          approximate: false,
          quotaExceeded,
          normalizedAddress: normalized,
        };
      }
      recordProviderFailure(providerErrors, logger, "osm", res.status, "no matches", normalized);
    } else {
      const text = await res.text().catch(() => "");
      recordProviderFailure(
        providerErrors,
        logger,
        "osm",
        res.status,
        `HTTP ${res.status}`,
        normalized,
        text,
      );
    }
  } catch (err) {
    recordProviderFailure(
      providerErrors,
      logger,
      "osm",
      null,
      err instanceof Error ? err.message : String(err),
      normalized,
    );
  }

  // 4. ZIP / City centroid fallback (marked approximate: true)
  const fallback = extractZipOrCityFallback(normalized);

  if (fallback.zip5) {
    try {
      const zipUrl = `https://api.zippopotam.us/us/${encodeURIComponent(fallback.zip5)}`;
      const res = await fetchFn(zipUrl, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": RIKIN_GEO_USER_AGENT,
        },
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          places?: Array<{
            "place name"?: string;
            "state abbreviation"?: string;
            latitude?: string;
            longitude?: string;
          }>;
        };
        const place = data?.places?.[0];
        const lat = place?.latitude != null ? Number(place.latitude) : NaN;
        const lng = place?.longitude != null ? Number(place.longitude) : NaN;
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          const label = [place?.["place name"], place?.["state abbreviation"], fallback.zip5]
            .filter(Boolean)
            .join(", ")
            .replace(/,\s*([A-Z]{2}),\s*(\d{5})$/, ", $1 $2");
          return {
            found: true,
            lat,
            lng,
            place_id: `zip:${fallback.zip5}`,
            formatted_address: label || fallback.cityStateZip || fallback.zip5,
            provider: "zip_centroid",
            approximate: true,
            quotaExceeded,
            normalizedAddress: normalized,
          };
        }
        recordProviderFailure(providerErrors, logger, "zip_centroid", res.status, "no places", fallback.zip5);
      } else {
        const text = await res.text().catch(() => "");
        recordProviderFailure(
          providerErrors,
          logger,
          "zip_centroid",
          res.status,
          `HTTP ${res.status}`,
          fallback.zip5,
          text,
        );
      }
    } catch (err) {
      recordProviderFailure(
        providerErrors,
        logger,
        "zip_centroid",
        null,
        err instanceof Error ? err.message : String(err),
        fallback.zip5,
      );
    }
  }

  if (fallback.cityStateZip) {
    try {
      const centroidUrl = fallback.zip5
        ? `https://nominatim.openstreetmap.org/search?format=json&limit=1&country=US&postalcode=${encodeURIComponent(fallback.zip5)}`
        : `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(fallback.cityStateZip)}`;
      const res = await fetchFn(centroidUrl, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "Accept-Language": "en-US,en;q=0.9",
          "User-Agent": RIKIN_GEO_USER_AGENT,
        },
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        const rows = (await res.json()) as Array<{
          lat?: string;
          lon?: string;
          display_name?: string;
          place_id?: number;
        }>;
        const first = rows?.[0];
        const lat = first?.lat != null ? Number(first.lat) : NaN;
        const lng = first?.lon != null ? Number(first.lon) : NaN;
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          return {
            found: true,
            lat,
            lng,
            place_id: first?.place_id ? `osm:${first.place_id}` : "",
            formatted_address: first?.display_name || fallback.cityStateZip,
            provider: "osm_centroid",
            approximate: true,
            quotaExceeded,
            normalizedAddress: normalized,
          };
        }
        recordProviderFailure(
          providerErrors,
          logger,
          "osm_centroid",
          res.status,
          "no matches",
          fallback.cityStateZip,
        );
      } else {
        const text = await res.text().catch(() => "");
        recordProviderFailure(
          providerErrors,
          logger,
          "osm_centroid",
          res.status,
          `HTTP ${res.status}`,
          fallback.cityStateZip,
          text,
        );
      }
    } catch (err) {
      recordProviderFailure(
        providerErrors,
        logger,
        "osm_centroid",
        null,
        err instanceof Error ? err.message : String(err),
        fallback.cityStateZip,
      );
    }
  }

  const errorSummary =
    providerErrors.length > 0
      ? providerErrors.map((e) => `${e.provider}: ${e.reason}`).join("; ")
      : "No matching location found";

  return {
    found: false,
    lat: null,
    lng: null,
    place_id: "",
    formatted_address: normalized,
    provider: "none",
    approximate: false,
    quotaExceeded,
    normalizedAddress: normalized,
    error: errorSummary,
    providerErrors,
  };
}
