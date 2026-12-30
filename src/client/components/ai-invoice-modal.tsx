import { useEffect, useRef, useState } from "preact/hooks";
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  FileText,
  FileUp,
  Loader2,
  PackagePlus,
  Plus,
  Printer,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import type {
  DocumentAttachmentRef,
  Job,
  Material,
  ParsedInvoiceResponse,
  PartsBox,
  PartUnit,
  StockLocation,
} from "../types";
import { AttachmentPreviewModal } from "./attachment-preview-modal";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import { useBackLayer } from "../hooks/use-back-layer";

const ACCEPTED_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read selected file."));
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf("base64,");
      if (idx === -1) {
        reject(new Error("Unsupported file encoding."));
        return;
      }
      resolve(result.slice(idx + 7));
    };
    reader.readAsDataURL(file);
  });
}

interface EditableInvoiceLine {
  key: string;
  mpn: string;
  description: string;
  unit: string;
  quantity: string;
  unit_cost: string;
  list_price: string;
  material_id: string;
  match_kind: "exact_mpn" | "fuzzy" | "new_mpn";
  matched_pricing_mode?: string | null;
}

export interface InvoiceManualFallback {
  attachment: DocumentAttachmentRef | null;
  prefill?: {
    distributorName?: string;
    distributorInvoiceNumber?: string;
    mpn?: string;
    description?: string;
    quantity?: number;
    unitCost?: number;
    listPrice?: number | null;
  };
}

