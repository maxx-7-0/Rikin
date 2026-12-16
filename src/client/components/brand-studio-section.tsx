import { useRef, useState } from "preact/hooks";
import {
  Check,
  FileText,
  Globe,
  ImagePlus,
  Monitor,
  Moon,
  RotateCcw,
  Sun,
  Trash2,
  Upload,
} from "lucide-preact";
import { api } from "../api";
import {
  BRAND_ACCENT_SWATCHES,
  computeAccentPalette,
  isValidHexColor,
  prepareBrandImageUpload,
} from "../branding";
import type { WorkspaceSettings } from "../types";
import { BrandLogo } from "./brand-logo";

type BrandSlot = "logo_light" | "logo_dark" | "favicon";
type PreviewSurface = "light" | "dark" | "tab" | "document";

const SLOT_META: Array<{
  slot: BrandSlot;
  title: string;
  hint: string;
  surfaceClass: string;
}> = [
  {
    slot: "logo_light",
    title: "Light Mode & Print Logo",
    hint: "Used in light sidebar, login screen, Customer Portal, quotes, invoices, and PDF reports. PNG, SVG, or WebP (max 2 MB).",
    surfaceClass: "brand-dropzone-light",
  },
  {
    slot: "logo_dark",
    title: "Dark Mode Logo",
    hint: "Displayed when staff switch to dark theme. Automatically falls back to your Light Mode logo if left empty.",
    surfaceClass: "brand-dropzone-dark",
  },
  {
    slot: "favicon",
    title: "Browser Favicon & App Icon",
    hint: "Square mark for browser tabs, collapsed sidebar, iOS Home Screen (180px PNG), and installable PWA icons (192px & 512px PNG).",
    surfaceClass: "brand-dropzone-light is-square",
  },
];

