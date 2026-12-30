import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { OpenAPIHono, createRoute, z } from "./app-factory.js";
import { get, query, run } from "./db.js";
import type { Context } from "hono";
import { emitWebhookEvent } from "./fsm-auth-webhooks.js";
import { mintPartUnits, recordPartUnitEvent, syncLocationAndMaterialStock } from "./fsm-part-units.js";
import { canViewWholesaleCosts, checkPermission, getActorAttribution, redactWholesaleFields } from "./middleware/permissions.js";
import {
  applyIncomingPricingToMaterial,
  ensureInventoryPricingSchema,
  resolveMaterialPricingOnCreate,
} from "./lib/inventory-pricing.js";
import {
  assignTagIdsToEntity,
  buildAiCustomizationPromptContext,
  validateAndPrepareEntityCustomFields,
} from "./fsm-customization.js";

async function resolveActorFromContext(c: Context): Promise<{ actorName: string; actorRole: string }> {
  const actor = await getActorAttribution(c);
  return {
    actorName: actor.username,
    actorRole: actor.actorRole,
  };
}
import { ensurePartsBoxesSchema, nextBoxIdentifier } from "./fsm-parts-boxes.js";
import {
  ensureAiSchema,
  getAiPublicSettings,
  runStructuredExtraction,
  saveAiSettings,
  testAiProviderConnection,
} from "./lib/ai-provider.js";
import {
  INVOICE_JSON_SCHEMA,
  INVOICE_ZOD_SCHEMA,
  decodeValidatedDocument,
  prepareDocumentForExtraction,
  type ParsedInvoicePayload,
} from "./lib/doc-reader.js";
import { extractRapidIntakeDocument } from "./lib/rapid-intake-extractor.js";
import { resolveBridgeCustomFields } from "./routes/bridge.js";

export function resolveAttachmentsDir(): string {
  const uploadsEnv = (process.env.UPLOADS_DIR || "").trim();
  if (uploadsEnv) {
    return path.resolve(process.cwd(), uploadsEnv, "attachments");
  }
  return path.resolve(process.cwd(), ".data", "attachments");
}

