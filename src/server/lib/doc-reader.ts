import { extractImages, extractText, getDocumentProxy } from "unpdf";
import { z } from "../app-factory.js";
import type { ImagePayload } from "./ai-provider.js";

export const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024; // 15 MB

export const SUPPORTED_DOC_MIMES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

export interface PreparedDocument {
  mimeType: string;
  rawBuffer: Buffer;
  sizeBytes: number;
  kind: "text" | "vision";
  extractedText: string;
  pageCount: number;
  isScannedPdf: boolean;
  imagePayload?: ImagePayload;
}

export function decodeValidatedDocument(params: {
  mimeType: string;
  dataBase64: string;
}): { rawBuffer: Buffer; cleanBase64: string; mimeType: string } {
  if (!SUPPORTED_DOC_MIMES.has(params.mimeType)) {
    throw new Error("Unsupported file type. Upload a PDF, PNG, JPG, or WebP file.");
  }
  const cleanBase64 = params.dataBase64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  if (!cleanBase64 || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
    throw new Error("Uploaded file payload is not valid base64 data.");
  }
  const rawBuffer = Buffer.from(cleanBase64, "base64");
  if (rawBuffer.length === 0 || rawBuffer.length > MAX_DOCUMENT_BYTES) {
    throw new Error("Uploaded document must be non-empty and 15 MB or smaller.");
  }
  return { rawBuffer, cleanBase64, mimeType: params.mimeType };
}

export async function prepareDocumentForExtraction(params: {
  mimeType: string;
  dataBase64: string;
}): Promise<PreparedDocument> {
  const { rawBuffer, cleanBase64, mimeType } = decodeValidatedDocument(params);

  if (mimeType !== "application/pdf") {
    return {
      mimeType,
      rawBuffer,
      sizeBytes: rawBuffer.length,
      kind: "vision",
      extractedText: "",
      pageCount: 1,
      isScannedPdf: false,
      imagePayload: { mimeType, base64: cleanBase64 },
    };
  }

  let extractedText = "";
  let pageCount = 1;
  let embeddedImage: ImagePayload | undefined;

  try {
    const doc = await getDocumentProxy(new Uint8Array(rawBuffer));
    const textResult = await extractText(doc, { mergePages: true });
    pageCount = Number(textResult.totalPages || 1);
    extractedText = String(textResult.text || "").trim();

    if (extractedText.length < 50) {
      // Scanned PDF: try extracting painted image on page 1 cleanly without native canvas
      try {
        const imgs = await extractImages(doc, 1, { format: "png" });
        const best = imgs.sort((a, b) => b.width * b.height - a.width * a.height)[0];
        if (best?.data && best.data.length > 0) {
          embeddedImage = {
            mimeType: "image/png",
            base64: Buffer.from(best.data).toString("base64"),
          };
        }
      } catch {
        // Fallback below passes raw PDF payload to vision models that accept it
      }
    }
  } catch {
    // If PDF parsing itself fails on malformed header, fall back cleanly to vision / manual
  }

  if (extractedText.length >= 50) {
    return {
      mimeType,
      rawBuffer,
      sizeBytes: rawBuffer.length,
      kind: "text",
      extractedText: extractedText.slice(0, 28000),
      pageCount,
      isScannedPdf: false,
    };
  }

  return {
    mimeType,
    rawBuffer,
    sizeBytes: rawBuffer.length,
    kind: "vision",
    extractedText,
    pageCount,
    isScannedPdf: true,
    imagePayload: embeddedImage || { mimeType: "application/pdf", base64: cleanBase64 },
  };
}

// ── Coercion Helpers for 3B–9B SLM Output Tolerances ────────────────

function coerceNullableString(val: unknown): string | null {
  if (val == null) return null;
  const s = String(val).trim();
  if (!s || s.toLowerCase() === "null" || s.toLowerCase() === "n/a") return null;
  return s;
}

function coerceNullableNumber(val: unknown): number | null {
  if (val == null || val === "") return null;
  if (typeof val === "number") return Number.isFinite(val) ? Math.round(val * 100) / 100 : null;
  const cleaned = String(val).replace(/[$,\s]/g, "").trim();
  if (!cleaned || cleaned.toLowerCase() === "null") return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : null;
}

function coercePositiveQuantity(val: unknown): number {
  const num = coerceNullableNumber(val);
  if (num == null || num <= 0) return 1;
  return num;
}

function coerceIsoDateOrNull(val: unknown): string | null {
  const s = coerceNullableString(val);
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const parsed = Date.parse(s);
  if (Number.isNaN(parsed)) return s;
  return new Date(parsed).toISOString().split("T")[0];
}

// ── Shallow SLM-Friendly Invoice Extraction Schema ───────────────────

export const INVOICE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    distributor_name: { type: ["string", "null"] },
    distributor_invoice_number: { type: ["string", "null"] },
    po_reference: { type: ["string", "null"] },
    invoice_date: { type: ["string", "null"] },
    tax_amount: { type: ["number", "null"] },
    shipping_amount: { type: ["number", "null"] },
    suggested_custom_fields: { type: "object", additionalProperties: true },
    suggested_tags: { type: "array", items: { type: "string" } },
    line_items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          mpn: { type: "string" },
          description: { type: ["string", "null"] },
          quantity: { type: "number" },
          unit_cost: { type: ["number", "null"] },
          list_price: { type: ["number", "null"] },
          extended_cost: { type: ["number", "null"] },
        },
        required: ["mpn", "description", "quantity", "unit_cost", "list_price", "extended_cost"],
      },
    },
  },
  required: [
    "distributor_name",
    "distributor_invoice_number",
    "po_reference",
    "invoice_date",
    "tax_amount",
    "shipping_amount",
    "line_items",
  ],
};

