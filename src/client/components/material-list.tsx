import { useEffect, useState } from "preact/hooks";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { isOfflineReadUnavailable } from "../offline";
import { OfflineUnavailable } from "./offline-unavailable";
import { BarcodeScannerModal } from "./barcode-scanner-modal";
import { api } from "../api";
import type { StockLocation } from "../types";
import {
  AlertTriangle,
  ArrowRightLeft,
  ClipboardList,
  Edit3,
  Lock,
  Plus,
  QrCode,
  Trash2,
  Truck,
  Warehouse,
  X,
} from "lucide-preact";

interface StockMatrixItem {
  id: string;
  name: string;
  sku: string;
  part_number: string;
  unit: string;
  unit_cost: number;
  in_stock: number;
  reorder_point: number;
  by_location: Record<string, number>;
  low_stock: boolean;
}

export function MaterialList() {
  const {
    materials,
    technicianLookup,
    addMaterial,
    updateMaterial,
    deleteMaterial,
    canAdminDelete,
    openAuthModal,
    setError,
    liveDataLoaded,
    navigate,
    refresh,
  } = useApp();
  const { readOnly } = useConnectivity();

  const [locations, setLocations] = useState<StockLocation[]>([]);
  const [stockItems, setStockItems] = useState<StockMatrixItem[]>([]);
  const [assignedLocId, setAssignedLocId] = useState<string | null>(null);
  const [selectedLocId, setSelectedLocId] = useState<string>("all");

  const [showCreate, setShowCreate] = useState(false);
  const [showScanner, setShowScanner] = useState(false);
  const [showNewLoc, setShowNewLoc] = useState(false);
  const [transferModal, setTransferModal] = useState<{ item: StockMatrixItem } | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({
    name: "",
    sku: "",
    part_number: "",
    unit: "",
    unit_cost: 0,
    in_stock: 0,
    reorder_point: 5,
  });
  const [newForm, setNewForm] = useState({
    name: "",
    sku: "",
    part_number: "",
    unit: "ea",
    unit_cost: 0,
    in_stock: 0,
    reorder_point: 5,
  });

  const [locForm, setLocForm] = useState({
    name: "",
    type: "van" as "warehouse" | "van",
    technician_id: "",
    notes: "",
  });

  const [transferForm, setTransferForm] = useState({
    from_location_id: "",
    to_location_id: "",
    qty: "1",
  });

  const loadStockMatrix = async () => {
    try {
      const res = await api<{
        locations: StockLocation[];
        items: StockMatrixItem[];
        assigned_location_id: string | null;
      }>("GET", "/api/inventory/stock");
      setLocations(res.locations || []);
      setStockItems(res.items || []);
      setAssignedLocId(res.assigned_location_id || null);
      if (res.assigned_location_id && selectedLocId === "all") {
        setSelectedLocId(res.assigned_location_id);
      }
    } catch {
      // Fallback gracefully to base materials list if offline
    }
  };

  useEffect(() => {
    if (!readOnly) void loadStockMatrix();
  }, [materials.length, readOnly]);

  const startEdit = (m: {
    id: string;
    name: string;
    sku?: string;
    part_number?: string;
    unit: string;
    unit_cost: number;
    in_stock: number;
    reorder_point?: number;
  }) => {
    setEditForm({
      name: m.name,
      sku: m.sku || "",
      part_number: m.part_number || "",
      unit: m.unit,
      unit_cost: m.unit_cost,
      in_stock: m.in_stock,
      reorder_point: m.reorder_point ?? 5,
    });
    setEditingId(m.id);
  };

  const saveEdit = async (id: string) => {
    await updateMaterial(id, editForm);
    setEditingId(null);
    await loadStockMatrix();
  };

  const handleCreate = async () => {
    if (!newForm.name.trim()) {
      setError("Name is required");
      return;
    }
    await addMaterial(newForm);
    setNewForm({ name: "", sku: "", part_number: "", unit: "ea", unit_cost: 0, in_stock: 0, reorder_point: 5 });
    setShowCreate(false);
    await loadStockMatrix();
  };

  const handleCreateLocation = async (e: Event) => {
    e.preventDefault();
    if (!locForm.name.trim()) return;
    try {
      await api("POST", "/api/inventory/locations", {
        name: locForm.name.trim(),
        type: locForm.type,
        technician_id: locForm.type === "van" ? locForm.technician_id || null : null,
        notes: locForm.notes.trim() || undefined,
      });
      setLocForm({ name: "", type: "van", technician_id: "", notes: "" });
      setShowNewLoc(false);
      await loadStockMatrix();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleLocationQtyUpdate = async (materialId: string, locationId: string, quantity: number) => {
    try {
      await api("PUT", "/api/inventory/stock", {
        material_id: materialId,
        location_id: locationId,
        quantity: Math.max(0, quantity),
      });
      await Promise.all([loadStockMatrix(), refresh()]);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleTransfer = async (e: Event) => {
    e.preventDefault();
    if (!transferModal || !transferForm.from_location_id || !transferForm.to_location_id) return;
    if (transferForm.from_location_id === transferForm.to_location_id) {
      setError("Choose two different stock locations to transfer between.");
      return;
    }
    try {
      await api("PUT", "/api/inventory/stock", {
        material_id: transferModal.item.id,
        location_id: transferForm.from_location_id,
        quantity: 0,
        transfer_to_location_id: transferForm.to_location_id,
        transfer_qty: parseFloat(transferForm.qty) || 1,
      });
      setTransferModal(null);
      await Promise.all([loadStockMatrix(), refresh()]);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  if (isOfflineReadUnavailable(liveDataLoaded, readOnly)) {
    return (
      <div class="page">
        <div class="page-header">
          <h1>Materials &amp; Inventory</h1>
        </div>
        <OfflineUnavailable
          title="Materials"
          description="Inventory records stay off-device. Open Schedule to view saved visits and job packets."
        />
      </div>
    );
  }

  const displayItems: StockMatrixItem[] =
    stockItems.length > 0
      ? stockItems
      : materials.map((m) => ({
          id: m.id,
          name: m.name,
          sku: m.sku || "",
          part_number: m.part_number || "",
          unit: m.unit,
          unit_cost: m.unit_cost,
          in_stock: m.in_stock,
          reorder_point: m.reorder_point ?? 5,
          by_location: {},
          low_stock: m.in_stock <= (m.reorder_point ?? 5),
        }));

  const visibleLocations = assignedLocId
    ? locations.filter((l) => l.id === assignedLocId)
    : selectedLocId === "all"
      ? locations
      : locations.filter((l) => l.id === selectedLocId);

  const lowStockCount = displayItems.filter((i) => i.low_stock).length;

  return (
    <div class="page">
      <div class="page-header">
        <div>
          <h1>Materials &amp; Multi-Location Stock</h1>
          <p class="text-muted">
            Warehouse &amp; technician van inventory with OEM part numbers, reorder thresholds, and automatic job deduction.
          </p>
        </div>
        <div class="page-header-right">
          <button type="button" class="btn" onClick={() => navigate("/parts-queue")}>
            <ClipboardList size={15} /> Parts Order Queue
          </button>
          <button type="button" class="btn" disabled={readOnly} onClick={() => setShowScanner(true)}>
            <QrCode size={15} /> Scan SKU
          </button>
          {!assignedLocId && (
            <button type="button" class="btn" disabled={readOnly} onClick={() => setShowNewLoc(true)}>
              <Truck size={15} /> Add Van / Warehouse
            </button>
          )}
          <button type="button" class="btn btn-primary" disabled={readOnly} onClick={() => setShowCreate(true)}>
            <Plus size={15} /> Add Material
          </button>
        </div>
      </div>

      {/* Location Filter Tabs */}
      {locations.length > 0 && (
        <div class="suite-toolbar">
          <div class="suite-filter-tabs" role="tablist">
            {!assignedLocId && (
              <button
                type="button"
                role="tab"
                aria-selected={selectedLocId === "all"}
                class={`suite-tab${selectedLocId === "all" ? " active" : ""}`}
                onClick={() => setSelectedLocId("all")}
              >
                All Locations ({locations.length})
              </button>
            )}
            {locations
              .filter((l) => !assignedLocId || l.id === assignedLocId)
              .map((loc) => (
                <button
                  key={loc.id}
                  type="button"
                  role="tab"
                  aria-selected={selectedLocId === loc.id}
                  class={`suite-tab${selectedLocId === loc.id ? " active" : ""}`}
                  onClick={() => setSelectedLocId(loc.id)}
                >
                  {loc.type === "warehouse" ? <Warehouse size={13} /> : <Truck size={13} />} {loc.name}
                </button>
              ))}
          </div>
          {lowStockCount > 0 && (
            <div class="low-stock-pill">
              <AlertTriangle size={13} /> {lowStockCount} at or below reorder point
            </div>
          )}
        </div>
      )}

      <div class="table-scroll desktop-only-table">
        {displayItems.length === 0 && !showCreate ? (
          <div class="empty-state">
            <p>No materials yet</p>
            <button class="btn" onClick={() => setShowCreate(true)}>
              Add your first material
            </button>
          </div>
        ) : (
          <table class="table">
            <thead>
              <tr>
                <th>Part / Material</th>
                <th>SKU / OEM #</th>
                <th>Unit Cost</th>
                <th>Reorder Pt</th>
                {visibleLocations.slice(0, 4).map((loc) => (
                  <th key={loc.id} class="text-right">{loc.name}</th>
                ))}
                <th class="text-right">Total Stock</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {showCreate && (
                <tr class="table-row">
                  <td>
                    <input
                      type="text"
                      value={newForm.name}
                      onInput={(e) => setNewForm({ ...newForm, name: (e.target as HTMLInputElement).value })}
                      class="inline-input"
                      placeholder="Material name"
                    />
                  </td>
                  <td>
                    <div style={{ display: "flex", gap: "4px" }}>
                      <input
                        type="text"
                        value={newForm.sku}
                        onInput={(e) => setNewForm({ ...newForm, sku: (e.target as HTMLInputElement).value })}
                        class="inline-input"
                        placeholder="SKU"
                        style={{ width: 85 }}
                      />
                      <input
                        type="text"
                        value={newForm.part_number}
                        onInput={(e) => setNewForm({ ...newForm, part_number: (e.target as HTMLInputElement).value })}
                        class="inline-input"
                        placeholder="OEM #"
                        style={{ width: 95 }}
                      />
                    </div>
                  </td>
                  <td>
                    <input
                      type="number"
                      step="0.01"
                      value={newForm.unit_cost}
                      onInput={(e) => setNewForm({ ...newForm, unit_cost: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                      class="inline-input"
                      style={{ width: 80 }}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      min="0"
                      value={newForm.reorder_point}
                      onInput={(e) => setNewForm({ ...newForm, reorder_point: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                      class="inline-input"
                      style={{ width: 65 }}
                    />
                  </td>
                  {visibleLocations.slice(0, 4).map((loc) => (
                    <td key={loc.id} class="text-right text-muted">—</td>
                  ))}
                  <td class="text-right">
                    <input
                      type="number"
                      value={newForm.in_stock}
                      onInput={(e) => setNewForm({ ...newForm, in_stock: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                      class="inline-input"
                      style={{ width: 70 }}
                    />
                  </td>
                  <td>
                    <div class="action-btns">
                      <button class="btn btn-sm btn-primary" onClick={handleCreate}>Add</button>
                      <button class="btn btn-sm" onClick={() => setShowCreate(false)}>Cancel</button>
                    </div>
                  </td>
                </tr>
              )}
              {displayItems.map((m) => (
                <tr key={m.id} class="table-row">
                  {editingId === m.id ? (
                    <>
                      <td>
                        <input
                          type="text"
                          value={editForm.name}
                          onInput={(e) => setEditForm({ ...editForm, name: (e.target as HTMLInputElement).value })}
                          class="inline-input"
                        />
                      </td>
                      <td>
                        <div style={{ display: "flex", gap: "4px" }}>
                          <input
                            type="text"
                            value={editForm.sku}
                            onInput={(e) => setEditForm({ ...editForm, sku: (e.target as HTMLInputElement).value })}
                            class="inline-input"
                            style={{ width: 85 }}
                            placeholder="SKU"
                          />
                          <input
                            type="text"
                            value={editForm.part_number}
                            onInput={(e) => setEditForm({ ...editForm, part_number: (e.target as HTMLInputElement).value })}
                            class="inline-input"
                            style={{ width: 95 }}
                            placeholder="OEM #"
                          />
                        </div>
                      </td>
                      <td>
                        <input
                          type="number"
                          step="0.01"
                          value={editForm.unit_cost}
                          onInput={(e) => setEditForm({ ...editForm, unit_cost: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                          class="inline-input"
                          style={{ width: 80 }}
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          min="0"
                          value={editForm.reorder_point}
                          onInput={(e) => setEditForm({ ...editForm, reorder_point: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                          class="inline-input"
                          style={{ width: 65 }}
                        />
                      </td>
                      {visibleLocations.slice(0, 4).map((loc) => (
                        <td key={loc.id} class="text-right text-muted">—</td>
                      ))}
                      <td class="text-right">
                        <input
                          type="number"
                          value={editForm.in_stock}
                          onInput={(e) => setEditForm({ ...editForm, in_stock: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                          class="inline-input"
                          style={{ width: 70 }}
                        />
                      </td>
                      <td>
                        <div class="action-btns">
                          <button class="btn btn-sm btn-primary" onClick={() => void saveEdit(m.id)}>Save</button>
                          <button class="btn btn-sm" onClick={() => setEditingId(null)}>Cancel</button>
                        </div>
                      </td>
                    </>
                  ) : (
                    <>
                      <td>
                        <div class="text-bold">{m.name}</div>
                        <div class="text-muted" style={{ fontSize: "12px" }}>{m.unit}</div>
                      </td>
                      <td class="text-muted tabular-nums">
                        <div>{m.sku || "—"}</div>
                        {m.part_number && <div style={{ fontSize: "11px" }}>OEM {m.part_number}</div>}
                      </td>
                      <td class="tabular-nums">${m.unit_cost.toFixed(2)}</td>
                      <td class="tabular-nums text-muted">{m.reorder_point}</td>
                      {visibleLocations.slice(0, 4).map((loc) => {
                        const qty = m.by_location[loc.id] ?? 0;
                        return (
                          <td key={loc.id} class="text-right tabular-nums">
                            <input
                              type="number"
                              min="0"
                              class="inline-input stock-qty-input"
                              value={qty}
                              aria-label={`${m.name} stock at ${loc.name}`}
                              onBlur={(e) => {
                                const next = parseFloat((e.target as HTMLInputElement).value);
                                if (!Number.isNaN(next) && next !== qty) {
                                  void handleLocationQtyUpdate(m.id, loc.id, next);
                                }
                              }}
                            />
                          </td>
                        );
                      })}
                      <td class="text-right tabular-nums">
                        <span class={m.low_stock ? "text-danger text-bold" : "text-bold"}>{m.in_stock}</span>
                        {m.low_stock && <div class="stock-low-tag">Low</div>}
                      </td>
                      <td>
                        <div class="action-btns">
                          {locations.length >= 2 && !assignedLocId && (
                            <button
                              type="button"
                              class="btn-icon"
                              title="Transfer between Warehouse & Vans"
                              onClick={() => {
                                setTransferForm({
                                  from_location_id: locations[0]?.id || "",
                                  to_location_id: locations[1]?.id || "",
                                  qty: "1",
                                });
                                setTransferModal({ item: m });
                              }}
                            >
                              <ArrowRightLeft size={14} />
                            </button>
                          )}
                          <button type="button" class="btn-icon" title="Edit part" onClick={() => startEdit(m)}>
                            <Edit3 size={14} />
                          </button>
                          {!canAdminDelete ? (
                            <button type="button" class="btn-icon" title="Admin PIN required to delete materials" onClick={openAuthModal}>
                              <Lock size={14} />
                            </button>
                          ) : confirmDeleteId === m.id ? (
                            <div class="inline-confirm-group">
                              <button
                                type="button"
                                class="btn btn-sm btn-danger"
                                onClick={() => {
                                  void deleteMaterial(m.id)
                                    .then(() => setConfirmDeleteId(null))
                                    .catch((err) => setError((err as Error).message));
                                }}
                              >
                                Confirm
                              </button>
                              <button type="button" class="btn btn-sm" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
                            </div>
                          ) : (
                            <button type="button" class="btn-icon danger" aria-label={`Delete ${m.name}`} onClick={() => setConfirmDeleteId(m.id)}>
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Mobile Cards for Inventory */}
      {displayItems.length > 0 && (
        <div class="mobile-card-list">
          {displayItems.map((m) => (
            <div key={m.id} class="mobile-record-card">
              <div class="mobile-card-top">
                <div>
                  <strong>{m.name}</strong>
                  <div class="text-muted mono-num" style={{ fontSize: 12 }}>
                    {[m.sku, m.part_number ? `OEM ${m.part_number}` : ""].filter(Boolean).join(" · ") || m.unit}
                  </div>
                </div>
                <div class="text-right">
                  <strong class={m.low_stock ? "text-danger mono-num" : "mono-num"}>{m.in_stock} {m.unit}</strong>
                  <div class="text-muted mono-num" style={{ fontSize: 12 }}>${m.unit_cost.toFixed(2)}</div>
                </div>
              </div>
              <div class="mobile-card-actions">
                {locations.length >= 2 && !assignedLocId && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => {
                      setTransferForm({
                        from_location_id: locations[0]?.id || "",
                        to_location_id: locations[1]?.id || "",
                        qty: "1",
                      });
                      setTransferModal({ item: m });
                    }}
                  >
                    <ArrowRightLeft size={13} /> Transfer
                  </button>
                )}
                <button type="button" class="btn btn-sm" onClick={() => startEdit(m)}>
                  <Edit3 size={13} /> Edit
                </button>
                {!canAdminDelete ? (
                  <button type="button" class="btn-icon" title="Admin PIN required" onClick={openAuthModal}>
                    <Lock size={14} />
                  </button>
                ) : confirmDeleteId === m.id ? (
                  <div class="inline-confirm-group">
                    <button
                      type="button"
                      class="btn btn-sm btn-danger"
                      onClick={() => {
                        void deleteMaterial(m.id)
                          .then(() => setConfirmDeleteId(null))
                          .catch((err) => setError((err as Error).message));
                      }}
                    >
                      Confirm
                    </button>
                    <button type="button" class="btn btn-sm" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
                  </div>
                ) : (
                  <button type="button" class="btn-icon danger" onClick={() => setConfirmDeleteId(m.id)}>
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Add Location Modal */}
      {showNewLoc && (
        <div class="modal-overlay" onClick={() => setShowNewLoc(false)}>
          <div class="modal" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Add Warehouse or Service Van</h2>
              <button type="button" class="btn-icon" onClick={() => setShowNewLoc(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <form class="modal-body" onSubmit={(e) => void handleCreateLocation(e)}>
              <div class="form-grid">
                <div class="form-group full-width">
                  <label>Location Name *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Van 3 — North Route or East Warehouse"
                    value={locForm.name}
                    onInput={(e) => setLocForm({ ...locForm, name: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label>Type</label>
                  <select
                    value={locForm.type}
                    onChange={(e) =>
                      setLocForm({ ...locForm, type: (e.target as HTMLSelectElement).value as "warehouse" | "van" })
                    }
                  >
                    <option value="van">Technician Service Van</option>
                    <option value="warehouse">Warehouse / Shop</option>
                  </select>
                </div>
                {locForm.type === "van" && (
                  <div class="form-group">
                    <label>Assigned Technician</label>
                    <select
                      value={locForm.technician_id}
                      onChange={(e) => setLocForm({ ...locForm, technician_id: (e.target as HTMLSelectElement).value })}
                    >
                      <option value="">Unassigned van</option>
                      {technicianLookup.map((t) => (
                        <option key={t.id} value={t.id}>{t.name}</option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" onClick={() => setShowNewLoc(false)}>Cancel</button>
                <button type="submit" class="btn btn-primary">Add Location</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Stock Transfer Modal */}
      {transferModal && (
        <div class="modal-overlay" onClick={() => setTransferModal(null)}>
          <div class="modal" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Transfer Stock — {transferModal.item.name}</h2>
              <button type="button" class="btn-icon" onClick={() => setTransferModal(null)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <form class="modal-body" onSubmit={(e) => void handleTransfer(e)}>
              <div class="form-grid">
                <div class="form-group">
                  <label>From Location</label>
                  <select
                    value={transferForm.from_location_id}
                    onChange={(e) =>
                      setTransferForm({ ...transferForm, from_location_id: (e.target as HTMLSelectElement).value })
                    }
                  >
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name} ({transferModal.item.by_location[l.id] ?? 0} avail)
                      </option>
                    ))}
                  </select>
                </div>
                <div class="form-group">
                  <label>To Location</label>
                  <select
                    value={transferForm.to_location_id}
                    onChange={(e) =>
                      setTransferForm({ ...transferForm, to_location_id: (e.target as HTMLSelectElement).value })
                    }
                  >
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name} ({transferModal.item.by_location[l.id] ?? 0} on hand)
                      </option>
                    ))}
                  </select>
                </div>
                <div class="form-group full-width">
                  <label>Quantity to Transfer</label>
                  <input
                    type="number"
                    min="0.1"
                    step="0.1"
                    required
                    value={transferForm.qty}
                    onInput={(e) => setTransferForm({ ...transferForm, qty: (e.target as HTMLInputElement).value })}
                  />
                </div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" onClick={() => setTransferModal(null)}>Cancel</button>
                <button type="submit" class="btn btn-primary">
                  <ArrowRightLeft size={14} /> Transfer Stock
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showScanner && (
        <BarcodeScannerModal
          onClose={() => setShowScanner(false)}
          onSelectAsset={(asset) => navigate(`/assets/${asset.id}`)}
          onSelectMaterial={(mat) => startEdit(mat)}
        />
      )}
    </div>
  );
}
