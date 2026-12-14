import { useEffect, useState } from "preact/hooks";
import { X } from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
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
    if (!name.trim()) {
      setFormError(`${nameMeta.label} is required.`);
      return;
    }
    setFormError("");
    setSaving(true);
    try {
      await updateCustomer(customerId, {
        name: name.trim(),
        email: email.trim(),
        phone: phone.trim(),
        address: address.trim(),
        city: city.trim(),
        state: state.trim(),
        zip: zip.trim(),
        notes: notes.trim(),
        lat,
        lng,
        place_id: placeId,
        custom_fields: customFields,
      });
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
              <div class="form-group full-width">
                <label>{nameMeta.label} *</label>
                <input
                  type="text"
                  required
                  value={name}
                  onInput={(e) => setName((e.target as HTMLInputElement).value)}
                  placeholder={nameMeta.placeholder || "Customer or company name"}
                />
              </div>
              {!emailMeta.is_hidden && (
                <div class="form-group">
                  <label>{emailMeta.label}{emailMeta.is_required ? " *" : ""}</label>
                  <input
                    type="email"
                    required={emailMeta.is_required}
                    value={email}
                    onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
                    placeholder={emailMeta.placeholder || "billing@example.com"}
                  />
                </div>
              )}
              {!phoneMeta.is_hidden && (
                <div class="form-group">
                  <label>{phoneMeta.label}{phoneMeta.is_required ? " *" : ""}</label>
                  <input
                    type="tel"
                    required={phoneMeta.is_required}
                    value={phone}
                    onInput={(e) => setPhone((e.target as HTMLInputElement).value)}
                    placeholder={phoneMeta.placeholder || "(555) 123-4567"}
                  />
                </div>
              )}
              {!addressMeta.is_hidden && (
                <div class="form-group full-width">
                  <label>{addressMeta.label}{addressMeta.is_required ? " *" : ""}</label>
                  <AddressAutocomplete
                    value={address}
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
                      if (res.city) setCity(res.city);
                      if (res.state) setState(res.state);
                      if (res.zip) setZip(res.zip);
                      setLat(res.lat);
                      setLng(res.lng);
                      setPlaceId(res.place_id);
                    }}
                  />
                </div>
              )}
              {!cityMeta.is_hidden && (
                <div class="form-group">
                  <label>{cityMeta.label}{cityMeta.is_required ? " *" : ""}</label>
                  <input type="text" required={cityMeta.is_required} placeholder={cityMeta.placeholder} value={city} onInput={(e) => setCity((e.target as HTMLInputElement).value)} />
                </div>
              )}
              {!stateMeta.is_hidden && (
                <div class="form-group">
                  <label>{stateMeta.label}{stateMeta.is_required ? " *" : ""}</label>
                  <input type="text" required={stateMeta.is_required} placeholder={stateMeta.placeholder} value={state} onInput={(e) => setState((e.target as HTMLInputElement).value)} />
                </div>
              )}
              {!zipMeta.is_hidden && (
                <div class="form-group">
                  <label>{zipMeta.label}{zipMeta.is_required ? " *" : ""}</label>
                  <input type="text" required={zipMeta.is_required} placeholder={zipMeta.placeholder} value={zip} onInput={(e) => setZip((e.target as HTMLInputElement).value)} />
                </div>
              )}
              {!notesMeta.is_hidden && (
                <div class="form-group full-width">
                  <label>{notesMeta.label}{notesMeta.is_required ? " *" : ""}</label>
                  <textarea rows={3} required={notesMeta.is_required} placeholder={notesMeta.placeholder} value={notes} onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)} />
                </div>
              )}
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
