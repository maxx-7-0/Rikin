import { useEffect, useState } from "preact/hooks";
import { X } from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { AddressAutocomplete } from "./address-autocomplete";
import type { Customer } from "../types";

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
  const { updateCustomer, setError } = useApp();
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
      setFormError("Customer name is required.");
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
                <label>Name *</label>
                <input
                  type="text"
                  required
                  value={name}
                  onInput={(e) => setName((e.target as HTMLInputElement).value)}
                  placeholder="Customer or company name"
                />
              </div>
              <div class="form-group">
                <label>Email</label>
                <input
                  type="email"
                  value={email}
                  onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
                  placeholder="billing@example.com"
                />
              </div>
              <div class="form-group">
                <label>Phone</label>
                <input
                  type="tel"
                  value={phone}
                  onInput={(e) => setPhone((e.target as HTMLInputElement).value)}
                  placeholder="(555) 123-4567"
                />
              </div>
              <div class="form-group full-width">
                <label>Address</label>
                <AddressAutocomplete
                  value={address}
                  coords={{ lat, lng }}
                  placeholder="123 Main St"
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
              <div class="form-group">
                <label>City</label>
                <input type="text" value={city} onInput={(e) => setCity((e.target as HTMLInputElement).value)} />
              </div>
              <div class="form-group">
                <label>State</label>
                <input type="text" value={state} onInput={(e) => setState((e.target as HTMLInputElement).value)} />
              </div>
              <div class="form-group">
                <label>ZIP</label>
                <input type="text" value={zip} onInput={(e) => setZip((e.target as HTMLInputElement).value)} />
              </div>
              <div class="form-group full-width">
                <label>Notes</label>
                <textarea rows={3} value={notes} onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)} />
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
