import { mkdirSync, readFileSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { query, get, getRawDatabase, run } from "./db.js";
import {
  deleteAppSetting,
  getEncryptedAppSetting,
  getEncryptedSettingStatus,
  hasEncryptedAppSetting,
  resolveAuthSession,
  setEncryptedAppSetting,
  type EncryptedSettingVaultStatus,
} from "./fsm-auth-webhooks.js";
import { isValidFirstBootApiKey } from "./lib/first-boot-provision.js";
import {
  canViewWholesaleCosts,
  checkPermission,
  getSessionFromContext,
  isAgentBypassRequest,
  redactWholesaleFields,
} from "./middleware/permissions.js";
import { buildEntityTagFilterSql, getEntityTagsMap } from "./fsm-customization.js";
import { parseCustomFieldsJson } from "../shared/field-rules.js";
import { isFieldScopedSession } from "../shared/permissions.js";
import { enrichJobsWithOperationalSignals } from "./fsm-templates-sla.js";
import { attachHelpersToJobs } from "./fsm-ops-upgrade.js";
import { markServiceReportUpdatedIfPublished } from "./lib/service-report-pdf.js";
import { ensureLiveGpsSchema, pruneExpiredTechnicianLocations } from "./fsm-live-gps.js";
import {
  geocodeAddressChain,
  isQuotaError,
  RIKIN_GEO_USER_AGENT,
  type GeocodeResult,
} from "./lib/geocoder.js";
import {
  applyDispatchNotesVisibilityList,
  canAccessDispatchNotes,
  ensureDispatchNotesSchema,
  getPartsReadinessByJobIds,
} from "./lib/dispatch-notes.js";

const rootDir = fileURLToPath(new URL("../..", import.meta.url));
const uploadsDir = (process.env.UPLOADS_DIR || "").trim()
  ? resolve(rootDir, (process.env.UPLOADS_DIR || "").trim())
  : resolve(rootDir, ".data", "uploads");

const GMP_ATTRIBUTION_ID = "gmp_mcp_codeassist_v1_aistudio";
const GEOCODE_TTL_DAYS = 30;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // 5 MB max decoded size

const ALLOWED_PHOTO_MIMES: Record<string, string> = {
  "image/webp": ".webp",
  "image/jpeg": ".jpg",
  "image/png": ".png",
};

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

const DEFAULT_QUICK_NOTES: Array<[string, string, string, number]> = [
  ["Filter replaced", "Air filter was clogged and replaced with a new unit.", "diagnostic", 1],
  ["Refrigerant OK", "Checked refrigerant pressures and superheat/subcooling; within manufacturer spec.", "diagnostic", 2],
  ["Thermostat calibrated", "Verified thermostat accuracy and recalibrated setpoint response.", "diagnostic", 3],
  ["Safety check passed", "Completed electrical, gas, and safety shutoff inspection; no hazards found.", "safety", 4],
  ["Awaiting part", "Diagnosed faulty component; ordered replacement part and placed job on parts pending.", "parts", 5],
  ["Customer unavailable", "Arrived on site; customer not available. Left door hanger and attempted phone call.", "access", 6],
  ["System verified", "Tested full operating cycle post-repair; unit running cleanly within spec.", "completion", 7],
];

let fsmMigratedDbRef: unknown = null;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((col) => col.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function ensureFsmMigrations(): Promise<void> {
  const db = getRawDatabase();
  if (fsmMigratedDbRef === db) return;
  fsmMigratedDbRef = db;
  try {
    // Additive geospatial columns on customers, sites, and jobs
    await ensureColumn("customers", "lat", "REAL");
    await ensureColumn("customers", "lng", "REAL");
    await ensureColumn("customers", "place_id", "TEXT DEFAULT ''");
    await ensureColumn("customers", "geocoded_at", "TEXT DEFAULT ''");

    await ensureColumn("sites", "lat", "REAL");
    await ensureColumn("sites", "lng", "REAL");
    await ensureColumn("sites", "place_id", "TEXT DEFAULT ''");
    await ensureColumn("sites", "geocoded_at", "TEXT DEFAULT ''");

    await ensureColumn("jobs", "lat", "REAL");
    await ensureColumn("jobs", "lng", "REAL");
    await ensureColumn("jobs", "place_id", "TEXT DEFAULT ''");
    await ensureColumn("jobs", "geocoded_at", "TEXT DEFAULT ''");

    // Automatic time tracking + route optimization columns on jobs
    await ensureColumn("jobs", "en_route_at", "TEXT DEFAULT ''");
    await ensureColumn("jobs", "started_at", "TEXT DEFAULT ''");
    await ensureColumn("jobs", "completed_at", "TEXT DEFAULT ''");
    await ensureColumn("jobs", "drive_minutes", "INTEGER DEFAULT 0");
    await ensureColumn("jobs", "route_order", "INTEGER DEFAULT 0");

    // Native Warranty # and Approval # core columns on jobs
    await ensureColumn("jobs", "warranty_claim_number", "TEXT NOT NULL DEFAULT ''");
    await ensureColumn("jobs", "approval_number", "TEXT NOT NULL DEFAULT ''");
    await run("CREATE INDEX IF NOT EXISTS idx_jobs_warranty_claim ON jobs(warranty_claim_number)");
    await run("CREATE INDEX IF NOT EXISTS idx_jobs_approval_number ON jobs(approval_number)");
    await run("CREATE INDEX IF NOT EXISTS idx_assets_serial_number ON assets(serial_number)");

    // Barcode/SKU lookup column on materials
    await ensureColumn("materials", "sku", "TEXT DEFAULT ''");

    // Compressed job & asset photo records
    await run(`
      CREATE TABLE IF NOT EXISTS job_photos (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
        asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
        category TEXT NOT NULL DEFAULT 'before' CHECK(category IN ('before', 'after', 'data_plate', 'damage')),
        caption TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'image/webp',
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("CREATE INDEX IF NOT EXISTS idx_job_photos_job ON job_photos(job_id, created_at)");
    await run("CREATE INDEX IF NOT EXISTS idx_job_photos_asset ON job_photos(asset_id, created_at)");

    // Customizable quick-note presets for field technicians
    await run(`
      CREATE TABLE IF NOT EXISTS quick_note_presets (
        id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
        label TEXT NOT NULL,
        content TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'diagnostic',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    // Additive app settings table (default map provider is OpenStreetMap — no API key required)
    await run(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await run("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('map_provider', 'osm')");

    const presetCount = await get<{ n: number }>("SELECT COUNT(*) AS n FROM quick_note_presets");
    if ((presetCount?.n ?? 0) === 0) {
      for (const [label, content, category, sortOrder] of DEFAULT_QUICK_NOTES) {
        await run(
          "INSERT INTO quick_note_presets (label, content, category, sort_order) VALUES (?, ?, ?, ?)",
          [label, content, category, sortOrder],
        );
      }
    }

    // Backfill demo SKUs if empty so barcode/SKU lookup works out of the box
    const demoSkus: Array<[string, string]> = [
      ["FLT-1001", "c0e9d6ae-cac3-4b10-955e-fb0c9f459f1e"],
      ["SLN-2040", "7fafaeef-2f0b-4706-8185-a88786aeff5b"],
      ["SUP-3010", "278ff03f-8d20-4e0e-ba7c-93da37fdff60"],
      ["SVC-0001", "4d7b2e93-24ed-4230-b56f-c7bbced6993d"],
      ["TRV-0002", "9c14838e-2289-4dc6-a9a1-3f27f23d2ddf"],
    ];
    for (const [sku, id] of demoSkus) {
      await run("UPDATE materials SET sku = ? WHERE id = ? AND (sku IS NULL OR sku = '')", [sku, id]);
    }
  } catch (err) {
    console.error("FSM migration error:", err);
    fsmMigratedDbRef = null;
  }
}

interface MapSettingsState {
  preferredProvider: "osm" | "google";
  hasSavedKey: boolean;
  savedGoogleKey: string;
  envGoogleKey: string;
  activeProvider: "osm" | "google";
  effectiveGoogleKey: string;
  vaultStatus: EncryptedSettingVaultStatus;
  hasEnvFallback: boolean;
}

function getEnvGoogleMapsKey(): string {
  return (process.env.GOOGLE_MAPS_API_KEY || process.env.VITE_GOOGLE_MAPS_API_KEY || "").trim();
}

async function getMapSettings(): Promise<MapSettingsState> {
  const prefRow = await get<{ value: string }>("SELECT value FROM app_settings WHERE key = 'map_provider'");
  const preferredProvider: "osm" | "google" = prefRow?.value === "google" ? "google" : "osm";
  const envGoogleKey = getEnvGoogleMapsKey();
  const keyStatus = await getEncryptedSettingStatus("google_maps_api_key", {
    validator: isValidFirstBootApiKey,
    envValue: envGoogleKey,
  });
  const savedGoogleKey = keyStatus.isValid ? await getEncryptedAppSetting("google_maps_api_key") : "";
  const candidateKey = savedGoogleKey || (keyStatus.envValid ? envGoogleKey : "");
  const activeProvider: "osm" | "google" = preferredProvider === "google" && candidateKey.length > 0 ? "google" : "osm";
  const effectiveGoogleKey = activeProvider === "google" ? candidateKey : "";

  return {
    preferredProvider,
    hasSavedKey: keyStatus.isValid,
    savedGoogleKey,
    envGoogleKey,
    activeProvider,
    effectiveGoogleKey,
    vaultStatus: keyStatus.vaultStatus,
    hasEnvFallback: keyStatus.hasEnvFallback && keyStatus.envValid,
  };
}

interface NominatimSuggestion {
  id: string;
  mainText: string;
  secondaryText: string;
  fullText: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  lat: number;
  lng: number;
  place_id: string;
}

const nominatimSearchCache = new Map<string, { expiresAt: number; results: NominatimSuggestion[] }>();

async function searchNominatimAddresses(q: string): Promise<NominatimSuggestion[]> {
  const normalized = q.trim().toLowerCase();
  if (normalized.length < 3) return [];

  const cached = nominatimSearchCache.get(normalized);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.results;
  }

  try {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=5&q=${encodeURIComponent(q.trim())}`;
    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": RIKIN_GEO_USER_AGENT,
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn(
        `[geo/search] provider=osm status=${res.status} query=${JSON.stringify(q.trim())} body=${JSON.stringify(body.slice(0, 240))}`,
      );
      return [];
    }
    const rows = (await res.json()) as Array<{
      place_id?: number;
      lat?: string;
      lon?: string;
      display_name?: string;
      name?: string;
      address?: {
        house_number?: string;
        road?: string;
        pedestrian?: string;
        neighbourhood?: string;
        city?: string;
        town?: string;
        village?: string;
        municipality?: string;
        county?: string;
        state?: string;
        postcode?: string;
        country?: string;
      };
    }>;

    const results: NominatimSuggestion[] = [];
    for (const row of rows || []) {
      const lat = Number(row.lat);
      const lng = Number(row.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

      const addr = row.address || {};
      const street = [addr.house_number, addr.road || addr.pedestrian].filter(Boolean).join(" ");
      const city = addr.city || addr.town || addr.village || addr.municipality || "";
      const state = addr.state || "";
      const zip = addr.postcode || "";
      const mainText = street || row.name || (row.display_name || "").split(",")[0]?.trim() || q.trim();
      const secondaryParts = [city, state, zip].filter(Boolean);
      const secondaryText =
        secondaryParts.length > 0
          ? secondaryParts.join(", ")
          : (row.display_name || "").split(",").slice(1, 4).join(",").trim();
      const fullText =
        street && secondaryParts.length > 0
          ? `${street}, ${secondaryParts.join(", ")}`
          : row.display_name || mainText;

      results.push({
        id: row.place_id ? `osm:${row.place_id}` : `${lat},${lng}`,
        mainText,
        secondaryText,
        fullText,
        street,
        city,
        state,
        zip,
        lat,
        lng,
        place_id: row.place_id ? `osm:${row.place_id}` : "",
      });
    }

    if (nominatimSearchCache.size >= 200) {
      const oldestKey = nominatimSearchCache.keys().next().value;
      if (oldestKey) nominatimSearchCache.delete(oldestKey);
    }
    nominatimSearchCache.set(normalized, { expiresAt: Date.now() + 5 * 60 * 1000, results });
    return results;
  } catch {
    return [];
  }
}

function isCacheFresh(geocodedAt?: string | null): boolean {
  if (!geocodedAt) return false;
  const ts = Date.parse(geocodedAt.endsWith("Z") ? geocodedAt : `${geocodedAt}Z`);
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts < GEOCODE_TTL_DAYS * 24 * 60 * 60 * 1000;
}

export async function geocodeAddressServer(
  address: string,
  googleKeyOverride?: string,
): Promise<GeocodeResult> {
  const googleKey =
    googleKeyOverride !== undefined ? googleKeyOverride : (await getMapSettings()).effectiveGoogleKey;
  return geocodeAddressChain(address, {
    googleKey,
    gmpAttributionId: GMP_ATTRIBUTION_ID,
  });
}

/**
 * Non-blocking helper to geocode a newly imported job's address and persist coordinates
 * on the job (plus backfill its customer/site if they currently lack coordinates).
 */
export async function geocodeAndPersistJobAddress(params: {
  jobId: string;
  address: string;
  customerId?: string | null;
  assetId?: string | null;
}): Promise<GeocodeResult | null> {
  const cleaned = (params.address || "").trim();
  if (!cleaned) return null;

  try {
    const result = await geocodeAddressServer(cleaned);
    if (!result.found || result.lat == null || result.lng == null) {
      return result;
    }

    await run(
      `UPDATE jobs
       SET lat = ?, lng = ?, place_id = ?, geocoded_at = datetime('now')
       WHERE id = ? AND (lat IS NULL OR lng IS NULL)`,
      [result.lat, result.lng, result.place_id, params.jobId],
    );

    if (params.customerId) {
      await run(
        `UPDATE customers
         SET lat = ?, lng = ?, place_id = ?, geocoded_at = datetime('now')
         WHERE id = ? AND (lat IS NULL OR lng IS NULL)`,
        [result.lat, result.lng, result.place_id, params.customerId],
      );
    }

    if (params.assetId) {
      const assetRow = await get<{ site_id: string | null }>(
        "SELECT site_id FROM assets WHERE id = ?",
        [params.assetId],
      );
      if (assetRow?.site_id) {
        await run(
          `UPDATE sites
           SET lat = ?, lng = ?, place_id = ?, geocoded_at = datetime('now')
           WHERE id = ? AND (lat IS NULL OR lng IS NULL)`,
          [result.lat, result.lng, result.place_id, assetRow.site_id],
        );
      }
    }

    return result;
  } catch (err) {
    console.warn(
      `[geo/geocode] background job geocode failed jobId=${params.jobId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function estimateDriveMinutes(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const km = haversineKm(a, b);
  if (km < 0.08) return 2;
  // Road factor 1.28x over straight-line at ~38 km/h average urban speed + 3 min parking buffer
  const roadKm = km * 1.28;
  return Math.max(3, Math.round((roadKm / 38) * 60 + 3));
}

function optimizeOrderHeuristic<T extends { lat: number; lng: number }>(
  stops: T[],
  origin?: { lat: number; lng: number },
): T[] {
  if (stops.length <= 2) return [...stops];
  const remaining = [...stops];
  const ordered: T[] = [];

  if (origin) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = haversineKm(origin, remaining[i]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    ordered.push(remaining.splice(bestIdx, 1)[0]);
  } else {
    ordered.push(remaining.shift()!);
  }

  while (remaining.length > 0) {
    const last = ordered[ordered.length - 1];
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = haversineKm(last, remaining[i]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    ordered.push(remaining.splice(bestIdx, 1)[0]);
  }

  // 2-opt refinement (keep first stop fixed as anchor)
  const routeDistance = (arr: T[]) => {
    let total = origin ? haversineKm(origin, arr[0]) : 0;
    for (let i = 1; i < arr.length; i++) total += haversineKm(arr[i - 1], arr[i]);
    return total;
  };

  let improved = true;
  let guard = 0;
  while (improved && guard++ < 25) {
    improved = false;
    const currentDist = routeDistance(ordered);
    for (let i = 1; i < ordered.length - 1; i++) {
      for (let k = i + 1; k < ordered.length; k++) {
        const candidate = [
          ...ordered.slice(0, i),
          ...ordered.slice(i, k + 1).reverse(),
          ...ordered.slice(k + 1),
        ];
        if (routeDistance(candidate) + 0.01 < currentDist) {
          ordered.splice(0, ordered.length, ...candidate);
          improved = true;
          break;
        }
      }
      if (improved) break;
    }
  }

  return ordered;
}

function parseTimeToMinutes(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})/.exec(hhmm || "");
  if (!match) return 8 * 60;
  return Math.min(23 * 60 + 45, Math.max(0, Number(match[1]) * 60 + Number(match[2])));
}

function formatMinutesToHHMM(totalMinutes: number): string {
  const clamped = Math.min(23 * 60 + 45, Math.max(0, Math.round(totalMinutes / 5) * 5));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function parseDurationSeconds(dur?: string): number {
  if (!dur) return 0;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(dur.trim());
  return match ? Number(match[1]) : 0;
}

function diffMinutesIso(startIso?: string | null, endIso?: string | null): number | null {
  if (!startIso || !endIso) return null;
  const parse = (s: string) => {
    const normalized = s.includes("T") ? s : s.replace(" ", "T");
    const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(normalized) ? normalized : `${normalized}Z`;
    return Date.parse(withTz);
  };
  const a = parse(startIso);
  const b = parse(endIso);
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return null;
  return Math.round((b - a) / 60000);
}

function safeUploadPath(fileName: string): string | null {
  const base = basename(fileName);
  if (!base || base !== fileName || base.includes("..")) return null;
  const full = resolve(uploadsDir, base);
  if (!full.startsWith(uploadsDir + sep)) return null;
  return full;
}

function saveBase64Photo(dataUrl: string): {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
} | { error: string } {
  const match = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) {
    return { error: "Photo must be a valid WebP, JPEG, or PNG data URL" };
  }
  const mimeType = match[1];
  const ext = ALLOWED_PHOTO_MIMES[mimeType];
  if (!ext) {
    return { error: "Unsupported image format" };
  }
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.byteLength === 0) {
    return { error: "Photo payload is empty" };
  }
  if (buffer.byteLength > MAX_PHOTO_BYTES) {
    return { error: "Photo exceeds the 5 MB compressed limit" };
  }
  mkdirSync(uploadsDir, { recursive: true });
  const fileName = `${randomUUID()}${ext}`;
  const fullPath = safeUploadPath(fileName);
  if (!fullPath) {
    return { error: "Invalid photo storage path" };
  }
  writeFileSync(fullPath, buffer);
  return { fileName, mimeType, sizeBytes: buffer.byteLength };
}

export const fsmExtensionsApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

const ErrorSchema = z.object({ error: z.string() });
const IdParam = z.object({ id: z.string().uuid() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

// ── Geospatial Config, Settings & Server-Side Geocoder ─────────────

fsmExtensionsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/geo/config",
    responses: {
      200: {
        description: "Geospatial provider configuration",
        content: json(
          z.object({
            provider: z.enum(["google", "osm"]),
            hasGoogleKey: z.boolean(),
            clientKey: z.string(),
          }),
        ),
      },
    },
  }),
  async (c) => {
    const settings = await getMapSettings();
    return c.json(
      {
        provider: settings.activeProvider,
        hasGoogleKey: Boolean(settings.savedGoogleKey || settings.envGoogleKey),
        clientKey: settings.activeProvider === "google" ? settings.effectiveGoogleKey : "",
      },
      200,
    );
  },
);

fsmExtensionsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/settings/maps",
    responses: {
      200: {
        description: "Map provider and optional Google Maps key status (write-only, Admin only)",
        content: json(
          z.object({
            preferredProvider: z.enum(["osm", "google"]),
            activeProvider: z.enum(["osm", "google"]),
            hasSavedKey: z.boolean(),
            hasEnvKey: z.boolean(),
            vaultStatus: z.enum(["valid", "unreadable_or_invalid", "env_fallback", "unset"]),
            google_maps_api_key_vault_status: z.enum(["valid", "unreadable_or_invalid", "env_fallback", "unset"]),
            hasEnvFallback: z.boolean(),
          }),
        ),
      },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const settings = await getMapSettings();
    return c.json(
      {
        preferredProvider: settings.preferredProvider,
        activeProvider: settings.activeProvider,
        hasSavedKey: settings.hasSavedKey,
        hasEnvKey: settings.envGoogleKey.length > 0,
        vaultStatus: settings.vaultStatus,
        google_maps_api_key_vault_status: settings.vaultStatus,
        hasEnvFallback: settings.hasEnvFallback,
      },
      200,
    );
  },
);

fsmExtensionsApp.openapi(
  createRoute({
    method: "put",
    path: "/api/settings/maps",
    request: {
      body: {
        content: json(
          z.object({
            provider: z.enum(["osm", "google"]),
            google_maps_api_key: z.string().trim().max(256).optional(),
            clear_key: z.boolean().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Updated map settings", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const body = c.req.valid("json");
    await run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('map_provider', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
      [body.provider],
    );

    if (body.clear_key) {
      await deleteAppSetting("google_maps_api_key");
    } else if (body.google_maps_api_key !== undefined && body.google_maps_api_key.length > 0) {
      await setEncryptedAppSetting("google_maps_api_key", body.google_maps_api_key);
    }

    const settings = await getMapSettings();
    return c.json(
      {
        ok: true,
        preferredProvider: settings.preferredProvider,
        activeProvider: settings.activeProvider,
        hasSavedKey: settings.hasSavedKey,
        hasEnvKey: settings.envGoogleKey.length > 0,
        vaultStatus: settings.vaultStatus,
        google_maps_api_key_vault_status: settings.vaultStatus,
        hasEnvFallback: settings.hasEnvFallback,
      },
      200,
    );
  },
);

fsmExtensionsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/geo/search",
    request: {
      query: z.object({
        q: z.string().trim().min(2).max(200),
      }),
    },
    responses: {
      200: { description: "Free Nominatim address autocomplete suggestions", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { q } = c.req.valid("query");
    const suggestions = await searchNominatimAddresses(q);
    return c.json({ provider: "osm", suggestions }, 200);
  },
);

const ALLOWED_GEO_ENTITIES = new Set(["customer", "site", "job"]);

fsmExtensionsApp.openapi(
  createRoute({
    method: "post",
    path: "/api/geo/geocode",
    request: {
      body: {
        content: json(
          z.object({
            address: z.string().trim().min(2).max(500),
            entityType: z.enum(["customer", "site", "job"]).optional(),
            entityId: z.string().uuid().optional(),
            force: z.boolean().optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Geocoded coordinates", content: json(z.any()) },
      400: { description: "Invalid request", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { address, entityType, entityId, force } = c.req.valid("json");

    // Check 30-day cached coordinates if entity specified
    if (entityType && entityId && ALLOWED_GEO_ENTITIES.has(entityType) && !force) {
      const table = entityType === "customer" ? "customers" : entityType === "site" ? "sites" : "jobs";
      const existing = await get<{ lat: number | null; lng: number | null; place_id: string | null; geocoded_at: string | null }>(
        `SELECT lat, lng, place_id, geocoded_at FROM ${table} WHERE id = ?`,
        [entityId],
      );
      if (existing && existing.lat != null && existing.lng != null && isCacheFresh(existing.geocoded_at)) {
        return c.json(
          {
            found: true,
            lat: existing.lat,
            lng: existing.lng,
            place_id: existing.place_id || "",
            formatted_address: address,
            provider: "cache",
            quotaExceeded: false,
          },
          200,
        );
      }
    }

    const result = await geocodeAddressServer(address);
    if (!result.found || result.lat == null || result.lng == null) {
      return c.json(result, 200);
    }

    if (entityType && entityId && ALLOWED_GEO_ENTITIES.has(entityType)) {
      const table = entityType === "customer" ? "customers" : entityType === "site" ? "sites" : "jobs";
      await run(
        `UPDATE ${table} SET lat = ?, lng = ?, place_id = ?, geocoded_at = datetime('now') WHERE id = ?`,
        [result.lat, result.lng, result.place_id, entityId],
      );
    }

    return c.json(result, 200);
  },
);

// ── Dispatch Board & Route Optimization ────────────────────────────

fsmExtensionsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/dispatch",
    request: {
      query: z.object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        scope: z.enum(["day", "all_open", "all_time", "date_range"]).optional(),
        tag_ids: z.string().optional(),
        tag_match: z.enum(["any", "all"]).optional(),
      }),
    },
    responses: {
      200: { description: "Dispatch day, date range, all-open, or all-time jobs and technicians", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["tab.dispatch", "tab.jobs"]);
    if (errorResponse) return errorResponse as never;
    const q = c.req.valid("query");
    const scope = q.scope || "day";
    const date = q.date || new Date().toISOString().split("T")[0];
    const session = await resolveAuthSession(c);
    const techFilterId = isFieldScopedSession(session) ? session!.technicianId : null;
    const settings = await getMapSettings();
    const tagFilter = buildEntityTagFilterSql("job", "j.id", q.tag_ids, q.tag_match);
    const params: unknown[] = [];
    let baseWhere = "";
    if (scope === "all_open") {
      baseWhere = "j.status NOT IN ('completed', 'cancelled')";
    } else if (scope === "all_time") {
      baseWhere = "1=1";
    } else if (scope === "date_range") {
      if (q.date_from && q.date_to) {
        const [start, end] = q.date_from <= q.date_to ? [q.date_from, q.date_to] : [q.date_to, q.date_from];
        baseWhere = "j.scheduled_date >= ? AND j.scheduled_date <= ?";
        params.push(start, end);
      } else if (q.date_from) {
        baseWhere = "j.scheduled_date >= ?";
        params.push(q.date_from);
      } else if (q.date_to) {
        baseWhere = "j.scheduled_date <= ?";
        params.push(q.date_to);
      } else {
        baseWhere = "j.scheduled_date = ?";
        params.push(date);
      }
    } else {
      baseWhere = "j.scheduled_date = ?";
      params.push(date);
    }
    let extraWhere = "";
    if (techFilterId) {
      extraWhere +=
        " AND (j.technician_id = ? OR EXISTS (SELECT 1 FROM job_technicians jt WHERE jt.job_id = j.id AND jt.technician_id = ?))";
      params.push(techFilterId, techFilterId);
    }
    if (tagFilter.clause) {
      extraWhere += tagFilter.clause;
      params.push(...tagFilter.params);
    }
    const orderClause =
      scope !== "day"
        ? "ORDER BY j.technician_id IS NULL DESC, j.scheduled_date ASC, j.route_order ASC, j.scheduled_time ASC"
        : "ORDER BY j.technician_id IS NULL DESC, j.route_order ASC, j.scheduled_time ASC";
    await ensureDispatchNotesSchema();
    const rawJobs = await query<Record<string, unknown>>(
      `SELECT j.*,
         COALESCE(j.lat, s.lat, c.lat) as lat,
         COALESCE(j.lng, s.lng, c.lng) as lng,
         COALESCE(NULLIF(j.place_id, ''), NULLIF(s.place_id, ''), c.place_id, '') as place_id,
         c.name as customer_name, c.phone as customer_phone,
         c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip,
         t.name as technician_name, t.color as technician_color,
         st.name as service_type_name, st.color as service_type_color,
         a.name as asset_name, a.serial_number as asset_serial_number,
         a.manufacturer as asset_manufacturer, a.model as asset_model,
         s.name as site_name, s.access_instructions as site_access_instructions, s.safety_notes as site_safety_notes
       FROM jobs j
       LEFT JOIN customers c ON j.customer_id = c.id
       LEFT JOIN technicians t ON j.technician_id = t.id
       LEFT JOIN service_types st ON j.service_type_id = st.id
       LEFT JOIN assets a ON j.asset_id = a.id
       LEFT JOIN sites s ON a.site_id = s.id
       WHERE ${baseWhere} ${extraWhere}
       ${orderClause}`,
      params,
    );
    const jobIds = rawJobs.map((j) => String(j.id));
    const [tagMap, enrichedRaw, readinessMap, canManageDispatchNotes] = await Promise.all([
      getEntityTagsMap("job", jobIds),
      enrichJobsWithOperationalSignals(
        rawJobs as Array<Record<string, unknown> & { id: string; customer_id: string }>,
      ),
      getPartsReadinessByJobIds(jobIds),
      canAccessDispatchNotes(c),
    ]);
    const withHelpers = await attachHelpersToJobs(enrichedRaw);
    const jobs = applyDispatchNotesVisibilityList(
      withHelpers.map((j) => ({
        ...j,
        parts_readiness: readinessMap.get(String(j.id)) ?? null,
        custom_fields: parseCustomFieldsJson(j.custom_fields),
        tags: tagMap.get(String(j.id)) || [],
      })),
      canManageDispatchNotes,
    );
    await ensureLiveGpsSchema();
    const canViewLiveLocation =
      isAgentBypassRequest(c) ||
      (await getSessionFromContext(c))?.effectivePermissions["action.dispatch.view_live_location"] === true;

    if (canViewLiveLocation) {
      await pruneExpiredTechnicianLocations();
    }

    const techCols = canViewLiveLocation
      ? "id, name, email, phone, color, active, last_lat, last_lng, last_accuracy_m, last_heading, last_speed_mps, location_updated_at"
      : "id, name, email, phone, color, active";

    const technicians = techFilterId
      ? await query<Record<string, unknown>>(
          `SELECT ${techCols} FROM technicians WHERE active = 1 AND id = ? ORDER BY name ASC`,
          [techFilterId],
        )
      : await query<Record<string, unknown>>(
          `SELECT ${techCols} FROM technicians WHERE active = 1 ORDER BY name ASC`,
        );
    return c.json(
      {
        date,
        scope,
        jobs,
        technicians,
        can_view_live_location: canViewLiveLocation,
        can_manage_dispatch_notes: canManageDispatchNotes,
        provider: settings.activeProvider,
      },
      200,
    );
  },
);

fsmExtensionsApp.openapi(
  createRoute({
    method: "post",
    path: "/api/dispatch/optimize",
    request: {
      body: {
        content: json(
          z.object({
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            technician_id: z.string().uuid(),
            start_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
            origin: z.object({ lat: z.number(), lng: z.number() }).optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Optimized route for technician day", content: json(z.any()) },
      400: { description: "Invalid request", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.jobs.assign_dispatch");
    if (errorResponse) return errorResponse as never;
    const { date, technician_id, start_time, origin } = c.req.valid("json");
    const settings = await getMapSettings();
    const rows = await query<{
      id: string;
      identifier: string;
      address: string;
      scheduled_time: string;
      duration: number;
      status: string;
      lat: number | null;
      lng: number | null;
      place_id: string | null;
      customer_address: string | null;
      customer_city: string | null;
      customer_state: string | null;
      customer_zip: string | null;
    }>(
      `SELECT j.id, j.identifier, j.address, j.scheduled_time, j.duration, j.status,
         COALESCE(j.lat, s.lat, c.lat) as lat,
         COALESCE(j.lng, s.lng, c.lng) as lng,
         COALESCE(NULLIF(j.place_id, ''), NULLIF(s.place_id, ''), c.place_id, '') as place_id,
         c.address as customer_address, c.city as customer_city, c.state as customer_state, c.zip as customer_zip
       FROM jobs j
       LEFT JOIN customers c ON j.customer_id = c.id
       LEFT JOIN assets a ON j.asset_id = a.id
       LEFT JOIN sites s ON a.site_id = s.id
       WHERE j.scheduled_date = ? AND j.technician_id = ? AND j.status != 'cancelled'
       ORDER BY j.scheduled_time ASC, j.route_order ASC`,
      [date, technician_id],
    );

    if (rows.length === 0) {
      return c.json(
        {
          ok: true,
          provider: settings.activeProvider,
          quotaExceeded: false,
          ordered_job_ids: [],
          legs: [],
          total_drive_minutes: 0,
          saved_drive_minutes: 0,
          encoded_polyline: null,
          message: "No active jobs assigned to this technician on this date.",
        },
        200,
      );
    }

    let quotaExceeded = false;
    // Lazily geocode missing coordinates (capped at 15 stops to be respectful of rate limits)
    for (const job of rows.slice(0, 15)) {
      if (job.lat == null || job.lng == null) {
        const addr =
          job.address ||
          [job.customer_address, job.customer_city, job.customer_state, job.customer_zip].filter(Boolean).join(", ");
        if (addr) {
          const geo = await geocodeAddressServer(addr, settings.effectiveGoogleKey);
          if (geo.quotaExceeded) quotaExceeded = true;
          if (geo.found && geo.lat != null && geo.lng != null) {
            job.lat = geo.lat;
            job.lng = geo.lng;
            job.place_id = geo.place_id;
            await run(
              "UPDATE jobs SET lat = ?, lng = ?, place_id = ?, geocoded_at = datetime('now') WHERE id = ?",
              [geo.lat, geo.lng, geo.place_id, job.id],
            );
          }
        }
      }
    }

    const geocoded = rows.filter((r): r is typeof r & { lat: number; lng: number } => r.lat != null && r.lng != null);
    const ungeocoded = rows.filter((r) => r.lat == null || r.lng == null);

    // Baseline drive minutes in existing order
    let baselineDrive = 0;
    for (let i = 1; i < geocoded.length; i++) {
      baselineDrive += estimateDriveMinutes(geocoded[i - 1], geocoded[i]);
    }

    let orderedStops = [...geocoded];
    let legMinutes: number[] = geocoded.map(() => 0);
    let encodedPolyline: string | null = null;
    let usedProvider: "google" | "osrm" | "heuristic" = "heuristic";

    const googleKey = settings.effectiveGoogleKey;
    if (googleKey && geocoded.length >= 2 && geocoded.length <= 25) {
      try {
        const firstStop = geocoded[0];
        const lastStop = geocoded[geocoded.length - 1];
        const intermediates = geocoded.slice(1, -1);

        const toWaypoint = (pt: { lat: number; lng: number }) => ({
          location: { latLng: { latitude: pt.lat, longitude: pt.lng } },
        });

        let routeOrigin = origin ? toWaypoint(origin) : toWaypoint(firstStop);
        let routeDestination: { location: { latLng: { latitude: number; longitude: number } } };
        let routeIntermediates: typeof geocoded = [];
        let anchorFirst = false;

        if (origin) {
          let farIdx = 0;
          let farDist = -1;
          for (let i = 0; i < geocoded.length; i++) {
            const d = haversineKm(origin, geocoded[i]);
            if (d > farDist) {
              farDist = d;
              farIdx = i;
            }
          }
          const destStop = geocoded[farIdx];
          routeDestination = toWaypoint(destStop);
          routeIntermediates = geocoded.filter((_, idx) => idx !== farIdx);
        } else {
          anchorFirst = true;
          routeDestination = toWaypoint(lastStop);
          routeIntermediates = intermediates;
        }

        const body: Record<string, unknown> = {
          origin: routeOrigin,
          destination: routeDestination,
          travelMode: "DRIVE",
          routingPreference: "TRAFFIC_UNAWARE",
          computeAlternativeRoutes: false,
          units: "IMPERIAL",
        };
        if (routeIntermediates.length > 0) {
          body.intermediates = routeIntermediates.map(toWaypoint);
          body.optimizeWaypointOrder = true;
        }

        const res = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": googleKey,
            "X-Goog-FieldMask":
              "routes.duration,routes.distanceMeters,routes.optimizedIntermediateWaypointIndex,routes.legs.duration,routes.legs.distanceMeters,routes.polyline.encodedPolyline",
            "X-Goog-Maps-Solution-ID": GMP_ATTRIBUTION_ID,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(9000),
        });

        if (res.ok) {
          const data = (await res.json()) as {
            routes?: Array<{
              optimizedIntermediateWaypointIndex?: number[];
              legs?: Array<{ duration?: string; distanceMeters?: number }>;
              polyline?: { encodedPolyline?: string };
            }>;
          };
          const route = data.routes?.[0];
          if (route) {
            const idxOrder = route.optimizedIntermediateWaypointIndex;
            const reorderedIntermediates =
              idxOrder && idxOrder.length === routeIntermediates.length
                ? idxOrder.map((i) => routeIntermediates[i])
                : routeIntermediates;

            if (origin) {
              const destStop = geocoded.find((g) => !routeIntermediates.includes(g))!;
              orderedStops = [...reorderedIntermediates, destStop];
              const legs = route.legs || [];
              legMinutes = orderedStops.map((_, idx) => {
                const sec = parseDurationSeconds(legs[idx]?.duration);
                return sec > 0 ? Math.max(1, Math.round(sec / 60)) : idx === 0 ? 0 : estimateDriveMinutes(orderedStops[idx - 1], orderedStops[idx]);
              });
            } else if (anchorFirst) {
              orderedStops = [firstStop, ...reorderedIntermediates, lastStop];
              const legs = route.legs || [];
              legMinutes = orderedStops.map((_, idx) => {
                if (idx === 0) return 0;
                const sec = parseDurationSeconds(legs[idx - 1]?.duration);
                return sec > 0 ? Math.max(1, Math.round(sec / 60)) : estimateDriveMinutes(orderedStops[idx - 1], orderedStops[idx]);
              });
            }
            encodedPolyline = route.polyline?.encodedPolyline || null;
            usedProvider = "google";
          }
        } else {
          const text = await res.text().catch(() => "");
          if (isQuotaError(res.status, text)) quotaExceeded = true;
        }
      } catch {
        // Fallback to OSM/OSRM + heuristic TSP below
      }
    }

    if (usedProvider !== "google" && geocoded.length >= 2) {
      orderedStops = optimizeOrderHeuristic(geocoded, origin);
      legMinutes = orderedStops.map((stop, idx) => {
        if (idx === 0) return origin ? estimateDriveMinutes(origin, stop) : 0;
        return estimateDriveMinutes(orderedStops[idx - 1], stop);
      });

      // Enhance with free OpenStreetMap OSRM driving route geometry & road durations when reachable
      if (orderedStops.length <= 25) {
        try {
          const waypoints = origin ? [origin, ...orderedStops] : orderedStops;
          const coordStr = waypoints.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
          const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=polyline`;
          const res = await fetch(osrmUrl, {
            headers: { Accept: "application/json", "User-Agent": "Rikin/1.0 (dispatch-router)" },
            signal: AbortSignal.timeout(4500),
          });
          if (res.ok) {
            const data = (await res.json()) as {
              code?: string;
              routes?: Array<{
                geometry?: string;
                legs?: Array<{ duration?: number }>;
              }>;
            };
            const route = data.routes?.[0];
            if (data.code === "Ok" && route) {
              if (route.geometry) encodedPolyline = route.geometry;
              const legs = route.legs || [];
              legMinutes = orderedStops.map((stop, idx) => {
                if (origin) {
                  const sec = legs[idx]?.duration;
                  return sec && sec > 0
                    ? Math.max(1, Math.round(sec / 60))
                    : idx === 0
                      ? estimateDriveMinutes(origin, stop)
                      : estimateDriveMinutes(orderedStops[idx - 1], stop);
                }
                if (idx === 0) return 0;
                const sec = legs[idx - 1]?.duration;
                return sec && sec > 0
                  ? Math.max(1, Math.round(sec / 60))
                  : estimateDriveMinutes(orderedStops[idx - 1], stop);
              });
              usedProvider = "osrm";
            }
          }
        } catch {
          // Keep deterministic Haversine/2-opt estimates cleanly
        }
      }
    }

    const finalOrder = [...orderedStops, ...ungeocoded];
    const finalDriveMinutes = [...legMinutes, ...ungeocoded.map(() => 0)];

    // Stagger scheduled_time sequentially starting from earliest current start_time (or requested start_time)
    const earliestMins = start_time
      ? parseTimeToMinutes(start_time)
      : Math.min(...rows.map((r) => parseTimeToMinutes(r.scheduled_time || "08:00")));

    let cursorMins = earliestMins;
    const legsSummary: Array<{ job_id: string; identifier: string; drive_minutes: number; scheduled_time: string; route_order: number }> = [];

    for (let i = 0; i < finalOrder.length; i++) {
      const stop = finalOrder[i];
      const driveMin = finalDriveMinutes[i] || 0;
      if (i > 0) cursorMins += driveMin;
      const newTime = formatMinutesToHHMM(cursorMins);
      const orderNum = i + 1;
      await run(
        "UPDATE jobs SET route_order = ?, drive_minutes = ?, scheduled_time = ?, updated_at = datetime('now') WHERE id = ?",
        [orderNum, driveMin, newTime, stop.id],
      );
      legsSummary.push({
        job_id: stop.id,
        identifier: stop.identifier,
        drive_minutes: driveMin,
        scheduled_time: newTime,
        route_order: orderNum,
      });
      cursorMins += stop.duration || 60;
    }

    const totalDrive = finalDriveMinutes.reduce((sum, m) => sum + m, 0);
    const savedDrive = Math.max(0, baselineDrive - totalDrive);

    return c.json(
      {
        ok: true,
        provider: usedProvider,
        quotaExceeded,
        ordered_job_ids: finalOrder.map((j) => j.id),
        legs: legsSummary,
        total_drive_minutes: totalDrive,
        saved_drive_minutes: savedDrive,
        encoded_polyline: encodedPolyline,
      },
      200,
    );
  },
);

// ── Job & Asset Photos (Compressed Uploads) ────────────────────────

const PhotoCategorySchema = z.enum(["before", "after", "data_plate", "damage"]);

fsmExtensionsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/jobs/{id}/photos",
    request: { params: IdParam },
    responses: {
      200: { description: "Job photos", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const photos = await query<Record<string, unknown>>(
      "SELECT id, job_id, asset_id, category, caption, mime_type, width, height, size_bytes, created_at FROM job_photos WHERE job_id = ? ORDER BY created_at DESC",
      [id],
    );
    return c.json(
      {
        photos: photos.map((p) => ({ ...p, url: `/api/photos/${p.id}/file` })),
      },
      200,
    );
  },
);

fsmExtensionsApp.openapi(
  createRoute({
    method: "post",
    path: "/api/jobs/{id}/photos",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            data_url: z.string().min(30),
            category: PhotoCategorySchema.default("before"),
            caption: z.string().trim().max(300).optional(),
            asset_id: z.string().uuid().nullable().optional(),
            width: z.number().int().min(0).max(10000).optional(),
            height: z.number().int().min(0).max(10000).optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Photo uploaded", content: json(z.any()) },
      400: { description: "Invalid photo", content: json(ErrorSchema) },
      404: { description: "Job not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const job = await get<{ id: string; asset_id: string | null }>("SELECT id, asset_id FROM jobs WHERE id = ?", [id]);
    if (!job) return c.json({ error: "Job not found" }, 404);

    const body = c.req.valid("json");
    const saved = saveBase64Photo(body.data_url);
    if ("error" in saved) return c.json({ error: saved.error }, 400);

    const linkedAssetId = body.asset_id !== undefined ? body.asset_id : job.asset_id;
    const photo = await get<Record<string, unknown>>(
      `INSERT INTO job_photos (job_id, asset_id, category, caption, file_path, mime_type, width, height, size_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id, job_id, asset_id, category, caption, mime_type, width, height, size_bytes, created_at`,
      [
        id,
        linkedAssetId ?? null,
        body.category,
        body.caption || "",
        saved.fileName,
        saved.mimeType,
        body.width || 0,
        body.height || 0,
        saved.sizeBytes,
      ],
    );
    await markServiceReportUpdatedIfPublished(id);
    return c.json({ ...photo, url: `/api/photos/${photo!.id}/file` }, 201);
  },
);

fsmExtensionsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/assets/{id}/photos",
    request: { params: IdParam },
    responses: {
      200: { description: "Asset photos", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const photos = await query<Record<string, unknown>>(
      `SELECT DISTINCT p.id, p.job_id, p.asset_id, p.category, p.caption, p.mime_type, p.width, p.height, p.size_bytes, p.created_at
       FROM job_photos p
       LEFT JOIN jobs j ON j.id = p.job_id
       WHERE p.asset_id = ? OR j.asset_id = ?
       ORDER BY p.created_at DESC`,
      [id, id],
    );
    return c.json(
      {
        photos: photos.map((p) => ({ ...p, url: `/api/photos/${p.id}/file` })),
      },
      200,
    );
  },
);

fsmExtensionsApp.openapi(
  createRoute({
    method: "post",
    path: "/api/assets/{id}/photos",
    request: {
      params: IdParam,
      body: {
        content: json(
          z.object({
            data_url: z.string().min(30),
            category: PhotoCategorySchema.default("data_plate"),
            caption: z.string().trim().max(300).optional(),
            width: z.number().int().min(0).max(10000).optional(),
            height: z.number().int().min(0).max(10000).optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Asset photo uploaded", content: json(z.any()) },
      400: { description: "Invalid photo", content: json(ErrorSchema) },
      404: { description: "Asset not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    if (!(await get("SELECT id FROM assets WHERE id = ?", [id]))) {
      return c.json({ error: "Equipment not found" }, 404);
    }
    const body = c.req.valid("json");
    const saved = saveBase64Photo(body.data_url);
    if ("error" in saved) return c.json({ error: saved.error }, 400);

    const photo = await get<Record<string, unknown>>(
      `INSERT INTO job_photos (job_id, asset_id, category, caption, file_path, mime_type, width, height, size_bytes)
       VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id, job_id, asset_id, category, caption, mime_type, width, height, size_bytes, created_at`,
      [id, body.category, body.caption || "", saved.fileName, saved.mimeType, body.width || 0, body.height || 0, saved.sizeBytes],
    );
    return c.json({ ...photo, url: `/api/photos/${photo!.id}/file` }, 201);
  },
);

fsmExtensionsApp.get("/api/photos/:id/file", async (c) => {
  const id = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: "Invalid photo id" }, 400);
  const photo = await get<{ file_path: string; mime_type: string }>(
    "SELECT file_path, mime_type FROM job_photos WHERE id = ?",
    [id],
  );
  if (!photo) return c.json({ error: "Photo not found" }, 404);
  const fullPath = safeUploadPath(photo.file_path);
  if (!fullPath || !existsSync(fullPath)) return c.json({ error: "File not found" }, 404);
  const bytes = readFileSync(fullPath);
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": photo.mime_type || "image/webp",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=86400",
    },
  });
});

fsmExtensionsApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/photos/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Photo deleted", content: json(z.object({ ok: z.boolean() })) },
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const photo = await get<{ file_path: string; job_id: string | null }>(
      "SELECT file_path, job_id FROM job_photos WHERE id = ?",
      [id],
    );
    await run("DELETE FROM job_photos WHERE id = ?", [id]);
    if (photo?.job_id) await markServiceReportUpdatedIfPublished(photo.job_id);
    if (photo?.file_path) {
      const fullPath = safeUploadPath(photo.file_path);
      if (fullPath && existsSync(fullPath)) {
        try {
          unlinkSync(fullPath);
        } catch {
          // Best-effort cleanup
        }
      }
    }
    return c.json({ ok: true }, 200);
  },
);

// ── Quick-Note Presets ─────────────────────────────────────────────

fsmExtensionsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/quick-notes",
    responses: {
      200: { description: "Quick note presets", content: json(z.any()) },
    },
  }),
  async (c) => {
    const presets = await query<Record<string, unknown>>(
      "SELECT * FROM quick_note_presets ORDER BY sort_order ASC, created_at ASC",
    );
    return c.json({ presets }, 200);
  },
);

fsmExtensionsApp.openapi(
  createRoute({
    method: "post",
    path: "/api/quick-notes",
    request: {
      body: {
        content: json(
          z.object({
            label: z.string().trim().min(1).max(60),
            content: z.string().trim().min(1).max(500),
            category: z.string().trim().max(40).optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Preset created", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const { label, content, category } = c.req.valid("json");
    const maxOrder = await get<{ m: number }>("SELECT COALESCE(MAX(sort_order), 0) AS m FROM quick_note_presets");
    const preset = await get<Record<string, unknown>>(
      "INSERT INTO quick_note_presets (label, content, category, sort_order) VALUES (?, ?, ?, ?) RETURNING *",
      [label, content, category || "diagnostic", (maxOrder?.m || 0) + 1],
    );
    return c.json(preset!, 201);
  },
);

fsmExtensionsApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/quick-notes/{id}",
    request: { params: IdParam },
    responses: {
      200: { description: "Preset deleted", content: json(z.object({ ok: z.boolean() })) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const { id } = c.req.valid("param");
    await run("DELETE FROM quick_note_presets WHERE id = ?", [id]);
    return c.json({ ok: true }, 200);
  },
);

// ── Automatic Timesheets & Job Costing ─────────────────────────────

fsmExtensionsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/timesheets",
    request: {
      query: z.object({
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        technician_id: z.string().uuid().optional(),
      }),
    },
    responses: {
      200: { description: "Timesheets and job-costing metrics", content: json(z.any()) },
    },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const today = new Date().toISOString().split("T")[0];
    const start = q.start || today;
    const end = q.end || today;

    let where = "WHERE j.scheduled_date >= ? AND j.scheduled_date <= ?";
    const params: unknown[] = [start, end];
    if (q.technician_id) {
      where += " AND j.technician_id = ?";
      params.push(q.technician_id);
    }

    const jobs = await query<{
      id: string;
      identifier: string;
      scheduled_date: string;
      scheduled_time: string;
      status: string;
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
    }>(
      `SELECT j.id, j.identifier, j.scheduled_date, j.scheduled_time, j.status, j.duration, j.price,
         j.technician_id, t.name as technician_name, t.color as technician_color,
         c.name as customer_name, st.name as service_type_name,
         COALESCE(j.en_route_at, '') as en_route_at,
         COALESCE(j.started_at, '') as started_at,
         COALESCE(j.completed_at, '') as completed_at,
         COALESCE(j.drive_minutes, 0) as drive_minutes,
         COALESCE((SELECT SUM(jm.quantity * jm.unit_cost) FROM job_materials jm WHERE jm.job_id = j.id), 0) as parts_cost
       FROM jobs j
       LEFT JOIN technicians t ON j.technician_id = t.id
       LEFT JOIN customers c ON j.customer_id = c.id
       LEFT JOIN service_types st ON j.service_type_id = st.id
       ${where}
       ORDER BY j.scheduled_date DESC, j.scheduled_time ASC`,
      params,
    );

    const byTech = new Map<
      string,
      {
        technician_id: string | null;
        technician_name: string;
        technician_color: string;
        jobs_count: number;
        completed_count: number;
        drive_minutes: number;
        wrench_minutes: number;
        parts_cost: number;
        revenue: number;
      }
    >();

    const entries = jobs.map((j) => {
      const actualDrive = diffMinutesIso(j.en_route_at, j.started_at);
      const actualWrench = diffMinutesIso(j.started_at, j.completed_at);
      const driveMins = actualDrive ?? (j.en_route_at ? j.drive_minutes || 0 : j.drive_minutes || 0);
      const wrenchMins = actualWrench ?? (j.status === "completed" ? j.duration : 0);
      const margin = Number(j.price || 0) - Number(j.parts_cost || 0);

      const techKey = j.technician_id || "unassigned";
      const existing = byTech.get(techKey) || {
        technician_id: j.technician_id,
        technician_name: j.technician_name || "Unassigned",
        technician_color: j.technician_color || "#64748b",
        jobs_count: 0,
        completed_count: 0,
        drive_minutes: 0,
        wrench_minutes: 0,
        parts_cost: 0,
        revenue: 0,
      };
      existing.jobs_count += 1;
      if (j.status === "completed") existing.completed_count += 1;
      existing.drive_minutes += driveMins;
      existing.wrench_minutes += wrenchMins;
      existing.parts_cost += Number(j.parts_cost || 0);
      existing.revenue += Number(j.price || 0);
      byTech.set(techKey, existing);

      return {
        ...j,
        actual_drive_minutes: actualDrive,
        actual_wrench_minutes: actualWrench,
        tracked_drive_minutes: driveMins,
        tracked_wrench_minutes: wrenchMins,
        gross_margin: margin,
      };
    });

    const summary = Array.from(byTech.values()).map((row) => ({
      ...row,
      total_minutes: row.drive_minutes + row.wrench_minutes,
      wrench_ratio:
        row.drive_minutes + row.wrench_minutes > 0
          ? Math.round((row.wrench_minutes / (row.drive_minutes + row.wrench_minutes)) * 100)
          : 0,
      gross_margin: row.revenue - row.parts_cost,
    }));

    const allowCosts = await canViewWholesaleCosts(c);
    return c.json(
      {
        start,
        end,
        entries: allowCosts ? entries : entries.map((e) => ({ ...e, parts_cost: null, gross_margin: null })),
        summary: allowCosts ? summary : summary.map((s) => ({ ...s, parts_cost: null, gross_margin: null })),
      },
      200,
    );
  },
);

async function ensureTimesheetApprovalSchema(): Promise<void> {
  await run(`
    CREATE TABLE IF NOT EXISTS timesheet_approvals (
      id TEXT PRIMARY KEY NOT NULL,
      technician_id TEXT NOT NULL,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('approved','rejected')) DEFAULT 'approved',
      hourly_rate_cents INTEGER,
      notes TEXT NOT NULL DEFAULT '',
      approved_by_user_id TEXT,
      approved_by_username TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(technician_id, period_start, period_end)
    )
  `);
}

fsmExtensionsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/timesheets/approvals",
    request: {
      query: z.object({
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        technician_id: z.string().uuid().optional(),
      }),
    },
    responses: {
      200: { description: "Timesheet approval & pay records", content: json(z.any()) },
      403: { description: "Forbidden", content: json(z.object({ error: z.string(), code: z.string().optional() })) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "action.timesheets.approve_pay");
    if (errorResponse) return errorResponse as never;
    await ensureTimesheetApprovalSchema();
    const q = c.req.valid("query");
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.start) {
      where.push("period_start >= ?");
      params.push(q.start);
    }
    if (q.end) {
      where.push("period_end <= ?");
      params.push(q.end);
    }
    if (q.technician_id) {
      where.push("technician_id = ?");
      params.push(q.technician_id);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const approvals = await query<Record<string, unknown>>(
      `SELECT * FROM timesheet_approvals ${whereSql} ORDER BY period_start DESC, updated_at DESC LIMIT 200`,
      params,
    );
    return c.json({ approvals }, 200);
  },
);

fsmExtensionsApp.openapi(
  createRoute({
    method: "post",
    path: "/api/timesheets/approve",
    request: {
      body: {
        content: json(
          z.object({
            technician_id: z.string().uuid(),
            period_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            period_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            status: z.enum(["approved", "rejected"]).default("approved"),
            hourly_rate_cents: z.number().int().min(0).max(500000).nullable().optional(),
            notes: z.string().max(500).optional().default(""),
          }),
        ),
      },
    },
    responses: {
      200: { description: "Timesheet approval saved", content: json(z.any()) },
      403: { description: "Forbidden", content: json(z.object({ error: z.string(), code: z.string().optional() })) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.timesheets.approve_pay");
    if (errorResponse) return errorResponse as never;
    await ensureTimesheetApprovalSchema();
    const b = c.req.valid("json");
    const id = randomUUID();
    await run(
      `INSERT INTO timesheet_approvals (
         id, technician_id, period_start, period_end, status, hourly_rate_cents, notes, approved_by_user_id, approved_by_username
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(technician_id, period_start, period_end) DO UPDATE SET
         status = excluded.status,
         hourly_rate_cents = COALESCE(excluded.hourly_rate_cents, timesheet_approvals.hourly_rate_cents),
         notes = excluded.notes,
         approved_by_user_id = excluded.approved_by_user_id,
         approved_by_username = excluded.approved_by_username,
         updated_at = datetime('now')`,
      [
        id,
        b.technician_id,
        b.period_start,
        b.period_end,
        b.status,
        b.hourly_rate_cents ?? null,
        (b.notes || "").trim(),
        session?.userId ?? null,
        session?.username ?? "admin",
      ],
    );
    const saved = await get<Record<string, unknown>>(
      "SELECT * FROM timesheet_approvals WHERE technician_id = ? AND period_start = ? AND period_end = ?",
      [b.technician_id, b.period_start, b.period_end],
    );
    return c.json({ ok: true, approval: saved }, 200);
  },
);

// ── Barcode / QR Scan Lookup ───────────────────────────────────────

fsmExtensionsApp.openapi(
  createRoute({
    method: "get",
    path: "/api/lookup/scan",
    request: {
      query: z.object({
        code: z.string().trim().min(1).max(200),
      }),
    },
    responses: {
      200: { description: "Matching serialized assets and inventory SKUs", content: json(z.any()) },
    },
  }),
  async (c) => {
    const { code } = c.req.valid("query");
    const like = `%${code}%`;

    const assets = await query<Record<string, unknown>>(
      `SELECT a.*, s.name AS site_name, s.address AS site_address, c.name AS customer_name
       FROM assets a
       JOIN sites s ON s.id = a.site_id
       JOIN customers c ON c.id = a.customer_id
       WHERE lower(a.serial_number) = lower(?) OR a.serial_number LIKE ? OR a.model LIKE ? OR a.name LIKE ?
       ORDER BY CASE WHEN lower(a.serial_number) = lower(?) THEN 0 ELSE 1 END, a.name ASC
       LIMIT 10`,
      [code, like, like, like, code],
    );

    const materials = await query<Record<string, unknown>>(
      `SELECT * FROM materials
       WHERE lower(COALESCE(part_code, '')) = lower(?)
          OR lower(COALESCE(sku, '')) = lower(?)
          OR lower(COALESCE(part_number, '')) = lower(?)
          OR COALESCE(part_code, '') LIKE ?
          OR COALESCE(sku, '') LIKE ?
          OR COALESCE(part_number, '') LIKE ?
          OR name LIKE ?
       ORDER BY CASE
         WHEN lower(COALESCE(part_code, '')) = lower(?) THEN 0
         WHEN lower(COALESCE(sku, '')) = lower(?) THEN 1
         WHEN lower(COALESCE(part_number, '')) = lower(?) THEN 2
         ELSE 3
       END, name ASC
       LIMIT 10`,
      [code, code, code, like, like, like, like, code, code, code],
    );

    const boxRows = await query<Record<string, unknown>>(
      `SELECT pb.*, j.identifier AS job_identifier, c.name AS customer_name, t.name AS technician_name
       FROM parts_boxes pb
       LEFT JOIN jobs j ON j.id = pb.job_id
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN technicians t ON t.id = COALESCE(pb.technician_id, j.technician_id)
       WHERE lower(pb.identifier) = lower(?) OR pb.identifier LIKE ? OR pb.title LIKE ?
       ORDER BY CASE WHEN lower(pb.identifier) = lower(?) THEN 0 ELSE 1 END, pb.created_at DESC
       LIMIT 10`,
      [code, like, like, code],
    );

    const partsBoxes = [];
    for (const box of boxRows) {
      const boxItems = await query<Record<string, unknown>>(
        `SELECT pbi.*, COALESCE(m.unit, 'ea') AS unit
         FROM parts_box_items pbi
         LEFT JOIN materials m ON m.id = pbi.material_id
         WHERE pbi.box_id = ?
         ORDER BY pbi.rowid ASC`,
        [box.id],
      );
      partsBoxes.push({ ...box, items: boxItems });
    }

    const partUnits = await query<Record<string, unknown>>(
      `SELECT pu.*,
         m.name AS material_name,
         m.unit AS material_unit,
         l.name AS location_name,
         pb.identifier AS box_identifier,
         j.identifier AS job_identifier,
         c.name AS customer_name,
         po.identifier AS purchase_order_identifier
       FROM part_units pu
       JOIN materials m ON m.id = pu.material_id
       LEFT JOIN locations l ON l.id = pu.location_id
       LEFT JOIN parts_boxes pb ON pb.id = pu.current_box_id
       LEFT JOIN jobs j ON j.id = pu.job_id
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN purchase_orders po ON po.id = pu.purchase_order_id
       WHERE lower(pu.unit_code) = lower(?)
          OR lower(pu.part_number) = lower(?)
          OR lower(pu.distributor_invoice_number) = lower(?)
          OR lower(pu.rma_number) = lower(?)
          OR pu.unit_code LIKE ?
          OR pu.part_number LIKE ?
          OR pu.distributor_invoice_number LIKE ?
          OR m.name LIKE ?
       ORDER BY CASE
         WHEN lower(pu.unit_code) = lower(?) THEN 0
         WHEN lower(pu.distributor_invoice_number) = lower(?) THEN 1
         WHEN lower(pu.part_number) = lower(?) THEN 2
         ELSE 3
       END, pu.unit_code ASC
       LIMIT 15`,
      [code, code, code, code, like, like, like, like, code, code, code],
    );

    const allowCosts = await canViewWholesaleCosts(c);
    return c.json(
      {
        code,
        assets,
        materials: redactWholesaleFields(materials, allowCosts),
        parts_boxes: partsBoxes,
        part_units: redactWholesaleFields(partUnits, allowCosts),
      },
      200,
    );
  },
);
