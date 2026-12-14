import { useState } from "preact/hooks";
import { X } from "lucide-preact";
import { useApp } from "../context";
import { AddressAutocomplete } from "./address-autocomplete";
import { AssetPicker } from "./asset-picker";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import type { EntityTagBadge, Job, JobStatus, Priority } from "../types";

const STATUS_OPTIONS: Array<{ value: JobStatus; label: string }> = [
  { value: "scheduled", label: "Scheduled" },
  { value: "confirmed", label: "Confirmed" },
  { value: "en_route", label: "En Route" },
  { value: "in_progress", label: "In Progress" },
  { value: "parts_pending", label: "Parts Pending" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled" },
];

export function EditJobModal({
  job,
  onClose,
  onSaved,
}: {
  job: Job;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { updateJob, customerLookup, technicianLookup, serviceTypes, setError, getCoreFieldMeta } = useApp();

  const [customerId, setCustomerId] = useState(job.customer_id);
  const [assetId, setAssetId] = useState<string | null>(job.asset_id ?? null);
  const [serviceTypeId, setServiceTypeId] = useState(job.service_type_id || "");
  const [technicianId, setTechnicianId] = useState(job.technician_id || "");
  const [status, setStatus] = useState<JobStatus>(job.status);
  const [priority, setPriority] = useState<Priority>(job.priority || "normal");
  const [scheduledDate, setScheduledDate] = useState(job.scheduled_date || "");
  const [scheduledTime, setScheduledTime] = useState(job.scheduled_time || "09:00");
  const [duration, setDuration] = useState(String(job.duration || 60));
  const [price, setPrice] = useState(String(job.price ?? 0));
  const [address, setAddress] = useState(job.address || "");
  const [lat, setLat] = useState<number | null>(job.lat ?? null);
  const [lng, setLng] = useState<number | null>(job.lng ?? null);
  const [placeId, setPlaceId] = useState(job.place_id || "");
  const [notes, setNotes] = useState(job.notes || "");
  const [completionNotes, setCompletionNotes] = useState(job.completion_notes || "");
  const [isRecurring, setIsRecurring] = useState(job.is_recurring === 1);
  const [recurrenceInterval, setRecurrenceInterval] = useState(job.recurrence_interval || "quarterly");
  const [customFields, setCustomFields] = useState<Record<string, unknown>>(job.custom_fields || {});
  const [jobTags, setJobTags] = useState<EntityTagBadge[]>(job.tags || []);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  const selectedServiceType = serviceTypes.find((st) => st.id === serviceTypeId);

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (saving) return;
    if (!customerId) {
      setFormError("Customer is required.");
      return;
    }
    if (!scheduledDate) {
      setFormError("Scheduled date is required.");
      return;
    }
    setFormError("");
    setSaving(true);
    try {
      const payload: Partial<Job> = {
        customer_id: customerId,
        asset_id: assetId,
        service_type_id: serviceTypeId || null,
        technician_id: technicianId || null,
        status,
        priority,
        scheduled_date: scheduledDate,
        scheduled_time: scheduledTime || "09:00",
        duration: Math.max(15, parseInt(duration, 10) || 60),
        price: Math.max(0, parseFloat(price) || 0),
        address: address.trim(),
        notes: notes.trim(),
        completion_notes: completionNotes.trim(),
        is_recurring: isRecurring ? 1 : 0,
        recurrence_interval: isRecurring ? recurrenceInterval : "",
        custom_fields: customFields,
      };
      if (address.trim() !== (job.address || "").trim() || lat !== (job.lat ?? null) || lng !== (job.lng ?? null)) {
        payload.lat = lat;
        payload.lng = lng;
        payload.place_id = placeId;
      }
      await updateJob(job.id, payload);
      onSaved?.();
      onClose();
    } catch (err) {
      const msg = (err as Error).message;
      setFormError(msg);
      setError(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="modal-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label={`Edit ${job.identifier}`}>
      <div class="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>Edit Ticket &amp; Schedule · {job.identifier}</h2>
          <button type="button" class="btn-icon" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div class="form-grid">
            <div class="form-group">
              <label>Customer *</label>
              <select
                value={customerId}
                onChange={(e) => {
                  const nextCust = (e.target as HTMLSelectElement).value;
                  setCustomerId(nextCust);
                  if (nextCust !== job.customer_id) setAssetId(null);
                }}
                required
              >
                {!customerLookup.some((c) => c.id === customerId) && (
                  <option value={customerId}>{job.customer_name || "Current customer"}</option>
                )}
                {customerLookup.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>

            <div class="form-group">
              <label>Technician</label>
              <select value={technicianId} onChange={(e) => setTechnicianId((e.target as HTMLSelectElement).value)}>
                <option value="">Unassigned</option>
                {technicianLookup.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </div>

            <div class="form-group">
              <label>Scheduled Date *</label>
              <input
                type="date"
                required
                value={scheduledDate}
                onChange={(e) => setScheduledDate((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="form-group">
              <label>Arrival Time</label>
              <input
                type="time"
                value={scheduledTime}
                onChange={(e) => setScheduledTime((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="form-group">
              <label>Duration (minutes)</label>
              <input
                type="number"
                min={15}
                max={720}
                step={15}
                value={duration}
                onInput={(e) => setDuration((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="form-group">
              <label>Service Price ($)</label>
              <input
                type="number"
                min={0}
                step={0.01}
                value={price}
                onInput={(e) => setPrice((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="form-group">
              <label>Service Type</label>
              <select value={serviceTypeId} onChange={(e) => setServiceTypeId((e.target as HTMLSelectElement).value)}>
                <option value="">No service type</option>
                {serviceTypes.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.name} (${st.default_price} · {st.default_duration}m)
                  </option>
                ))}
              </select>
              {selectedServiceType && (
                <button
                  type="button"
                  class="btn btn-sm"
                  style={{ marginTop: "6px", width: "fit-content" }}
                  onClick={() => {
                    setDuration(String(selectedServiceType.default_duration));
                    setPrice(String(selectedServiceType.default_price));
                  }}
                >
                  Apply {selectedServiceType.name} defaults (${selectedServiceType.default_price} / {selectedServiceType.default_duration}m)
                </button>
              )}
            </div>

            <div class="form-group">
              <label>Status &amp; Priority</label>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                <select value={status} onChange={(e) => setStatus((e.target as HTMLSelectElement).value as JobStatus)}>
                  {STATUS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
                <select value={priority} onChange={(e) => setPriority((e.target as HTMLSelectElement).value as Priority)}>
                  <option value="low">Low</option>
                  <option value="normal">Normal</option>
                  <option value="high">High</option>
                  <option value="urgent">Urgent</option>
                </select>
              </div>
            </div>

            <div class="form-group full-width">
              <label>Service Address</label>
              <AddressAutocomplete
                value={address}
                coords={{ lat, lng }}
                placeholder="Street, City, State, ZIP"
                onChange={(val) => {
                  setAddress(val);
                  setLat(null);
                  setLng(null);
                  setPlaceId("");
                }}
                onSelect={(res) => {
                  setAddress(res.address);
                  setLat(res.lat);
                  setLng(res.lng);
                  setPlaceId(res.place_id);
                }}
              />
            </div>

            <div class="form-group full-width">
              <AssetPicker customerId={customerId} value={assetId} onChange={setAssetId} />
            </div>

            <div class="form-group full-width">
              <label>{getCoreFieldMeta("job", "notes").label}</label>
              <textarea
                rows={3}
                placeholder={getCoreFieldMeta("job", "notes").placeholder}
                value={notes}
                onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)}
              />
            </div>

            {!getCoreFieldMeta("job", "completion_notes").is_hidden && (
              <div class="form-group full-width">
                <label>{getCoreFieldMeta("job", "completion_notes").label}</label>
                <textarea
                  rows={2}
                  value={completionNotes}
                  onInput={(e) => setCompletionNotes((e.target as HTMLTextAreaElement).value)}
                  placeholder={getCoreFieldMeta("job", "completion_notes").placeholder || "Technician findings or resolution summary..."}
                />
              </div>
            )}

            <div class="form-group full-width">
              <EntityTagsPicker
                entityType="job"
                entityId={job.id}
                tags={jobTags}
                onTagsUpdated={setJobTags}
                label="Tags"
              />
            </div>

            <div class="form-group full-width">
              <DynamicCustomFields
                entityType="job"
                values={customFields}
                onChange={setCustomFields}
                coreValues={{
                  customer_name: customerLookup.find((c) => c.id === customerId)?.name || job.customer_name || "",
                  scheduled_date: scheduledDate,
                  scheduled_time: scheduledTime,
                  service_type: selectedServiceType?.name || job.service_type_name || "",
                  priority,
                  address,
                  duration,
                  price,
                  notes,
                  completion_notes: completionNotes,
                }}
                assignedTags={jobTags}
              />
            </div>

            <div class="form-group full-width">
              <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={isRecurring}
                  onChange={(e) => setIsRecurring((e.target as HTMLInputElement).checked)}
                  style={{ width: "auto" }}
                />
                <span>Recurring Maintenance Visit</span>
              </label>
              {isRecurring && (
                <select
                  value={recurrenceInterval}
                  onChange={(e) => setRecurrenceInterval((e.target as HTMLSelectElement).value)}
                  style={{ marginTop: "6px", maxWidth: "240px" }}
                >
                  <option value="monthly">Monthly</option>
                  <option value="quarterly">Quarterly</option>
                  <option value="biannual">Every 6 Months</option>
                  <option value="annual">Annual</option>
                </select>
              )}
            </div>

            {formError && <p class="equipment-error full-width" role="alert">{formError}</p>}
          </div>

          <div class="modal-footer">
            <button type="button" class="btn" onClick={onClose} disabled={saving}>Cancel</button>
            <button type="submit" class="btn btn-primary" disabled={saving}>
              {saving ? "Saving Changes..." : "Save Ticket Changes"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