export function AiInvoiceModal({
  materials,
  locations,
  onClose,
  onApproved,
  onPrintBatch,
  onSwitchToManual,
}: {
  materials: Array<Pick<Material, "id" | "name" | "part_number" | "supplier" | "unit" | "unit_cost" | "list_price" | "pricing_mode">>;
  locations: StockLocation[];
  onClose: () => void;
  onApproved: (result: { units: PartUnit[]; box: { id: string; identifier: string } | null }) => Promise<void> | void;
  onPrintBatch: (units: PartUnit[], title: string) => void;
  onSwitchToManual: (fallback: InvoiceManualFallback) => void;
}) {
  const { technicianLookup, hasPermission, getAllowedTags } = useApp();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const canViewCosts = hasPermission("action.view_part_cost");
  const canAssignTags = hasPermission("action.tags.assign");
  const allowedInventoryTags = getAllowedTags("inventory");

  const [dragOver, setDragOver] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parseResult, setParseResult] = useState<ParsedInvoiceResponse | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  // Editable invoice header
  const [distributorName, setDistributorName] = useState("");
  const [distributorInvoice, setDistributorInvoice] = useState("");
  const [poReference, setPoReference] = useState("");
  const [invoiceDate, setInvoiceDate] = useState("");
  const [taxAmount, setTaxAmount] = useState("");
  const [shippingAmount, setShippingAmount] = useState("");
  const [intakeNotes, setIntakeNotes] = useState("");

  // Destination routing
  const [destType, setDestType] = useState<"location" | "existing_box" | "new_box">("location");
  const [locationId, setLocationId] = useState(
    locations.find((l) => l.type === "warehouse")?.id || locations[0]?.id || "",
  );
  const [boxes, setBoxes] = useState<PartsBox[]>([]);
  const [jobsList, setJobsList] = useState<Array<Pick<Job, "id" | "identifier" | "customer_name">>>([]);
  const [existingBoxId, setExistingBoxId] = useState("");
  const [newBoxTitle, setNewBoxTitle] = useState("");
  const [newBoxJobId, setNewBoxJobId] = useState("");
  const [newBoxTechId, setNewBoxTechId] = useState("");

  // Editable line items & inventory customization metadata
  const [lines, setLines] = useState<EditableInvoiceLine[]>([]);
  const [customFields, setCustomFields] = useState<Record<string, unknown>>({});
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);

  // Approval state
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [approvedResult, setApprovedResult] = useState<{
    units: PartUnit[];
    box: { id: string; identifier: string } | null;
  } | null>(null);

  useBackLayer({
    open: !previewOpen,
    id: "ai-invoice-modal",
    onClose,
    disabled: parsing || submitting,
  });

  useEffect(() => {
    void Promise.all([
      api<{ boxes: PartsBox[] }>("GET", "/api/parts-boxes").catch(() => ({ boxes: [] })),
      api<{ jobs: Array<Pick<Job, "id" | "identifier" | "customer_name">> }>("GET", "/api/jobs?limit=60").catch(() => ({ jobs: [] })),
    ]).then(([boxRes, jobRes]) => {
      const activeBoxes = (boxRes.boxes || []).filter((b) => b.status === "packed" || b.status === "checked_out");
      setBoxes(activeBoxes);
      if (activeBoxes[0]) setExistingBoxId(activeBoxes[0].id);
      setJobsList(jobRes.jobs || []);
    });
  }, []);

  const handleFileSelected = async (file: File | undefined) => {
    if (!file || parsing) return;
    const mime = file.type.toLowerCase();
    if (!ACCEPTED_MIME_TYPES.has(mime)) {
      setParseError("Upload a PDF invoice or PNG/JPEG/WebP photo.");
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setParseError("File must be under 15 MB.");
      return;
    }

    setParsing(true);
    setParseError(null);
    setSubmitError(null);
    try {
      const dataBase64 = await fileToBase64(file);
      const res = await api<ParsedInvoiceResponse>("POST", "/api/ai/parse-invoice", {
        file_name: file.name,
        mime_type: mime,
        data_base64: dataBase64,
      });
      setParseResult(res);

      if (res.ai_status === "parsed" && res.extracted) {
        setDistributorName(res.extracted.distributor_name || "");
        setDistributorInvoice(res.extracted.distributor_invoice_number || "");
        setPoReference(res.extracted.po_reference || "");
        setInvoiceDate(res.extracted.invoice_date || "");
        setTaxAmount(res.extracted.tax_amount != null ? String(res.extracted.tax_amount) : "");
        setShippingAmount(res.extracted.shipping_amount != null ? String(res.extracted.shipping_amount) : "");

        const mappedLines: EditableInvoiceLine[] = (res.extracted.line_items || []).map((item, idx) => {
          const match = res.line_matches[idx];
          const extractedMsrp =
            item.list_price != null && item.list_price > 0
              ? item.list_price
              : match?.matched_list_price != null && match.matched_list_price > 0
                ? match.matched_list_price
                : null;
          return {
            key: `line-${idx}-${Date.now()}`,
            mpn: item.mpn || "",
            description: item.description || match?.matched_name || item.mpn || "",
            unit: match?.matched_unit || "ea",
            quantity: String(item.quantity || 1),
            unit_cost: canViewCosts && item.unit_cost != null ? String(item.unit_cost) : "",
            list_price: extractedMsrp != null ? String(extractedMsrp) : "",
            material_id: match?.material_id || "",
            match_kind: match?.match_kind || "new_mpn",
            matched_pricing_mode: match?.matched_pricing_mode || null,
          };
        });
        setLines(
          mappedLines.length > 0
            ? mappedLines
            : [
                {
                  key: `line-empty-${Date.now()}`,
                  mpn: "",
                  description: "",
                  unit: "ea",
                  quantity: "1",
                  unit_cost: "",
                  list_price: "",
                  material_id: "",
                  match_kind: "new_mpn",
                },
              ],
        );
        setCustomFields(res.suggested_custom_fields ? { ...res.suggested_custom_fields } : {});
        if (canAssignTags && Array.isArray(res.suggested_tags)) {
          setSelectedTagIds(res.suggested_tags.map((t) => t.id));
        } else {
          setSelectedTagIds([]);
        }
      }
    } catch (err) {
      setParseError((err as Error).message);
    } finally {
      setParsing(false);
    }
  };

  const updateLine = (idx: number, patch: Partial<EditableInvoiceLine>) => {
    setLines((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const handleSelectCatalogMatch = (idx: number, matId: string) => {
    if (!matId) {
      updateLine(idx, { material_id: "", match_kind: "new_mpn", matched_pricing_mode: null });
      return;
    }
    const mat = materials.find((m) => m.id === matId);
    updateLine(idx, {
      material_id: matId,
      match_kind: "exact_mpn",
      unit: mat?.unit || "ea",
      matched_pricing_mode: mat?.pricing_mode || null,
      ...(!lines[idx]?.list_price && mat?.list_price && mat.list_price > 0
        ? { list_price: String(mat.list_price) }
        : {}),
      ...(mat?.part_number && !lines[idx]?.mpn ? { mpn: mat.part_number } : {}),
      ...(mat?.name && !lines[idx]?.description ? { description: mat.name } : {}),
    });
  };

  const handleApprove = async (e: Event) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitError(null);

    const preparedItems = lines
      .map((l) => {
        const parsedMsrp = l.list_price.trim() === "" ? null : parseFloat(l.list_price);
        const item: Record<string, unknown> = {
          material_id: l.material_id || null,
          mpn: l.mpn.trim(),
          description: l.description.trim() || undefined,
          unit: l.unit.trim() || "ea",
          quantity: parseFloat(l.quantity) || 0,
          list_price: parsedMsrp !== null && Number.isFinite(parsedMsrp) && parsedMsrp > 0 ? parsedMsrp : null,
          create_if_missing: true,
        };
        if (canViewCosts && l.unit_cost.trim() !== "") {
          const parsedCost = parseFloat(l.unit_cost);
          if (Number.isFinite(parsedCost) && parsedCost >= 0) item.unit_cost = parsedCost;
        }
        return item;
      })
      .filter((l) => Boolean(l.mpn) && Number(l.quantity) > 0);

    if (preparedItems.length === 0) {
      setSubmitError("Keep at least one valid line item with an MPN and quantity greater than 0.");
      return;
    }
    if (destType === "existing_box" && !existingBoxId) {
      setSubmitError("Select a Parts Box or switch destination to Warehouse / New Box.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await api<{
        ok: boolean;
        units: PartUnit[];
        box: { id: string; identifier: string } | null;
      }>("POST", "/api/part-units/approve-invoice", {
        distributor_name: distributorName.trim() || undefined,
        distributor_invoice_number: distributorInvoice.trim() || undefined,
        po_reference: poReference.trim() || undefined,
        invoice_date: invoiceDate.trim() || undefined,
        tax_amount: taxAmount !== "" ? Math.max(0, parseFloat(taxAmount) || 0) : null,
        shipping_amount: shippingAmount !== "" ? Math.max(0, parseFloat(shippingAmount) || 0) : null,
        destination_type: destType,
        location_id: locationId || null,
        box_id: destType === "existing_box" ? existingBoxId : null,
        new_box_title: destType === "new_box" ? newBoxTitle.trim() || undefined : undefined,
        new_box_job_id: destType === "new_box" && newBoxJobId ? newBoxJobId : null,
        new_box_technician_id: destType === "new_box" && newBoxTechId ? newBoxTechId : null,
        attachment_id: parseResult?.attachment?.id || null,
        notes: intakeNotes.trim() || undefined,
        custom_fields: Object.keys(customFields).length > 0 ? customFields : undefined,
        tag_ids: selectedTagIds.length > 0 ? selectedTagIds : undefined,
        items: preparedItems,
      });
      const result = { units: res.units || [], box: res.box || null };
      setApprovedResult(result);
      await onApproved(result);
    } catch (err) {
      setSubmitError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const triggerManualFallback = () => {
    const first = lines[0];
    onSwitchToManual({
      attachment: parseResult?.attachment || null,
      prefill: first
        ? {
            distributorName: distributorName.trim(),
            distributorInvoiceNumber: distributorInvoice.trim(),
            mpn: first.mpn.trim(),
            description: first.description.trim(),
            quantity: parseFloat(first.quantity) || 1,
            unitCost: parseFloat(first.unit_cost) || 0,
          }
        : undefined,
    });
  };

  const totalExtractedSpend = lines.reduce(
    (sum, l) => sum + (parseFloat(l.quantity) || 0) * (parseFloat(l.unit_cost) || 0),
    0,
  );

  return (
    <div class="modal-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label="AI Invoice Intake & Verification">
      <div class="modal modal-xl" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>
            <Sparkles size={17} style={{ verticalAlign: "-3px", marginRight: "6px" }} />
            Upload Distributor Invoice PDF / Image
          </h2>
          <button type="button" class="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div class="modal-body">
          {approvedResult ? (
            <div class="intake-success-wrap">
              <div class="intake-success-head">
                <CheckCircle2 size={18} />
                <div>
                  <strong>
                    Approved Invoice Intake · Minted {approvedResult.units.length} Serialized P-xxxx Unit{approvedResult.units.length === 1 ? "" : "s"}
                  </strong>
                  <div class="text-muted" style={{ fontSize: "12.5px" }}>
                    {[
                      distributorName || "",
                      distributorInvoice ? `Inv #${distributorInvoice}` : "",
                      approvedResult.box ? `Packed into Box ${approvedResult.box.identifier}` : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
              </div>

              <div class="minted-units-list">
                {approvedResult.units.map((u) => (
                  <div key={u.id} class="minted-unit-row">
                    <div>
                      <span class="mono-num text-bold">{u.unit_code}</span>
                      <span class="mono-num text-muted" style={{ marginLeft: "10px" }}>
                        {u.part_number || u.material_name}
                      </span>
                    </div>
                    <span class="text-muted" style={{ fontSize: "12px" }}>
                      {u.box_identifier ? `Box ${u.box_identifier}` : u.location_name || "Warehouse"}
                    </span>
                  </div>
                ))}
              </div>

              <div class="modal-footer">
                <button type="button" class="btn" onClick={onClose}>
                  Done
                </button>
                {approvedResult.units.length > 0 && (
                  <button
                    type="button"
                    class="btn btn-primary"
                    onClick={() => {
                      onPrintBatch(
                        approvedResult.units,
                        `Invoice ${distributorInvoice || "Parts"} · ${approvedResult.units.length} QR Labels`,
                      );
                      onClose();
                    }}
                  >
                    <Printer size={14} /> Print {approvedResult.units.length} QR Label{approvedResult.units.length === 1 ? "" : "s"}
                  </button>
                )}
              </div>
            </div>
          ) : !parseResult ? (
            <div class="ai-upload-stage">
              <input
                ref={fileInputRef}
                type="file"
                accept="application/pdf,image/png,image/jpeg,image/webp"
                style={{ display: "none" }}
                onChange={(e) => {
                  const inp = e.target as HTMLInputElement;
                  void handleFileSelected(inp.files?.[0]);
                  inp.value = "";
                }}
              />

              <button
                type="button"
                class={`intake-ai-dropzone ai-invoice-dropzone${dragOver ? " is-dragover" : ""}`}
                disabled={parsing}
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  void handleFileSelected(e.dataTransfer?.files?.[0]);
                }}
              >
                {parsing ? <Loader2 size={18} class="spin" /> : <FileUp size={18} />}
                <span>
                  {parsing
                    ? "Extracting distributor invoice header, MPNs, quantities, and unit costs..."
                    : "Drop or choose distributor invoice PDF, packing slip, or receipt photo (up to 15 MB)"}
                </span>
              </button>

              {parseError && <div class="alert-error">{parseError}</div>}

              <div class="ai-upload-footer">
                <p class="text-muted" style={{ margin: 0, fontSize: "12.5px" }}>
                  AI extraction saves the raw document for reference and opens an editable verification table before any stock or <span class="mono-num">P-xxxx</span> unit IDs are created.
                </p>
                <button type="button" class="btn btn-sm" onClick={() => onSwitchToManual({ attachment: null })}>
                  <Wrench size={13} /> Enter Manually Instead
                </button>
              </div>
            </div>
          ) : parseResult.ai_status !== "parsed" ? (
            <div class="ai-fallback-stage">
              <div class="ai-attachment-strip">
                <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                  <FileText size={16} />
                  <div>
                    <strong>{parseResult.attachment.filename}</strong>
                    <div class="text-muted" style={{ fontSize: "12px" }}>
                      Source file saved safely on server ({Math.max(1, Math.round(parseResult.attachment.byte_size / 1024))} KB)
                    </div>
                  </div>
                </div>
                <button type="button" class="btn btn-sm" onClick={() => setPreviewOpen(true)}>
                  Preview File
                </button>
              </div>

              <div class="alert-error" role="status">
                <strong>
                  {parseResult.ai_status === "disabled"
                    ? "AI Document Parsing is currently turned OFF in Settings."
                    : parseResult.ai_status === "unconfigured"
                      ? "No AI provider is configured yet."
                      : "AI extraction did not complete."}
                </strong>{" "}
                {parseResult.error || "Continue manually — your uploaded invoice file remains attached."}
              </div>

              <div class="modal-footer">
                <button
                  type="button"
                  class="btn"
                  onClick={() => {
                    setParseResult(null);
                    setParseError(null);
                  }}
                >
                  Upload Different File
                </button>
                <button type="button" class="btn btn-primary" onClick={triggerManualFallback}>
                  <PackagePlus size={14} /> Switch to Manual Entry (Keep Attached File)
                </button>
              </div>
            </div>
          ) : (
            <form class="ai-verify-form" onSubmit={(e) => void handleApprove(e)}>
              <div class="ai-attachment-strip">
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <FileText size={16} />
                  <strong>{parseResult.attachment.filename}</strong>
                  <span class="text-muted mono-num" style={{ fontSize: "12px" }}>
                    Parsed via {parseResult.provider_mode} ({parseResult.model_used}) in {parseResult.duration_ms}ms
                  </span>
                </div>
                <div class="action-btns">
                  <button type="button" class="btn btn-sm" onClick={() => setPreviewOpen(true)}>
                    Preview Document
                  </button>
                  <button type="button" class="btn btn-sm" onClick={triggerManualFallback}>
                    Switch to Manual Entry
                  </button>
                </div>
              </div>

              {parseResult.duplicate_invoice && (
                <div class="ai-duplicate-warning" role="alert">
                  <AlertTriangle size={16} />
                  <div>
                    <strong>Possible Duplicate Invoice Detected</strong>
                    <div style={{ fontSize: "12.5px" }}>
                      Invoice #{distributorInvoice} already matches{" "}
                      {[
                        parseResult.duplicate_invoice.unit_codes.length > 0
                          ? `units ${parseResult.duplicate_invoice.unit_codes.join(", ")}`
                          : "",
                        parseResult.duplicate_invoice.po_identifiers.length > 0
                          ? `PO ${parseResult.duplicate_invoice.po_identifiers.join(", ")}`
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" and ")}
                      . Verify before minting duplicate units.
                    </div>
                  </div>
                </div>
              )}

              {submitError && <div class="alert-error">{submitError}</div>}

              <div class="form-grid">
                <div class="form-group">
                  <label>Distributor Name</label>
                  <input
                    type="text"
                    value={distributorName}
                    placeholder="e.g. Marcone, Johnstone Supply"
                    onInput={(e) => setDistributorName((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Distributor Invoice #</label>
                  <input
                    type="text"
                    class="mono-num"
                    value={distributorInvoice}
                    placeholder="e.g. MAR-849201"
                    onInput={(e) => setDistributorInvoice((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>PO Reference (Optional)</label>
                  <input
                    type="text"
                    class="mono-num"
                    value={poReference}
                    placeholder="PO-0014"
                    onInput={(e) => setPoReference((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Invoice Date</label>
                  <input
                    type="text"
                    class="mono-num"
                    value={invoiceDate}
                    placeholder="YYYY-MM-DD"
                    onInput={(e) => setInvoiceDate((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Tax ($)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={taxAmount}
                    onInput={(e) => setTaxAmount((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Shipping ($)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={shippingAmount}
                    onInput={(e) => setShippingAmount((e.target as HTMLInputElement).value)}
                  />
                </div>
              </div>

              {/* Destination Routing: Warehouse / Van OR Parts Box */}
              <div class="ai-destination-box">
                <div class="ai-destination-head">
                  <strong>
                    <Box size={14} style={{ verticalAlign: "-2px", marginRight: "5px" }} />
                    Receiving Destination
                  </strong>
                  <div class="suite-filter-tabs">
                    <button
                      type="button"
                      class={`suite-tab${destType === "location" ? " active" : ""}`}
                      onClick={() => setDestType("location")}
                    >
                      Warehouse / Van Stock
                    </button>
                    <button
                      type="button"
                      class={`suite-tab${destType === "existing_box" ? " active" : ""}`}
                      onClick={() => setDestType("existing_box")}
                    >
                      Existing Parts Box
                    </button>
                    <button
                      type="button"
                      class={`suite-tab${destType === "new_box" ? " active" : ""}`}
                      onClick={() => setDestType("new_box")}
                    >
                      Pack Into New BO-xxxx Box
                    </button>
                  </div>
                </div>

                <div class="form-grid" style={{ marginTop: "8px" }}>
                  <div class="form-group">
                    <label>{destType === "location" ? "Receive Into Location" : "Source Warehouse / Van"}</label>
                    <select
                      value={locationId}
                      onChange={(e) => setLocationId((e.target as HTMLSelectElement).value)}
                    >
                      {locations.map((loc) => (
                        <option key={loc.id} value={loc.id}>
                          {loc.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  {destType === "existing_box" && (
                    <div class="form-group">
                      <label>Target Parts Box</label>
                      <select
                        value={existingBoxId}
                        onChange={(e) => setExistingBoxId((e.target as HTMLSelectElement).value)}
                      >
                        {boxes.length === 0 ? (
                          <option value="">No active packed boxes</option>
                        ) : (
                          boxes.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.identifier} — {b.title || b.job_identifier || "Parts Box"}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                  )}

                  {destType === "new_box" && (
                    <>
                      <div class="form-group">
                        <label>New Box Title</label>
                        <input
                          type="text"
                          placeholder={
                            distributorInvoice
                              ? `${distributorName || "Order"} Inv #${distributorInvoice}`
                              : "Job Kit / Parts Box Title"
                          }
                          value={newBoxTitle}
                          onInput={(e) => setNewBoxTitle((e.target as HTMLInputElement).value)}
                        />
                      </div>
                      <div class="form-group">
                        <label>Assign to Job (Optional)</label>
                        <select
                          value={newBoxJobId}
                          onChange={(e) => setNewBoxJobId((e.target as HTMLSelectElement).value)}
                        >
                          <option value="">Unlinked Box</option>
                          {jobsList.map((j) => (
                            <option key={j.id} value={j.id}>
                              {j.identifier} {j.customer_name ? `· ${j.customer_name}` : ""}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div class="form-group">
                        <label>Assign to Technician (Optional)</label>
                        <select
                          value={newBoxTechId}
                          onChange={(e) => setNewBoxTechId((e.target as HTMLSelectElement).value)}
                        >
                          <option value="">Unassigned</option>
                          {technicianLookup.map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </>
                  )}

                  <div class="form-group full-width">
                    <label>Intake Notes (Optional)</label>
                    <input
                      type="text"
                      placeholder="Shelf bin, counter pickup, warranty reference..."
                      value={intakeNotes}
                      onInput={(e) => setIntakeNotes((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="form-group full-width">
                    <EntityTagsPicker
                      entityType="inventory"
                      selectedTagIds={selectedTagIds}
                      onChangeTagIds={setSelectedTagIds}
                      label="Inventory Tags"
                    />
                  </div>
                  <div class="form-group full-width">
                    <DynamicCustomFields
                      entityType="inventory"
                      values={customFields}
                      onChange={setCustomFields}
                      coreValues={{
                        supplier: distributorName,
                        part_number: lines[0]?.mpn || "",
                        name: lines[0]?.description || "",
                      }}
                      assignedTags={allowedInventoryTags.filter((t) => selectedTagIds.includes(t.id))}
                      title="Inventory Custom Fields"
                    />
                  </div>
                </div>
              </div>

              {/* Editable Line Items Table */}
              <div class="po-lines-header" style={{ marginTop: "12px" }}>
                <strong>Extracted Line Items ({lines.length})</strong>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() =>
                    setLines((prev) => [
                      ...prev,
                      {
                        key: `line-add-${Date.now()}-${prev.length}`,
                        mpn: "",
                        description: "",
                        unit: "ea",
                        quantity: "1",
                        unit_cost: "",
                        list_price: "",
                        material_id: "",
                        match_kind: "new_mpn",
                      },
                    ])
                  }
                >
                  <Plus size={13} /> Add Line
                </button>
              </div>

              <div class="table-scroll">
                <table class="table ai-verify-table">
                  <thead>
                    <tr>
                      <th>MPN</th>
                      <th>Description</th>
                      <th>Catalog Match</th>
                      <th style={{ width: "64px" }}>Unit</th>
                      <th style={{ width: "70px" }}>Qty</th>
                      {canViewCosts && <th style={{ width: "98px" }}>Wholesale Cost</th>}
                      <th style={{ width: "110px" }}>List Price (MSRP)</th>
                      <th style={{ width: "40px" }}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line, idx) => {
                      const hasMsrp = parseFloat(line.list_price) > 0;
                      const isCustom =
                        line.matched_pricing_mode === "custom_price" ||
                        line.matched_pricing_mode === "custom_markup";
                      return (
                        <tr key={line.key}>
                          <td>
                            <input
                              type="text"
                              required
                              class="inline-input mono-num"
                              value={line.mpn}
                              placeholder="MPN"
                              onInput={(e) => updateLine(idx, { mpn: (e.target as HTMLInputElement).value })}
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              class="inline-input"
                              value={line.description}
                              placeholder="Part description"
                              onInput={(e) => updateLine(idx, { description: (e.target as HTMLInputElement).value })}
                            />
                          </td>
                          <td>
                            <select
                              class="inline-input"
                              value={line.material_id}
                              onChange={(e) => handleSelectCatalogMatch(idx, (e.target as HTMLSelectElement).value)}
                            >
                              <option value="">
                                + Create new catalog MPN
                              </option>
                              {materials.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.part_number ? `${m.part_number} — ${m.name}` : m.name}
                                </option>
                              ))}
                            </select>
                            <div class="text-muted" style={{ fontSize: "11px", marginTop: "2px" }}>
                              {line.material_id
                                ? line.match_kind === "exact_mpn"
                                  ? "Matched MPN"
                                  : "Linked catalog part"
                                : "Will add new MPN"}
                            </div>
                          </td>
                          <td>
                            <input
                              type="text"
                              class="inline-input"
                              value={line.unit}
                              onInput={(e) => updateLine(idx, { unit: (e.target as HTMLInputElement).value })}
                            />
                          </td>
                          <td>
                            <input
                              type="number"
                              min="0.1"
                              step="any"
                              class="inline-input tabular-nums"
                              value={line.quantity}
                              onInput={(e) => updateLine(idx, { quantity: (e.target as HTMLInputElement).value })}
                            />
                          </td>
                          {canViewCosts && (
                            <td>
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                class="inline-input tabular-nums"
                                value={line.unit_cost}
                                placeholder="0.00"
                                onInput={(e) => updateLine(idx, { unit_cost: (e.target as HTMLInputElement).value })}
                              />
                            </td>
                          )}
                          <td>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              class="inline-input tabular-nums"
                              value={line.list_price}
                              placeholder="MSRP $"
                              onInput={(e) => updateLine(idx, { list_price: (e.target as HTMLInputElement).value })}
                            />
                            {!hasMsrp && !isCustom && (
                              <div class="text-[11px] text-amber-700 dark:text-amber-400" style={{ marginTop: "2px" }}>
                                No MSRP
                              </div>
                            )}
                          </td>
                          <td>
                            {lines.length > 1 && (
                              <button
                                type="button"
                                class="btn-icon danger"
                                aria-label="Remove line"
                                onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {canViewCosts && (
                <div class="po-total-summary tabular-nums">
                  <span>Lines Subtotal: ${totalExtractedSpend.toFixed(2)}</span>
                  <strong>
                    Invoice Total: ${(totalExtractedSpend + (parseFloat(taxAmount) || 0) + (parseFloat(shippingAmount) || 0)).toFixed(2)}
                  </strong>
                </div>
              )}

              <div class="modal-footer">
                <button type="button" class="btn" disabled={submitting} onClick={onClose}>
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={submitting}>
                  <PackagePlus size={14} />{" "}
                  {submitting ? "Generating P-xxxx Units..." : "Approve & Generate P-xxxx Units"}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>

      {previewOpen && parseResult?.attachment && (
        <AttachmentPreviewModal
          attachmentId={parseResult.attachment.id}
          filename={parseResult.attachment.filename}
          mimeType={parseResult.attachment.mime_type}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </div>
  );
}
