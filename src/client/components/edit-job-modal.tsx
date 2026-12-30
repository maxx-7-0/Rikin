import { useEffect, useState } from "preact/hooks";
import { Lock, Users, X } from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import { AddressAutocomplete } from "./address-autocomplete";
import { AssetPicker } from "./asset-picker";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import type { BillingPayer, EntityTagBadge, Job, JobBillingMode, JobStatus, Priority } from "../types";

const STATUS_OPTIONS: Array<{ value: JobStatus; label: string }> = [
  { value: "scheduled", label: "Scheduled" },
  { value: "confirmed", label: "Confirmed" },
  { value: "en_route", label: "En Route" },
  { value: "in_progress", label: "In Progress" },
  { value: "parts_pending", label: "Parts Pending" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled" },
];

function LockBadge({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <span class="field-lock-hint" title="Read-only for your role">
      <Lock size={11} /> Read-only
    </span>
  );
}

export function EditJobModal({
  job,
  onClose,
  onSaved,
}: {
  job: Job;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { updateJob, customerLookup, technicianLookup, serviceTypes, setError, getCoreFieldMeta, hasPermission, workspace, authStatus } = useApp();

  useBackLayer({
    open: true,
    id: "edit-job-modal",
    onClose,
  });

  const [customerId, setCustomerId] = useState(job.customer_id);
  const [assetId, setAssetId] = useState<string | null>(job.asset_id ?? null);
  const [serviceTypeId, setServiceTypeId] = useState(job.service_type_id || "");
  const [technicianId, setTechnicianId] = useState(job.technician_id || "");
  const [helperIds, setHelperIds] = useState<string[]>(() =>
    (job.helper_technician_ids || []).filter((id) => id && id !== (job.technician_id || "")),
  );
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
  const [dispatchNotes, setDispatchNotes] = useState(job.dispatch_notes || "");
  const [completionNotes, setCompletionNotes] = useState(job.completion_notes || "");
  const [isRecurring, setIsRecurring] = useState(job.is_recurring === 1);
  const [recurrenceInterval, setRecurrenceInterval] = useState(job.recurrence_interval || "quarterly");
  const [customFields, setCustomFields] = useState<Record<string, unknown>>(job.custom_fields || {});
  const [jobTags, setJobTags] = useState<EntityTagBadge[]>(job.tags || []);
  const [warrantyClaimNumber, setWarrantyClaimNumber] = useState(job.warranty_claim_number || "");
  const [approvalNumber, setApprovalNumber] = useState(job.approval_number || "");
  const [billingMode, setBillingMode] = useState<JobBillingMode>(job.billing_mode || "cod");
  const [payerId, setPayerId] = useState(job.payer_id || "");
  const [payers, setPayers] = useState<BillingPayer[]>([]);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  const customerMeta = getCoreFieldMeta("job", "customer_name");
  const dateMeta = getCoreFieldMeta("job", "scheduled_date");
  const timeMeta = getCoreFieldMeta("job", "scheduled_time");
  const durationMeta = getCoreFieldMeta("job", "duration");
  const priceMeta = getCoreFieldMeta("job", "price");
  const serviceMeta = getCoreFieldMeta("job", "service_type");
  const priorityMeta = getCoreFieldMeta("job", "priority");
  const addressMeta = getCoreFieldMeta("job", "address");
  const notesMeta = getCoreFieldMeta("job", "notes");
  const completionMeta = getCoreFieldMeta("job", "completion_notes");
  const dispatchSourceMeta = getCoreFieldMeta("job", "dispatch_source");
  const warrantyMeta = getCoreFieldMeta("job", "warranty_claim_number");
  const approvalMeta = getCoreFieldMeta("job", "approval_number");
  const canAssignDispatch = hasPermission("action.jobs.assign_dispatch");
  const canManageDispatchNotes = hasPermission("action.jobs.dispatch_notes");
  const isAdminOrDispatcher =
    !authStatus.rbacEnabled ||
    Boolean(authStatus.user?.isSystemAdmin) ||
    authStatus.user?.role === "admin" ||
    authStatus.user?.role === "dispatcher" ||
    canAssignDispatch;
  const warrantyBillingEnabled = Boolean(workspace.warranty_billing_enabled);
  const dispatchSourceValue = String(
    customFields.dispatch_source ?? customFields.cf_dispatch_source ?? "",
  ).trim();

  useEffect(() => {
    if (!warrantyBillingEnabled || !isAdminOrDispatcher) return;
    let active = true;
    void api<{ payers: BillingPayer[] }>("GET", "/api/settings/billing/payers?include_inactive=false")
      .then((res) => {
        if (active) setPayers(res.payers || []);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [warrantyBillingEnabled, isAdminOrDispatcher]);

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
        asset_id: assetId,
        status,
        is_recurring: isRecurring ? 1 : 0,
        recurrence_interval: isRecurring ? recurrenceInterval : "",
        custom_fields: customFields,
      };
      if (customerMeta.can_edit) payload.customer_id = customerId;
      if (serviceMeta.can_edit) payload.service_type_id = serviceTypeId || null;
      if (canAssignDispatch) payload.technician_id = technicianId || null;
      if (priorityMeta.can_edit) payload.priority = priority;
      if (dateMeta.can_edit) payload.scheduled_date = scheduledDate;
      if (timeMeta.can_edit) payload.scheduled_time = scheduledTime || "09:00";
      if (durationMeta.can_edit) payload.duration = Math.max(15, parseInt(duration, 10) || 60);
      if (priceMeta.can_edit) payload.price = Math.max(0, parseFloat(price) || 0);
      if (notesMeta.can_edit) payload.notes = notes.trim();
      if (canManageDispatchNotes) payload.dispatch_notes = dispatchNotes.trim();
      if (completionMeta.can_edit) payload.completion_notes = completionNotes.trim();
      if (addressMeta.can_edit) {
        payload.address = address.trim();
        if (address.trim() !== (job.address || "").trim() || lat !== (job.lat ?? null) || lng !== (job.lng ?? null)) {
          payload.lat = lat;
          payload.lng = lng;
          payload.place_id = placeId;
        }
      }

      const initialHelpersSorted = [...(job.helper_technician_ids || [])].sort().join(",");
      const nextHelpers = helperIds.filter((id) => id && id !== technicianId);
      const nextHelpersSorted = [...nextHelpers].sort().join(",");
      if (canAssignDispatch && nextHelpersSorted !== initialHelpersSorted) {
        payload.helper_technician_ids = nextHelpers;
      }

      if (warrantyBillingEnabled) {
        if (warrantyMeta.can_edit && !warrantyMeta.is_hidden) {
          payload.warranty_claim_number = warrantyClaimNumber.trim();
        }
        if (approvalMeta.can_edit && !approvalMeta.is_hidden) {
          payload.approval_number = approvalNumber.trim();
        }
      }

      await updateJob(job.id, payload);

      const billingChanged =
        warrantyBillingEnabled &&
        isAdminOrDispatcher &&
        (billingMode !== (job.billing_mode || "cod") ||
          (billingMode === "cod" ? "" : payerId) !== (job.payer_id || "") ||
          warrantyClaimNumber.trim() !== (job.warranty_claim_number || "") ||
          approvalNumber.trim() !== (job.approval_number || ""));

      if (billingChanged) {
        await api("PATCH", `/api/jobs/${encodeURIComponent(job.id)}/billing/config`, {
          billing_mode: billingMode,
          payer_id: billingMode === "cod" ? null : payerId || null,
          warranty_claim_number: warrantyClaimNumber.trim(),
          approval_number: approvalNumber.trim(),
        });
      }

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
            <div class={`form-group${!customerMeta.can_edit ? " is-field-locked" : ""}`}>
              <label class="field-label-with-lock">
                <span>{customerMeta.label} *</span>
                <LockBadge show={!customerMeta.can_edit} />
              </label>
              <select
                value={customerId}
                disabled={!customerMeta.can_edit}
                onChange={(e) => {
                  const nextCust = (e.target as HTMLSelectElement).value;
                  setCustomerId(nextCust);
                  if (nextCust !== job.customer_id) setAssetId(null);
                }}
                required={customerMeta.can_edit}
              >
                {!customerLookup.some((c) => c.id === customerId) && (
                  <option value={customerId}>{job.customer_name || "Current customer"}</option>
                )}
                {customerLookup.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>

            <div class={`form-group${!canAssignDispatch ? " is-field-locked" : ""}`}>
              <label class="field-label-with-lock">
                <span>Lead Technician</span>
                <LockBadge show={!canAssignDispatch} />
              </label>
              <select
                value={technicianId}
                disabled={!canAssignDispatch}
                onChange={(e) => {
                  const nextLead = (e.target as HTMLSelectElement).value;
                  setTechnicianId(nextLead);
                  if (nextLead) setHelperIds((prev) => prev.filter((id) => id !== nextLead));
                }}
              >
                <option value="">Unassigned</option>
                {technicianLookup.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </div>

            {technicianLookup.length > 1 && (
              <div class={`form-group full-width${!canAssignDispatch ? " is-field-locked" : ""}`}>
                <label class="field-label-with-lock">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                    <Users size={13} /> Assisting Technicians (Helpers)
                  </span>
                  <LockBadge show={!canAssignDispatch} />
                </label>
                <div class="helper-tech-chips">
                  {technicianLookup
                    .filter((t) => t.id !== technicianId)
                    .map((t) => {
                      const active = helperIds.includes(t.id);
                      return (
                        <label
                          key={t.id}
                          class={`helper-tech-chip${active ? " is-selected" : ""}${!canAssignDispatch ? " is-disabled" : ""}`}
                        >
                          <input
                            type="checkbox"
                            disabled={!canAssignDispatch}
                            checked={active}
                            onChange={(e) => {
                              const checked = (e.target as HTMLInputElement).checked;
                              setHelperIds((prev) =>
                                checked ? Array.from(new Set([...prev, t.id])) : prev.filter((id) => id !== t.id),
                              );
                            }}
                          />
                          <span class="tech-dot" style={{ background: t.color || "var(--accent)" }} />
                          <span>{t.name}</span>
                        </label>
                      );
                    })}
                </div>
              </div>
            )}

            <div class={`form-group${!dateMeta.can_edit ? " is-field-locked" : ""}`}>
              <label class="field-label-with-lock">
                <span>{dateMeta.label} *</span>
                <LockBadge show={!dateMeta.can_edit} />
              </label>
              <input
                type="date"
                required={dateMeta.can_edit}
                disabled={!dateMeta.can_edit}
                value={scheduledDate}
                onChange={(e) => setScheduledDate((e.target as HTMLInputElement).value)}
              />
            </div>

            {!timeMeta.is_hidden && (
              <div class={`form-group${!timeMeta.can_edit ? " is-field-locked" : ""}`}>
                <label class="field-label-with-lock">
                  <span>{timeMeta.label}{timeMeta.is_required ? " *" : ""}</span>
                  <LockBadge show={!timeMeta.can_edit} />
                </label>
                <input
                  type="time"
                  required={timeMeta.is_required && timeMeta.can_edit}
                  disabled={!timeMeta.can_edit}
                  value={scheduledTime}
                  onChange={(e) => setScheduledTime((e.target as HTMLInputElement).value)}
                />
              </div>
            )}

            {!durationMeta.is_hidden && (
              <div class={`form-group${!durationMeta.can_edit ? " is-field-locked" : ""}`}>
                <label class="field-label-with-lock">
                  <span>{durationMeta.label}{durationMeta.is_required ? " *" : ""}</span>
                  <LockBadge show={!durationMeta.can_edit} />
                </label>
                <input
                  type="number"
                  min={15}
                  max={720}
                  step={15}
                  disabled={!durationMeta.can_edit}
                  required={durationMeta.is_required && durationMeta.can_edit}
                  value={duration}
                  onInput={(e) => setDuration((e.target as HTMLInputElement).value)}
                />
              </div>
            )}

            {!priceMeta.is_hidden && (
              <div class={`form-group${!priceMeta.can_edit ? " is-field-locked" : ""}`}>
                <label class="field-label-with-lock">
                  <span>{priceMeta.label} ($){priceMeta.is_required ? " *" : ""}</span>
                  <LockBadge show={!priceMeta.can_edit} />
                </label>
                <input
                  type="number"
                  min={0}
                  step={0.01}
                  disabled={!priceMeta.can_edit}
                  required={priceMeta.is_required && priceMeta.can_edit}
                  value={price}
                  onInput={(e) => setPrice((e.target as HTMLInputElement).value)}
                />
              </div>
            )}

            {!serviceMeta.is_hidden && (
              <div class={`form-group${!serviceMeta.can_edit ? " is-field-locked" : ""}`}>
                <label class="field-label-with-lock">
                  <span>{serviceMeta.label}</span>
                  <LockBadge show={!serviceMeta.can_edit} />
                </label>
                <select
                  value={serviceTypeId}
                  disabled={!serviceMeta.can_edit}
                  onChange={(e) => setServiceTypeId((e.target as HTMLSelectElement).value)}
                >
                  <option value="">No service type</option>
                  {serviceTypes.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.name} (${st.default_price} · {st.default_duration}m)
                    </option>
                  ))}
                </select>
                {selectedServiceType && serviceMeta.can_edit && (durationMeta.can_edit || priceMeta.can_edit) && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    style={{ marginTop: "6px", width: "fit-content" }}
                    onClick={() => {
                      if (durationMeta.can_edit) setDuration(String(selectedServiceType.default_duration));
                      if (priceMeta.can_edit) setPrice(String(selectedServiceType.default_price));
                    }}
                  >
                    Apply {selectedServiceType.name} defaults (${selectedServiceType.default_price} / {selectedServiceType.default_duration}m)
                  </button>
                )}
              </div>
            )}

            <div class="form-group">
              <label class="field-label-with-lock">
                <span>Status &amp; {priorityMeta.label}</span>
                <LockBadge show={!priorityMeta.can_edit} />
              </label>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                <select value={status} onChange={(e) => setStatus((e.target as HTMLSelectElement).value as JobStatus)}>
                  {STATUS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
                <select
                  value={priority}
                  disabled={!priorityMeta.can_edit}
                  onChange={(e) => setPriority((e.target as HTMLSelectElement).value as Priority)}
                >
                  <option value="low">Low</option>
                  <option value="normal">Normal</option>
                  <option value="high">High</option>
                  <option value="urgent">Urgent</option>
                </select>
              </div>
            </div>

            {!dispatchSourceMeta.is_hidden && (
              <div class={`form-group${!dispatchSourceMeta.can_edit ? " is-field-locked" : ""}`}>
                <label class="field-label-with-lock">
                  <span>
                    {dispatchSourceMeta.label}
                    {dispatchSourceMeta.is_required ? " *" : ""}
                  </span>
                  <LockBadge show={!dispatchSourceMeta.can_edit} />
                </label>
                <select
                  disabled={!dispatchSourceMeta.can_edit}
                  required={dispatchSourceMeta.is_required && dispatchSourceMeta.can_edit}
                  value={dispatchSourceValue}
                  onChange={(e) => {
                    const val = (e.target as HTMLSelectElement).value;
                    setCustomFields((prev) => ({
                      ...prev,
                      dispatch_source: val,
                    }));
                  }}
                >
                  <option value="">{dispatchSourceMeta.placeholder || "Select dispatch source..."}</option>
                  {dispatchSourceValue && !dispatchSourceMeta.options.includes(dispatchSourceValue) && (
                    <option value={dispatchSourceValue}>{dispatchSourceValue}</option>
                  )}
                  {dispatchSourceMeta.options.map((opt) => (
                    <option key={opt} value={opt}>{opt}</option>
                  ))}
                </select>
              </div>
            )}

            {warrantyBillingEnabled && (
              <>
                {!warrantyMeta.is_hidden && (
                  <div class={`form-group${!warrantyMeta.can_edit ? " is-field-locked" : ""}`}>
                    <label htmlFor="edit-job-warranty-claim-number" class="field-label-with-lock">
                      <span>
                        {warrantyMeta.label}
                        {warrantyMeta.is_required ? " *" : ""}
                      </span>
                      <LockBadge show={!warrantyMeta.can_edit} />
                    </label>
                    <input
                      id="edit-job-warranty-claim-number"
                      type="text"
                      disabled={!warrantyMeta.can_edit}
                      required={warrantyMeta.is_required && warrantyMeta.can_edit}
                      placeholder={warrantyMeta.placeholder || "Claim / Dispatch #"}
                      value={warrantyClaimNumber}
                      onInput={(e) => setWarrantyClaimNumber((e.target as HTMLInputElement).value)}
                    />
                  </div>
                )}
                {!approvalMeta.is_hidden && (
                  <div class={`form-group${!approvalMeta.can_edit ? " is-field-locked" : ""}`}>
                    <label htmlFor="edit-job-approval-number" class="field-label-with-lock">
                      <span>
                        {approvalMeta.label}
                        {approvalMeta.is_required ? " *" : (
                          <> <span class="text-muted" style={{ fontWeight: 400 }}>(optional)</span></>
                        )}
                      </span>
                      <LockBadge show={!approvalMeta.can_edit} />
                    </label>
                    <input
                      id="edit-job-approval-number"
                      type="text"
                      disabled={!approvalMeta.can_edit}
                      required={approvalMeta.is_required && approvalMeta.can_edit}
                      placeholder={approvalMeta.placeholder || "Authorization #"}
                      value={approvalNumber}
                      onInput={(e) => setApprovalNumber((e.target as HTMLInputElement).value)}
                    />
                  </div>
                )}
                {isAdminOrDispatcher && (
                  <>
                    <div class="form-group">
                      <label htmlFor="edit-job-billing-mode">Billing Mode</label>
                      <select
                        id="edit-job-billing-mode"
                        value={billingMode}
                        onChange={(e) => {
                          const nextMode = (e.target as HTMLSelectElement).value as JobBillingMode;
                          setBillingMode(nextMode);
                          if (nextMode === "cod") setPayerId("");
                        }}
                      >
                        <option value="cod">COD (Customer Direct)</option>
                        <option value="home_warranty">Home Warranty</option>
                        <option value="oem_warranty">OEM Warranty</option>
                        <option value="recall">Recall / No-Charge</option>
                      </select>
                    </div>
                    <div class="form-group">
                      <label htmlFor="edit-job-payer-profile">Payer Profile</label>
                      <select
                        id="edit-job-payer-profile"
                        value={payerId}
                        disabled={billingMode === "cod"}
                        onChange={(e) => setPayerId((e.target as HTMLSelectElement).value)}
                      >
                        <option value="">None</option>
                        {payerId && !payers.some((p) => p.id === payerId) && (
                          <option value={payerId}>{job.payer_name || "Current payer"}</option>
                        )}
                        {payers.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </>
                )}
              </>
            )}

            {!addressMeta.is_hidden && (
              <div class={`form-group full-width${!addressMeta.can_edit ? " is-field-locked" : ""}`}>
                <label class="field-label-with-lock">
                  <span>{addressMeta.label}{addressMeta.is_required ? " *" : ""}</span>
                  <LockBadge show={!addressMeta.can_edit} />
                </label>
                <AddressAutocomplete
                  value={address}
                  disabled={!addressMeta.can_edit}
                  coords={{ lat, lng }}
                  placeholder={addressMeta.placeholder || "Street, City, State, ZIP"}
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
            )}

            <div class="form-group full-width">
              <AssetPicker customerId={customerId} value={assetId} onChange={setAssetId} />
            </div>

            {!notesMeta.is_hidden && (
              <div class={`form-group full-width${!notesMeta.can_edit ? " is-field-locked" : ""}`}>
                <label class="field-label-with-lock">
                  <span>{notesMeta.label}{notesMeta.is_required ? " *" : ""}</span>
                  <LockBadge show={!notesMeta.can_edit} />
                </label>
                <textarea
                  rows={3}
                  disabled={!notesMeta.can_edit}
                  required={notesMeta.is_required && notesMeta.can_edit}
                  placeholder={notesMeta.placeholder}
                  value={notes}
                  onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)}
                />
                <small class="text-muted" style={{ fontSize: "11.5px" }}>
                  Visible to Dispatch &amp; Field Techs; includes portal/complaint notes
                </small>
              </div>
            )}

            {canManageDispatchNotes && (
              <div class="form-group full-width">
                <label class="field-label-with-lock">
                  <span>Internal Dispatch Notes</span>
                  <span class="field-lock-hint"><Lock size={11} /> Office only</span>
                </label>
                <textarea
                  rows={2}
                  placeholder="Scheduling notes, dispatcher handoff, or internal routing instructions..."
                  value={dispatchNotes}
                  onInput={(e) => setDispatchNotes((e.target as HTMLTextAreaElement).value)}
                />
                <small class="text-muted" style={{ fontSize: "11.5px" }}>
                  Office scheduling only; hidden from customers, Service Reports, and Tech HUD
                </small>
              </div>
            )}

            {!completionMeta.is_hidden && (
              <div class={`form-group full-width${!completionMeta.can_edit ? " is-field-locked" : ""}`}>
                <label class="field-label-with-lock">
                  <span>{completionMeta.label}{completionMeta.is_required ? " *" : ""}</span>
                  <LockBadge show={!completionMeta.can_edit} />
                </label>
                <textarea
                  rows={2}
                  disabled={!completionMeta.can_edit}
                  required={completionMeta.is_required && completionMeta.can_edit}
                  value={completionNotes}
                  onInput={(e) => setCompletionNotes((e.target as HTMLTextAreaElement).value)}
                  placeholder={completionMeta.placeholder || "Technician findings or resolution summary..."}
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
                  dispatch_source: dispatchSourceValue,
                  warranty_claim_number: warrantyClaimNumber.trim(),
                  approval_number: approvalNumber.trim(),
                }}
                hasNativeWarrantyNumber={warrantyBillingEnabled && !warrantyMeta.is_hidden}
                hasNativeApprovalNumber={warrantyBillingEnabled && !approvalMeta.is_hidden}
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