const ErrorSchema = z.object({ error: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const MIME_EXT: Record<string, string> = {
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
};

function sanitizeFilename(raw: string | undefined, mimeType: string): string {
  const fallbackExt = MIME_EXT[mimeType] || ".bin";
  const base = path.basename((raw || "").trim() || `document${fallbackExt}`);
  const cleaned = base.replace(/[^\w.\-() ]+/g, "_").slice(0, 120);
  return cleaned || `document${fallbackExt}`;
}

function resolveAttachmentPath(storageKey: string): string {
  const dir = resolveAttachmentsDir();
  const safeKey = path.basename(storageKey);
  const fullPath = path.resolve(dir, safeKey);
  if (!fullPath.startsWith(dir + path.sep)) {
    throw new Error("Invalid attachment path.");
  }
  return fullPath;
}

export interface StoredAttachment {
  id: string;
  record_type: string;
  record_id: string;
  filename: string;
  mime_type: string;
  byte_size: number;
  url: string;
  created_at: string;
}

export async function saveAttachmentRecord(params: {
  recordType: string;
  recordId?: string;
  filename?: string;
  mimeType: string;
  rawBuffer: Buffer;
  uploadedBy?: string;
}): Promise<StoredAttachment> {
  await ensureAiSchema();
  await mkdir(resolveAttachmentsDir(), { recursive: true });
  const id = randomUUID();
  const safeName = sanitizeFilename(params.filename, params.mimeType);
  const ext = MIME_EXT[params.mimeType] || path.extname(safeName) || ".bin";
  const storageKey = `${id}${ext}`;
  const fullPath = resolveAttachmentPath(storageKey);
  await writeFile(fullPath, params.rawBuffer);

  await run(
    `INSERT INTO document_attachments (id, record_type, record_id, filename, mime_type, byte_size, storage_key, uploaded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      params.recordType || "unlinked",
      params.recordId || "",
      safeName,
      params.mimeType,
      params.rawBuffer.length,
      storageKey,
      params.uploadedBy || "Staff",
    ],
  );
  const row = await get<{ created_at: string }>("SELECT created_at FROM document_attachments WHERE id = ?", [id]);
  return {
    id,
    record_type: params.recordType || "unlinked",
    record_id: params.recordId || "",
    filename: safeName,
    mime_type: params.mimeType,
    byte_size: params.rawBuffer.length,
    url: `/api/attachments/${id}`,
    created_at: row?.created_at || new Date().toISOString(),
  };
}

export async function linkAttachmentToRecord(
  attachmentId: string | null | undefined,
  recordType: string,
  recordId: string,
): Promise<void> {
  if (!attachmentId) return;
  await ensureAiSchema();
  await run("UPDATE document_attachments SET record_type = ?, record_id = ? WHERE id = ?", [
    recordType,
    recordId,
    attachmentId,
  ]);
}

function normalizePhoneDigits(raw: string | null | undefined): string {
  return String(raw || "").replace(/\D/g, "");
}

export async function findBestCustomerMatchByContact(params: {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
}): Promise<Record<string, unknown> | null> {
  const digits = normalizePhoneDigits(params.phone);
  let matched: Record<string, unknown> | undefined;

  if (digits.length >= 7) {
    matched = await get<Record<string, unknown>>(
      `SELECT * FROM customers
       WHERE replace(replace(replace(replace(replace(phone, '-', ''), ' ', ''), '(', ''), ')', ''), '+', '') LIKE ?
       ORDER BY updated_at DESC LIMIT 1`,
      [`%${digits.slice(-10)}%`],
    );
  }
  if (!matched && params.address?.trim() && params.address.trim().length >= 6) {
    const streetToken = params.address.split(",")[0]?.trim() || params.address.trim();
    if (streetToken.length >= 5) {
      matched = await get<Record<string, unknown>>(
        "SELECT * FROM customers WHERE lower(address) = lower(?) OR address LIKE ? ORDER BY updated_at DESC LIMIT 1",
        [streetToken, `%${streetToken}%`],
      );
    }
  }
  if (!matched && params.email?.trim()) {
    matched = await get<Record<string, unknown>>(
      "SELECT * FROM customers WHERE lower(email) = lower(?) LIMIT 1",
      [params.email.trim()],
    );
  }
  if (!matched && params.name?.trim() && params.name.trim().length >= 3) {
    matched = await get<Record<string, unknown>>(
      "SELECT * FROM customers WHERE lower(name) = lower(?) OR name LIKE ? ORDER BY updated_at DESC LIMIT 1",
      [params.name.trim(), `%${params.name.trim()}%`],
    );
  }

  if (!matched) return null;

  const assets = await query<Record<string, unknown>>(
    `SELECT a.id, a.name, a.serial_number, a.manufacturer, a.model, a.status, s.name AS site_name, s.address AS site_address
     FROM assets a LEFT JOIN sites s ON s.id = a.site_id
     WHERE a.customer_id = ? AND a.status != 'retired' ORDER BY a.name ASC LIMIT 8`,
    [matched.id],
  );
  const recentJobs = await query<Record<string, unknown>>(
    `SELECT id, identifier, status, scheduled_date, price, notes
     FROM jobs WHERE customer_id = ? ORDER BY scheduled_date DESC LIMIT 3`,
    [matched.id],
  );
  return { ...matched, assets, recent_jobs: recentJobs };
}

export async function parseAndAttachDispatchDocument(params: {
  fileName?: string;
  mimeType: string;
  dataBase64: string;
  actorName: string;
}) {
  const decoded = decodeValidatedDocument({
    mimeType: params.mimeType,
    dataBase64: params.dataBase64,
  });
  const filename = sanitizeFilename(params.fileName, decoded.mimeType);
  const attachment = await saveAttachmentRecord({
    recordType: "dispatch_sheet",
    recordId: "",
    filename,
    mimeType: decoded.mimeType,
    rawBuffer: decoded.rawBuffer,
    uploadedBy: params.actorName,
  });

  const prepared = await prepareDocumentForExtraction({
    mimeType: params.mimeType,
    dataBase64: params.dataBase64,
  });

  const customPromptCtx = await buildAiCustomizationPromptContext("job");
  const customBlock = customPromptCtx.promptInstructions ? `\n\n${customPromptCtx.promptInstructions}` : "";

  const userPrompt = prepared.kind === "text"
    ? [
        "Extract Rapid Call Intake dispatch, customer, and equipment fields from this document text.",
        "Return ONLY JSON matching the strict schema. Include every object and field, using null or \"\" for any field not explicitly stated.",
        customBlock,
        "",
        "DOCUMENT TEXT:",
        prepared.extractedText,
      ]
        .filter(Boolean)
        .join("\n")
    : `Extract Rapid Call Intake dispatch, customer, and equipment fields (customer name/phone/email/service address, dispatch/warranty number, work order source, brand, product/appliance type, model, serial number, install date, scheduled date YYYY-MM-DD, scheduled time window, service type, issue description, and notes) from this attached PDF or screenshot. Include every object and field, using null or "" for missing values.${customBlock}`;

  const aiResult = await extractRapidIntakeDocument({
    filename,
    userPrompt,
    imagePayload: prepared.kind === "vision" ? prepared.imagePayload : undefined,
    hasVisionOnlyDocument: prepared.kind === "vision",
    attachmentId: attachment.id,
    username: params.actorName,
  });

  if (aiResult.status !== "success" || !aiResult.data) {
    return {
      ai_status: aiResult.status,
      error: aiResult.error || "Unable to extract dispatch fields.",
      provider_mode: aiResult.providerMode,
      model_used: aiResult.modelUsed,
      duration_ms: aiResult.durationMs,
      attachment,
      extracted: null,
      legacy_extracted: null,
      structured: null,
      matched_customer: null,
      matched_service_type_id: null,
    };
  }

  const { structured: ext, nested } = aiResult.data;
  const matchedCustomer = await findBestCustomerMatchByContact({
    name: ext.customer_name,
    phone: ext.phone,
    email: ext.email,
    address: ext.service_address,
  });

  let matchedServiceTypeId: string | null = null;
  const serviceTypes = await query<{ id: string; name: string }>("SELECT id, name FROM service_types");
  const hintCorpus = `${ext.service_type || ""} ${ext.product || ""} ${ext.issue_description || ""}`.toLowerCase();
  if (hintCorpus.trim()) {
    const exactNameMatch = ext.service_type
      ? serviceTypes.find((st) => st.name.trim().toLowerCase() === ext.service_type.trim().toLowerCase())
      : undefined;
    const emergencyHit = /no heat|no cool|flood|leak|spark|smoke|urgent|emergency/i.test(hintCorpus);
    const maintHit = /tune[- ]?up|maintenance|pm|filter|annual/i.test(hintCorpus);
    const installHit = /install|replace|new unit/i.test(hintCorpus);
    const inspectHit = /inspect|diagnostic|estimate|quote/i.test(hintCorpus);
    const repairHit = /repair|service call|not working|broken|won'?t|no power|error code/i.test(hintCorpus);
    const matchByKeyword =
      exactNameMatch ||
      serviceTypes.find((st) => emergencyHit && /emergency/i.test(st.name)) ||
      serviceTypes.find((st) => maintHit && /maint/i.test(st.name)) ||
      serviceTypes.find((st) => installHit && /install/i.test(st.name)) ||
      serviceTypes.find((st) => inspectHit && /inspect|diag/i.test(st.name)) ||
      serviceTypes.find((st) => repairHit && /repair|service/i.test(st.name));
    matchedServiceTypeId = matchByKeyword?.id ?? null;
  }

  // Auto-map Warranty #, Brand / Manufacturer, Dispatch Source, and Product into active Job Custom Fields
  const mappedCustom = await resolveBridgeCustomFields({
    dispatchNumber: ext.dispatch_warranty_number || "",
    brand: ext.brand || undefined,
    profileName: ext.work_order_source || undefined,
    product: ext.product || undefined,
  });

  // Sync normalized Brand & Product back into structured + nested payloads for clean UI pre-fill
  if (mappedCustom.normalizedBrand) {
    ext.brand = mappedCustom.normalizedBrand;
    nested.unit.manufacturer = mappedCustom.normalizedBrand;
    nested.equipment.manufacturer = mappedCustom.normalizedBrand;
    nested.equipment.brand = mappedCustom.normalizedBrand;
  }
  if (mappedCustom.normalizedApplianceType) {
    ext.product = mappedCustom.normalizedApplianceType;
    ext.equipment_type = mappedCustom.normalizedApplianceType;
    nested.unit.product = mappedCustom.normalizedApplianceType;
    nested.equipment.product = mappedCustom.normalizedApplianceType;
    nested.dispatch.service_type_hint = nested.dispatch.service_type_hint || mappedCustom.normalizedApplianceType;
  }
  if (mappedCustom.normalizedBrand || mappedCustom.normalizedApplianceType) {
    const derivedUnitName = [nested.unit.manufacturer, nested.unit.product].filter(Boolean).join(" ").trim();
    if (derivedUnitName) {
      nested.unit.name = derivedUnitName;
      nested.equipment.name = derivedUnitName;
    }
  }

  // Strictly filter AI-suggested custom fields and Admin tags against active definitions,
  // with explicit Warranty #, Brand, Dispatch Source, and Product mappings taking precedence.
  const validFieldKeys = new Set(customPromptCtx.customFields.map((f) => f.field_key));
  const suggestedCustomFields: Record<string, unknown> = {};
  if (ext.suggested_custom_fields && typeof ext.suggested_custom_fields === "object") {
    for (const [k, v] of Object.entries(ext.suggested_custom_fields)) {
      if (validFieldKeys.has(k) && v !== null && v !== undefined && v !== "") {
        suggestedCustomFields[k] = v;
      }
    }
  }
  for (const [k, v] of Object.entries(mappedCustom.values)) {
    if (v !== null && v !== undefined && v !== "") {
      suggestedCustomFields[k] = v;
    }
  }

  const activeTagByLower = new Map(customPromptCtx.tags.map((t) => [t.name.toLowerCase(), t]));
  const matchedTags = (ext.suggested_tags || [])
    .map((name) => activeTagByLower.get(String(name || "").trim().toLowerCase()))
    .filter((t): t is NonNullable<typeof t> => Boolean(t));
  const uniqueMatchedTags = Array.from(new Map(matchedTags.map((t) => [t.id, t])).values());

  return {
    ai_status: "parsed" as const,
    provider_mode: aiResult.providerMode,
    model_used: aiResult.modelUsed,
    duration_ms: aiResult.durationMs,
    attachment,
    // Always return the guaranteed nested object (customer, unit, equipment, dispatch) as `extracted`
    extracted: nested,
    legacy_extracted: nested,
    structured: ext,
    suggested_custom_fields: suggestedCustomFields,
    suggested_tags: uniqueMatchedTags.map((t) => ({ id: t.id, name: t.name, color: t.color })),
    matched_customer: matchedCustomer,
    matched_service_type_id: matchedServiceTypeId,
  };
}

export const fsmAiIngestionApp = new OpenAPIHono({
  defaultHook: (result, c) => {
    if (!result.success) {
      return c.json({ error: result.error.issues.map((i) => i.message).join("; ") }, 400);
    }
  },
});

// ── 1. Admin AI Provider Settings & Ingestion Logs ───────────────────

fsmAiIngestionApp.openapi(
  createRoute({
    method: "get",
    path: "/api/settings/ai",
    responses: { 200: { description: "AI document parser settings (admin)", content: json(z.any()) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const settings = await getAiPublicSettings();
    return c.json(settings, 200);
  },
);

fsmAiIngestionApp.openapi(
  createRoute({
    method: "put",
    path: "/api/settings/ai",
    request: {
      body: {
        content: json(
          z.object({
            enabled: z.boolean().optional(),
            routing_mode: z.enum(["managed_gateway", "byok"]).optional(),
            managed_gateway_url: z.string().max(400).optional(),
            managed_virtual_api_key: z.string().max(500).optional(),
            clear_managed_virtual_api_key: z.boolean().optional(),
            managed_monthly_budget_usd: z.number().min(0).max(100000).optional(),
            managed_fallback_model: z.string().max(160).optional(),
            pii_redaction_enabled: z.boolean().optional(),
            provider_mode: z.enum(["openai_compat", "ollama", "cli"]).optional(),
            base_url: z.string().max(400).optional(),
            api_key: z.string().max(500).optional(),
            clear_api_key: z.boolean().optional(),
            model: z.string().max(160).optional(),
            cli_command: z.string().max(400).optional(),
            timeout_sec: z.number().int().min(5).max(180).optional(),
            reset_fields: z
              .array(z.enum(["ai_provider_mode", "ai_base_url", "ai_model", "ai_cli_command"]))
              .max(4)
              .optional(),
          }),
        ),
      },
    },
    responses: {
      200: { description: "AI settings saved", content: json(z.any()) },
      400: { description: "Invalid AI settings", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const body = c.req.valid("json");
    try {
      const updated = await saveAiSettings(body);
      return c.json(updated, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  },
);

fsmAiIngestionApp.openapi(
  createRoute({
    method: "post",
    path: "/api/ai/test",
    request: {
      body: {
        content: json(
          z
            .object({
              routing_mode: z.enum(["managed_gateway", "byok"]).optional(),
              managed_gateway_url: z.string().max(400).optional(),
              managed_virtual_api_key: z.string().max(500).optional(),
              clear_managed_virtual_api_key: z.boolean().optional(),
              managed_monthly_budget_usd: z.number().min(0).max(100000).optional(),
              managed_fallback_model: z.string().max(160).optional(),
              pii_redaction_enabled: z.boolean().optional(),
              provider_mode: z.enum(["openai_compat", "ollama", "cli"]).optional(),
              base_url: z.string().max(400).optional(),
              api_key: z.string().max(500).optional(),
              clear_api_key: z.boolean().optional(),
              model: z.string().max(160).optional(),
              cli_command: z.string().max(400).optional(),
              timeout_sec: z.number().int().min(5).max(180).optional(),
            })
            .optional(),
        ),
      },
    },
    responses: {
      200: {
        description: "AI provider connection test result",
        content: json(
          z.object({
            ok: z.boolean(),
            provider_mode: z.string(),
            model_used: z.string(),
            duration_ms: z.number(),
            sample: z.object({ status: z.string(), echo: z.string() }).optional(),
            error: z.string().optional(),
          }),
        ),
      },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    const draft = c.req.valid("json");
    const result = await testAiProviderConnection(draft, session?.username || "admin");
    return c.json(
      {
        ok: result.ok,
        provider_mode: result.provider_mode,
        model_used: result.model_used,
        duration_ms: result.duration_ms,
        ...(result.sample !== undefined ? { sample: result.sample } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
      },
      200,
    );
  },
);

fsmAiIngestionApp.openapi(
  createRoute({
    method: "get",
    path: "/api/ai/logs",
    responses: { 200: { description: "AI ingestion audit logs", content: json(z.any()) } },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, "tab.settings", {
      requireAdminRole: true,
      requireAdminStepUp: true,
    });
    if (errorResponse) return errorResponse as never;
    await ensureAiSchema();
    const logs = await query<Record<string, unknown>>(
      `SELECT l.*, a.filename AS attachment_filename, a.mime_type AS attachment_mime_type
       FROM ai_ingestion_logs l
       LEFT JOIN document_attachments a ON a.id = l.attachment_id
       ORDER BY l.created_at DESC, l.rowid DESC
       LIMIT 80`,
    );
    return c.json({ logs }, 200);
  },
);

// ── 2. Authenticated Raw File Attachments Vault ──────────────────────

fsmAiIngestionApp.openapi(
  createRoute({
    method: "post",
    path: "/api/attachments",
    request: {
      body: {
        content: json(
          z.object({
            file_name: z.string().max(255).optional(),
            mime_type: z.enum(["application/pdf", "image/png", "image/jpeg", "image/webp"]),
            data_base64: z.string().min(8).max(22000000),
            record_type: z.string().max(40).optional(),
            record_id: z.string().max(120).optional(),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Attachment saved", content: json(z.any()) },
      400: { description: "Invalid file payload", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const b = c.req.valid("json");
    const actor = await resolveActorFromContext(c);
    try {
      const decoded = decodeValidatedDocument({
        mimeType: b.mime_type,
        dataBase64: b.data_base64,
      });
      const attachment = await saveAttachmentRecord({
        recordType: b.record_type || "manual_upload",
        recordId: b.record_id || "",
        filename: b.file_name,
        mimeType: decoded.mimeType,
        rawBuffer: decoded.rawBuffer,
        uploadedBy: actor.actorName,
      });
      return c.json({ attachment }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  },
);

fsmAiIngestionApp.openapi(
  createRoute({
    method: "get",
    path: "/api/attachments/{id}",
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: {
      200: { description: "Attachment binary stream" },
      404: { description: "Not found", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    await ensureAiSchema();
    const { id } = c.req.valid("param");
    const row = await get<{
      id: string;
      filename: string;
      mime_type: string;
      storage_key: string;
    }>("SELECT id, filename, mime_type, storage_key FROM document_attachments WHERE id = ?", [id]);
    if (!row) return c.json({ error: "Attachment not found" }, 404);
    try {
      const fullPath = resolveAttachmentPath(row.storage_key);
      const data = await readFile(fullPath);
      const safeName = row.filename.replace(/["\r\n]/g, "_");
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          "Content-Type": row.mime_type || "application/octet-stream",
          "Content-Disposition": `inline; filename="${safeName}"`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, max-age=3600",
        },
      });
    } catch {
      return c.json({ error: "Attachment file is missing on disk." }, 404);
    }
  },
);

// ── 3. Distributor Invoice PDF/Image Parsing + Atomic P-xxxx Intake ──

const UploadParseDocSchema = z.object({
  file_name: z.string().max(255).optional(),
  mime_type: z.enum(["application/pdf", "image/png", "image/jpeg", "image/webp"]),
  data_base64: z.string().min(8).max(22000000),
});

fsmAiIngestionApp.openapi(
  createRoute({
    method: "post",
    path: "/api/ai/parse-invoice",
    request: { body: { content: json(UploadParseDocSchema) } },
    responses: {
      200: { description: "Non-blocking invoice parse result + saved attachment", content: json(z.any()) },
      400: { description: "Invalid file payload", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["tab.ai_import", "action.inventory.receive_mint"]);
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");
    const actor = await resolveActorFromContext(c);

    let decoded: ReturnType<typeof decodeValidatedDocument>;
    try {
      decoded = decodeValidatedDocument({ mimeType: b.mime_type, dataBase64: b.data_base64 });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }

    const filename = sanitizeFilename(b.file_name, decoded.mimeType);
    const attachment = await saveAttachmentRecord({
      recordType: "invoice_draft",
      recordId: "",
      filename,
      mimeType: decoded.mimeType,
      rawBuffer: decoded.rawBuffer,
      uploadedBy: actor.actorName,
    });

    const prepared = await prepareDocumentForExtraction({
      mimeType: b.mime_type,
      dataBase64: b.data_base64,
    });

    const invCustomCtx = await buildAiCustomizationPromptContext("inventory");
    const invCustomBlock = invCustomCtx.promptInstructions ? `\n\n${invCustomCtx.promptInstructions}` : "";

    const userPrompt = prepared.kind === "text"
      ? [
          "Extract distributor invoice header fields and every part line item from this distributor invoice.",
          "For each line item, extract both wholesale unit_cost (Net / Unit Price / Your Cost) AND list_price (Manufacturer List / MSRP / Retail List column) whenever present; keep list_price null if no List/MSRP column is shown.",
          "Return ONLY valid JSON matching the schema. Use null for missing scalar values.",
          invCustomBlock,
          "",
          "INVOICE TEXT:",
          prepared.extractedText,
        ]
          .filter(Boolean)
          .join("\n")
      : `Extract distributor invoice details (distributor_name, distributor_invoice_number, po_reference, invoice_date YYYY-MM-DD, tax_amount, shipping_amount, and line_items with mpn, description, quantity, unit_cost, list_price [manufacturer List/MSRP column distinct from wholesale unit_cost], extended_cost) from this attached invoice image/PDF. Use null when unknown.${invCustomBlock}`;

    const aiResult = await runStructuredExtraction<ParsedInvoicePayload>({
      docType: "invoice",
      filename,
      systemPrompt:
        "You are an HVAC/plumbing/electrical parts distributor invoice parser. Extract exact Manufacturer Part Numbers (MPN / part #), quantities, wholesale unit costs, per-line manufacturer List Price (MSRP) when printed on the invoice, invoice numbers, and distributor names. Never confuse wholesale unit_cost with list_price, and never invent part numbers, dollar amounts, or tags outside the allowed list.",
      userPrompt,
      schemaName: "distributor_invoice_extraction",
      jsonSchema: INVOICE_JSON_SCHEMA,
      zodSchema: INVOICE_ZOD_SCHEMA,
      imagePayload: prepared.kind === "vision" ? prepared.imagePayload : undefined,
      hasVisionOnlyDocument: prepared.kind === "vision",
      attachmentId: attachment.id,
      username: actor.actorName,
    });

    if (aiResult.status !== "success" || !aiResult.data) {
      return c.json(
        {
          ai_status: aiResult.status,
          error: aiResult.error || "Unable to extract invoice details.",
          provider_mode: aiResult.providerMode,
          model_used: aiResult.modelUsed,
          duration_ms: aiResult.durationMs,
          attachment,
          extracted: null,
          line_matches: [],
          duplicate_invoice: null,
        },
        200,
      );
    }

    await ensureInventoryPricingSchema();
    const extracted = aiResult.data;
    const allMaterials = await query<{
      id: string;
      name: string;
      part_number: string;
      sku: string;
      supplier: string;
      unit: string;
      unit_cost: number;
      list_price: number | null;
      retail_price: number;
      pricing_mode: string | null;
      in_stock: number;
    }>("SELECT id, name, COALESCE(part_number,'') AS part_number, COALESCE(sku,'') AS sku, COALESCE(supplier,'') AS supplier, unit, unit_cost, list_price, COALESCE(retail_price, 0) AS retail_price, COALESCE(pricing_mode, 'msrp') AS pricing_mode, in_stock FROM materials");

    const lineMatches = extracted.line_items.map((item) => {
      const normMpn = item.mpn.trim().toLowerCase();
      const exact = allMaterials.find(
        (m) =>
          (normMpn && m.part_number.trim().toLowerCase() === normMpn) ||
          (normMpn && m.sku.trim().toLowerCase() === normMpn),
      );
      const fuzzy =
        !exact && normMpn.length >= 4
          ? allMaterials.find(
              (m) =>
                m.part_number.toLowerCase().includes(normMpn) ||
                normMpn.includes(m.part_number.toLowerCase()) ||
                (item.description && m.name.toLowerCase().includes(item.description.toLowerCase().slice(0, 12))),
            )
          : undefined;
      const match = exact || fuzzy || null;
      return {
        mpn: item.mpn,
        match_kind: exact ? ("exact_mpn" as const) : fuzzy ? ("fuzzy" as const) : ("new_mpn" as const),
        material_id: match?.id || null,
        matched_name: match?.name || null,
        matched_part_number: match?.part_number || match?.sku || null,
        matched_unit: match?.unit || "ea",
        matched_list_price: match?.list_price != null && Number(match.list_price) > 0 ? Number(match.list_price) : null,
        matched_retail_price: match ? Number(match.retail_price || 0) : 0,
        matched_pricing_mode: match?.pricing_mode || "msrp",
        current_stock: match ? Number(match.in_stock || 0) : 0,
      };
    });

    let duplicateInvoice: { count: number; unit_codes: string[]; po_identifiers: string[] } | null = null;
    if (extracted.distributor_invoice_number) {
      const invNum = extracted.distributor_invoice_number.trim();
      const dupUnits = await query<{ unit_code: string }>(
        "SELECT unit_code FROM part_units WHERE lower(distributor_invoice_number) = lower(?) ORDER BY unit_code ASC LIMIT 10",
        [invNum],
      );
      const dupPos = await query<{ identifier: string }>(
        "SELECT identifier FROM purchase_orders WHERE lower(vendor_invoice_number) = lower(?) LIMIT 5",
        [invNum],
      );
      if (dupUnits.length > 0 || dupPos.length > 0) {
        duplicateInvoice = {
          count: dupUnits.length + dupPos.length,
          unit_codes: dupUnits.map((u) => u.unit_code),
          po_identifiers: dupPos.map((p) => p.identifier),
        };
      }
    }

    const validInvFieldKeys = new Set(invCustomCtx.customFields.map((f) => f.field_key));
    const suggestedCustomFields: Record<string, unknown> = {};
    if (extracted.suggested_custom_fields && typeof extracted.suggested_custom_fields === "object") {
      for (const [k, v] of Object.entries(extracted.suggested_custom_fields)) {
        if (validInvFieldKeys.has(k) && v !== null && v !== undefined && v !== "") {
          suggestedCustomFields[k] = v;
        }
      }
    }
    const activeInvTagByLower = new Map(invCustomCtx.tags.map((t) => [t.name.toLowerCase(), t]));
    const matchedInvTags = Array.from(
      new Map(
        (extracted.suggested_tags || [])
          .map((name) => activeInvTagByLower.get(String(name || "").trim().toLowerCase()))
          .filter((t): t is NonNullable<typeof t> => Boolean(t))
          .map((t) => [t.id, t]),
      ).values(),
    );

    return c.json(
      {
        ai_status: "parsed",
        provider_mode: aiResult.providerMode,
        model_used: aiResult.modelUsed,
        duration_ms: aiResult.durationMs,
        attachment,
        extracted,
        suggested_custom_fields: suggestedCustomFields,
        suggested_tags: matchedInvTags.map((t) => ({ id: t.id, name: t.name, color: t.color })),
        line_matches: lineMatches,
        duplicate_invoice: duplicateInvoice,
      },
      200,
    );
  },
);

fsmAiIngestionApp.openapi(
  createRoute({
    method: "post",
    path: "/api/part-units/approve-invoice",
    request: {
      body: {
        content: json(
          z.object({
            distributor_name: z.string().trim().max(160).optional(),
            distributor_invoice_number: z.string().trim().max(120).optional(),
            po_reference: z.string().trim().max(120).optional(),
            invoice_date: z.string().trim().max(40).optional(),
            tax_amount: z.number().min(0).nullable().optional(),
            shipping_amount: z.number().min(0).nullable().optional(),
            destination_type: z.enum(["location", "existing_box", "new_box"]).default("location"),
            location_id: z.string().uuid().nullable().optional(),
            box_id: z.string().uuid().nullable().optional(),
            new_box_title: z.string().trim().max(160).optional(),
            new_box_job_id: z.string().uuid().nullable().optional(),
            new_box_technician_id: z.string().uuid().nullable().optional(),
            attachment_id: z.string().uuid().nullable().optional(),
            notes: z.string().trim().max(400).optional(),
            custom_fields: z.record(z.string(), z.any()).optional(),
            tag_ids: z.array(z.string().uuid()).max(50).optional(),
            items: z
              .array(
                z.object({
                  material_id: z.string().uuid().nullable().optional(),
                  mpn: z.string().trim().min(1).max(120),
                  description: z.string().trim().max(240).optional(),
                  unit: z.string().trim().max(24).optional(),
                  quantity: z.number().positive().max(500),
                  unit_cost: z.number().min(0).optional(),
                  list_price: z.number().min(0).nullable().optional(),
                  create_if_missing: z.boolean().optional(),
                }),
              )
              .min(1)
              .max(100),
          }),
        ),
      },
    },
    responses: {
      201: { description: "Invoice approved and serialized P-xxxx units minted", content: json(z.any()) },
      400: { description: "Validation error", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { session, errorResponse } = await checkPermission(c, "action.inventory.receive_mint");
    if (errorResponse) return errorResponse as never;
    await ensureAiSchema();
    await ensurePartsBoxesSchema();
    await ensureInventoryPricingSchema();

    const b = c.req.valid("json");
    const allowCosts = await canViewWholesaleCosts(c);
    const actor = await resolveActorFromContext(c);
    const canAssignTags = !session || session.effectivePermissions["action.tags.assign"] === true;
    const pendingTagIds = canAssignTags && Array.isArray(b.tag_ids) ? b.tag_ids : [];

    let warehouseLocId = b.location_id ?? null;
    if (!warehouseLocId) {
      const wh = await get<{ id: string }>(
        "SELECT id FROM locations WHERE type = 'warehouse' AND active = 1 ORDER BY created_at ASC LIMIT 1",
      );
      warehouseLocId = wh?.id ?? null;
    }

    let matchedPo: { id: string; identifier: string } | null = null;
    if (b.po_reference?.trim()) {
      const poRow = await get<{ id: string; identifier: string }>(
        "SELECT id, identifier FROM purchase_orders WHERE lower(identifier) = lower(?) LIMIT 1",
        [b.po_reference.trim()],
      );
      if (poRow) matchedPo = poRow;
    }

    let targetBox: { id: string; identifier: string; job_id: string | null } | null = null;
    if (b.destination_type === "existing_box" && b.box_id) {
      const existingBox = await get<{ id: string; identifier: string; job_id: string | null }>(
        "SELECT id, identifier, job_id FROM parts_boxes WHERE id = ?",
        [b.box_id],
      );
      if (!existingBox) return c.json({ error: "Selected Parts Box was not found." }, 400);
      targetBox = existingBox;
    } else if (b.destination_type === "new_box") {
      const boxIdent = await nextBoxIdentifier();
      const boxTitle =
        b.new_box_title?.trim() ||
        [b.distributor_name || "Parts", b.distributor_invoice_number ? `Inv #${b.distributor_invoice_number}` : ""]
          .filter(Boolean)
          .join(" · ");
      const createdBox = await get<{ id: string; identifier: string; job_id: string | null }>(
        `INSERT INTO parts_boxes (identifier, job_id, technician_id, source_location_id, title, notes, status, packed_by)
         VALUES (?, ?, ?, ?, ?, ?, 'packed', ?) RETURNING id, identifier, job_id`,
        [
          boxIdent,
          b.new_box_job_id ?? null,
          b.new_box_technician_id ?? null,
          warehouseLocId,
          boxTitle,
          b.notes || "",
          actor.actorName,
        ],
      );
      if (createdBox) targetBox = createdBox;
    }

    const noteParts = [
      b.po_reference && !matchedPo ? `Vendor Ref: ${b.po_reference}` : "",
      b.invoice_date ? `Inv Date: ${b.invoice_date}` : "",
      b.notes || "",
    ].filter(Boolean);
    const combinedNote = noteParts.join(" · ");

    const allMintedUnits: Array<Record<string, unknown>> = [];

    for (const line of b.items) {
      let materialId = line.material_id || null;
      const mpn = line.mpn.trim();
      if (!materialId && mpn) {
        const existingMat = await get<{ id: string }>(
          "SELECT id FROM materials WHERE lower(COALESCE(part_number,'')) = lower(?) OR lower(COALESCE(sku,'')) = lower(?) LIMIT 1",
          [mpn, mpn],
        );
        if (existingMat?.id) materialId = existingMat.id;
      }
      if (!materialId) {
        if (line.create_if_missing === false) {
          return c.json({ error: `MPN '${mpn}' does not match an existing catalog part.` }, 400);
        }
        const initialPricing = resolveMaterialPricingOnCreate({
          unitCost: allowCosts ? line.unit_cost : undefined,
          listPrice: line.list_price,
          allowCostWrite: allowCosts,
        });
        const createdMat = await get<{ id: string }>(
          `INSERT INTO materials (part_code, name, sku, part_number, supplier, reorder_point, unit, unit_cost, list_price, retail_price, markup_pct, pricing_mode, in_stock)
           VALUES ('', ?, ?, ?, ?, 2, ?, ?, ?, ?, ?, ?, 0) RETURNING id`,
          [
            line.description?.trim() || mpn,
            "",
            mpn,
            b.distributor_name?.trim() || "",
            line.unit?.trim() || "ea",
            initialPricing.unit_cost,
            initialPricing.list_price,
            initialPricing.retail_price,
            initialPricing.markup_pct,
            initialPricing.pricing_mode,
          ],
        );
        materialId = createdMat!.id;
      } else {
        await applyIncomingPricingToMaterial(materialId, {
          unitCost: allowCosts ? line.unit_cost : undefined,
          listPrice: line.list_price,
          distributorName: b.distributor_name,
          allowCostWrite: allowCosts,
        });
      }

      if (b.custom_fields && Object.keys(b.custom_fields).length > 0) {
        const curMat = await get<{ custom_fields?: string }>("SELECT custom_fields FROM materials WHERE id = ?", [materialId]);
        const cfCheck = await validateAndPrepareEntityCustomFields("inventory", b.custom_fields, {
          existingCustomFieldsJson: curMat?.custom_fields || "{}",
          entityId: materialId,
          pendingTagIds,
        });
        if (cfCheck.valid) {
          await run("UPDATE materials SET custom_fields = ? WHERE id = ?", [cfCheck.sanitizedJson, materialId]);
        }
      }
      if (pendingTagIds.length > 0) {
        await assignTagIdsToEntity("inventory", materialId, pendingTagIds, actor.actorName);
      }

      await syncLocationAndMaterialStock(materialId, warehouseLocId, line.quantity);
      const minted = await mintPartUnits({
        materialId,
        qty: line.quantity,
        distributorName: b.distributor_name,
        distributorInvoiceNumber: b.distributor_invoice_number,
        purchaseOrderId: matchedPo?.id ?? null,
        purchaseOrderIdentifier: matchedPo?.identifier ?? null,
        unitCost: allowCosts ? line.unit_cost : undefined,
        listPrice: line.list_price,
        locationId: warehouseLocId,
        actorName: actor.actorName,
        notes: combinedNote,
        attachmentId: b.attachment_id ?? null,
      });

      if (targetBox) {
        for (const u of minted) {
          await run(
            `INSERT INTO parts_box_items (
               box_id, material_id, part_unit_id, unit_code, part_code, part_name, part_number, supplier,
               distributor_invoice_number, qty_packed, qty_used, qty_unused, qty_returned, item_status
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'with_tech')`,
            [
              targetBox.id,
              materialId,
              u.id,
              u.unit_code,
              u.unit_code,
              u.material_name || line.description || mpn,
              u.part_number || mpn,
              b.distributor_name || "",
              b.distributor_invoice_number || "",
              u.quantity ?? 1,
            ],
          );
          await run(
            `UPDATE part_units
             SET status = 'with_tech', current_box_id = ?, job_id = ?, updated_at = datetime('now')
             WHERE id = ?`,
            [targetBox.id, targetBox.job_id ?? null, u.id],
          );
          await recordPartUnitEvent({
            partUnitId: String(u.id),
            eventType: "packed_in_box",
            actorName: actor.actorName,
            locationId: warehouseLocId,
            boxId: targetBox.id,
            jobId: targetBox.job_id ?? null,
            summary: `Packed into ${targetBox.identifier} during invoice intake`,
            details: b.distributor_invoice_number ? `Inv #${b.distributor_invoice_number}` : mpn,
          });
          u.status = "with_tech";
          u.current_box_id = targetBox.id;
          u.box_identifier = targetBox.identifier;
        }
      }

      allMintedUnits.push(...minted);
    }

    if (b.attachment_id) {
      await linkAttachmentToRecord(
        b.attachment_id,
        "part_unit_batch",
        b.distributor_invoice_number?.trim() || String(allMintedUnits[0]?.id || ""),
      );
      if (matchedPo?.id) {
        await run("UPDATE purchase_orders SET attachment_id = COALESCE(NULLIF(attachment_id,''), ?) WHERE id = ?", [
          b.attachment_id,
          matchedPo.id,
        ]);
      }
    }

    void emitWebhookEvent("part.received", {
      distributor_name: b.distributor_name || "",
      distributor_invoice_number: b.distributor_invoice_number || "",
      units_minted: allMintedUnits.length,
      unit_codes: allMintedUnits.map((u) => u.unit_code),
      box_identifier: targetBox?.identifier || null,
      attachment_id: b.attachment_id || null,
    });

    return c.json(
      {
        ok: true,
        units: redactWholesaleFields(allMintedUnits, allowCosts),
        box: targetBox,
        attachment_id: b.attachment_id ?? null,
      },
      201,
    );
  },
);

// ── 4. Dispatch PDF / Image Parsing Endpoint ─────────────────────────

fsmAiIngestionApp.openapi(
  createRoute({
    method: "post",
    path: "/api/ai/parse-dispatch",
    request: { body: { content: json(UploadParseDocSchema) } },
    responses: {
      200: { description: "Non-blocking dispatch parse result + saved attachment", content: json(z.any()) },
      400: { description: "Invalid file payload", content: json(ErrorSchema) },
    },
  }),
  async (c) => {
    const { errorResponse } = await checkPermission(c, ["tab.ai_import", "action.jobs.create_edit"]);
    if (errorResponse) return errorResponse as never;
    const b = c.req.valid("json");
    const actor = await resolveActorFromContext(c);

    try {
      const result = await parseAndAttachDispatchDocument({
        fileName: b.file_name,
        mimeType: b.mime_type,
        dataBase64: b.data_base64,
        actorName: actor.actorName,
      });
      return c.json(result, 200);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  },
);
