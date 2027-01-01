import { useEffect, useRef, useState } from "preact/hooks";
import { CalendarSync, CheckCircle2, Pause, Play, Plus, RefreshCw, Trash2, X } from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import { PortalModal } from "./portal-modal";
import type { RecurringSchedule } from "../types";

const INTERVAL_LABELS: Record<RecurringSchedule["interval"], string> = {
  monthly: "Monthly",
  quarterly: "Quarterly",
  biannual: "Biannual (6 mo)",
  annual: "Annual",
};

export function RecurringView() {
  const { customerLookup, serviceTypes, technicianLookup, navigate, setError, refresh, hasPermission } = useApp();
  const canDeleteRecurring = hasPermission("action.jobs.delete") || hasPermission("action.jobs.create_edit");
  const [schedules, setSchedules] = useState<RecurringSchedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<RecurringSchedule | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteInFlightRef = useRef(false);

  useBackLayer({
    open: showCreate,
    id: "recurring-create-modal",
    onClose: () => setShowCreate(false),
  });

  const [form, setForm] = useState({
    customer_id: "",
    service_type_id: "",
    technician_id: "",
    title: "",
    interval: "quarterly" as RecurringSchedule["interval"],
    next_due_date: new Date(Date.now() + 7 * 86400000).toISOString().split("T")[0],
    lead_days: "14",
    duration: "60",
    price: "189",
    notes: "",
  });

  const loadSchedules = async () => {
    setLoading(true);
    try {
      const res = await api<{ schedules: RecurringSchedule[] }>("GET", "/api/recurring");
      setSchedules(res.schedules || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSchedules();
  }, []);

  const handleCreate = async (e: Event) => {
    e.preventDefault();
    if (!form.customer_id || !form.title.trim()) {
      setError("Customer and schedule title are required.");
      return;
    }
    try {
      await api("POST", "/api/recurring", {
        customer_id: form.customer_id,
        service_type_id: form.service_type_id || null,
        technician_id: form.technician_id || null,
        title: form.title.trim(),
        interval: form.interval,
        next_due_date: form.next_due_date,
        lead_days: parseInt(form.lead_days, 10) || 14,
        duration: parseInt(form.duration, 10) || 60,
        price: parseFloat(form.price) || 0,
        notes: form.notes.trim() || undefined,
      });
      setShowCreate(false);
      setForm({
        customer_id: "",
        service_type_id: "",
        technician_id: "",
        title: "",
        interval: "quarterly",
        next_due_date: new Date(Date.now() + 7 * 86400000).toISOString().split("T")[0],
        lead_days: "14",
        duration: "60",
        price: "189",
        notes: "",
      });
      setBanner("Recurring maintenance plan created.");
      await loadSchedules();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleGenerate = async () => {
    setGenerating(true);
    setBanner(null);
    try {
      const res = await api<{ generated_count: number; jobs: Array<{ identifier: string; title: string; scheduled_date: string }> }>(
        "POST",
        "/api/recurring/generate",
        {},
      );
      if (res.generated_count === 0) {
        setBanner("All active schedules are up to date — no maintenance visits due within their lead window.");
      } else {
        setBanner(
          `Generated ${res.generated_count} unscheduled maintenance ${res.generated_count === 1 ? "job" : "jobs"} (${res.jobs.map((j) => j.identifier).join(", ")}) into the dispatch queue.`,
        );
      }
      await Promise.all([loadSchedules(), refresh()]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setGenerating(false);
    }
  };

  const toggleActive = async (sched: RecurringSchedule) => {
    try {
      await api("PUT", `/api/recurring/${sched.id}`, { active: sched.active === 1 ? 0 : 1 });
      await loadSchedules();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleConfirmDelete = async () => {
    if (deleteInFlightRef.current || !deleteTarget) return;
    deleteInFlightRef.current = true;
    const targetId = deleteTarget.id;
    setDeletingId(targetId);
    setDeleteError(null);
    try {
      await api("DELETE", `/api/recurring/${targetId}`);
      setSchedules((prev) => prev.filter((s) => s.id !== targetId));
      setDeleteTarget(null);
    } catch (err) {
      const msg = (err as Error).message || "Could not delete recurring schedule.";
      setDeleteError(msg);
      setError(msg);
    } finally {
      deleteInFlightRef.current = false;
      setDeletingId(null);
    }
  };

  const todayStr = new Date().toISOString().split("T")[0];

  return (
    <div class="page">
      <div class="page-header">
        <div>
          <h1>Recurring Maintenance</h1>
          <p class="text-muted">Preventative service agreements that auto-generate upcoming jobs into the dispatch queue.</p>
        </div>
        <div class="page-header-right">
          <button type="button" class="btn" disabled={generating} onClick={() => void handleGenerate()}>
            <RefreshCw size={15} /> {generating ? "Generating..." : "Generate Due Jobs"}
          </button>
          <button type="button" class="btn btn-primary" onClick={() => setShowCreate(true)}>
            <Plus size={15} /> New Schedule
          </button>
        </div>
      </div>

      {banner && (
        <div class="settings-saved-banner" role="status">
          <CheckCircle2 size={16} />
          <span>{banner}</span>
          <button type="button" class="btn btn-sm" style={{ marginLeft: "auto" }} onClick={() => navigate("/dispatch")}>
            Open Dispatch Board
          </button>
        </div>
      )}

      {loading ? (
        <div class="loading-text">Loading recurring schedules...</div>
      ) : schedules.length === 0 ? (
        <div class="empty-state">
          <CalendarSync size={28} />
          <p>No recurring preventative maintenance plans yet.</p>
          <button type="button" class="btn btn-primary" onClick={() => setShowCreate(true)}>
            Create First Maintenance Plan
          </button>
        </div>
      ) : (
        <div class="table-scroll">
          <table class="table">
            <thead>
              <tr>
                <th>Plan</th>
                <th>Customer</th>
                <th>Cadence</th>
                <th>Next Due</th>
                <th>Lead Window</th>
                <th class="text-right">Price</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {schedules.map((s) => {
                const isDueSoon =
                  s.active === 1 &&
                  Date.parse(`${s.next_due_date}T00:00:00Z`) <= Date.now() + (s.lead_days || 14) * 86400000;
                return (
                  <tr key={s.id} class="table-row">
                    <td>
                      <div class="text-bold">{s.title}</div>
                      <div class="text-muted" style={{ fontSize: "12px" }}>
                        {s.service_type_name || "Preventative Maintenance"} · {s.duration}m
                      </div>
                    </td>
                    <td>
                      <div>{s.customer_name || "—"}</div>
                      {s.address && <div class="text-muted" style={{ fontSize: "12px" }}>{s.address}</div>}
                    </td>
                    <td>{INTERVAL_LABELS[s.interval]}</td>
                    <td class="tabular-nums">
                      <span class={s.next_due_date <= todayStr ? "text-danger text-bold" : ""}>{s.next_due_date}</span>
                      {isDueSoon && <div class="recurring-due-flag">Ready to generate</div>}
                    </td>
                    <td class="tabular-nums">{s.lead_days} days ahead</td>
                    <td class="text-right tabular-nums">${Number(s.price || 0).toFixed(2)}</td>
                    <td>
                      <span class={`parts-status-tag ${s.active === 1 ? "tone-received" : "tone-cancelled"}`}>
                        {s.active === 1 ? "Active" : "Paused"}
                      </span>
                    </td>
                    <td>
                      <div class="action-btns">
                        <button
                          type="button"
                          class="btn btn-sm"
                          title={s.active === 1 ? "Pause schedule" : "Resume schedule"}
                          onClick={() => void toggleActive(s)}
                        >
                          {s.active === 1 ? <Pause size={13} /> : <Play size={13} />}
                        </button>
                        {canDeleteRecurring && (
                          <button
                            type="button"
                            class="btn-icon danger"
                            title="Delete schedule"
                            disabled={deletingId === s.id}
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteTarget(s);
                            }}
                          >
                            <Trash2 size={14} />
                          </button>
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

      {showCreate && (
        <div class="modal-overlay" onClick={() => setShowCreate(false)}>
          <div class="modal" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>New Recurring Maintenance Plan</h2>
              <button type="button" class="btn-icon" onClick={() => setShowCreate(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <form class="modal-body" onSubmit={(e) => void handleCreate(e)}>
              <div class="form-grid">
                <div class="form-group full-width">
                  <label>Plan Title *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Quarterly Rooftop HVAC PM"
                    value={form.title}
                    onInput={(e) => setForm({ ...form, title: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group full-width">
                  <label>Customer *</label>
                  <select
                    required
                    value={form.customer_id}
                    onChange={(e) => setForm({ ...form, customer_id: (e.target as HTMLSelectElement).value })}
                  >
                    <option value="">Select customer...</option>
                    {customerLookup.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                </div>
                <div class="form-group">
                  <label>Cadence</label>
                  <select
                    value={form.interval}
                    onChange={(e) =>
                      setForm({ ...form, interval: (e.target as HTMLSelectElement).value as RecurringSchedule["interval"] })
                    }
                  >
                    <option value="monthly">Monthly</option>
                    <option value="quarterly">Quarterly</option>
                    <option value="biannual">Biannual (Every 6 Months)</option>
                    <option value="annual">Annual</option>
                  </select>
                </div>
                <div class="form-group">
                  <label>Next Due Date</label>
                  <input
                    type="date"
                    required
                    value={form.next_due_date}
                    onChange={(e) => setForm({ ...form, next_due_date: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label>Service Type</label>
                  <select
                    value={form.service_type_id}
                    onChange={(e) => {
                      const id = (e.target as HTMLSelectElement).value;
                      const st = serviceTypes.find((s) => s.id === id);
                      setForm({
                        ...form,
                        service_type_id: id,
                        duration: st ? String(st.default_duration) : form.duration,
                        price: st ? String(st.default_price) : form.price,
                      });
                    }}
                  >
                    <option value="">None</option>
                    {serviceTypes.map((st) => (
                      <option key={st.id} value={st.id}>{st.name}</option>
                    ))}
                  </select>
                </div>
                <div class="form-group">
                  <label>Preferred Technician</label>
                  <select
                    value={form.technician_id}
                    onChange={(e) => setForm({ ...form, technician_id: (e.target as HTMLSelectElement).value })}
                  >
                    <option value="">Unassigned (Dispatch Queue)</option>
                    {technicianLookup.map((t) => (
                      <option key={t.id} value={t.id}>{t.name}</option>
                    ))}
                  </select>
                </div>
                <div class="form-group">
                  <label>Generate Lead Days</label>
                  <input
                    type="number"
                    min="0"
                    max="90"
                    value={form.lead_days}
                    onInput={(e) => setForm({ ...form, lead_days: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label>Duration (min)</label>
                  <input
                    type="number"
                    min="15"
                    step="15"
                    value={form.duration}
                    onInput={(e) => setForm({ ...form, duration: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label>Flat Price ($)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={form.price}
                    onInput={(e) => setForm({ ...form, price: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group full-width">
                  <label>Checklist / Scope Notes</label>
                  <textarea
                    rows={2}
                    placeholder="Filter sizes, belt specs, roof hatch access..."
                    value={form.notes}
                    onInput={(e) => setForm({ ...form, notes: (e.target as HTMLTextAreaElement).value })}
                  />
                </div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" onClick={() => setShowCreate(false)}>Cancel</button>
                <button type="submit" class="btn btn-primary">Save Schedule</button>
              </div>
            </form>
          </div>
        </div>
      )}

      <PortalModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deletingId) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        title="Delete Recurring Schedule"
        size="sm"
        busy={Boolean(deletingId)}
        error={deleteError}
        testId="delete-recurring-modal"
        footer={
          <>
            <button
              type="button"
              class="btn"
              disabled={Boolean(deletingId)}
              onClick={() => {
                setDeleteTarget(null);
                setDeleteError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              class="btn btn-danger"
              disabled={Boolean(deletingId)}
              onClick={() => void handleConfirmDelete()}
            >
              <Trash2 size={14} /> {deletingId ? "Deleting..." : "Delete Schedule"}
            </button>
          </>
        }
      >
        <p style={{ margin: 0 }}>
          Permanently delete recurring schedule <strong>{deleteTarget?.title}</strong>
          {deleteTarget?.customer_name ? ` for ${deleteTarget.customer_name}` : ""}? Future maintenance jobs will no
          longer be generated from this schedule.
        </p>
      </PortalModal>
    </div>
  );
}