const InvoiceLineItemZod = z.object({
  mpn: z.preprocess((v) => String(v ?? "").trim(), z.string()),
  description: z.preprocess(coerceNullableString, z.string().nullable()),
  quantity: z.preprocess(coercePositiveQuantity, z.number().positive()),
  unit_cost: z.preprocess(coerceNullableNumber, z.number().min(0).nullable()),
  list_price: z.preprocess(coerceNullableNumber, z.number().min(0).nullable()).optional().default(null),
  extended_cost: z.preprocess(coerceNullableNumber, z.number().min(0).nullable()),
});

export const INVOICE_ZOD_SCHEMA = z
  .object({
    distributor_name: z.preprocess(coerceNullableString, z.string().nullable()),
    distributor_invoice_number: z.preprocess(coerceNullableString, z.string().nullable()),
    po_reference: z.preprocess(coerceNullableString, z.string().nullable()),
    invoice_date: z.preprocess(coerceIsoDateOrNull, z.string().nullable()),
    tax_amount: z.preprocess(coerceNullableNumber, z.number().min(0).nullable()),
    shipping_amount: z.preprocess(coerceNullableNumber, z.number().min(0).nullable()),
    suggested_custom_fields: z
      .preprocess((v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {}), z.record(z.string(), z.any()))
      .optional()
      .default({}),
    suggested_tags: z
      .preprocess(
        (v) => (Array.isArray(v) ? v.map((x) => String(x || "").trim()).filter(Boolean) : []),
        z.array(z.string()),
      )
      .optional()
      .default([]),
    line_items: z.preprocess(
      (v) => (Array.isArray(v) ? v : []),
      z.array(InvoiceLineItemZod),
    ),
  })
  .transform((doc) => ({
    ...doc,
    line_items: doc.line_items
      .filter((li) => li.mpn.length > 0 || (li.description && li.description.length > 0))
      .map((li) => {
        const qty = li.quantity > 0 ? li.quantity : 1;
        let unitCost = li.unit_cost;
        let extCost = li.extended_cost;
        const listPrice = li.list_price != null && li.list_price > 0 ? li.list_price : null;
        if (unitCost == null && extCost != null && qty > 0) {
          unitCost = Math.round((extCost / qty) * 100) / 100;
        }
        if (extCost == null && unitCost != null) {
          extCost = Math.round(unitCost * qty * 100) / 100;
        }
        return {
          mpn: li.mpn || (li.description || "").slice(0, 40),
          description: li.description,
          quantity: qty,
          unit_cost: unitCost,
          list_price: listPrice,
          extended_cost: extCost,
        };
      }),
  }));

export type ParsedInvoicePayload = z.infer<typeof INVOICE_ZOD_SCHEMA>;

// ── Shallow SLM-Friendly Dispatch Extraction Schema ──────────────────

export const DISPATCH_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    customer_name: { type: ["string", "null"] },
    phone: { type: ["string", "null"] },
    email: { type: ["string", "null"] },
    service_address: { type: ["string", "null"] },
    dispatch_source: { type: ["string", "null"] },
    external_reference_id: { type: ["string", "null"] },
    scheduled_date: { type: ["string", "null"] },
    arrival_window: { type: ["string", "null"] },
    equipment_type: { type: ["string", "null"] },
    brand: { type: ["string", "null"] },
    model_number: { type: ["string", "null"] },
    serial_number: { type: ["string", "null"] },
    problem_description: { type: ["string", "null"] },
    suggested_custom_fields: { type: "object", additionalProperties: true },
    suggested_tags: { type: "array", items: { type: "string" } },
  },
  required: [
    "customer_name",
    "phone",
    "email",
    "service_address",
    "dispatch_source",
    "external_reference_id",
    "scheduled_date",
    "arrival_window",
    "equipment_type",
    "brand",
    "model_number",
    "serial_number",
    "problem_description",
  ],
};

export const DISPATCH_ZOD_SCHEMA = z.object({
  customer_name: z.preprocess(coerceNullableString, z.string().nullable()),
  phone: z.preprocess(coerceNullableString, z.string().nullable()),
  email: z.preprocess(coerceNullableString, z.string().nullable()),
  service_address: z.preprocess(coerceNullableString, z.string().nullable()),
  dispatch_source: z.preprocess(coerceNullableString, z.string().nullable()),
  external_reference_id: z.preprocess(coerceNullableString, z.string().nullable()),
  scheduled_date: z.preprocess(coerceIsoDateOrNull, z.string().nullable()),
  arrival_window: z.preprocess(coerceNullableString, z.string().nullable()),
  equipment_type: z.preprocess(coerceNullableString, z.string().nullable()),
  brand: z.preprocess(coerceNullableString, z.string().nullable()),
  model_number: z.preprocess(coerceNullableString, z.string().nullable()),
  serial_number: z.preprocess(coerceNullableString, z.string().nullable()),
  problem_description: z.preprocess(coerceNullableString, z.string().nullable()),
  suggested_custom_fields: z
    .preprocess((v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {}), z.record(z.string(), z.any()))
    .optional()
    .default({}),
  suggested_tags: z
    .preprocess(
      (v) => (Array.isArray(v) ? v.map((x) => String(x || "").trim()).filter(Boolean) : []),
      z.array(z.string()),
    )
    .optional()
    .default([]),
});

export type ParsedDispatchPayload = z.infer<typeof DISPATCH_ZOD_SCHEMA>;
