import { GoogleGenAI } from "@google/genai";
import { z } from "../app-factory.js";
import {
  extractAndParseJson,
  getAiResolvedConfig,
  logAiIngestionAttempt,
  runStructuredExtraction,
  type AiResolvedConfig,
  type ImagePayload,
} from "./ai-provider.js";

/**
 * Dedicated structured extraction schema, prompt, Gemini Interactions API runner,
 * and defensive normalizer exclusively for Rapid Call Intake PDF/screenshot uploads.
 *
 * Completely isolated from the Parts Inventory invoice uploader (/api/ai/parse-invoice).
 */

export const DEFAULT_RAPID_INTAKE_GEMINI_MODEL = "gemini-4-hydrogen";

const DEPRECATED_GEMINI_MODELS = new Set([
  "gemini-1.5-flash",
  "gemini-1.5-pro",
  "gemini-pro",
  "gemini-2.0-flash",
  "gemini-2.0-pro",
  "gemini-2.0-flash-thinking",
]);

export const RAPID_INTAKE_SYSTEM_INSTRUCTION = [
  "You are a field-service Rapid Call Intake document parser.",
  "Extract ONLY facts explicitly present in the uploaded PDF, work order, warranty dispatch sheet, or screenshot. Never invent phone numbers, serial numbers, addresses, or tags.",
  "Documents come from many different portals, warranties, and dispatch layouts. Map varied labels to the canonical schema fields:",
  '- Warranty / Dispatch Number ("dispatch_warranty_number"): map labels such as "Order Num #", "Order #", "Dispatch #", "WO#", "Work Order #", "Warranty #", "Claim #", "Reference #", "Job Ref", or "Service Request #".',
  '- Approval / Authorization Number ("approval_number"): map labels such as "Approval #", "Auth #", "Authorization #", "Pre-Auth #", or "PO #".',
  '- Work Order Source ("work_order_source"): map the portal, warranty administrator, or dispatch company name (e.g., "ServicePower", "ServiceBench", "Assurant", "AHS", "Choice Home Warranty", "LG", "Samsung").',
  '- Serial Number ("serial_number"): map labels such as "Serial Number", "Serial #", "S/N", "SN", "Ser #", or "Unit Serial".',
  '- Model Number ("model_number"): map labels such as "Model Number", "Model #", "Mod #", "M/N", or "Model".',
  '- Brand ("brand"): map "Brand", "Manufacturer", "Make", or "Mfg".',
  '- Product / Appliance Type ("product"): map "Product", "Product Type", "Appliance", "Appliance Type", "Equipment", "Equipment Type", or "Unit Type" (e.g., "Dryer", "Washer", "Refrigerator", "Dishwasher", "Oven / Range", "HVAC").',
  '- Install Date ("install_date"): map "Install Date", "Installation Date", "Purchase Date", or "DOP" formatted as YYYY-MM-DD when clearly stated.',
  '- Scheduled Date ("scheduled_date"): map "Scheduled Date", "Service Date", "Appt Date", or "Appointment Date" formatted as YYYY-MM-DD when clearly stated.',
  '- Scheduled Time Window ("scheduled_time_window"): map "Arrival Window", "Time Window", "Time Frame", "Appt Time", or "Scheduled Time" (e.g., "08:00-17:00" or "8:00 AM - 12:00 PM").',
  '- Service Type ("service_type"): map "Service Type", "Call Type", "Job Type", or "Work Type" (e.g., "Repair", "Diagnostic", "Maintenance", "Install").',
  '- Issue Description ("issue_description"): map "Observation Notes", "Description", "Complaint", "Symptom", "Problem Description", "Reported Issue", or "Failure Reason".',
  '- Extra Notes ("notes"): map any extra dispatch instructions, gate codes, special notes, or customer instructions not already in issue_description.',
  "Always include every property defined in the JSON schema. Use null or an empty string \"\" for any field that is absent rather than omitting keys or renaming objects.",
].join("\n");

/**
 * Strict JSON Schema for Rapid Call Intake extraction.
 * Every object defines non-empty properties so Gemini strict schema mode never falls back.
 */
