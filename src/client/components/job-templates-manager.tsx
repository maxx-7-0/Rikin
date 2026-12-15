import { useEffect, useState } from "preact/hooks";
import {
  CheckSquare,
  Edit3,
  FileText,
  Plus,
  Save,
  Trash2,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import type { JobTemplate, Priority } from "../types";
import { ConfirmDeleteModal } from "./confirm-delete-modal";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import { EntityTagsPicker } from "./entity-tags-picker";

const PRIORITIES: Priority[] = ["low", "normal", "high", "urgent"];

interface TemplateDraft {
  id: string | null;
  name: string;
  description: string;
  service_type_id: string;
  default_priority: Priority;
  default_duration: string;
  default_price: string;
  default_notes: string;
  custom_fields: Record<string, unknown>;
  tag_ids: string[];
  checklist_items: string[];
  is_active: boolean;
}

function emptyDraft(): TemplateDraft {
  return {
    id: null,
    name: "",
    description: "",
    service_type_id: "",
    default_priority: "normal",
    default_duration: "60",
    default_price: "0",
    default_notes: "",
    custom_fields: {},
    tag_ids: [],
    checklist_items: [],
    is_active: true,
  };
}

export function JobTemplatesManager() {
  const { serviceTypes, workspace, getAllowedTags, setError } = useApp();
  const { readOnly } = useConnectivity();
  const cur = workspace.currency_symbol || "$";

  const [templates, setTemplates] = useState<JobTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<TemplateDraft | null>(null);
  const [newStepText, setNewStepText] = useState("");
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<JobTemplate | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadTemplates = async () => {
    setLoading(true);
    try {
      const res = await api<{ templates: JobTemplate[] }>("GET", "/api/job-templates");
      setTemplates(res.templates || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadTemplates();
  }, []);

  const openEdit = (tpl: JobTemplate) => {
    setEditing({
      id: tpl.id,
      name: tpl.name,
      description: tpl.description,
      service_type_id: tpl.service_type_id || "",
      default_priority: tpl.default_priority,
      default_duration: String(tpl.default_duration || 60),
      default_price: String(tpl.default_price ?? 0),
      default_notes: tpl.default_notes || "",
      custom_fields: tpl.custom_fields || {},
      tag_ids: tpl.tag_ids || [],
      checklist_items: [...(tpl.checklist_items || [])],
      is_active: tpl.is_active,
    });
    setNewStepText("");
  };

  const handleSave = async (e: Event) => {
    e.preventDefault();
    if (!editing || saving) return;
    if (!editing.name.trim()) {
      setError("Template name is required.");
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: editing.name.trim(),
        description: editing.description.trim(),
        service_type_id: editing.service_type_id || null,
        default_priority: editing.default_priority,
        default_duration: Math.max(15, parseInt(editing.default_duration, 10) || 60),
        default_price: Math.max(0, parseFloat(editing.default_price) || 0),
        default_notes: editing.default_notes.trim(),
        custom_fields: editing.custom_fields,
        tag_ids: editing.tag_ids,
        checklist_items: editing.checklist_items.map((s) => s.trim()).filter(Boolean),
        is_active: editing.is_active,
      };
      if (editing.id) {
        await api("PUT", `/api/job-templates/${editing.id}`, payload);
      } else {
        await api("POST", "/api/job-templates", payload);
      }
      setEditing(null);
      await loadTemplates();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (tpl: JobTemplate) => {
    try {
      await api("PUT", `/api/job-templates/${tpl.id}`, { is_active: !tpl.is_active });
      await loadTemplates();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await api("DELETE", `/api/job-templates/${pendingDelete.id}`);
      setPendingDelete(null);
      await loadTemplates();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  const addDraftStep = () => {
    if (!editing || !newStepText.trim()) return;
    setEditing({
      ...editing,
      checklist_items: [...editing.checklist_items, newStepText.trim()],
    });
    setNewStepText("");
  };

  return (
    <section class="settings-card settings-card-full templates-manager-card">
      <div class="templates-manager-head">
        <div class="settings-card-head" style={{ marginBottom: 0 }}>
          <FileText size={18} />
          <div>
            <h2>Reusable Job Templates</h2>
            <p class="text-muted">
              Standardized repair packets that pre-fill service type, default appliance/brand fields, notes, tags, and diagnostic checklists on ticket creation.
            </p>
          </div>
        </div>
        {!editing && (
          <button
            type="button"
            class="btn btn-primary btn-sm"
            disabled={readOnly}
            onClick={() => {
              setEditing(emptyDraft());
              setNewStepText("");
            }}
          >
            <Plus size={14} /> New Job Template
          </button>
        )}
      </div>

      {editing && (
        <form class="templates-editor-panel" onSubmit={(e) => void handleSave(e)}>
          <div class="templates-editor-head">
            <strong>{editing.id ? "Edit Job Template" : "Create Job Template"}</strong>
            <button type="button" class="btn-icon" aria-label="Close template editor" onClick={() => setEditing(null)}>
              <X size={16} />
            </button>
          </div>

          <div class="form-grid">
            <div class="form-group">
              <label>Template Name *</label>
              <input
                type="text"
                required
                value={editing.name}
                onInput={(e) => setEditing({ ...editing, name: (e.target as HTMLInputElement).value })}
                placeholder="e.g. Samsung Washer Drain Pump Repair"
              />
            </div>
            <div class="form-group">
              <label>Service Type</label>
              <select
                value={editing.service_type_id}
                onChange={(e) => {
                  const sid = (e.target as HTMLSelectElement).value;
                  const st = serviceTypes.find((s) => s.id === sid);
                  setEditing({
                    ...editing,
                    service_type_id: sid,
                    default_duration: st ? String(st.default_duration) : editing.default_duration,
                    default_price: st ? String(st.default_price) : editing.default_price,
                  });
                }}
              >
                <option value="">Any / Unspecified</option>
                {serviceTypes.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.name} ({cur}{st.default_price})
                  </option>
                ))}
              </select>
            </div>
            <div class="form-group full-width">
              <label>Short Summary</label>
              <input
                type="text"
                value={editing.description}
                onInput={(e) => setEditing({ ...editing, description: (e.target as HTMLInputElement).value })}
                placeholder="Shown as helper text to dispatchers..."
              />
            </div>
            <div class="form-group">
              <label>Default Priority</label>
              <select
                value={editing.default_priority}
                onChange={(e) => setEditing({ ...editing, default_priority: (e.target as HTMLSelectElement).value as Priority })}
              >
                {PRIORITIES.map((p) => (
                  <option key={p} value={p}>{p.charAt(0).toUpperCase() + p.slice(1)}</option>
                ))}
              </select>
            </div>
            <div class="form-group">
              <label>Default Duration (min)</label>
              <input
                type="number"
                min={15}
                max={480}
                step={15}
                value={editing.default_duration}
                onInput={(e) => setEditing({ ...editing, default_duration: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group">
              <label>Default Price ({cur})</label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={editing.default_price}
                onInput={(e) => setEditing({ ...editing, default_price: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group" style={{ justifyContent: "flex-end" }}>
              <label class="checkbox-inline-row" style={{ marginTop: "22px" }}>
                <input
                  type="checkbox"
                  checked={editing.is_active}
                  onChange={(e) => setEditing({ ...editing, is_active: (e.target as HTMLInputElement).checked })}
                />
                <span>Active in New Job &amp; Rapid Intake</span>
              </label>
            </div>
            <div class="form-group full-width">
              <label>Default Job Notes / Pre-Call Instructions</label>
              <textarea
                rows={2}
                value={editing.default_notes}
                onInput={(e) => setEditing({ ...editing, default_notes: (e.target as HTMLTextAreaElement).value })}
                placeholder="Diagnostic questions or parts reminder inserted into ticket notes..."
              />
            </div>
          </div>

          <DynamicCustomFields
            entityType="job"
            values={editing.custom_fields}
            onChange={(next) => setEditing({ ...editing, custom_fields: next })}
            assignedTags={getAllowedTags("job").filter((t) => editing.tag_ids.includes(t.id))}
            title="Default Dropdown & Custom Fields (Brand, Appliance Type, Source)"
          />

          <div>
            <EntityTagsPicker
              entityType="job"
              selectedTagIds={editing.tag_ids}
              onChangeTagIds={(ids) => setEditing({ ...editing, tag_ids: ids })}
              label="Default Tags"
            />
          </div>

          <div class="templates-checklist-box">
            <div class="templates-checklist-head">
              <strong><CheckSquare size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} />Checklist Steps ({editing.checklist_items.length})</strong>
              <span class="text-muted">Auto-inserted on job creation</span>
            </div>
            {editing.checklist_items.length > 0 && (
              <ul class="st-checklist-items">
                {editing.checklist_items.map((step, idx) => (
                  <li key={`${idx}-${step}`} class="st-checklist-row">
                    <span class="mono-num text-muted">{idx + 1}.</span>
                    <span class="st-checklist-label">{step}</span>
                    <button
                      type="button"
                      class="btn-icon danger"
                      aria-label={`Remove step ${idx + 1}`}
                      onClick={() =>
                        setEditing({
                          ...editing,
                          checklist_items: editing.checklist_items.filter((_, i) => i !== idx),
                        })
                      }
                    >
                      <X size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div class="note-input-row">
              <input
                type="text"
                value={newStepText}
                onInput={(e) => setNewStepText((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addDraftStep();
                  }
                }}
                placeholder="Add checklist step..."
              />
              <button type="button" class="btn btn-sm" onClick={addDraftStep} disabled={!newStepText.trim()}>
                <Plus size={14} /> Add Step
              </button>
            </div>
          </div>

          <div class="settings-actions">
            <button type="submit" class="btn btn-primary btn-sm" disabled={saving}>
              <Save size={14} /> {saving ? "Saving..." : editing.id ? "Save Template" : "Create Template"}
            </button>
            <button type="button" class="btn btn-sm" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div class="loading-text">Loading job templates...</div>
      ) : templates.length === 0 ? (
        <div class="empty-state">No reusable job templates yet.</div>
      ) : (
        <div class="templates-list">
          {templates.map((tpl) => {
            const cfPairs = Object.entries(tpl.custom_fields || {}).filter(([, v]) => v !== "" && v != null);
            return (
              <div key={tpl.id} class={`templates-row${tpl.is_active ? "" : " is-archived"}`}>
                <div class="templates-row-main">
                  <div class="templates-row-title">
                    <strong>{tpl.name}</strong>
                    {tpl.service_type_name && (
                      <span class="text-muted">· {tpl.service_type_name}</span>
                    )}
                    {!tpl.is_active && <span class="templates-archived-label">Archived</span>}
                  </div>
                  {tpl.description && <div class="text-muted" style={{ fontSize: 12.5 }}>{tpl.description}</div>}
                  <div class="templates-row-meta tabular-nums">
                    <span>Priority: {tpl.default_priority}</span>
                    <span>· {tpl.default_duration} min</span>
                    <span>· {cur}{tpl.default_price.toFixed(2)}</span>
                    <span>· {tpl.checklist_items.length} checklist {tpl.checklist_items.length === 1 ? "step" : "steps"}</span>
                    {cfPairs.length > 0 && (
                      <span>· {cfPairs.map(([, v]) => Array.isArray(v) ? v.join(", ") : String(v)).join(" / ")}</span>
                    )}
                  </div>
                </div>
                <div class="action-btns">
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={readOnly}
                    onClick={() => void handleToggleActive(tpl)}
                  >
                    {tpl.is_active ? "Archive" : "Activate"}
                  </button>
                  <button
                    type="button"
                    class="btn-icon"
                    disabled={readOnly}
                    aria-label={`Edit ${tpl.name}`}
                    onClick={() => openEdit(tpl)}
                  >
                    <Edit3 size={14} />
                  </button>
                  <button
                    type="button"
                    class="btn-icon danger"
                    disabled={readOnly}
                    aria-label={`Delete ${tpl.name}`}
                    onClick={() => setPendingDelete(tpl)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {pendingDelete && (
        <ConfirmDeleteModal
          title="Delete Job Template"
          itemName={pendingDelete.name}
          description="Existing jobs previously created from this template will keep their notes, fields, and checklists."
          busy={deleting}
          onConfirm={() => void handleConfirmDelete()}
          onCancel={() => !deleting && setPendingDelete(null)}
        />
      )}
    </section>
  );
}
