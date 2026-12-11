import { useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  BellRing,
  CheckCircle2,
  ClipboardList,
  ExternalLink,
  FileSpreadsheet,
  Package,
  Plus,
  ShoppingCart,
  Truck,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import type { PartsOrder, StockLocation } from "../types";
import { StatusBadge } from "./status-badge";
import { PurchaseOrdersPanel, type PoPrefillPayload } from "./purchase-orders-panel";

const STATUS_FILTERS: Array<{ value: string; label: string }> = [
  { value: "", label: "All Requests" },
  { value: "requested", label: "Requested" },
  { value: "ordered", label: "Ordered" },
  { value: "received", label: "Received" },
];

export function PartsQueueView() {
  const { jobs, materials, navigate, setError, refresh } = useApp();
  const [activeTab, setActiveTab] = useState<"requests" | "purchase-orders">("requests");
  const [orders, setOrders] = useState<PartsOrder[]>([]);
  const [locations, setLocations] = useState<StockLocation[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [poPrefill, setPoPrefill] = useState<PoPrefillPayload | null>(null);

  const [newForm, setNewForm] = useState({
    job_id: "",
    material_id: "",
    part_name: "",
    part_number: "",
    quantity: "1",
    supplier: "",
    notes: "",
  });

  const loadOrders = async (status = statusFilter) => {
    setLoading(true);
    try {
      const qs = status ? `?status=${encodeURIComponent(status)}` : "";
      const [ordersRes, locRes] = await Promise.all([
        api<{ orders: PartsOrder[] }>("GET", `/api/parts-orders${qs}`),
        api<{ locations: StockLocation[] }>("GET", "/api/inventory/locations"),
      ]);
      setOrders(ordersRes.orders || []);
      setLocations(locRes.locations || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadOrders(statusFilter);
  }, [statusFilter]);

  const handleUpdateOrder = async (
    order: PartsOrder,
    patch: { status?: PartsOrder["status"]; supplier?: string; notes?: string; acknowledge_dispatch?: boolean },
  ) => {
    setBusyId(order.id);
    setBanner(null);
    try {
      await api("PUT", `/api/parts-orders/${order.id}`, patch);
      if (patch.status === "received") {
        setBanner(
          `Received ${order.quantity}× ${order.part_name}. Inventory restocked & dispatch alerted for ${order.job_identifier || "waiting job"}.`,
        );
        await refresh();
      }
      await loadOrders(statusFilter);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateOrder = async (e: Event) => {
    e.preventDefault();
    if (!newForm.job_id || !newForm.part_name.trim()) {
      setError("Select a job and enter the part name.");
      return;
    }
    try {
      await api("POST", "/api/parts-orders", {
        job_id: newForm.job_id,
        material_id: newForm.material_id || null,
        part_name: newForm.part_name.trim(),
        part_number: newForm.part_number.trim() || undefined,
        quantity: parseFloat(newForm.quantity) || 1,
        supplier: newForm.supplier.trim() || undefined,
        notes: newForm.notes.trim() || undefined,
      });
      setNewForm({ job_id: "", material_id: "", part_name: "", part_number: "", quantity: "1", supplier: "", notes: "" });
      setShowNew(false);
      setBanner("Part added to queue and waiting job moved to Parts Pending.");
      await Promise.all([loadOrders(statusFilter), refresh()]);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleBundleIntoPo = () => {
    const picked = orders.filter((o) => selectedIds.includes(o.id) && o.status === "requested");
    if (picked.length === 0) return;
    const firstVendor = picked.find((p) => p.supplier?.trim())?.supplier?.trim() || "";
    const warehouseId = locations.find((l) => l.type === "warehouse")?.id || locations[0]?.id || "";
    setPoPrefill({
      vendor_name: firstVendor,
      destination_location_id: warehouseId,
      notes: `Bundled from Parts Queue (${picked.map((p) => p.job_identifier || "JOB").join(", ")})`,
      items: picked.map((p) => {
        const mat = p.material_id ? materials.find((m) => m.id === p.material_id) : undefined;
        return {
          material_id: p.material_id || "",
          parts_order_id: p.id,
          part_name: p.part_name,
          part_number: p.part_number || mat?.part_number || mat?.sku || "",
          qty_ordered: String(p.quantity || 1),
          unit_cost: mat ? Number(mat.unit_cost || 0).toFixed(2) : "0",
          job_identifier: p.job_identifier,
        };
      }),
    });
    setSelectedIds([]);
    setActiveTab("purchase-orders");
  };

  const pendingDispatchAlerts = orders.filter((o) => o.status === "received" && o.dispatch_notified === 1);
  const openCount = orders.filter((o) => o.status === "requested" || o.status === "ordered").length;
  const selectableSelectedCount = orders.filter((o) => selectedIds.includes(o.id) && o.status === "requested").length;

  return (
    <div class="page">
      <div class="page-header no-print">
        <div>
          <h1>Parts Queue &amp; Purchasing</h1>
          <p class="text-muted">
            Manage Parts Pending field requests, bundle Vendor Purchase Orders, and receive stock into warehouses or vans.
          </p>
        </div>
        <div class="page-header-right">
          <button type="button" class="btn" onClick={() => navigate("/materials")}>
            <Package size={15} /> Multi-Location Stock
          </button>
          {activeTab === "requests" && (
            <button type="button" class="btn btn-primary" onClick={() => setShowNew(true)}>
              <Plus size={15} /> Request Part
            </button>
          )}
        </div>
      </div>

      <nav class="settings-tabs no-print" aria-label="Parts and purchasing sections">
        <button
          type="button"
          class={`settings-tab-btn${activeTab === "requests" ? " active" : ""}`}
          aria-current={activeTab === "requests" ? "page" : undefined}
          onClick={() => setActiveTab("requests")}
        >
          <ClipboardList size={15} />
          <span>Part Requests</span>
        </button>
        <button
          type="button"
          class={`settings-tab-btn${activeTab === "purchase-orders" ? " active" : ""}`}
          aria-current={activeTab === "purchase-orders" ? "page" : undefined}
          onClick={() => setActiveTab("purchase-orders")}
        >
          <FileSpreadsheet size={15} />
          <span>Vendor Purchase Orders</span>
        </button>
      </nav>

      {pendingDispatchAlerts.length > 0 && (
        <div class="dispatch-alert-box no-print" role="status">
          <div class="dispatch-alert-head">
            <BellRing size={17} />
            <strong>
              {pendingDispatchAlerts.length} received {pendingDispatchAlerts.length === 1 ? "part is" : "parts are"} ready for return-visit scheduling
            </strong>
          </div>
          <div class="dispatch-alert-list">
            {pendingDispatchAlerts.map((o) => (
              <div key={o.id} class="dispatch-alert-row">
                <div>
                  <span class="identifier">{o.job_identifier}</span>{" "}
                  <strong>{o.customer_name || "Customer"}</strong> — {o.quantity}× {o.part_name}
                  {o.destination_location_name ? ` (stocked to ${o.destination_location_name})` : ""}
                </div>
                <div class="action-btns">
                  <button type="button" class="btn btn-sm btn-primary" onClick={() => navigate("/dispatch")}>
                    Schedule Return Visit
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={busyId === o.id}
                    onClick={() => void handleUpdateOrder(o, { acknowledge_dispatch: true })}
                  >
                    Dismiss Alert
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeTab === "purchase-orders" ? (
        <PurchaseOrdersPanel
          locations={locations}
          materials={materials}
          prefill={poPrefill}
          onClearPrefill={() => setPoPrefill(null)}
          onAfterStockChange={async () => {
            await Promise.all([loadOrders(statusFilter), refresh()]);
          }}
        />
      ) : (
        <>
          {banner && (
            <div class="settings-saved-banner" role="status">
              <CheckCircle2 size={16} />
              <span>{banner}</span>
            </div>
          )}

          <div class="suite-toolbar">
            <div class="suite-filter-tabs" role="tablist">
              {STATUS_FILTERS.map((f) => (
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
              {selectableSelectedCount > 0 && (
                <button type="button" class="btn btn-sm btn-primary" onClick={handleBundleIntoPo}>
                  <FileSpreadsheet size={14} /> Create PO ({selectableSelectedCount})
                </button>
              )}
              <div class="text-muted tabular-nums">
                {openCount} active {openCount === 1 ? "order" : "orders"}
              </div>
            </div>
          </div>

          {loading ? (
            <div class="loading-text">Loading parts order queue...</div>
          ) : orders.length === 0 ? (
            <div class="empty-state">
              <p>No parts orders match this filter.</p>
              <button type="button" class="btn btn-primary" onClick={() => setShowNew(true)}>
                <Plus size={15} /> Log Part Request
              </button>
            </div>
          ) : (
            <>
              <div class="table-scroll desktop-only-table">
                <table class="table">
                  <thead>
                    <tr>
                      <th style={{ width: 34 }}>PO</th>
                      <th>Part &amp; OEM #</th>
                      <th>Waiting Job</th>
                      <th>Destination</th>
                      <th>Supplier</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orders.map((order) => (
                      <tr key={order.id} class="table-row">
                        <td>
                          {order.status === "requested" ? (
                            <input
                              type="checkbox"
                              aria-label={`Select ${order.part_name} for purchase order`}
                              checked={selectedIds.includes(order.id)}
                              onChange={() => toggleSelected(order.id)}
                            />
                          ) : null}
                        </td>
                        <td>
                          <div class="text-bold">
                            {order.quantity}× {order.part_name}
                          </div>
                          <div class="text-muted tabular-nums" style={{ fontSize: "12px" }}>
                            {order.part_number ? `OEM ${order.part_number}` : "No OEM #"}
                            {order.notes ? ` · ${order.notes}` : ""}
                          </div>
                        </td>
                        <td>
                          <button
                            type="button"
                            class="link-btn"
                            onClick={() => navigate(`/jobs/${order.job_id}`)}
                          >
                            <span class="identifier">{order.job_identifier || "JOB"}</span>
                            <ExternalLink size={12} />
                          </button>
                          <div class="text-muted" style={{ fontSize: "12px" }}>
                            {order.customer_name || "—"}
                          </div>
                          {order.job_status && (
                            <div style={{ marginTop: "4px" }}>
                              <StatusBadge status={order.job_status as "parts_pending"} />
                            </div>
                          )}
                        </td>
                        <td>
                          <div>{order.destination_location_name || "Main Warehouse"}</div>
                          {order.technician_name && (
                            <div class="text-muted" style={{ fontSize: "12px" }}>Req by {order.technician_name}</div>
                          )}
                        </td>
                        <td>
                          <input
                            type="text"
                            class="inline-input"
                            style={{ width: "130px" }}
                            placeholder="Add supplier..."
                            value={order.supplier || ""}
                            onBlur={(e) => {
                              const val = (e.target as HTMLInputElement).value.trim();
                              if (val !== (order.supplier || "")) {
                                void handleUpdateOrder(order, { supplier: val });
                              }
                            }}
                          />
                        </td>
                        <td>
                          <span class={`parts-status-tag tone-${order.status}`}>
                            {order.status}
                          </span>
                        </td>
                        <td>
                          <div class="action-btns">
                            {order.status === "requested" && (
                              <button
                                type="button"
                                class="btn btn-sm"
                                disabled={busyId === order.id}
                                onClick={() => void handleUpdateOrder(order, { status: "ordered" })}
                              >
                                <ShoppingCart size={13} /> Mark Ordered
                              </button>
                            )}
                            {(order.status === "requested" || order.status === "ordered") && (
                              <button
                                type="button"
                                class="btn btn-sm btn-primary"
                                disabled={busyId === order.id}
                                onClick={() => void handleUpdateOrder(order, { status: "received" })}
                              >
                                <Truck size={13} /> Mark Received
                              </button>
                            )}
                            {order.status !== "received" && order.status !== "cancelled" && (
                              <button
                                type="button"
                                class="btn btn-sm"
                                disabled={busyId === order.id}
                                onClick={() => void handleUpdateOrder(order, { status: "cancelled" })}
                              >
                                Cancel
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div class="mobile-card-list">
                {orders.map((order) => (
                  <div key={order.id} class="mobile-record-card">
                    <div class="mobile-record-top">
                      <span class="identifier">{order.job_identifier || "JOB"}</span>
                      <span class={`parts-status-tag tone-${order.status}`}>{order.status}</span>
                    </div>
                    <div class="mobile-record-title">
                      {order.quantity}× {order.part_name}
                    </div>
                    <div class="mobile-record-meta">
                      {order.customer_name || "Customer"} · {order.destination_location_name || "Main Warehouse"}
                      {order.part_number ? ` · OEM ${order.part_number}` : ""}
                    </div>
                    <div class="mobile-record-actions">
                      {order.status === "requested" && (
                        <label class="po-mobile-check">
                          <input
                            type="checkbox"
                            checked={selectedIds.includes(order.id)}
                            onChange={() => toggleSelected(order.id)}
                          />
                          <span>Add to PO</span>
                        </label>
                      )}
                      {order.status === "requested" && (
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={busyId === order.id}
                          onClick={() => void handleUpdateOrder(order, { status: "ordered" })}
                        >
                          Mark Ordered
                        </button>
                      )}
                      {(order.status === "requested" || order.status === "ordered") && (
                        <button
                          type="button"
                          class="btn btn-sm btn-primary"
                          disabled={busyId === order.id}
                          onClick={() => void handleUpdateOrder(order, { status: "received" })}
                        >
                          <Truck size={13} /> Received
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {showNew && (
        <div class="modal-overlay" onClick={() => setShowNew(false)}>
          <div class="modal" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Request Out-of-Stock Part</h2>
              <button type="button" class="btn-icon" onClick={() => setShowNew(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <form class="modal-body" onSubmit={(e) => void handleCreateOrder(e)}>
              <div class="form-grid">
                <div class="form-group full-width">
                  <label>Waiting Job *</label>
                  <select
                    required
                    value={newForm.job_id}
                    onChange={(e) => setNewForm({ ...newForm, job_id: (e.target as HTMLSelectElement).value })}
                  >
                    <option value="">Select job...</option>
                    {jobs
                      .filter((j) => j.status !== "cancelled")
                      .map((j) => (
                        <option key={j.id} value={j.id}>
                          {j.identifier} — {j.customer_name || "Customer"} ({j.scheduled_date})
                        </option>
                      ))}
                  </select>
                </div>

                <div class="form-group full-width">
                  <label>Link Catalog Material (Optional)</label>
                  <select
                    value={newForm.material_id}
                    onChange={(e) => {
                      const mid = (e.target as HTMLSelectElement).value;
                      const mat = materials.find((m) => m.id === mid);
                      setNewForm({
                        ...newForm,
                        material_id: mid,
                        part_name: mat ? mat.name : newForm.part_name,
                        part_number: mat ? mat.part_number || mat.sku || "" : newForm.part_number,
                      });
                    }}
                  >
                    <option value="">Custom / non-stock part</option>
                    {materials.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} {m.part_number || m.sku ? `(${m.part_number || m.sku})` : ""} — {m.in_stock} in stock
                      </option>
                    ))}
                  </select>
                </div>

                <div class="form-group">
                  <label>Part Name *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Carrier Condenser Fan Motor"
                    value={newForm.part_name}
                    onInput={(e) => setNewForm({ ...newForm, part_name: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label>OEM Part Number</label>
                  <input
                    type="text"
                    placeholder="e.g. HC39GE237"
                    value={newForm.part_number}
                    onInput={(e) => setNewForm({ ...newForm, part_number: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label>Quantity</label>
                  <input
                    type="number"
                    min="0.1"
                    step="0.1"
                    value={newForm.quantity}
                    onInput={(e) => setNewForm({ ...newForm, quantity: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label>Supplier</label>
                  <input
                    type="text"
                    placeholder="e.g. Johnstone Supply"
                    value={newForm.supplier}
                    onInput={(e) => setNewForm({ ...newForm, supplier: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group full-width">
                  <label>Notes</label>
                  <textarea
                    rows={2}
                    placeholder="Voltage, serial #, urgency..."
                    value={newForm.notes}
                    onInput={(e) => setNewForm({ ...newForm, notes: (e.target as HTMLTextAreaElement).value })}
                  />
                </div>
              </div>
              <div class="parts-pending-note">
                <AlertTriangle size={14} /> Submitting automatically sets the job status to <strong>Parts Pending</strong>.
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" onClick={() => setShowNew(false)}>Cancel</button>
                <button type="submit" class="btn btn-primary">Submit Request</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
