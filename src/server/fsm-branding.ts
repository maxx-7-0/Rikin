import { createHash } from "node:crypto";
import path from "node:path";
import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { get, run } from "./db.js";
import { ensureSuiteMigrations, getWorkspaceSettings } from "./fsm-auth-webhooks.js";
import { checkPermission } from "./middleware/permissions.js";

export const BRAND_ASSET_SLOTS = [
  "logo_light",
  "logo_dark",
  "favicon",
  "app_icon_180",
  "app_icon_192",
  "app_icon_512",
] as const;

export type BrandAssetSlot = (typeof BRAND_ASSET_SLOTS)[number];
export type EditableBrandSlot = "logo_light" | "logo_dark" | "favicon";

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB binary limit
const MAX_SVG_BYTES = 512 * 1024; // 512 KB for inline SVG XML

const ErrorSchema = z.object({ error: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const ALLOWED_MIME_TYPES = new Set(["image/png", "image/svg+xml", "image/webp"]);

function stripDataUrlPrefix(raw: string): { declaredMime: string | null; base64: string } {
  const trimmed = raw.trim();
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;[a-z0-9=._-]+)*;base64,(.+)$/is.exec(trimmed);
  if (match) {
    return {
      declaredMime: match[1].toLowerCase(),
      base64: match[2].replace(/\s+/g, ""),
    };
  }
  return {
    declaredMime: null,
    base64: trimmed.replace(/\s+/g, ""),
  };
}

function isPngMagic(buf: Buffer): boolean {
  if (buf.length < 24) return false;
  return (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function isWebpMagic(buf: Buffer): boolean {
  if (buf.length < 16) return false;
  return (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

function parsePngDimensions(buf: Buffer): { width: number | null; height: number | null } {
  if (!isPngMagic(buf)) return { width: null, height: null };
  // IHDR chunk starts at byte 8 (4 len + 4 'IHDR' + 4 width + 4 height)
  if (buf.subarray(12, 16).toString("ascii") !== "IHDR") return { width: null, height: null };
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return {
    width: Number.isFinite(width) && width > 0 ? width : null,
    height: Number.isFinite(height) && height > 0 ? height : null,
  };
}

/**
 * Strict server-side SVG sanitizer.
 * Rejects XXE/entity declarations and strips executable tags, event handlers,
 * external resource references, and unsafe URI schemes.
 */
export function sanitizeSvgMarkup(rawUtf8: string): { ok: true; cleanSvg: string; buffer: Buffer } | { ok: false; error: string } {
  const normalized = rawUtf8.replace(/^\uFEFF/, "").trim();
  if (!normalized || Buffer.byteLength(normalized, "utf8") > MAX_SVG_BYTES) {
    return { ok: false, error: "SVG file exceeds the 512 KB limit or is empty." };
  }
  if (/<!ENTITY/i.test(normalized) || /<!DOCTYPE[^>]*\[/i.test(normalized)) {
    return { ok: false, error: "SVG XML entity declarations are not permitted." };
  }
  if (!/(?:^<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(normalized)) {
    return { ok: false, error: "File does not appear to be a valid SVG image." };
  }

  let clean = normalized
    // Remove dangerous container elements and their inner payloads
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\/?>/gi, "")
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, "")
    .replace(/<iframe\b[^>]*\/?>/gi, "")
    .replace(/<object\b[\s\S]*?<\/object>/gi, "")
    .replace(/<embed\b[^>]*\/?>/gi, "")
    .replace(/<meta\b[^>]*\/?>/gi, "")
    .replace(/<link\b[^>]*\/?>/gi, "")
    // Strip inline DOM event handlers (onload=, onclick=, etc.)
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    // Strip dangerous URI schemes in href/xlink:href/src/action/formaction
    .replace(
      /\s+(?:xlink:)?(?:href|src|action|formaction)\s*=\s*(?:"\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|webp|jpeg))|https?:|\/\/)[^"]*"|'\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|webp|jpeg))|https?:|\/\/)[^']*')/gi,
      "",
    )
    // Strip dangerous url(...) or @import inside inline <style> blocks or style attributes
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/expression\s*\([^)]*\)/gi, "")
    .replace(/url\(\s*(['"]?)(?:javascript:|vbscript:|https?:|\/\/|data:(?!image\/(?:png|webp|jpeg)))[\s\S]*?\1\s*\)/gi, "none");

  if (!/<svg[\s>]/i.test(clean) || !/<\/svg>/i.test(clean)) {
    return { ok: false, error: "SVG structure was rejected during sanitization." };
  }

  const buffer = Buffer.from(clean, "utf8");
  return { ok: true, cleanSvg: clean, buffer };
}

function validateImagePayload(params: {
  mimeType: string;
  dataBase64: string;
  filename?: string;
}):
  | {
      ok: true;
      mimeType: "image/png" | "image/svg+xml" | "image/webp";
      cleanBase64: string;
      byteSize: number;
      versionHash: string;
      width: number | null;
      height: number | null;
      filename: string;
    }
  | { ok: false; error: string } {
  const { declaredMime, base64 } = stripDataUrlPrefix(params.dataBase64);
  const requestedMime = (params.mimeType || declaredMime || "").toLowerCase().trim();
  if (!ALLOWED_MIME_TYPES.has(requestedMime)) {
    return { ok: false, error: "Only PNG, SVG, and WebP images are supported." };
  }
  if (declaredMime && declaredMime !== requestedMime) {
    return { ok: false, error: "Uploaded image MIME type does not match its content header." };
  }
  if (!base64 || !/^[A-Za-z0-9+/=]+$/.test(base64)) {
    return { ok: false, error: "Invalid base64 image payload." };
  }

  const decoded = Buffer.from(base64, "base64");
  if (decoded.length === 0 || decoded.length > MAX_UPLOAD_BYTES) {
    return { ok: false, error: "Uploaded image must be between 1 byte and 2 MB." };
  }

  let finalBuf: Buffer = decoded;
  let width: number | null = null;
  let height: number | null = null;

  if (requestedMime === "image/png") {
    if (!isPngMagic(decoded)) {
      return { ok: false, error: "File signature does not match a valid PNG image." };
    }
    const dims = parsePngDimensions(decoded);
    width = dims.width;
    height = dims.height;
  } else if (requestedMime === "image/webp") {
    if (!isWebpMagic(decoded)) {
      return { ok: false, error: "File signature does not match a valid WebP image." };
    }
  } else if (requestedMime === "image/svg+xml") {
    const svgCheck = sanitizeSvgMarkup(decoded.toString("utf8"));
    if (!svgCheck.ok) {
      return { ok: false, error: svgCheck.error };
    }
    finalBuf = svgCheck.buffer;
  }

  const versionHash = createHash("sha256").update(finalBuf).digest("hex").slice(0, 12);
  const safeName = path
    .basename((params.filename || "brand-asset").trim())
    .replace(/[^\w.\-() ]+/g, "_")
    .slice(0, 120);

  return {
    ok: true,
    mimeType: requestedMime as "image/png" | "image/svg+xml" | "image/webp",
    cleanBase64: finalBuf.toString("base64"),
    byteSize: finalBuf.length,
    versionHash,
    width,
    height,
    filename: safeName || "brand-asset",
  };
}

async function upsertBrandAsset(params: {
  slot: BrandAssetSlot;
  mimeType: string;
  filename: string;
  cleanBase64: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  versionHash: string;
}): Promise<void> {
  await run(
    `INSERT INTO workspace_brand_assets (slot, mime_type, filename, data_base64, byte_size, width, height, version_hash, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(slot) DO UPDATE SET
       mime_type = excluded.mime_type,
       filename = excluded.filename,
       data_base64 = excluded.data_base64,
       byte_size = excluded.byte_size,
       width = excluded.width,
       height = excluded.height,
       version_hash = excluded.version_hash,
       updated_at = datetime('now')`,
    [
      params.slot,
      params.mimeType,
      params.filename,
      params.cleanBase64,
      params.byteSize,
      params.width,
      params.height,
      params.versionHash,
    ],
  );
}

function buildPublicBrandingPayload(ws: Awaited<ReturnType<typeof getWorkspaceSettings>>) {
  return {
    company_name: ws.company_name,
    company_tagline: ws.company_tagline,
    support_phone: ws.support_phone,
    support_email: ws.support_email,
    brand_accent_color: ws.brand_accent_color,
    browser_title_suffix: ws.browser_title_suffix,
    logo_light_url: ws.logo_light_url,
    logo_dark_url: ws.logo_dark_url,
    favicon_url: ws.favicon_url,
    app_icon_180_url: ws.app_icon_180_url,
    app_icon_192_url: ws.app_icon_192_url,
    app_icon_512_url: ws.app_icon_512_url,
  };
}

export const fsmBrandingApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

// 1. Public read-only branding metadata (safe for Login screen & Customer Portal)
fsmBrandingApp.openapi(
  createRoute({
    method: "get",
    path: "/api/branding/public",
    responses: {
      200: { description: "Public company branding metadata", content: json(z.any()) },
    },
  }),
  async (c) => {
    await ensureSuiteMigrations();
    const ws = await getWorkspaceSettings();
    return c.json(buildPublicBrandingPayload(ws), 200);
  },
);

// 2. Public binary asset serving with nosniff + sandbox CSP for uploaded SVGs
fsmBrandingApp.get("/api/branding/assets/:slot", async (c) => {
  await ensureSuiteMigrations();
  const slot = (c.req.param("slot") || "").trim();
  if (!(BRAND_ASSET_SLOTS as readonly string[]).includes(slot)) {
    return c.json({ error: "Unknown branding asset slot." }, 404);
  }
  const row = await get<{
    mime_type: string;
    data_base64: string;
    version_hash: string;
  }>("SELECT mime_type, data_base64, version_hash FROM workspace_brand_assets WHERE slot = ?", [slot]);
  if (!row) {
    return c.json({ error: "Branding asset not configured." }, 404);
  }
  const bytes = Buffer.from(row.data_base64, "base64");
  const hasVersion = Boolean(c.req.query("v"));
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": row.mime_type,
      "Content-Length": String(bytes.length),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "Cache-Control": hasVersion ? "public, max-age=31536000, immutable" : "public, max-age=60",
      ETag: `"${row.version_hash}"`,
    },
  });
});

// 3. Dynamic PWA Web App Manifest using active company name, accent color & uploaded icons
fsmBrandingApp.get("/api/branding/manifest.webmanifest", async (c) => {
  await ensureSuiteMigrations();
  const ws = await getWorkspaceSettings();
  const cleanName = (ws.company_name || "OpenFieldService").trim();
  const shortName = cleanName.slice(0, 12).trim() || "FieldSvc";
  const icons =
    ws.app_icon_192_url && ws.app_icon_512_url
      ? [
          {
            src: ws.app_icon_192_url,
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: ws.app_icon_512_url,
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
        ]
      : [
          {
            src: "/pwa-192x192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/pwa-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/pwa-maskable-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ];

  const manifest = {
    id: "/",
    name: cleanName,
    short_name: shortName,
    description: ws.company_tagline || "Offline-first field service dispatch, route optimization, and mobile technician execution.",
    start_url: "/field",
    scope: "/",
    display: "standalone",
    orientation: "any",
    theme_color: ws.brand_accent_color || "#2563eb",
    background_color: "#f8fafc",
    categories: ["business", "productivity"],
    icons,
  };

  return new Response(JSON.stringify(manifest, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/manifest+json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
});

// 4. Admin-protected brand asset upload (Admin Role + Step-Up PIN required)
const UploadBrandAssetSchema = z.object({
  slot: z.enum(["logo_light", "logo_dark", "favicon"]),
  filename: z.string().trim().max(160).optional(),
  mime_type: z.enum(["image/png", "image/svg+xml", "image/webp"]),
  data_base64: z.string().min(8).max(3_200_000),
  icon_180_base64: z.string().min(8).max(600_000).optional(),
  icon_192_base64: z.string().min(8).max(600_000).optional(),
  icon_512_base64: z.string().min(8).max(1_200_000).optional(),
});

fsmBrandingApp.openapi(
  createRoute({
    method: "post",
    path: "/api/admin/branding/asset",
    request: { body: { content: json(UploadBrandAssetSchema) } },
    responses: {
      200: { description: "Branding asset saved", content: json(z.any()) },
      400: { description: "Invalid image upload", content: json(ErrorSchema) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
      403: { description: "Admin + Step-Up PIN required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureSuiteMigrations();
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const body = c.req.valid("json");
    const primary = validateImagePayload({
      mimeType: body.mime_type,
      dataBase64: body.data_base64,
      filename: body.filename,
    });
    if (!primary.ok) {
      return c.json({ error: primary.error }, 400);
    }

    await upsertBrandAsset({
      slot: body.slot,
      mimeType: primary.mimeType,
      filename: primary.filename,
      cleanBase64: primary.cleanBase64,
      byteSize: primary.byteSize,
      width: primary.width,
      height: primary.height,
      versionHash: primary.versionHash,
    });

    if (body.slot === "favicon") {
      const companions: Array<{ slot: BrandAssetSlot; b64?: string }> = [
        { slot: "app_icon_180", b64: body.icon_180_base64 },
        { slot: "app_icon_192", b64: body.icon_192_base64 },
        { slot: "app_icon_512", b64: body.icon_512_base64 },
      ];
      for (const comp of companions) {
        if (!comp.b64) continue;
        const checked = validateImagePayload({
          mimeType: "image/png",
          dataBase64: comp.b64,
          filename: `${comp.slot}.png`,
        });
        if (!checked.ok) {
          return c.json({ error: `Generated ${comp.slot} PNG invalid: ${checked.error}` }, 400);
        }
        await upsertBrandAsset({
          slot: comp.slot,
          mimeType: checked.mimeType,
          filename: checked.filename,
          cleanBase64: checked.cleanBase64,
          byteSize: checked.byteSize,
          width: checked.width,
          height: checked.height,
          versionHash: checked.versionHash,
        });
      }
    }

    const ws = await getWorkspaceSettings();
    return c.json({ workspace: ws, public: buildPublicBrandingPayload(ws) }, 200);
  },
);

// 5. Admin-protected brand asset deletion (Admin Role + Step-Up PIN required)
fsmBrandingApp.openapi(
  createRoute({
    method: "delete",
    path: "/api/admin/branding/asset/{slot}",
    request: {
      params: z.object({ slot: z.enum(["logo_light", "logo_dark", "favicon"]) }),
    },
    responses: {
      200: { description: "Branding asset removed", content: json(z.any()) },
      401: { description: "Authentication required", content: json(ErrorSchema) },
      403: { description: "Admin + Step-Up PIN required", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureSuiteMigrations();
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;

    const { slot } = c.req.valid("param");
    if (slot === "favicon") {
      await run(
        "DELETE FROM workspace_brand_assets WHERE slot IN ('favicon', 'app_icon_180', 'app_icon_192', 'app_icon_512')",
      );
    } else {
      await run("DELETE FROM workspace_brand_assets WHERE slot = ?", [slot]);
    }

    const ws = await getWorkspaceSettings();
    return c.json({ workspace: ws, public: buildPublicBrandingPayload(ws) }, 200);
  },
);
