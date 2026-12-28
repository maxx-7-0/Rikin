import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { OpenAPIHono, createRoute, z } from "../app-factory.js";
import { get, getRawDatabase, run } from "../db.js";
import { isValidMobileVersionString } from "../../shared/mobile-version.js";
import { checkPermission, getSessionFromContext } from "../middleware/permissions.js";
import { getWorkspaceSettings } from "../fsm-auth-webhooks.js";
import { resolveRequestPublicOrigin } from "./reviews.js";

const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const DEFAULT_MOBILE_APK_PATH = "/data/mobile/rikin-locked.apk";
const MAX_APK_BYTES = 150 * 1024 * 1024; // 150 MB

export interface MobileSettingsRow {
  id: number;
  native_version: string;
  min_supported_version: string;
  original_filename: string;
  file_size_bytes: number;
  uploaded_at: string | null;
}

export const mobileApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

let mobileSchemaDbRef: unknown = null;

export function resolveMobileApkPath(): string {
  const configured = (process.env.MOBILE_APK_PATH || "").trim();
  if (!configured) return DEFAULT_MOBILE_APK_PATH;
  return resolve(process.cwd(), configured);
}

export async function ensureMobileSchema(): Promise<void> {
  const db = getRawDatabase();
  if (mobileSchemaDbRef === db) return;

  await run(`
    CREATE TABLE IF NOT EXISTS mobile_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      native_version TEXT NOT NULL DEFAULT '',
      min_supported_version TEXT NOT NULL DEFAULT '',
      original_filename TEXT NOT NULL DEFAULT '',
      file_size_bytes INTEGER NOT NULL DEFAULT 0,
      uploaded_at TEXT
    )
  `);
  await run("INSERT OR IGNORE INTO mobile_settings (id) VALUES (1)");
  mobileSchemaDbRef = db;
}

async function getMobileSettingsRow(): Promise<MobileSettingsRow> {
  await ensureMobileSchema();
  const row = await get<MobileSettingsRow>("SELECT * FROM mobile_settings WHERE id = 1");
  if (row) return row;
  await run("INSERT OR IGNORE INTO mobile_settings (id) VALUES (1)");
  return (await get<MobileSettingsRow>("SELECT * FROM mobile_settings WHERE id = 1"))!;
}

async function buildAppVersionPayload(publicOrigin: string) {
  const row = await getMobileSettingsRow();
  const apkPath = resolveMobileApkPath();

  let apkAvailable = false;
  let diskSize = 0;
  let diskMtimeIso: string | null = null;

  try {
    if (existsSync(apkPath)) {
      const st = statSync(apkPath);
      if (st.isFile() && st.size > 0) {
        apkAvailable = true;
        diskSize = st.size;
        diskMtimeIso = st.mtime.toISOString();
      }
    }
  } catch {
    apkAvailable = false;
  }

  const ws = await getWorkspaceSettings();

  return {
    nativeVersion: apkAvailable ? (row.native_version || "1.0.0") : null,
    minSupportedVersion: apkAvailable ? (row.min_supported_version || "1.0.0") : null,
    apkAvailable,
    originalFilename: apkAvailable ? (row.original_filename || "rikin-field.apk") : null,
    fileSizeBytes: apkAvailable ? (diskSize || Number(row.file_size_bytes || 0)) : 0,
    updatedAt: apkAvailable ? (row.uploaded_at || diskMtimeIso) : null,
    downloadPath: "/api/mobile/app.apk",
    publicOrigin,
    fieldPhotoCompressionEnabled: ws.field_photo_compression_enabled !== false,
    fieldGpsTrackingMode: ws.field_gps_tracking_mode || "clocked_in_only",
  };
}

