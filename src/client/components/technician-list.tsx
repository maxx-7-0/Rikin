import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { api } from "../api";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { useBackLayer } from "../hooks/use-back-layer";
import { isOfflineReadUnavailable } from "../offline";
import type { StockLocation, Technician } from "../types";
import { CreateTechnician } from "./create-technician";
import { OfflineUnavailable } from "./offline-unavailable";
import {
  FleetDeleteModal,
  FleetLocationModal,
  VansTab,
  WarehousesTab,
  type FleetSubTab,
} from "./fleet-locations-tabs";
import { Building2, Edit3, Plus, Trash2, Truck, Users, X } from "lucide-preact";

function parseInitialTab(): FleetSubTab {
  if (typeof window === "undefined") return "technicians";
  const tab = new URLSearchParams(window.location.search).get("tab");
  if (tab === "vans" || tab === "warehouses" || tab === "technicians") return tab;
  return "technicians";
}

function parseInitialFocus(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("focus") || null;
}

function TechnicianEditModal({
  tech,
  vans,
  warehouses,
  onClose,
  onSaved,
  onError,
}: {
  tech: Technician;
  vans: StockLocation[];
  warehouses: StockLocation[];
  onClose: () => void;
  onSaved: () => Promise<void>;
  onError: (msg: string) => void;
}) {
  const { updateTechnician } = useApp();
  const [name, setName] = useState(tech.name);
  const [email, setEmail] = useState(tech.email || "");
  const [phone, setPhone] = useState(tech.phone || "");
  const [color, setColor] = useState(tech.color || "#16a34a");
  const [assignedVanId, setAssignedVanId] = useState<string>(tech.assigned_van_id || "");
  const [warehouseId, setWarehouseId] = useState<string>(tech.warehouse_id || "");
  const [saving, setSaving] = useState(false);

  useBackLayer({
    open: true,
    id: `edit-technician-modal-${tech.id}`,
    disabled: saving,
    onClose,
  });

  const activeVans = useMemo(
    () => vans.filter((v) => Number(v.active ?? 1) === 1 || v.id === assignedVanId),
    [vans, assignedVanId],
  );
  const activeWarehouses = useMemo(
    () => warehouses.filter((w) => Number(w.active ?? 1) === 1 || w.id === warehouseId),
    [warehouses, warehouseId],
  );
  const selectedVan = useMemo(
    () => activeVans.find((v) => v.id === assignedVanId) || null,
    [activeVans, assignedVanId],
  );

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (!name.trim()) {
      onError("Technician name is required.");
      return;
    }
    setSaving(true);
    try {
      await updateTechnician(tech.id, {
        name: name.trim(),
        email: email.trim(),
        phone: phone.trim(),
        color,
        assigned_van_id: assignedVanId || null,
        warehouse_id: warehouseId || null,
      });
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
          <h2>Edit Technician: {tech.name}</h2>
          <button type="button" class="btn-icon" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <form onSubmit={handleSubmit}>
          <div class="form-grid">
            <div class="form-group full-width">
              <label>Name *</label>
              <input
                type="text"
                value={name}
                onInput={(e) => setName((e.target as HTMLInputElement).value)}
                required
              />
            </div>
            <div class="form-group">
              <label>Email</label>
              <input
                type="email"
                value={email}
                onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="form-group">
              <label>Phone</label>
              <input
                type="tel"
                value={phone}
                onInput={(e) => setPhone((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="form-group">
              <label>Dispatch Color</label>
              <input
                type="color"
                value={color}
                onChange={(e) => setColor((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="form-group full-width">
              <label>Assigned Van</label>
              <select
                value={assignedVanId}
                onChange={(e) => setAssignedVanId((e.target as HTMLSelectElement).value)}
              >
                <option value="">Unassigned</option>
                {activeVans.map((v) => {
                  const otherTech = v.technician_id && v.technician_id !== tech.id ? v.technician_name : null;
                  return (
                    <option key={v.id} value={v.id}>
                      {v.name}
                      {otherTech ? ` (currently ${otherTech})` : ""}
                      {v.warehouse_name ? ` · ${v.warehouse_name}` : ""}
                    </option>
                  );
                })}
              </select>
              {selectedVan && selectedVan.technician_id && selectedVan.technician_id !== tech.id && (
                <div class="fleet-inline-hint">
                  Saving will reassign <strong>{selectedVan.name}</strong> from{" "}
                  <strong>{selectedVan.technician_name}</strong> to {tech.name}.
                </div>
              )}
            </div>

            <div class="form-group full-width">
              <label>
                Home Warehouse
                {selectedVan?.warehouse_name ? " (from assigned van)" : " (direct fallback)"}
              </label>
              {selectedVan?.warehouse_name ? (
                <div class="fleet-inherited-box">
                  Resolved via {selectedVan.name}: <strong>{selectedVan.warehouse_name}</strong>
                </div>
              ) : (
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
              )}
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={saving}>
              {saving ? "Saving..." : "Save Changes"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function TechnicianList() {
  const {
    technicians,
    refreshTechnicians,
    updateTechnician,
    deleteTechnician,
    hasPermission,
    liveDataLoaded,
    setError,
  } = useApp();
  const { readOnly } = useConnectivity();

  const [activeTab, setActiveTab] = useState<FleetSubTab>(parseInitialTab);
  const [focusedId, setFocusedId] = useState<string | null>(parseInitialFocus);
  const [locations, setLocations] = useState<StockLocation[]>([]);
  const [locationsLoading, setLocationsLoading] = useState(true);
  const [showArchivedVans, setShowArchivedVans] = useState(false);
  const [showArchivedWarehouses, setShowArchivedWarehouses] = useState(false);

  const [showCreateTech, setShowCreateTech] = useState(false);
  const [editingTech, setEditingTech] = useState<Technician | null>(null);
  const [confirmDeleteTechId, setConfirmDeleteTechId] = useState<string | null>(null);

  const [locationModal, setLocationModal] = useState<{
    mode: "van" | "warehouse";
    editing: StockLocation | null;
  } | null>(null);
  const [deleteTargetLoc, setDeleteTargetLoc] = useState<StockLocation | null>(null);

  const canManageTechnicians = hasPermission("action.fleet.manage_technicians");
  const canManageVans = hasPermission("action.fleet.manage_vans");
  const canManageWarehouses = hasPermission("action.fleet.manage_warehouses");

  const loadLocations = useCallback(async () => {
    try {
      const res = await api<{ locations: StockLocation[] }>("GET", "/api/inventory/locations?include_inactive=1");
      setLocations(res.locations || []);
    } catch (err) {
      if (!readOnly) setError((err as Error).message);
    } finally {
      setLocationsLoading(false);
    }
  }, [readOnly, setError]);

  const refreshAllFleet = useCallback(async () => {
    await Promise.allSettled([refreshTechnicians(), loadLocations()]);
  }, [refreshTechnicians, loadLocations]);

  useEffect(() => {
    void loadLocations();
  }, [loadLocations, technicians]);

  // Sync URL query param when switching sub-tabs
  const selectTab = useCallback((nextTab: FleetSubTab, nextFocus: string | null = null) => {
    setActiveTab(nextTab);
    setFocusedId(nextFocus);
    if (typeof window !== "undefined") {
      const params = new URLSearchParams();
      if (nextTab !== "technicians") params.set("tab", nextTab);
      if (nextFocus) params.set("focus", nextFocus);
      const qs = params.toString();
      window.history.replaceState({}, "", qs ? `/technicians?${qs}` : "/technicians");
    }
  }, []);

  const vans = useMemo(() => locations.filter((l) => l.type === "van"), [locations]);
  const warehouses = useMemo(() => locations.filter((l) => l.type === "warehouse"), [locations]);
  const activeVanCount = useMemo(() => vans.filter((v) => Number(v.active ?? 1) === 1).length, [vans]);
  const activeWarehouseCount = useMemo(
    () => warehouses.filter((w) => Number(w.active ?? 1) === 1).length,
    [warehouses],
  );

  const jumpToTab = useCallback(
    (tab: FleetSubTab, focusId: string) => {
      if (tab === "vans") {
        const target = vans.find((v) => v.id === focusId);
        if (target && Number(target.active ?? 1) === 0) setShowArchivedVans(true);
      } else if (tab === "warehouses") {
        const target = warehouses.find((w) => w.id === focusId);
        if (target && Number(target.active ?? 1) === 0) setShowArchivedWarehouses(true);
      }
      selectTab(tab, focusId);
    },
    [vans, warehouses, selectTab],
  );

  // Scroll focused record into view and clear focus highlight after brief moment
  useEffect(() => {
    if (!focusedId) return;
    const raf = requestAnimationFrame(() => {
      const nodes = document.querySelectorAll<HTMLElement>(`[data-fleet-id="${CSS.escape(focusedId)}"]`);
      for (const el of Array.from(nodes)) {
        if (el.offsetParent !== null) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          break;
        }
      }
    });
    const timer = window.setTimeout(() => {
      setFocusedId((prev) => (prev === focusedId ? null : prev));
    }, 3200);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [focusedId, activeTab, locationsLoading]);

  const handleDeleteTech = async (id: string) => {
    try {
      await deleteTechnician(id);
      setConfirmDeleteTechId(null);
      await loadLocations();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleToggleArchiveLocation = async (loc: StockLocation, restore: boolean) => {
    try {
      await api("PUT", `/api/inventory/locations/${loc.id}`, { active: restore ? 1 : 0 });
      await refreshAllFleet();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const renderTechDeleteControl = (t: Technician) => {
    if (!canManageTechnicians) return null;
    if (confirmDeleteTechId === t.id) {
      return (
        <div class="inline-confirm-group">
          <button type="button" class="btn btn-sm btn-danger" disabled={readOnly} onClick={() => void handleDeleteTech(t.id)}>
            Confirm
          </button>
          <button type="button" class="btn btn-sm" onClick={() => setConfirmDeleteTechId(null)}>
            Cancel
          </button>
        </div>
      );
    }
    return (
      <button
        type="button"
        class="btn-icon danger"
        disabled={readOnly}
        aria-label={`Delete ${t.name}`}
        onClick={() => setConfirmDeleteTechId(t.id)}
      >
        <Trash2 size={14} />
      </button>
    );
  };

  if (isOfflineReadUnavailable(liveDataLoaded, readOnly)) {
    return (
      <div class="page">
        <div class="page-header">
          <h1>Team &amp; Fleet</h1>
        </div>
        <OfflineUnavailable
          title="Team & Fleet"
          description="Team, van, and warehouse records stay off-device. Open Schedule to view saved visits and job packets."
        />
      </div>
    );
  }

  return (
    <div class="page">
      <div class="page-header">
        <div>
          <h1>Team &amp; Fleet</h1>
          <div class="fleet-page-subtitle">
            Connected roster of technicians, service vans, and home warehouses synced with Materials &amp; Vans.
          </div>
        </div>
        {activeTab === "technicians" && canManageTechnicians && (
          <button type="button" class="btn btn-primary" disabled={readOnly} onClick={() => setShowCreateTech(true)}>
            <Plus size={16} /> Add Technician
          </button>
        )}
      </div>

      <div class="suite-filter-tabs fleet-subtabs" role="tablist" aria-label="Team and fleet sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "technicians"}
          class={`suite-tab ${activeTab === "technicians" ? "active" : ""}`}
          onClick={() => selectTab("technicians")}
        >
          <Users size={15} />
          <span>Technicians</span>
          <span class="fleet-tab-count mono-num">{technicians.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "vans"}
          class={`suite-tab ${activeTab === "vans" ? "active" : ""}`}
          onClick={() => selectTab("vans")}
        >
          <Truck size={15} />
          <span>Vans</span>
          <span class="fleet-tab-count mono-num">{activeVanCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "warehouses"}
          class={`suite-tab ${activeTab === "warehouses" ? "active" : ""}`}
          onClick={() => selectTab("warehouses")}
        >
          <Building2 size={15} />
          <span>Warehouses</span>
          <span class="fleet-tab-count mono-num">{activeWarehouseCount}</span>
        </button>
      </div>

      {activeTab === "technicians" && (
        <>
          {technicians.length === 0 ? (
            <div class="empty-state">
              <p>No technicians yet</p>
              {canManageTechnicians && !readOnly && (
                <button type="button" class="btn" onClick={() => setShowCreateTech(true)}>
                  Add your first technician
                </button>
              )}
            </div>
          ) : (
            <>
              <div class="table-scroll desktop-only-table">
                <table class="table">
                  <thead>
                    <tr>
                      <th>Color</th>
                      <th>Technician</th>
                      <th>Contact</th>
                      <th>Assigned Van</th>
                      <th>Home Warehouse</th>
                      <th>Active Jobs</th>
                      <th>Status</th>
                      {canManageTechnicians && <th>Actions</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {technicians.map((t) => {
                      const isFocused = focusedId === t.id;
                      return (
                        <tr
                          key={t.id}
                          data-fleet-id={t.id}
                          class={`table-row ${isFocused ? "fleet-row-focused" : ""}`}
                        >
                          <td>
                            <span class="color-swatch" style={{ background: t.color }} />
                          </td>
                          <td>
                            <div class="text-bold">{t.name}</div>
                            <div class="tech-origin-meta">
                              {t.user_id ? (
                                <span class="fleet-meta-line">
                                  Synced · @{t.username || "user"}
                                  {t.user_role_name ? ` · ${t.user_role_name}` : ""}
                                </span>
                              ) : (
                                <span class="fleet-meta-line">Standalone</span>
                              )}
                            </div>
                          </td>
                          <td class="text-muted">
                            <div>{t.email || "—"}</div>
                            {t.phone && <div class="fleet-sub-meta mono-num">{t.phone}</div>}
                          </td>
                          <td>
                            {t.assigned_van_id && t.assigned_van_name ? (
                              <button
                                type="button"
                                class="fleet-link-btn"
                                onClick={() => jumpToTab("vans", t.assigned_van_id!)}
                              >
                                <Truck size={14} />
                                <span>{t.assigned_van_name}</span>
                              </button>
                            ) : (
                              <span class="text-muted">Unassigned</span>
                            )}
                          </td>
                          <td>
                            {t.home_warehouse_id && t.home_warehouse_name ? (
                              <div class="fleet-warehouse-cell">
                                <button
                                  type="button"
                                  class="fleet-link-btn"
                                  onClick={() => jumpToTab("warehouses", t.home_warehouse_id!)}
                                >
                                  <Building2 size={14} />
                                  <span>{t.home_warehouse_name}</span>
                                </button>
                                <span class="fleet-source-hint">
                                  {t.home_warehouse_source === "van" ? "via van" : "direct"}
                                </span>
                              </div>
                            ) : (
                              <span class="text-muted">—</span>
                            )}
                          </td>
                          <td class="mono-num">{t.job_count || 0}</td>
                          <td>
                            {canManageTechnicians ? (
                              <button
                                type="button"
                                class={`status-badge-sm clickable ${t.active ? "active" : "inactive"}`}
                                disabled={readOnly}
                                onClick={() =>
                                  void updateTechnician(t.id, { active: t.active ? 0 : 1 }).then(() => loadLocations())
                                }
                              >
                                {t.active ? "Active" : "Inactive"}
                              </button>
                            ) : (
                              <span class={`status-badge-sm ${t.active ? "active" : "inactive"}`}>
                                {t.active ? "Active" : "Inactive"}
                              </span>
                            )}
                          </td>
                          {canManageTechnicians && (
                            <td>
                              <div class="action-btns">
                                <button
                                  type="button"
                                  class="btn-icon"
                                  disabled={readOnly}
                                  aria-label={`Edit ${t.name}`}
                                  title="Edit technician & van assignment"
                                  onClick={() => {
                                    setConfirmDeleteTechId(null);
                                    setEditingTech(t);
                                  }}
                                >
                                  <Edit3 size={14} />
                                </button>
                                {renderTechDeleteControl(t)}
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
                {technicians.map((t) => {
                  const isFocused = focusedId === t.id;
                  return (
                    <div
                      key={t.id}
                      data-fleet-id={t.id}
                      class={`mobile-record-card ${isFocused ? "fleet-row-focused" : ""}`}
                    >
                      <div class="mobile-card-top">
                        <div class="mobile-card-title-row">
                          <span class="color-swatch" style={{ background: t.color }} />
                          <strong>{t.name}</strong>
                          <span class="fleet-meta-line">
                            {t.user_id ? `@${t.username || "user"}` : "Standalone"}
                          </span>
                        </div>
                        {canManageTechnicians ? (
                          <button
                            type="button"
                            class={`status-badge-sm clickable ${t.active ? "active" : "inactive"}`}
                            disabled={readOnly}
                            onClick={() =>
                              void updateTechnician(t.id, { active: t.active ? 0 : 1 }).then(() => loadLocations())
                            }
                          >
                            {t.active ? "Active" : "Inactive"}
                          </button>
                        ) : (
                          <span class={`status-badge-sm ${t.active ? "active" : "inactive"}`}>
                            {t.active ? "Active" : "Inactive"}
                          </span>
                        )}
                      </div>
                      <div class="mobile-card-meta">
                        <span>{t.email || "No email"}</span>
                        {t.phone && (
                          <>
                            <span>·</span>
                            <span class="mono-num">{t.phone}</span>
                          </>
                        )}
                        <span>·</span>
                        <span class="mono-num">{t.job_count || 0} active jobs</span>
                      </div>
                      <div class="fleet-mobile-links">
                        <div class="fleet-mobile-kv">
                          <span class="text-muted">Van:</span>
                          {t.assigned_van_id && t.assigned_van_name ? (
                            <button
                              type="button"
                              class="fleet-link-btn"
                              onClick={() => jumpToTab("vans", t.assigned_van_id!)}
                            >
                              <Truck size={13} />
                              <span>{t.assigned_van_name}</span>
                            </button>
                          ) : (
                            <span class="text-muted">Unassigned</span>
                          )}
                        </div>
                        <div class="fleet-mobile-kv">
                          <span class="text-muted">Warehouse:</span>
                          {t.home_warehouse_id && t.home_warehouse_name ? (
                            <button
                              type="button"
                              class="fleet-link-btn"
                              onClick={() => jumpToTab("warehouses", t.home_warehouse_id!)}
                            >
                              <Building2 size={13} />
                              <span>{t.home_warehouse_name}</span>
                            </button>
                          ) : (
                            <span class="text-muted">—</span>
                          )}
                        </div>
                      </div>
                      {canManageTechnicians && (
                        <div class="mobile-card-actions">
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={readOnly}
                            onClick={() => setEditingTech(t)}
                          >
                            <Edit3 size={14} /> Edit
                          </button>
                          {renderTechDeleteControl(t)}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}

      {activeTab === "vans" && (
        <VansTab
          vans={vans}
          warehouses={warehouses}
          technicians={technicians}
          showArchived={showArchivedVans}
          onToggleArchived={setShowArchivedVans}
          focusedId={focusedId}
          canManageFleet={canManageVans}
          readOnly={readOnly}
          onJumpTo={jumpToTab}
          onAddVan={() => setLocationModal({ mode: "van", editing: null })}
          onEditVan={(van) => setLocationModal({ mode: "van", editing: van })}
          onRequestDelete={(van) => setDeleteTargetLoc(van)}
          onToggleArchive={handleToggleArchiveLocation}
        />
      )}

      {activeTab === "warehouses" && (
        <WarehousesTab
          warehouses={warehouses}
          showArchived={showArchivedWarehouses}
          onToggleArchived={setShowArchivedWarehouses}
          focusedId={focusedId}
          canManageFleet={canManageWarehouses}
          readOnly={readOnly}
          onJumpTo={jumpToTab}
          onAddWarehouse={() => setLocationModal({ mode: "warehouse", editing: null })}
          onEditWarehouse={(wh) => setLocationModal({ mode: "warehouse", editing: wh })}
          onRequestDelete={(wh) => setDeleteTargetLoc(wh)}
          onToggleArchive={handleToggleArchiveLocation}
        />
      )}

      {showCreateTech && canManageTechnicians && (
        <CreateTechnician
          vans={vans}
          warehouses={warehouses}
          onCreated={refreshAllFleet}
          onClose={() => setShowCreateTech(false)}
        />
      )}

      {editingTech && canManageTechnicians && (
        <TechnicianEditModal
          tech={editingTech}
          vans={vans}
          warehouses={warehouses}
          onClose={() => setEditingTech(null)}
          onSaved={refreshAllFleet}
          onError={setError}
        />
      )}

      {locationModal && (
        <FleetLocationModal
          mode={locationModal.mode}
          editing={locationModal.editing}
          technicians={technicians}
          warehouses={warehouses}
          allVans={vans}
          onClose={() => setLocationModal(null)}
          onSaved={refreshAllFleet}
          onError={setError}
        />
      )}

      {deleteTargetLoc && (
        <FleetDeleteModal
          location={deleteTargetLoc}
          onClose={() => setDeleteTargetLoc(null)}
          onDone={refreshAllFleet}
          onError={setError}
        />
      )}
    </div>
  );
}
