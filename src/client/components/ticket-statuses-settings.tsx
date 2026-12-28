import { useCallback, useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bell,
  CheckCircle2,
  Edit3,
  Plus,
  RotateCcw,
  Save,
  Tag,
  Trash2,
  X,
} from "lucide-preact";
import { api } from "../api";
import type { TicketStatus, TicketStatusSystemEffect } from "../types";

const SYSTEM_EFFECT_OPTIONS: Array<{ value: TicketStatusSystemEffect; label: string; hint: string }> = [
  { value: "open", label: "Open", hint: "Initial open/scheduled state" },
  { value: "in_progress", label: "In Progress", hint: "Tech actively working; starts wrench timer" },
  { value: "waiting_parts", label: "Waiting on Parts", hint: "Pauses SLA until part arrives" },
  { value: "rescheduled", label: "Rescheduled", hint: "Prompts for new scheduled date & note" },
  { value: "completed", label: "Completed", hint: "Closes ticket, computes KPIs, optional review & invoice" },
  { value: "cancelled", label: "Cancelled", hint: "Cancels ticket without completion KPIs" },
];

const COLOR_PRESETS = ["#2563eb", "#7c3aed", "#d97706", "#0891b2", "#16a34a", "#dc2626", "#475569", "#db2777"];

interface StatusDraft {
  label: string;
  key: string;
  color_hex: string;
  system_effect: TicketStatusSystemEffect;
  triggers_review: boolean;
  requires_note: boolean;
  prompts_invoice: boolean;
  tech_selectable: boolean;
}

const EMPTY_DRAFT: StatusDraft = {
  label: "",
  key: "",
  color_hex: "#2563eb",
  system_effect: "in_progress",
  triggers_review: false,
  requires_note: false,
  prompts_invoice: false,
  tech_selectable: true,
};

function slugifyKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}

function getAutomatedNotificationTrigger(st: TicketStatus): { label: string; slug: string } | null {
  const key = (st.key || "").trim().toLowerCase();
  if (key === "confirmed" || key === "booking_confirmed") {
    return { label: "Booking Confirmed", slug: "booking_confirmed" };
  }
  if (key === "en_route" || key === "tech_en_route" || key === "on_my_way") {
    return { label: "Tech En Route", slug: "tech_en_route" };
  }
  if (st.system_effect === "completed") {
    return { label: "Job Completed & Invoice", slug: "job_completed" };
  }
  return null;
}

