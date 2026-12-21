import { setOptions, importLibrary } from "@googlemaps/js-api-loader";
import { api } from "../api";

export const GMP_ATTRIBUTION_ID = "gmp_mcp_codeassist_v1_aistudio";
export const GMP_QUOTA_EVENT = "gmp-quota-exceeded";
export const MAP_CONFIG_EVENT = "rikin-map-config-changed";

export interface RuntimeMapConfig {
  provider: "osm" | "google";
  hasGoogleKey: boolean;
  clientKey: string;
}

// Default to OpenStreetMap + Leaflet + Nominatim until server settings opt into Google Maps
let runtimeConfig: RuntimeMapConfig = {
  provider: "osm",
  hasGoogleKey: false,
  clientKey: "",
};
let configLoaded = false;
let configuredKey = "";
let quotaExceeded = false;
let loadError = false;
let inflightRefresh: Promise<RuntimeMapConfig> | null = null;

if (typeof window !== "undefined") {
  window.addEventListener(GMP_QUOTA_EVENT, () => {
    quotaExceeded = true;
  });
}

export function getActiveMapProvider(): "osm" | "google" {
  return canUseGoogleMapsJs() ? "google" : "osm";
}

export function getGoogleMapsClientKey(): string {
  if (runtimeConfig.provider !== "google") return "";
  return runtimeConfig.clientKey.trim();
}

export async function refreshMapConfig(force = false): Promise<RuntimeMapConfig> {
  if (configLoaded && !force) return runtimeConfig;
  if (inflightRefresh && !force) return inflightRefresh;

  inflightRefresh = (async () => {
    try {
      const data = await api<{ provider?: "osm" | "google"; hasGoogleKey?: boolean; clientKey?: string }>(
        "GET",
        "/api/geo/config",
      );
      const next: RuntimeMapConfig = {
        provider: data.provider === "google" && Boolean(data.clientKey) ? "google" : "osm",
        hasGoogleKey: Boolean(data.hasGoogleKey),
        clientKey: (data.clientKey || "").trim(),
      };
      const keyChanged = next.clientKey !== runtimeConfig.clientKey || next.provider !== runtimeConfig.provider;
      runtimeConfig = next;
      configLoaded = true;
      if (keyChanged) {
        quotaExceeded = false;
        loadError = false;
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(MAP_CONFIG_EVENT, { detail: next }));
        }
      }
      return runtimeConfig;
    } catch {
      // Offline or error: stay safely on OpenStreetMap fallback
      runtimeConfig = { provider: "osm", hasGoogleKey: false, clientKey: "" };
      configLoaded = true;
      return runtimeConfig;
    } finally {
      inflightRefresh = null;
    }
  })();

  return inflightRefresh;
}

export function isGmpQuotaExceeded(): boolean {
  return quotaExceeded;
}

export function notifyGmpQuotaExceeded(): void {
  quotaExceeded = true;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(GMP_QUOTA_EVENT));
  }
}

export function canUseGoogleMapsJs(): boolean {
  if (typeof window === "undefined") return false;
  if (!navigator.onLine) return false;
  if (quotaExceeded || loadError) return false;
  return runtimeConfig.provider === "google" && runtimeConfig.clientKey.trim().length > 0;
}

function ensureOptions(): boolean {
  if (!canUseGoogleMapsJs()) return false;
  const key = getGoogleMapsClientKey();
  if (!key) return false;
  if (configuredKey !== key) {
    setOptions({
      key,
      v: "weekly",
      language: "en",
      region: "US",
    });
    configuredKey = key;
  }
  return true;
}

export async function loadMapsAndMarkerLibraries(): Promise<{
  mapsLib: google.maps.MapsLibrary;
  markerLib: google.maps.MarkerLibrary;
} | null> {
  if (!ensureOptions()) return null;
  try {
    const [mapsLib, markerLib] = await Promise.all([
      importLibrary("maps"),
      importLibrary("marker"),
    ]);
    return { mapsLib, markerLib };
  } catch (err) {
    const msg = String(err || "");
    if (msg.includes("OVER_QUERY_LIMIT") || msg.includes("Quota") || msg.includes("OverQuota")) {
      notifyGmpQuotaExceeded();
    } else {
      loadError = true;
    }
    return null;
  }
}

export async function loadPlacesLibrary(): Promise<google.maps.PlacesLibrary | null> {
  if (!ensureOptions()) return null;
  try {
    return await importLibrary("places");
  } catch (err) {
    const msg = String(err || "");
    if (msg.includes("OVER_QUERY_LIMIT") || msg.includes("Quota") || msg.includes("OverQuota")) {
      notifyGmpQuotaExceeded();
    } else {
      loadError = true;
    }
    return null;
  }
}

/** Decode Google/OSRM Encoded Polyline Algorithm Format into [lat, lng] coordinates. */
export function decodeEncodedPolyline(encoded: string): Array<{ lat: number; lng: number }> {
  const points: Array<{ lat: number; lng: number }> = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let b: number;
    let shift = 0;
    let result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlat = result & 1 ? ~(result >> 1) : result >> 1;
    lat += dlat;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlng = result & 1 ? ~(result >> 1) : result >> 1;
    lng += dlng;

    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return points;
}

/** Build a safe native turn-by-turn navigation deep link (Apple Maps on iOS, Google Maps elsewhere).
 * Always prefers a formatted street address over raw lat/lng coordinates so native maps apps display
 * the real destination address; falls back to lat/lng only when no street address is available.
 */
export function buildNativeNavigationUrl(lat?: number | null, lng?: number | null, address?: string): string | null {
  const cleanAddress = (address || "").trim();
  const hasCoords = lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng);
  const destination = cleanAddress || (hasCoords ? `${lat},${lng}` : "");
  if (!destination) return null;

  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isAppleMobile = /iPhone|iPad|iPod/i.test(ua);
  if (isAppleMobile) {
    return `https://maps.apple.com/?daddr=${encodeURIComponent(destination)}&dirflg=d`;
  }
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}&travelmode=driving`;
}