export function BrandStudioSection({
  workspace,
  wsForm,
  setWsForm,
  onWorkspaceUpdated,
  onError,
  onSavedMessage,
}: {
  workspace: WorkspaceSettings;
  wsForm: WorkspaceSettings;
  setWsForm: (next: WorkspaceSettings) => void;
  onWorkspaceUpdated: () => Promise<void>;
  onError: (msg: string) => void;
  onSavedMessage: (msg: string) => void;
}) {
  const [uploadingSlot, setUploadingSlot] = useState<BrandSlot | null>(null);
  const [deletingSlot, setDeletingSlot] = useState<BrandSlot | null>(null);
  const [confirmRemoveSlot, setConfirmRemoveSlot] = useState<BrandSlot | null>(null);
  const [dragSlot, setDragSlot] = useState<BrandSlot | null>(null);
  const [previewMode, setPreviewMode] = useState<PreviewSurface>("light");

  const fileInputsRef = useRef<Record<BrandSlot, HTMLInputElement | null>>({
    logo_light: null,
    logo_dark: null,
    favicon: null,
  });

  const getSlotUrl = (slot: BrandSlot): string | null => {
    if (slot === "logo_light") return workspace.logo_light_url || null;
    if (slot === "logo_dark") return workspace.logo_dark_url || null;
    return workspace.favicon_url || null;
  };

  const handleUploadFile = async (slot: BrandSlot, file: File) => {
    setUploadingSlot(slot);
    setConfirmRemoveSlot(null);
    try {
      const prepared = await prepareBrandImageUpload(file, slot);
      await api("POST", "/api/admin/branding/asset", {
        slot,
        filename: prepared.filename,
        mime_type: prepared.mime_type,
        data_base64: prepared.data_base64,
        ...(prepared.icon_180_base64 ? { icon_180_base64: prepared.icon_180_base64 } : {}),
        ...(prepared.icon_192_base64 ? { icon_192_base64: prepared.icon_192_base64 } : {}),
        ...(prepared.icon_512_base64 ? { icon_512_base64: prepared.icon_512_base64 } : {}),
      });
      await onWorkspaceUpdated();
      const label = SLOT_META.find((m) => m.slot === slot)?.title || "Brand asset";
      onSavedMessage(
        slot === "favicon"
          ? `${label} uploaded and companion mobile icons generated.`
          : `${label} uploaded and applied across the workspace.`,
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setUploadingSlot(null);
      const input = fileInputsRef.current[slot];
      if (input) input.value = "";
    }
  };

  const handleDeleteSlot = async (slot: BrandSlot) => {
    setDeletingSlot(slot);
    try {
      await api("DELETE", `/api/admin/branding/asset/${slot}`);
      await onWorkspaceUpdated();
      setConfirmRemoveSlot(null);
      const label = SLOT_META.find((m) => m.slot === slot)?.title || "Brand asset";
      onSavedMessage(`${label} removed; workspace reverted to default mark.`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setDeletingSlot(null);
    }
  };

  const activeAccent = isValidHexColor(wsForm.brand_accent_color)
    ? wsForm.brand_accent_color!
    : "#2563eb";
  const accentPalette = computeAccentPalette(activeAccent, previewMode === "dark" ? "dark" : "light");
  const companyLabel = (wsForm.company_name || workspace.company_name || "Rikin").trim();
  const titleSuffix = (wsForm.browser_title_suffix || "").trim();
  const tabPreviewTitle = ["Dispatch Board", companyLabel, titleSuffix].filter(Boolean).join(" · ");

  return (
    <section class="settings-card settings-card-full">
      <div class="settings-card-head">
        <ImagePlus size={18} />
        <div>
          <h2>Software Logo, Favicon &amp; Brand Theme</h2>
          <p class="text-muted">
            Upload PNG, SVG, or WebP logos for Light and Dark themes, customize the browser favicon and mobile app icon, and choose your primary brand accent color.
          </p>
        </div>
      </div>

      <div class="brand-studio-grid">
        {/* Left: Upload Dropzones */}
        <div class="brand-upload-stack">
          {SLOT_META.map((meta) => {
            const currentUrl = getSlotUrl(meta.slot);
            const isUploading = uploadingSlot === meta.slot;
            const isDeleting = deletingSlot === meta.slot;
            const isDragging = dragSlot === meta.slot;

            return (
              <div
                key={meta.slot}
                class={`brand-slot-card${isDragging ? " is-dragging" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragSlot(meta.slot);
                }}
                onDragLeave={() => setDragSlot((prev) => (prev === meta.slot ? null : prev))}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragSlot(null);
                  const file = e.dataTransfer?.files?.[0];
                  if (file) void handleUploadFile(meta.slot, file);
                }}
              >
                <div class={`brand-slot-preview ${meta.surfaceClass}`}>
                  {currentUrl ? (
                    <img
                      src={currentUrl}
                      alt={meta.title}
                      referrerPolicy="no-referrer"
                      class={meta.slot === "favicon" ? "brand-slot-img-square" : "brand-slot-img-wide"}
                    />
                  ) : (
                    <div class="brand-slot-default-wrapper">
                      <img
                        src="/assets/aistudio/1797393625025_5df67f48.jpg"
                        alt="Default platform logo"
                        class="brand-slot-default-img"
                      />
                      <span class="brand-slot-default-tag">Default Mark</span>
                    </div>
                  )}
                </div>

                <div class="brand-slot-body">
                  <div class="brand-slot-title-row">
                    <strong>{meta.title}</strong>
                    {currentUrl ? (
                      <span class="brand-slot-status">Custom Active</span>
                    ) : (
                      <span class="brand-slot-status brand-slot-status-default">Default Mark</span>
                    )}
                  </div>
                  <p class="text-muted">{meta.hint}</p>

                  <div class="brand-slot-actions">
                    <input
                      ref={(el) => {
                        fileInputsRef.current[meta.slot] = el;
                      }}
                      type="file"
                      accept=".png,.svg,.webp,image/png,image/svg+xml,image/webp"
                      style={{ display: "none" }}
                      onChange={(e) => {
                        const file = (e.target as HTMLInputElement).files?.[0];
                        if (file) void handleUploadFile(meta.slot, file);
                      }}
                    />
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={isUploading || isDeleting}
                      onClick={() => fileInputsRef.current[meta.slot]?.click()}
                    >
                      <Upload size={13} />
                      {isUploading ? "Uploading..." : currentUrl ? "Replace Custom Logo" : "Upload Custom Logo"}
                    </button>

                    {currentUrl &&
                      (confirmRemoveSlot === meta.slot ? (
                        <span class="inline-confirm-group">
                          <button
                            type="button"
                            class="btn btn-sm btn-danger"
                            disabled={isDeleting}
                            onClick={() => void handleDeleteSlot(meta.slot)}
                          >
                            {isDeleting ? "Removing..." : "Confirm Remove"}
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => setConfirmRemoveSlot(null)}
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={isUploading || isDeleting}
                          onClick={() => setConfirmRemoveSlot(meta.slot)}
                        >
                          <Trash2 size={13} /> Remove
                        </button>
                      ))}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Right: Live Multi-Surface Brand Preview + Accent Picker */}
        <div class="brand-preview-column">
          <div class="brand-preview-panel">
            <div class="brand-preview-header">
              <span class="brand-preview-label">Live Surface Preview</span>
              <div class="brand-preview-tabs" role="tablist" aria-label="Brand preview surfaces">
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewMode === "light"}
                  class={`brand-preview-tab${previewMode === "light" ? " active" : ""}`}
                  onClick={() => setPreviewMode("light")}
                >
                  <Sun size={12} /> Light
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewMode === "dark"}
                  class={`brand-preview-tab${previewMode === "dark" ? " active" : ""}`}
                  onClick={() => setPreviewMode("dark")}
                >
                  <Moon size={12} /> Dark
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewMode === "tab"}
                  class={`brand-preview-tab${previewMode === "tab" ? " active" : ""}`}
                  onClick={() => setPreviewMode("tab")}
                >
                  <Globe size={12} /> Browser Tab
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewMode === "document"}
                  class={`brand-preview-tab${previewMode === "document" ? " active" : ""}`}
                  onClick={() => setPreviewMode("document")}
                >
                  <FileText size={12} /> Invoice / Print
                </button>
              </div>
            </div>

            {(previewMode === "light" || previewMode === "dark") && (
              <div class={`brand-mockup-shell ${previewMode === "dark" ? "is-dark" : "is-light"}`}>
                <div class="brand-mockup-sidebar">
                  <div class="brand-mockup-brand-row">
                    <BrandLogo
                      branding={{ ...workspace, company_name: companyLabel }}
                      variant="sidebar"
                      themeOverride={previewMode}
                    />
                    <span class="brand-mockup-company">{companyLabel}</span>
                  </div>
                  <div class="brand-mockup-nav-list">
                    <div
                      class="brand-mockup-nav-active"
                      style={{
                        background: accentPalette.tint,
                        color: accentPalette.accent,
                      }}
                    >
                      Dispatch Board
                    </div>
                    <div class="brand-mockup-nav-item">Jobs &amp; Tickets</div>
                    <div class="brand-mockup-nav-item">Customers</div>
                  </div>
                  <button
                    type="button"
                    class="brand-mockup-cta"
                    style={{
                      background: accentPalette.accent,
                      color: accentPalette.onAccent,
                    }}
                  >
                    + Quick Intake
                  </button>
                </div>
                <div class="brand-mockup-stage">
                  <div class="brand-mockup-login-card">
                    <BrandLogo
                      branding={{ ...workspace, company_name: companyLabel }}
                      variant="login"
                      themeOverride={previewMode}
                    />
                    <strong>{companyLabel}</strong>
                    <span>{wsForm.company_tagline || "Field Service Operations"}</span>
                    <div
                      class="brand-mockup-btn-pill"
                      style={{
                        background: accentPalette.accent,
                        color: accentPalette.onAccent,
                      }}
                    >
                      Sign In
                    </div>
                  </div>
                </div>
              </div>
            )}

            {previewMode === "tab" && (
              <div class="brand-mockup-browser">
                <div class="brand-mockup-tab-bar">
                  <div class="brand-mockup-tab-active">
                    {workspace.favicon_url ? (
                      <img src={workspace.favicon_url} alt="Favicon" class="brand-mockup-favicon" />
                    ) : (
                      <Monitor size={13} />
                    )}
                    <span class="brand-mockup-tab-text">{tabPreviewTitle}</span>
                  </div>
                </div>
                <div class="brand-mockup-address-bar">
                  <Globe size={12} />
                  <span class="mono-num">
                    {typeof window !== "undefined" ? window.location.origin : "https://app.company.com"}/dispatch
                  </span>
                </div>
                <div class="brand-mockup-pwa-row">
                  <div class="brand-mockup-app-icon" style={{ borderColor: accentPalette.accent }}>
                    {workspace.app_icon_192_url || workspace.favicon_url ? (
                      <img
                        src={workspace.app_icon_192_url || workspace.favicon_url || ""}
                        alt="App icon"
                      />
                    ) : (
                      <Monitor size={18} />
                    )}
                  </div>
                  <div>
                    <strong>{companyLabel.slice(0, 12)}</strong>
                    <div class="text-muted">Mobile Home Screen &amp; PWA Shortcut</div>
                  </div>
                </div>
              </div>
            )}

            {previewMode === "document" && (
              <div class="brand-mockup-document">
                <div class="brand-mockup-doc-head" style={{ borderBottomColor: accentPalette.accent }}>
                  <div class="brand-mockup-doc-left">
                    <BrandLogo
                      branding={{ ...workspace, company_name: companyLabel }}
                      variant="document"
                      forceLightSurface
                    />
                    <div>
                      <strong>{companyLabel}</strong>
                      <div>{wsForm.company_tagline || "Field Service Operations"}</div>
                      {(wsForm.support_phone || wsForm.support_email) && (
                        <div>{[wsForm.support_phone, wsForm.support_email].filter(Boolean).join(" · ")}</div>
                      )}
                    </div>
                  </div>
                  <div class="brand-mockup-doc-right">
                    <span style={{ color: accentPalette.accent }}>INVOICE</span>
                    <strong class="mono-num">{wsForm.invoice_prefix || "INV"}-1042</strong>
                  </div>
                </div>
                <div class="brand-mockup-doc-lines">
                  <div>
                    <span>Precision Diagnostic &amp; Repair</span>
                    <span class="tabular-nums">{wsForm.currency_symbol || "$"}189.00</span>
                  </div>
                  <div>
                    <span>Customer Portal &amp; KPI Report Header</span>
                    <span class="tabular-nums">Branded</span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Primary Accent Color + Tab Title Suffix */}
          <div class="brand-theme-controls">
            <div class="form-group">
              <label htmlFor="ws-accent-hex">Primary Brand Accent Color</label>
              <div class="brand-accent-row">
                <input
                  type="color"
                  aria-label="Pick brand accent color"
                  class="brand-color-picker"
                  value={activeAccent}
                  onInput={(e) =>
                    setWsForm({
                      ...wsForm,
                      brand_accent_color: (e.target as HTMLInputElement).value.toLowerCase(),
                    })
                  }
                />
                <input
                  id="ws-accent-hex"
                  type="text"
                  maxLength={7}
                  class="mono-num brand-hex-input"
                  placeholder="Default (user preset)"
                  value={wsForm.brand_accent_color || ""}
                  onInput={(e) =>
                    setWsForm({
                      ...wsForm,
                      brand_accent_color: (e.target as HTMLInputElement).value.trim(),
                    })
                  }
                />
                {wsForm.brand_accent_color && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    title="Reset to personal user accent preset"
                    onClick={() => setWsForm({ ...wsForm, brand_accent_color: "" })}
                  >
                    <RotateCcw size={13} /> Reset
                  </button>
                )}
              </div>
              <div class="brand-swatch-row">
                {BRAND_ACCENT_SWATCHES.map((sw) => {
                  const selected =
                    (wsForm.brand_accent_color || "").toLowerCase() === sw.hex.toLowerCase();
                  return (
                    <button
                      key={sw.hex}
                      type="button"
                      class={`brand-swatch-btn${selected ? " is-selected" : ""}`}
                      title={`${sw.name} (${sw.hex})`}
                      style={{ background: sw.hex }}
                      onClick={() => setWsForm({ ...wsForm, brand_accent_color: sw.hex })}
                    >
                      {selected && <Check size={12} color="#ffffff" />}
                    </button>
                  );
                })}
                <span class="text-muted tabular-nums" style={{ fontSize: "12px", marginLeft: "4px" }}>
                  {isValidHexColor(wsForm.brand_accent_color)
                    ? `Contrast ${accentPalette.contrastRatio.toFixed(1)}:1`
                    : "Using individual user preset"}
                </span>
              </div>
            </div>

            <div class="form-group">
              <label htmlFor="ws-title-suffix">Browser Tab Title Suffix</label>
              <input
                id="ws-title-suffix"
                type="text"
                maxLength={80}
                placeholder="e.g. Dispatch & Customer Portal"
                value={wsForm.browser_title_suffix || ""}
                onInput={(e) =>
                  setWsForm({
                    ...wsForm,
                    browser_title_suffix: (e.target as HTMLInputElement).value,
                  })
                }
              />
              <span class="text-muted" style={{ fontSize: "12px" }}>
                Appended to every browser tab title alongside the active page and company name. Click Save Branding &amp; Defaults below to publish accent &amp; title changes.
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