export const RAPID_INTAKE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    customer: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: ["string", "null"], description: "Customer full name." },
        phone: { type: ["string", "null"], description: "Primary customer phone number." },
        email: { type: ["string", "null"], description: "Customer email address." },
        service_address: {
          type: ["string", "null"],
          description: "Full service address including street, city, state, and ZIP.",
        },
      },
      required: ["name", "phone", "email", "service_address"],
    },
    equipment: {
      type: "object",
      additionalProperties: false,
      properties: {
        brand: { type: ["string", "null"], description: "Equipment brand or manufacturer." },
        product: { type: ["string", "null"], description: "Product or appliance type (e.g. Dryer, Refrigerator)." },
        model_number: { type: ["string", "null"], description: "Equipment model number." },
        serial_number: { type: ["string", "null"], description: "Equipment serial number (S/N)." },
        install_date: { type: ["string", "null"], description: "Install or purchase date (YYYY-MM-DD if known)." },
      },
      required: ["brand", "product", "model_number", "serial_number", "install_date"],
    },
    dispatch: {
      type: "object",
      additionalProperties: false,
      properties: {
        dispatch_warranty_number: {
          type: ["string", "null"],
          description: "Dispatch #, Order Num #, WO#, Warranty #, or Claim #.",
        },
        approval_number: {
          type: ["string", "null"],
          description: "Approval #, Auth #, Authorization #, or Pre-Auth #.",
        },
        work_order_source: {
          type: ["string", "null"],
          description: "Dispatch source / warranty portal name (e.g. ServicePower).",
        },
        scheduled_date: { type: ["string", "null"], description: "Scheduled service date (YYYY-MM-DD)." },
        scheduled_time_window: {
          type: ["string", "null"],
          description: "Scheduled arrival time or window (e.g. 08:00-17:00).",
        },
        service_type: { type: ["string", "null"], description: "Requested service type or call type." },
        issue_description: {
          type: ["string", "null"],
          description: "Primary symptom, complaint, observation notes, or reported problem.",
        },
        notes: { type: ["string", "null"], description: "Additional instructions or special notes." },
      },
      required: [
        "dispatch_warranty_number",
        "approval_number",
        "work_order_source",
        "scheduled_date",
        "scheduled_time_window",
        "service_type",
        "issue_description",
        "notes",
      ],
    },
    suggested_custom_fields: {
      type: "array",
      description: "Optional active workspace custom field values clearly stated in the document.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          field_key: { type: "string" },
          value: { type: "string" },
        },
        required: ["field_key", "value"],
      },
    },
    suggested_tags: {
      type: "array",
      description: "Optional matching active workspace tag names.",
      items: { type: "string" },
    },
  },
  required: ["customer", "equipment", "dispatch", "suggested_custom_fields", "suggested_tags"],
};

export interface NormalizedRapidIntakeStructured {
  customer_name: string;
  phone: string;
  email: string;
  service_address: string;
  dispatch_source: string;
  work_order_source: string;
  external_reference_id: string;
  dispatch_warranty_number: string;
  warranty_claim_number: string;
  approval_number: string;
  scheduled_date: string;
  arrival_window: string;
  scheduled_time_window: string;
  service_type: string;
  equipment_type: string;
  product: string;
  brand: string;
  model_number: string;
  serial_number: string;
  install_date: string;
  problem_description: string;
  issue_description: string;
  notes: string;
  suggested_custom_fields: Record<string, unknown>;
  suggested_tags: string[];
}

