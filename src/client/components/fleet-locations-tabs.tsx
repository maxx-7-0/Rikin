import { useMemo, useState } from "preact/hooks";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import type { LocationDependencies, StockLocation, Technician } from "../types";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Building2,
  Edit3,
  ExternalLink,
  MapPin,
  Package,
  Plus,
  Search,
  Trash2,
  Truck,
  User,
  X,
} from "lucide-preact";

export type FleetSubTab = "technicians" | "vans" | "warehouses";

function formatStockLabel(loc: StockLocation): string {
  const qty = Number(loc.stock_total_qty || 0);
  const skus = Number(loc.stock_sku_count || 0);
  if (qty <= 0 && skus <= 0) return "0 parts";
  const rounded = Number.isInteger(qty) ? String(qty) : qty.toFixed(1);
  return `${rounded} part${qty === 1 ? "" : "s"} · ${skus} SKU${skus === 1 ? "" : "s"}`;
}

function listDependencyBullets(loc: StockLocation, deps: LocationDependencies): string[] {
  const items: string[] = [];
  if (deps.stock_total_qty > 0) {
    items.push(
      `${deps.stock_total_qty} part${deps.stock_total_qty === 1 ? "" : "s"} in inventory (${deps.stock_sku_count} SKU${deps.stock_sku_count === 1 ? "" : "s"})`,
    );
  }
  if (deps.active_unit_count > 0) {
    items.push(`${deps.active_unit_count} active serialized unit${deps.active_unit_count === 1 ? "" : "s"}`);
  }
  if (deps.linked_van_count > 0) {
    items.push(`${deps.linked_van_count} active van${deps.linked_van_count === 1 ? "" : "s"} assigned to this warehouse`);
  }
  if (loc.type === "van" && deps.assigned_technician_name) {
    items.push(`Assigned to technician ${deps.assigned_technician_name}`);
  } else if (deps.linked_technician_count > 0) {
    items.push(`${deps.linked_technician_count} linked technician${deps.linked_technician_count === 1 ? "" : "s"}`);
  }
  if (deps.open_jobs > 0) {
    items.push(`${deps.open_jobs} open job${deps.open_jobs === 1 ? "" : "s"}`);
  }
  if (deps.open_parts_boxes > 0) {
    items.push(`${deps.open_parts_boxes} active parts box${deps.open_parts_boxes === 1 ? "" : "es"}`);
  }
  if (deps.open_parts_orders > 0) {
    items.push(`${deps.open_parts_orders} open parts order${deps.open_parts_orders === 1 ? "" : "s"}`);
  }
  if (deps.open_purchase_orders > 0) {
    items.push(`${deps.open_purchase_orders} open purchase order${deps.open_purchase_orders === 1 ? "" : "s"}`);
  }
  return items;
}

export interface FleetLocationModalProps {
  mode: "van" | "warehouse";
  editing: StockLocation | null;
  technicians: Technician[];
  warehouses: StockLocation[];
  allVans: StockLocation[];
  onClose: () => void;
  onSaved: () => Promise<void>;
  onError: (msg: string) => void;
}

