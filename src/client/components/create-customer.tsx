import { useMemo, useState } from "preact/hooks";
import { useApp } from "../context";
import { X } from "lucide-preact";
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
  const [customFields, setCustomFields] = useState<Record<string, unknown>>({});
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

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
    if (!name.trim()) { setError(`${nameMeta.label} is required`); return; }
    setSubmitting(true);
    try {
      await addCustomer({
        name: name.trim(),
        email,
        phone,
        address,
        city,
        state,
        zip,
        notes,
        lat,
        lng,
        place_id: placeId,
        custom_fields: customFields,
        tag_ids: selectedTagIds,
      } as Record<string, unknown>);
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
              <label>{nameMeta.label} *</label>
              <input
                type="text"
                value={name}
                onInput={(e) => setName((e.target as HTMLInputElement).value)}
                required
                placeholder={nameMeta.placeholder || "John Smith"}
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
                  placeholder={emailMeta.placeholder || "john@example.com"}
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
