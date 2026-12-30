import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";
import type { DocumentAttachmentRef, Material, PartUnit, PartUnitStatus, StockLocation } from "../types";
import { AttachmentPreviewModal } from "./attachment-preview-modal";
import { useBackLayer } from "../hooks/use-back-layer";
import {
  CheckCircle2,
  Clock,
  FileText,
  FileUp,
  PackagePlus,
  Printer,
  QrCode,
  RotateCcw,
  Truck,
  X,
} from "lucide-preact";

export function formatUnitStatusLabel(status: PartUnitStatus | string): string {
  switch (status) {
    case "in_transit":
      return "In Transit";
    case "in_stock":
      return "In Stock";
    case "with_tech":
      return "With Tech (Unconfirmed)";
    case "awaiting_return":
      return "Unused · Awaiting Re-Shelf";
    case "used":
      return "Installed / Used";
    case "rma_pending":
      return "RMA Pending Return";
    case "rma_returned":
      return "RMA Shipped to Distributor";
    case "rma_credited":
      return "RMA Credited";
    default:
      return status;
  }
}

export function unitStatusClass(status: PartUnitStatus | string): string {
  switch (status) {
    case "in_transit":
      return "unit-status-warn";
    case "in_stock":
      return "unit-status-stock";
    case "with_tech":
    case "awaiting_return":
      return "unit-status-danger";
    case "rma_pending":
    case "rma_returned":
      return "unit-status-warn";
    case "used":
    case "rma_credited":
      return "unit-status-muted";
    default:
      return "unit-status-muted";
  }
}

function formatDateTime(raw?: string): string {
  if (!raw) return "—";
  const d = new Date(raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function readManualFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read file."));
    reader.onload = () => {
      const s = String(reader.result || "");
      const idx = s.indexOf("base64,");
      if (idx === -1) return reject(new Error("Unsupported encoding."));
      resolve(s.slice(idx + 7));
    };
    reader.readAsDataURL(file);
  });
}

// ── Manual Stock Intake Modal (Mints Individual P-xxxx Units) ────────

