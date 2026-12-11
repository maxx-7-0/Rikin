import { useEffect, useMemo, useState } from "preact/hooks";
import { BookOpen, Edit3, Lock, Plus, Search, Trash2, X } from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import type { PricebookItem } from "../types";

const CATEGORIES = ["Service", "Maintenance", "Repair", "Rebuild", "Replacement", "Upgrade"];

interface PricebookForm {
  code: string;
  name: string;
  description: string;
  category: string;
  labor_minutes: number;
  labor_cost: number;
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
  parts_cost: 25,
  retail_price: 225,
  taxable: true,
};

export function PricebookView({ hideCosts = false }: { hideCosts?: boolean }) {
  const { setError, canAdminDelete, openAuthModal } = useApp();
  const [items, setItems] = useState<PricebookItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [showModal, setShowModal] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [form, setForm] = useState<PricebookForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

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

  useEffect(() => {
    void loadItems();
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (categoryFilter !== "all" && item.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.code.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q)
      );
    });
  }, [items, search, categoryFilter]);

  const openCreate = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setShowModal(true);
  };

  const openEdit = (item: PricebookItem) => {
    setEditingId(item.id);
    setForm({
      code: item.code,
      name: item.name,
      description: item.description,
      category: item.category,
      labor_minutes: item.labor_minutes,
      labor_cost: item.labor_cost,
      parts_cost: item.parts_cost,
      retail_price: item.retail_price,
      taxable: item.taxable !== 0,
    });
    setShowModal(true);
  };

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
        unit_cost: form.labor_cost + form.parts_cost,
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

  const previewCost = (form.labor_cost || 0) + (form.parts_cost || 0);
  const previewMargin = (form.retail_price || 0) - previewCost;
  const previewMarginPct =
    form.retail_price > 0 ? Math.round((previewMargin / form.retail_price) * 1000) / 10 : 0;

  return (
    <div class="page">
      <div class="page-header">
        <div>
          <h1>Flat-Rate Pricebook</h1>
          <p class="text-muted">Standardized labor + parts bundles with guaranteed retail pricing and margin targets.</p>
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
            placeholder="Search pricebook code, bundle, or task..."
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
                  <th>Service Bundle</th>
                  <th>Category</th>
                  <th>Labor</th>
                  {!hideCosts && <th class="text-right">Unit Cost</th>}
                  <th class="text-right">Retail Price</th>
                  {!hideCosts && <th class="text-right">Gross Margin</th>}
                  <th>Tax</th>
                  {!hideCosts && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {filtered.map((item) => (
                  <tr key={item.id} class="table-row">
                    <td class="identifier">{item.code || "—"}</td>
                    <td>
                      <div class="text-bold">{item.name}</div>
                      {item.description && <div class="text-muted" style={{ fontSize: 12 }}>{item.description}</div>}
                    </td>
                    <td><span class="badge badge-muted">{item.category}</span></td>
                    <td class="tabular-nums text-muted">{item.labor_minutes}m</td>
                    {!hideCosts && (
                      <td class="text-right tabular-nums text-muted" title={`Labor $${item.labor_cost.toFixed(2)} + Parts $${item.parts_cost.toFixed(2)}`}>
                        ${item.unit_cost.toFixed(2)}
                      </td>
                    )}
                    <td class="text-right tabular-nums text-bold">${item.retail_price.toFixed(2)}</td>
                    {!hideCosts && (
                      <td class="text-right tabular-nums">
                        <span class={`badge ${item.margin_percent >= 50 ? "badge-success" : item.margin_percent >= 30 ? "badge-warning" : "badge-danger"}`}>
                          {item.margin_percent.toFixed(1)}% (${item.margin_dollars.toFixed(0)})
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
                ))}
              </tbody>
            </table>
          </div>

          <div class="mobile-card-list">
            {filtered.map((item) => (
              <div key={item.id} class="mobile-record-card">
                <div class="mobile-card-top">
                  <div>
                    {item.code && <div class="identifier" style={{ fontSize: 11.5 }}>{item.code}</div>}
                    <strong>{item.name}</strong>
                  </div>
                  <strong class="mono-num">${item.retail_price.toFixed(2)}</strong>
                </div>
                {item.description && <p class="mobile-card-sub text-muted">{item.description}</p>}
                <div class="mobile-card-meta">
                  <span>{item.category}</span>
                  <span>·</span>
                  <span class="mono-num">{item.labor_minutes}m</span>
                  {!hideCosts && (
                    <>
                      <span>·</span>
                      <span class="mono-num">Margin {item.margin_percent.toFixed(1)}%</span>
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
            ))}
          </div>
        </>
      )}

      {showModal && (
        <div class="modal-overlay" onClick={() => setShowModal(false)}>
          <div class="modal" onClick={(e) => e.stopPropagation()}>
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
                    min={15}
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
                  <label>Bundled Parts Cost ($)</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={form.parts_cost}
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
                <div class="form-group full-width">
                  <label class="pb-checkbox-row">
                    <input
                      type="checkbox"
                      checked={form.taxable}
                      onChange={(e) => setForm({ ...form, taxable: (e.target as HTMLInputElement).checked })}
                    />
                    <span>Taxable service bundle</span>
                  </label>
                  <div class="pb-margin-preview tabular-nums">
                    Unit Cost: <strong>${previewCost.toFixed(2)}</strong> · Gross Profit:{" "}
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
