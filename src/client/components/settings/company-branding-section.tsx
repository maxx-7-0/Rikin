import { useEffect, useState } from "preact/hooks";
import { Building2, RotateCcw, Save } from "lucide-preact";
import { api } from "../../api";
import { isValidHexColor } from "../../branding";
import type { WorkspaceSettings } from "../../types";
import { BrandStudioSection } from "../brand-studio-section";

export function CompanyBrandingSection({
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

  const isDirty =
    (wsForm.company_name || "") !== (workspace.company_name || "") ||
    (wsForm.company_tagline || "") !== (workspace.company_tagline || "") ||
    (wsForm.support_phone || "") !== (workspace.support_phone || "") ||
    (wsForm.support_email || "") !== (workspace.support_email || "") ||
    (wsForm.brand_accent_color || "").trim().toLowerCase() !==
      (workspace.brand_accent_color || "").trim().toLowerCase() ||
    (wsForm.browser_title_suffix || "") !== (workspace.browser_title_suffix || "");

  const handleSave = async (e?: Event) => {
    e?.preventDefault();
    const rawAccent = (wsForm.brand_accent_color || "").trim();
    if (rawAccent && !isValidHexColor(rawAccent)) {
      onError("Brand accent color must be a valid #RRGGBB hex value or left empty for user presets.");
      return;
    }
    setSaving(true);
    onSavedBanner(null);
    try {
      await api<WorkspaceSettings>("PUT", "/api/settings/workspace", {
        company_name: wsForm.company_name.trim() || "Rikin",
        company_tagline: wsForm.company_tagline.trim(),
        support_phone: wsForm.support_phone.trim(),
        support_email: wsForm.support_email.trim(),
        default_tax_rate: Number(workspace.default_tax_rate) || 0,
        credit_before_tax_default: workspace.credit_before_tax_default !== false,
        default_payment_terms_days: Math.max(0, Math.round(Number(workspace.default_payment_terms_days) || 0)),
        currency_symbol: (workspace.currency_symbol || "$").trim() || "$",
        job_prefix: (workspace.job_prefix || "JOB").trim().toUpperCase(),
        invoice_prefix: (workspace.invoice_prefix || "INV").trim().toUpperCase(),
        quote_prefix: (workspace.quote_prefix || "QUO").trim().toUpperCase(),
        brand_accent_color: rawAccent ? rawAccent.toLowerCase() : "",
        browser_title_suffix: (wsForm.browser_title_suffix || "").trim(),
      });
      await onWorkspaceUpdated();
      onSavedBanner("Company branding, accent color, browser title, and contact identity saved.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class={`settings-grid${isDirty ? " has-sticky-save-bar" : ""}`}>
      <BrandStudioSection
        workspace={workspace}
        wsForm={wsForm}
        setWsForm={setWsForm}
        onWorkspaceUpdated={onWorkspaceUpdated}
        onError={onError}
        onSavedMessage={(msg) => onSavedBanner(msg)}
      />

      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <Building2 size={18} />
          <div>
            <h2>Company Identity &amp; Portal Contact</h2>
            <p class="text-muted">
              Displayed in the workspace header, login screen, PDF documents, and zero-login Customer Portal.
            </p>
          </div>
        </div>

        <form class="settings-form" onSubmit={(e) => void handleSave(e)}>
          <div class="settings-form-grid">
            <div class="form-group">
              <label htmlFor="ws-company-name">Company Name</label>
              <input
                id="ws-company-name"
                type="text"
                required
                maxLength={80}
                value={wsForm.company_name}
                onInput={(e) => setWsForm({ ...wsForm, company_name: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group">
              <label htmlFor="ws-tagline">Header Tagline / Portal Subtitle</label>
              <input
                id="ws-tagline"
                type="text"
                maxLength={120}
                value={wsForm.company_tagline}
                onInput={(e) => setWsForm({ ...wsForm, company_tagline: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group">
              <label htmlFor="ws-phone">Support Phone</label>
              <input
                id="ws-phone"
                type="tel"
                maxLength={40}
                placeholder="(555) 010-2400"
                value={wsForm.support_phone}
                onInput={(e) => setWsForm({ ...wsForm, support_phone: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group">
              <label htmlFor="ws-email">Support Email</label>
              <input
                id="ws-email"
                type="email"
                maxLength={120}
                placeholder="dispatch@company.com"
                value={wsForm.support_email}
                onInput={(e) => setWsForm({ ...wsForm, support_email: (e.target as HTMLInputElement).value })}
              />
            </div>
          </div>

          <div class="settings-actions">
            <button type="submit" class="btn btn-primary" disabled={saving || !isDirty}>
              <Save size={15} /> {saving ? "Saving..." : "Save Branding & Identity"}
            </button>
            {isDirty && (
              <button
                type="button"
                class="btn"
                disabled={saving}
                onClick={() => setWsForm(workspace)}
              >
                <RotateCcw size={14} /> Discard Changes
              </button>
            )}
          </div>
        </form>
      </section>

      {isDirty && (
        <div class="settings-sticky-save-bar" role="region" aria-label="Unsaved branding changes">
          <div class="settings-sticky-save-copy">
            <strong>Unsaved changes</strong>
            <span class="text-muted">Publish your branding, accent color, or company identity updates.</span>
          </div>
          <div class="action-btns">
            <button
              type="button"
              class="btn btn-sm"
              disabled={saving}
              onClick={() => setWsForm(workspace)}
            >
              Discard
            </button>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              <Save size={14} /> {saving ? "Saving..." : "Save Changes"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
