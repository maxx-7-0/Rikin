import { useMemo, useState } from "preact/hooks";
import { useApp } from "../context";
import { Lock, X } from "lucide-preact";
import { useBackLayer } from "../hooks/use-back-layer";
import { AddressAutocomplete } from "./address-autocomplete";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";

export function CreateCustomer({ onClose }: { onClose: () => void }) {
  const { addCustomer, setError, getCoreFieldMeta, getAllowedTags } = useApp();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [zip, setZip] = useState("");
  const [lat, setLat] = useState<number | null>(null);
  const [lng, setLng] = useState<number | null>(null);
  const [placeId, setPlaceId] = useState("");
  const [notes, setNotes] = useState("");
  const [emailOptIn, setEmailOptIn] = useState(true);
  const [smsOptIn, setSmsOptIn] = useState(true);
  const [customFields, setCustomFields] = useState<Record<string, unknown>>({});
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useBackLayer({
    open: true,
    id: "create-customer-modal",
    disabled: submitting,
    onClose,
  });

  const nameMeta = getCoreFieldMeta("customer", "name");
  const emailMeta = getCoreFieldMeta("customer", "email");
  const phoneMeta = getCoreFieldMeta("customer", "phone");
  const addressMeta = getCoreFieldMeta("customer", "address");
  const cityMeta = getCoreFieldMeta("customer", "city");
  const stateMeta = getCoreFieldMeta("customer", "state");
  const zipMeta = getCoreFieldMeta("customer", "zip");
  const notesMeta = getCoreFieldMeta("customer", "notes");

  const allowedCustomerTags = useMemo(() => getAllowedTags("customer"), [getAllowedTags]);
  const selectedTagBadges = useMemo(
    () => allowedCustomerTags.filter((t) => selectedTagIds.includes(t.id)),
    [allowedCustomerTags, selectedTagIds],
  );

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (nameMeta.can_edit && !name.trim()) { setError(`${nameMeta.label} is required`); return; }
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        custom_fields: customFields,
        tag_ids: selectedTagIds,
        email_opt_in: emailOptIn ? 1 : 0,
        sms_opt_in: smsOptIn ? 1 : 0,
      };
      if (nameMeta.can_edit) payload.name = name.trim();
      if (emailMeta.can_edit) payload.email = email;
      if (phoneMeta.can_edit) payload.phone = phone;
      if (addressMeta.can_edit) {
        payload.address = address;
        payload.lat = lat;
        payload.lng = lng;
        payload.place_id = placeId;
      }
      if (cityMeta.can_edit) payload.city = city;
      if (stateMeta.can_edit) payload.state = state;
      if (zipMeta.can_edit) payload.zip = zip;
      if (notesMeta.can_edit) payload.notes = notes;
      await addCustomer(payload);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>New customer</h2>
          <button class="btn-icon" onClick={onClose}><X size={18} /></button>
        </div>
        <form onSubmit={handleSubmit}>
          <div class="form-grid">
            <div class="form-group full-width">
              <label class="field-label-with-lock">
                <span>{nameMeta.label} *</span>
                {!nameMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
              </label>
              <input
                type="text"
                class={!nameMeta.can_edit ? "is-field-locked" : undefined}
                value={name}
                onInput={(e) => setName((e.target as HTMLInputElement).value)}
                required={nameMeta.can_edit}
                disabled={!nameMeta.can_edit}
                placeholder={nameMeta.placeholder || "John Smith"}
              />
            </div>
            {!emailMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{emailMeta.label}{emailMeta.is_required ? " *" : ""}</span>
                  {!emailMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="email"
                  class={!emailMeta.can_edit ? "is-field-locked" : undefined}
                  required={emailMeta.is_required && emailMeta.can_edit}
                  disabled={!emailMeta.can_edit}
                  value={email}
                  onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
                  placeholder={emailMeta.placeholder || "john@example.com"}
                />
              </div>
            )}
            {!phoneMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{phoneMeta.label}{phoneMeta.is_required ? " *" : ""}</span>
                  {!phoneMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="tel"
                  class={!phoneMeta.can_edit ? "is-field-locked" : undefined}
                  required={phoneMeta.is_required && phoneMeta.can_edit}
                  disabled={!phoneMeta.can_edit}
                  value={phone}
                  onInput={(e) => setPhone((e.target as HTMLInputElement).value)}
                  placeholder={phoneMeta.placeholder || "(555) 123-4567"}
                />
              </div>
            )}
            {!addressMeta.is_hidden && (
              <div class="form-group full-width">
                <label class="field-label-with-lock">
                  <span>{addressMeta.label}{addressMeta.is_required ? " *" : ""}</span>
                  {!addressMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <AddressAutocomplete
                  value={address}
                  coords={{ lat, lng }}
                  disabled={!addressMeta.can_edit}
                  placeholder={addressMeta.placeholder || "123 Main St"}
                  onChange={(val) => {
                    setAddress(val);
                    setLat(null);
                    setLng(null);
                    setPlaceId("");
                  }}
                  onSelect={(res) => {
                    setAddress(res.street || res.address);
                    if (res.city && cityMeta.can_edit) setCity(res.city);
                    if (res.state && stateMeta.can_edit) setState(res.state);
                    if (res.zip && zipMeta.can_edit) setZip(res.zip);
                    setLat(res.lat);
                    setLng(res.lng);
                    setPlaceId(res.place_id);
                  }}
                />
              </div>
            )}
            {!cityMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{cityMeta.label}{cityMeta.is_required ? " *" : ""}</span>
                  {!cityMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="text"
                  class={!cityMeta.can_edit ? "is-field-locked" : undefined}
                  required={cityMeta.is_required && cityMeta.can_edit}
                  disabled={!cityMeta.can_edit}
                  placeholder={cityMeta.placeholder}
                  value={city}
                  onInput={(e) => setCity((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
            {!stateMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{stateMeta.label}{stateMeta.is_required ? " *" : ""}</span>
                  {!stateMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="text"
                  class={!stateMeta.can_edit ? "is-field-locked" : undefined}
                  required={stateMeta.is_required && stateMeta.can_edit}
                  disabled={!stateMeta.can_edit}
                  placeholder={stateMeta.placeholder}
                  value={state}
                  onInput={(e) => setState((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
            {!zipMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{zipMeta.label}{zipMeta.is_required ? " *" : ""}</span>
                  {!zipMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="text"
                  class={!zipMeta.can_edit ? "is-field-locked" : undefined}
                  required={zipMeta.is_required && zipMeta.can_edit}
                  disabled={!zipMeta.can_edit}
                  placeholder={zipMeta.placeholder}
                  value={zip}
                  onInput={(e) => setZip((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
            {!notesMeta.is_hidden && (
              <div class="form-group full-width">
                <label class="field-label-with-lock">
                  <span>{notesMeta.label}{notesMeta.is_required ? " *" : ""}</span>
                  {!notesMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <textarea
                  rows={3}
                  class={!notesMeta.can_edit ? "is-field-locked" : undefined}
                  required={notesMeta.is_required && notesMeta.can_edit}
                  disabled={!notesMeta.can_edit}
                  placeholder={notesMeta.placeholder}
                  value={notes}
                  onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)}
                />
              </div>
            )}
            <div class="form-group full-width">
              <label>Notification Preferences</label>
              <div class="customer-optin-row">
                <label class="customer-optin-toggle">
                  <input
                    type="checkbox"
                    checked={emailOptIn}
                    onChange={(e) => setEmailOptIn((e.target as HTMLInputElement).checked)}
                  />
                  <span>Email Notifications</span>
                </label>
                <label class="customer-optin-toggle">
                  <input
                    type="checkbox"
                    checked={smsOptIn}
                    onChange={(e) => setSmsOptIn((e.target as HTMLInputElement).checked)}
                  />
                  <span>SMS Notifications</span>
                </label>
              </div>
            </div>
            <div class="form-group full-width">
              <EntityTagsPicker
                entityType="customer"
                selectedTagIds={selectedTagIds}
                onChangeTagIds={setSelectedTagIds}
              />
            </div>
            <div class="form-group full-width">
              <DynamicCustomFields
                entityType="customer"
                values={customFields}
                onChange={setCustomFields}
                coreValues={{ name, email, phone, address, city, state, zip, notes }}
                assignedTags={selectedTagBadges}
              />
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn" onClick={onClose}>Cancel</button>
            <button type="submit" class="btn btn-primary" disabled={submitting}>
              {submitting ? "Creating..." : "Create Customer"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
