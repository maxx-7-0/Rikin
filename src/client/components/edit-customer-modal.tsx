import { useEffect, useState } from "preact/hooks";
import { Lock, X } from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import { AddressAutocomplete } from "./address-autocomplete";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import type { Customer, EntityTagBadge } from "../types";

export function EditCustomerModal({
  customerId,
  initialCustomer,
  onClose,
  onSaved,
}: {
  customerId: string;
  initialCustomer?: Customer | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { updateCustomer, setError, getCoreFieldMeta } = useApp();
  const [loading, setLoading] = useState(!initialCustomer);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  useBackLayer({
    open: true,
    id: "edit-customer-modal",
    disabled: saving,
    onClose,
  });

  const [name, setName] = useState(initialCustomer?.name || "");
  const [email, setEmail] = useState(initialCustomer?.email || "");
  const [phone, setPhone] = useState(initialCustomer?.phone || "");
  const [address, setAddress] = useState(initialCustomer?.address || "");
  const [city, setCity] = useState(initialCustomer?.city || "");
  const [state, setState] = useState(initialCustomer?.state || "");
  const [zip, setZip] = useState(initialCustomer?.zip || "");
  const [lat, setLat] = useState<number | null>(initialCustomer?.lat ?? null);
  const [lng, setLng] = useState<number | null>(initialCustomer?.lng ?? null);
  const [placeId, setPlaceId] = useState(initialCustomer?.place_id || "");
  const [notes, setNotes] = useState(initialCustomer?.notes || "");
  const [emailOptIn, setEmailOptIn] = useState(
    initialCustomer?.email_opt_in === undefined ? true : Boolean(Number(initialCustomer.email_opt_in)),
  );
  const [smsOptIn, setSmsOptIn] = useState(
    initialCustomer?.sms_opt_in === undefined ? true : Boolean(Number(initialCustomer.sms_opt_in)),
  );
  const [customFields, setCustomFields] = useState<Record<string, unknown>>(initialCustomer?.custom_fields || {});
  const [customerTags, setCustomerTags] = useState<EntityTagBadge[]>(initialCustomer?.tags || []);

  const nameMeta = getCoreFieldMeta("customer", "name");
  const emailMeta = getCoreFieldMeta("customer", "email");
  const phoneMeta = getCoreFieldMeta("customer", "phone");
  const addressMeta = getCoreFieldMeta("customer", "address");
  const cityMeta = getCoreFieldMeta("customer", "city");
  const stateMeta = getCoreFieldMeta("customer", "state");
  const zipMeta = getCoreFieldMeta("customer", "zip");
  const notesMeta = getCoreFieldMeta("customer", "notes");

  useEffect(() => {
    if (initialCustomer) return;
    let active = true;
    setLoading(true);
    api<{ customer: Customer }>("GET", `/api/customers/${customerId}`)
      .then((res) => {
        if (!active) return;
        const c = res.customer;
        setName(c.name || "");
        setEmail(c.email || "");
        setPhone(c.phone || "");
        setAddress(c.address || "");
        setCity(c.city || "");
        setState(c.state || "");
        setZip(c.zip || "");
        setLat(c.lat ?? null);
        setLng(c.lng ?? null);
        setPlaceId(c.place_id || "");
        setNotes(c.notes || "");
        setEmailOptIn(c.email_opt_in === undefined ? true : Boolean(Number(c.email_opt_in)));
        setSmsOptIn(c.sms_opt_in === undefined ? true : Boolean(Number(c.sms_opt_in)));
        setCustomFields(c.custom_fields || {});
        setCustomerTags(c.tags || []);
      })
      .catch((err) => {
        if (active) setFormError((err as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [customerId, initialCustomer]);

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (saving || loading) return;
    if (nameMeta.can_edit && !name.trim()) {
      setFormError(`${nameMeta.label} is required.`);
      return;
    }
    setFormError("");
    setSaving(true);
    try {
      const payload: Partial<Customer> & Record<string, unknown> = {
        custom_fields: customFields,
        email_opt_in: emailOptIn ? 1 : 0,
        sms_opt_in: smsOptIn ? 1 : 0,
      };
      if (nameMeta.can_edit) payload.name = name.trim();
      if (emailMeta.can_edit) payload.email = email.trim();
      if (phoneMeta.can_edit) payload.phone = phone.trim();
      if (addressMeta.can_edit) {
        payload.address = address.trim();
        payload.lat = lat;
        payload.lng = lng;
        payload.place_id = placeId;
      }
      if (cityMeta.can_edit) payload.city = city.trim();
      if (stateMeta.can_edit) payload.state = state.trim();
      if (zipMeta.can_edit) payload.zip = zip.trim();
      if (notesMeta.can_edit) payload.notes = notes.trim();

      await updateCustomer(customerId, payload);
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
    <div class="modal-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label="Edit Customer">
      <div class="modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>Edit customer</h2>
          <button type="button" class="btn-icon" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        {loading ? (
          <div style={{ padding: "24px", textAlign: "center" }} class="text-muted">
            Loading customer details...
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)}>
            <div class="form-grid">
              <div class={`form-group full-width${!nameMeta.can_edit ? " is-field-locked" : ""}`}>
                <label class="field-label-with-lock">
                  <span>{nameMeta.label} *</span>
                  {!nameMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="text"
                  required={nameMeta.can_edit}
                  disabled={!nameMeta.can_edit}
                  value={name}
                  onInput={(e) => setName((e.target as HTMLInputElement).value)}
                  placeholder={nameMeta.placeholder || "Customer or company name"}
                />
              </div>
              {!emailMeta.is_hidden && (
                <div class={`form-group${!emailMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label class="field-label-with-lock">
                    <span>{emailMeta.label}{emailMeta.is_required ? " *" : ""}</span>
                    {!emailMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <input
                    type="email"
                    disabled={!emailMeta.can_edit}
                    required={emailMeta.is_required && emailMeta.can_edit}
                    value={email}
                    onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
                    placeholder={emailMeta.placeholder || "billing@example.com"}
                  />
                </div>
              )}
              {!phoneMeta.is_hidden && (
                <div class={`form-group${!phoneMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label class="field-label-with-lock">
                    <span>{phoneMeta.label}{phoneMeta.is_required ? " *" : ""}</span>
                    {!phoneMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <input
                    type="tel"
                    disabled={!phoneMeta.can_edit}
                    required={phoneMeta.is_required && phoneMeta.can_edit}
                    value={phone}
                    onInput={(e) => setPhone((e.target as HTMLInputElement).value)}
                    placeholder={phoneMeta.placeholder || "(555) 123-4567"}
                  />
                </div>
              )}
              {!addressMeta.is_hidden && (
                <div class={`form-group full-width${!addressMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label class="field-label-with-lock">
                    <span>{addressMeta.label}{addressMeta.is_required ? " *" : ""}</span>
                    {!addressMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <AddressAutocomplete
                    value={address}
                    disabled={!addressMeta.can_edit}
                    coords={{ lat, lng }}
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
                <div class={`form-group${!cityMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label class="field-label-with-lock">
                    <span>{cityMeta.label}{cityMeta.is_required ? " *" : ""}</span>
                    {!cityMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <input type="text" disabled={!cityMeta.can_edit} required={cityMeta.is_required && cityMeta.can_edit} placeholder={cityMeta.placeholder} value={city} onInput={(e) => setCity((e.target as HTMLInputElement).value)} />
                </div>
              )}
              {!stateMeta.is_hidden && (
                <div class={`form-group${!stateMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label class="field-label-with-lock">
                    <span>{stateMeta.label}{stateMeta.is_required ? " *" : ""}</span>
                    {!stateMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <input type="text" disabled={!stateMeta.can_edit} required={stateMeta.is_required && stateMeta.can_edit} placeholder={stateMeta.placeholder} value={state} onInput={(e) => setState((e.target as HTMLInputElement).value)} />
                </div>
              )}
              {!zipMeta.is_hidden && (
                <div class={`form-group${!zipMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label class="field-label-with-lock">
                    <span>{zipMeta.label}{zipMeta.is_required ? " *" : ""}</span>
                    {!zipMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <input type="text" disabled={!zipMeta.can_edit} required={zipMeta.is_required && zipMeta.can_edit} placeholder={zipMeta.placeholder} value={zip} onInput={(e) => setZip((e.target as HTMLInputElement).value)} />
                </div>
              )}
              {!notesMeta.is_hidden && (
                <div class={`form-group full-width${!notesMeta.can_edit ? " is-field-locked" : ""}`}>
                  <label class="field-label-with-lock">
                    <span>{notesMeta.label}{notesMeta.is_required ? " *" : ""}</span>
                    {!notesMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <textarea rows={3} disabled={!notesMeta.can_edit} required={notesMeta.is_required && notesMeta.can_edit} placeholder={notesMeta.placeholder} value={notes} onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)} />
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
                  entityId={customerId}
                  tags={customerTags}
                  onTagsUpdated={setCustomerTags}
                />
              </div>
              <div class="form-group full-width">
                <DynamicCustomFields
                  entityType="customer"
                  values={customFields}
                  onChange={setCustomFields}
                  coreValues={{ name, email, phone, address, city, state, zip, notes }}
                  assignedTags={customerTags}
                />
              </div>
              {formError && <p class="equipment-error full-width" role="alert">{formError}</p>}
            </div>
            <div class="modal-footer">
              <button type="button" class="btn" onClick={onClose} disabled={saving}>Cancel</button>
              <button type="submit" class="btn btn-primary" disabled={saving}>
                {saving ? "Saving..." : "Save Customer"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

