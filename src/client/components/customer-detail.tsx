import { useState } from "preact/hooks";
import { useApp } from "../context";
import { CustomerEquipment } from "./customer-equipment";
import { AddressAutocomplete } from "./address-autocomplete";
import { StatusBadge } from "./status-badge";
import { api } from "../api";
import { ArrowLeft, Copy, Edit3, ExternalLink, Link2, Save, Trash2, X } from "lucide-preact";

export function CustomerDetail() {
  const { selectedCustomer: customer, selectedCustomerJobs: jobs, navigate, updateCustomer, deleteCustomer, setError } = useApp();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [portalPath, setPortalPath] = useState<string | null>(null);
  const [copiedPortal, setCopiedPortal] = useState(false);
  const [form, setForm] = useState({
    name: "",
    email: "",
    phone: "",
    address: "",
    city: "",
    state: "",
    zip: "",
    notes: "",
    lat: null as number | null,
    lng: null as number | null,
    place_id: "",
  });

  if (!customer) return null;

  const handlePortalLink = async () => {
    try {
      const res = await api<{ portal_url: string }>("POST", "/api/portal/tokens", { customer_id: customer.id });
      setPortalPath(res.portal_url);
      setCopiedPortal(false);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const startEdit = () => {
    setForm({
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
      address: customer.address,
      city: customer.city,
      state: customer.state,
      zip: customer.zip,
      notes: customer.notes,
      lat: customer.lat ?? null,
      lng: customer.lng ?? null,
      place_id: customer.place_id || "",
    });
    setEditing(true);
  };

  const saveEdit = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await updateCustomer(customer.id, form);
      setEditing(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="page">
      <div class="page-header">
        <button class="btn btn-back" onClick={() => navigate("/customers")}>
          <ArrowLeft size={16} /> Back
        </button>
        <div class="page-header-right">
          {editing ? (
            <>
              <button class="btn" disabled={saving} onClick={() => setEditing(false)}><X size={14} /> Cancel</button>
              <button class="btn btn-primary" disabled={saving} onClick={() => void saveEdit()}><Save size={14} /> {saving ? "Saving..." : "Save Customer"}</button>
            </>
          ) : (
            <>
              <button class="btn" onClick={() => void handlePortalLink()}><Link2 size={14} /> Customer Portal</button>
              <button class="btn btn-primary" onClick={startEdit}><Edit3 size={14} /> Edit Customer</button>
              <button class="btn btn-danger" onClick={() => deleteCustomer(customer.id).catch((err) => setError(err.message))}><Trash2 size={14} /> Delete</button>
            </>
          )}
        </div>
      </div>

      {portalPath && (
        <div class="portal-share-bar" role="status">
          <Link2 size={15} />
          <span>Customer Portal Link:</span>
          <code>{window.location.origin}{portalPath}</code>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              navigator.clipboard?.writeText(`${window.location.origin}${portalPath}`).catch(() => {});
              setCopiedPortal(true);
            }}
          >
            <Copy size={13} /> {copiedPortal ? "Copied" : "Copy"}
          </button>
          <button type="button" class="btn btn-sm btn-primary" onClick={() => navigate(portalPath)}>
            <ExternalLink size={13} /> Preview Portal
          </button>
        </div>
      )}

      <div class="detail-layout">
        <div class="detail-main">
          {editing ? (
            <div class="form-grid">
              <div class="form-group full-width">
                <label>Name</label>
                <input type="text" value={form.name} onInput={(e) => setForm({ ...form, name: (e.target as HTMLInputElement).value })} />
              </div>
              <div class="form-group">
                <label>Email</label>
                <input type="email" value={form.email} onInput={(e) => setForm({ ...form, email: (e.target as HTMLInputElement).value })} />
              </div>
              <div class="form-group">
                <label>Phone</label>
                <input type="tel" value={form.phone} onInput={(e) => setForm({ ...form, phone: (e.target as HTMLInputElement).value })} />
              </div>
              <div class="form-group full-width">
                <label>Address</label>
                <AddressAutocomplete
                  value={form.address}
                  coords={{ lat: form.lat, lng: form.lng }}
                  placeholder="123 Main St"
                  onChange={(val) => setForm({ ...form, address: val, lat: null, lng: null, place_id: "" })}
                  onSelect={(res) => setForm({
                    ...form,
                    address: res.street || res.address,
                    city: res.city || form.city,
                    state: res.state || form.state,
                    zip: res.zip || form.zip,
                    lat: res.lat,
                    lng: res.lng,
                    place_id: res.place_id,
                  })}
                />
              </div>
              <div class="form-group">
                <label>City</label>
                <input type="text" value={form.city} onInput={(e) => setForm({ ...form, city: (e.target as HTMLInputElement).value })} />
              </div>
              <div class="form-group">
                <label>State</label>
                <input type="text" value={form.state} onInput={(e) => setForm({ ...form, state: (e.target as HTMLInputElement).value })} />
              </div>
              <div class="form-group">
                <label>ZIP</label>
                <input type="text" value={form.zip} onInput={(e) => setForm({ ...form, zip: (e.target as HTMLInputElement).value })} />
              </div>
              <div class="form-group full-width">
                <label>Notes</label>
                <textarea rows={3} value={form.notes} onInput={(e) => setForm({ ...form, notes: (e.target as HTMLTextAreaElement).value })} />
              </div>
            </div>
          ) : (
            <>
              <h2 class="detail-customer-name">{customer.name}</h2>
              <div class="detail-meta-grid">
                <div class="detail-meta-item">
                  <span class="detail-meta-label">Phone</span>
                  <span>{customer.phone || "—"}</span>
                </div>
                <div class="detail-meta-item">
                  <span class="detail-meta-label">Email</span>
                  <span>{customer.email || "—"}</span>
                </div>
                <div class="detail-meta-item">
                  <span class="detail-meta-label">Address</span>
                  <span>{[customer.address, customer.city, customer.state, customer.zip].filter(Boolean).join(", ") || "—"}</span>
                </div>
              </div>
              {customer.notes && (
                <div class="detail-section">
                  <h3>Notes</h3>
                  <p class="detail-notes">{customer.notes}</p>
                </div>
              )}
            </>
          )}

          <CustomerEquipment key={customer.id} customerId={customer.id} />

          <div class="detail-section">
            <h3>Service History ({jobs.length})</h3>
            {jobs.length === 0 ? (
              <p class="text-muted">No jobs yet</p>
            ) : (
              <div class="table-scroll">
                <table class="table">
                  <thead>
                    <tr><th>ID</th><th>Date</th><th>Service</th><th>Technician</th><th>Status</th><th>Price</th></tr>
                  </thead>
                  <tbody>
                    {jobs.map((j) => (
                      <tr key={j.id} class="table-row clickable" onClick={() => navigate(`/jobs/${j.id}`)}>
                        <td><span class="identifier">{j.identifier}</span></td>
                        <td>{j.scheduled_date}</td>
                        <td>{j.service_type_name || "—"}</td>
                        <td>{j.technician_name || "Unassigned"}</td>
                        <td><StatusBadge status={j.status} /></td>
                        <td class="text-right">${j.price.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