function hasZipMagicBytes(buf: Buffer): boolean {
  return buf.byteLength >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function sanitizeOriginalFilename(rawName: string): string {
  const base = basename((rawName || "rikin-field.apk").trim()).replace(/[^\w.\-() ]+/g, "_");
  return base.slice(0, 140) || "rikin-field.apk";
}

// ── Public Version Endpoint ──────────────────────────────────────────

mobileApp.openapi(
  createRoute({
    method: "get",
    path: "/api/public/app-version",
    responses: {
      200: { description: "Android APK availability and version metadata", content: json(z.any()) },
    },
  }),
  async (c) => {
    const payload = await buildAppVersionPayload(resolveRequestPublicOrigin(c));
    return c.json(payload, 200);
  },
);

// ── Admin Mobile Settings Read / Upload / Delete ─────────────────────

mobileApp.openapi(
  createRoute({
    method: "get",
    path: "/api/settings/mobile",
    responses: {
      200: { description: "Admin mobile APK configuration & metadata", content: json(z.any()) },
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

    const payload = await buildAppVersionPayload(resolveRequestPublicOrigin(c));
    return c.json(payload, 200);
  },
);

mobileApp.post("/api/settings/mobile/apk", async (c) => {
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse;

  await ensureMobileSchema();

  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ error: "Expected multipart/form-data payload containing an apk file." }, 400);
  }

  const apkEntry = formData.get("apk");
  if (!apkEntry || typeof apkEntry === "string" || typeof apkEntry.arrayBuffer !== "function") {
    return c.json({ error: "Missing required 'apk' file upload." }, 400);
  }

  const rawName = (apkEntry.name || "").trim();
  if (!rawName.toLowerCase().endsWith(".apk")) {
    return c.json({ error: "Uploaded file must have a .apk extension." }, 400);
  }

  if (apkEntry.size <= 0) {
    return c.json({ error: "Uploaded APK file is empty." }, 400);
  }
  if (apkEntry.size > MAX_APK_BYTES) {
    return c.json({ error: "Uploaded APK exceeds the maximum 150 MB size limit." }, 413);
  }

  const nativeRaw = formData.get("nativeVersion");
  const minRaw = formData.get("minSupportedVersion");
  const nativeVersion = typeof nativeRaw === "string" && nativeRaw.trim() ? nativeRaw.trim() : "1.0.0";
  const minSupportedVersion = typeof minRaw === "string" && minRaw.trim() ? minRaw.trim() : "1.0.0";

  if (!isValidMobileVersionString(nativeVersion) || !isValidMobileVersionString(minSupportedVersion)) {
    return c.json({ error: "Version numbers must be valid semantic versions (e.g. 1.0.0)." }, 400);
  }

  const arrayBuffer = await apkEntry.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (buffer.byteLength <= 0) {
    return c.json({ error: "Uploaded APK file is empty." }, 400);
  }
  if (buffer.byteLength > MAX_APK_BYTES) {
    return c.json({ error: "Uploaded APK exceeds the maximum 150 MB size limit." }, 413);
  }
  if (!hasZipMagicBytes(buffer)) {
    return c.json({ error: "Invalid APK file: ZIP archive signature (PK\\x03\\x04) not found." }, 400);
  }

  const targetPath = resolveMobileApkPath();
  const targetDir = dirname(targetPath);
  mkdirSync(targetDir, { recursive: true });

  const tmpPath = join(targetDir, `.rikin-apk-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, buffer);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    return c.json(
      { error: `Failed to save APK to storage: ${err instanceof Error ? err.message : "Disk write error"}` },
      500,
    );
  }

  const safeFilename = sanitizeOriginalFilename(rawName);
  const nowIso = new Date().toISOString();

  await run(
    `UPDATE mobile_settings
     SET native_version = ?,
         min_supported_version = ?,
         original_filename = ?,
         file_size_bytes = ?,
         uploaded_at = ?
     WHERE id = 1`,
    [nativeVersion, minSupportedVersion, safeFilename, buffer.byteLength, nowIso],
  );

  const payload = await buildAppVersionPayload(resolveRequestPublicOrigin(c));
  return c.json(payload, 200);
});

mobileApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/settings/mobile/apk",
    responses: {
      200: { description: "APK deleted and metadata cleared", content: json(z.any()) },
      401: { description: "Unauthorized", content: json(ErrorSchema) },
      403: { description: "Forbidden", content: json(ErrorSchema) },
      500: { description: "Filesystem error", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    await ensureMobileSchema();
    const apkPath = resolveMobileApkPath();
    try {
      if (existsSync(apkPath)) {
        unlinkSync(apkPath);
      }
    } catch (err) {
      return c.json(
        { error: `Failed to remove APK file: ${err instanceof Error ? err.message : "Filesystem error"}` },
        500,
      );
    }

    await run(
      `UPDATE mobile_settings
       SET native_version = '',
           min_supported_version = '',
           original_filename = '',
           file_size_bytes = 0,
           uploaded_at = NULL
       WHERE id = 1`,
    );

    const payload = await buildAppVersionPayload(resolveRequestPublicOrigin(c));
    return c.json({ ok: true, ...payload }, 200);
  },
);

// ── Authenticated APK Binary Download ────────────────────────────────

mobileApp.get("/api/mobile/app.apk", async (c) => {
  const session = await getSessionFromContext(c);
  if (!session) {
    return c.json({ error: "Authentication required. Please sign in.", code: "AUTH_REQUIRED" }, 401);
  }

  const apkPath = resolveMobileApkPath();
  if (!existsSync(apkPath)) {
    return c.json({ error: "Android APK not provisioned for this workspace" }, 404);
  }

  let size = 0;
  try {
    const st = statSync(apkPath);
    if (!st.isFile() || st.size <= 0) {
      return c.json({ error: "Android APK not provisioned for this workspace" }, 404);
    }
    size = st.size;
  } catch {
    return c.json({ error: "Android APK not provisioned for this workspace" }, 404);
  }

  const nodeStream = createReadStream(apkPath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

  return new Response(webStream, {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Disposition": 'attachment; filename="rikin-field.apk"',
      "Content-Length": String(size),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});
