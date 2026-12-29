import { useState } from "preact/hooks";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { isOfflineReadUnavailable } from "../offline";
import { CreateServiceType } from "./create-service-type";
import { OfflineUnavailable } from "./offline-unavailable";
import { ConfirmDeleteModal } from "./confirm-delete-modal";
import { formatCurrency } from "../utils/billing-format";
import {
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Edit3,
  Lock,
  Plus,
  Trash2,
} from "lucide-preact";

export function ServiceTypeList({ embedded = false }: { embedded?: boolean }) {
  const {
    serviceTypes,
    updateServiceType,
    deleteServiceType,
    addServiceTypeChecklistItem,
    deleteServiceTypeChecklistItem,
    canAdminDelete,
    openAuthModal,
    liveDataLoaded,
    workspace,
    setError,
  } = useApp();
  const { readOnly } = useConnectivity();
  const [showCreate, setShowCreate] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [expandedChecklistId, setExpandedChecklistId] = useState<string | null>(null);
  const [newStepText, setNewStepText] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removingBusy, setRemovingBusy] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<
    | { kind: "serviceType"; id: string; name: string }
    | { kind: "checklistStep"; serviceTypeId: string; stepId: string; label: string }
    | null
  >(null);
  const [editForm, setEditForm] = useState({
    name: "",
    description: "",
    default_duration: 60,
    default_price: 0,
    color: "#2563eb",
  });

  const startEdit = (s: typeof serviceTypes[0]) => {
    setEditForm({
      name: s.name,
      description: s.description,
      default_duration: s.default_duration,
      default_price: s.default_price,
      color: s.color,
    });
    setPendingRemoval(null);
    setEditingId(s.id);
  };

  const saveEdit = async (id: string) => {
    try {
      await updateServiceType(id, editForm);
      setEditingId(null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleConfirmRemoval = async () => {
    if (!pendingRemoval) return;
    setRemovingBusy(true);
    try {
      if (pendingRemoval.kind === "serviceType") {
        await deleteServiceType(pendingRemoval.id);
        if (expandedChecklistId === pendingRemoval.id) setExpandedChecklistId(null);
      } else {
        await deleteServiceTypeChecklistItem(pendingRemoval.serviceTypeId, pendingRemoval.stepId);
      }
      setPendingRemoval(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRemovingBusy(false);
    }
  };

  const handleAddTemplateStep = async (serviceTypeId: string) => {
    const label = newStepText.trim();
    if (!label) return;
    setBusyId(serviceTypeId);
    try {
      await addServiceTypeChecklistItem(serviceTypeId, label);
      setNewStepText("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  if (isOfflineReadUnavailable(liveDataLoaded, readOnly)) {
    const unavailable = (
      <OfflineUnavailable
        title="Service types"
        description="Service catalog settings stay off-device. Open Schedule to view saved visits and job packets."
      />
    );
    return embedded ? (
      unavailable
    ) : (
      <div class="page">
        <div class="page-header">
          <h1>Service types</h1>
        </div>
        {unavailable}
      </div>
    );
  }

  const renderChecklistEditor = (s: typeof serviceTypes[0]) => {
    const steps = s.checklist_items || [];
    return (
      <div class="st-checklist-editor">
        <div class="st-checklist-head">
          <div>
            <strong>Auto-Checklist Template</strong>
            <span class="text-muted"> · Applied automatically when jobs use “{s.name}”</span>
          </div>
          <span class="mono-num text-muted">{steps.length} {steps.length === 1 ? "step" : "steps"}</span>
        </div>

        {steps.length === 0 ? (
          <p class="text-muted" style={{ fontSize: 12.5 }}>No default inspection steps yet.</p>
        ) : (
          <ul class="st-checklist-items">
            {steps.map((step, idx) => (
              <li key={step.id} class="st-checklist-row">
                <span class="mono-num text-muted">{idx + 1}.</span>
                <span class="st-checklist-label">{step.label}</span>
                {canAdminDelete ? (
                  <button
                    type="button"
                    class="btn-icon danger"
                    disabled={readOnly || removingBusy}
                    aria-label={`Remove checklist step ${step.label}`}
                    onClick={() =>
                      setPendingRemoval({
                        kind: "checklistStep",
                        serviceTypeId: s.id,
                        stepId: step.id,
                        label: step.label,
                      })
                    }
                  >
                    <Trash2 size={13} />
                  </button>
                ) : (
                  <button
                    type="button"
                    class="btn-icon"
                    title="Admin PIN required to remove steps"
                    onClick={openAuthModal}
                  >
                    <Lock size={12} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}

        <div class="st-checklist-add">
          <input
            type="text"
            class="inline-input"
            placeholder="Add default inspection or safety step..."
            value={expandedChecklistId === s.id ? newStepText : ""}
            disabled={readOnly}
            onInput={(e) => setNewStepText((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleAddTemplateStep(s.id);
              }
            }}
          />
          <button
            type="button"
            class="btn btn-sm btn-primary"
            disabled={readOnly || !newStepText.trim() || busyId === s.id}
            onClick={() => void handleAddTemplateStep(s.id)}
          >
            <Plus size={14} /> Add Step
          </button>
        </div>
      </div>
    );
  };

  const renderDeleteControls = (s: typeof serviceTypes[0]) => {
    if (!canAdminDelete) {
      return (
        <button
          type="button"
          class="btn-icon"
          title="Admin PIN required to remove service types"
          aria-label={`Admin PIN required to delete ${s.name}`}
          onClick={openAuthModal}
        >
          <Lock size={14} />
        </button>
      );
    }
    return (
      <button
        type="button"
        class="btn-icon danger"
        disabled={readOnly}
        aria-label={`Delete ${s.name}`}
        title={`Remove ${s.name}`}
        onClick={() => {
          setEditingId(null);
          setPendingRemoval({ kind: "serviceType", id: s.id, name: s.name });
        }}
      >
        <Trash2 size={14} />
      </button>
    );
  };

  const content = (
    <>
      {embedded ? (
        <div class="settings-section-toolbar">
          <div>
            <h2>Service Types, Auto-Checklists &amp; Standard Rates</h2>
            <p class="text-muted">
              Default durations, flat pricing, and inspection steps copied onto new jobs. Removal requires Admin PIN when RBAC is enabled.
            </p>
          </div>
          <button type="button" class="btn btn-primary btn-sm" disabled={readOnly} onClick={() => setShowCreate(true)}>
            <Plus size={15} /> Add Service Type
          </button>
        </div>
      ) : (
        <div class="page-header">
          <h1>Service types</h1>
          <button type="button" class="btn btn-primary" disabled={readOnly} onClick={() => setShowCreate(true)}>
            <Plus size={16} /> Add Service Type
          </button>
        </div>
      )}

      {!canAdminDelete && (
        <div class="rbac-notice-strip">
          <Lock size={14} />
          <span>Signed in without Admin privileges. Adding and editing are available, while removing catalog records requires an Admin PIN.</span>
          <button type="button" class="btn btn-sm" onClick={openAuthModal}>Sign in as Admin</button>
        </div>
      )}

      {serviceTypes.length === 0 ? (
        <div class="empty-state">
          <p>No service types yet</p>
          <button type="button" class="btn" onClick={() => setShowCreate(true)}>
            Add your first service type
          </button>
        </div>
      ) : (
        <>
          {/* Desktop Table */}
          <div class="table-scroll desktop-only-table service-types-table-wrap">
            <table class="table service-types-table">
              <thead>
                <tr>
                  <th>Color</th>
                  <th>Name</th>
                  <th>Description</th>
                  <th>Duration</th>
                  <th>Default Price</th>
                  <th>Auto-Checklist</th>
                  <th class="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {serviceTypes.map((s) => {
                  const steps = s.checklist_items || [];
                  const isExpanded = expandedChecklistId === s.id;
                  return (
                    <>
                      <tr key={s.id} class="table-row">
                        {editingId === s.id ? (
                          <>
                            <td>
                              <input
                                type="color"
                                value={editForm.color}
                                onChange={(e) => setEditForm({ ...editForm, color: (e.target as HTMLInputElement).value })}
                                style={{ width: 32, height: 28 }}
                              />
                            </td>
                            <td>
                              <input
                                type="text"
                                value={editForm.name}
                                onInput={(e) => setEditForm({ ...editForm, name: (e.target as HTMLInputElement).value })}
                                class="inline-input"
                              />
                            </td>
                            <td>
                              <input
                                type="text"
                                value={editForm.description}
                                onInput={(e) => setEditForm({ ...editForm, description: (e.target as HTMLInputElement).value })}
                                class="inline-input"
                              />
                            </td>
                            <td>
                              <input
                                type="number"
                                value={editForm.default_duration}
                                onInput={(e) =>
                                  setEditForm({ ...editForm, default_duration: parseInt((e.target as HTMLInputElement).value, 10) || 0 })
                                }
                                class="inline-input"
                                style={{ width: 80 }}
                              />
                            </td>
                            <td>
                              <input
                                type="number"
                                step="0.01"
                                value={editForm.default_price}
                                onInput={(e) =>
                                  setEditForm({ ...editForm, default_price: parseFloat((e.target as HTMLInputElement).value) || 0 })
                                }
                                class="inline-input"
                                style={{ width: 100 }}
                              />
                            </td>
                            <td class="text-muted mono-num">{steps.length} steps</td>
                            <td>
                              <div class="action-btns">
                                <button type="button" class="btn btn-sm btn-primary" onClick={() => void saveEdit(s.id)}>
                                  Save
                                </button>
                                <button type="button" class="btn btn-sm" onClick={() => setEditingId(null)}>
                                  Cancel
                                </button>
                              </div>
                            </td>
                          </>
                        ) : (
                          <>
                            <td>
                              <span class="color-swatch" style={{ background: s.color }} />
                            </td>
                            <td class="text-bold">{s.name}</td>
                            <td class="text-muted">{s.description || "—"}</td>
                            <td class="mono-num">{s.default_duration} min</td>
                            <td class="mono-num">
                              {formatCurrency(s.default_price, workspace.currency_symbol)}
                            </td>
                            <td>
                              <button
                                type="button"
                                class={`btn btn-sm${isExpanded ? " btn-primary" : ""}`}
                                onClick={() => {
                                  setNewStepText("");
                                  setExpandedChecklistId(isExpanded ? null : s.id);
                                }}
                              >
                                <CheckSquare size={13} />
                                <span class="mono-num">{steps.length}</span>
                                {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                              </button>
                            </td>
                            <td>
                              <div class="action-btns">
                                <button type="button" class="btn-icon" aria-label={`Edit ${s.name}`} onClick={() => startEdit(s)}>
                                  <Edit3 size={14} />
                                </button>
                                {renderDeleteControls(s)}
                              </div>
                            </td>
                          </>
                        )}
                      </tr>
                      {isExpanded && (
                        <tr key={`${s.id}-checklist`} class="st-checklist-expand-row">
                          <td colSpan={7}>{renderChecklistEditor(s)}</td>
                        </tr>
                      )}
                    </>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Card Layout */}
          <div class="mobile-card-list">
            {serviceTypes.map((s) => {
              const steps = s.checklist_items || [];
              const isExpanded = expandedChecklistId === s.id;
              return (
                <div key={s.id} class="mobile-record-card">
                  {editingId === s.id ? (
                    <div class="mobile-edit-stack">
                      <div class="form-group">
                        <label>Service Name</label>
                        <input
                          type="text"
                          value={editForm.name}
                          onInput={(e) => setEditForm({ ...editForm, name: (e.target as HTMLInputElement).value })}
                        />
                      </div>
                      <div class="form-group">
                        <label>Description</label>
                        <input
                          type="text"
                          value={editForm.description}
                          onInput={(e) => setEditForm({ ...editForm, description: (e.target as HTMLInputElement).value })}
                        />
                      </div>
                      <div class="mobile-edit-row">
                        <div class="form-group">
                          <label>Duration (min)</label>
                          <input
                            type="number"
                            value={editForm.default_duration}
                            onInput={(e) =>
                              setEditForm({ ...editForm, default_duration: parseInt((e.target as HTMLInputElement).value, 10) || 0 })
                            }
                          />
                        </div>
                        <div class="form-group">
                          <label>Price ({workspace.currency_symbol})</label>
                          <input
                            type="number"
                            step="0.01"
                            value={editForm.default_price}
                            onInput={(e) =>
                              setEditForm({ ...editForm, default_price: parseFloat((e.target as HTMLInputElement).value) || 0 })
                            }
                          />
                        </div>
                        <div class="form-group">
                          <label>Color</label>
                          <input
                            type="color"
                            value={editForm.color}
                            onChange={(e) => setEditForm({ ...editForm, color: (e.target as HTMLInputElement).value })}
                          />
                        </div>
                      </div>
                      <div class="mobile-card-actions">
                        <button type="button" class="btn btn-sm btn-primary" onClick={() => void saveEdit(s.id)}>Save</button>
                        <button type="button" class="btn btn-sm" onClick={() => setEditingId(null)}>Cancel</button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div class="mobile-card-top">
                        <div class="mobile-card-title-row">
                          <span class="color-swatch" style={{ background: s.color }} />
                          <strong>{s.name}</strong>
                        </div>
                        <span class="mono-num text-bold">
                          {formatCurrency(s.default_price, workspace.currency_symbol)}
                        </span>
                      </div>
                      {s.description && <p class="mobile-card-sub text-muted">{s.description}</p>}
                      <div class="mobile-card-meta mono-num">
                        <span>{s.default_duration} min</span>
                        <span>·</span>
                        <span>{steps.length} auto-checklist {steps.length === 1 ? "step" : "steps"}</span>
                      </div>
                      <div class="mobile-card-actions">
                        <button
                          type="button"
                          class={`btn btn-sm${isExpanded ? " btn-primary" : ""}`}
                          onClick={() => {
                            setNewStepText("");
                            setExpandedChecklistId(isExpanded ? null : s.id);
                          }}
                        >
                          <CheckSquare size={14} /> Checklist ({steps.length})
                        </button>
                        <button type="button" class="btn btn-sm" onClick={() => startEdit(s)}>
                          <Edit3 size={14} /> Edit
                        </button>
                        {renderDeleteControls(s)}
                      </div>
                      {isExpanded && renderChecklistEditor(s)}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {showCreate && <CreateServiceType onClose={() => setShowCreate(false)} />}
      {pendingRemoval && (
        <ConfirmDeleteModal
          title={
            pendingRemoval.kind === "serviceType"
              ? "Remove Service Type"
              : "Remove Auto-Checklist Step"
          }
          itemName={pendingRemoval.kind === "serviceType" ? pendingRemoval.name : pendingRemoval.label}
          description={
            pendingRemoval.kind === "serviceType"
              ? "Existing jobs keep their historical records, while this service type and its auto-checklist template will be permanently deleted."
              : "New jobs created with this service type will no longer auto-populate this checklist step."
          }
          confirmLabel="Remove"
          countdownSeconds={3}
          busy={removingBusy}
          onConfirm={handleConfirmRemoval}
          onCancel={() => !removingBusy && setPendingRemoval(null)}
        />
      )}
    </>
  );

  return embedded ? <div class="settings-card settings-card-full">{content}</div> : <div class="page">{content}</div>;
}
