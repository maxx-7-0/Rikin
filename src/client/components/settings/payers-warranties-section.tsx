import { useCallback, useEffect, useState } from "preact/hooks";
import {
  Building2,
  CheckCircle2,
  Edit3,
  Loader2,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-preact";
import { api } from "../../api";
import { PortalModal } from "../portal-modal";
import { formatCurrency } from "../../utils/billing-format";
import type {
  BillingPayer,
  PartsPricingMode,
  PayerType,
  TaxTreatment,
  WorkspaceSettings,
} from "../../types";

const PAYER_TYPE_LABELS: Record<PayerType, string> = {
  home_warranty: "Home Warranty",
  oem_warranty: "OEM Warranty",
  recall: "Recall",
  commercial_third_party: "Commercial Third-Party",
};

const PARTS_PRICING_LABELS: Record<PartsPricingMode, string> = {
  retail_pricebook: "Retail Pricebook",
  exact_distributor_cost: "Exact Distributor Cost",
  cost_plus_percent: "Cost + %",
};

const TAX_TREATMENT_LABELS: Record<TaxTreatment, string> = {
  tax_inclusive_payout: "Tax-Inclusive Payout",
  tax_exempt_resale: "Tax-Exempt / Resale",
  standard_taxable: "Standard Taxable",
};

interface PayerFormDraft {
  name: string;
  payer_type: PayerType;
  parts_pricing_mode: PartsPricingMode;
  cost_markup_percent: string;
  tax_treatment: TaxTreatment;
  default_diagnostic_fee: string;
  diagnostic_credits_toward_repair: boolean;
  allow_variable_copay_split: boolean;
  requires_pre_authorization: boolean;
  suppress_auto_customer_invoice: boolean;
  auto_apply_tags_text: string;
  match_dispatch_sources_text: string;
  match_when_warranty_number_present: boolean;
  active: boolean;
  email: string;
  phone: string;
  notes: string;
}

function emptyDraft(): PayerFormDraft {
  return {
    name: "",
    payer_type: "home_warranty",
    parts_pricing_mode: "retail_pricebook",
    cost_markup_percent: "0",
    tax_treatment: "tax_inclusive_payout",
    default_diagnostic_fee: "100",
    diagnostic_credits_toward_repair: true,
    allow_variable_copay_split: true,
    requires_pre_authorization: true,
    suppress_auto_customer_invoice: true,
    auto_apply_tags_text: "Home Warranty",
    match_dispatch_sources_text: "",
    match_when_warranty_number_present: false,
    active: true,
    email: "",
    phone: "",
    notes: "",
  };
}

function payerToDraft(p: BillingPayer): PayerFormDraft {
  return {
    name: p.name || "",
    payer_type: p.payer_type || "home_warranty",
    parts_pricing_mode: p.parts_pricing_mode || "retail_pricebook",
    cost_markup_percent: String(p.cost_markup_percent ?? 0),
    tax_treatment: p.tax_treatment || "tax_inclusive_payout",
    default_diagnostic_fee: String(p.default_diagnostic_fee ?? 0),
    diagnostic_credits_toward_repair: Boolean(p.diagnostic_credits_toward_repair),
    allow_variable_copay_split: Boolean(p.allow_variable_copay_split),
    requires_pre_authorization: Boolean(p.requires_pre_authorization),
    suppress_auto_customer_invoice: Boolean(p.suppress_auto_customer_invoice),
    auto_apply_tags_text: (p.auto_apply_tags || []).join(", "),
    match_dispatch_sources_text: (p.match_dispatch_sources || []).join(", "),
    match_when_warranty_number_present: Boolean(p.match_when_warranty_number_present),
    active: Boolean(p.active),
    email: p.email || "",
    phone: p.phone || "",
    notes: p.notes || "",
  };
}

function parseCsvList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

export function PayersWarrantiesSection({
  workspace,
  onWorkspaceUpdated,
  onSavedBanner,
  onError,
}: {
  workspace: WorkspaceSettings;
  onWorkspaceUpdated: () => Promise<void> | void;
  onSavedBanner: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}) {
  const cur = workspace.currency_symbol || "$";
  const [enabled, setEnabled] = useState<boolean>(Boolean(workspace.warranty_billing_enabled));
  const [payers, setPayers] = useState<BillingPayer[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [togglingMaster, setTogglingMaster] = useState<boolean>(false);
  const [loadingPresets, setLoadingPresets] = useState<boolean>(false);

  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const [editingPayer, setEditingPayer] = useState<BillingPayer | null>(null);
  const [draft, setDraft] = useState<PayerFormDraft>(emptyDraft);
  const [savingPayer, setSavingPayer] = useState<boolean>(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const loadPayers = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<{ warranty_billing_enabled: boolean; payers: BillingPayer[] }>(
        "GET",
        "/api/settings/billing/payers?include_inactive=true",
      );
      setEnabled(Boolean(res.warranty_billing_enabled));
      setPayers(res.payers || []);
    } catch (err) {
      onError((err as Error).message || "Unable to load warranty payers.");
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void loadPayers();
  }, [loadPayers]);

  const handleToggleMaster = async () => {
    if (togglingMaster) return;
    const nextVal = !enabled;
    setTogglingMaster(true);
    onError(null);
    onSavedBanner(null);
    try {
      const res = await api<{ ok: boolean; warranty_billing_enabled: boolean }>(
        "PATCH",
        "/api/settings/billing/payers/config",
        { warranty_billing_enabled: nextVal },
      );
      setEnabled(Boolean(res.warranty_billing_enabled));
      await onWorkspaceUpdated();
      onSavedBanner(
        res.warranty_billing_enabled
          ? "Warranty & Third-Party Payers enabled across jobs, invoices, and customers."
          : "Warranty & Third-Party Payers turned off — workspace returned to pure COD mode.",
      );
    } catch (err) {
      onError((err as Error).message || "Could not update workspace warranty toggle.");
    } finally {
      setTogglingMaster(false);
    }
  };

  const handleLoadStarterPresets = async () => {
    if (loadingPresets || !enabled) return;
    setLoadingPresets(true);
    onError(null);
    onSavedBanner(null);
    try {
      const res = await api<{
        ok: boolean;
        created_count: number;
        created: BillingPayer[];
        skipped: string[];
        payers: BillingPayer[];
      }>("POST", "/api/settings/billing/payers/presets");
      setPayers(res.payers || []);
      if (res.created_count > 0) {
        onSavedBanner(
          `Added ${res.created_count} starter payer template${res.created_count === 1 ? "" : "s"} (${res.created.map((p) => p.name).join(", ")}).`,
        );
      } else {
        onSavedBanner("All starter payer templates already exist — no duplicates were created.");
      }
    } catch (err) {
      onError((err as Error).message || "Failed to load starter payer templates.");
    } finally {
      setLoadingPresets(false);
    }
  };

  const openCreateModal = () => {
    setEditingPayer(null);
    setDraft(emptyDraft());
    setModalError(null);
    setModalOpen(true);
  };

  const openEditModal = (p: BillingPayer) => {
    setEditingPayer(p);
    setDraft(payerToDraft(p));
    setModalError(null);
    setModalOpen(true);
  };

  const handlePayerTypeChange = (nextType: PayerType) => {
    setDraft((prev) => {
      if (editingPayer) return { ...prev, payer_type: nextType };
      if (nextType === "oem_warranty") {
        return {
          ...prev,
          payer_type: nextType,
          parts_pricing_mode: "exact_distributor_cost",
          tax_treatment: "tax_exempt_resale",
          default_diagnostic_fee: "0",
          diagnostic_credits_toward_repair: false,
          allow_variable_copay_split: false,
          requires_pre_authorization: false,
          suppress_auto_customer_invoice: true,
          auto_apply_tags_text: "OEM Warranty",
        };
      }
      if (nextType === "recall") {
        return {
          ...prev,
          payer_type: nextType,
          parts_pricing_mode: "exact_distributor_cost",
          tax_treatment: "tax_exempt_resale",
          default_diagnostic_fee: "0",
          diagnostic_credits_toward_repair: false,
          allow_variable_copay_split: false,
          requires_pre_authorization: false,
          suppress_auto_customer_invoice: true,
          auto_apply_tags_text: "Recall",
        };
      }
      if (nextType === "commercial_third_party") {
        return {
          ...prev,
          payer_type: nextType,
          parts_pricing_mode: "retail_pricebook",
          tax_treatment: "standard_taxable",
          allow_variable_copay_split: false,
          requires_pre_authorization: true,
          suppress_auto_customer_invoice: true,
          auto_apply_tags_text: "Commercial",
        };
      }
      return {
        ...prev,
        payer_type: nextType,
        parts_pricing_mode: "retail_pricebook",
        tax_treatment: "tax_inclusive_payout",
        default_diagnostic_fee: "100",
        diagnostic_credits_toward_repair: true,
        allow_variable_copay_split: true,
        requires_pre_authorization: true,
        suppress_auto_customer_invoice: true,
        auto_apply_tags_text: "Home Warranty",
      };
    });
  };

  const handleSavePayer = async (e: Event) => {
    e.preventDefault();
    if (savingPayer) return;
    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      setModalError("Payer name is required.");
      return;
    }
    const diagFee = Math.max(0, Number.parseFloat(draft.default_diagnostic_fee || "0") || 0);
    const markupPct = Math.max(0, Number.parseFloat(draft.cost_markup_percent || "0") || 0);

    const payload = {
      name: trimmedName,
      payer_type: draft.payer_type,
      parts_pricing_mode: draft.parts_pricing_mode,
      cost_markup_percent: draft.parts_pricing_mode === "cost_plus_percent" ? markupPct : 0,
      tax_treatment: draft.tax_treatment,
      default_diagnostic_fee: diagFee,
      diagnostic_credits_toward_repair: draft.diagnostic_credits_toward_repair,
      allow_variable_copay_split: draft.allow_variable_copay_split,
      requires_pre_authorization: draft.requires_pre_authorization,
      suppress_auto_customer_invoice: draft.suppress_auto_customer_invoice,
      auto_apply_tags: parseCsvList(draft.auto_apply_tags_text),
      match_dispatch_sources: parseCsvList(draft.match_dispatch_sources_text),
      match_when_warranty_number_present: draft.match_when_warranty_number_present,
      active: draft.active,
      email: draft.email.trim(),
      phone: draft.phone.trim(),
      notes: draft.notes.trim(),
    };

    setSavingPayer(true);
    setModalError(null);
    onError(null);
    try {
      if (editingPayer) {
        await api("PUT", `/api/settings/billing/payers/${editingPayer.id}`, payload);
        onSavedBanner(`Updated payer profile "${trimmedName}".`);
      } else {
        await api("POST", "/api/settings/billing/payers", payload);
        onSavedBanner(`Created payer profile "${trimmedName}".`);
      }
      setModalOpen(false);
      await loadPayers();
    } catch (err) {
      setModalError((err as Error).message || "Unable to save payer profile.");
    } finally {
      setSavingPayer(false);
    }
  };

  const handleDeleteOrDeactivate = async (p: BillingPayer) => {
    if (deletingId) return;
    setDeletingId(p.id);
    onError(null);
    try {
      const res = await api<{ ok: boolean; deleted?: boolean; deactivated?: boolean }>(
        "DELETE",
        `/api/settings/billing/payers/${p.id}`,
      );
      await loadPayers();
      onSavedBanner(
        res.deactivated
          ? `"${p.name}" has linked jobs or invoices and was deactivated instead of deleted.`
          : `Removed payer profile "${p.name}".`,
      );
    } catch (err) {
      onError((err as Error).message || "Unable to remove payer profile.");
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div class="settings-stack">
      {/* Master Feature Toggle Card */}
      <div class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
        <div class="flex flex-wrap items-start justify-between gap-4">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2">
              <ShieldCheck size={18} class="shrink-0 text-slate-700 dark:text-slate-200" />
              <h3 class="m-0 text-base font-semibold text-slate-900 dark:text-slate-100">
                Enable Warranty &amp; Third-Party Payers
              </h3>
              <span
                class={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap shrink-0 ${
                  enabled
                    ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                    : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                }`}
              >
                {enabled ? "Active" : "Off (Pure COD)"}
              </span>
            </div>
            <p class="mt-2 mb-0 text-sm text-slate-600 dark:text-slate-400 leading-relaxed max-w-2xl">
              Turn ON to activate native <strong>Warranty #</strong> and <strong>Approval #</strong> job fields,
              Payer Profiles, auto-trigger rules, split billing (Visit 1 homeowner copays + external portal A/R),
              and automatic OEM Distributor RMA staging. Leave OFF to keep every screen pure COD.
            </p>
          </div>
          <div class="shrink-0">
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              disabled={togglingMaster || loading}
              onClick={() => void handleToggleMaster()}
              class={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium border transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60 ${
                enabled
                  ? "bg-slate-900 text-white border-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 dark:hover:bg-slate-200"
                  : "bg-white text-slate-900 border-slate-300 hover:bg-slate-50 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-700 dark:hover:bg-slate-700"
              }`}
            >
              {togglingMaster ? (
                <Loader2 size={15} class="animate-spin" />
              ) : (
                <CheckCircle2 size={15} />
              )}
              <span>{enabled ? "Enabled — Click to Turn Off" : "Turn On Warranty Billing"}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Payer Profiles Directory (collapsed/disabled when master toggle is OFF) */}
      {!enabled ? (
        <div class="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-900/40 p-6 text-center">
          <Building2 size={24} class="mx-auto mb-2 text-slate-400" />
          <div class="text-sm font-medium text-slate-700 dark:text-slate-300">
            Payer Profiles are paused while Warranty Billing is turned off
          </div>
          <p class="mt-1 mb-0 text-xs text-slate-500 dark:text-slate-400">
            Enable the master switch above to configure Home Warranty, OEM Warranty, Recall, and Commercial Payer profiles.
          </p>
        </div>
      ) : (
        <div class="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
          <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 px-5 py-4">
            <div class="min-w-0">
              <h3 class="m-0 text-sm font-semibold text-slate-900 dark:text-slate-100">
                Payer Profiles ({payers.length})
              </h3>
              <p class="mt-0.5 mb-0 text-xs text-slate-500 dark:text-slate-400">
                Auto-triggers match Dispatch Source first, then Warranty # presence if enabled on a profile.
              </p>
            </div>
            <div class="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                class="btn btn-sm whitespace-nowrap shrink-0"
                disabled={loadingPresets || loading}
                onClick={() => void handleLoadStarterPresets()}
              >
                {loadingPresets ? <Loader2 size={14} class="animate-spin" /> : <Sparkles size={14} />}
                <span>Load Starter Payer Templates</span>
              </button>
              <button
                type="button"
                class="btn btn-primary btn-sm whitespace-nowrap shrink-0"
                disabled={loading}
                onClick={openCreateModal}
              >
                <Plus size={14} />
                <span>New Payer Profile</span>
              </button>
            </div>
          </div>

          {loading ? (
            <div class="p-6 text-sm text-slate-500 dark:text-slate-400 flex items-center gap-2">
              <Loader2 size={16} class="animate-spin" /> Loading payer profiles...
            </div>
          ) : payers.length === 0 ? (
            <div class="p-8 text-center">
              <p class="m-0 text-sm font-medium text-slate-800 dark:text-slate-200">
                No payer profiles configured yet
              </p>
              <p class="mt-1 mb-4 text-xs text-slate-500 dark:text-slate-400">
                Load the starter templates (Home Warranty, ServicePower, Recall) or create a custom payer profile.
              </p>
              <div class="flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={loadingPresets}
                  onClick={() => void handleLoadStarterPresets()}
                >
                  <Sparkles size={14} /> Load Starter Payer Templates
                </button>
                <button type="button" class="btn btn-primary btn-sm" onClick={openCreateModal}>
                  <Plus size={14} /> Add Payer Profile
                </button>
              </div>
            </div>
          ) : (
            <div class="table-scroll">
              <table class="table">
                <thead>
                  <tr>
                    <th>Payer Name</th>
                    <th>Type</th>
                    <th>Parts &amp; Tax</th>
                    <th class="text-right">Default Diag</th>
                    <th>Rules &amp; Auto-Triggers</th>
                    <th>Status</th>
                    <th class="text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {payers.map((p) => {
                    const rulesSummary = [
                      p.allow_variable_copay_split ? "Variable Copay Split" : null,
                      p.requires_pre_authorization ? "Pre-Auth Required" : "Direct Claim",
                      p.diagnostic_credits_toward_repair ? "Diag Credits Repair" : null,
                      p.suppress_auto_customer_invoice ? "Suppress $0 Auto-Inv" : null,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    const triggerSummary = [
                      p.match_dispatch_sources.length > 0
                        ? `Sources: ${p.match_dispatch_sources.join(", ")}`
                        : null,
                      p.match_when_warranty_number_present ? "Warranty # Fallback" : null,
                      p.auto_apply_tags.length > 0 ? `Tags: ${p.auto_apply_tags.join(", ")}` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ");

                    return (
                      <tr key={p.id} class="table-row">
                        <td class="min-w-0">
                          <div class="font-semibold text-slate-900 dark:text-slate-100">{p.name}</div>
                          {(p.email || p.phone) && (
                            <div class="text-xs text-slate-500 dark:text-slate-400">
                              {[p.phone, p.email].filter(Boolean).join(" · ")}
                            </div>
                          )}
                        </td>
                        <td class="whitespace-nowrap text-xs text-slate-700 dark:text-slate-300">
                          {PAYER_TYPE_LABELS[p.payer_type] || p.payer_type}
                        </td>
                        <td class="min-w-0 text-xs text-slate-700 dark:text-slate-300">
                          <div>
                            {PARTS_PRICING_LABELS[p.parts_pricing_mode]}
                            {p.parts_pricing_mode === "cost_plus_percent"
                              ? ` (+${p.cost_markup_percent}%)`
                              : ""}
                          </div>
                          <div class="text-slate-500 dark:text-slate-400">
                            {TAX_TREATMENT_LABELS[p.tax_treatment]}
                          </div>
                        </td>
                        <td class="text-right tabular-nums text-sm font-medium">
                          {formatCurrency(Number(p.default_diagnostic_fee || 0), cur)}
                        </td>
                        <td class="min-w-0 text-xs text-slate-600 dark:text-slate-400">
                          <div>{rulesSummary || "Standard"}</div>
                          {triggerSummary && (
                            <div class="mt-0.5 text-slate-500 dark:text-slate-400">{triggerSummary}</div>
                          )}
                        </td>
                        <td class="whitespace-nowrap text-xs">
                          <span
                            class={
                              p.active
                                ? "font-medium text-emerald-700 dark:text-emerald-400"
                                : "text-slate-400 dark:text-slate-500"
                            }
                          >
                            {p.active ? "Active" : "Inactive"}
                          </span>
                        </td>
                        <td class="text-right whitespace-nowrap">
                          <div class="inline-flex items-center gap-1">
                            <button
                              type="button"
                              class="btn-icon"
                              title={`Edit ${p.name}`}
                              aria-label={`Edit ${p.name}`}
                              onClick={() => openEditModal(p)}
                            >
                              <Edit3 size={14} />
                            </button>
                            <button
                              type="button"
                              class="btn-icon danger"
                              title={`Remove or deactivate ${p.name}`}
                              aria-label={`Remove ${p.name}`}
                              disabled={deletingId === p.id}
                              onClick={() => void handleDeleteOrDeactivate(p)}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Create / Edit Payer Profile Modal */}
      <PortalModal
        open={modalOpen}
        title={editingPayer ? `Edit Payer Profile · ${editingPayer.name}` : "New Payer Profile"}
        subtitle="Configure pricing, tax treatment, copay split rules, and dispatch auto-triggers."
        size="lg"
        onClose={() => {
          if (!savingPayer) setModalOpen(false);
        }}
      >
        <form onSubmit={(e) => void handleSavePayer(e)} class="form-stack">
          {modalError && (
            <div class="rounded-md border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
              {modalError}
            </div>
          )}

          <div class="form-grid">
            <div class="form-group">
              <label htmlFor="payer-name">Payer Name *</label>
              <input
                id="payer-name"
                type="text"
                class="input"
                placeholder="e.g., Choice Home Warranty, LG / ServicePower"
                value={draft.name}
                onInput={(e) => setDraft((d) => ({ ...d, name: (e.target as HTMLInputElement).value }))}
                required
              />
            </div>

            <div class="form-group">
              <label htmlFor="payer-type">Payer Type *</label>
              <select
                id="payer-type"
                class="input"
                value={draft.payer_type}
                onChange={(e) => handlePayerTypeChange((e.target as HTMLSelectElement).value as PayerType)}
              >
                <option value="home_warranty">Home Warranty</option>
                <option value="oem_warranty">OEM Warranty</option>
                <option value="recall">Recall</option>
                <option value="commercial_third_party">Commercial Third-Party</option>
              </select>
            </div>

            <div class="form-group">
              <label htmlFor="payer-parts-pricing">Parts Pricing Mode</label>
              <select
                id="payer-parts-pricing"
                class="input"
                value={draft.parts_pricing_mode}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    parts_pricing_mode: (e.target as HTMLSelectElement).value as PartsPricingMode,
                  }))
                }
              >
                <option value="retail_pricebook">Retail Pricebook</option>
                <option value="exact_distributor_cost">Exact Distributor Cost</option>
                <option value="cost_plus_percent">Cost + %</option>
              </select>
            </div>

            {draft.parts_pricing_mode === "cost_plus_percent" ? (
              <div class="form-group">
                <label htmlFor="payer-markup-pct">Cost Markup %</label>
                <input
                  id="payer-markup-pct"
                  type="number"
                  min="0"
                  max="500"
                  step="0.5"
                  class="input tabular-nums"
                  value={draft.cost_markup_percent}
                  onInput={(e) =>
                    setDraft((d) => ({ ...d, cost_markup_percent: (e.target as HTMLInputElement).value }))
                  }
                />
              </div>
            ) : (
              <div class="form-group">
                <label htmlFor="payer-diag-fee">Default Diagnostic Fee ({cur})</label>
                <input
                  id="payer-diag-fee"
                  type="number"
                  min="0"
                  max="10000"
                  step="0.01"
                  class="input tabular-nums"
                  value={draft.default_diagnostic_fee}
                  onInput={(e) =>
                    setDraft((d) => ({ ...d, default_diagnostic_fee: (e.target as HTMLInputElement).value }))
                  }
                />
              </div>
            )}

            {draft.parts_pricing_mode === "cost_plus_percent" && (
              <div class="form-group">
                <label htmlFor="payer-diag-fee-alt">Default Diagnostic Fee ({cur})</label>
                <input
                  id="payer-diag-fee-alt"
                  type="number"
                  min="0"
                  max="10000"
                  step="0.01"
                  class="input tabular-nums"
                  value={draft.default_diagnostic_fee}
                  onInput={(e) =>
                    setDraft((d) => ({ ...d, default_diagnostic_fee: (e.target as HTMLInputElement).value }))
                  }
                />
              </div>
            )}

            <div class="form-group full-width">
              <label htmlFor="payer-tax-treatment">Tax Treatment</label>
              <select
                id="payer-tax-treatment"
                class="input"
                value={draft.tax_treatment}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    tax_treatment: (e.target as HTMLSelectElement).value as TaxTreatment,
                  }))
                }
              >
                <option value="tax_inclusive_payout">Tax-Inclusive Payout (Flat / Final — 0% stacked tax)</option>
                <option value="tax_exempt_resale">Tax-Exempt / Resale (0% tax)</option>
                <option value="standard_taxable">Standard Taxable (Workspace tax rate)</option>
              </select>
              {draft.tax_treatment === "tax_inclusive_payout" && (
                <p class="mt-1 mb-0 text-xs text-slate-500 dark:text-slate-400">
                  Payer payout is flat and final with 0% extra tax stacked on the A/R invoice. Rikin will display a
                  contractor tax reminder inside the Claim panel so staff factor supply-house or service tax into their portal quote.
                </p>
              )}
            </div>

            <div class="form-group">
              <label htmlFor="payer-dispatch-sources">Match Dispatch Sources (comma-separated)</label>
              <input
                id="payer-dispatch-sources"
                type="text"
                class="input"
                placeholder="e.g., Choice Home Warranty, AHS, ServicePower"
                value={draft.match_dispatch_sources_text}
                onInput={(e) =>
                  setDraft((d) => ({ ...d, match_dispatch_sources_text: (e.target as HTMLInputElement).value }))
                }
              />
            </div>

            <div class="form-group">
              <label htmlFor="payer-auto-tags">Auto-Apply Job Tags (comma-separated)</label>
              <input
                id="payer-auto-tags"
                type="text"
                class="input"
                placeholder="e.g., Home Warranty, Choice"
                value={draft.auto_apply_tags_text}
                onInput={(e) =>
                  setDraft((d) => ({ ...d, auto_apply_tags_text: (e.target as HTMLInputElement).value }))
                }
              />
            </div>

            <div class="form-group">
              <label htmlFor="payer-phone">Payer Phone (optional)</label>
              <input
                id="payer-phone"
                type="text"
                class="input"
                value={draft.phone}
                onInput={(e) => setDraft((d) => ({ ...d, phone: (e.target as HTMLInputElement).value }))}
              />
            </div>

            <div class="form-group">
              <label htmlFor="payer-email">Payer Contact Email (internal record only)</label>
              <input
                id="payer-email"
                type="email"
                class="input"
                value={draft.email}
                onInput={(e) => setDraft((d) => ({ ...d, email: (e.target as HTMLInputElement).value }))}
              />
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800 text-sm">
            <label class="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.allow_variable_copay_split}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, allow_variable_copay_split: (e.target as HTMLInputElement).checked }))
                }
              />
              <span class="min-w-0">
                <strong class="block text-xs font-medium text-slate-900 dark:text-slate-100">
                  Allow Variable Copay Split
                </strong>
                <span class="text-xs text-slate-500 dark:text-slate-400">
                  Split Diagnostic Total into Customer Copay + Payer Share
                </span>
              </span>
            </label>

            <label class="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.diagnostic_credits_toward_repair}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, diagnostic_credits_toward_repair: (e.target as HTMLInputElement).checked }))
                }
              />
              <span class="min-w-0">
                <strong class="block text-xs font-medium text-slate-900 dark:text-slate-100">
                  Diagnostic Credits Toward Repair
                </strong>
                <span class="text-xs text-slate-500 dark:text-slate-400">
                  Credit paid customer copay when calculating caps or COD conversions
                </span>
              </span>
            </label>

            <label class="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.requires_pre_authorization}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, requires_pre_authorization: (e.target as HTMLInputElement).checked }))
                }
              />
              <span class="min-w-0">
                <strong class="block text-xs font-medium text-slate-900 dark:text-slate-100">
                  Requires Pre-Authorization
                </strong>
                <span class="text-xs text-slate-500 dark:text-slate-400">
                  Show Estimate Submitted, Approve Full, Partial Cap, and Convert to COD controls
                </span>
              </span>
            </label>

            <label class="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.suppress_auto_customer_invoice}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, suppress_auto_customer_invoice: (e.target as HTMLInputElement).checked }))
                }
              />
              <span class="min-w-0">
                <strong class="block text-xs font-medium text-slate-900 dark:text-slate-100">
                  Suppress Auto Customer Invoice
                </strong>
                <span class="text-xs text-slate-500 dark:text-slate-400">
                  Prevent automated $0 homeowner invoices on covered warranty/recall tickets
                </span>
              </span>
            </label>

            <label class="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.match_when_warranty_number_present}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    match_when_warranty_number_present: (e.target as HTMLInputElement).checked,
                  }))
                }
              />
              <span class="min-w-0">
                <strong class="block text-xs font-medium text-slate-900 dark:text-slate-100">
                  Warranty # Fallback Trigger
                </strong>
                <span class="text-xs text-slate-500 dark:text-slate-400">
                  Match if a ticket has a Warranty # and no Dispatch Source matched first
                </span>
              </span>
            </label>

            <label class="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.active}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, active: (e.target as HTMLInputElement).checked }))
                }
              />
              <span class="min-w-0">
                <strong class="block text-xs font-medium text-slate-900 dark:text-slate-100">
                  Profile Active
                </strong>
                <span class="text-xs text-slate-500 dark:text-slate-400">
                  Available for auto-triggering and ticket payer selection
                </span>
              </span>
            </label>
          </div>

          <div class="form-group">
            <label htmlFor="payer-notes">Internal Portal / Billing Notes</label>
            <textarea
              id="payer-notes"
              rows={2}
              class="input"
              placeholder="Portal login reminders, labor code guidelines, etc."
              value={draft.notes}
              onInput={(e) => setDraft((d) => ({ ...d, notes: (e.target as HTMLTextAreaElement).value }))}
            />
          </div>

          <div class="modal-actions">
            <button
              type="button"
              class="btn"
              disabled={savingPayer}
              onClick={() => setModalOpen(false)}
            >
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={savingPayer}>
              {savingPayer ? "Saving..." : editingPayer ? "Save Payer Profile" : "Create Payer Profile"}
            </button>
          </div>
        </form>
      </PortalModal>
    </div>
  );
}
