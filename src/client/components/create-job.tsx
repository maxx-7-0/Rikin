import { useEffect, useState } from "preact/hooks";
import { Lock, Users } from "lucide-preact";
import { api } from "../api";
import { calendarDate } from "../calendar";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import { AssetPicker } from "./asset-picker";
import { EquipmentDialog } from "./equipment-forms";
import { AddressAutocomplete } from "./address-autocomplete";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import type { Asset, BillingPayer, Job, JobBillingMode, JobTemplate } from "../types";

export function CreateJob({
  onClose,
  initialAsset,
  initialDate,
  onCreated,
}: {
  onClose: () => void;
  initialAsset?: Asset;
  initialDate?: string;
  onCreated?: (job: Job) => void;
}) {
  const { addJob, customerLookup, technicianLookup, serviceTypes, getCoreFieldMeta, getAllowedTags, hasPermission, workspace, authStatus } = useApp();

  useBackLayer({
    open: true,
    id: "create-job-modal",
    onClose,
  });

  const [customerId, setCustomerId] = useState(initialAsset ? String(initialAsset.customer_id) : "");
  const [assetId, setAssetId] = useState<string | null>(initialAsset?.id ?? null);
  const [technicianId, setTechnicianId] = useState("");
  const [helperIds, setHelperIds] = useState<string[]>([]);
  const [serviceTypeId, setServiceTypeId] = useState("");
  const [scheduledDate, setScheduledDate] = useState(() => initialDate ?? calendarDate(new Date()));
  const [scheduledTime, setScheduledTime] = useState("09:00");
  const [priority, setPriority] = useState("normal");
  const [address, setAddress] = useState("");
  const [lat, setLat] = useState<number | null>(null);
  const [lng, setLng] = useState<number | null>(null);
  const [placeId, setPlaceId] = useState("");
  const [notes, setNotes] = useState("");
  const [dispatchNotes, setDispatchNotes] = useState("");
  const [durationOverride, setDurationOverride] = useState<number | undefined>(undefined);
  const [priceOverride, setPriceOverride] = useState<number | undefined>(undefined);
  const [templates, setTemplates] = useState<JobTemplate[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [customFields, setCustomFields] = useState<Record<string, unknown>>({});
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [warrantyClaimNumber, setWarrantyClaimNumber] = useState("");
  const [approvalNumber, setApprovalNumber] = useState("");
  const [billingMode, setBillingMode] = useState<JobBillingMode>("cod");
  const [payerId, setPayerId] = useState("");
  const [payers, setPayers] = useState<BillingPayer[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const serviceMeta = getCoreFieldMeta("job", "service_type");
  const dateMeta = getCoreFieldMeta("job", "scheduled_date");
  const timeMeta = getCoreFieldMeta("job", "scheduled_time");
  const priorityMeta = getCoreFieldMeta("job", "priority");
  const addressMeta = getCoreFieldMeta("job", "address");
  const notesMeta = getCoreFieldMeta("job", "notes");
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
    let active = true;
    void api<{ templates: JobTemplate[] }>("GET", "/api/job-templates?active=1")
      .then((res) => {
        if (active) setTemplates(res.templates || []);
      })
      .catch(() => undefined);
    if (warrantyBillingEnabled && isAdminOrDispatcher) {
      void api<{ payers: BillingPayer[] }>("GET", "/api/settings/billing/payers?include_inactive=false")
        .then((res) => {
          if (active) setPayers(res.payers || []);
        })
        .catch(() => undefined);
    }
    return () => { active = false; };
  }, [warrantyBillingEnabled, isAdminOrDispatcher]);

  const applyTemplate = (id: string) => {
    setTemplateId(id);
    const tpl = templates.find((t) => t.id === id);
    if (!tpl) {
      setDurationOverride(undefined);
      setPriceOverride(undefined);
      return;
    }
    if (tpl.service_type_id && serviceMeta.can_edit) setServiceTypeId(tpl.service_type_id);
    if (tpl.default_priority && priorityMeta.can_edit) setPriority(tpl.default_priority);
    setDurationOverride(tpl.default_duration || undefined);
    setPriceOverride(typeof tpl.default_price === "number" ? tpl.default_price : undefined);
    if (tpl.default_notes && notesMeta.can_edit) setNotes(tpl.default_notes);
    if (tpl.custom_fields && Object.keys(tpl.custom_fields).length > 0) {
      setCustomFields((prev) => ({ ...prev, ...tpl.custom_fields }));
    }
    if (tpl.tag_ids && tpl.tag_ids.length > 0) {
      setSelectedTagIds((prev) => Array.from(new Set([...prev, ...tpl.tag_ids])));
    }
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (submitting) return;
    setError("");
    if (!customerId) { setError("Please select a customer"); return; }
    if (!scheduledDate) { setError("Please select a date"); return; }
    setSubmitting(true);
    try {
      const cleanHelpers = helperIds.filter((id) => id && id !== technicianId);
      const job = await addJob({
        customer_id: customerId,
        asset_id: assetId,
        technician_id: technicianId ? technicianId : null,
        helper_technician_ids: cleanHelpers.length > 0 ? cleanHelpers : undefined,
        service_type_id: serviceTypeId ? serviceTypeId : null,
        template_id: templateId || null,
        scheduled_date: scheduledDate,
        scheduled_time: scheduledTime,
        duration: durationOverride,
        price: priceOverride,
        priority: priority as "low" | "normal" | "high" | "urgent",
        address: addressMeta.can_edit ? address : "",
        lat,
        lng,
        place_id: placeId || undefined,
        notes: notesMeta.can_edit ? notes : "",
        ...(canManageDispatchNotes ? { dispatch_notes: dispatchNotes.trim() } : {}),
        custom_fields: customFields,
        tag_ids: selectedTagIds,
        ...(warrantyBillingEnabled
          ? {
              ...(warrantyMeta.can_edit && !warrantyMeta.is_hidden
                ? { warranty_claim_number: warrantyClaimNumber.trim() || undefined }
                : {}),
              ...(approvalMeta.can_edit && !approvalMeta.is_hidden
                ? { approval_number: approvalNumber.trim() || undefined }
                : {}),
              ...(isAdminOrDispatcher
                ? {
                    billing_mode: billingMode,
                    payer_id: billingMode === "cod" ? null : payerId || null,
                  }
                : {}),
            }
          : {}),
      });
      onClose();
      onCreated?.(job);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <EquipmentDialog title="New job" onClose={onClose} busy={submitting}>
      <form onSubmit={handleSubmit}>
        <fieldset class="form-grid job-form-fields" disabled={submitting}>
          {templates.length > 0 && (
            <div class="form-group full-width template-picker-bar">
              <label htmlFor="job-template">Start from Template (Optional)</label>
              <select
                id="job-template"
                value={templateId}
                onChange={(e) => applyTemplate((e.target as HTMLSelectElement).value)}
              >
                <option value="">Blank ticket...</option>
                {templates.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.name} · {tpl.default_duration}m · ${tpl.default_price}
                    {tpl.checklist_items.length > 0 ? ` (${tpl.checklist_items.length} steps)` : ""}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div class="form-group">
            <label htmlFor="job-customer">{getCoreFieldMeta("job", "customer_name").label} *</label>
            <select id="job-customer" autoFocus value={customerId} onChange={(e) => { setCustomerId((e.target as HTMLSelectElement).value); setAssetId(null); }} required>
              <option value="">Select customer...</option>
              {initialAsset && !customerLookup.some((c) => c.id === initialAsset.customer_id) && <option value={initialAsset.customer_id}>{initialAsset.customer_name}</option>}
              {customerLookup.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          {!serviceMeta.is_hidden && (
            <div class={`form-group${!serviceMeta.can_edit ? " is-field-locked" : ""}`}>
              <label htmlFor="job-service" class="field-label-with-lock">
                <span>{serviceMeta.label}{serviceMeta.is_required ? " *" : ""}</span>
                {!serviceMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
              </label>
              <select
                id="job-service"
                disabled={!serviceMeta.can_edit}
                required={serviceMeta.is_required && serviceMeta.can_edit}
                value={serviceTypeId}
                onChange={(e) => setServiceTypeId((e.target as HTMLSelectElement).value)}
              >
                <option value="">{serviceMeta.placeholder || "Select service..."}</option>
                {serviceTypes.map((s) => (
                  <option key={s.id} value={s.id}>{s.name} (${s.default_price})</option>
                ))}
              </select>
            </div>
          )}
          <div class={`form-group${!canAssignDispatch ? " is-field-locked" : ""}`}>
            <label htmlFor="job-technician" class="field-label-with-lock">
              <span>Lead Technician</span>
              {!canAssignDispatch && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </label>
            <select
              id="job-technician"
              disabled={!canAssignDispatch}
              value={technicianId}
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
          <div class={`form-group${!dateMeta.can_edit ? " is-field-locked" : ""}`}>
            <label htmlFor="job-date" class="field-label-with-lock">
              <span>{dateMeta.label} *</span>
              {!dateMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </label>
            <input
              id="job-date"
              type="date"
              disabled={!dateMeta.can_edit}
              value={scheduledDate}
              onChange={(e) => setScheduledDate((e.target as HTMLInputElement).value)}
              required={dateMeta.can_edit}
            />
          </div>
          {!timeMeta.is_hidden && (
            <div class={`form-group${!timeMeta.can_edit ? " is-field-locked" : ""}`}>
              <label htmlFor="job-time" class="field-label-with-lock">
                <span>{timeMeta.label}{timeMeta.is_required ? " *" : ""}</span>
                {!timeMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
              </label>
              <input
                id="job-time"
                type="time"
                disabled={!timeMeta.can_edit}
                required={timeMeta.is_required && timeMeta.can_edit}
                value={scheduledTime}
                onChange={(e) => setScheduledTime((e.target as HTMLInputElement).value)}
              />
            </div>
          )}
          {technicianLookup.length > 1 && canAssignDispatch && (
            <div class="form-group full-width">
              <label class="field-label-with-lock">
                <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                  <Users size={13} /> Assisting Technicians (Helpers)
                </span>
              </label>
              <div class="helper-tech-chips">
                {technicianLookup
                  .filter((t) => t.id !== technicianId)
                  .map((t) => {
                    const active = helperIds.includes(t.id);
                    return (
                      <label key={t.id} class={`helper-tech-chip${active ? " is-selected" : ""}`}>
                        <input
                          type="checkbox"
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
          <details class="job-form-details full-width" open={!!initialAsset}>
            <summary>
              <span>Optional details</span>
              <small>Equipment, priority, address, and notes</small>
            </summary>
            <div class="job-form-details-grid">
              {!priorityMeta.is_hidden && (
                <div class={`form-group${!priorityMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label htmlFor="job-priority" class="field-label-with-lock">
                    <span>{priorityMeta.label}</span>
                    {!priorityMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <select
                    id="job-priority"
                    disabled={!priorityMeta.can_edit}
                    value={priority}
                    onChange={(e) => setPriority((e.target as HTMLSelectElement).value)}
                  >
                    <option value="low">Low</option>
                    <option value="normal">Normal</option>
                    <option value="high">High</option>
                    <option value="urgent">Urgent</option>
                  </select>
                </div>
              )}
              {!dispatchSourceMeta.is_hidden && (
                <div class={`form-group${!dispatchSourceMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label htmlFor="job-dispatch-source" class="field-label-with-lock">
                    <span>
                      {dispatchSourceMeta.label}
                      {dispatchSourceMeta.is_required ? " *" : ""}
                    </span>
                    {!dispatchSourceMeta.can_edit && (
                      <span class="field-lock-hint"><Lock size={11} /> Read-only</span>
                    )}
                  </label>
                  <select
                    id="job-dispatch-source"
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
                      <label htmlFor="job-warranty-claim-number" class="field-label-with-lock">
                        <span>
                          {warrantyMeta.label}
                          {warrantyMeta.is_required ? " *" : ""}
                        </span>
                        {!warrantyMeta.can_edit && (
                          <span class="field-lock-hint"><Lock size={11} /> Read-only</span>
                        )}
                      </label>
                      <input
                        id="job-warranty-claim-number"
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
                      <label htmlFor="job-approval-number" class="field-label-with-lock">
                        <span>
                          {approvalMeta.label}
                          {approvalMeta.is_required ? " *" : (
                            <> <span class="text-muted" style={{ fontWeight: 400 }}>(optional)</span></>
                          )}
                        </span>
                        {!approvalMeta.can_edit && (
                          <span class="field-lock-hint"><Lock size={11} /> Read-only</span>
                        )}
                      </label>
                      <input
                        id="job-approval-number"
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
                        <label htmlFor="job-billing-mode">Billing Mode</label>
                        <select
                          id="job-billing-mode"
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
                        <label htmlFor="job-payer-profile">Payer Profile</label>
                        <select
                          id="job-payer-profile"
                          value={payerId}
                          disabled={billingMode === "cod"}
                          onChange={(e) => {
                            const nextId = (e.target as HTMLSelectElement).value;
                            setPayerId(nextId);
                            const matched = payers.find((p) => p.id === nextId);
                            if (matched && billingMode === "cod") {
                              setBillingMode(
                                matched.payer_type === "oem_warranty"
                                  ? "oem_warranty"
                                  : matched.payer_type === "recall"
                                    ? "recall"
                                    : "home_warranty",
                              );
                            }
                          }}
                        >
                          <option value="">Auto-match / None</option>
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
              <div class="form-group full-width">
                <AssetPicker key={customerId} customerId={customerId} value={assetId} onChange={setAssetId} initialAsset={initialAsset} />
              </div>
              {!addressMeta.is_hidden && (
                <div class={`form-group full-width${!addressMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label htmlFor="job-address" class="field-label-with-lock">
                    <span>{addressMeta.label} override</span>
                    {!addressMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <AddressAutocomplete
                    id="job-address"
                    value={address}
                    disabled={!addressMeta.can_edit}
                    coords={{ lat, lng }}
                    placeholder={addressMeta.placeholder || "Uses the equipment site or customer address"}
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
              {!notesMeta.is_hidden && (
                <div class={`form-group full-width${!notesMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label htmlFor="job-notes" class="field-label-with-lock">
                    <span>{notesMeta.label}{notesMeta.is_required ? " *" : ""}</span>
                    {!notesMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <textarea
                    id="job-notes"
                    rows={3}
                    disabled={!notesMeta.can_edit}
                    required={notesMeta.is_required && notesMeta.can_edit}
                    value={notes}
                    onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)}
                    placeholder={notesMeta.placeholder || "Describe symptoms, access notes, or instructions..."}
                  />
                  <small class="text-muted" style={{ fontSize: "11.5px" }}>
                    Visible to Dispatch &amp; Field Techs; includes portal/complaint notes
                  </small>
                </div>
              )}
              {canManageDispatchNotes && (
                <div class="form-group full-width">
                  <label htmlFor="job-dispatch-notes" class="field-label-with-lock">
                    <span>Internal Dispatch Notes</span>
                    <span class="field-lock-hint"><Lock size={11} /> Office only</span>
                  </label>
                  <textarea
                    id="job-dispatch-notes"
                    rows={2}
                    value={dispatchNotes}
                    onInput={(e) => setDispatchNotes((e.target as HTMLTextAreaElement).value)}
                    placeholder="Scheduling notes, dispatcher handoff, or internal routing instructions..."
                  />
                  <small class="text-muted" style={{ fontSize: "11.5px" }}>
                    Office scheduling only; hidden from customers, Service Reports, and Tech HUD
                  </small>
                </div>
              )}
            </div>
          </details>
          <div class="form-group full-width">
            <EntityTagsPicker
              entityType="job"
              selectedTagIds={selectedTagIds}
              onChangeTagIds={setSelectedTagIds}
              label="Tags"
            />
          </div>
          <div class="form-group full-width">
            <DynamicCustomFields
              entityType="job"
              values={customFields}
              onChange={setCustomFields}
              coreValues={{
                customer_name: customerLookup.find((c) => c.id === customerId)?.name || "",
                scheduled_date: scheduledDate,
                scheduled_time: scheduledTime,
                service_type: serviceTypes.find((s) => s.id === serviceTypeId)?.name || "",
                priority,
                address,
                notes,
                dispatch_source: dispatchSourceValue,
                warranty_claim_number: warrantyClaimNumber.trim(),
                approval_number: approvalNumber.trim(),
              }}
              hasNativeWarrantyNumber={warrantyBillingEnabled && !warrantyMeta.is_hidden}
              hasNativeApprovalNumber={warrantyBillingEnabled && !approvalMeta.is_hidden}
              assignedTags={getAllowedTags("job").filter((t) => selectedTagIds.includes(t.id))}
            />
          </div>
          {error && <p class="equipment-error full-width" role="alert">{error}</p>}
        </fieldset>
        <div class="modal-footer">
          <button type="button" class="btn btn-ghost" onClick={onClose} disabled={submitting}>Cancel</button>
          <button type="submit" class="btn btn-primary" disabled={submitting}>
            {submitting ? "Creating..." : "Create job"}
          </button>
        </div>
      </form>
    </EquipmentDialog>
  );
}