export function TicketStatusesSettings({
  onBanner,
  onError,
}: {
  onBanner: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}) {
  const [statuses, setStatuses] = useState<TicketStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [createDraft, setCreateDraft] = useState<StatusDraft>(EMPTY_DRAFT);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<StatusDraft>(EMPTY_DRAFT);

  const loadStatuses = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<{ statuses: TicketStatus[] }>("GET", "/api/ticket-statuses?include_inactive=1");
      setStatuses(res.statuses || []);
    } catch (err) {
      const msg = (err as Error).message || "Could not load ticket statuses";
      setInlineError(msg);
      onError(msg);
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void loadStatuses();
  }, [loadStatuses]);

  const handleCreate = async (e: Event) => {
    e.preventDefault();
    if (!createDraft.label.trim()) {
      setInlineError("Status label is required.");
      return;
    }
    setBusyId("create");
    setInlineError(null);
    onBanner(null);
    try {
      await api("POST", "/api/ticket-statuses", {
        label: createDraft.label.trim(),
        key: createDraft.key.trim() || slugifyKey(createDraft.label),
        color_hex: createDraft.color_hex,
        system_effect: createDraft.system_effect,
        triggers_review: createDraft.triggers_review,
        requires_note: createDraft.requires_note,
        prompts_invoice: createDraft.prompts_invoice,
        tech_selectable: createDraft.tech_selectable,
      });
      setCreateDraft(EMPTY_DRAFT);
      setShowCreate(false);
      onBanner("Ticket status created.");
      await loadStatuses();
    } catch (err) {
      const msg = (err as Error).message || "Could not create ticket status";
      setInlineError(msg);
      onError(msg);
    } finally {
      setBusyId(null);
    }
  };

  const startEdit = (st: TicketStatus) => {
    setInlineError(null);
    setEditingId(st.id);
    setEditDraft({
      label: st.label,
      key: st.key,
      color_hex: st.color_hex || "#2563eb",
      system_effect: st.system_effect,
      triggers_review: Boolean(st.triggers_review),
      requires_note: Boolean(st.requires_note),
      prompts_invoice: Boolean(st.prompts_invoice),
      tech_selectable: Boolean(st.tech_selectable),
    });
  };

  const handleSaveEdit = async (id: string) => {
    if (!editDraft.label.trim()) {
      setInlineError("Status label is required.");
      return;
    }
    setBusyId(id);
    setInlineError(null);
    onBanner(null);
    try {
      await api("PATCH", `/api/ticket-statuses/${id}`, {
        label: editDraft.label.trim(),
        color_hex: editDraft.color_hex,
        system_effect: editDraft.system_effect,
        triggers_review: editDraft.triggers_review,
        requires_note: editDraft.requires_note,
        prompts_invoice: editDraft.prompts_invoice,
        tech_selectable: editDraft.tech_selectable,
      });
      setEditingId(null);
      onBanner("Ticket status updated.");
      await loadStatuses();
    } catch (err) {
      const msg = (err as Error).message || "Could not update ticket status";
      setInlineError(msg);
      onError(msg);
    } finally {
      setBusyId(null);
    }
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= statuses.length) return;
    const reordered = [...statuses];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIdx, 0, moved);
    setStatuses(reordered);
    setBusyId(moved.id);
    setInlineError(null);
    try {
      await api("PUT", "/api/ticket-statuses/reorder", {
        ordered_ids: reordered.map((s) => s.id),
      });
      onBanner("Ticket status order saved.");
    } catch (err) {
      const msg = (err as Error).message || "Could not reorder ticket statuses";
      setInlineError(msg);
      onError(msg);
      await loadStatuses();
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleActive = async (st: TicketStatus) => {
    setBusyId(st.id);
    setInlineError(null);
    onBanner(null);
    try {
      if (st.is_active) {
        await api("DELETE", `/api/ticket-statuses/${st.id}`);
        onBanner(`Archived "${st.label}". Historical tickets retain their status label.`);
      } else {
        await api("PATCH", `/api/ticket-statuses/${st.id}`, { is_active: true });
        onBanner(`Reactivated "${st.label}".`);
      }
      await loadStatuses();
    } catch (err) {
      const msg = (err as Error).message || "Could not update status";
      setInlineError(msg);
      onError(msg);
    } finally {
      setBusyId(null);
    }
  };

  const activeCount = statuses.filter((s) => s.is_active).length;

  return (
    <div class="settings-section-stack">
      <section class="settings-card">
        <div class="settings-card-head" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <Tag size={18} />
            <div>
              <h2>Ticket Statuses</h2>
              <p class="text-muted">
                Configure Field HUD status picker options, workflow effects, required notes, invoice prompts, and automated Google Review triggers.
              </p>
            </div>
          </div>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            disabled={busyId !== null}
            onClick={() => {
              setInlineError(null);
              setShowCreate((v) => !v);
            }}
          >
            <Plus size={14} /> Add Status
          </button>
        </div>

        {inlineError && (
          <div class="portal-modal-error" role="alert" style={{ marginBottom: "12px" }}>
            <AlertTriangle size={15} />
            <span>{inlineError}</span>
          </div>
        )}

        {showCreate && (
          <form class="field-sheet" style={{ marginBottom: "16px" }} onSubmit={(e) => void handleCreate(e)}>
            <div class="field-sheet-head">
              <h3>New Ticket Status</h3>
              <button type="button" class="btn-icon" onClick={() => setShowCreate(false)} aria-label="Cancel">
                <X size={16} />
              </button>
            </div>
            <div class="form-grid">
              <div class="form-group">
                <label>Label *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Awaiting Customer Approval"
                  value={createDraft.label}
                  onInput={(e) => {
                    const label = (e.target as HTMLInputElement).value;
                    setCreateDraft((prev) => ({
                      ...prev,
                      label,
                      key: prev.key ? prev.key : slugifyKey(label),
                    }));
                  }}
                />
              </div>
              <div class="form-group">
                <label>Key (stable identifier)</label>
                <input
                  type="text"
                  placeholder="auto_generated"
                  value={createDraft.key}
                  onInput={(e) => setCreateDraft({ ...createDraft, key: (e.target as HTMLInputElement).value })}
                />
              </div>
              <div class="form-group">
                <label>System Effect *</label>
                <select
                  value={createDraft.system_effect}
                  onChange={(e) =>
                    setCreateDraft({
                      ...createDraft,
                      system_effect: (e.target as HTMLSelectElement).value as TicketStatusSystemEffect,
                    })
                  }
                >
                  {SYSTEM_EFFECT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label} — {opt.hint}
                    </option>
                  ))}
                </select>
              </div>
              <div class="form-group">
                <label>Badge Color</label>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <input
                    type="color"
                    value={createDraft.color_hex}
                    onInput={(e) => setCreateDraft({ ...createDraft, color_hex: (e.target as HTMLInputElement).value })}
                    style={{ width: "38px", height: "34px", padding: "2px" }}
                  />
                  {COLOR_PRESETS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      aria-label={`Color ${hex}`}
                      onClick={() => setCreateDraft({ ...createDraft, color_hex: hex })}
                      style={{
                        width: "22px",
                        height: "22px",
                        borderRadius: "50%",
                        background: hex,
                        border: createDraft.color_hex === hex ? "2px solid var(--text)" : "1px solid var(--border)",
                        cursor: "pointer",
                      }}
                    />
                  ))}
                </div>
              </div>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: "14px", marginTop: "10px" }}>
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  checked={createDraft.tech_selectable}
                  onChange={(e) => setCreateDraft({ ...createDraft, tech_selectable: (e.target as HTMLInputElement).checked })}
                />
                <span>Tech selectable in Field HUD</span>
              </label>
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  checked={createDraft.requires_note}
                  onChange={(e) => setCreateDraft({ ...createDraft, requires_note: (e.target as HTMLInputElement).checked })}
                />
                <span>Requires note</span>
              </label>
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  checked={createDraft.triggers_review}
                  onChange={(e) => setCreateDraft({ ...createDraft, triggers_review: (e.target as HTMLInputElement).checked })}
                />
                <span>Triggers Review Funnel</span>
              </label>
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  checked={createDraft.prompts_invoice}
                  onChange={(e) => setCreateDraft({ ...createDraft, prompts_invoice: (e.target as HTMLInputElement).checked })}
                />
                <span>Prompts Invoice</span>
              </label>
            </div>

            <div class="field-sheet-actions" style={{ marginTop: "12px" }}>
              <button type="button" class="btn" onClick={() => setShowCreate(false)}>
                Cancel
              </button>
              <button type="submit" class="btn btn-primary" disabled={busyId === "create"}>
                <Save size={14} /> {busyId === "create" ? "Saving..." : "Create Status"}
              </button>
            </div>
          </form>
        )}

        {loading ? (
          <div class="loading-text">Loading ticket statuses...</div>
        ) : (
          <div class="table-scroll">
            <table class="table">
              <thead>
                <tr>
                  <th style={{ width: "74px" }}>Order</th>
                  <th>Status</th>
                  <th>System Effect</th>
                  <th>Workflow Flags</th>
                  <th>State</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {statuses.map((st, idx) => {
                  const isEditing = editingId === st.id;
                  return (
                    <tr key={st.id} class={`table-row${st.is_active ? "" : " text-muted"}`}>
                      <td>
                        <div style={{ display: "flex", gap: "4px" }}>
                          <button
                            type="button"
                            class="btn-icon"
                            title="Move up"
                            disabled={idx === 0 || busyId !== null}
                            onClick={() => void handleMove(idx, -1)}
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            type="button"
                            class="btn-icon"
                            title="Move down"
                            disabled={idx === statuses.length - 1 || busyId !== null}
                            onClick={() => void handleMove(idx, 1)}
                          >
                            <ArrowDown size={13} />
                          </button>
                        </div>
                      </td>
                      <td>
                        {isEditing ? (
                          <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                            <input
                              type="color"
                              value={editDraft.color_hex}
                              onInput={(e) => setEditDraft({ ...editDraft, color_hex: (e.target as HTMLInputElement).value })}
                              style={{ width: "32px", height: "30px", padding: "1px" }}
                            />
                            <input
                              type="text"
                              class="inline-input"
                              value={editDraft.label}
                              onInput={(e) => setEditDraft({ ...editDraft, label: (e.target as HTMLInputElement).value })}
                            />
                          </div>
                        ) : (
                          <div>
                            <span
                              class="status-badge"
                              style={{
                                backgroundColor: `${st.color_hex}1f`,
                                color: st.color_hex,
                                borderColor: `${st.color_hex}4d`,
                              }}
                            >
                              <span class="status-dot" style={{ backgroundColor: st.color_hex }} />
                              {st.label}
                            </span>
                            <div class="text-muted mono-num" style={{ fontSize: "11px", marginTop: "2px" }}>
                              {st.key}
                            </div>
                          </div>
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <select
                            class="inline-input"
                            value={editDraft.system_effect}
                            onChange={(e) =>
                              setEditDraft({
                                ...editDraft,
                                system_effect: (e.target as HTMLSelectElement).value as TicketStatusSystemEffect,
                              })
                            }
                          >
                            {SYSTEM_EFFECT_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span class="mono-num" style={{ fontSize: "12px" }}>
                            {SYSTEM_EFFECT_OPTIONS.find((o) => o.value === st.system_effect)?.label || st.system_effect}
                          </span>
                        )}
                      </td>
                      <td>
                        {isEditing ? (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", fontSize: "12px" }}>
                            <label class="checkbox-label">
                              <input
                                type="checkbox"
                                checked={editDraft.tech_selectable}
                                onChange={(e) => setEditDraft({ ...editDraft, tech_selectable: (e.target as HTMLInputElement).checked })}
                              />
                              <span>Tech</span>
                            </label>
                            <label class="checkbox-label">
                              <input
                                type="checkbox"
                                checked={editDraft.requires_note}
                                onChange={(e) => setEditDraft({ ...editDraft, requires_note: (e.target as HTMLInputElement).checked })}
                              />
                              <span>Note</span>
                            </label>
                            <label class="checkbox-label">
                              <input
                                type="checkbox"
                                checked={editDraft.triggers_review}
                                onChange={(e) => setEditDraft({ ...editDraft, triggers_review: (e.target as HTMLInputElement).checked })}
                              />
                              <span>Review</span>
                            </label>
                            <label class="checkbox-label">
                              <input
                                type="checkbox"
                                checked={editDraft.prompts_invoice}
                                onChange={(e) => setEditDraft({ ...editDraft, prompts_invoice: (e.target as HTMLInputElement).checked })}
                              />
                              <span>Invoice</span>
                            </label>
                          </div>
                        ) : (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", fontSize: "11.5px" }}>
                            {(() => {
                              const notif = getAutomatedNotificationTrigger(st);
                              return notif ? (
                                <span
                                  class="badge-chip badge-chip-notif"
                                  title={`Triggers automated "${notif.label}" notification configured in Communications`}
                                >
                                  <Bell size={11} /> {notif.label}
                                </span>
                              ) : null;
                            })()}
                            {st.tech_selectable ? <span class="badge-chip">Tech HUD</span> : <span class="text-muted">Office Only</span>}
                            {st.requires_note ? <span class="badge-chip">Requires Note</span> : null}
                            {st.triggers_review ? <span class="badge-chip">Review Funnel</span> : null}
                            {st.prompts_invoice ? <span class="badge-chip">Invoice Prompt</span> : null}
                          </div>
                        )}
                      </td>
                      <td>
                        {st.is_active ? (
                          <span class="text-success" style={{ fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "4px" }}>
                            <CheckCircle2 size={13} /> Active
                          </span>
                        ) : (
                          <span class="text-muted" style={{ fontSize: "12px" }}>Archived</span>
                        )}
                      </td>
                      <td>
                        <div class="action-btns">
                          {isEditing ? (
                            <>
                              <button
                                type="button"
                                class="btn btn-sm btn-primary"
                                disabled={busyId === st.id}
                                onClick={() => void handleSaveEdit(st.id)}
                              >
                                Save
                              </button>
                              <button type="button" class="btn btn-sm" onClick={() => setEditingId(null)}>
                                Cancel
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                class="btn-icon"
                                title="Edit status"
                                disabled={busyId !== null}
                                onClick={() => startEdit(st)}
                              >
                                <Edit3 size={14} />
                              </button>
                              <button
                                type="button"
                                class={`btn-icon${st.is_active ? " danger" : ""}`}
                                title={st.is_active ? "Archive status" : "Reactivate status"}
                                disabled={busyId !== null}
                                onClick={() => void handleToggleActive(st)}
                              >
                                {st.is_active ? <Trash2 size={14} /> : <RotateCcw size={14} />}
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div class="status-notification-map-box">
          <div class="status-notification-map-head">
            <Bell size={14} />
            <strong>Automated Customer Notification Triggers (Communications Tab)</strong>
          </div>
          <div class="status-notification-map-grid">
            <div class="status-notification-map-item">
              <span class="mono-num">confirmed</span>
              <span>→ Sends <strong>Booking Confirmed</strong> alert (appointment window, address, equipment).</span>
            </div>
            <div class="status-notification-map-item">
              <span class="mono-num">en_route</span>
              <span>→ Sends <strong>Tech En Route</strong> alert (assigned technician name &amp; live ETA).</span>
            </div>
            <div class="status-notification-map-item">
              <span class="mono-num">complete</span>
              <span>→ Sends <strong>Job Completed &amp; Invoice Link</strong> (any status with <em>Completed</em> effect).</span>
            </div>
          </div>
        </div>

        <p class="text-muted" style={{ fontSize: "12px", marginTop: "12px" }}>
          {activeCount} active status{activeCount === 1 ? "" : "es"}. At least one active <strong>Open</strong> and one active{" "}
          <strong>Completed</strong> status must remain enabled so dispatch and completion workflows always succeed.
        </p>
      </section>
    </div>
  );
}
