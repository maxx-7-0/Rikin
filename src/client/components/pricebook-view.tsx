import { useEffect, useMemo, useState } from "preact/hooks";
import { BookOpen, Edit3, Lock, Package, Plus, Search, Trash2, X } from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import type { PartUnit, PricebookItem } from "../types";

const CATEGORIES = ["Service", "Maintenance", "Repair", "Rebuild", "Replacement", "Upgrade"];

interface DraftLinkedPart {
  material_id: string;
  part_unit_id: string;
  quantity: number;
}

interface PricebookForm {
  code: string;
  name: string;
  description: string;
  category: string;
  labor_minutes: number;
  labor_cost: number;
  flat_fee: number;
  parts_cost: number;
  retail_price: number;
  taxable: boolean;
}

const EMPTY_FORM: PricebookForm = {
  code: "",
  name: "",
  description: "",
  category: "Service",
  labor_minutes: 60,
  labor_cost: 45,
  flat_fee: 0,
  parts_cost: 25,
  retail_price: 225,
  taxable: true,
};

export function PricebookView({ hideCosts = false }: { hideCosts?: boolean }) {
  const { materials, setError, canAdminDelete, openAuthModal } = useApp();
  const [items, setItems] = useState<PricebookItem[]>([]);
  const [allPartUnits, setAllPartUnits] = useState<PartUnit[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [showModal, setShowModal] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [form, setForm] = useState<PricebookForm>(EMPTY_FORM);
  const [linkedParts, setLinkedParts] = useState<DraftLinkedPart[]>([]);
  const [saving, setSaving] = useState(false);

  useBackLayer({
    open: showModal,
    id: "pricebook-item-modal",
    onClose: () => setShowModal(false),
    disabled: saving,
  });

  const loadItems = async () => {
    setLoading(true);
    try {
      const res = await api<{ items: PricebookItem[] }>("GET", "/api/pricebook");
      setItems(res.items || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const loadPartUnits = async () => {
    try {
      const res = await api<{ units: PartUnit[] }>("GET", "/api/part-units");
      setAllPartUnits(res.units || []);
    } catch {
      setAllPartUnits([]);
    }
  };

  useEffect(() => {
    void loadItems();
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (categoryFilter !== "all" && item.category !== categoryFilter) return false;
      if (!q) return true;
      const partHit = (item.linked_parts || []).some(
        (p) =>
          (p.part_number || "").toLowerCase().includes(q) ||
          (p.material_name || "").toLowerCase().includes(q) ||
          (p.resolved_unit_code || "").toLowerCase().includes(q),
      );
      return (
        item.name.toLowerCase().includes(q) ||
        item.code.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        partHit
      );
    });
  }, [items, search, categoryFilter]);

  const openCreate = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setLinkedParts([]);
    setShowModal(true);
    void loadPartUnits();
  };

  const openEdit = (item: PricebookItem) => {
    setEditingId(item.id);
    setForm({
      code: item.code,
      name: item.name,
      description: item.description,
      category: item.category,
      labor_minutes: item.labor_minutes,
      labor_cost: item.labor_cost ?? 0,
      flat_fee: item.flat_fee ?? 0,
      parts_cost: item.parts_cost ?? 0,
      retail_price: item.retail_price,
      taxable: item.taxable !== 0,
    });
    setLinkedParts(
      (item.linked_parts || []).map((p) => ({
        material_id: p.material_id,
        part_unit_id: p.part_unit_id || "",
        quantity: Number(p.quantity || 1),
      })),
    );
    setShowModal(true);
    void loadPartUnits();
  };

  const resolveLinkedPartPreview = (lp: DraftLinkedPart) => {
    const mat = materials.find((m) => m.id === lp.material_id);
    const matUnits = allPartUnits.filter(
      (u) =>
        u.material_id === lp.material_id &&
        ["in_stock", "with_tech", "awaiting_return"].includes(u.status),
    );
    const specific = lp.part_unit_id ? allPartUnits.find((u) => u.id === lp.part_unit_id) : null;
    const fifo = matUnits[0] || null;
    const unit = specific || fifo;
    const unitCost = unit ? Number(unit.unit_cost ?? mat?.unit_cost ?? 0) : Number(mat?.unit_cost ?? 0);
    return {
      mat,
      matUnits,
      unit,
      source: unit ? ("p_unit" as const) : ("mpn_default" as const),
      unitCost,
      lineCost: Math.round(unitCost * (lp.quantity || 1) * 100) / 100,
    };
  };

  const validLinkedParts = linkedParts.filter((lp) => lp.material_id);
  const computedPartsCost =
    validLinkedParts.length > 0
      ? Math.round(validLinkedParts.reduce((s, lp) => s + resolveLinkedPartPreview(lp).lineCost, 0) * 100) / 100
      : form.parts_cost || 0;
  const computedPartsSource =
    validLinkedParts.length === 0
      ? "Manual"
      : validLinkedParts.some((lp) => resolveLinkedPartPreview(lp).source === "p_unit")
        ? "P-xxxx landed"
        : "MPN default";

  const handleSave = async (e: Event) => {
    e.preventDefault();
    if (!form.name.trim()) {
      setError("Bundle name is required");
      return;
    }
    setSaving(true);
    try {
      const payload = {
        ...form,
        parts_cost: computedPartsCost,
        unit_cost: (form.labor_cost || 0) + (form.flat_fee || 0) + computedPartsCost,
        parts: validLinkedParts.map((lp) => ({
          material_id: lp.material_id,
          part_unit_id: lp.part_unit_id || null,
          quantity: lp.quantity || 1,
        })),
      };
      if (editingId) {
        await api("PUT", `/api/pricebook/${editingId}`, payload);
      } else {
        await api("POST", "/api/pricebook", payload);
      }
      setShowModal(false);
      await loadItems();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api("DELETE", `/api/pricebook/${id}`);
      setConfirmDeleteId(null);
      await loadItems();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const renderDeleteButton = (item: PricebookItem) => {
    if (!canAdminDelete) {
      return (
        <button type="button" class="btn-icon" title="Admin PIN required to remove pricebook items" onClick={openAuthModal}>
          <Lock size={14} />
        </button>
      );
    }
    if (confirmDeleteId === item.id) {
      return (
        <div class="inline-confirm-group">
          <button type="button" class="btn btn-sm btn-danger" onClick={() => void handleDelete(item.id)}>Confirm</button>
          <button type="button" class="btn btn-sm" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
        </div>
      );
    }
    return (
      <button type="button" class="btn-icon danger" onClick={() => setConfirmDeleteId(item.id)} title="Archive item">
        <Trash2 size={14} />
      </button>
    );
  };

  const previewCost = (form.labor_cost || 0) + (form.flat_fee || 0) + computedPartsCost;
  const previewMargin = (form.retail_price || 0) - previewCost;
  const previewMarginPct =
    form.retail_price > 0 ? Math.round((previewMargin / form.retail_price) * 1000) / 10 : 0;

  return (
    <div class="page">
      <div class="page-header">
        <div>
          <h1>Flat-Rate Pricebook</h1>
          <p class="text-muted">
            Standardized labor, flat-rate fees, and linked inventory MPN parts with real <span class="mono-num">P-xxxx</span> margin tracking.
          </p>
        </div>
        <div class="page-header-right">
          {!hideCosts && (
            <button type="button" class="btn btn-primary" onClick={openCreate}>
              <Plus size={16} /> New Flat-Rate Item
            </button>
          )}
        </div>
      </div>

      <div class="toolbar">
        <div class="search-box">
          <Search size={14} />
          <input
            type="text"
            placeholder="Search code, bundle, MPN, or P-xxxx unit..."
            value={search}
            onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
          />
        </div>
        <select
          class="filter-select"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter((e.target as HTMLSelectElement).value)}
        >
          <option value="all">All Categories ({items.length})</option>
          {CATEGORIES.map((cat) => (
            <option key={cat} value={cat}>{cat}</option>
          ))}
        </select>
      </div>

      {loading ? (
        <div class="loading-text">Loading pricebook...</div>
      ) : filtered.length === 0 ? (
        <div class="empty-state">
          <BookOpen size={24} />
          <p>No flat-rate items match your filter.</p>
        </div>
      ) : (
        <>
          <div class="table-scroll desktop-only-table">
            <table class="table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Service Bundle &amp; Linked MPN Parts</th>
                  <th>Category</th>
                  <th>Labor</th>
                  {!hideCosts && <th class="text-right">Landed Cost</th>}
                  <th class="text-right">Retail Price</th>
                  {!hideCosts && <th class="text-right">Gross Margin</th>}
                  <th>Tax</th>
                  {!hideCosts && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {filtered.map((item) => {
                  const unitCost = Number(item.unit_cost ?? 0);
                  const laborCost = Number(item.labor_cost ?? 0);
                  const flatFee = Number(item.flat_fee ?? 0);
                  const partsCost = Number(item.parts_cost ?? 0);
                  const marginPct = Number(item.margin_percent ?? 0);
                  const marginDollars = Number(item.margin_dollars ?? 0);
                  const parts = item.linked_parts || [];
                  const sourceLabel =
                    item.parts_cost_source === "p_unit"
                      ? "P-xxxx landed"
                      : item.parts_cost_source === "mpn_default"
                        ? "MPN default"
                        : "Manual";

                  return (
                    <tr key={item.id} class="table-row">
                      <td class="identifier">{item.code || "—"}</td>
                      <td>
                        <div class="text-bold">{item.name}</div>
                        {item.description && <div class="text-muted" style={{ fontSize: 12 }}>{item.description}</div>}
                        {parts.length > 0 && (
                          <div class="pb-linked-summary mono-num">
                            {parts.map((lp, idx) => (
                              <span key={`${item.id}-lp-${idx}`}>
                                {idx > 0 && " · "}
                                {lp.quantity}× {lp.part_number || lp.sku || lp.material_name}
                                {lp.resolved_unit_code ? ` (${lp.resolved_unit_code})` : ""}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td>{item.category}</td>
                      <td class="tabular-nums text-muted">
                        {item.labor_minutes}m
                        {flatFee > 0 && !hideCosts ? ` · Fee $${flatFee.toFixed(0)}` : ""}
                      </td>
                      {!hideCosts && (
                        <td
                          class="text-right tabular-nums text-muted"
                          title={`Labor $${laborCost.toFixed(2)} + Fee $${flatFee.toFixed(2)} + Parts $${partsCost.toFixed(2)}`}
                        >
                          <div>${unitCost.toFixed(2)}</div>
                          <div style={{ fontSize: "11px" }}>{sourceLabel}</div>
                        </td>
                      )}
                      <td class="text-right tabular-nums text-bold">${item.retail_price.toFixed(2)}</td>
                      {!hideCosts && (
                        <td class="text-right tabular-nums">
                          <span class={`badge ${marginPct >= 50 ? "badge-success" : marginPct >= 30 ? "badge-warning" : "badge-danger"}`}>
                            {marginPct.toFixed(1)}% (${marginDollars.toFixed(0)})
                          </span>
                        </td>
                      )}
                      <td class="text-muted">{item.taxable ? "Taxable" : "Exempt"}</td>
                      {!hideCosts && (
                        <td>
                          <div class="action-btns">
                            <button type="button" class="btn-icon" onClick={() => openEdit(item)} title="Edit item">
                              <Edit3 size={14} />
                            </button>
                            {renderDeleteButton(item)}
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
            {filtered.map((item) => {
              const parts = item.linked_parts || [];
              const marginPct = Number(item.margin_percent ?? 0);
              return (
                <div key={item.id} class="mobile-record-card">
                  <div class="mobile-card-top">
                    <div>
                      {item.code && <div class="identifier" style={{ fontSize: 11.5 }}>{item.code}</div>}
                      <strong>{item.name}</strong>
                    </div>
                    <strong class="mono-num">${item.retail_price.toFixed(2)}</strong>
                  </div>
                  {item.description && <p class="mobile-card-sub text-muted">{item.description}</p>}
                  {parts.length > 0 && (
                    <div class="pb-linked-summary mono-num" style={{ marginTop: 4 }}>
                      {parts.map((lp, idx) => (
                        <span key={`${item.id}-mlp-${idx}`}>
                          {idx > 0 && " · "}
                          {lp.quantity}× {lp.part_number || lp.material_name}
                          {lp.resolved_unit_code ? ` (${lp.resolved_unit_code})` : ""}
                        </span>
                      ))}
                    </div>
                  )}
                  <div class="mobile-card-meta">
                    <span>{item.category}</span>
                    <span>·</span>
                    <span class="mono-num">{item.labor_minutes}m</span>
                    {!hideCosts && (
                      <>
                        <span>·</span>
                        <span class="mono-num">Margin {marginPct.toFixed(1)}%</span>
                      </>
                    )}
                  </div>
                  {!hideCosts && (
                    <div class="mobile-card-actions">
                      <button type="button" class="btn btn-sm" onClick={() => openEdit(item)}>
                        <Edit3 size={14} /> Edit
                      </button>
                      {renderDeleteButton(item)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {showModal && (
        <div class="modal-overlay" onClick={() => setShowModal(false)}>
          <div class="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>{editingId ? "Edit Flat-Rate Bundle" : "New Flat-Rate Bundle"}</h2>
              <button type="button" class="btn-icon" onClick={() => setShowModal(false)}><X size={16} /></button>
            </div>
            <form onSubmit={(e) => void handleSave(e)}>
              <div class="form-grid">
                <div class="form-group">
                  <label>Task Code</label>
                  <input
                    type="text"
                    value={form.code}
                    placeholder="HVAC-CAP"
                    onInput={(e) => setForm({ ...form, code: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label>Category</label>
                  <select
                    value={form.category}
                    onChange={(e) => setForm({ ...form, category: (e.target as HTMLSelectElement).value })}
                  >
                    {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div class="form-group full-width">
                  <label>Bundle Name *</label>
                  <input
                    type="text"
                    required
                    value={form.name}
                    placeholder="Dual Run Capacitor Replacement"
                    onInput={(e) => setForm({ ...form, name: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group full-width">
                  <label>Customer-Facing Description</label>
                  <textarea
                    rows={2}
                    value={form.description}
                    onInput={(e) => setForm({ ...form, description: (e.target as HTMLTextAreaElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label>Est. Labor (min)</label>
                  <input
                    type="number"
                    min={0}
                    step={15}
                    value={form.labor_minutes}
                    onInput={(e) => setForm({ ...form, labor_minutes: parseInt((e.target as HTMLInputElement).value, 10) || 0 })}
                  />
                </div>
                <div class="form-group">
                  <label>Labor Cost ($)</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={form.labor_cost}
                    onInput={(e) => setForm({ ...form, labor_cost: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                  />
                </div>
                <div class="form-group">
                  <label>Flat-Rate Overhead Fee ($)</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={form.flat_fee}
                    onInput={(e) => setForm({ ...form, flat_fee: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                  />
                </div>
                <div class="form-group">
                  <label>
                    Bundled Parts Cost ($) · <span class="text-muted">{computedPartsSource}</span>
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    disabled={validLinkedParts.length > 0}
                    value={computedPartsCost}
                    onInput={(e) => setForm({ ...form, parts_cost: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                  />
                </div>
                <div class="form-group">
                  <label>Retail Price ($)</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={form.retail_price}
                    onInput={(e) => setForm({ ...form, retail_price: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                  />
                </div>
                <div class="form-group" style={{ justifyContent: "flex-end" }}>
                  <label class="pb-checkbox-row" style={{ marginBottom: 6 }}>
                    <input
                      type="checkbox"
                      checked={form.taxable}
                      onChange={(e) => setForm({ ...form, taxable: (e.target as HTMLInputElement).checked })}
                    />
                    <span>Taxable service bundle</span>
                  </label>
                </div>

                {/* Linked MPN Inventory Parts */}
                <div class="form-group full-width">
                  <div class="pb-linked-header">
                    <label style={{ margin: 0 }}>
                      <Package size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
                      Linked Inventory MPN Parts ({linkedParts.length})
                    </label>
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() =>
                        setLinkedParts((prev) => [
                          ...prev,
                          { material_id: materials[0]?.id || "", part_unit_id: "", quantity: 1 },
                        ])
                      }
                      disabled={materials.length === 0}
                    >
                      <Plus size={13} /> Link MPN Part
                    </button>
                  </div>
                  {linkedParts.length === 0 ? (
                    <p class="text-muted" style={{ fontSize: 12, margin: "4px 0 0" }}>
                      No MPN parts linked. Link inventory MPNs to auto-calculate landed <span class="mono-num">P-xxxx</span> unit cost and reserve stock when converted to a job.
                    </p>
                  ) : (
                    <div class="pb-linked-list">
                      {linkedParts.map((lp, idx) => {
                        const prev = resolveLinkedPartPreview(lp);
                        return (
                          <div key={`lp-row-${idx}`} class="pb-linked-row">
                            <select
                              value={lp.material_id}
                              onChange={(e) => {
                                const mid = (e.target as HTMLSelectElement).value;
                                setLinkedParts((rows) =>
                                  rows.map((r, i) => (i === idx ? { ...r, material_id: mid, part_unit_id: "" } : r)),
                                );
                              }}
                            >
                              <option value="">Select inventory MPN...</option>
                              {materials.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.part_number ? `[${m.part_number}] ` : ""}
                                  {m.name}
                                  {!hideCosts && m.unit_cost != null ? ` ($${Number(m.unit_cost).toFixed(2)} default)` : ""}
                                </option>
                              ))}
                            </select>
                            <select
                              value={lp.part_unit_id}
                              onChange={(e) => {
                                const uid = (e.target as HTMLSelectElement).value;
                                setLinkedParts((rows) =>
                                  rows.map((r, i) => (i === idx ? { ...r, part_unit_id: uid } : r)),
                                );
                              }}
                            >
                              <option value="">
                                {prev.unit
                                  ? `Auto FIFO (${prev.unit.unit_code}${!hideCosts && prev.unit.unit_cost != null ? ` · $${Number(prev.unit.unit_cost).toFixed(2)}` : ""})`
                                  : "MPN Default Cost"}
                              </option>
                              {prev.matUnits.map((u) => (
                                <option key={u.id} value={u.id}>
                                  {u.unit_code}
                                  {!hideCosts && u.unit_cost != null ? ` · $${Number(u.unit_cost).toFixed(2)}` : ""} ({u.distributor_name || "Stock"})
                                </option>
                              ))}
                            </select>
                            <input
                              type="number"
                              min={0.1}
                              step={0.1}
                              value={lp.quantity}
                              style={{ width: 68 }}
                              aria-label="Part quantity"
                              onInput={(e) => {
                                const qty = Math.max(0.1, parseFloat((e.target as HTMLInputElement).value) || 1);
                                setLinkedParts((rows) =>
                                  rows.map((r, i) => (i === idx ? { ...r, quantity: qty } : r)),
                                );
                              }}
                            />
                            <span class="mono-num text-muted" style={{ fontSize: 12, whiteSpace: "nowrap" }}>
                              ${prev.lineCost.toFixed(2)} ({prev.source === "p_unit" ? prev.unit?.unit_code : "MPN"})
                            </span>
                            <button
                              type="button"
                              class="btn-icon danger"
                              aria-label="Remove linked part"
                              onClick={() => setLinkedParts((rows) => rows.filter((_, i) => i !== idx))}
                            >
                              <X size={13} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div class="form-group full-width">
                  <div class="pb-margin-preview tabular-nums">
                    Landed Unit Cost: <strong>${previewCost.toFixed(2)}</strong>
                    {" "}(Labor ${(form.labor_cost || 0).toFixed(2)} + Fee ${(form.flat_fee || 0).toFixed(2)} + Parts ${computedPartsCost.toFixed(2)} [{computedPartsSource}])
                    {" "}· Gross Profit:{" "}
                    <strong>${previewMargin.toFixed(2)} ({previewMarginPct.toFixed(1)}%)</strong>
                  </div>
                </div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" onClick={() => setShowModal(false)}>Cancel</button>
                <button type="submit" class="btn btn-primary" disabled={saving}>
                  {saving ? "Saving..." : editingId ? "Save Changes" : "Add to Pricebook"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