export interface NormalizedRapidIntakeNested {
  customer: {
    name: string;
    phone: string;
    email: string;
    address: string;
    city: string;
    state: string;
    zip: string;
  };
  unit: {
    name: string;
    product: string;
    manufacturer: string;
    model: string;
    serial_number: string;
    install_date: string;
    site_name: string;
    access_instructions: string;
    warranty_end: string;
  };
  equipment: {
    name: string;
    product: string;
    manufacturer: string;
    brand: string;
    model: string;
    serial_number: string;
    install_date: string;
    site_name: string;
    access_instructions: string;
    warranty_end: string;
  };
  dispatch: {
    warranty_number: string;
    warranty_claim_number: string;
    approval_number: string;
    dispatch_source: string;
    service_type: string;
    complaint_or_notes: string;
    issue_description: string;
    notes: string;
    service_type_hint: string;
    priority: "normal" | "high";
    preferred_date: string;
    preferred_time: string;
    scheduled_time_window: string;
  };
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function cleanStr(val: unknown): string {
  if (val == null) return "";
  const s = String(val).trim();
  const lower = s.toLowerCase();
  if (!s || lower === "null" || lower === "undefined" || lower === "n/a" || lower === "none") return "";
  return s;
}

function pickFirstStr(sources: ReadonlyArray<Record<string, unknown>>, keys: readonly string[]): string {
  for (const src of sources) {
    for (const k of keys) {
      if (k in src) {
        const val = cleanStr(src[k]);
        if (val) return val;
      }
    }
  }
  return "";
}

function normalizeIsoDate(raw: string): string {
  const s = cleanStr(raw);
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const parsed = Date.parse(s);
  if (Number.isNaN(parsed)) return "";
  return new Date(parsed).toISOString().split("T")[0];
}

export function splitIntakeAddressParts(fullAddress: string): {
  address: string;
  city: string;
  state: string;
  zip: string;
} {
  const raw = cleanStr(fullAddress);
  if (!raw) return { address: "", city: "", state: "", zip: "" };
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 1) return { address: parts[0], city: "", state: "", zip: "" };
  const street = parts[0];
  const city = parts.length >= 3 ? parts[1] : "";
  const stateZipRaw = parts[parts.length - 1] || "";
  const stateZipMatch = /^([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/.exec(stateZipRaw);
  if (stateZipMatch) {
    return { address: street, city, state: stateZipMatch[1].toUpperCase(), zip: stateZipMatch[2] };
  }
  return {
    address: street,
    city: parts.length === 2 ? parts[1] : city,
    state: parts.length >= 3 ? stateZipRaw : "",
    zip: "",
  };
}

export function parseIntakeArrivalTime(windowStr: string): string {
  const raw = cleanStr(windowStr);
  if (!raw) return "";
  const match = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(raw);
  if (!match) return "";
  let hour = parseInt(match[1], 10);
  const min = parseInt(match[2] || "0", 10);
  const meridiem = (match[3] || "").toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  if (hour < 0 || hour > 23 || min < 0 || min > 59) return "";
  return `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

function normalizeSuggestedCustomFields(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const rec = asRecord(item);
      const key = cleanStr(rec.field_key ?? rec.key);
      const val = cleanStr(rec.value);
      if (key && val) out[key] = val;
    }
    return out;
  }
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const key = cleanStr(k);
      if (!key) continue;
      if (Array.isArray(v)) {
        const cleanArr = v.map((x) => cleanStr(x)).filter(Boolean);
        if (cleanArr.length > 0) out[key] = cleanArr;
      } else if (typeof v === "boolean" || typeof v === "number") {
        out[key] = v;
      } else {
        const val = cleanStr(v);
        if (val) out[key] = val;
      }
    }
  }
  return out;
}

/**
 * Defensively normalizes any Rapid Call Intake extraction payload (nested or flat,
 * canonical or aliased keys) into a guaranteed non-null structured + nested shape.
 */
export function normalizeRapidIntakeExtraction(raw: unknown): {
  structured: NormalizedRapidIntakeStructured;
  nested: NormalizedRapidIntakeNested;
} {
  const root = asRecord(raw);
  const custObj = asRecord(root.customer);
  const equipObj = asRecord(root.equipment);
  const unitObj = asRecord(root.unit);
  const applianceObj = asRecord(root.appliance);
  const dispatchObj = asRecord(root.dispatch);
  const jobObj = asRecord(root.job);

  const customerSources = [custObj, root];
  const equipSources = [equipObj, unitObj, applianceObj, root];
  const dispatchSources = [dispatchObj, jobObj, root];

  const customerName = pickFirstStr(customerSources, ["name", "customer_name", "customerName", "full_name"]);
  const phone = pickFirstStr(customerSources, ["phone", "phone_number", "phoneNumber", "telephone", "mobile"]);
  const email = pickFirstStr(customerSources, ["email", "email_address", "emailAddress"]);

  let serviceAddress = pickFirstStr(customerSources, ["service_address", "serviceAddress", "full_address"]);
  const rawStreet = pickFirstStr(customerSources, ["address", "street", "street_address"]);
  const rawCity = pickFirstStr(customerSources, ["city"]);
  const rawState = pickFirstStr(customerSources, ["state"]);
  const rawZip = pickFirstStr(customerSources, ["zip", "zip_code", "postal_code"]);
  if (!serviceAddress) {
    serviceAddress = [rawStreet, rawCity, [rawState, rawZip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  }

  const parsedAddr = splitIntakeAddressParts(serviceAddress);
  const addrStreet = rawStreet || parsedAddr.address;
  const addrCity = rawCity || parsedAddr.city;
  const addrState = rawState || parsedAddr.state;
  const addrZip = rawZip || parsedAddr.zip;
  if (!serviceAddress && addrStreet) {
    serviceAddress = [addrStreet, addrCity, [addrState, addrZip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  }

  const brand = pickFirstStr(equipSources, ["brand", "manufacturer", "make", "mfg"]);
  const product = pickFirstStr(equipSources, [
    "product",
    "product_type",
    "productType",
    "appliance_type",
    "applianceType",
    "equipment_type",
    "equipmentType",
    "unit_type",
    "type",
  ]);
  const modelNumber = pickFirstStr(equipSources, ["model_number", "modelNumber", "model", "mod_number"]);
  const serialNumber = pickFirstStr(equipSources, ["serial_number", "serialNumber", "serial", "sn", "s_n"]);
  const installDate = normalizeIsoDate(
    pickFirstStr(equipSources, ["install_date", "installDate", "installation_date", "purchase_date", "dop"]),
  );
  const siteName = pickFirstStr(equipSources, ["site_name", "siteName", "location"]);
  const accessInstructions = pickFirstStr(equipSources, ["access_instructions", "accessInstructions"]);
  const warrantyEnd = normalizeIsoDate(pickFirstStr(equipSources, ["warranty_end", "warrantyEnd"]));
  const explicitUnitName = pickFirstStr([unitObj, equipObj], ["name", "unit_name", "equipment_name"]);
  const unitName = explicitUnitName || [brand, product].filter(Boolean).join(" ") || product || "";

  const dispatchWarrantyNumber = pickFirstStr(dispatchSources, [
    "warranty_claim_number",
    "warrantyClaimNumber",
    "dispatch_warranty_number",
    "dispatchWarrantyNumber",
    "external_reference_id",
    "externalReferenceId",
    "warranty_number",
    "warrantyNumber",
    "dispatch_number",
    "dispatchNumber",
    "order_number",
    "orderNumber",
    "work_order_number",
    "claim_number",
    "reference_number",
  ]);
  const approvalNumber = pickFirstStr(dispatchSources, [
    "approval_number",
    "approvalNumber",
    "auth_number",
    "authNumber",
    "authorization_number",
    "authorizationNumber",
    "pre_auth_number",
  ]);
  const workOrderSource = pickFirstStr(dispatchSources, [
    "work_order_source",
    "workOrderSource",
    "dispatch_source",
    "dispatchSource",
    "source",
    "portal",
    "warranty_provider",
  ]);
  const scheduledDate = normalizeIsoDate(
    pickFirstStr(dispatchSources, ["scheduled_date", "scheduledDate", "preferred_date", "service_date", "appt_date"]),
  );
  const scheduledTimeWindow = pickFirstStr(dispatchSources, [
    "scheduled_time_window",
    "scheduledTimeWindow",
    "arrival_window",
    "arrivalWindow",
    "time_window",
    "scheduled_time",
    "preferred_time",
  ]);
  const serviceType = pickFirstStr(dispatchSources, ["service_type", "serviceType", "call_type", "job_type"]);
  const issueDescription = pickFirstStr(dispatchSources, [
    "issue_description",
    "issueDescription",
    "problem_description",
    "problemDescription",
    "complaint",
    "symptom",
    "observation_notes",
    "complaint_or_notes",
  ]);
  const extraNotes = pickFirstStr(dispatchSources, ["notes", "additional_notes", "special_instructions"]);

  const suggestedCustomFields = normalizeSuggestedCustomFields(root.suggested_custom_fields);
  const suggestedTags = Array.isArray(root.suggested_tags)
    ? root.suggested_tags.map((t) => cleanStr(t)).filter(Boolean)
    : [];

  // Keep Notes clean: issue description + non-duplicate extra notes + arrival window
  const noteLines: string[] = [];
  if (issueDescription) noteLines.push(issueDescription);
  if (extraNotes && extraNotes.toLowerCase() !== issueDescription.toLowerCase()) {
    noteLines.push(extraNotes);
  }
  if (scheduledTimeWindow && !noteLines.some((l) => l.includes(scheduledTimeWindow))) {
    noteLines.push(`Arrival window: ${scheduledTimeWindow}`);
  }
  const cleanNotes = noteLines.join("\n");

  const parsedTime = parseIntakeArrivalTime(scheduledTimeWindow);
  const priority: "normal" | "high" = /urgent|emergency|no heat|no cool|flood|leak|spark|smoke/i.test(
    `${issueDescription} ${extraNotes}`,
  )
    ? "high"
    : "normal";

  const structured: NormalizedRapidIntakeStructured = {
    customer_name: customerName,
    phone,
    email,
    service_address: serviceAddress,
    dispatch_source: workOrderSource,
    work_order_source: workOrderSource,
    external_reference_id: dispatchWarrantyNumber,
    dispatch_warranty_number: dispatchWarrantyNumber,
    warranty_claim_number: dispatchWarrantyNumber,
    approval_number: approvalNumber,
    scheduled_date: scheduledDate,
    arrival_window: scheduledTimeWindow,
    scheduled_time_window: scheduledTimeWindow,
    service_type: serviceType,
    equipment_type: product,
    product,
    brand,
    model_number: modelNumber,
    serial_number: serialNumber,
    install_date: installDate,
    problem_description: issueDescription,
    issue_description: issueDescription,
    notes: extraNotes,
    suggested_custom_fields: suggestedCustomFields,
    suggested_tags: suggestedTags,
  };

  const nested: NormalizedRapidIntakeNested = {
    customer: {
      name: customerName,
      phone,
      email,
      address: addrStreet,
      city: addrCity,
      state: addrState,
      zip: addrZip,
    },
    unit: {
      name: unitName,
      product,
      manufacturer: brand,
      model: modelNumber,
      serial_number: serialNumber,
      install_date: installDate,
      site_name: siteName,
      access_instructions: accessInstructions,
      warranty_end: warrantyEnd,
    },
    equipment: {
      name: unitName,
      product,
      manufacturer: brand,
      brand,
      model: modelNumber,
      serial_number: serialNumber,
      install_date: installDate,
      site_name: siteName,
      access_instructions: accessInstructions,
      warranty_end: warrantyEnd,
    },
    dispatch: {
      warranty_number: dispatchWarrantyNumber,
      warranty_claim_number: dispatchWarrantyNumber,
      approval_number: approvalNumber,
      dispatch_source: workOrderSource,
      service_type: serviceType,
      complaint_or_notes: cleanNotes,
      issue_description: issueDescription,
      notes: extraNotes,
      service_type_hint: serviceType || product,
      priority,
      preferred_date: scheduledDate,
      preferred_time: parsedTime,
      scheduled_time_window: scheduledTimeWindow,
    },
  };

  return { structured, nested };
}

export const RAPID_INTAKE_ZOD_SCHEMA = z
  .unknown()
  .transform((raw) => normalizeRapidIntakeExtraction(raw));

function isGeminiProviderConfig(config: AiResolvedConfig): boolean {
  if (config.usingEnvGeminiFallback) return true;
  if (config.providerMode !== "openai_compat") return false;
  try {
    const parsed = new URL(config.baseUrl);
    return parsed.hostname.toLowerCase() === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

function resolveGeminiRapidIntakeModel(configuredModel: string): string {
  const trimmed = (configuredModel || "").trim();
  if (!trimmed || DEPRECATED_GEMINI_MODELS.has(trimmed.toLowerCase())) {
    return DEFAULT_RAPID_INTAKE_GEMINI_MODEL;
  }
  return trimmed;
}

async function runGeminiRapidIntakeInteraction(params: {
  apiKey: string;
  model: string;
  userPrompt: string;
  imagePayload?: ImagePayload;
}): Promise<string> {
  const ai = new GoogleGenAI({
    apiKey: params.apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });

  const inputBlocks: Array<Record<string, unknown>> = [];
  if (params.imagePayload) {
    if (params.imagePayload.mimeType === "application/pdf") {
      inputBlocks.push({
        type: "document",
        mime_type: "application/pdf",
        data: params.imagePayload.base64,
      });
    } else {
      inputBlocks.push({
        type: "image",
        mime_type: params.imagePayload.mimeType,
        data: params.imagePayload.base64,
      });
    }
  }
  inputBlocks.push({
    type: "text",
    text: params.userPrompt,
  });

  const interaction = await ai.interactions.create({
    model: params.model,
    input: inputBlocks as never,
    system_instruction: RAPID_INTAKE_SYSTEM_INSTRUCTION,
    store: false,
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: RAPID_INTAKE_JSON_SCHEMA,
    } as never,
  });

  return (interaction.output_text || "").trim();
}

/**
 * Dedicated Rapid Call Intake extractor.
 * - Uses official @google/genai Interactions API with strict JSON Schema when Gemini is active.
 * - Falls back to runStructuredExtraction with the dedicated Rapid Intake schema when a non-Gemini
 *   provider (Ollama, OpenAI, OpenRouter, or Local CLI) is configured in Admin Settings.
 * - Always returns a defensibly normalized result with guaranteed non-null nested objects.
 */
export async function extractRapidIntakeDocument(params: {
  filename: string;
  userPrompt: string;
  imagePayload?: ImagePayload;
  hasVisionOnlyDocument: boolean;
  attachmentId?: string | null;
  username?: string;
}): Promise<{
  status: "success" | "disabled" | "unconfigured" | "failed";
  data?: {
    structured: NormalizedRapidIntakeStructured;
    nested: NormalizedRapidIntakeNested;
  };
  rawJson?: string;
  error?: string;
  providerMode: string;
  modelUsed: string;
  durationMs: number;
}> {
  const startedAt = Date.now();
  const config = await getAiResolvedConfig();

  // If a non-Gemini provider (Ollama, OpenAI, OpenRouter, CLI) is configured, delegate to it
  // with Rapid Intake's dedicated schema and normalizer without touching the invoice parser.
  if (!isGeminiProviderConfig(config)) {
    return runStructuredExtraction({
      docType: "dispatch",
      filename: params.filename,
      systemPrompt: RAPID_INTAKE_SYSTEM_INSTRUCTION,
      userPrompt: params.userPrompt,
      schemaName: "rapid_call_intake_extraction",
      jsonSchema: RAPID_INTAKE_JSON_SCHEMA,
      zodSchema: RAPID_INTAKE_ZOD_SCHEMA,
      imagePayload: params.imagePayload,
      hasVisionOnlyDocument: params.hasVisionOnlyDocument,
      attachmentId: params.attachmentId,
      username: params.username,
    });
  }

  const modelToUse = resolveGeminiRapidIntakeModel(config.model);

  if (!config.enabled) {
    const msg =
      "AI document parsing is turned off in Admin Settings. You can still attach the file and enter details manually.";
    await logAiIngestionAttempt({
      docType: "dispatch",
      filename: params.filename,
      providerMode: "gemini",
      modelUsed: modelToUse,
      status: "disabled",
      errorMessage: msg,
      attachmentId: params.attachmentId,
      durationMs: Date.now() - startedAt,
      username: params.username,
    });
    return {
      status: "disabled",
      error: msg,
      providerMode: "gemini",
      modelUsed: modelToUse,
      durationMs: Date.now() - startedAt,
    };
  }

  if (!config.apiKey) {
    const msg =
      "No Gemini API key is configured. Attach the file and complete details manually, or configure AI in Settings.";
    await logAiIngestionAttempt({
      docType: "dispatch",
      filename: params.filename,
      providerMode: "gemini",
      modelUsed: modelToUse,
      status: "unconfigured",
      errorMessage: msg,
      attachmentId: params.attachmentId,
      durationMs: Date.now() - startedAt,
      username: params.username,
    });
    return {
      status: "unconfigured",
      error: msg,
      providerMode: "gemini",
      modelUsed: modelToUse,
      durationMs: Date.now() - startedAt,
    };
  }

  let rawText = "";
  try {
    rawText = await runGeminiRapidIntakeInteraction({
      apiKey: config.apiKey,
      model: modelToUse,
      userPrompt: params.userPrompt,
      imagePayload: params.imagePayload,
    });
    const parsedJson = extractAndParseJson(rawText);
    const normalized = normalizeRapidIntakeExtraction(parsedJson);
    const durationMs = Date.now() - startedAt;

    await logAiIngestionAttempt({
      docType: "dispatch",
      filename: params.filename,
      providerMode: "gemini",
      modelUsed: modelToUse,
      status: "success",
      rawJson: JSON.stringify(normalized.structured),
      attachmentId: params.attachmentId,
      durationMs,
      username: params.username,
    });

    return {
      status: "success",
      data: normalized,
      rawJson: rawText,
      providerMode: "gemini",
      modelUsed: modelToUse,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);

    await logAiIngestionAttempt({
      docType: "dispatch",
      filename: params.filename,
      providerMode: "gemini",
      modelUsed: modelToUse,
      status: "failed",
      errorMessage: message,
      rawJson: rawText,
      attachmentId: params.attachmentId,
      durationMs,
      username: params.username,
    });

    return {
      status: "failed",
      error: message,
      rawJson: rawText,
      providerMode: "gemini",
      modelUsed: modelToUse,
      durationMs,
    };
  }
}
