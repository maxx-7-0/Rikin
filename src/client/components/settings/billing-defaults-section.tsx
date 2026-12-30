import { useEffect, useState } from "preact/hooks";
import { Check, FileText, MapPin, Plus, Receipt, Save, Star, Trash2 } from "lucide-preact";
import { api } from "../../api";
import type { TaxZoneRecord, WorkspaceSettings } from "../../types";

export function BillingDefaultsSection({
  workspace,
  onWorkspaceUpdated,
  onSavedBanner,
  onError,
}: {
  workspace: WorkspaceSettings;
  onWorkspaceUpdated: () => Promise<void>;
  onSavedBanner: (msg: string | null) => void;
  onError: (msg: string) => void;
}) {
  const [wsForm, setWsForm] = useState<WorkspaceSettings>(workspace);
  const [saving, setSaving] = useState(false);

  // Starting sequence inputs
  const [jobNext, setJobNext] = useState(String(workspace.job_next_number ?? 1));
  const [invNext, setInvNext] = useState(String(workspace.invoice_next_number ?? 1));
  const [quoNext, setQuoNext] = useState(String(workspace.quote_next_number ?? 1));

  // Multi-zone tax rates CRUD
  const [taxZones, setTaxZones] = useState<TaxZoneRecord[]>(workspace.tax_zones || []);
  const [newZoneName, setNewZoneName] = useState("");
  const [newZoneRate, setNewZoneRate] = useState("");
  const [newZoneDefault, setNewZoneDefault] = useState(false);
  const [savingZone, setSavingZone] = useState(false);
  const [editingZoneId, setEditingZoneId] = useState<string | null>(null);
  const [editZoneName, setEditZoneName] = useState("");
  const [editZoneRate, setEditZoneRate] = useState("");

  useEffect(() => {
    setWsForm(workspace);
    setJobNext(String(workspace.job_next_number ?? 1));
    setInvNext(String(workspace.invoice_next_number ?? 1));
    setQuoNext(String(workspace.quote_next_number ?? 1));
    setTaxZones(workspace.tax_zones || []);
  }, [workspace]);

  const handleSave = async (e: Event) => {
    e.preventDefault();
    const parsedJobNext = parseInt(jobNext, 10);
    const parsedInvNext = parseInt(invNext, 10);
    const parsedQuoNext = parseInt(quoNext, 10);
    const curJobNext = workspace.job_next_number ?? 1;
    const curInvNext = workspace.invoice_next_number ?? 1;
    const curQuoNext = workspace.quote_next_number ?? 1;

    if (!Number.isFinite(parsedJobNext) || parsedJobNext < curJobNext) {
      onError(`Next Job sequence number can only advance forward (minimum allowed: ${curJobNext}).`);
      return;
    }
    if (!Number.isFinite(parsedInvNext) || parsedInvNext < curInvNext) {
      onError(`Next Invoice sequence number can only advance forward (minimum allowed: ${curInvNext}).`);
      return;
    }
    if (!Number.isFinite(parsedQuoNext) || parsedQuoNext < curQuoNext) {
      onError(`Next Quote sequence number can only advance forward (minimum allowed: ${curQuoNext}).`);
      return;
    }

    setSaving(true);
    onSavedBanner(null);
    try {
      await api<WorkspaceSettings>("PUT", "/api/settings/workspace", {
        default_tax_rate: Number(wsForm.default_tax_rate) || 0,
        credit_before_tax_default: wsForm.credit_before_tax_default !== false,
        tax_parts_default: wsForm.tax_parts_default !== false,
        tax_labor_default: Boolean(wsForm.tax_labor_default),
        default_payment_terms_days: Math.max(0, Math.round(Number(wsForm.default_payment_terms_days) || 0)),
        currency_symbol: wsForm.currency_symbol.trim() || "$",
        job_prefix: wsForm.job_prefix.trim().toUpperCase(),
        invoice_prefix: wsForm.invoice_prefix.trim().toUpperCase(),
        quote_prefix: wsForm.quote_prefix.trim().toUpperCase(),
        job_next_number: parsedJobNext,
        invoice_next_number: parsedInvNext,
        quote_next_number: parsedQuoNext,
        terms_estimate_authorization: (wsForm.terms_estimate_authorization || "").trim(),
        terms_diagnostic_fee: (wsForm.terms_diagnostic_fee || "").trim(),
        terms_invoice_warranty: (wsForm.terms_invoice_warranty || "").trim(),
      });
      await onWorkspaceUpdated();
      onSavedBanner("Billing defaults, sequence numbers, taxability rules, and document disclaimers saved.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleAddTaxZone = async (e: Event) => {
    e.preventDefault();
    const rate = parseFloat(newZoneRate);
    if (!newZoneName.trim()) {
      onError("Enter a name for the tax zone (e.g. City of Austin).");
      return;
    }
    if (!Number.isFinite(rate) || rate < 0 || rate > 30) {
      onError("Tax zone rate must be between 0% and 30%.");
      return;
    }
    setSavingZone(true);
    try {
      const res = await api<{ tax_zones: TaxZoneRecord[] }>("POST", "/api/settings/tax-zones", {
        name: newZoneName.trim(),
        rate_percent: rate,
        is_default: newZoneDefault,
      });
      setTaxZones(res.tax_zones || []);
      setNewZoneName("");
      setNewZoneRate("");
      setNewZoneDefault(false);
      await onWorkspaceUpdated();
      onSavedBanner(`Added tax zone "${newZoneName.trim()}" (${rate}%).`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingZone(false);
    }
  };

  const handleUpdateTaxZone = async (zone: TaxZoneRecord) => {
    const rate = parseFloat(editZoneRate);
    if (!editZoneName.trim() || !Number.isFinite(rate) || rate < 0 || rate > 30) {
      onError("Provide a valid tax zone name and rate between 0% and 30%.");
      return;
    }
    setSavingZone(true);
    try {
      const res = await api<{ tax_zones: TaxZoneRecord[] }>("PUT", `/api/settings/tax-zones/${zone.id}`, {
        name: editZoneName.trim(),
        rate_percent: rate,
      });
      setTaxZones(res.tax_zones || []);
      setEditingZoneId(null);
      await onWorkspaceUpdated();
      onSavedBanner(`Updated tax zone "${editZoneName.trim()}".`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingZone(false);
    }
  };

  const handleSetDefaultZone = async (zone: TaxZoneRecord) => {
    setSavingZone(true);
    try {
      const res = await api<{ tax_zones: TaxZoneRecord[] }>("PUT", `/api/settings/tax-zones/${zone.id}`, {
        is_default: true,
        rate_percent: zone.rate_percent,
      });
      setTaxZones(res.tax_zones || []);
      await onWorkspaceUpdated();
      onSavedBanner(`Set "${zone.name}" (${zone.rate_percent}%) as the default tax zone.`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingZone(false);
    }
  };

  const handleDeleteTaxZone = async (zone: TaxZoneRecord) => {
    setSavingZone(true);
    try {
      const res = await api<{ tax_zones: TaxZoneRecord[] }>("DELETE", `/api/settings/tax-zones/${zone.id}`);
      setTaxZones(res.tax_zones || []);
      await onWorkspaceUpdated();
      onSavedBanner(`Removed tax zone "${zone.name}".`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingZone(false);
    }
  };

  const previewJobNum = `${(wsForm.job_prefix || "JOB").toUpperCase()}-${parseInt(jobNext, 10) || workspace.job_next_number || 1}`;
  const previewInvNum = `${(wsForm.invoice_prefix || "INV").toUpperCase()}-${String(parseInt(invNext, 10) || workspace.invoice_next_number || 1).padStart(4, "0")}`;
  const previewQuoNum = `${(wsForm.quote_prefix || "QUO").toUpperCase()}-${String(parseInt(quoNext, 10) || workspace.quote_next_number || 1).padStart(4, "0")}`;

  return (
    <div class="settings-grid">
      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <Receipt size={18} />
          <div>
            <h2>Billing, Taxability &amp; Document Numbering</h2>
            <p class="text-muted">
              Configure default tax rates, parts/labor taxability, payment terms, prefixes, forward-only starting sequence numbers, and legal disclaimers.
            </p>
          </div>
        </div>

        <form class="settings-form" onSubmit={(e) => void handleSave(e)}>
          <div class="settings-form-grid cols-3">
            <div class="form-group">
              <label htmlFor="ws-tax">Default Tax Rate (%)</label>
              <input
                id="ws-tax"
                type="number"
                step="0.01"
                min="0"
                max="30"
                class="mono-num"
                value={wsForm.default_tax_rate}
                onInput={(e) =>
                  setWsForm({ ...wsForm, default_tax_rate: parseFloat((e.target as HTMLInputElement).value) || 0 })
                }
              />
            </div>
            <div class="form-group">
              <label htmlFor="ws-terms">Payment Terms (Days)</label>
              <input
                id="ws-terms"
                type="number"
                min="0"
                max="365"
                class="mono-num"
                value={wsForm.default_payment_terms_days}
                onInput={(e) =>
                  setWsForm({
                    ...wsForm,
                    default_payment_terms_days: parseInt((e.target as HTMLInputElement).value, 10) || 0,
                  })
                }
              />
            </div>
            <div class="form-group">
              <label htmlFor="ws-currency">Currency Symbol</label>
              <input
                id="ws-currency"
                type="text"
                maxLength={4}
                value={wsForm.currency_symbol}
                onInput={(e) => setWsForm({ ...wsForm, currency_symbol: (e.target as HTMLInputElement).value })}
              />
            </div>

            <div class="form-group" style={{ gridColumn: "1 / -1", display: "flex", flexDirection: "column", gap: 10 }}>
              <label class="checkbox-label">
                <input
                  id="ws-tax-parts-default"
                  type="checkbox"
                  checked={wsForm.tax_parts_default !== false}
                  onChange={(e) =>
                    setWsForm({ ...wsForm, tax_parts_default: (e.target as HTMLInputElement).checked })
                  }
                />
                <span>Tax Parts by Default (pre-check taxable on new parts &amp; inventory line items)</span>
              </label>
              <label class="checkbox-label">
                <input
                  id="ws-tax-labor-default"
                  type="checkbox"
                  checked={Boolean(wsForm.tax_labor_default)}
                  onChange={(e) =>
                    setWsForm({ ...wsForm, tax_labor_default: (e.target as HTMLInputElement).checked })
                  }
                />
                <span>Tax Labor by Default (pre-check taxable on new labor &amp; custom service line items)</span>
              </label>
              <label class="checkbox-label">
                <input
                  id="ws-credit-before-tax"
                  type="checkbox"
                  checked={wsForm.credit_before_tax_default !== false}
                  onChange={(e) =>
                    setWsForm({ ...wsForm, credit_before_tax_default: (e.target as HTMLInputElement).checked })
                  }
                />
                <span>Apply fee / diagnostic credits before tax by default (reduces taxable subtotal)</span>
              </label>
            </div>
          </div>

          <div class="settings-form-divider" />

          <div>
            <h3 style={{ margin: "0 0 4px", fontSize: "14.5px" }}>Document Prefixes &amp; Starting Sequence Numbers</h3>
            <p class="form-hint" style={{ margin: "0 0 12px" }}>
              Sequence numbers advance forward only above the highest existing document to prevent duplicate IDs.
            </p>
            <div class="settings-form-grid cols-3">
              <div class="form-group">
                <label htmlFor="ws-job-prefix">Job ID Prefix &amp; Next Number</label>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    id="ws-job-prefix"
                    type="text"
                    maxLength={8}
                    pattern="[A-Z0-9]{2,8}"
                    class="mono-num"
                    style={{ width: "44%" }}
                    value={wsForm.job_prefix}
                    onInput={(e) =>
                      setWsForm({
                        ...wsForm,
                        job_prefix: (e.target as HTMLInputElement).value.toUpperCase().replace(/[^A-Z0-9]/g, ""),
                      })
                    }
                  />
                  <input
                    id="ws-job-next"
                    type="number"
                    min={workspace.job_next_number ?? 1}
                    max={9999999}
                    class="mono-num"
                    style={{ flex: 1 }}
                    aria-label="Next Job Sequence Number"
                    value={jobNext}
                    onInput={(e) => setJobNext((e.target as HTMLInputElement).value)}
                  />
                </div>
                <span class="form-hint mono-num">Next: {previewJobNum} (min {workspace.job_next_number ?? 1})</span>
              </div>

              <div class="form-group">
                <label htmlFor="ws-inv-prefix">Invoice ID Prefix &amp; Next Number</label>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    id="ws-inv-prefix"
                    type="text"
                    maxLength={8}
                    pattern="[A-Z0-9]{2,8}"
                    class="mono-num"
                    style={{ width: "44%" }}
                    value={wsForm.invoice_prefix}
                    onInput={(e) =>
                      setWsForm({
                        ...wsForm,
                        invoice_prefix: (e.target as HTMLInputElement).value.toUpperCase().replace(/[^A-Z0-9]/g, ""),
                      })
                    }
                  />
                  <input
                    id="ws-inv-next"
                    type="number"
                    min={workspace.invoice_next_number ?? 1}
                    max={9999999}
                    class="mono-num"
                    style={{ flex: 1 }}
                    aria-label="Next Invoice Sequence Number"
                    value={invNext}
                    onInput={(e) => setInvNext((e.target as HTMLInputElement).value)}
                  />
                </div>
                <span class="form-hint mono-num">Next: {previewInvNum} (min {workspace.invoice_next_number ?? 1})</span>
              </div>

              <div class="form-group">
                <label htmlFor="ws-quo-prefix">Quote ID Prefix &amp; Next Number</label>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    id="ws-quo-prefix"
                    type="text"
                    maxLength={8}
                    pattern="[A-Z0-9]{2,8}"
                    class="mono-num"
                    style={{ width: "44%" }}
                    value={wsForm.quote_prefix}
                    onInput={(e) =>
                      setWsForm({
                        ...wsForm,
                        quote_prefix: (e.target as HTMLInputElement).value.toUpperCase().replace(/[^A-Z0-9]/g, ""),
                      })
                    }
                  />
                  <input
                    id="ws-quo-next"
                    type="number"
                    min={workspace.quote_next_number ?? 1}
                    max={9999999}
                    class="mono-num"
                    style={{ flex: 1 }}
                    aria-label="Next Quote Sequence Number"
                    value={quoNext}
                    onInput={(e) => setQuoNext((e.target as HTMLInputElement).value)}
                  />
                </div>
                <span class="form-hint mono-num">Next: {previewQuoNum} (min {workspace.quote_next_number ?? 1})</span>
              </div>
            </div>
          </div>

          <div class="settings-form-divider" />

          <div class="settings-card-head" style={{ marginBottom: 4 }}>
            <FileText size={17} />
            <div>
              <h3 style={{ margin: 0, fontSize: "15px" }}>Default Document Terms &amp; Legal Disclaimers</h3>
              <p class="text-muted" style={{ margin: "2px 0 0", fontSize: "12.5px" }}>
                Displayed automatically on Customer Portal estimate approvals and exported PDF quotes, invoices, and Service Reports.
              </p>
            </div>
          </div>

          <div class="settings-form-grid">
            <div class="form-group" style={{ gridColumn: "1 / -1" }}>
              <label htmlFor="ws-terms-estimate">Estimate Authorization Terms</label>
              <textarea
                id="ws-terms-estimate"
                rows={3}
                maxLength={4000}
                placeholder="By approving this estimate, customer authorizes the selected scope of work and parts ordering..."
                value={wsForm.terms_estimate_authorization || ""}
                onInput={(e) =>
                  setWsForm({ ...wsForm, terms_estimate_authorization: (e.target as HTMLTextAreaElement).value })
                }
              />
            </div>
            <div class="form-group" style={{ gridColumn: "1 / -1" }}>
              <label htmlFor="ws-terms-diagnostic">Diagnostic Fee Disclosure</label>
              <textarea
                id="ws-terms-diagnostic"
                rows={2}
                maxLength={4000}
                placeholder="Diagnostic and trip fees cover on-site troubleshooting and may be credited toward approved repairs..."
                value={wsForm.terms_diagnostic_fee || ""}
                onInput={(e) =>
                  setWsForm({ ...wsForm, terms_diagnostic_fee: (e.target as HTMLTextAreaElement).value })
                }
              />
            </div>
            <div class="form-group" style={{ gridColumn: "1 / -1" }}>
              <label htmlFor="ws-terms-warranty">Invoice Warranty &amp; Late-Fee Terms</label>
              <textarea
                id="ws-terms-warranty"
                rows={3}
                maxLength={4000}
                placeholder="90-day workmanship warranty on completed repairs. Invoices past due may incur a 1.5% monthly finance charge..."
                value={wsForm.terms_invoice_warranty || ""}
                onInput={(e) =>
                  setWsForm({ ...wsForm, terms_invoice_warranty: (e.target as HTMLTextAreaElement).value })
                }
              />
            </div>
          </div>

          <div class="settings-actions">
            <button type="submit" class="btn btn-primary" disabled={saving}>
              <Save size={15} /> {saving ? "Saving..." : "Save Billing, Numbering & Terms"}
            </button>
          </div>
        </form>
      </section>

      {/* Multi-Zone Tax Rates CRUD Card */}
      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <MapPin size={18} />
          <div>
            <h2>Multi-Zone Tax Rates</h2>
            <p class="text-muted">
              Define named county, city, or tax-exempt zones that dispatchers and techs can select directly on quotes and draft invoices.
            </p>
          </div>
        </div>

        <form
          class="flex flex-wrap items-center gap-2 w-full min-w-0 mb-3.5"
          onSubmit={(e) => void handleAddTaxZone(e)}
        >
          <input
            type="text"
            class="min-w-0 flex-1 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-sm text-slate-900 dark:text-slate-100"
            style={{ minWidth: "180px" }}
            placeholder="Zone name (e.g. City of Austin, Tax Exempt)"
            maxLength={80}
            value={newZoneName}
            onInput={(e) => setNewZoneName((e.target as HTMLInputElement).value)}
          />
          <input
            type="number"
            step="0.01"
            min="0"
            max="30"
            class="mono-num w-28 shrink-0 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-sm text-slate-900 dark:text-slate-100"
            placeholder="Rate %"
            value={newZoneRate}
            onInput={(e) => setNewZoneRate((e.target as HTMLInputElement).value)}
          />
          <label class="checkbox-label shrink-0" style={{ whiteSpace: "nowrap", fontSize: 13 }}>
            <input
              type="checkbox"
              checked={newZoneDefault}
              onChange={(e) => setNewZoneDefault((e.target as HTMLInputElement).checked)}
            />
            <span>Default</span>
          </label>
          <button
            type="submit"
            class="btn btn-sm btn-primary shrink-0 whitespace-nowrap"
            disabled={savingZone || !newZoneName.trim() || newZoneRate === ""}
          >
            <Plus size={14} /> Add Zone
          </button>
        </form>

        {taxZones.length === 0 ? (
          <div class="text-muted" style={{ fontSize: "13px" }}>
            No multi-zone tax rates configured yet. New quotes and invoices use the default tax rate ({wsForm.default_tax_rate}%).
          </div>
        ) : (
          <div class="settings-preset-list">
            {taxZones.map((zone) => {
              const isEditing = editingZoneId === zone.id;
              return (
                <div key={zone.id} class="settings-preset-row">
                  {isEditing ? (
                    <div style={{ display: "flex", gap: 8, flex: 1, flexWrap: "wrap", alignItems: "center" }}>
                      <input
                        type="text"
                        class="compact-input"
                        value={editZoneName}
                        maxLength={80}
                        onInput={(e) => setEditZoneName((e.target as HTMLInputElement).value)}
                        style={{ flex: 1, minWidth: 160 }}
                      />
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        max="30"
                        class="compact-input mono-num"
                        value={editZoneRate}
                        onInput={(e) => setEditZoneRate((e.target as HTMLInputElement).value)}
                        style={{ width: 100 }}
                      />
                      <button
                        type="button"
                        class="btn btn-sm btn-primary"
                        disabled={savingZone}
                        onClick={() => void handleUpdateTaxZone(zone)}
                      >
                        <Check size={13} /> Save
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={savingZone}
                        onClick={() => setEditingZoneId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                        <strong>{zone.name}</strong>
                        <span class="mono-num text-muted">{zone.rate_percent.toFixed(2)}%</span>
                        {zone.is_default && <span class="badge badge-info">Default</span>}
                      </div>
                      <div class="action-btns">
                        {!zone.is_default && (
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={savingZone}
                            onClick={() => void handleSetDefaultZone(zone)}
                            title="Set as default workspace tax rate"
                          >
                            <Star size={13} /> Set Default
                          </button>
                        )}
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={savingZone}
                          onClick={() => {
                            setEditingZoneId(zone.id);
                            setEditZoneName(zone.name);
                            setEditZoneRate(String(zone.rate_percent));
                          }}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          class="btn-icon danger"
                          disabled={savingZone}
                          aria-label={`Delete ${zone.name}`}
                          onClick={() => void handleDeleteTaxZone(zone)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