export function ReceiveUnitsModal({
  materials,
  locations,
  presetMaterial,
  initialAttachment,
  initialPrefill,
  onClose,
  onReceived,
  onPrintBatch,
}: {
  materials: Array<Pick<Material, "id" | "name" | "part_number" | "supplier" | "unit" | "unit_cost">>;
  locations: StockLocation[];
  presetMaterial?: Pick<Material, "id" | "name" | "part_number" | "supplier" | "unit" | "unit_cost"> | null;
  initialAttachment?: DocumentAttachmentRef | null;
  initialPrefill?: {
    distributorName?: string;
    distributorInvoiceNumber?: string;
    mpn?: string;
    description?: string;
    quantity?: number;
    unitCost?: number;
  };
  onClose: () => void;
  onReceived: (units: PartUnit[]) => Promise<void> | void;
  onPrintBatch: (units: PartUnit[], title: string) => void;
}) {
  const matchedPrefillMat = initialPrefill?.mpn
    ? materials.find(
        (m) => (m.part_number || "").trim().toLowerCase() === initialPrefill.mpn!.trim().toLowerCase(),
      )
    : undefined;
  const [mode, setMode] = useState<"existing" | "new">(
    presetMaterial ? "existing" : initialPrefill?.mpn && !matchedPrefillMat ? "new" : "existing",
  );
  const [materialId, setMaterialId] = useState(
    presetMaterial?.id || matchedPrefillMat?.id || materials[0]?.id || "",
  );
  const [partNumber, setPartNumber] = useState(presetMaterial?.part_number || initialPrefill?.mpn || "");
  const [partName, setPartName] = useState(presetMaterial?.name || initialPrefill?.description || "");
  const [unitLabel, setUnitLabel] = useState(presetMaterial?.unit || "ea");
  const [quantity, setQuantity] = useState(initialPrefill?.quantity ? String(initialPrefill.quantity) : "1");
  const [unitCost, setUnitCost] = useState(
    presetMaterial
      ? String(presetMaterial.unit_cost || 0)
      : initialPrefill?.unitCost != null
        ? String(initialPrefill.unitCost)
        : "",
  );
  const [distributorName, setDistributorName] = useState(
    presetMaterial?.supplier || initialPrefill?.distributorName || "",
  );
  const [distributorInvoice, setDistributorInvoice] = useState(initialPrefill?.distributorInvoiceNumber || "");
  const [locationId, setLocationId] = useState(
    locations.find((l) => l.type === "warehouse")?.id || locations[0]?.id || "",
  );
  const [notes, setNotes] = useState("");
  const [attachment, setAttachment] = useState<DocumentAttachmentRef | null>(initialAttachment || null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [previewAttachmentOpen, setPreviewAttachmentOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mintedUnits, setMintedUnits] = useState<PartUnit[] | null>(null);

  useBackLayer({
    open: !previewAttachmentOpen,
    id: "receive-units-modal",
    onClose,
    disabled: submitting,
  });

  useEffect(() => {
    if (mode === "existing" && materialId) {
      const m = materials.find((x) => x.id === materialId);
      if (m) {
        if (!distributorName && m.supplier) setDistributorName(m.supplier);
        if (!unitCost && m.unit_cost) setUnitCost(String(m.unit_cost));
      }
    }
  }, [materialId, mode]);

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    const qty = parseFloat(quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      setError("Quantity must be greater than 0.");
      return;
    }
    if (mode === "existing" && !materialId) {
      setError("Select an existing catalog part or switch to New MPN.");
      return;
    }
    if (mode === "new" && !partNumber.trim() && !partName.trim()) {
      setError("Enter the Manufacturer Part Number (MPN) and part description.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await api<{ ok: boolean; units: PartUnit[] }>("POST", "/api/part-units/receive", {
        material_id: mode === "existing" ? materialId : undefined,
        part_number: mode === "new" ? partNumber.trim() : undefined,
        name: mode === "new" ? (partName.trim() || partNumber.trim()) : undefined,
        unit: mode === "new" ? (unitLabel.trim() || "ea") : undefined,
        quantity: qty,
        unit_cost: unitCost !== "" ? parseFloat(unitCost) || 0 : undefined,
        distributor_name: distributorName.trim() || undefined,
        distributor_invoice_number: distributorInvoice.trim() || undefined,
        location_id: locationId || null,
        notes: notes.trim() || undefined,
        attachment_id: attachment?.id || null,
      });
      setMintedUnits(res.units || []);
      await onReceived(res.units || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleAttachManualInvoice = async (file: File | undefined) => {
    if (!file || uploadingFile) return;
    const mime = file.type.toLowerCase();
    if (!["application/pdf", "image/png", "image/jpeg", "image/webp"].includes(mime)) {
      setError("Attach a PDF, PNG, JPEG, or WebP invoice file.");
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setError("Attachment must be under 15 MB.");
      return;
    }
    setUploadingFile(true);
    setError(null);
    try {
      const dataBase64 = await readManualFileBase64(file);
      const res = await api<{ attachment: DocumentAttachmentRef }>("POST", "/api/attachments", {
        file_name: file.name,
        mime_type: mime,
        data_base64: dataBase64,
        record_type: "part_unit_batch",
      });
      setAttachment(res.attachment);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploadingFile(false);
    }
  };

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>
            <PackagePlus size={17} style={{ verticalAlign: "-3px", marginRight: "6px" }} />
            Receive Parts &amp; Generate P-xxxx Unit IDs
          </h2>
          <button type="button" class="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div class="modal-body">
          {mintedUnits ? (
            <div class="intake-success-wrap">
              <div class="intake-success-head">
                <CheckCircle2 size={18} class="text-success" />
                <div>
                  <strong>
                    Minted {mintedUnits.length} traceable part unit{mintedUnits.length === 1 ? "" : "s"}
                  </strong>
                  <div class="text-muted" style={{ fontSize: "12.5px" }}>
                    {[
                      mintedUnits[0]?.part_number || mintedUnits[0]?.material_name,
                      mintedUnits[0]?.distributor_name || "",
                      mintedUnits[0]?.distributor_invoice_number
                        ? `Inv #${mintedUnits[0].distributor_invoice_number}`
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
              </div>
              <div class="minted-units-list">
                {mintedUnits.map((u) => (
                  <div key={u.id} class="minted-unit-row">
                    <span class="mono-num text-bold">{u.unit_code}</span>
                    <span class="mono-num text-muted">{u.part_number || u.material_name}</span>
                    <span class="text-muted" style={{ fontSize: "12px" }}>
                      {u.location_name || "Warehouse"}
                    </span>
                  </div>
                ))}
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" onClick={onClose}>
                  Done
                </button>
                <button
                  type="button"
                  class="btn btn-primary"
                  onClick={() => {
                    onPrintBatch(
                      mintedUnits,
                      `Received Labels · ${mintedUnits[0]?.part_number || mintedUnits[0]?.material_name || "Parts"} (${mintedUnits.length})`,
                    );
                    onClose();
                  }}
                >
                  <Printer size={14} /> Print {mintedUnits.length} QR Sticker{mintedUnits.length === 1 ? "" : "s"}
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={(e) => void handleSubmit(e)}>
              {!presetMaterial && (
                <div class="suite-filter-tabs" style={{ marginBottom: "14px" }}>
                  <button
                    type="button"
                    class={`suite-tab${mode === "existing" ? " active" : ""}`}
                    onClick={() => setMode("existing")}
                  >
                    Existing Catalog MPN
                  </button>
                  <button
                    type="button"
                    class={`suite-tab${mode === "new" ? " active" : ""}`}
                    onClick={() => setMode("new")}
                  >
                    New Manufacturer Part #
                  </button>
                </div>
              )}

              {error && (
                <div class="alert-error" style={{ marginBottom: "12px" }}>
                  {error}
                </div>
              )}

              <div class="form-grid">
                {mode === "existing" ? (
                  <div class="form-group full-width">
                    <label>Catalog Part (MPN) *</label>
                    <select
                      value={materialId}
                      disabled={Boolean(presetMaterial)}
                      onChange={(e) => {
                        const nextId = (e.target as HTMLSelectElement).value;
                        setMaterialId(nextId);
                        const found = materials.find((x) => x.id === nextId);
                        if (found) {
                          setDistributorName(found.supplier || "");
                          setUnitCost(String(found.unit_cost || 0));
                        }
                      }}
                    >
                      {materials.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.part_number ? `${m.part_number} — ${m.name}` : m.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <>
                    <div class="form-group">
                      <label>Manufacturer Part # (MPN) *</label>
                      <input
                        type="text"
                        required
                        class="mono-num"
                        placeholder="e.g. ADH73150210"
                        value={partNumber}
                        onInput={(e) => setPartNumber((e.target as HTMLInputElement).value)}
                      />
                    </div>
                    <div class="form-group">
                      <label>Part Name / Description *</label>
                      <input
                        type="text"
                        required
                        placeholder="e.g. LG Evaporator Fan Motor"
                        value={partName}
                        onInput={(e) => setPartName((e.target as HTMLInputElement).value)}
                      />
                    </div>
                  </>
                )}

                <div class="form-group">
                  <label>Source Distributor</label>
                  <input
                    type="text"
                    placeholder="e.g. Marcone, Johnstone Supply, Encompass"
                    value={distributorName}
                    onInput={(e) => setDistributorName((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Distributor Invoice #</label>
                  <input
                    type="text"
                    class="mono-num"
                    placeholder="e.g. MAR-849201"
                    value={distributorInvoice}
                    onInput={(e) => setDistributorInvoice((e.target as HTMLInputElement).value)}
                  />
                </div>

                <div class="form-group">
                  <label>Quantity Received *</label>
                  <input
                    type="number"
                    min="0.1"
                    step="any"
                    required
                    value={quantity}
                    onInput={(e) => setQuantity((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Unit Cost ($)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={unitCost}
                    onInput={(e) => setUnitCost((e.target as HTMLInputElement).value)}
                  />
                </div>

                <div class="form-group">
                  <label>Receive Into Location</label>
                  <select
                    value={locationId}
                    onChange={(e) => setLocationId((e.target as HTMLSelectElement).value)}
                  >
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </div>
                {mode === "new" && (
                  <div class="form-group">
                    <label>Unit</label>
                    <input
                      type="text"
                      value={unitLabel}
                      placeholder="ea, kit, lb, ft"
                      onInput={(e) => setUnitLabel((e.target as HTMLInputElement).value)}
                    />
                  </div>
                )}

                <div class="form-group full-width">
                  <label>Intake Notes (Optional)</label>
                  <input
                    type="text"
                    placeholder="Packing slip reference, shelf bin, warranty notes..."
                    value={notes}
                    onInput={(e) => setNotes((e.target as HTMLInputElement).value)}
                  />
                </div>

                <div class="form-group full-width">
                  <label>Attach Invoice PDF / Image (Optional Reference)</label>
                  <input
                    ref={fileRef}
                    type="file"
                    accept="application/pdf,image/png,image/jpeg,image/webp"
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const inp = e.target as HTMLInputElement;
                      void handleAttachManualInvoice(inp.files?.[0]);
                      inp.value = "";
                    }}
                  />
                  {attachment ? (
                    <div class="ai-attachment-strip">
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        <FileText size={14} /> <strong>{attachment.filename}</strong>
                      </span>
                      <div class="action-btns">
                        <button type="button" class="btn btn-sm" onClick={() => setPreviewAttachmentOpen(true)}>
                          Preview
                        </button>
                        <button type="button" class="btn btn-sm" onClick={() => setAttachment(null)}>
                          Detach
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={uploadingFile}
                      onClick={() => fileRef.current?.click()}
                    >
                      <FileUp size={13} /> {uploadingFile ? "Uploading..." : "Attach Invoice PDF / Image"}
                    </button>
                  )}
                </div>
              </div>

              <p class="text-muted" style={{ fontSize: "12px", margin: "8px 0 0" }}>
                Discrete parts mint one individual <span class="mono-num">P-xxxx</span> unit ID per piece so every unit tracks its exact distributor invoice, box custody, job install, and RMA history.
              </p>

              <div class="modal-footer">
                <button type="button" class="btn" onClick={onClose}>
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={submitting}>
                  <PackagePlus size={14} /> {submitting ? "Generating Units…" : "Receive & Generate IDs"}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>

      {previewAttachmentOpen && attachment && (
        <AttachmentPreviewModal
          attachmentId={attachment.id}
          filename={attachment.filename}
          mimeType={attachment.mime_type}
          onClose={() => setPreviewAttachmentOpen(false)}
        />
      )}
    </div>
  );
}

// ── Distributor RMA Workflow Modal ───────────────────────────────────

export function RmaWorkflowModal({
  unit,
  defaultAction,
  onClose,
  onUpdated,
}: {
  unit: PartUnit;
  defaultAction?: "request" | "mark_shipped" | "mark_credited" | "cancel";
  onClose: () => void;
  onUpdated: (updated: PartUnit) => Promise<void> | void;
}) {
  const inferredAction =
    defaultAction ||
    (unit.status === "rma_pending"
      ? "mark_shipped"
      : unit.status === "rma_returned"
        ? "mark_credited"
        : "request");

  const [action, setAction] = useState<"request" | "mark_shipped" | "mark_credited" | "cancel">(inferredAction);
  const [rmaNumber, setRmaNumber] = useState(unit.rma_number || "");
  const [rmaReason, setRmaReason] = useState(unit.rma_reason || "Unused — Customer Return");
  const [rmaDistributor, setRmaDistributor] = useState(unit.rma_distributor || unit.distributor_name || "");
  const [creditAmount, setCreditAmount] = useState(
    String(unit.rma_credit_amount || unit.unit_cost || 0),
  );
  const [creditMemo, setCreditMemo] = useState(unit.rma_credit_memo || "");
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useBackLayer({
    open: true,
    id: "rma-workflow-modal",
    onClose,
    disabled: submitting,
  });

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api<{ ok: boolean; unit: PartUnit }>("POST", `/api/part-units/${unit.id}/rma`, {
        action,
        rma_number: rmaNumber.trim() || undefined,
        rma_reason: rmaReason.trim() || undefined,
        rma_distributor: rmaDistributor.trim() || undefined,
        rma_credit_amount: action === "mark_credited" ? parseFloat(creditAmount) || 0 : undefined,
        rma_credit_memo: action === "mark_credited" ? creditMemo.trim() || undefined : undefined,
        notes: notes.trim() || undefined,
      });
      await onUpdated(res.unit);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>
            <RotateCcw size={16} style={{ verticalAlign: "-2px", marginRight: "6px" }} />
            Distributor RMA · <span class="mono-num">{unit.unit_code}</span>
          </h2>
          <button type="button" class="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <form class="modal-body" onSubmit={(e) => void handleSubmit(e)}>
          <div class="rma-unit-context">
            <div>
              <span class="mono-num text-bold">{unit.part_number || unit.material_name}</span>
              {unit.part_number && unit.material_name ? (
                <span class="text-muted"> · {unit.material_name}</span>
              ) : null}
            </div>
            <div class="text-muted" style={{ fontSize: "12.5px", marginTop: "2px" }}>
              Source: <strong>{unit.distributor_name || "Unknown Distributor"}</strong>
              {unit.distributor_invoice_number ? (
                <>
                  {" "}
                  · Orig. Inv <span class="mono-num">{unit.distributor_invoice_number}</span>
                </>
              ) : null}
              {unit.purchase_order_identifier ? (
                <>
                  {" "}
                  · <span class="mono-num">{unit.purchase_order_identifier}</span>
                </>
              ) : null}
            </div>
          </div>

          {error && (
            <div class="alert-error" style={{ marginBottom: "12px" }}>
              {error}
            </div>
          )}

          <div class="form-grid">
            <div class="form-group full-width">
              <label>RMA Step</label>
              <select
                value={action}
                onChange={(e) =>
                  setAction(
                    (e.target as HTMLSelectElement).value as
                      | "request"
                      | "mark_shipped"
                      | "mark_credited"
                      | "cancel",
                  )
                }
              >
                {(unit.status === "in_stock" || unit.status === "awaiting_return" || unit.status === "used") && (
                  <option value="request">Open RMA Request (Pull from Shelf Stock)</option>
                )}
                {(unit.status === "rma_pending" || action === "mark_shipped") && (
                  <option value="mark_shipped">Mark Shipped / Dropped Off at Distributor</option>
                )}
                {(unit.status === "rma_pending" || unit.status === "rma_returned" || action === "mark_credited") && (
                  <option value="mark_credited">Record Distributor Credit Memo</option>
                )}
                {(unit.status === "rma_pending" || unit.status === "rma_returned") && (
                  <option value="cancel">Cancel RMA &amp; Return Unit to Shelf Stock</option>
                )}
              </select>
            </div>

            {action !== "cancel" && (
              <>
                <div class="form-group">
                  <label>Distributor</label>
                  <input
                    type="text"
                    value={rmaDistributor}
                    placeholder="e.g. Marcone"
                    onInput={(e) => setRmaDistributor((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Distributor RMA #</label>
                  <input
                    type="text"
                    class="mono-num"
                    value={rmaNumber}
                    placeholder="e.g. RMA-40291"
                    onInput={(e) => setRmaNumber((e.target as HTMLInputElement).value)}
                  />
                </div>
              </>
            )}

            {action === "request" && (
              <div class="form-group full-width">
                <label>Return Reason</label>
                <select
                  value={rmaReason}
                  onChange={(e) => setRmaReason((e.target as HTMLSelectElement).value)}
                >
                  <option value="Unused — Customer Return">Unused — Job Cancelled / Not Needed</option>
                  <option value="Defective Out of Box (DOA)">Defective Out of Box (DOA)</option>
                  <option value="Wrong Part Shipped by Distributor">Wrong Part Shipped by Distributor</option>
                  <option value="Warranty Claim Replacement">Warranty Claim Replacement</option>
                  <option value="Damaged in Transit">Damaged in Transit</option>
                </select>
              </div>
            )}

            {action === "mark_credited" && (
              <>
                <div class="form-group">
                  <label>Credit Amount ($)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={creditAmount}
                    onInput={(e) => setCreditAmount((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Distributor Credit Memo #</label>
                  <input
                    type="text"
                    class="mono-num"
                    placeholder="e.g. CM-77120"
                    value={creditMemo}
                    onInput={(e) => setCreditMemo((e.target as HTMLInputElement).value)}
                  />
                </div>
              </>
            )}

            <div class="form-group full-width">
              <label>Notes</label>
              <input
                type="text"
                placeholder="Tracking number, counter rep, restocking fee notes..."
                value={notes}
                onInput={(e) => setNotes((e.target as HTMLInputElement).value)}
              />
            </div>
          </div>

          <div class="modal-footer">
            <button type="button" class="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={submitting}>
              {submitting ? "Saving…" : "Save RMA Update"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Individual P-xxxx Unit Detail & Provenance Timeline Modal ────────

export function PartUnitDetailModal({
  unitId,
  initialUnit,
  onClose,
  onPrintLabel,
  onOpenRma,
  onNavigateJob,
}: {
  unitId: string;
  initialUnit?: PartUnit | null;
  onClose: () => void;
  onPrintLabel: (unit: PartUnit) => void;
  onOpenRma: (unit: PartUnit) => void;
  onNavigateJob?: (jobId: string) => void;
}) {
  const [unit, setUnit] = useState<PartUnit | null>(initialUnit || null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [previewInvoice, setPreviewInvoice] = useState(false);

  useBackLayer({
    open: !previewInvoice,
    id: "part-unit-detail-modal",
    onClose,
  });

  const loadUnit = async () => {
    setLoading(true);
    try {
      const res = await api<{ unit: PartUnit }>("GET", `/api/part-units/${unitId}`);
      setUnit(res.unit);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadUnit();
  }, [unitId]);

  const canOpenRma =
    unit &&
    ["in_stock", "awaiting_return", "used", "rma_pending", "rma_returned"].includes(unit.status);

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal modal-lg" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>
            <span class="mono-num">{unit?.unit_code || "Part Unit"}</span>
            {unit?.part_number ? <span class="text-muted"> · {unit.part_number}</span> : null}
          </h2>
          <button type="button" class="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div class="modal-body">
          {error && <div class="alert-error">{error}</div>}
          {loading && !unit ? (
            <div class="text-muted">Loading unit provenance…</div>
          ) : unit ? (
            <>
              <div class="unit-provenance-grid">
                <div class="unit-prov-item">
                  <span class="unit-prov-label">Manufacturer Part #</span>
                  <strong class="mono-num">{unit.part_number || "—"}</strong>
                  <span class="text-muted" style={{ fontSize: "12px" }}>{unit.material_name}</span>
                </div>
                <div class="unit-prov-item">
                  <span class="unit-prov-label">Status &amp; Custody</span>
                  <strong class={unitStatusClass(unit.status)}>
                    {formatUnitStatusLabel(unit.status)}
                  </strong>
                  <span class="text-muted" style={{ fontSize: "12px" }}>
                    {unit.box_identifier
                      ? `Box ${unit.box_identifier}`
                      : unit.job_identifier
                        ? `Job ${unit.job_identifier}${unit.customer_name ? ` · ${unit.customer_name}` : ""}`
                        : unit.location_name || "Main Warehouse"}
                  </span>
                </div>
                <div class="unit-prov-item">
                  <span class="unit-prov-label">Source Distributor &amp; Invoice</span>
                  <strong>{unit.distributor_name || "Not recorded"}</strong>
                  <span class="mono-num text-muted" style={{ fontSize: "12px" }}>
                    {[
                      unit.distributor_invoice_number ? `Inv #${unit.distributor_invoice_number}` : "No invoice #",
                      unit.purchase_order_identifier || "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
                <div class="unit-prov-item">
                  <span class="unit-prov-label">Received &amp; Cost</span>
                  <strong class="mono-num">${Number(unit.unit_cost || 0).toFixed(2)}</strong>
                  <span class="text-muted" style={{ fontSize: "12px" }}>
                    {formatDateTime(unit.received_at)}
                  </span>
                </div>
              </div>

              {(unit.rma_number || unit.status.startsWith("rma_")) && (
                <div class="rma-detail-strip">
                  <Truck size={15} />
                  <div>
                    <strong>
                      RMA {unit.rma_number || "Pending #"} · {unit.rma_distributor || unit.distributor_name || "Distributor"}
                    </strong>
                    <div class="text-muted" style={{ fontSize: "12px" }}>
                      {[
                        unit.rma_reason,
                        unit.rma_credit_memo ? `Credit Memo ${unit.rma_credit_memo}` : "",
                        unit.rma_credit_amount ? `$${Number(unit.rma_credit_amount).toFixed(2)} credited` : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  </div>
                </div>
              )}

              <div class="unit-timeline-section">
                <h3>
                  <Clock size={14} style={{ verticalAlign: "-2px", marginRight: "6px" }} />
                  Unit History Timeline
                </h3>
                {!unit.events || unit.events.length === 0 ? (
                  <p class="text-muted">No recorded events yet.</p>
                ) : (
                  <ol class="unit-timeline">
                    {unit.events.map((ev) => (
                      <li key={ev.id} class="unit-timeline-item">
                        <div class="unit-timeline-dot" />
                        <div class="unit-timeline-body">
                          <div class="unit-timeline-top">
                            <strong>{ev.summary}</strong>
                            <span class="text-muted mono-num" style={{ fontSize: "11.5px" }}>
                              {formatDateTime(ev.created_at)}
                            </span>
                          </div>
                          <div class="text-muted" style={{ fontSize: "12px" }}>
                            {[
                              ev.actor_name,
                              ev.details,
                              ev.location_name ? `Loc: ${ev.location_name}` : "",
                              ev.box_identifier ? `Box ${ev.box_identifier}` : "",
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                            {ev.job_id && ev.job_identifier && onNavigateJob ? (
                              <>
                                {" "}
                                ·{" "}
                                <button
                                  type="button"
                                  class="link-btn mono-num"
                                  onClick={() => {
                                    onClose();
                                    onNavigateJob(ev.job_id!);
                                  }}
                                >
                                  Open {ev.job_identifier}
                                </button>
                              </>
                            ) : null}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </div>

              <div class="modal-footer flex-wrap gap-2">
                {unit.attachment_id && (
                  <button
                    type="button"
                    class="btn max-w-full"
                    title={unit.attachment_filename || "PDF"}
                    onClick={() => setPreviewInvoice(true)}
                  >
                    <FileText size={14} class="shrink-0" />
                    <span class="inline-flex items-center gap-1 min-w-0">
                      <span>View Invoice (</span>
                      <span class="inline-block max-w-[180px] truncate align-bottom">
                        {unit.attachment_filename || "PDF"}
                      </span>
                      <span>)</span>
                    </span>
                  </button>
                )}
                <button type="button" class="btn" onClick={() => onPrintLabel(unit)}>
                  <QrCode size={14} /> Print QR Sticker
                </button>
                {canOpenRma && (
                  <button type="button" class="btn" onClick={() => onOpenRma(unit)}>
                    <RotateCcw size={14} />{" "}
                    {unit.status.startsWith("rma_") ? "Update RMA" : "Start Distributor RMA"}
                  </button>
                )}
                <button type="button" class="btn btn-primary" onClick={onClose}>
                  Close
                </button>
              </div>
            </>
          ) : null}
        </div>
      </div>

      {previewInvoice && unit?.attachment_id && (
        <AttachmentPreviewModal
          attachmentId={unit.attachment_id}
          filename={unit.attachment_filename}
          mimeType={unit.attachment_mime_type}
          onClose={() => setPreviewInvoice(false)}
        />
      )}
    </div>
  );
}
