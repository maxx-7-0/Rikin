import { useEffect, useRef, useState } from "preact/hooks";
import {
  CheckCircle2,
  ClipboardCheck,
  ExternalLink,
  FileText,
  FileUp,
  PackageCheck,
  Plus,
  Printer,
  QrCode,
  Send,
  Trash2,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import type {
  DocumentAttachmentRef,
  Material,
  PartUnit,
  PurchaseOrder,
  PurchaseOrderStatus,
  StockLocation,
} from "../types";
import { ConfirmDeleteModal } from "./confirm-delete-modal";
import { QrLabelModal } from "./qr-label-modal";
import { AiInvoiceModal } from "./ai-invoice-modal";
import { AttachmentPreviewModal } from "./attachment-preview-modal";
import { useBackLayer } from "../hooks/use-back-layer";

export interface DraftPoLine {
  material_id: string;
  parts_order_id: string | null;
  part_name: string;
  part_number: string;
  qty_ordered: string;
  unit_cost: string;
  job_identifier?: string;
}

export interface PoPrefillPayload {
  vendor_name: string;
  destination_location_id: string;
  notes: string;
  items: DraftPoLine[];
}

const PO_STATUS_TABS: Array<{ value: string; label: string }> = [
  { value: "", label: "All POs" },
  { value: "draft", label: "Draft" },
  { value: "submitted", label: "Submitted" },
  { value: "partial", label: "Partial" },
  { value: "received", label: "Received" },
];

function createEmptyLine(): DraftPoLine {
  return {
    material_id: "",
    parts_order_id: null,
    part_name: "",
    part_number: "",
    qty_ordered: "1",
    unit_cost: "0",
  };
}

export function PurchaseOrdersPanel({
  locations,
  materials,
  prefill,
  onClearPrefill,
  onAfterStockChange,
}: {
  locations: StockLocation[];
  materials: Material[];
  prefill: PoPrefillPayload | null;
  onClearPrefill: () => void;
  onAfterStockChange: () => Promise<void>;
}) {
  const { workspace, authStatus, hasPermission, openAuthModal, navigate, setError } = useApp();
  const cur = workspace.currency_symbol || "$";
  const isAdmin = Boolean(authStatus.user?.isSystemAdmin) || hasPermission("action.jobs.delete");
  const canManage = hasPermission("action.inventory.receive_mint");

  const [orders, setOrders] = useState<PurchaseOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState("");
  const [banner, setBanner] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Create PO modal state
  const [showCreate, setShowCreate] = useState(false);
  const [vendorName, setVendorName] = useState("");
  const [vendorContact, setVendorContact] = useState("");
  const [vendorEmail, setVendorEmail] = useState("");
  const [destinationId, setDestinationId] = useState("");
  const [expectedDate, setExpectedDate] = useState("");
  const [taxAmount, setTaxAmount] = useState("0");
  const [shippingCost, setShippingCost] = useState("0");
  const [poNotes, setPoNotes] = useState("");
  const [lines, setLines] = useState<DraftPoLine[]>([createEmptyLine()]);
  const [submittingPo, setSubmittingPo] = useState(false);

  // Receive Stock modal state
  const [receiveTarget, setReceiveTarget] = useState<PurchaseOrder | null>(null);
  const [receiveLocationId, setReceiveLocationId] = useState("");
  const [receiveInvoiceNo, setReceiveInvoiceNo] = useState("");
  const [receiveQtys, setReceiveQtys] = useState<Record<string, string>>({});
  const [receiveAttachment, setReceiveAttachment] = useState<DocumentAttachmentRef | null>(null);
  const [uploadingReceiveFile, setUploadingReceiveFile] = useState(false);
  const receiveFileRef = useRef<HTMLInputElement>(null);
  const [receivingBusy, setReceivingBusy] = useState(false);
  const [recentlyMinted, setRecentlyMinted] = useState<{ units: PartUnit[]; title: string } | null>(null);
  const [printBatchUnits, setPrintBatchUnits] = useState<{ units: PartUnit[]; title: string } | null>(null);

  // AI Invoice upload & source invoice viewer
  const [showAiInvoice, setShowAiInvoice] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<{
    id: string;
    filename?: string | null;
    mime_type?: string | null;
  } | null>(null);

  // Print PO sheet & Admin delete confirmation
  const [printPo, setPrintPo] = useState<PurchaseOrder | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PurchaseOrder | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);

  useBackLayer({
    open: showCreate,
    id: "po-create-modal",
    onClose: () => setShowCreate(false),
    disabled: submittingPo,
  });

  useBackLayer({
    open: Boolean(receiveTarget) && !previewAttachment,
    id: "po-receive-modal",
    onClose: () => setReceiveTarget(null),
    disabled: receivingBusy || uploadingReceiveFile,
  });

  const defaultWarehouseId =
    locations.find((l) => l.type === "warehouse")?.id || locations[0]?.id || "";

  const loadPurchaseOrders = async (status = statusFilter) => {
    setLoading(true);
    try {
      const qs = status ? `?status=${encodeURIComponent(status)}` : "";
      const res = await api<{ purchase_orders: PurchaseOrder[] }>("GET", `/api/purchase-orders${qs}`);
      setOrders(res.purchase_orders || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadPurchaseOrders(statusFilter);
  }, [statusFilter]);

  useEffect(() => {
    if (!prefill) return;
    setVendorName(prefill.vendor_name || "");
    setVendorContact("");
    setVendorEmail("");
    setDestinationId(prefill.destination_location_id || defaultWarehouseId);
    setExpectedDate("");
    setTaxAmount("0");
    setShippingCost("0");
    setPoNotes(prefill.notes || "");
    setLines(prefill.items.length > 0 ? prefill.items : [createEmptyLine()]);
    setShowCreate(true);
    onClearPrefill();
  }, [prefill]);

  const openBlankCreate = () => {
    setVendorName("");
    setVendorContact("");
    setVendorEmail("");
    setDestinationId(defaultWarehouseId);
    setExpectedDate("");
    setTaxAmount("0");
    setShippingCost("0");
    setPoNotes("");
    setLines([createEmptyLine()]);
    setShowCreate(true);
  };

  const updateLine = (idx: number, patch: Partial<DraftPoLine>) => {
    setLines((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const handleMaterialSelect = (idx: number, materialId: string) => {
    const mat = materials.find((m) => m.id === materialId);
    if (!mat) {
      updateLine(idx, { material_id: "" });
      return;
    }
    updateLine(idx, {
      material_id: mat.id,
      part_name: mat.name,
      part_number: mat.part_number || mat.sku || "",
      unit_cost: Number(mat.unit_cost || 0).toFixed(2),
    });
  };

  const draftSubtotal = lines.reduce(
    (sum, l) => sum + (parseFloat(l.qty_ordered) || 0) * (parseFloat(l.unit_cost) || 0),
    0,
  );
  const draftTotal =
    draftSubtotal + (parseFloat(taxAmount) || 0) + (parseFloat(shippingCost) || 0);

  const handleCreatePo = async (submitNow: boolean) => {
    if (!vendorName.trim()) {
      setError("Enter a vendor or supplier name.");
      return;
    }
    const validItems = lines
      .map((l) => ({
        material_id: l.material_id || null,
        parts_order_id: l.parts_order_id || null,
        part_name: l.part_name.trim(),
        part_number: l.part_number.trim() || undefined,
        qty_ordered: parseFloat(l.qty_ordered) || 0,
        unit_cost: Math.max(0, parseFloat(l.unit_cost) || 0),
      }))
      .filter((l) => l.part_name && l.qty_ordered > 0);

    if (validItems.length === 0) {
      setError("Add at least one line item with a part name and quantity greater than 0.");
      return;
    }

    setSubmittingPo(true);
    setBanner(null);
    try {
      const res = await api<{ purchase_order: PurchaseOrder }>("POST", "/api/purchase-orders", {
        vendor_name: vendorName.trim(),
        vendor_contact: vendorContact.trim() || undefined,
        vendor_email: vendorEmail.trim() || undefined,
        destination_location_id: destinationId || null,
        expected_date: expectedDate || undefined,
        tax_amount: Math.max(0, parseFloat(taxAmount) || 0),
        shipping_cost: Math.max(0, parseFloat(shippingCost) || 0),
        notes: poNotes.trim() || undefined,
        submit_now: submitNow,
        items: validItems,
      });
      setShowCreate(false);
      setBanner(
        submitNow
          ? `${res.purchase_order.identifier} created & submitted to ${res.purchase_order.vendor_name}.`
          : `${res.purchase_order.identifier} saved as draft.`,
      );
      await Promise.all([loadPurchaseOrders(statusFilter), onAfterStockChange()]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmittingPo(false);
    }
  };

  const handleStatusUpdate = async (po: PurchaseOrder, nextStatus: PurchaseOrderStatus) => {
    setBusyId(po.id);
    setBanner(null);
    try {
      await api("PUT", `/api/purchase-orders/${po.id}`, { status: nextStatus });
      setBanner(
        nextStatus === "submitted"
          ? `${po.identifier} submitted to ${po.vendor_name}. Linked part requests marked ordered.`
          : `${po.identifier} marked ${nextStatus}.`,
      );
      await Promise.all([loadPurchaseOrders(statusFilter), onAfterStockChange()]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const openReceiveModal = (po: PurchaseOrder) => {
    const initial: Record<string, string> = {};
    for (const it of po.items) {
      const rem = Math.max(0, Number(it.qty_ordered) - Number(it.qty_received));
      initial[it.id] = rem > 0 ? String(rem) : "0";
    }
    setReceiveQtys(initial);
    setReceiveLocationId(po.destination_location_id || defaultWarehouseId);
    setReceiveInvoiceNo(po.vendor_invoice_number || "");
    setReceiveAttachment(
      po.attachment_id
        ? {
            id: po.attachment_id,
            record_type: "purchase_order",
            record_id: po.id,
            filename: po.attachment_filename || "invoice",
            mime_type: po.attachment_mime_type || "application/pdf",
            byte_size: 0,
            url: `/api/attachments/${po.attachment_id}`,
            created_at: po.created_at,
          }
        : null,
    );
    setReceiveTarget(po);
  };

  const handleUploadPoReceiveFile = async (file: File | undefined) => {
    if (!file || uploadingReceiveFile) return;
    const mime = file.type.toLowerCase();
    if (!["application/pdf", "image/png", "image/jpeg", "image/webp"].includes(mime)) {
      setError("Attach a PDF, PNG, JPEG, or WebP invoice file.");
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setError("Attachment must be under 15 MB.");
      return;
    }
    setUploadingReceiveFile(true);
    try {
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("Could not read file."));
        reader.onload = () => {
          const s = String(reader.result || "");
          const idx = s.indexOf("base64,");
          if (idx === -1) return reject(new Error("Unsupported file encoding."));
          resolve(s.slice(idx + 7));
        };
        reader.readAsDataURL(file);
      });
      const res = await api<{ attachment: DocumentAttachmentRef }>("POST", "/api/attachments", {
        file_name: file.name,
        mime_type: mime,
        data_base64: dataBase64,
        record_type: "purchase_order",
        record_id: receiveTarget?.id || "",
      });
      setReceiveAttachment(res.attachment);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploadingReceiveFile(false);
    }
  };

  const handleConfirmReceive = async (e: Event) => {
    e.preventDefault();
    if (!receiveTarget) return;
    const payloadLines = receiveTarget.items
      .map((it) => ({
        item_id: it.id,
        receive_qty: Math.max(0, parseFloat(receiveQtys[it.id] || "0") || 0),
      }))
      .filter((l) => l.receive_qty > 0);

    if (payloadLines.length === 0) {
      setError("Enter a quantity greater than 0 for at least one line item.");
      return;
    }

    setReceivingBusy(true);
    setBanner(null);
    setRecentlyMinted(null);
    try {
      const res = await api<{ purchase_order: PurchaseOrder; minted_units?: PartUnit[] }>(
        "POST",
        `/api/purchase-orders/${receiveTarget.id}/receive`,
        {
          location_id: receiveLocationId || null,
          vendor_invoice_number: receiveInvoiceNo.trim() || undefined,
          attachment_id: receiveAttachment?.id || null,
          lines: payloadLines,
        },
      );
      setReceiveTarget(null);
      setReceiveAttachment(null);
      const minted = res.minted_units || [];
      if (minted.length > 0) {
        setRecentlyMinted({
          units: minted,
          title: `${res.purchase_order.identifier} · ${minted.length} Received P-Unit Label${minted.length === 1 ? "" : "s"}`,
        });
      }
      setBanner(
        res.purchase_order.status === "received"
          ? `${res.purchase_order.identifier} fully received (${minted.length} P-unit${minted.length === 1 ? "" : "s"} generated)${receiveInvoiceNo.trim() ? ` · Dist. Inv #${receiveInvoiceNo.trim()}` : ""}.`
          : `Partial receipt recorded for ${res.purchase_order.identifier} (${minted.length} P-unit${minted.length === 1 ? "" : "s"} generated).`,
      );
      await Promise.all([loadPurchaseOrders(statusFilter), onAfterStockChange()]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setReceivingBusy(false);
    }
  };

  const handleDeletePo = async () => {
    if (!deleteTarget) return;
    setDeletingBusy(true);
    try {
      await api("DELETE", `/api/purchase-orders/${deleteTarget.id}`);
      setOrders((prev) => prev.filter((o) => o.id !== deleteTarget.id));
      setDeleteTarget(null);
      setBanner(`Deleted ${deleteTarget.identifier}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setDeletingBusy(false);
    }
  };

  const handlePrintPo = (po: PurchaseOrder) => {
    setPrintPo(po);
    window.setTimeout(() => window.print(), 120);
  };

  const getReceiveProgress = (po: PurchaseOrder) => {
    const ordered = po.items.reduce((s, it) => s + Number(it.qty_ordered || 0), 0);
    const received = po.items.reduce((s, it) => s + Number(it.qty_received || 0), 0);
    return { ordered, received };
  };

  const openPoCount = orders.filter((o) => o.status === "draft" || o.status === "submitted" || o.status === "partial").length;

  return (
    <div>
      {banner && (
        <div class="settings-saved-banner" role="status" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <CheckCircle2 size={16} />
            <span>{banner}</span>
          </div>
          {recentlyMinted && recentlyMinted.units.length > 0 && (
            <button
              type="button"
              class="btn btn-sm btn-primary"
              onClick={() => setPrintBatchUnits(recentlyMinted)}
            >
              <QrCode size={13} /> Print {recentlyMinted.units.length} P-xxxx QR Label{recentlyMinted.units.length === 1 ? "" : "s"}
            </button>
          )}
        </div>
      )}

      {!canManage && (
        <div class="rbac-notice-strip">
          <span>Purchase orders require Dispatcher or Admin PIN access.</span>
          <button type="button" class="btn btn-sm" onClick={openAuthModal}>
            Switch Staff PIN
          </button>
        </div>
      )}

      <div class="suite-toolbar">
        <div class="suite-filter-tabs" role="tablist">
          {PO_STATUS_TABS.map((f) => (
            <button
              key={f.value || "all"}
              type="button"
              role="tab"
              aria-selected={statusFilter === f.value}
              class={`suite-tab${statusFilter === f.value ? " active" : ""}`}
              onClick={() => setStatusFilter(f.value)}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div class="action-btns">
          <span class="text-muted tabular-nums" style={{ marginRight: 6 }}>
            {openPoCount} open {openPoCount === 1 ? "PO" : "POs"}
          </span>
          {canManage && (
            <>
              <button type="button" class="btn btn-sm" onClick={() => setShowAiInvoice(true)}>
                <FileUp size={14} /> Upload Invoice PDF / Image
              </button>
              <button type="button" class="btn btn-primary btn-sm" onClick={openBlankCreate}>
                <Plus size={14} /> New Purchase Order
              </button>
            </>
          )}
        </div>
      </div>

      {loading ? (
        <div class="loading-text">Loading purchase orders...</div>
      ) : orders.length === 0 ? (
        <div class="empty-state">
          <p>No purchase orders match this filter.</p>
          {canManage && (
            <button type="button" class="btn btn-primary" onClick={openBlankCreate}>
              <Plus size={15} /> Create First Purchase Order
            </button>
          )}
        </div>
      ) : (
        <>
          <div class="table-scroll desktop-only-table">
            <table class="table">
              <thead>
                <tr>
                  <th>PO #</th>
                  <th>Vendor &amp; Lines</th>
                  <th>Receive To</th>
                  <th>Received</th>
                  <th class="text-right">Total</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((po) => {
                  const prog = getReceiveProgress(po);
                  const canReceive = po.status === "draft" || po.status === "submitted" || po.status === "partial";
                  const canDelete = isAdmin && (po.status === "draft" || po.status === "cancelled");
                  return (
                    <tr key={po.id} class="table-row">
                      <td>
                        <span class="identifier">{po.identifier}</span>
                        {po.expected_date && (
                          <div class="text-muted tabular-nums" style={{ fontSize: "11.5px" }}>
                            ETA {po.expected_date}
                          </div>
                        )}
                      </td>
                      <td>
                        <div class="text-bold">{po.vendor_name}</div>
                        {po.vendor_invoice_number && (
                          <div class="mono-num text-muted" style={{ fontSize: "11.5px" }}>
                            Dist. Inv #{po.vendor_invoice_number}
                          </div>
                        )}
                        <div class="text-muted" style={{ fontSize: "12px" }}>
                          {po.items.length} {po.items.length === 1 ? "line" : "lines"}
                          {po.items[0] ? ` · ${po.items[0].part_number || po.items[0].part_name}` : ""}
                          {po.items.length > 1 ? ` +${po.items.length - 1} more` : ""}
                        </div>
                        {po.items.some((it) => it.job_identifier) && (
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 3 }}>
                            {po.items
                              .filter((it) => it.job_id && it.job_identifier)
                              .map((it) => (
                                <button
                                  key={it.id}
                                  type="button"
                                  class="link-btn"
                                  style={{ fontSize: "11.5px" }}
                                  onClick={() => navigate(`/jobs/${it.job_id}`)}
                                >
                                  {it.job_identifier} <ExternalLink size={11} />
                                </button>
                              ))}
                          </div>
                        )}
                      </td>
                      <td>{po.destination_location_name || "Main Warehouse"}</td>
                      <td class="tabular-nums">
                        {prog.received} / {prog.ordered}
                      </td>
                      <td class="text-right text-bold tabular-nums">
                        {cur}{Number(po.total || 0).toFixed(2)}
                      </td>
                      <td>
                        <span class={`parts-status-tag tone-${po.status === "submitted" ? "ordered" : po.status === "partial" ? "requested" : po.status}`}>
                          {po.status}
                        </span>
                      </td>
                      <td>
                        <div class="action-btns">
                          {po.status === "draft" && canManage && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              disabled={busyId === po.id}
                              onClick={() => void handleStatusUpdate(po, "submitted")}
                            >
                              <Send size={13} /> Submit
                            </button>
                          )}
                          {canReceive && canManage && (
                            <button
                              type="button"
                              class="btn btn-sm btn-primary"
                              disabled={busyId === po.id}
                              onClick={() => openReceiveModal(po)}
                            >
                              <PackageCheck size={13} /> Receive Stock
                            </button>
                          )}
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => handlePrintPo(po)}
                            title="Print or Save Supplier PO as PDF"
                          >
                            <Printer size={13} /> Print
                          </button>
                          {po.attachment_id && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() =>
                                setPreviewAttachment({
                                  id: po.attachment_id!,
                                  filename: po.attachment_filename || `${po.identifier}-invoice`,
                                  mime_type: po.attachment_mime_type,
                                })
                              }
                            >
                              <FileText size={13} /> Invoice
                            </button>
                          )}
                          {po.status !== "received" && po.status !== "cancelled" && canManage && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              disabled={busyId === po.id}
                              onClick={() => void handleStatusUpdate(po, "cancelled")}
                            >
                              Cancel
                            </button>
                          )}
                          {canDelete && (
                            <button
                              type="button"
                              class="btn-icon danger"
                              aria-label={`Delete ${po.identifier}`}
                              onClick={() => setDeleteTarget(po)}
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div class="mobile-card-list">
            {orders.map((po) => {
              const prog = getReceiveProgress(po);
              const canReceive = po.status === "draft" || po.status === "submitted" || po.status === "partial";
              const canDelete = isAdmin && (po.status === "draft" || po.status === "cancelled");
              return (
                <div key={po.id} class="mobile-record-card">
                  <div class="mobile-record-top">
                    <span class="identifier">{po.identifier}</span>
                    <span class={`parts-status-tag tone-${po.status === "submitted" ? "ordered" : po.status === "partial" ? "requested" : po.status}`}>
                      {po.status}
                    </span>
                  </div>
                  <div class="mobile-record-title">{po.vendor_name}</div>
                  <div class="mobile-record-meta">
                    {po.destination_location_name || "Main Warehouse"} · {prog.received}/{prog.ordered} units received
                    {po.expected_date ? ` · ETA ${po.expected_date}` : ""}
                  </div>
                  <div class="mobile-record-foot">
                    <span class="text-muted">
                      {po.items.length} {po.items.length === 1 ? "line" : "lines"}
                    </span>
                    <strong class="tabular-nums">{cur}{Number(po.total || 0).toFixed(2)}</strong>
                  </div>
                  <div class="mobile-record-actions">
                    {po.status === "draft" && canManage && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={busyId === po.id}
                        onClick={() => void handleStatusUpdate(po, "submitted")}
                      >
                        Submit PO
                      </button>
                    )}
                    {canReceive && canManage && (
                      <button
                        type="button"
                        class="btn btn-sm btn-primary"
                        onClick={() => openReceiveModal(po)}
                      >
                        <PackageCheck size={13} /> Receive
                      </button>
                    )}
                    <button type="button" class="btn btn-sm" onClick={() => handlePrintPo(po)}>
                      <Printer size={13} /> Print
                    </button>
                    {po.attachment_id && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() =>
                          setPreviewAttachment({
                            id: po.attachment_id!,
                            filename: po.attachment_filename || `${po.identifier}-invoice`,
                            mime_type: po.attachment_mime_type,
                          })
                        }
                      >
                        <FileText size={13} /> Invoice
                      </button>
                    )}
                    {canDelete && (
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        onClick={() => setDeleteTarget(po)}
                      >
                        <Trash2 size={13} /> Delete
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* New Purchase Order Modal */}
      {showCreate && (
        <div class="modal-overlay" onClick={() => !submittingPo && setShowCreate(false)}>
          <div class="modal modal-lg" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>New Vendor Purchase Order</h2>
              <button
                type="button"
                class="btn-icon"
                onClick={() => !submittingPo && setShowCreate(false)}
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
            <div class="modal-body">
              <div class="form-grid">
                <div class="form-group">
                  <label>Vendor / Supplier *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Johnstone Supply"
                    value={vendorName}
                    onInput={(e) => setVendorName((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Receive To Location</label>
                  <select
                    value={destinationId}
                    onChange={(e) => setDestinationId((e.target as HTMLSelectElement).value)}
                  >
                    {locations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div class="form-group">
                  <label>Vendor Contact</label>
                  <input
                    type="text"
                    placeholder="Rep name or phone"
                    value={vendorContact}
                    onInput={(e) => setVendorContact((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Vendor Email</label>
                  <input
                    type="email"
                    placeholder="orders@supplier.com"
                    value={vendorEmail}
                    onInput={(e) => setVendorEmail((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Expected Delivery Date</label>
                  <input
                    type="date"
                    value={expectedDate}
                    onInput={(e) => setExpectedDate((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Tax ({cur})</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={taxAmount}
                    onInput={(e) => setTaxAmount((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Shipping ({cur})</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={shippingCost}
                    onInput={(e) => setShippingCost((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Notes</label>
                  <input
                    type="text"
                    placeholder="Will-call instructions, quote #..."
                    value={poNotes}
                    onInput={(e) => setPoNotes((e.target as HTMLInputElement).value)}
                  />
                </div>
              </div>

              <div class="po-lines-header">
                <strong>Order Line Items</strong>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => setLines((prev) => [...prev, createEmptyLine()])}
                >
                  <Plus size={13} /> Add Line
                </button>
              </div>

              <div class="po-lines-stack">
                {lines.map((line, idx) => (
                  <div key={idx} class="po-draft-line">
                    <div class="po-draft-line-top">
                      <select
                        value={line.material_id}
                        onChange={(e) => handleMaterialSelect(idx, (e.target as HTMLSelectElement).value)}
                      >
                        <option value="">Custom / non-catalog part...</option>
                        {materials.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name} {m.part_number || m.sku ? `(${m.part_number || m.sku})` : ""}
                          </option>
                        ))}
                      </select>
                      {line.job_identifier && (
                        <span class="po-job-tag">For {line.job_identifier}</span>
                      )}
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
                    </div>
                    <div class="po-draft-line-grid">
                      <input
                        type="text"
                        placeholder="Part name *"
                        value={line.part_name}
                        onInput={(e) => updateLine(idx, { part_name: (e.target as HTMLInputElement).value })}
                      />
                      <input
                        type="text"
                        placeholder="OEM #"
                        value={line.part_number}
                        onInput={(e) => updateLine(idx, { part_number: (e.target as HTMLInputElement).value })}
                      />
                      <input
                        type="number"
                        min="0.1"
                        step="0.1"
                        placeholder="Qty"
                        value={line.qty_ordered}
                        onInput={(e) => updateLine(idx, { qty_ordered: (e.target as HTMLInputElement).value })}
                      />
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder={`Cost (${cur})`}
                        value={line.unit_cost}
                        onInput={(e) => updateLine(idx, { unit_cost: (e.target as HTMLInputElement).value })}
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div class="po-total-summary tabular-nums">
                <span>Subtotal: {cur}{draftSubtotal.toFixed(2)}</span>
                <strong>PO Total: {cur}{draftTotal.toFixed(2)}</strong>
              </div>

              <div class="modal-footer">
                <button
                  type="button"
                  class="btn"
                  disabled={submittingPo}
                  onClick={() => setShowCreate(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="btn"
                  disabled={submittingPo}
                  onClick={() => void handleCreatePo(false)}
                >
                  Save Draft
                </button>
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={submittingPo}
                  onClick={() => void handleCreatePo(true)}
                >
                  <Send size={14} /> {submittingPo ? "Submitting..." : "Create & Submit PO"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Receive Stock Modal */}
      {receiveTarget && (
        <div class="modal-overlay" onClick={() => !receivingBusy && setReceiveTarget(null)}>
          <div class="modal modal-lg" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Receive Stock · {receiveTarget.identifier}</h2>
              <button
                type="button"
                class="btn-icon"
                onClick={() => !receivingBusy && setReceiveTarget(null)}
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
            <form class="modal-body" onSubmit={(e) => void handleConfirmReceive(e)}>
              <div class="form-grid" style={{ marginBottom: "12px" }}>
                <div class="form-group">
                  <label>Stock Into Warehouse / Van</label>
                  <select
                    value={receiveLocationId}
                    onChange={(e) => setReceiveLocationId((e.target as HTMLSelectElement).value)}
                  >
                    {locations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div class="form-group">
                  <label>Distributor Invoice #</label>
                  <input
                    type="text"
                    class="mono-num"
                    placeholder="e.g. MAR-849201 (stamped on all P-xxxx units)"
                    value={receiveInvoiceNo}
                    onInput={(e) => setReceiveInvoiceNo((e.target as HTMLInputElement).value)}
                  />
                </div>
              </div>

              <div class="po-lines-header">
                <strong>Line Quantities to Receive Now</strong>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    const next: Record<string, string> = {};
                    for (const it of receiveTarget.items) {
                      next[it.id] = String(Math.max(0, Number(it.qty_ordered) - Number(it.qty_received)));
                    }
                    setReceiveQtys(next);
                  }}
                >
                  <ClipboardCheck size={13} /> Fill Remaining
                </button>
              </div>

              <div class="po-receive-list">
                {receiveTarget.items.map((it) => {
                  const remaining = Math.max(0, Number(it.qty_ordered) - Number(it.qty_received));
                  return (
                    <div key={it.id} class="po-receive-row">
                      <div class="po-receive-info">
                        <strong>{it.part_name}</strong>
                        <span class="text-muted tabular-nums" style={{ fontSize: "12px" }}>
                          {it.part_number ? `OEM ${it.part_number} · ` : ""}
                          Ordered {it.qty_ordered} · Received {it.qty_received} · Remaining {remaining}
                          {it.job_identifier ? ` · Linked to ${it.job_identifier}` : ""}
                        </span>
                      </div>
                      <input
                        type="number"
                        min="0"
                        max={remaining}
                        step="0.1"
                        disabled={remaining <= 0}
                        class="inline-input tabular-nums"
                        style={{ width: "92px" }}
                        value={receiveQtys[it.id] ?? "0"}
                        onInput={(e) =>
                          setReceiveQtys((prev) => ({
                            ...prev,
                            [it.id]: (e.target as HTMLInputElement).value,
                          }))
                        }
                      />
                    </div>
                  );
                })}
              </div>

              <div class="form-group" style={{ marginBottom: "12px" }}>
                <label>Attach Distributor Invoice PDF / Image (Optional Reference)</label>
                <input
                  ref={receiveFileRef}
                  type="file"
                  accept="application/pdf,image/png,image/jpeg,image/webp"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const inp = e.target as HTMLInputElement;
                    void handleUploadPoReceiveFile(inp.files?.[0]);
                    inp.value = "";
                  }}
                />
                {receiveAttachment ? (
                  <div class="ai-attachment-strip">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                      <FileText size={14} /> <strong>{receiveAttachment.filename}</strong>
                    </span>
                    <div class="action-btns">
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() =>
                          setPreviewAttachment({
                            id: receiveAttachment.id,
                            filename: receiveAttachment.filename,
                            mime_type: receiveAttachment.mime_type,
                          })
                        }
                      >
                        Preview
                      </button>
                      <button type="button" class="btn btn-sm" onClick={() => setReceiveAttachment(null)}>
                        Detach
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={uploadingReceiveFile}
                    onClick={() => receiveFileRef.current?.click()}
                  >
                    <FileUp size={13} /> {uploadingReceiveFile ? "Uploading..." : "Attach Invoice PDF / Image"}
                  </button>
                )}
              </div>

              <div class="modal-footer">
                <button
                  type="button"
                  class="btn"
                  disabled={receivingBusy}
                  onClick={() => setReceiveTarget(null)}
                >
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={receivingBusy}>
                  <PackageCheck size={14} /> {receivingBusy ? "Recording Receipt..." : "Confirm Receipt & Restock"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Printable Supplier Purchase Order Sheet */}
      {printPo && (
        <div class="portal-print-sheet">
          <div class="portal-print-head">
            <div>
              <h1>PURCHASE ORDER {printPo.identifier}</h1>
              <p>
                {workspace.company_name}
                {workspace.support_phone || workspace.support_email
                  ? ` · ${[workspace.support_phone, workspace.support_email].filter(Boolean).join(" · ")}`
                  : ""}
              </p>
            </div>
            <div style={{ textAlign: "right" }}>
              <div><strong>Vendor:</strong> {printPo.vendor_name}</div>
              {printPo.vendor_contact && <div>Attn: {printPo.vendor_contact}</div>}
              {printPo.vendor_email && <div>{printPo.vendor_email}</div>}
              <div>Ship To: {printPo.destination_location_name || "Main Warehouse"}</div>
              {printPo.expected_date && <div>Expected: {printPo.expected_date}</div>}
            </div>
          </div>
          <table class="table" style={{ marginTop: 16 }}>
            <thead>
              <tr>
                <th>Part</th>
                <th>OEM #</th>
                <th class="text-right">Qty</th>
                <th class="text-right">Unit Cost</th>
                <th class="text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {printPo.items.map((it) => (
                <tr key={it.id}>
                  <td>{it.part_name}</td>
                  <td class="tabular-nums">{it.part_number || "—"}</td>
                  <td class="text-right tabular-nums">{it.qty_ordered}</td>
                  <td class="text-right tabular-nums">{cur}{Number(it.unit_cost || 0).toFixed(2)}</td>
                  <td class="text-right tabular-nums">{cur}{Number(it.total || 0).toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4} class="text-right">Subtotal</td>
                <td class="text-right tabular-nums">{cur}{Number(printPo.subtotal || 0).toFixed(2)}</td>
              </tr>
              {printPo.tax_amount > 0 && (
                <tr>
                  <td colSpan={4} class="text-right">Tax</td>
                  <td class="text-right tabular-nums">{cur}{Number(printPo.tax_amount || 0).toFixed(2)}</td>
                </tr>
              )}
              {printPo.shipping_cost > 0 && (
                <tr>
                  <td colSpan={4} class="text-right">Shipping</td>
                  <td class="text-right tabular-nums">{cur}{Number(printPo.shipping_cost || 0).toFixed(2)}</td>
                </tr>
              )}
              <tr>
                <td colSpan={4} class="text-right text-bold">Total</td>
                <td class="text-right text-bold tabular-nums">{cur}{Number(printPo.total || 0).toFixed(2)}</td>
              </tr>
            </tfoot>
          </table>
          {printPo.notes && <p style={{ marginTop: 14 }}><strong>Notes:</strong> {printPo.notes}</p>}
        </div>
      )}

      {deleteTarget && (
        <ConfirmDeleteModal
          title="Delete Purchase Order"
          itemName={`${deleteTarget.identifier} (${deleteTarget.vendor_name})`}
          description="This draft or cancelled purchase order and its line items will be permanently removed."
          confirmLabel="Delete PO"
          countdownSeconds={3}
          busy={deletingBusy}
          onConfirm={handleDeletePo}
          onCancel={() => !deletingBusy && setDeleteTarget(null)}
        />
      )}

      {printBatchUnits && (
        <QrLabelModal
          target={{ kind: "unit_batch", units: printBatchUnits.units, title: printBatchUnits.title }}
          onClose={() => setPrintBatchUnits(null)}
        />
      )}

      {showAiInvoice && (
        <AiInvoiceModal
          materials={materials}
          locations={locations}
          onClose={() => setShowAiInvoice(false)}
          onApproved={async ({ units, box }) => {
            setBanner(
              `Approved invoice intake: minted ${units.length} P-unit${units.length === 1 ? "" : "s"}${
                box ? ` packed into ${box.identifier}` : ""
              }.`,
            );
            if (units.length > 0) {
              setRecentlyMinted({
                units,
                title: `Invoice Intake · ${units.length} Received P-Unit Label${units.length === 1 ? "" : "s"}`,
              });
            }
            await Promise.all([loadPurchaseOrders(statusFilter), onAfterStockChange()]);
          }}
          onPrintBatch={(units, title) => setPrintBatchUnits({ units, title })}
          onSwitchToManual={(fallback) => {
            setShowAiInvoice(false);
            if (fallback.prefill?.distributorName) setVendorName(fallback.prefill.distributorName);
            setShowCreate(true);
          }}
        />
      )}

      {previewAttachment && (
        <AttachmentPreviewModal
          attachmentId={previewAttachment.id}
          filename={previewAttachment.filename}
          mimeType={previewAttachment.mime_type}
          onClose={() => setPreviewAttachment(null)}
        />
      )}
    </div>
  );
}
