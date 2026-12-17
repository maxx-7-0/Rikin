import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { api } from "../api";
import { useApp } from "../context";
import { AddressAutocomplete } from "./address-autocomplete";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import { Lock } from "lucide-preact";
import { useBackLayer } from "../hooks/use-back-layer";
import type { Asset, EntityTagBadge, Site } from "../types";

export function EquipmentDialog({ title, onClose, children, busy = false }: { title: string; onClose: () => void; children: ComponentChildren; busy?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useBackLayer({ open: true, id: "equipment-dialog", onClose, disabled: busy, closeOnEscape: false });
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} class="modal equipment-dialog" aria-label={title} onClose={onClose} onCancel={(event) => { if (busy) event.preventDefault(); }}>
    <div class="modal-header"><h2>{title}</h2><button type="button" class="btn-icon" aria-label="Close" disabled={busy} onClick={onClose}>×</button></div>
    {children}
  </dialog>;
}

export function SiteForm({ customerId, site, onSaved, onClose }: { customerId: string; site?: Site; onSaved: () => void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [address, setAddress] = useState(site?.address || "");
  const [lat, setLat] = useState<number | null>(site?.lat ?? null);
  const [lng, setLng] = useState<number | null>(site?.lng ?? null);
  const [placeId, setPlaceId] = useState(site?.place_id || "");

  const submit = async (event: Event) => {
    event.preventDefault();
    const raw = Object.fromEntries(new FormData(event.currentTarget as HTMLFormElement));
    const payload: Record<string, unknown> = { ...raw, address };
    if (lat != null && lng != null) {
      payload.lat = lat;
      payload.lng = lng;
    }
    if (placeId) payload.place_id = placeId;
    setBusy(true); setError("");
    try {
      await api(site ? "PUT" : "POST", site ? `/api/sites/${site.id}` : `/api/customers/${customerId}/sites`, payload);
      onSaved();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  return <EquipmentDialog title={site ? "Edit site" : "Add site"} onClose={onClose}>
    <form onSubmit={submit}>
      <div class="form-grid">
        <label class="form-group full-width">Site name *<input name="name" defaultValue={site?.name} required maxLength={500} autoFocus /></label>
        <div class="form-group full-width">
          <label>Full address</label>
          <AddressAutocomplete
            name="address"
            value={address}
            coords={{ lat, lng }}
            placeholder="450 Industrial Pkwy, Austin, TX"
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
        <label class="form-group">Contact name<input name="contact_name" defaultValue={site?.contact_name} maxLength={500} /></label>
        <label class="form-group">Contact phone<input name="contact_phone" type="tel" defaultValue={site?.contact_phone} maxLength={500} /></label>
        <label class="form-group">Contact email<input name="contact_email" type="email" defaultValue={site?.contact_email} maxLength={254} /></label>
        <label class="form-group">Timezone<input name="timezone" defaultValue={site?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone} placeholder="Europe/Amsterdam" required maxLength={100} /></label>
        <label class="form-group full-width">Access instructions<textarea name="access_instructions" defaultValue={site?.access_instructions} rows={3} maxLength={5000} /></label>
        <label class="form-group full-width">Safety notes<textarea name="safety_notes" defaultValue={site?.safety_notes} rows={3} maxLength={5000} /></label>
        {error && <p class="equipment-error full-width" role="alert">{error}</p>}
      </div>
      <div class="modal-footer"><button type="button" class="btn" onClick={onClose} disabled={busy}>Cancel</button><button class="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save site"}</button></div>
    </form>
  </EquipmentDialog>;
}

export function AssetForm({ customerId, sites, asset, onSaved, onClose }: { customerId: string; sites: Site[]; asset?: Asset; onSaved: () => void; onClose: () => void }) {
  const { getCoreFieldMeta, getAllowedTags } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [name, setName] = useState(asset?.name || "");
  const [serialNumber, setSerialNumber] = useState(asset?.serial_number || "");
  const [siteId, setSiteId] = useState(asset?.site_id || sites[0]?.id || "");
  const [manufacturer, setManufacturer] = useState(asset?.manufacturer || "");
  const [model, setModel] = useState(asset?.model || "");
  const [status, setStatus] = useState(asset?.status || "in_service");
  const [installationDate, setInstallationDate] = useState(asset?.installation_date || "");
  const [commissioningDate, setCommissioningDate] = useState(asset?.commissioning_date || "");
  const [warrantyStart, setWarrantyStart] = useState(asset?.warranty_start || "");
  const [warrantyEnd, setWarrantyEnd] = useState(asset?.warranty_end || "");
  const [notes, setNotes] = useState(asset?.notes || "");
  const [customFields, setCustomFields] = useState<Record<string, unknown>>(asset?.custom_fields || {});
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [assetTags, setAssetTags] = useState<EntityTagBadge[]>(asset?.tags || []);

  const nameMeta = getCoreFieldMeta("equipment", "name");
  const serialMeta = getCoreFieldMeta("equipment", "serial_number");
  const manufacturerMeta = getCoreFieldMeta("equipment", "manufacturer");
  const modelMeta = getCoreFieldMeta("equipment", "model");
  const statusMeta = getCoreFieldMeta("equipment", "status");
  const installMeta = getCoreFieldMeta("equipment", "installation_date");
  const commissionMeta = getCoreFieldMeta("equipment", "commissioning_date");
  const warrantyStartMeta = getCoreFieldMeta("equipment", "warranty_start");
  const warrantyEndMeta = getCoreFieldMeta("equipment", "warranty_end");
  const notesMeta = getCoreFieldMeta("equipment", "notes");

  const allowedEquipTags = useMemo(() => getAllowedTags("equipment"), [getAllowedTags]);
  const activeTagsForRules = useMemo(() => {
    if (asset) return assetTags;
    return allowedEquipTags.filter((t) => selectedTagIds.includes(t.id));
  }, [asset, assetTags, allowedEquipTags, selectedTagIds]);

  const submit = async (event: Event) => {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      const payload: Record<string, unknown> = {
        site_id: siteId,
        custom_fields: customFields,
      };
      if (!asset || nameMeta.can_edit) payload.name = name;
      if (!asset || serialMeta.can_edit) payload.serial_number = serialNumber;
      if (!asset || manufacturerMeta.can_edit) payload.manufacturer = manufacturer;
      if (!asset || modelMeta.can_edit) payload.model = model;
      if (!asset || statusMeta.can_edit) payload.status = status;
      if (!asset || installMeta.can_edit) payload.installation_date = installationDate;
      if (!asset || commissionMeta.can_edit) payload.commissioning_date = commissioningDate;
      if (!asset || warrantyStartMeta.can_edit) payload.warranty_start = warrantyStart;
      if (!asset || warrantyEndMeta.can_edit) payload.warranty_end = warrantyEnd;
      if (!asset || notesMeta.can_edit) payload.notes = notes;
      if (!asset && selectedTagIds.length > 0) {
        payload.tag_ids = selectedTagIds;
      }
      await api(asset ? "PUT" : "POST", asset ? `/api/assets/${asset.id}` : `/api/customers/${customerId}/assets`, payload);
      onSaved();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  return <EquipmentDialog title={asset ? "Edit equipment" : "Register equipment"} onClose={onClose} busy={busy}>
    <form onSubmit={submit}>
      <div class="form-grid">
        <label class="form-group full-width">
          <span class="field-label-with-lock">
            <span>{nameMeta.label} *</span>
            {!nameMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
          </span>
          <input
            name="name"
            class={!nameMeta.can_edit ? "is-field-locked" : undefined}
            value={name}
            onInput={(e) => setName((e.target as HTMLInputElement).value)}
            required={nameMeta.can_edit}
            disabled={!nameMeta.can_edit}
            maxLength={500}
            autoFocus={nameMeta.can_edit}
            placeholder={nameMeta.placeholder || "Rooftop air conditioner"}
          />
        </label>
        <label class="form-group">
          <span class="field-label-with-lock">
            <span>{serialMeta.label} *</span>
            {!serialMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
          </span>
          <input
            name="serial_number"
            class={!serialMeta.can_edit ? "is-field-locked" : undefined}
            value={serialNumber}
            onInput={(e) => setSerialNumber((e.target as HTMLInputElement).value)}
            required={serialMeta.can_edit}
            disabled={!serialMeta.can_edit}
            maxLength={500}
            placeholder={serialMeta.placeholder}
          />
        </label>
        <label class="form-group">
          Site *
          <select name="site_id" value={siteId} onChange={(e) => setSiteId((e.target as HTMLSelectElement).value)} required>
            {sites.map((site) => <option key={site.id} value={site.id}>{site.name}</option>)}
          </select>
        </label>
        {!manufacturerMeta.is_hidden && (
          <label class="form-group">
            <span class="field-label-with-lock">
              <span>{manufacturerMeta.label}{manufacturerMeta.is_required ? " *" : ""}</span>
              {!manufacturerMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </span>
            <input
              name="manufacturer"
              class={!manufacturerMeta.can_edit ? "is-field-locked" : undefined}
              value={manufacturer}
              required={manufacturerMeta.is_required && manufacturerMeta.can_edit}
              disabled={!manufacturerMeta.can_edit}
              placeholder={manufacturerMeta.placeholder}
              onInput={(e) => setManufacturer((e.target as HTMLInputElement).value)}
              maxLength={500}
            />
          </label>
        )}
        {!modelMeta.is_hidden && (
          <label class="form-group">
            <span class="field-label-with-lock">
              <span>{modelMeta.label}{modelMeta.is_required ? " *" : ""}</span>
              {!modelMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </span>
            <input
              name="model"
              class={!modelMeta.can_edit ? "is-field-locked" : undefined}
              value={model}
              required={modelMeta.is_required && modelMeta.can_edit}
              disabled={!modelMeta.can_edit}
              placeholder={modelMeta.placeholder}
              onInput={(e) => setModel((e.target as HTMLInputElement).value)}
              maxLength={500}
            />
          </label>
        )}
        {!statusMeta.is_hidden && (
          <label class="form-group full-width">
            <span class="field-label-with-lock">
              <span>{statusMeta.label}</span>
              {!statusMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </span>
            <select
              name="status"
              class={!statusMeta.can_edit ? "is-field-locked" : undefined}
              disabled={!statusMeta.can_edit}
              value={status}
              onChange={(e) => setStatus((e.target as HTMLSelectElement).value as Asset["status"])}
            >
              <option value="in_service">In service</option>
              <option value="out_of_service">Out of service</option>
              <option value="retired">Retired</option>
            </select>
          </label>
        )}
        {!installMeta.is_hidden && (
          <label class="form-group">
            <span class="field-label-with-lock">
              <span>{installMeta.label}{installMeta.is_required ? " *" : ""}</span>
              {!installMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </span>
            <input
              name="installation_date"
              type="date"
              class={!installMeta.can_edit ? "is-field-locked" : undefined}
              required={installMeta.is_required && installMeta.can_edit}
              disabled={!installMeta.can_edit}
              value={installationDate}
              onInput={(e) => setInstallationDate((e.target as HTMLInputElement).value)}
            />
          </label>
        )}
        {!commissionMeta.is_hidden && (
          <label class="form-group">
            <span class="field-label-with-lock">
              <span>{commissionMeta.label}{commissionMeta.is_required ? " *" : ""}</span>
              {!commissionMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </span>
            <input
              name="commissioning_date"
              type="date"
              class={!commissionMeta.can_edit ? "is-field-locked" : undefined}
              required={commissionMeta.is_required && commissionMeta.can_edit}
              disabled={!commissionMeta.can_edit}
              value={commissioningDate}
              onInput={(e) => setCommissioningDate((e.target as HTMLInputElement).value)}
            />
          </label>
        )}
        {!warrantyStartMeta.is_hidden && (
          <label class="form-group">
            <span class="field-label-with-lock">
              <span>{warrantyStartMeta.label}{warrantyStartMeta.is_required ? " *" : ""}</span>
              {!warrantyStartMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </span>
            <input
              name="warranty_start"
              type="date"
              class={!warrantyStartMeta.can_edit ? "is-field-locked" : undefined}
              required={warrantyStartMeta.is_required && warrantyStartMeta.can_edit}
              disabled={!warrantyStartMeta.can_edit}
              value={warrantyStart}
              onInput={(e) => setWarrantyStart((e.target as HTMLInputElement).value)}
            />
          </label>
        )}
        {!warrantyEndMeta.is_hidden && (
          <label class="form-group">
            <span class="field-label-with-lock">
              <span>{warrantyEndMeta.label}{warrantyEndMeta.is_required ? " *" : ""}</span>
              {!warrantyEndMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </span>
            <input
              name="warranty_end"
              type="date"
              class={!warrantyEndMeta.can_edit ? "is-field-locked" : undefined}
              required={warrantyEndMeta.is_required && warrantyEndMeta.can_edit}
              disabled={!warrantyEndMeta.can_edit}
              value={warrantyEnd}
              onInput={(e) => setWarrantyEnd((e.target as HTMLInputElement).value)}
            />
          </label>
        )}
        {!notesMeta.is_hidden && (
          <label class="form-group full-width">
            <span class="field-label-with-lock">
              <span>{notesMeta.label}{notesMeta.is_required ? " *" : ""}</span>
              {!notesMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </span>
            <textarea
              name="notes"
              class={!notesMeta.can_edit ? "is-field-locked" : undefined}
              value={notes}
              required={notesMeta.is_required && notesMeta.can_edit}
              disabled={!notesMeta.can_edit}
              placeholder={notesMeta.placeholder}
              onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)}
              rows={3}
              maxLength={5000}
            />
          </label>
        )}
        <div class="form-group full-width">
          {asset ? (
            <EntityTagsPicker
              entityType="equipment"
              entityId={asset.id}
              tags={assetTags}
              onTagsUpdated={setAssetTags}
            />
          ) : (
            <EntityTagsPicker
              entityType="equipment"
              selectedTagIds={selectedTagIds}
              onChangeTagIds={setSelectedTagIds}
            />
          )}
        </div>
        <div class="form-group full-width">
          <DynamicCustomFields
            entityType="equipment"
            values={customFields}
            onChange={setCustomFields}
            coreValues={{
              name,
              serial_number: serialNumber,
              manufacturer,
              model,
              status,
              installation_date: installationDate,
              commissioning_date: commissioningDate,
              warranty_start: warrantyStart,
              warranty_end: warrantyEnd,
              notes,
            }}
            assignedTags={activeTagsForRules}
          />
        </div>
        {asset && <p class="text-muted full-width">Site moves and status changes are kept in the equipment history. Existing job addresses stay unchanged.</p>}
        {error && <p class="equipment-error full-width" role="alert">{error}</p>}
      </div>
      <div class="modal-footer"><button type="button" class="btn" onClick={onClose} disabled={busy}>Cancel</button><button class="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save equipment"}</button></div>
    </form>
  </EquipmentDialog>;
}
