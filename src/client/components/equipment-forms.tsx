import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { api } from "../api";
import { useApp } from "../context";
import { AddressAutocomplete } from "./address-autocomplete";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import type { Asset, EntityTagBadge, Site } from "../types";

export function EquipmentDialog({ title, onClose, children, busy = false }: { title: string; onClose: () => void; children: ComponentChildren; busy?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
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
        name,
        serial_number: serialNumber,
        site_id: siteId,
        manufacturer,
        model,
        status,
        installation_date: installationDate,
        commissioning_date: commissioningDate,
        warranty_start: warrantyStart,
        warranty_end: warrantyEnd,
        notes,
        custom_fields: customFields,
      };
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
          {nameMeta.label} *
          <input
            name="name"
            value={name}
            onInput={(e) => setName((e.target as HTMLInputElement).value)}
            required
            maxLength={500}
            autoFocus
            placeholder={nameMeta.placeholder || "Rooftop air conditioner"}
          />
        </label>
        <label class="form-group">
          {serialMeta.label} *
          <input
            name="serial_number"
            value={serialNumber}
            onInput={(e) => setSerialNumber((e.target as HTMLInputElement).value)}
            required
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
            {manufacturerMeta.label}{manufacturerMeta.is_required ? " *" : ""}
            <input
              name="manufacturer"
              value={manufacturer}
              required={manufacturerMeta.is_required}
              placeholder={manufacturerMeta.placeholder}
              onInput={(e) => setManufacturer((e.target as HTMLInputElement).value)}
              maxLength={500}
            />
          </label>
        )}
        {!modelMeta.is_hidden && (
          <label class="form-group">
            {modelMeta.label}{modelMeta.is_required ? " *" : ""}
            <input
              name="model"
              value={model}
              required={modelMeta.is_required}
              placeholder={modelMeta.placeholder}
              onInput={(e) => setModel((e.target as HTMLInputElement).value)}
              maxLength={500}
            />
          </label>
        )}
        {!statusMeta.is_hidden && (
          <label class="form-group full-width">
            {statusMeta.label}
            <select name="status" value={status} onChange={(e) => setStatus((e.target as HTMLSelectElement).value as Asset["status"])}>
              <option value="in_service">In service</option>
              <option value="out_of_service">Out of service</option>
              <option value="retired">Retired</option>
            </select>
          </label>
        )}
        {!installMeta.is_hidden && (
          <label class="form-group">
            {installMeta.label}{installMeta.is_required ? " *" : ""}
            <input name="installation_date" type="date" required={installMeta.is_required} value={installationDate} onInput={(e) => setInstallationDate((e.target as HTMLInputElement).value)} />
          </label>
        )}
        {!commissionMeta.is_hidden && (
          <label class="form-group">
            {commissionMeta.label}{commissionMeta.is_required ? " *" : ""}
            <input name="commissioning_date" type="date" required={commissionMeta.is_required} value={commissioningDate} onInput={(e) => setCommissioningDate((e.target as HTMLInputElement).value)} />
          </label>
        )}
        {!warrantyStartMeta.is_hidden && (
          <label class="form-group">
            {warrantyStartMeta.label}{warrantyStartMeta.is_required ? " *" : ""}
            <input name="warranty_start" type="date" required={warrantyStartMeta.is_required} value={warrantyStart} onInput={(e) => setWarrantyStart((e.target as HTMLInputElement).value)} />
          </label>
        )}
        {!warrantyEndMeta.is_hidden && (
          <label class="form-group">
            {warrantyEndMeta.label}{warrantyEndMeta.is_required ? " *" : ""}
            <input name="warranty_end" type="date" required={warrantyEndMeta.is_required} value={warrantyEnd} onInput={(e) => setWarrantyEnd((e.target as HTMLInputElement).value)} />
          </label>
        )}
        {!notesMeta.is_hidden && (
          <label class="form-group full-width">
            {notesMeta.label}{notesMeta.is_required ? " *" : ""}
            <textarea
              name="notes"
              value={notes}
              required={notesMeta.is_required}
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
