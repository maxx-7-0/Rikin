import { useEffect, useState } from "preact/hooks";
import { Receipt, Save } from "lucide-preact";
import { api } from "../../api";
import type { WorkspaceSettings } from "../../types";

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

  useEffect(() => {
    setWsForm(workspace);
  }, [workspace]);

  const handleSave = async (e: Event) => {
    e.preventDefault();
    setSaving(true);
    onSavedBanner(null);
    try {
      await api<WorkspaceSettings>("PUT", "/api/settings/workspace", {
        company_name: (workspace.company_name || "Rikin").trim() || "Rikin",
        company_tagline: (workspace.company_tagline || "").trim(),
        support_phone: (workspace.support_phone || "").trim(),
        support_email: (workspace.support_email || "").trim(),
        default_tax_rate: Number(wsForm.default_tax_rate) || 0,
        credit_before_tax_default: wsForm.credit_before_tax_default !== false,
        default_payment_terms_days: Math.max(0, Math.round(Number(wsForm.default_payment_terms_days) || 0)),
        currency_symbol: wsForm.currency_symbol.trim() || "$",
        job_prefix: wsForm.job_prefix.trim().toUpperCase(),
        invoice_prefix: wsForm.invoice_prefix.trim().toUpperCase(),
        quote_prefix: wsForm.quote_prefix.trim().toUpperCase(),
        brand_accent_color: (workspace.brand_accent_color || "").trim().toLowerCase(),
        browser_title_suffix: (workspace.browser_title_suffix || "").trim(),
      });
      await onWorkspaceUpdated();
      onSavedBanner("Billing, tax rules, currency, and document numbering prefixes saved.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="settings-grid">
      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <Receipt size={18} />
          <div>
            <h2>Billing, Tax &amp; Numbering Defaults</h2>
            <p class="text-muted">
              Pre-fills tax rates, credit tax calculations, payment terms, currency symbols, and document ID prefixes on new jobs, quotes, and invoices.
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

            <div class="form-group full-width" style={{ gridColumn: "1 / -1" }}>
              <label class="checkbox-label" style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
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

          <div class="settings-form-grid cols-3">
            <div class="form-group">
              <label htmlFor="ws-job-prefix">Job ID Prefix</label>
              <input
                id="ws-job-prefix"
                type="text"
                maxLength={8}
                pattern="[A-Z0-9]{2,8}"
                class="mono-num"
                value={wsForm.job_prefix}
                onInput={(e) =>
                  setWsForm({
                    ...wsForm,
                    job_prefix: (e.target as HTMLInputElement).value.toUpperCase().replace(/[^A-Z0-9]/g, ""),
                  })
                }
              />
            </div>
            <div class="form-group">
              <label htmlFor="ws-inv-prefix">Invoice ID Prefix</label>
              <input
                id="ws-inv-prefix"
                type="text"
                maxLength={8}
                pattern="[A-Z0-9]{2,8}"
                class="mono-num"
                value={wsForm.invoice_prefix}
                onInput={(e) =>
                  setWsForm({
                    ...wsForm,
                    invoice_prefix: (e.target as HTMLInputElement).value.toUpperCase().replace(/[^A-Z0-9]/g, ""),
                  })
                }
              />
            </div>
            <div class="form-group">
              <label htmlFor="ws-quo-prefix">Quote ID Prefix</label>
              <input
                id="ws-quo-prefix"
                type="text"
                maxLength={8}
                pattern="[A-Z0-9]{2,8}"
                class="mono-num"
                value={wsForm.quote_prefix}
                onInput={(e) =>
                  setWsForm({
                    ...wsForm,
                    quote_prefix: (e.target as HTMLInputElement).value.toUpperCase().replace(/[^A-Z0-9]/g, ""),
                  })
                }
              />
            </div>
          </div>

          <div class="settings-actions">
            <button type="submit" class="btn btn-primary" disabled={saving}>
              <Save size={15} /> {saving ? "Saving..." : "Save Billing & Numbering"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
