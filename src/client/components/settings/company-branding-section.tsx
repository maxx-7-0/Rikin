import { useEffect, useState } from "preact/hooks";
import { Building2, RotateCcw, Save, ShieldCheck } from "lucide-preact";
import { api } from "../../api";
import { isValidHexColor } from "../../branding";
import type { WorkspaceSettings } from "../../types";
import { BrandStudioSection } from "../brand-studio-section";

const COMMON_TIMEZONES = [
  { value: "", label: "Use browser / system timezone" },
  { value: "America/New_York", label: "Eastern Time (America/New_York)" },
  { value: "America/Chicago", label: "Central Time (America/Chicago)" },
  { value: "America/Denver", label: "Mountain Time (America/Denver)" },
  { value: "America/Phoenix", label: "Arizona — No DST (America/Phoenix)" },
  { value: "America/Los_Angeles", label: "Pacific Time (America/Los_Angeles)" },
  { value: "America/Anchorage", label: "Alaska Time (America/Anchorage)" },
  { value: "Pacific/Honolulu", label: "Hawaii Time (Pacific/Honolulu)" },
  { value: "America/Toronto", label: "Canada Eastern (America/Toronto)" },
  { value: "America/Vancouver", label: "Canada Pacific (America/Vancouver)" },
  { value: "Europe/London", label: "UK / GMT (Europe/London)" },
  { value: "Australia/Sydney", label: "Australia Eastern (Australia/Sydney)" },
  { value: "UTC", label: "UTC" },
];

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
    (wsForm.company_address || "") !== (workspace.company_address || "") ||
    (wsForm.company_timezone || "") !== (workspace.company_timezone || "") ||
    (wsForm.company_business_hours || "") !== (workspace.company_business_hours || "") ||
    (wsForm.company_license_number || "") !== (workspace.company_license_number || "") ||
    (wsForm.company_epa_number || "") !== (workspace.company_epa_number || "") ||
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
        company_address: (wsForm.company_address || "").trim(),
        company_timezone: (wsForm.company_timezone || "").trim(),
        company_business_hours: (wsForm.company_business_hours || "").trim(),
        company_license_number: (wsForm.company_license_number || "").trim(),
        company_epa_number: (wsForm.company_epa_number || "").trim(),
        brand_accent_color: rawAccent ? rawAccent.toLowerCase() : "",
        browser_title_suffix: (wsForm.browser_title_suffix || "").trim(),
      });
      await onWorkspaceUpdated();
      onSavedBanner("Company branding, contact identity, and legal dispatch metadata saved.");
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

          <div class="settings-form-divider" />

          <div class="settings-card-head" style={{ marginBottom: 4 }}>
            <ShieldCheck size={17} />
            <div>
              <h3 style={{ margin: 0, fontSize: "15px" }}>Company Legal &amp; Dispatch Metadata</h3>
              <p class="text-muted" style={{ margin: "2px 0 0", fontSize: "12.5px" }}>
                Automatically printed on PDF quotes, invoices, and Service Reports whenever populated.
              </p>
            </div>
          </div>

          <div class="settings-form-grid">
            <div class="form-group" style={{ gridColumn: "1 / -1" }}>
              <label htmlFor="ws-company-address">Physical Business Address</label>
              <input
                id="ws-company-address"
                type="text"
                maxLength={240}
                placeholder="742 Industrial Pkwy, Suite 210, Austin, TX 78701"
                value={wsForm.company_address || ""}
                onInput={(e) => setWsForm({ ...wsForm, company_address: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group">
              <label htmlFor="ws-company-timezone">Timezone</label>
              <select
                id="ws-company-timezone"
                value={wsForm.company_timezone || ""}
                onChange={(e) => setWsForm({ ...wsForm, company_timezone: (e.target as HTMLSelectElement).value })}
              >
                {COMMON_TIMEZONES.map((tz) => (
                  <option key={tz.value || "system"} value={tz.value}>
                    {tz.label}
                  </option>
                ))}
                {wsForm.company_timezone &&
                  !COMMON_TIMEZONES.some((tz) => tz.value === wsForm.company_timezone) && (
                    <option value={wsForm.company_timezone}>{wsForm.company_timezone}</option>
                  )}
              </select>
            </div>
            <div class="form-group">
              <label htmlFor="ws-business-hours">Default Business Hours</label>
              <input
                id="ws-business-hours"
                type="text"
                maxLength={160}
                placeholder="Mon–Fri 8:00 AM – 6:00 PM · Sat 9:00 AM – 2:00 PM"
                value={wsForm.company_business_hours || ""}
                onInput={(e) => setWsForm({ ...wsForm, company_business_hours: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group">
              <label htmlFor="ws-license-num">State Contractor / HVAC License Number</label>
              <input
                id="ws-license-num"
                type="text"
                maxLength={80}
                class="mono-num"
                placeholder="e.g. TACLA-48219C"
                value={wsForm.company_license_number || ""}
                onInput={(e) => setWsForm({ ...wsForm, company_license_number: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group">
              <label htmlFor="ws-epa-num">EPA Certification Number</label>
              <input
                id="ws-epa-num"
                type="text"
                maxLength={80}
                class="mono-num"
                placeholder="e.g. EPA-608-UNIV-99214"
                value={wsForm.company_epa_number || ""}
                onInput={(e) => setWsForm({ ...wsForm, company_epa_number: (e.target as HTMLInputElement).value })}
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
            <span class="text-muted">Publish your branding, accent color, contact identity, or legal metadata updates.</span>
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
