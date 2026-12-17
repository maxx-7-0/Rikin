import { useState } from "preact/hooks";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { isOfflineReadUnavailable } from "../offline";
import { CreateTechnician } from "./create-technician";
import { OfflineUnavailable } from "./offline-unavailable";
import { Plus, Trash2, Edit3, Lock } from "lucide-preact";

export function TechnicianList() {
  const { technicians, updateTechnician, deleteTechnician, canAdminDelete, openAuthModal, liveDataLoaded, setError } = useApp();
  const { readOnly } = useConnectivity();
  const [showCreate, setShowCreate] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({ name: "", email: "", phone: "", color: "" });

  const startEdit = (t: typeof technicians[0]) => {
    setEditForm({ name: t.name, email: t.email, phone: t.phone, color: t.color });
    setConfirmDeleteId(null);
    setEditingId(t.id);
  };

  const saveEdit = async (id: string) => {
    await updateTechnician(id, editForm);
    setEditingId(null);
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteTechnician(id);
      setConfirmDeleteId(null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const renderDeleteControl = (t: typeof technicians[0]) => {
    if (!canAdminDelete) {
      return (
        <button type="button" class="btn-icon" title="Admin PIN required to remove technicians" onClick={openAuthModal}>
          <Lock size={14} />
        </button>
      );
    }
    if (confirmDeleteId === t.id) {
      return (
        <div class="inline-confirm-group">
          <button type="button" class="btn btn-sm btn-danger" onClick={() => void handleDelete(t.id)}>Confirm</button>
          <button type="button" class="btn btn-sm" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
        </div>
      );
    }
    return (
      <button type="button" class="btn-icon danger" aria-label={`Delete ${t.name}`} onClick={() => setConfirmDeleteId(t.id)}>
        <Trash2 size={14} />
      </button>
    );
  };

  if (isOfflineReadUnavailable(liveDataLoaded, readOnly)) {
    return (
      <div class="page">
        <div class="page-header">
          <h1>Technicians</h1>
        </div>
        <OfflineUnavailable
          title="Technicians"
          description="Team records stay off-device. Open Schedule to view saved visits and job packets."
        />
      </div>
    );
  }

  return (
    <div class="page">
      <div class="page-header">
        <h1>Technicians</h1>
        <button type="button" class="btn btn-primary" disabled={readOnly} onClick={() => setShowCreate(true)}>
          <Plus size={16} /> Add Technician
        </button>
      </div>

      {technicians.length === 0 ? (
        <div class="empty-state">
          <p>No technicians yet</p>
          <button type="button" class="btn" onClick={() => setShowCreate(true)}>
            Add your first technician
          </button>
        </div>
      ) : (
        <>
          <div class="table-scroll desktop-only-table">
            <table class="table">
              <thead>
                <tr>
                  <th>Color</th>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Phone</th>
                  <th>Active Jobs</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {technicians.map((t) => (
                  <tr key={t.id} class="table-row">
                    {editingId === t.id ? (
                      <>
                        <td>
                          <input type="color" value={editForm.color} onChange={(e) => setEditForm({ ...editForm, color: (e.target as HTMLInputElement).value })} style={{ width: 32, height: 24 }} />
                        </td>
                        <td><input type="text" value={editForm.name} onInput={(e) => setEditForm({ ...editForm, name: (e.target as HTMLInputElement).value })} class="inline-input" /></td>
                        <td><input type="email" value={editForm.email} onInput={(e) => setEditForm({ ...editForm, email: (e.target as HTMLInputElement).value })} class="inline-input" /></td>
                        <td><input type="tel" value={editForm.phone} onInput={(e) => setEditForm({ ...editForm, phone: (e.target as HTMLInputElement).value })} class="inline-input" /></td>
                        <td>{t.job_count || 0}</td>
                        <td>
                          <span class={`status-badge-sm ${t.active ? "active" : "inactive"}`}>
                            {t.active ? "Active" : "Inactive"}
                          </span>
                        </td>
                        <td>
                          <div class="action-btns">
                            <button type="button" class="btn btn-sm btn-primary" onClick={() => void saveEdit(t.id)}>Save</button>
                            <button type="button" class="btn btn-sm" onClick={() => setEditingId(null)}>Cancel</button>
                          </div>
                        </td>
                      </>
                    ) : (
                      <>
                        <td><span class="color-swatch" style={{ background: t.color }} /></td>
                        <td>
                          <div class="text-bold">{t.name}</div>
                          <div class="tech-origin-meta">
                            {t.user_id ? (
                              <span class="badge badge-info">
                                Synced · @{t.username || "user"}
                                {t.user_role_name ? ` (${t.user_role_name})` : ""}
                              </span>
                            ) : (
                              <span class="badge badge-muted">Standalone</span>
                            )}
                          </div>
                        </td>
                        <td class="text-muted">{t.email || "—"}</td>
                        <td class="text-muted">{t.phone || "—"}</td>
                        <td class="mono-num">{t.job_count || 0}</td>
                        <td>
                          <button
                            type="button"
                            class={`status-badge-sm clickable ${t.active ? "active" : "inactive"}`}
                            onClick={() => updateTechnician(t.id, { active: t.active ? 0 : 1 })}
                          >
                            {t.active ? "Active" : "Inactive"}
                          </button>
                        </td>
                        <td>
                          <div class="action-btns">
                            <button type="button" class="btn-icon" aria-label={`Edit ${t.name}`} onClick={() => startEdit(t)}><Edit3 size={14} /></button>
                            {renderDeleteControl(t)}
                          </div>
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div class="mobile-card-list">
            {technicians.map((t) => (
              <div key={t.id} class="mobile-record-card">
                <div class="mobile-card-top">
                  <div class="mobile-card-title-row">
                    <span class="color-swatch" style={{ background: t.color }} />
                    <strong>{t.name}</strong>
                    {t.user_id ? (
                      <span class="badge badge-info">
                        Synced · @{t.username || "user"}
                      </span>
                    ) : (
                      <span class="badge badge-muted">Standalone</span>
                    )}
                  </div>
                  <button
                    type="button"
                    class={`status-badge-sm clickable ${t.active ? "active" : "inactive"}`}
                    onClick={() => updateTechnician(t.id, { active: t.active ? 0 : 1 })}
                  >
                    {t.active ? "Active" : "Inactive"}
                  </button>
                </div>
                <div class="mobile-card-meta">
                  <span>{t.email || "No email"}</span>
                  {t.phone && <><span>·</span><span class="mono-num">{t.phone}</span></>}
                  <span>·</span>
                  <span class="mono-num">{t.job_count || 0} active jobs</span>
                </div>
                <div class="mobile-card-actions">
                  <button type="button" class="btn btn-sm" onClick={() => startEdit(t)}>
                    <Edit3 size={14} /> Edit
                  </button>
                  {renderDeleteControl(t)}
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {showCreate && <CreateTechnician onClose={() => setShowCreate(false)} />}
    </div>
  );
}
