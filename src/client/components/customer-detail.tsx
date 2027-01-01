import { useEffect, useRef, useState } from "preact/hooks";
import { useApp } from "../context";
import { CustomerEquipment } from "./customer-equipment";
import { AddressAutocomplete } from "./address-autocomplete";
import { StatusBadge } from "./status-badge";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import { PortalModal } from "./portal-modal";
import { api } from "../api";
import { useBackHandler } from "../hooks/use-back-layer";
import { ArrowLeft, Copy, Edit3, ExternalLink, Link2, Plus, Receipt, Save, Trash2, X } from "lucide-preact";
import type { CustomerCreditRecord } from "../types";

export function CustomerDetail() {
  const {
    selectedCustomer: customer,
    selectedCustomerJobs: jobs,
    workspace,
    authStatus,
    navigate,
    updateCustomer,
    deleteCustomer,
    setError,
    getCoreFieldMeta,
    hasPermission,
  } = useApp();
  const canDeleteCustomer = hasPermission("action.jobs.delete");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deletingCustomer, setDeletingCustomer] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteInFlightRef = useRef(false);
  const [portalPath, setPortalPath] = useState<string | null>(null);
  const [copiedPortal, setCopiedPortal] = useState(false);
  const [credits, setCredits] = useState<CustomerCreditRecord[]>([]);
  const [totalCreditCents, setTotalCreditCents] = useState(0);
  const [showIssueCreditModal, setShowIssueCreditModal] = useState(false);
  const [creditAmountInput, setCreditAmountInput] = useState("");
  const [creditReasonInput, setCreditReasonInput] = useState("");
  const [issuingCredit, setIssuingCredit] = useState(false);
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
    email_opt_in: 1,
    sms_opt_in: 1,
    custom_fields: {} as Record<string, unknown>,
  });

  useBackHandler(true, () => {
    navigate("/customers");
    return true;
  });

  const loadCredits = async (customerId: string) => {
    try {
      const res = await api<{ credits: CustomerCreditRecord[]; total_remaining_cents: number }>(
        "GET",
        `/api/customers/${customerId}/credits`,
      );
      setCredits(res.credits || []);
      setTotalCreditCents(Number(res.total_remaining_cents || 0));
    } catch {
      setCredits([]);
      setTotalCreditCents(0);
    }
  };

  useEffect(() => {
    if (!customer?.id) return;
    void loadCredits(customer.id);
  }, [customer?.id]);

  if (!customer) return null;

  const cur = workspace.currency_symbol || "$";
  const canIssueCredit =
    !authStatus.rbacEnabled ||
    authStatus.user?.isSystemAdmin ||
    authStatus.user?.role === "admin" ||
    authStatus.user?.role === "dispatcher";

  const handleIssueCredit = async (e: Event) => {
    e.preventDefault();
    const amountCents = Math.round((parseFloat(creditAmountInput) || 0) * 100);
    if (amountCents <= 0 || creditReasonInput.trim().length < 3) {
      setError("Enter a valid credit amount and reason (at least 3 characters).");
      return;
    }
    setIssuingCredit(true);
    try {
      await api("POST", `/api/customers/${customer.id}/credits`, {
        amount_cents: amountCents,
        reason: creditReasonInput.trim(),
      });
      setCreditAmountInput("");
      setCreditReasonInput("");
      setShowIssueCreditModal(false);
      await loadCredits(customer.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setIssuingCredit(false);
    }
  };

  const nameMeta = getCoreFieldMeta("customer", "name");
  const emailMeta = getCoreFieldMeta("customer", "email");
  const phoneMeta = getCoreFieldMeta("customer", "phone");
  const addressMeta = getCoreFieldMeta("customer", "address");
  const cityMeta = getCoreFieldMeta("customer", "city");
  const stateMeta = getCoreFieldMeta("customer", "state");
  const zipMeta = getCoreFieldMeta("customer", "zip");
  const notesMeta = getCoreFieldMeta("customer", "notes");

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
      email_opt_in: customer.email_opt_in === undefined ? 1 : (Number(customer.email_opt_in) ? 1 : 0),
      sms_opt_in: customer.sms_opt_in === undefined ? 1 : (Number(customer.sms_opt_in) ? 1 : 0),
      custom_fields: { ...(customer.custom_fields || {}) },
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

  const handleConfirmDeleteCustomer = async () => {
    if (deleteInFlightRef.current || !customer) return;
    deleteInFlightRef.current = true;
    setDeletingCustomer(true);
    setDeleteError(null);
    try {
      await deleteCustomer(customer.id);
      setShowDeleteConfirm(false);
    } catch (err) {
      const msg = (err as Error).message || "Could not delete customer.";
      setDeleteError(msg);
      setError(msg);
    } finally {
      deleteInFlightRef.current = false;
      setDeletingCustomer(false);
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
              {canDeleteCustomer && (
                <button
                  type="button"
                  class="btn btn-danger"
                  disabled={deletingCustomer}
                  onClick={() => {
                    setDeleteError(null);
                    setShowDeleteConfirm(true);
                  }}
                >
                  <Trash2 size={14} /> Delete
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <PortalModal
        open={showDeleteConfirm}
        onClose={() => {
          if (!deletingCustomer) {
            setShowDeleteConfirm(false);
            setDeleteError(null);
          }
        }}
        title="Delete Customer"
        size="sm"
        busy={deletingCustomer}
        error={deleteError}
        testId="delete-customer-modal"
        footer={
          <>
            <button
              type="button"
              class="btn"
              disabled={deletingCustomer}
              onClick={() => {
                setShowDeleteConfirm(false);
                setDeleteError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              class="btn btn-danger"
              disabled={deletingCustomer}
              onClick={() => void handleConfirmDeleteCustomer()}
            >
              <Trash2 size={14} /> {deletingCustomer ? "Deleting..." : "Delete Customer"}
            </button>
          </>
        }
      >
        <p style={{ margin: 0 }}>
          Permanently delete <strong>{customer.name}</strong>? This action cannot be undone. Customers with existing
          sites or equipment cannot be deleted until those records are removed.
        </p>
      </PortalModal>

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
                <label>{nameMeta.label} *</label>
                <input type="text" value={form.name} placeholder={nameMeta.placeholder} onInput={(e) => setForm({ ...form, name: (e.target as HTMLInputElement).value })} />
              </div>
              {!emailMeta.is_hidden && (
                <div class="form-group">
                  <label>{emailMeta.label}{emailMeta.is_required ? " *" : ""}</label>
                  <input type="email" value={form.email} placeholder={emailMeta.placeholder} onInput={(e) => setForm({ ...form, email: (e.target as HTMLInputElement).value })} />
                </div>
              )}
              {!phoneMeta.is_hidden && (
                <div class="form-group">
                  <label>{phoneMeta.label}{phoneMeta.is_required ? " *" : ""}</label>
                  <input type="tel" value={form.phone} placeholder={phoneMeta.placeholder} onInput={(e) => setForm({ ...form, phone: (e.target as HTMLInputElement).value })} />
                </div>
              )}
              {!addressMeta.is_hidden && (
                <div class="form-group full-width">
                  <label>{addressMeta.label}{addressMeta.is_required ? " *" : ""}</label>
                  <AddressAutocomplete
                    value={form.address}
                    coords={{ lat: form.lat, lng: form.lng }}
                    placeholder={addressMeta.placeholder || "123 Main St"}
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
              )}
              {!cityMeta.is_hidden && (
                <div class="form-group">
                  <label>{cityMeta.label}{cityMeta.is_required ? " *" : ""}</label>
                  <input type="text" value={form.city} placeholder={cityMeta.placeholder} onInput={(e) => setForm({ ...form, city: (e.target as HTMLInputElement).value })} />
                </div>
              )}
              {!stateMeta.is_hidden && (
                <div class="form-group">
                  <label>{stateMeta.label}{stateMeta.is_required ? " *" : ""}</label>
                  <input type="text" value={form.state} placeholder={stateMeta.placeholder} onInput={(e) => setForm({ ...form, state: (e.target as HTMLInputElement).value })} />
                </div>
              )}
              {!zipMeta.is_hidden && (
                <div class="form-group">
                  <label>{zipMeta.label}{zipMeta.is_required ? " *" : ""}</label>
                  <input type="text" value={form.zip} placeholder={zipMeta.placeholder} onInput={(e) => setForm({ ...form, zip: (e.target as HTMLInputElement).value })} />
                </div>
              )}
              {!notesMeta.is_hidden && (
                <div class="form-group full-width">
                  <label>{notesMeta.label}{notesMeta.is_required ? " *" : ""}</label>
                  <textarea rows={3} value={form.notes} placeholder={notesMeta.placeholder} onInput={(e) => setForm({ ...form, notes: (e.target as HTMLTextAreaElement).value })} />
                </div>
              )}
              <div class="form-group full-width">
                <label>Notification Preferences</label>
                <div class="customer-optin-row">
                  <label class="customer-optin-toggle">
                    <input
                      type="checkbox"
                      checked={Boolean(form.email_opt_in)}
                      onChange={(e) =>
                        setForm({ ...form, email_opt_in: (e.target as HTMLInputElement).checked ? 1 : 0 })
                      }
                    />
                    <span>Email Notifications</span>
                  </label>
                  <label class="customer-optin-toggle">
                    <input
                      type="checkbox"
                      checked={Boolean(form.sms_opt_in)}
                      onChange={(e) =>
                        setForm({ ...form, sms_opt_in: (e.target as HTMLInputElement).checked ? 1 : 0 })
                      }
                    />
                    <span>SMS Notifications</span>
                  </label>
                </div>
              </div>
              <div class="form-group full-width">
                <EntityTagsPicker
                  entityType="customer"
                  entityId={customer.id}
                  tags={customer.tags}
                />
              </div>
              <div class="form-group full-width">
                <DynamicCustomFields
                  entityType="customer"
                  values={form.custom_fields}
                  onChange={(next) => setForm((prev) => ({ ...prev, custom_fields: next }))}
                  coreValues={form as unknown as Record<string, unknown>}
                  assignedTags={customer.tags || []}
                />
              </div>
            </div>
          ) : (
            <>
              <h2 class="detail-customer-name">{customer.name}</h2>
              <div style={{ marginBottom: "10px" }}>
                <EntityTagsPicker
                  entityType="customer"
                  entityId={customer.id}
                  tags={customer.tags}
                  label={null}
                  compact
                />
              </div>
              <div class="detail-meta-grid">
                {!phoneMeta.is_hidden && (
                  <div class="detail-meta-item">
                    <span class="detail-meta-label">{phoneMeta.label}</span>
                    <span>{customer.phone || "—"}</span>
                  </div>
                )}
                {!emailMeta.is_hidden && (
                  <div class="detail-meta-item">
                    <span class="detail-meta-label">{emailMeta.label}</span>
                    <span>{customer.email || "—"}</span>
                  </div>
                )}
                {!addressMeta.is_hidden && (
                  <div class="detail-meta-item">
                    <span class="detail-meta-label">{addressMeta.label}</span>
                    <span>{[customer.address, customer.city, customer.state, customer.zip].filter(Boolean).join(", ") || "—"}</span>
                  </div>
                )}
                <div class="detail-meta-item">
                  <span class="detail-meta-label">Notifications</span>
                  <span>
                    Email: {customer.email_opt_in === undefined || Number(customer.email_opt_in) ? "On" : "Off"} · SMS:{" "}
                    {customer.sms_opt_in === undefined || Number(customer.sms_opt_in) ? "On" : "Off"}
                  </span>
                </div>
              </div>
              {!notesMeta.is_hidden && customer.notes && (
                <div class="detail-section">
                  <h3>{notesMeta.label}</h3>
                  <p class="detail-notes">{customer.notes}</p>
                </div>
              )}
              <DynamicCustomFields
                entityType="customer"
                values={customer.custom_fields || {}}
                coreValues={customer as unknown as Record<string, unknown>}
                assignedTags={customer.tags || []}
                readOnly
                title="Custom Fields"
              />
            </>
          )}

          <CustomerEquipment key={customer.id} customerId={customer.id} />

          {/* Customer Account Credits Pool */}
          <div class="detail-section">
            <div class="equipment-heading">
              <h3>
                <Receipt size={16} style={{ verticalAlign: "text-bottom" }} /> Account Credits ·{" "}
                <span class="tabular-nums" style={{ color: totalCreditCents > 0 ? "var(--success)" : "var(--text-muted)" }}>
                  {cur}{(totalCreditCents / 100).toFixed(2)} available
                </span>
              </h3>
              {canIssueCredit && (
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setCreditAmountInput("");
                    setCreditReasonInput("");
                    setShowIssueCreditModal(true);
                  }}
                >
                  <Plus size={14} /> Issue Credit
                </button>
              )}
            </div>
            {credits.length === 0 ? (
              <p class="text-muted" style={{ fontSize: 13 }}>
                No account credit memos on file for this customer.
              </p>
            ) : (
              <div class="table-scroll">
                <table class="table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Reason</th>
                      <th>Source Invoice</th>
                      <th class="text-right">Original</th>
                      <th class="text-right">Remaining</th>
                    </tr>
                  </thead>
                  <tbody>
                    {credits.map((cc) => (
                      <tr key={cc.id} class="table-row">
                        <td class="tabular-nums">{String(cc.created_at || "").slice(0, 10)}</td>
                        <td>{cc.reason}</td>
                        <td class="text-muted">{cc.source_invoice_identifier || "Manual"}</td>
                        <td class="text-right tabular-nums">{cur}{(cc.amount_cents / 100).toFixed(2)}</td>
                        <td
                          class="text-right text-bold tabular-nums"
                          style={{ color: cc.remaining_cents > 0 ? "var(--success)" : "var(--text-muted)" }}
                        >
                          {cur}{(cc.remaining_cents / 100).toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <PortalModal
            open={showIssueCreditModal}
            title={`Issue Account Credit — ${customer.name}`}
            size="sm"
            onClose={() => setShowIssueCreditModal(false)}
          >
            <form onSubmit={handleIssueCredit} class="form-stack">
              <div class="form-field">
                <label>Credit Amount ({cur})</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  class="input tabular-nums"
                  placeholder="0.00"
                  value={creditAmountInput}
                  onInput={(e) => setCreditAmountInput((e.target as HTMLInputElement).value)}
                  required
                />
              </div>
              <div class="form-field">
                <label>Reason (required)</label>
                <input
                  type="text"
                  class="input"
                  placeholder="e.g., Prepaid diagnostic credit, goodwill adjustment"
                  value={creditReasonInput}
                  onInput={(e) => setCreditReasonInput((e.target as HTMLInputElement).value)}
                  required
                />
              </div>
              <div class="modal-actions">
                <button type="button" class="btn" onClick={() => setShowIssueCreditModal(false)}>
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={issuingCredit}>
                  {issuingCredit ? "Issuing..." : "Issue Credit"}
                </button>
              </div>
            </form>
          </PortalModal>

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
