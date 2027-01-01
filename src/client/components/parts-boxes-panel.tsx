import { useEffect, useMemo, useState } from "preact/hooks";
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  PackageCheck,
  Plus,
  QrCode,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { applyOutboxToBoxes } from "../offline";
import type { Material, PartsBox, PartUnit, StockLocation } from "../types";
import { useBackLayer } from "../hooks/use-back-layer";
import { QrLabelModal } from "./qr-label-modal";
import { EntitySearchCombobox, type EntitySearchJobOption } from "./entity-search-combobox";

interface DraftBoxLine {
  material_id: string;
  qty_packed: number;
}

export function PartsBoxActionModal({
  box,
  initialMode = "auto",
  locations,
  onClose,
  onCompleted,
}: {
  box: PartsBox;
  initialMode?: "auto" | "tech" | "warehouse";
  locations: StockLocation[];
  onClose: () => void;
  onCompleted: () => Promise<void> | void;
}) {
  const { confirmPartsBoxTechOffline, setError } = useApp();
  const hasAwaitingReturn = box.items.some((i) => i.item_status === "awaiting_return");
  const defaultMode =
    initialMode === "auto"
      ? hasAwaitingReturn
        ? "warehouse"
        : "tech"
      : initialMode;

  const [mode, setMode] = useState<"tech" | "warehouse">(defaultMode);
  const [saving, setSaving] = useState(false);
  const [notes, setNotes] = useState(box.notes || "");

  useBackLayer({
    open: true,
    id: "parts-box-action-modal",
    onClose,
    disabled: saving,
  });

  // Tech Checkoff state: qty_used per item_id
  const [usedByItem, setUsedByItem] = useState<Record<string, number>>(() => {
    const init: Record<string, number> = {};
    for (const it of box.items) {
      init[it.id] = Number(it.qty_used || 0);
    }
    return init;
  });

  // Warehouse Return state
  const defaultWarehouseId =
    locations.find((l) => l.type === "warehouse")?.id ||
    box.source_location_id ||
    locations[0]?.id ||
    "";
  const [destLocationId, setDestLocationId] = useState<string>(defaultWarehouseId);
  const [adjustStock, setAdjustStock] = useState(false);
  const [returnByItem, setReturnByItem] = useState<Record<string, number>>(() => {
    const init: Record<string, number> = {};
    for (const it of box.items) {
      const pending = Math.max(0, Number(it.qty_packed) - Number(it.qty_used) - Number(it.qty_returned));
      init[it.id] = pending;
    }
    return init;
  });

  const handleTechConfirm = async (e: Event) => {
    e.preventDefault();
    setSaving(true);
    try {
      const items = box.items.map((it) => {
        const maxAvail = Math.max(0, Number(it.qty_packed) - Number(it.qty_returned || 0));
        const used = Math.min(maxAvail, Math.max(0, Number(usedByItem[it.id] ?? 0)));
        return {
          item_id: it.id,
          qty_used: used,
          qty_unused: Math.max(0, maxAvail - used),
        };
      });
      await confirmPartsBoxTechOffline(
        box.id,
        {
          items,
          notes: notes.trim() || undefined,
        },
        box.job_id,
      );
      await onCompleted();
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleWarehouseReturn = async (e: Event) => {
    e.preventDefault();
    if (!destLocationId) {
      setError("Please choose a destination warehouse bin or location.");
      return;
    }
    setSaving(true);
    try {
      const items = box.items
        .map((it) => ({
          item_id: it.id,
          qty_returned: Math.max(0, Number(returnByItem[it.id] ?? 0)),
        }))
        .filter((x) => x.qty_returned > 0);
      await api("POST", `/api/parts-boxes/${box.id}/warehouse-return`, {
        destination_location_id: destLocationId,
        adjust_stock: adjustStock,
        items,
      });
      await onCompleted();
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <div>
            <h2>
              <Box size={18} style={{ verticalAlign: "-3px", marginRight: "6px" }} />
              {box.identifier} · {box.title || "Parts Box"}
            </h2>
            <p class="text-muted" style={{ fontSize: "12.5px", margin: "2px 0 0" }}>
              {[
                box.job_identifier ? `Job ${box.job_identifier}` : "No job linked",
                box.customer_name || "",
                box.technician_name ? `Tech: ${box.technician_name}` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          <button type="button" class="btn-icon" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div class="modal-body">
          <div class="suite-filter-tabs" style={{ marginBottom: "14px" }}>
            <button
              type="button"
              class={`suite-tab${mode === "tech" ? " active" : ""}`}
              onClick={() => setMode("tech")}
            >
              <PackageCheck size={14} /> Tech Usage Checkoff
            </button>
            <button
              type="button"
              class={`suite-tab${mode === "warehouse" ? " active" : ""}`}
              onClick={() => setMode("warehouse")}
            >
              <RotateCcw size={14} /> Warehouse Return Re-Shelf
            </button>
          </div>

          {mode === "tech" ? (
            <form onSubmit={(e) => void handleTechConfirm(e)}>
              <p class="text-muted" style={{ fontSize: "13px", marginBottom: "12px" }}>
                Mark each exact <span class="mono-num">P-xxxx</span> unit as <strong>Used</strong> on the job (deducted from shelf stock &amp; logged to the ticket) or <strong>Unused</strong> (flagged in <strong class="text-danger">red</strong> until scanned back at the warehouse).
              </p>
              <div class="box-checkoff-list">
                {box.items.map((it) => {
                  const maxAvail = Math.max(0, Number(it.qty_packed) - Number(it.qty_returned || 0));
                  const usedVal = Math.min(maxAvail, Math.max(0, Number(usedByItem[it.id] ?? 0)));
                  const unusedVal = Math.max(0, maxAvail - usedVal);
                  const isSingleSerialized = Boolean(it.part_unit_id) && Number(it.qty_packed) === 1;
                  const displayUnitCode = it.unit_code || it.part_code || "PART";

                  return (
                    <div key={it.id} class="box-checkoff-row">
                      <div class="box-checkoff-info">
                        <strong>
                          <span class="mono-num">{displayUnitCode}</span>
                          {it.part_number ? (
                            <>
                              {" "}· <span class="mono-num">{it.part_number}</span>
                            </>
                          ) : null}{" "}
                          · {it.part_name}
                        </strong>
                        <div class="text-muted mono-num" style={{ fontSize: "12px" }}>
                          {[
                            it.supplier || "",
                            it.distributor_invoice_number ? `Inv #${it.distributor_invoice_number}` : "",
                            !isSingleSerialized ? `Packed: ${it.qty_packed} ${it.unit || "ea"}` : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </div>
                      <div class="box-checkoff-controls">
                        {isSingleSerialized ? (
                          <div class="action-btns">
                            <button
                              type="button"
                              class={`btn btn-sm${usedVal === 1 ? " btn-primary" : ""}`}
                              disabled={maxAvail === 0}
                              onClick={() => setUsedByItem((prev) => ({ ...prev, [it.id]: 1 }))}
                            >
                              Used on Job
                            </button>
                            <button
                              type="button"
                              class={`btn btn-sm${usedVal === 0 && maxAvail > 0 ? " btn-danger" : ""}`}
                              disabled={maxAvail === 0}
                              onClick={() => setUsedByItem((prev) => ({ ...prev, [it.id]: 0 }))}
                            >
                              Unused (Return)
                            </button>
                          </div>
                        ) : (
                          <>
                            <div class="box-qty-field">
                              <label>Used</label>
                              <input
                                type="number"
                                min="0"
                                max={maxAvail}
                                step="1"
                                value={usedVal}
                                onInput={(e) => {
                                  const next = Math.min(
                                    maxAvail,
                                    Math.max(0, parseFloat((e.target as HTMLInputElement).value) || 0),
                                  );
                                  setUsedByItem((prev) => ({ ...prev, [it.id]: next }));
                                }}
                              />
                            </div>
                            <div class="box-qty-summary">
                              <span class={unusedVal > 0 ? "text-danger text-bold mono-num" : "text-muted mono-num"}>
                                {unusedVal} unused
                              </span>
                            </div>
                            <div class="action-btns">
                              <button
                                type="button"
                                class="btn btn-sm"
                                onClick={() => setUsedByItem((prev) => ({ ...prev, [it.id]: maxAvail }))}
                              >
                                All Used
                              </button>
                              <button
                                type="button"
                                class="btn btn-sm"
                                onClick={() => setUsedByItem((prev) => ({ ...prev, [it.id]: 0 }))}
                              >
                                None Used
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div class="form-group" style={{ marginTop: "12px" }}>
                <label>Field Checkoff Notes</label>
                <input
                  type="text"
                  value={notes}
                  onInput={(e) => setNotes((e.target as HTMLInputElement).value)}
                  placeholder="Optional technician notes about box parts..."
                />
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" onClick={onClose}>
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={saving}>
                  <CheckCircle2 size={14} /> {saving ? "Saving..." : "Confirm Used & Unused"}
                </button>
              </div>
            </form>
          ) : (
            <form onSubmit={(e) => void handleWarehouseReturn(e)}>
              <p class="text-muted" style={{ fontSize: "13px", marginBottom: "12px" }}>
                Scan unused <span class="mono-num">P-xxxx</span> units back into a warehouse bin to restore their status to <strong>In Stock</strong> and clear the <strong class="text-danger">red unconfirmed/awaiting return</strong> indicator.
              </p>
              <div class="form-grid" style={{ marginBottom: "12px" }}>
                <div class="form-group">
                  <label>Destination Bin / Warehouse *</label>
                  <select
                    value={destLocationId}
                    onChange={(e) => setDestLocationId((e.target as HTMLSelectElement).value)}
                    required
                  >
                    {locations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div class="form-group" style={{ justifyContent: "flex-end" }}>
                  <label class="po-mobile-check">
                    <input
                      type="checkbox"
                      checked={adjustStock}
                      onChange={(e) => setAdjustStock((e.target as HTMLInputElement).checked)}
                    />
                    <span>Also add returned qty to destination stock count</span>
                  </label>
                </div>
              </div>
              <div class="box-checkoff-list">
                {box.items.map((it) => {
                  const pendingReturn = Math.max(
                    0,
                    Number(it.qty_packed) - Number(it.qty_used) - Number(it.qty_returned),
                  );
                  const isSingleSerialized = Boolean(it.part_unit_id) && Number(it.qty_packed) === 1;
                  const displayUnitCode = it.unit_code || it.part_code || "PART";

                  return (
                    <div key={it.id} class="box-checkoff-row">
                      <div class="box-checkoff-info">
                        <strong>
                          <span class="mono-num">{displayUnitCode}</span>
                          {it.part_number ? ` · ${it.part_number}` : ""} · {it.part_name}
                        </strong>
                        <div class="mono-num" style={{ fontSize: "12px" }}>
                          {it.distributor_invoice_number ? `Inv #${it.distributor_invoice_number} · ` : ""}
                          Packed {it.qty_packed} · Used {it.qty_used} · Returned {it.qty_returned}
                          {pendingReturn > 0 && (
                            <span class="text-danger text-bold"> · {pendingReturn} awaiting re-shelf</span>
                          )}
                        </div>
                      </div>
                      <div class="box-checkoff-controls">
                        {isSingleSerialized ? (
                          <label class="po-mobile-check" style={{ margin: 0 }}>
                            <input
                              type="checkbox"
                              disabled={pendingReturn === 0}
                              checked={(returnByItem[it.id] ?? pendingReturn) > 0 && pendingReturn > 0}
                              onChange={(e) =>
                                setReturnByItem((prev) => ({
                                  ...prev,
                                  [it.id]: (e.target as HTMLInputElement).checked ? pendingReturn : 0,
                                }))
                              }
                            />
                            <span>{pendingReturn === 0 ? "Done" : "Re-Shelf Unit"}</span>
                          </label>
                        ) : (
                          <div class="box-qty-field">
                            <label>Re-Shelf Qty</label>
                            <input
                              type="number"
                              min="0"
                              max={pendingReturn}
                              step="1"
                              disabled={pendingReturn === 0}
                              value={returnByItem[it.id] ?? pendingReturn}
                              onInput={(e) =>
                                setReturnByItem((prev) => ({
                                  ...prev,
                                  [it.id]: Math.min(
                                    pendingReturn,
                                    Math.max(0, parseFloat((e.target as HTMLInputElement).value) || 0),
                                  ),
                                }))
                              }
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" onClick={onClose}>
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={saving || !destLocationId}>
                  <RotateCcw size={14} /> {saving ? "Re-Shelving..." : "Confirm Re-Shelved at Warehouse"}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

export function PartsBoxesPanel({
  jobId,
  technicianId,
  initialBoxCode,
  compact = false,
  onChanged,
}: {
  jobId?: string;
  technicianId?: string;
  initialBoxCode?: string | null;
  compact?: boolean;
  onChanged?: () => Promise<void> | void;
}) {
  const { materials, jobs, technicianLookup, canAdminDelete, outboxMutations, setError, hasPermission } = useApp();
  const canManageBoxes = hasPermission("action.inventory.manage_boxes");
  const [rawBoxes, setRawBoxes] = useState<PartsBox[]>([]);
  const [locations, setLocations] = useState<StockLocation[]>([]);
  const [availableUnits, setAvailableUnits] = useState<PartUnit[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<"all" | "open" | "awaiting_return" | "returned">("all");
  const [boxFilterCode, setBoxFilterCode] = useState<string>(initialBoxCode?.trim() || "");
  const [showPackModal, setShowPackModal] = useState(false);
  const [labelBox, setLabelBox] = useState<PartsBox | null>(null);
  const [actionBox, setActionBox] = useState<{ box: PartsBox; mode: "tech" | "warehouse" } | null>(null);

  useEffect(() => {
    if (initialBoxCode !== undefined) {
      setBoxFilterCode(initialBoxCode?.trim() || "");
      if (initialBoxCode?.trim()) setFilter("all");
    }
  }, [initialBoxCode]);

  // Pack New Box form (exact P-xxxx units + optional fallback catalog rows)
  const [packJobId, setPackJobId] = useState(jobId || "");
  const [packJobLabel, setPackJobLabel] = useState("");
  const [packJobTechName, setPackJobTechName] = useState("");
  const [packTechId, setPackTechId] = useState("");

  const recentJobOptions = useMemo<EntitySearchJobOption[]>(
    () =>
      jobs.slice(0, 8).map((j) => ({
        kind: "job",
        id: j.id,
        identifier: j.identifier,
        status: j.status,
        scheduled_date: j.scheduled_date,
        address: j.address || "",
        customer_id: j.customer_id,
        customer_name: j.customer_name,
        technician_id: j.technician_id,
        technician_name: j.technician_name || technicianLookup.find((t) => t.id === j.technician_id)?.name || "",
        service_type_name: j.service_type_name || undefined,
      })),
    [jobs, technicianLookup],
  );

  const resolvedPackJobLabel = useMemo(() => {
    if (packJobLabel) return packJobLabel;
    if (!packJobId) return "";
    const found = jobs.find((j) => j.id === packJobId);
    if (!found) return packJobId;
    return `${found.identifier}${found.customer_name ? ` — ${found.customer_name}` : ""}${found.scheduled_date ? ` (${found.scheduled_date})` : ""}`;
  }, [packJobLabel, packJobId, jobs]);

  const resolvedPackJobTechName = useMemo(() => {
    if (packJobTechName) return packJobTechName;
    if (!packJobId) return "";
    const found = jobs.find((j) => j.id === packJobId);
    if (!found?.technician_id) return "";
    return found.technician_name || technicianLookup.find((t) => t.id === found.technician_id)?.name || "";
  }, [packJobTechName, packJobId, jobs, technicianLookup]);
  const [packLocId, setPackLocId] = useState("");
  const [packTitle, setPackTitle] = useState("");
  const [packNotes, setPackNotes] = useState("");
  const [selectedUnitIds, setSelectedUnitIds] = useState<string[]>([]);
  const [unitSearch, setUnitSearch] = useState("");
  const [scanAddFeedback, setScanAddFeedback] = useState<string | null>(null);
  const [showFallbackCatalog, setShowFallbackCatalog] = useState(false);
  const [packLines, setPackLines] = useState<DraftBoxLine[]>([]);
  const [packing, setPacking] = useState(false);

  useBackLayer({
    open: showPackModal,
    id: "parts-box-pack-modal",
    onClose: () => setShowPackModal(false),
    disabled: packing,
  });

  const loadBoxesAndLocations = async () => {
    setLoading(true);
    try {
      const qs = jobId ? `?job_id=${encodeURIComponent(jobId)}` : "";
      const [boxRes, locRes] = await Promise.all([
        api<{ boxes: PartsBox[] }>("GET", `/api/parts-boxes${qs}`),
        api<{ locations: StockLocation[] }>("GET", "/api/inventory/locations").catch(() => ({ locations: [] })),
      ]);
      setRawBoxes(boxRes.boxes || []);
      setLocations(locRes.locations || []);
      if (!packLocId && locRes.locations?.length) {
        const wh = locRes.locations.find((l) => l.type === "warehouse") || locRes.locations[0];
        setPackLocId(wh.id);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const loadAvailableUnits = async () => {
    try {
      const res = await api<{ units: PartUnit[] }>("GET", "/api/part-units?status=in_stock");
      setAvailableUnits(res.units || []);
    } catch {
      setAvailableUnits([]);
    }
  };

  useEffect(() => {
    void loadBoxesAndLocations();
  }, [jobId]);

  const boxes = applyOutboxToBoxes(rawBoxes, outboxMutations).filter((b) =>
    technicianId ? b.technician_id === technicianId : true,
  );

  const openPackModal = () => {
    setPackJobId(jobId || "");
    const linked = jobId ? jobs.find((j) => j.id === jobId) : null;
    if (linked?.technician_id) setPackTechId(linked.technician_id);
    setSelectedUnitIds([]);
    setUnitSearch("");
    setScanAddFeedback(null);
    setPackLines([]);
    setShowFallbackCatalog(false);
    setShowPackModal(true);
    void loadAvailableUnits();
  };

  const toggleUnitSelection = (uid: string) => {
    setSelectedUnitIds((prev) => (prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]));
  };

  const handleScanOrAddUnit = () => {
    const q = unitSearch.trim().toLowerCase();
    if (!q) return;
    const exact = availableUnits.find(
      (u) => u.unit_code.toLowerCase() === q || u.part_number.toLowerCase() === q,
    );
    if (exact) {
      if (!selectedUnitIds.includes(exact.id)) {
        setSelectedUnitIds((prev) => [...prev, exact.id]);
        setScanAddFeedback(`Added ${exact.unit_code} (${exact.part_number || exact.material_name})`);
      } else {
        setScanAddFeedback(`${exact.unit_code} is already selected.`);
      }
      setUnitSearch("");
      return;
    }
    setScanAddFeedback(`No available in-stock unit matched "${unitSearch.trim()}".`);
  };

  const handleRefreshAfterAction = async () => {
    await loadBoxesAndLocations();
    if (onChanged) await onChanged();
  };

  const handleCreateBox = async (e: Event) => {
    e.preventDefault();
    const validCatalogItems = packLines.filter((l) => l.material_id && l.qty_packed > 0);
    if (selectedUnitIds.length === 0 && validCatalogItems.length === 0) {
      setError("Pick or scan at least one P-xxxx part unit to pack into the box.");
      return;
    }
    setPacking(true);
    try {
      const res = await api<{ ok: boolean; box: PartsBox }>("POST", "/api/parts-boxes", {
        job_id: packJobId || null,
        technician_id: packTechId || null,
        source_location_id: packLocId || null,
        title: packTitle.trim() || undefined,
        notes: packNotes.trim() || undefined,
        unit_ids: selectedUnitIds.length > 0 ? selectedUnitIds : undefined,
        items: validCatalogItems.length > 0 ? validCatalogItems : undefined,
      });
      setShowPackModal(false);
      setPackTitle("");
      setPackNotes("");
      setSelectedUnitIds([]);
      setPackLines([]);
      await handleRefreshAfterAction();
      if (res.box) setLabelBox(res.box);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPacking(false);
    }
  };

  const handleDeleteBox = async (id: string) => {
    try {
      await api("DELETE", `/api/parts-boxes/${id}`);
      await handleRefreshAfterAction();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const normalizedBoxFilter = boxFilterCode.trim().toLowerCase();
  const filteredBoxes = boxes.filter((b) => {
    if (normalizedBoxFilter) {
      const matchesBox =
        b.identifier.toLowerCase().includes(normalizedBoxFilter) ||
        (b.title || "").toLowerCase().includes(normalizedBoxFilter) ||
        (b.job_identifier || "").toLowerCase().includes(normalizedBoxFilter) ||
        (b.customer_name || "").toLowerCase().includes(normalizedBoxFilter);
      if (!matchesBox) return false;
    }
    if (filter === "open") return b.status === "packed" || b.status === "checked_out";
    if (filter === "awaiting_return") return (b.awaiting_return_total ?? 0) > 0;
    if (filter === "returned") return b.status === "returned" || b.status === "closed";
    return true;
  });

  const openUnconfirmedUnits = boxes.reduce((sum, b) => sum + Number(b.unconfirmed_total || 0), 0);

  const normalizedUnitFilter = unitSearch.trim().toLowerCase();
  const filteredAvailableUnits = availableUnits.filter((u) => {
    if (!normalizedUnitFilter) return true;
    return (
      u.unit_code.toLowerCase().includes(normalizedUnitFilter) ||
      u.part_number.toLowerCase().includes(normalizedUnitFilter) ||
      (u.material_name || "").toLowerCase().includes(normalizedUnitFilter) ||
      u.distributor_name.toLowerCase().includes(normalizedUnitFilter) ||
      u.distributor_invoice_number.toLowerCase().includes(normalizedUnitFilter)
    );
  });

  // Group available units by MPN / material for fast picking
  const groupedUnits = new Map<string, { label: string; mpn: string; units: PartUnit[] }>();
  for (const u of filteredAvailableUnits) {
    const key = u.material_id;
    const entry = groupedUnits.get(key) || {
      label: u.material_name || "Part",
      mpn: u.part_number || "",
      units: [],
    };
    entry.units.push(u);
    groupedUnits.set(key, entry);
  }

  return (
    <div class="parts-boxes-section">
      <div class="parts-boxes-toolbar">
        <div>
          <div class="parts-boxes-heading">
            <strong>{jobId ? `Assigned Parts Boxes (${boxes.length})` : `Parts Boxes & Job Kits (${boxes.length})`}</strong>
            {openUnconfirmedUnits > 0 && (
              <span class="text-danger text-bold mono-num">
                <AlertTriangle size={13} style={{ verticalAlign: "-2px", marginRight: "4px" }} />
                {openUnconfirmedUnits} unit{openUnconfirmedUnits === 1 ? "" : "s"} with tech (unconfirmed / unreturned)
              </span>
            )}
          </div>
          {!compact && (
            <p class="text-muted" style={{ fontSize: "12.5px", margin: "2px 0 0" }}>
              Pick exact <span class="mono-num">P-xxxx</span> units into a <span class="mono-num">BO-xxxx</span> box without deducting shelf stock. Techs confirm used vs. unused per unit; unused units scan back at the warehouse to re-shelve.
            </p>
          )}
        </div>
        <div class="action-btns">
          {!jobId && (
            <div class="suite-filter-tabs">
              {(
                [
                  ["all", "All"],
                  ["open", "With Tech"],
                  ["awaiting_return", "Awaiting Return"],
                  ["returned", "Closed / Returned"],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  class={`suite-tab${filter === val ? " active" : ""}`}
                  onClick={() => setFilter(val)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {canManageBoxes && (
            <button type="button" class="btn btn-sm btn-primary" onClick={openPackModal}>
              <Plus size={14} /> Pack Parts Box
            </button>
          )}
        </div>
      </div>

      {boxFilterCode.trim() && (
        <div class="parts-box-filter-banner">
          <span>
            Showing Parts Box matching <strong class="mono-num">{boxFilterCode}</strong>
          </span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => setBoxFilterCode("")}
          >
            <X size={12} /> Show All Boxes
          </button>
        </div>
      )}

      {loading ? (
        <p class="text-muted">Loading parts boxes…</p>
      ) : filteredBoxes.length === 0 ? (
        <div class="empty-state" style={{ padding: compact ? "16px" : undefined }}>
          <p>{jobId ? "No parts boxes packed for this ticket yet." : "No parts boxes match this filter."}</p>
        </div>
      ) : (
        <div class="parts-boxes-grid">
          {filteredBoxes.map((box) => {
            const unconfirmed = Number(box.unconfirmed_total || 0);
            const awaitingReturn = Number(box.awaiting_return_total || 0);
            const isHighlighted = Boolean(
              normalizedBoxFilter && box.identifier.toLowerCase() === normalizedBoxFilter,
            );
            return (
              <div
                key={box.id}
                class={`parts-box-card${isHighlighted ? " is-highlighted" : ""}`}
              >
                <div class="parts-box-card-head">
                  <div>
                    <div class="parts-box-title-line">
                      <span class="mono-num text-bold">{box.identifier}</span>
                      <span class="meta-dot">·</span>
                      <span>{box.title || "Job Parts Box"}</span>
                    </div>
                    <div class="parts-box-meta-line text-muted">
                      {[
                        box.job_identifier ? `Job ${box.job_identifier}` : "Unassigned",
                        box.customer_name || "",
                        box.technician_name ? `Tech: ${box.technician_name}` : "",
                        box.status.replaceAll("_", " ").toUpperCase(),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  </div>
                  <div class="action-btns">
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => setLabelBox(box)}
                      title="Generate & Print Box QR Label"
                    >
                      <QrCode size={13} /> Label QR
                    </button>
                    {box.status !== "returned" && box.status !== "closed" && (
                      <button
                        type="button"
                        class="btn btn-sm btn-primary"
                        onClick={() => setActionBox({ box, mode: awaitingReturn > 0 ? "warehouse" : "tech" })}
                      >
                        {awaitingReturn > 0 ? (
                          <>
                            <RotateCcw size={13} /> Scan Return
                          </>
                        ) : (
                          <>
                            <PackageCheck size={13} /> Tech Checkoff
                          </>
                        )}
                      </button>
                    )}
                    {canAdminDelete && (
                      <button
                        type="button"
                        class="btn-icon danger"
                        aria-label={`Delete ${box.identifier}`}
                        onClick={() => void handleDeleteBox(box.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {unconfirmed > 0 && (
                  <div class="parts-box-red-alert mono-num">
                    <AlertTriangle size={13} />
                    <span>
                      {awaitingReturn > 0
                        ? `${awaitingReturn} unused unit${awaitingReturn === 1 ? "" : "s"} awaiting warehouse scan & re-shelf`
                        : `${unconfirmed} unit${unconfirmed === 1 ? "" : "s"} with tech — not yet confirmed used`}
                    </span>
                  </div>
                )}

                <div class="parts-box-items-table">
                  {box.items.map((it) => {
                    const pendingQty = Math.max(
                      0,
                      Number(it.qty_packed) - Number(it.qty_used) - Number(it.qty_returned),
                    );
                    const unitTag = it.unit_code || it.part_code || "PART";
                    return (
                      <div key={it.id} class="parts-box-item-row">
                        <div>
                          <span class="mono-num text-bold">{unitTag}</span>
                          {it.part_number ? (
                            <span class="mono-num"> · {it.part_number}</span>
                          ) : null}{" "}
                          <span>{it.part_name}</span>
                          {(it.supplier || it.distributor_invoice_number) && (
                            <span class="text-muted">
                              {" "}
                              ·{" "}
                              {[
                                it.supplier || "",
                                it.distributor_invoice_number ? `Inv #${it.distributor_invoice_number}` : "",
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          )}
                        </div>
                        <div class="mono-num parts-box-item-counts">
                          <span>Packed {it.qty_packed}</span>
                          {it.qty_used > 0 && <span class="text-success"> · Used {it.qty_used}</span>}
                          {it.qty_returned > 0 && <span class="text-muted"> · Re-shelved {it.qty_returned}</span>}
                          {pendingQty > 0 && (
                            <span class="text-danger text-bold">
                              {" "}
                              · {pendingQty} {it.item_status === "awaiting_return" ? "awaiting return" : "with tech"}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {showPackModal && (
        <div class="modal-overlay" onClick={() => setShowPackModal(false)}>
          <div class="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Pack New Parts Box (BO)</h2>
              <button type="button" class="btn-icon" onClick={() => setShowPackModal(false)} aria-label="Close">
                <X size={18} />
              </button>
            </div>
            <form class="modal-body" onSubmit={(e) => void handleCreateBox(e)}>
              <p class="text-muted" style={{ fontSize: "12.5px", margin: "0 0 12px" }}>
                Assigns a sequential <strong>BO-xxxx</strong> ID and QR label. Select or scan exact <strong>P-xxxx</strong> units below. Stock counts are <strong>not deducted</strong> when packed — unconfirmed items display in <span class="text-danger text-bold">red</span> until confirmed used or scanned back at the warehouse.
              </p>
              <div class="form-grid">
                <div class="form-group">
                  <label htmlFor="pack-box-job-combobox">Assigned Job Ticket</label>
                  <EntitySearchCombobox
                    id="pack-box-job-combobox"
                    mode="job"
                    value={packJobId}
                    selectedLabel={resolvedPackJobLabel}
                    emptyOptionLabel="General / Unassigned Kit"
                    recentItems={recentJobOptions}
                    disabled={Boolean(jobId)}
                    ariaLabel="Assigned Job Ticket"
                    onSelect={(item) => {
                      if (!item || item.kind !== "job") {
                        setPackJobId("");
                        setPackJobLabel("");
                        setPackJobTechName("");
                        return;
                      }
                      setPackJobId(item.id);
                      setPackJobLabel(
                        `${item.identifier}${item.customer_name ? ` — ${item.customer_name}` : ""}${item.scheduled_date ? ` (${item.scheduled_date})` : ""}`,
                      );
                      const techName =
                        item.technician_name ||
                        technicianLookup.find((t) => t.id === item.technician_id)?.name ||
                        "";
                      setPackJobTechName(techName);
                    }}
                  />
                </div>
                <div class="form-group">
                  <label>Technician Carrying Box</label>
                  <select value={packTechId} onChange={(e) => setPackTechId((e.target as HTMLSelectElement).value)}>
                    <option value="">
                      {resolvedPackJobTechName
                        ? `Auto from job (${resolvedPackJobTechName})`
                        : "Auto from job / Unassigned"}
                    </option>
                    {technicianLookup.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                  {!packTechId && resolvedPackJobTechName && (
                    <span class="entity-combobox-field-hint">
                      Auto-assigned from ticket: <strong>{resolvedPackJobTechName}</strong>
                    </span>
                  )}
                </div>
                <div class="form-group">
                  <label>Source Warehouse / Location</label>
                  <select value={packLocId} onChange={(e) => setPackLocId((e.target as HTMLSelectElement).value)}>
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div class="form-group">
                  <label>Box Label / Title</label>
                  <input
                    type="text"
                    value={packTitle}
                    onInput={(e) => setPackTitle((e.target as HTMLInputElement).value)}
                    placeholder="e.g. RTU #2 Service Kit"
                  />
                </div>
              </div>

              {/* Exact P-xxxx Unit Picker */}
              <div class="po-lines-header" style={{ marginTop: "14px" }}>
                <strong>
                  Pick or Scan Exact P-xxxx Units ({selectedUnitIds.length} selected)
                </strong>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setShowFallbackCatalog((v) => !v);
                    if (!showFallbackCatalog && packLines.length === 0) {
                      setPackLines([{ material_id: "", qty_packed: 1 }]);
                    }
                  }}
                >
                  {showFallbackCatalog ? "Hide Bulk Catalog Row" : "+ Bulk Catalog Item"}
                </button>
              </div>

              <div class="box-unit-scan-row">
                <div class="search-input-wrap" style={{ flex: 1 }}>
                  <Search size={14} class="search-icon" />
                  <input
                    type="text"
                    class="search-input"
                    placeholder="Scan or type P-xxxx, MPN (ADH73150210), distributor, or invoice #…"
                    value={unitSearch}
                    onInput={(e) => setUnitSearch((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleScanOrAddUnit();
                      }
                    }}
                  />
                </div>
                <button type="button" class="btn btn-sm" onClick={handleScanOrAddUnit}>
                  Quick Add
                </button>
              </div>
              {scanAddFeedback && (
                <div class="text-muted" style={{ fontSize: "12px", marginBottom: "6px" }}>
                  {scanAddFeedback}
                </div>
              )}

              <div class="box-unit-picker">
                {availableUnits.length === 0 ? (
                  <div class="text-muted" style={{ padding: "12px", fontSize: "12.5px" }}>
                    No in-stock <span class="mono-num">P-xxxx</span> units available. Receive units on the Inventory page or use "+ Bulk Catalog Item".
                  </div>
                ) : groupedUnits.size === 0 ? (
                  <div class="text-muted" style={{ padding: "12px", fontSize: "12.5px" }}>
                    No in-stock units match "{unitSearch}".
                  </div>
                ) : (
                  Array.from(groupedUnits.entries()).map(([matId, group]) => (
                    <div key={matId} class="box-unit-group">
                      <div class="box-unit-group-head">
                        <span class="mono-num text-bold">{group.mpn || group.label}</span>
                        {group.mpn && <span class="text-muted"> · {group.label}</span>}
                        <span class="text-muted mono-num" style={{ marginLeft: "auto", fontSize: "11.5px" }}>
                          {group.units.length} avail
                        </span>
                      </div>
                      <div class="box-unit-group-items">
                        {group.units.map((u) => {
                          const checked = selectedUnitIds.includes(u.id);
                          return (
                            <label key={u.id} class={`box-unit-option${checked ? " is-selected" : ""}`}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleUnitSelection(u.id)}
                              />
                              <span class="mono-num text-bold">{u.unit_code}</span>
                              <span class="text-muted" style={{ fontSize: "12px" }}>
                                {[
                                  u.distributor_name || "",
                                  u.distributor_invoice_number ? `Inv #${u.distributor_invoice_number}` : "",
                                  u.location_name || "",
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  ))
                )}
              </div>

              {showFallbackCatalog && (
                <div class="po-lines-stack" style={{ marginTop: "10px" }}>
                  {packLines.map((line, idx) => (
                    <div key={idx} class="box-pack-line-row">
                      <select
                        value={line.material_id}
                        onChange={(e) => {
                          const mid = (e.target as HTMLSelectElement).value;
                          setPackLines((prev) => prev.map((r, i) => (i === idx ? { ...r, material_id: mid } : r)));
                        }}
                      >
                        <option value="">Optional non-serialized bulk item...</option>
                        {materials.map((m: Material) => (
                          <option key={m.id} value={m.id}>
                            {m.part_number ? `[${m.part_number}] ` : ""}
                            {m.name} — {m.in_stock} {m.unit} in stock
                          </option>
                        ))}
                      </select>
                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={line.qty_packed}
                        onInput={(e) => {
                          const qty = Math.max(1, parseFloat((e.target as HTMLInputElement).value) || 1);
                          setPackLines((prev) => prev.map((r, i) => (i === idx ? { ...r, qty_packed: qty } : r)));
                        }}
                        style={{ width: "86px" }}
                      />
                      <button
                        type="button"
                        class="btn-icon danger"
                        onClick={() => setPackLines((prev) => prev.filter((_, i) => i !== idx))}
                        aria-label="Remove row"
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div class="form-group" style={{ marginTop: "12px" }}>
                <label>Packing Notes</label>
                <input
                  type="text"
                  value={packNotes}
                  onInput={(e) => setPackNotes((e.target as HTMLInputElement).value)}
                  placeholder="Optional handling or return notes..."
                />
              </div>

              <div class="modal-footer">
                <button type="button" class="btn" onClick={() => setShowPackModal(false)}>
                  Cancel
                </button>
                <button
                  type="submit"
                  class="btn btn-primary"
                  disabled={packing || (selectedUnitIds.length === 0 && packLines.every((l) => !l.material_id))}
                >
                  <QrCode size={14} />{" "}
                  {packing
                    ? "Packing..."
                    : `Create Box (${selectedUnitIds.length} unit${selectedUnitIds.length === 1 ? "" : "s"}) & Print QR`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {labelBox && <QrLabelModal target={{ kind: "box", box: labelBox }} onClose={() => setLabelBox(null)} />}

      {actionBox && (
        <PartsBoxActionModal
          box={actionBox.box}
          initialMode={actionBox.mode}
          locations={locations}
          onClose={() => setActionBox(null)}
          onCompleted={handleRefreshAfterAction}
        />
      )}
    </div>
  );
}