export function FleetLocationModal({
  mode,
  editing,
  technicians,
  warehouses,
  allVans,
  onClose,
  onSaved,
  onError,
}: FleetLocationModalProps) {
  const [name, setName] = useState(editing?.name || "");
  const [technicianId, setTechnicianId] = useState<string>(editing?.technician_id || "");
  const [warehouseId, setWarehouseId] = useState<string>(editing?.warehouse_id || "");
  const [address, setAddress] = useState(editing?.address || "");
  const [notes, setNotes] = useState(editing?.notes || "");
  const [saving, setSaving] = useState(false);

  useBackLayer({
    open: true,
    id: `fleet-location-modal-${mode}-${editing?.id || "new"}`,
    disabled: saving,
    onClose,
  });

  const activeWarehouses = useMemo(
    () => warehouses.filter((w) => Number(w.active ?? 1) === 1 || w.id === warehouseId),
    [warehouses, warehouseId],
  );

  const activeTechnicians = useMemo(
    () => technicians.filter((t) => Number(t.active) === 1 || t.id === technicianId),
    [technicians, technicianId],
  );

  const swapWarningVan = useMemo(() => {
    if (mode !== "van" || !technicianId) return null;
    return (
      allVans.find(
        (v) =>
          Number(v.active ?? 1) === 1 &&
          v.technician_id === technicianId &&
          v.id !== editing?.id,
      ) || null
    );
  }, [mode, technicianId, allVans, editing?.id]);

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (!name.trim()) {
      onError(mode === "van" ? "Van name or unit number is required." : "Warehouse name is required.");
      return;
    }
    setSaving(true);
    try {
      if (editing) {
        await api("PUT", `/api/inventory/locations/${editing.id}`, {
          name: name.trim(),
          notes: notes.trim(),
          ...(mode === "van"
            ? {
                technician_id: technicianId || null,
                warehouse_id: warehouseId || null,
              }
            : {
                address: address.trim(),
              }),
        });
      } else {
        await api("POST", "/api/inventory/locations", {
          name: name.trim(),
          type: mode,
          notes: notes.trim(),
          ...(mode === "van"
            ? {
                technician_id: technicianId || null,
                warehouse_id: warehouseId || null,
              }
            : {
                address: address.trim(),
              }),
        });
      }
      await onSaved();
      onClose();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal modal-sm" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>
            {editing
              ? mode === "van"
                ? `Edit Van: ${editing.name}`
                : `Edit Warehouse: ${editing.name}`
              : mode === "van"
                ? "Add Service Van"
                : "Add Warehouse"}
          </h2>
          <button type="button" class="btn-icon" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <form onSubmit={handleSubmit}>
          <div class="form-grid">
            <div class="form-group full-width">
              <label>{mode === "van" ? "Van Name / Unit # *" : "Warehouse Name *"}</label>
              <input
                type="text"
                value={name}
                onInput={(e) => setName((e.target as HTMLInputElement).value)}
                required
                placeholder={mode === "van" ? "e.g., Van 14 (Sprinter)" : "e.g., North Metro Warehouse"}
              />
            </div>

            {mode === "van" ? (
              <>
                <div class="form-group full-width">
                  <label>Assigned Technician</label>
                  <select
                    value={technicianId}
                    onChange={(e) => setTechnicianId((e.target as HTMLSelectElement).value)}
                  >
                    <option value="">Unassigned</option>
                    {activeTechnicians.map((t) => {
                      const currentVan = allVans.find(
                        (v) => Number(v.active ?? 1) === 1 && v.technician_id === t.id && v.id !== editing?.id,
                      );
                      return (
                        <option key={t.id} value={t.id}>
                          {t.name}
                          {currentVan ? ` (currently on ${currentVan.name})` : ""}
                        </option>
                      );
                    })}
                  </select>
                  {swapWarningVan && (
                    <div class="fleet-inline-hint">
                      Saving will automatically unassign this technician from <strong>{swapWarningVan.name}</strong>.
                    </div>
                  )}
                </div>

                <div class="form-group full-width">
                  <label>Home Warehouse</label>
                  <select
                    value={warehouseId}
                    onChange={(e) => setWarehouseId((e.target as HTMLSelectElement).value)}
                  >
                    <option value="">No home warehouse</option>
                    {activeWarehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                        {w.address ? ` — ${w.address}` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            ) : (
              <div class="form-group full-width">
                <label>Address / Location</label>
                <input
                  type="text"
                  value={address}
                  onInput={(e) => setAddress((e.target as HTMLInputElement).value)}
                  placeholder="e.g., 420 Industrial Pkwy, Austin, TX 78701"
                />
              </div>
            )}

            <div class="form-group full-width">
              <label>Notes</label>
              <input
                type="text"
                value={notes}
                onInput={(e) => setNotes((e.target as HTMLInputElement).value)}
                placeholder={
                  mode === "van"
                    ? "Vehicle plate, shelf layout, or territory notes"
                    : "Receiving hours, gate code, or supply notes"
                }
              />
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={saving}>
              {saving ? "Saving..." : editing ? "Save Changes" : mode === "van" ? "Add Van" : "Add Warehouse"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export interface FleetDeleteModalProps {
  location: StockLocation;
  onClose: () => void;
  onDone: () => Promise<void>;
  onError: (msg: string) => void;
}

export function FleetDeleteModal({ location, onClose, onDone, onError }: FleetDeleteModalProps) {
  const { navigate } = useApp();
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [liveDeps, setLiveDeps] = useState<LocationDependencies | null>(location.dependencies || null);

  useBackLayer({
    open: true,
    id: `fleet-delete-modal-${location.id}`,
    disabled: busy,
    onClose,
  });

  const isArchived = Number(location.active ?? 1) === 0;
  const blockers = liveDeps ? listDependencyBullets(location, liveDeps) : [];
  const canHardDelete = liveDeps ? liveDeps.can_hard_delete : blockers.length === 0;

  const handleArchive = async () => {
    setBusy(true);
    setServerError(null);
    try {
      await api("PUT", `/api/inventory/locations/${location.id}`, { active: 0 });
      await onDone();
      onClose();
    } catch (err) {
      setServerError((err as Error).message);
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleHardDelete = async () => {
    setBusy(true);
    setServerError(null);
    try {
      await api("DELETE", `/api/inventory/locations/${location.id}`);
      await onDone();
      onClose();
    } catch (err) {
      const msg = (err as Error).message;
      setServerError(msg);
      // Refresh location dependencies in case stock/assignments changed concurrently
      try {
        const res = await api<{ locations: StockLocation[] }>("GET", "/api/inventory/locations?include_inactive=1");
        const latest = res.locations.find((l) => l.id === location.id);
        if (latest?.dependencies) setLiveDeps(latest.dependencies);
      } catch {
        // ignore follow-up fetch error
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal modal-sm" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>
            {canHardDelete
              ? `Remove ${location.type === "van" ? "Van" : "Warehouse"}`
              : `Cannot Delete ${location.name}`}
          </h2>
          <button type="button" class="btn-icon" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div class="fleet-delete-body">
          {!canHardDelete ? (
            <div class="fleet-dependency-warning">
              <div class="fleet-dependency-head">
                <AlertTriangle size={16} />
                <strong>Active records are still linked to {location.name}</strong>
              </div>
              <p>
                Reassign or clear the linked items below before permanently deleting, or archive this{" "}
                {location.type === "van" ? "van" : "warehouse"} to hide it from active operations while preserving history.
              </p>
              {blockers.length > 0 && (
                <ul class="fleet-dependency-list">
                  {blockers.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              )}
              {(liveDeps?.stock_total_qty || 0) > 0 && (
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    onClose();
                    navigate(`/materials?location=${encodeURIComponent(location.id)}`);
                  }}
                >
                  <Package size={14} /> Open Stock in Materials &amp; Vans
                </button>
              )}
            </div>
          ) : (
            <p class="fleet-delete-prompt">
              <strong>{location.name}</strong> has no active parts inventory, open orders, or linked assignments. You can
              permanently delete it or archive it for future restoration.
            </p>
          )}
          {serverError && <div class="fleet-error-inline">{serverError}</div>}
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          {!isArchived && (
            <button type="button" class="btn" onClick={() => void handleArchive()} disabled={busy}>
              <Archive size={14} /> {canHardDelete ? "Archive Instead" : "Archive"}
            </button>
          )}
          {canHardDelete && (
            <button type="button" class="btn btn-danger" onClick={() => void handleHardDelete()} disabled={busy}>
              <Trash2 size={14} /> {busy ? "Deleting..." : "Delete Permanently"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export interface VansTabProps {
  vans: StockLocation[];
  warehouses: StockLocation[];
  technicians: Technician[];
  showArchived: boolean;
  onToggleArchived: (next: boolean) => void;
  focusedId: string | null;
  canManageFleet: boolean;
  readOnly: boolean;
  onJumpTo: (tab: FleetSubTab, focusId: string) => void;
  onAddVan: () => void;
  onEditVan: (van: StockLocation) => void;
  onRequestDelete: (van: StockLocation) => void;
  onToggleArchive: (loc: StockLocation, restore: boolean) => Promise<void>;
}

export function VansTab({
  vans,
  warehouses,
  showArchived,
  onToggleArchived,
  focusedId,
  canManageFleet,
  readOnly,
  onJumpTo,
  onAddVan,
  onEditVan,
  onRequestDelete,
  onToggleArchive,
}: VansTabProps) {
  const { navigate } = useApp();
  const [search, setSearch] = useState("");
  const [warehouseFilter, setWarehouseFilter] = useState<string>("all");

  const archivedCount = useMemo(() => vans.filter((v) => Number(v.active ?? 1) === 0).length, [vans]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return vans.filter((v) => {
      if (!showArchived && Number(v.active ?? 1) === 0) return false;
      if (warehouseFilter === "none" && v.warehouse_id) return false;
      if (warehouseFilter !== "all" && warehouseFilter !== "none" && v.warehouse_id !== warehouseFilter) return false;
      if (!q) return true;
      const hay = [v.name, v.technician_name || "", v.warehouse_name || "", v.notes || ""].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }, [vans, showArchived, warehouseFilter, search]);

  const activeWarehouses = useMemo(
    () => warehouses.filter((w) => Number(w.active ?? 1) === 1),
    [warehouses],
  );

  return (
    <div class="fleet-tab-section">
      <div class="fleet-toolbar">
        <div class="fleet-toolbar-filters">
          <div class="fleet-search-box">
            <Search size={15} />
            <input
              type="text"
              value={search}
              onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
              placeholder="Search vans, tech, or warehouse..."
              aria-label="Search vans"
            />
          </div>
          <select
            class="fleet-filter-select"
            value={warehouseFilter}
            onChange={(e) => setWarehouseFilter((e.target as HTMLSelectElement).value)}
            aria-label="Filter by home warehouse"
          >
            <option value="all">All Warehouses</option>
            <option value="none">No Home Warehouse</option>
            {activeWarehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
          <label class="fleet-archived-toggle">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => onToggleArchived((e.target as HTMLInputElement).checked)}
            />
            <span>
              Show Archived{archivedCount > 0 ? ` (${archivedCount})` : ""}
            </span>
          </label>
        </div>

        {canManageFleet && (
          <button type="button" class="btn btn-primary" disabled={readOnly} onClick={onAddVan}>
            <Plus size={16} /> Add Van
          </button>
        )}
      </div>

      {filtered.length === 0 ? (
        <div class="empty-state">
          <p>{vans.length === 0 ? "No service vans configured yet." : "No vans match the current filter."}</p>
          {canManageFleet && !readOnly && (
            <button type="button" class="btn" onClick={onAddVan}>
              <Truck size={15} /> Add your first van
            </button>
          )}
        </div>
      ) : (
        <>
          <div class="table-scroll desktop-only-table">
            <table class="table">
              <thead>
                <tr>
                  <th>Van</th>
                  <th>Assigned Technician</th>
                  <th>Home Warehouse</th>
                  <th>Van Inventory</th>
                  {canManageFleet && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {filtered.map((v) => {
                  const isArchived = Number(v.active ?? 1) === 0;
                  const isFocused = focusedId === v.id;
                  return (
                    <tr
                      key={v.id}
                      data-fleet-id={v.id}
                      class={`table-row ${isArchived ? "fleet-row-archived" : ""} ${isFocused ? "fleet-row-focused" : ""}`}
                    >
                      <td>
                        <div class="fleet-primary-cell">
                          <Truck size={15} class="fleet-entity-icon" />
                          <div>
                            <div class="text-bold">
                              {v.name}
                              {isArchived && <span class="fleet-archived-label"> · Archived</span>}
                            </div>
                            {v.notes && <div class="fleet-sub-meta">{v.notes}</div>}
                          </div>
                        </div>
                      </td>
                      <td>
                        {v.technician_id && v.technician_name ? (
                          <button
                            type="button"
                            class="fleet-link-btn"
                            onClick={() => onJumpTo("technicians", v.technician_id!)}
                          >
                            <span
                              class="color-swatch fleet-swatch-sm"
                              style={{ background: v.technician_color || "#16a34a" }}
                            />
                            <span>{v.technician_name}</span>
                          </button>
                        ) : (
                          <span class="text-muted">Unassigned</span>
                        )}
                      </td>
                      <td>
                        {v.warehouse_id && v.warehouse_name ? (
                          <button
                            type="button"
                            class="fleet-link-btn"
                            onClick={() => onJumpTo("warehouses", v.warehouse_id!)}
                          >
                            <Building2 size={14} />
                            <span>{v.warehouse_name}</span>
                          </button>
                        ) : (
                          <span class="text-muted">Not assigned</span>
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          class="fleet-stock-link mono-num"
                          onClick={() => navigate(`/materials?location=${encodeURIComponent(v.id)}`)}
                          title="Open this van's stock in Materials & Vans"
                        >
                          <Package size={14} />
                          <span>{formatStockLabel(v)}</span>
                          <ExternalLink size={12} />
                        </button>
                      </td>
                      {canManageFleet && (
                        <td>
                          <div class="action-btns">
                            {!isArchived ? (
                              <>
                                <button
                                  type="button"
                                  class="btn-icon"
                                  disabled={readOnly}
                                  aria-label={`Edit ${v.name}`}
                                  title="Edit van"
                                  onClick={() => onEditVan(v)}
                                >
                                  <Edit3 size={14} />
                                </button>
                                <button
                                  type="button"
                                  class="btn-icon"
                                  disabled={readOnly}
                                  aria-label={`Archive ${v.name}`}
                                  title="Archive van"
                                  onClick={() => void onToggleArchive(v, false)}
                                >
                                  <Archive size={14} />
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                class="btn btn-sm"
                                disabled={readOnly}
                                onClick={() => void onToggleArchive(v, true)}
                              >
                                <ArchiveRestore size={14} /> Restore
                              </button>
                            )}
                            <button
                              type="button"
                              class="btn-icon danger"
                              disabled={readOnly}
                              aria-label={`Delete ${v.name}`}
                              title="Remove van"
                              onClick={() => onRequestDelete(v)}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div class="mobile-card-list">
            {filtered.map((v) => {
              const isArchived = Number(v.active ?? 1) === 0;
              const isFocused = focusedId === v.id;
              return (
                <div
                  key={v.id}
                  data-fleet-id={v.id}
                  class={`mobile-record-card ${isArchived ? "fleet-row-archived" : ""} ${isFocused ? "fleet-row-focused" : ""}`}
                >
                  <div class="mobile-card-top">
                    <div class="mobile-card-title-row">
                      <Truck size={15} class="fleet-entity-icon" />
                      <strong>{v.name}</strong>
                      {isArchived && <span class="fleet-archived-label">Archived</span>}
                    </div>
                    <button
                      type="button"
                      class="fleet-stock-link mono-num"
                      onClick={() => navigate(`/materials?location=${encodeURIComponent(v.id)}`)}
                    >
                      <Package size={13} />
                      <span>{formatStockLabel(v)}</span>
                    </button>
                  </div>
                  <div class="fleet-mobile-links">
                    <div class="fleet-mobile-kv">
                      <span class="text-muted">Technician:</span>
                      {v.technician_id && v.technician_name ? (
                        <button
                          type="button"
                          class="fleet-link-btn"
                          onClick={() => onJumpTo("technicians", v.technician_id!)}
                        >
                          <span
                            class="color-swatch fleet-swatch-sm"
                            style={{ background: v.technician_color || "#16a34a" }}
                          />
                          <span>{v.technician_name}</span>
                        </button>
                      ) : (
                        <span class="text-muted">Unassigned</span>
                      )}
                    </div>
                    <div class="fleet-mobile-kv">
                      <span class="text-muted">Warehouse:</span>
                      {v.warehouse_id && v.warehouse_name ? (
                        <button
                          type="button"
                          class="fleet-link-btn"
                          onClick={() => onJumpTo("warehouses", v.warehouse_id!)}
                        >
                          <Building2 size={13} />
                          <span>{v.warehouse_name}</span>
                        </button>
                      ) : (
                        <span class="text-muted">Not assigned</span>
                      )}
                    </div>
                  </div>
                  {v.notes && <div class="fleet-sub-meta">{v.notes}</div>}
                  {canManageFleet && (
                    <div class="mobile-card-actions">
                      {!isArchived ? (
                        <>
                          <button type="button" class="btn btn-sm" disabled={readOnly} onClick={() => onEditVan(v)}>
                            <Edit3 size={14} /> Edit
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={readOnly}
                            onClick={() => void onToggleArchive(v, false)}
                          >
                            <Archive size={14} /> Archive
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={readOnly}
                          onClick={() => void onToggleArchive(v, true)}
                        >
                          <ArchiveRestore size={14} /> Restore
                        </button>
                      )}
                      <button
                        type="button"
                        class="btn-icon danger"
                        disabled={readOnly}
                        aria-label={`Delete ${v.name}`}
                        onClick={() => onRequestDelete(v)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

export interface WarehousesTabProps {
  warehouses: StockLocation[];
  showArchived: boolean;
  onToggleArchived: (next: boolean) => void;
  focusedId: string | null;
  canManageFleet: boolean;
  readOnly: boolean;
  onJumpTo: (tab: FleetSubTab, focusId: string) => void;
  onAddWarehouse: () => void;
  onEditWarehouse: (warehouse: StockLocation) => void;
  onRequestDelete: (warehouse: StockLocation) => void;
  onToggleArchive: (loc: StockLocation, restore: boolean) => Promise<void>;
}

export function WarehousesTab({
  warehouses,
  showArchived,
  onToggleArchived,
  focusedId,
  canManageFleet,
  readOnly,
  onJumpTo,
  onAddWarehouse,
  onEditWarehouse,
  onRequestDelete,
  onToggleArchive,
}: WarehousesTabProps) {
  const { navigate } = useApp();
  const [search, setSearch] = useState("");

  const archivedCount = useMemo(
    () => warehouses.filter((w) => Number(w.active ?? 1) === 0).length,
    [warehouses],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return warehouses.filter((w) => {
      if (!showArchived && Number(w.active ?? 1) === 0) return false;
      if (!q) return true;
      const hay = [
        w.name,
        w.address || "",
        w.notes || "",
        ...(w.linked_vans || []).map((v) => v.name),
        ...(w.linked_technicians || []).map((t) => t.name),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [warehouses, showArchived, search]);

  return (
    <div class="fleet-tab-section">
      <div class="fleet-toolbar">
        <div class="fleet-toolbar-filters">
          <div class="fleet-search-box">
            <Search size={15} />
            <input
              type="text"
              value={search}
              onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
              placeholder="Search warehouses, address, vans, or techs..."
              aria-label="Search warehouses"
            />
          </div>
          <label class="fleet-archived-toggle">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => onToggleArchived((e.target as HTMLInputElement).checked)}
            />
            <span>
              Show Archived{archivedCount > 0 ? ` (${archivedCount})` : ""}
            </span>
          </label>
        </div>

        {canManageFleet && (
          <button type="button" class="btn btn-primary" disabled={readOnly} onClick={onAddWarehouse}>
            <Plus size={16} /> Add Warehouse
          </button>
        )}
      </div>

      {filtered.length === 0 ? (
        <div class="empty-state">
          <p>{warehouses.length === 0 ? "No warehouses configured yet." : "No warehouses match your search."}</p>
          {canManageFleet && !readOnly && (
            <button type="button" class="btn" onClick={onAddWarehouse}>
              <Building2 size={15} /> Add your first warehouse
            </button>
          )}
        </div>
      ) : (
        <>
          <div class="table-scroll desktop-only-table">
            <table class="table">
              <thead>
                <tr>
                  <th>Warehouse</th>
                  <th>Linked Vans</th>
                  <th>Technicians Based Here</th>
                  <th>Stock</th>
                  {canManageFleet && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {filtered.map((w) => {
                  const isArchived = Number(w.active ?? 1) === 0;
                  const isFocused = focusedId === w.id;
                  const vans = w.linked_vans || [];
                  const techs = w.linked_technicians || [];
                  return (
                    <tr
                      key={w.id}
                      data-fleet-id={w.id}
                      class={`table-row ${isArchived ? "fleet-row-archived" : ""} ${isFocused ? "fleet-row-focused" : ""}`}
                    >
                      <td>
                        <div class="fleet-primary-cell">
                          <Building2 size={15} class="fleet-entity-icon" />
                          <div>
                            <div class="text-bold">
                              {w.name}
                              {isArchived && <span class="fleet-archived-label"> · Archived</span>}
                            </div>
                            {w.address && (
                              <div class="fleet-address-line">
                                <MapPin size={12} />
                                <span>{w.address}</span>
                              </div>
                            )}
                            {w.notes && <div class="fleet-sub-meta">{w.notes}</div>}
                          </div>
                        </div>
                      </td>
                      <td>
                        {vans.length === 0 ? (
                          <span class="text-muted">No vans linked</span>
                        ) : (
                          <div class="fleet-linked-list">
                            <span class="fleet-linked-count mono-num">
                              {vans.length} van{vans.length === 1 ? "" : "s"}
                            </span>
                            <div class="fleet-linked-items">
                              {vans.map((v, idx) => (
                                <span key={v.id} class="fleet-linked-entry">
                                  {idx > 0 && <span class="text-muted">·</span>}
                                  <button
                                    type="button"
                                    class="fleet-link-btn"
                                    onClick={() => onJumpTo("vans", v.id)}
                                  >
                                    {v.name}
                                  </button>
                                </span>
                              ))}
                            </div>
                          </div>
                        )}
                      </td>
                      <td>
                        {techs.length === 0 ? (
                          <span class="text-muted">No technicians</span>
                        ) : (
                          <div class="fleet-linked-list">
                            <span class="fleet-linked-count mono-num">
                              {techs.length} tech{techs.length === 1 ? "" : "s"}
                            </span>
                            <div class="fleet-linked-items">
                              {techs.map((t, idx) => (
                                <span key={t.id} class="fleet-linked-entry">
                                  {idx > 0 && <span class="text-muted">·</span>}
                                  <button
                                    type="button"
                                    class="fleet-link-btn"
                                    onClick={() => onJumpTo("technicians", t.id)}
                                  >
                                    <span
                                      class="color-swatch fleet-swatch-sm"
                                      style={{ background: t.color || "#16a34a" }}
                                    />
                                    <span>{t.name}</span>
                                  </button>
                                </span>
                              ))}
                            </div>
                          </div>
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          class="fleet-stock-link mono-num"
                          onClick={() => navigate(`/materials?location=${encodeURIComponent(w.id)}`)}
                          title="Open this warehouse's stock in Materials & Vans"
                        >
                          <Package size={14} />
                          <span>{formatStockLabel(w)}</span>
                          <ExternalLink size={12} />
                        </button>
                      </td>
                      {canManageFleet && (
                        <td>
                          <div class="action-btns">
                            {!isArchived ? (
                              <>
                                <button
                                  type="button"
                                  class="btn-icon"
                                  disabled={readOnly}
                                  aria-label={`Edit ${w.name}`}
                                  title="Edit warehouse"
                                  onClick={() => onEditWarehouse(w)}
                                >
                                  <Edit3 size={14} />
                                </button>
                                <button
                                  type="button"
                                  class="btn-icon"
                                  disabled={readOnly}
                                  aria-label={`Archive ${w.name}`}
                                  title="Archive warehouse"
                                  onClick={() => void onToggleArchive(w, false)}
                                >
                                  <Archive size={14} />
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                class="btn btn-sm"
                                disabled={readOnly}
                                onClick={() => void onToggleArchive(w, true)}
                              >
                                <ArchiveRestore size={14} /> Restore
                              </button>
                            )}
                            <button
                              type="button"
                              class="btn-icon danger"
                              disabled={readOnly}
                              aria-label={`Delete ${w.name}`}
                              title="Remove warehouse"
                              onClick={() => onRequestDelete(w)}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div class="mobile-card-list">
            {filtered.map((w) => {
              const isArchived = Number(w.active ?? 1) === 0;
              const isFocused = focusedId === w.id;
              const vans = w.linked_vans || [];
              const techs = w.linked_technicians || [];
              return (
                <div
                  key={w.id}
                  data-fleet-id={w.id}
                  class={`mobile-record-card ${isArchived ? "fleet-row-archived" : ""} ${isFocused ? "fleet-row-focused" : ""}`}
                >
                  <div class="mobile-card-top">
                    <div class="mobile-card-title-row">
                      <Building2 size={15} class="fleet-entity-icon" />
                      <strong>{w.name}</strong>
                      {isArchived && <span class="fleet-archived-label">Archived</span>}
                    </div>
                    <button
                      type="button"
                      class="fleet-stock-link mono-num"
                      onClick={() => navigate(`/materials?location=${encodeURIComponent(w.id)}`)}
                    >
                      <Package size={13} />
                      <span>{formatStockLabel(w)}</span>
                    </button>
                  </div>
                  {w.address && (
                    <div class="fleet-address-line">
                      <MapPin size={12} />
                      <span>{w.address}</span>
                    </div>
                  )}
                  <div class="fleet-mobile-links">
                    <div class="fleet-mobile-kv">
                      <span class="text-muted">Vans ({vans.length}):</span>
                      {vans.length === 0 ? (
                        <span class="text-muted">None</span>
                      ) : (
                        <span class="fleet-linked-items">
                          {vans.map((v, idx) => (
                            <span key={v.id} class="fleet-linked-entry">
                              {idx > 0 && <span class="text-muted">·</span>}
                              <button
                                type="button"
                                class="fleet-link-btn"
                                onClick={() => onJumpTo("vans", v.id)}
                              >
                                {v.name}
                              </button>
                            </span>
                          ))}
                        </span>
                      )}
                    </div>
                    <div class="fleet-mobile-kv">
                      <span class="text-muted">Techs ({techs.length}):</span>
                      {techs.length === 0 ? (
                        <span class="text-muted">None</span>
                      ) : (
                        <span class="fleet-linked-items">
                          {techs.map((t, idx) => (
                            <span key={t.id} class="fleet-linked-entry">
                              {idx > 0 && <span class="text-muted">·</span>}
                              <button
                                type="button"
                                class="fleet-link-btn"
                                onClick={() => onJumpTo("technicians", t.id)}
                              >
                                <User size={12} />
                                <span>{t.name}</span>
                              </button>
                            </span>
                          ))}
                        </span>
                      )}
                    </div>
                  </div>
                  {w.notes && <div class="fleet-sub-meta">{w.notes}</div>}
                  {canManageFleet && (
                    <div class="mobile-card-actions">
                      {!isArchived ? (
                        <>
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={readOnly}
                            onClick={() => onEditWarehouse(w)}
                          >
                            <Edit3 size={14} /> Edit
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={readOnly}
                            onClick={() => void onToggleArchive(w, false)}
                          >
                            <Archive size={14} /> Archive
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={readOnly}
                          onClick={() => void onToggleArchive(w, true)}
                        >
                          <ArchiveRestore size={14} /> Restore
                        </button>
                      )}
                      <button
                        type="button"
                        class="btn-icon danger"
                        disabled={readOnly}
                        aria-label={`Delete ${w.name}`}
                        onClick={() => onRequestDelete(w)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
