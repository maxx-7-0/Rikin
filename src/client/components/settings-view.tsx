import { useEffect, useState } from "preact/hooks";
import {
  Bell,
  Building2,
  CheckCircle2,
  CreditCard,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  LogOut,
  Map as MapIcon,
  MessageSquarePlus,
  Monitor,
  Moon,
  Palette,
  Plus,
  Save,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Trash2,
  Wrench,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { refreshMapConfig } from "../maps/google-loader";
import {
  ACCENT_OPTIONS,
  loadDisplayPreferences,
  saveDisplayPreferences,
  subscribeDisplayPreferences,
  type AccentPreset,
  type DensityMode,
  type DisplayPreferences,
  type ThemeMode,
} from "../preferences";
import type { QuickNotePreset, StaffRole, WorkspaceSettings } from "../types";
import type { AuthStatusState } from "./auth-modal";
import { ServiceTypeList } from "./service-type-list";
import { ConfirmDeleteModal } from "./confirm-delete-modal";

export type SettingsTab = "appearance" | "branding" | "services" | "field" | "access";

interface MapSettingsResponse {
  preferredProvider: "osm" | "google";
  activeProvider: "osm" | "google";
  hasSavedKey: boolean;
  hasEnvKey: boolean;
}

interface WebhookDelivery {
  id: string;
  event_type: string;
  target_url: string;
  status: string;
  response_code: number;
  error_message: string;
  created_at: string;
}

interface WebhookSettingsResponse {
  hasEnvWebhook: boolean;
  hasSavedWebhook: boolean;
  activeConfigured: boolean;
  deliveries: WebhookDelivery[];
}

interface PaymentSettingsResponse {
  stripeConfigured: boolean;
  hasSavedStripeKey: boolean;
  hasEnvStripeKey: boolean;
  webhookSecretConfigured: boolean;
  hasSavedWebhookSecret: boolean;
  hasEnvWebhookSecret: boolean;
}

interface StaffMember {
  id: string;
  name: string;
  role: StaffRole;
  technician_id: string | null;
  technician_name: string | null;
  active: number;
}

const SETTINGS_TABS: Array<{ id: SettingsTab; label: string; icon: typeof Palette }> = [
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "branding", label: "Branding & Defaults", icon: Building2 },
  { id: "services", label: "Service Types", icon: Wrench },
  { id: "field", label: "Field Tools & Webhooks", icon: SlidersHorizontal },
  { id: "access", label: "Access & PINs", icon: ShieldCheck },
];

export function SettingsView({
  initialTab = "appearance",
  authStatus,
  onOpenAuth,
  onLogout,
  onRefreshAuth,
}: {
  initialTab?: SettingsTab;
  authStatus: AuthStatusState;
  onOpenAuth: () => void;
  onLogout: () => Promise<void>;
  onRefreshAuth: () => Promise<void>;
}) {
  const { setError, technicianLookup, workspace, refreshWorkspace } = useApp();
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [prefs, setPrefs] = useState<DisplayPreferences>(() => loadDisplayPreferences());

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savingWorkspace, setSavingWorkspace] = useState(false);
  const [savedBanner, setSavedBanner] = useState<string | null>(null);

  // Workspace branding & financial defaults form
  const [wsForm, setWsForm] = useState<WorkspaceSettings>(workspace);

  const canManageAdmin = !authStatus.rbacEnabled || authStatus.user?.role === "admin";
  const visibleTabs = canManageAdmin
    ? SETTINGS_TABS
    : SETTINGS_TABS.filter((t) => t.id === "appearance");

  // Map settings (write-only server vault)
  const [provider, setProvider] = useState<"osm" | "google">("osm");
  const [activeProvider, setActiveProvider] = useState<"osm" | "google">("osm");
  const [hasSavedKey, setHasSavedKey] = useState(false);
  const [hasEnvKey, setHasEnvKey] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [editingMapsKey, setEditingMapsKey] = useState(false);

  // Field Quick-Note Presets
  const [presets, setPresets] = useState<QuickNotePreset[]>([]);
  const [newLabel, setNewLabel] = useState("");
  const [newContent, setNewContent] = useState("");
  const [addingPreset, setAddingPreset] = useState(false);

  // Webhooks (write-only server vault)
  const [webhookUrl, setWebhookUrl] = useState("");
  const [hasSavedWebhook, setHasSavedWebhook] = useState(false);
  const [hasEnvWebhook, setHasEnvWebhook] = useState(false);
  const [activeWebhookConfigured, setActiveWebhookConfigured] = useState(false);
  const [editingWebhook, setEditingWebhook] = useState(false);
  const [webhookDeliveries, setWebhookDeliveries] = useState<WebhookDelivery[]>([]);
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);

  // Stripe Customer Portal Payments (write-only server vault)
  const [stripeStatus, setStripeStatus] = useState<PaymentSettingsResponse | null>(null);
  const [stripeKeyInput, setStripeKeyInput] = useState("");
  const [showStripeKey, setShowStripeKey] = useState(false);
  const [editingStripeKey, setEditingStripeKey] = useState(false);
  const [stripeWebhookInput, setStripeWebhookInput] = useState("");
  const [showStripeWebhook, setShowStripeWebhook] = useState(false);
  const [editingStripeWebhook, setEditingStripeWebhook] = useState(false);
  const [savingStripe, setSavingStripe] = useState(false);

  // Staff RBAC
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [newStaff, setNewStaff] = useState({
    name: "",
    role: "dispatcher" as StaffRole,
    pin: "",
    technician_id: "",
  });
  const [addingStaff, setAddingStaff] = useState(false);
  const [removingBusy, setRemovingBusy] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<
    | { kind: "mapsKey"; label: string }
    | { kind: "webhookUrl"; label: string }
    | { kind: "stripeKey"; label: string }
    | { kind: "stripeWebhook"; label: string }
    | { kind: "preset"; id: string; label: string }
    | { kind: "staff"; id: string; label: string }
    | null
  >(null);

  useEffect(() => {
    setActiveTab(canManageAdmin ? initialTab : "appearance");
  }, [initialTab, canManageAdmin]);

  useEffect(() => {
    if (!canManageAdmin && activeTab !== "appearance") {
      setActiveTab("appearance");
    }
  }, [canManageAdmin, activeTab]);

  useEffect(() => {
    setWsForm(workspace);
  }, [workspace]);

  useEffect(() => subscribeDisplayPreferences(setPrefs), []);

  const loadSettings = async () => {
    if (!canManageAdmin) {
      setLoading(false);
      setStripeStatus(null);
      setStaff([]);
      setWebhookDeliveries([]);
      setPresets([]);
      return;
    }

    setLoading(true);
    try {
      const [mapsRes, notesRes, webhookRes, payRes] = await Promise.all([
        api<MapSettingsResponse>("GET", "/api/settings/maps"),
        api<{ presets: QuickNotePreset[] }>("GET", "/api/quick-notes"),
        api<WebhookSettingsResponse>("GET", "/api/settings/webhooks"),
        api<PaymentSettingsResponse>("GET", "/api/settings/payments"),
      ]);
      setProvider(mapsRes.preferredProvider);
      setActiveProvider(mapsRes.activeProvider);
      setHasSavedKey(mapsRes.hasSavedKey);
      setHasEnvKey(mapsRes.hasEnvKey);
      setEditingMapsKey(false);
      setApiKeyInput("");
      setPresets(notesRes.presets || []);
      setHasSavedWebhook(webhookRes.hasSavedWebhook);
      setHasEnvWebhook(webhookRes.hasEnvWebhook);
      setActiveWebhookConfigured(webhookRes.activeConfigured);
      setEditingWebhook(false);
      setWebhookUrl("");
      setWebhookDeliveries(webhookRes.deliveries || []);
      setStripeStatus(payRes);
      setEditingStripeKey(false);
      setEditingStripeWebhook(false);
      setStripeKeyInput("");
      setStripeWebhookInput("");

      try {
        const staffRes = await api<{ staff: StaffMember[] }>("GET", "/api/staff");
        setStaff(staffRes.staff || []);
      } catch {
        setStaff([]);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSettings();
  }, [authStatus.authenticated, authStatus.user?.role, authStatus.rbacEnabled]);

  const updateAppearance = (patch: Partial<DisplayPreferences>, msg: string) => {
    const next = saveDisplayPreferences(patch);
    setPrefs(next);
    setSavedBanner(msg);
  };

  const handleSaveWorkspace = async (e: Event) => {
    e.preventDefault();
    setSavingWorkspace(true);
    setSavedBanner(null);
    try {
      await api<WorkspaceSettings>("PUT", "/api/settings/workspace", {
        company_name: wsForm.company_name.trim() || "OpenFieldService",
        company_tagline: wsForm.company_tagline.trim(),
        support_phone: wsForm.support_phone.trim(),
        support_email: wsForm.support_email.trim(),
        default_tax_rate: Number(wsForm.default_tax_rate) || 0,
        default_payment_terms_days: Math.max(0, Math.round(Number(wsForm.default_payment_terms_days) || 0)),
        currency_symbol: wsForm.currency_symbol.trim() || "$",
        job_prefix: wsForm.job_prefix.trim().toUpperCase(),
        invoice_prefix: wsForm.invoice_prefix.trim().toUpperCase(),
        quote_prefix: wsForm.quote_prefix.trim().toUpperCase(),
      });
      await refreshWorkspace();
      setSavedBanner("Workspace branding, numbering prefixes, and pricing defaults saved.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingWorkspace(false);
    }
  };

  const handleSaveMaps = async (e: Event) => {
    e.preventDefault();
    setSaving(true);
    setSavedBanner(null);
    const submittedKey = apiKeyInput.trim();
    try {
      const res = await api<MapSettingsResponse>("PUT", "/api/settings/maps", {
        provider,
        ...(submittedKey ? { google_maps_api_key: submittedKey } : {}),
      });
      setProvider(res.preferredProvider);
      setActiveProvider(res.activeProvider);
      setHasSavedKey(res.hasSavedKey);
      setHasEnvKey(res.hasEnvKey);
      setApiKeyInput("");
      setShowKey(false);
      setEditingMapsKey(false);
      await refreshMapConfig(true);
      setSavedBanner(
        submittedKey
          ? "Saved — Google Maps API key encrypted on server and hidden from view."
          : res.activeProvider === "google"
            ? "Saved — Google Maps Platform is now active."
            : "Saved — using free OpenStreetMap, Leaflet & Nominatim (no API key required).",
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleClearSavedKey = async () => {
    setSaving(true);
    setSavedBanner(null);
    try {
      const res = await api<MapSettingsResponse>("PUT", "/api/settings/maps", {
        provider: "osm",
        clear_key: true,
      });
      setProvider(res.preferredProvider);
      setActiveProvider(res.activeProvider);
      setHasSavedKey(res.hasSavedKey);
      setHasEnvKey(res.hasEnvKey);
      setApiKeyInput("");
      setShowKey(false);
      setEditingMapsKey(false);
      await refreshMapConfig(true);
      setSavedBanner("Removed saved Google Maps API key and reverted to OpenStreetMap.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveWebhook = async (e: Event) => {
    e.preventDefault();
    const trimmed = webhookUrl.trim();
    if (!trimmed) return;
    setSavingWebhook(true);
    setSavedBanner(null);
    try {
      await api("PUT", "/api/settings/webhooks", { webhook_url: trimmed });
      const res = await api<WebhookSettingsResponse>("GET", "/api/settings/webhooks");
      setHasSavedWebhook(res.hasSavedWebhook);
      setHasEnvWebhook(res.hasEnvWebhook);
      setActiveWebhookConfigured(res.activeConfigured);
      setWebhookDeliveries(res.deliveries || []);
      setWebhookUrl("");
      setEditingWebhook(false);
      setSavedBanner("Webhook endpoint encrypted and saved on server — hidden from view.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleClearWebhook = async () => {
    setSavingWebhook(true);
    setSavedBanner(null);
    try {
      await api("PUT", "/api/settings/webhooks", { clear_webhook: true });
      const res = await api<WebhookSettingsResponse>("GET", "/api/settings/webhooks");
      setHasSavedWebhook(res.hasSavedWebhook);
      setHasEnvWebhook(res.hasEnvWebhook);
      setActiveWebhookConfigured(res.activeConfigured);
      setWebhookDeliveries(res.deliveries || []);
      setWebhookUrl("");
      setEditingWebhook(false);
      setSavedBanner("Removed saved webhook endpoint from server.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleSaveStripeField = async (kind: "key" | "webhook") => {
    const val = kind === "key" ? stripeKeyInput.trim() : stripeWebhookInput.trim();
    if (!val || savingStripe) return;
    setSavingStripe(true);
    setSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "PUT",
        "/api/settings/payments",
        kind === "key" ? { stripe_secret_key: val } : { stripe_webhook_secret: val },
      );
      setStripeStatus(res);
      if (kind === "key") {
        setStripeKeyInput("");
        setShowStripeKey(false);
        setEditingStripeKey(false);
        setSavedBanner("Stripe secret key encrypted and saved on server — hidden from view.");
      } else {
        setStripeWebhookInput("");
        setShowStripeWebhook(false);
        setEditingStripeWebhook(false);
        setSavedBanner("Stripe webhook secret encrypted and saved on server — hidden from view.");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingStripe(false);
    }
  };

  const handleClearStripeField = async (kind: "key" | "webhook") => {
    setSavingStripe(true);
    setSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "PUT",
        "/api/settings/payments",
        kind === "key" ? { clear_stripe_key: true } : { clear_webhook_secret: true },
      );
      setStripeStatus(res);
      if (kind === "key") {
        setStripeKeyInput("");
        setEditingStripeKey(false);
        setSavedBanner("Removed saved Stripe secret key from server.");
      } else {
        setStripeWebhookInput("");
        setEditingStripeWebhook(false);
        setSavedBanner("Removed saved Stripe webhook secret from server.");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingStripe(false);
    }
  };

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    setSavedBanner(null);
    try {
      await api("POST", "/api/settings/webhooks/test", {});
      const res = await api<WebhookSettingsResponse>("GET", "/api/settings/webhooks");
      setWebhookDeliveries(res.deliveries || []);
      setSavedBanner("Test job.scheduled webhook event logged and dispatched.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleAddStaff = async (e: Event) => {
    e.preventDefault();
    if (!newStaff.name.trim() || newStaff.pin.length < 4 || addingStaff) return;
    setAddingStaff(true);
    setSavedBanner(null);
    try {
      await api("POST", "/api/staff", {
        name: newStaff.name.trim(),
        role: newStaff.role,
        pin: newStaff.pin.trim(),
        technician_id: newStaff.role === "technician" ? newStaff.technician_id || null : null,
      });
      setNewStaff({ name: "", role: "dispatcher", pin: "", technician_id: "" });
      await onRefreshAuth();
      await loadSettings();
      setSavedBanner("Staff PIN account added.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setAddingStaff(false);
    }
  };

  const handleDeleteStaff = async (id: string) => {
    try {
      await api("DELETE", `/api/staff/${id}`);
      setStaff((prev) => prev.filter((s) => s.id !== id));
      await onRefreshAuth();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleAddPreset = async (e: Event) => {
    e.preventDefault();
    if (!newLabel.trim() || !newContent.trim() || addingPreset) return;
    setAddingPreset(true);
    try {
      const created = await api<QuickNotePreset>("POST", "/api/quick-notes", {
        label: newLabel.trim(),
        content: newContent.trim(),
      });
      setPresets((prev) => [...prev, created]);
      setNewLabel("");
      setNewContent("");
      setSavedBanner("Added field quick-note preset.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setAddingPreset(false);
    }
  };

  const handleDeletePreset = async (id: string) => {
    try {
      await api("DELETE", `/api/quick-notes/${id}`);
      setPresets((prev) => prev.filter((p) => p.id !== id));
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleConfirmRemoval = async () => {
    if (!pendingRemoval) return;
    setRemovingBusy(true);
    try {
      if (pendingRemoval.kind === "mapsKey") {
        await handleClearSavedKey();
      } else if (pendingRemoval.kind === "webhookUrl") {
        await handleClearWebhook();
      } else if (pendingRemoval.kind === "stripeKey") {
        await handleClearStripeField("key");
      } else if (pendingRemoval.kind === "stripeWebhook") {
        await handleClearStripeField("webhook");
      } else if (pendingRemoval.kind === "preset") {
        await handleDeletePreset(pendingRemoval.id);
      } else if (pendingRemoval.kind === "staff") {
        await handleDeleteStaff(pendingRemoval.id);
      }
      setPendingRemoval(null);
    } finally {
      setRemovingBusy(false);
    }
  };

  return (
    <div class="page settings-page">
      <div class="page-header">
        <div>
          <h1>{canManageAdmin ? "Settings & Customization" : "Appearance"}</h1>
          <p class="text-muted">
            {canManageAdmin
              ? "Personalize workspace appearance, company branding, service rates, API integrations, and staff permissions."
              : "Personalize workspace color mode, interface density, and accent color."}
          </p>
        </div>
        {!canManageAdmin && (
          <div class="page-header-right">
            <button type="button" class="btn btn-sm" onClick={onOpenAuth}>
              <KeyRound size={14} />{" "}
              {authStatus.authenticated ? "Switch to Admin PIN" : "Sign In with Admin PIN"}
            </button>
          </div>
        )}
      </div>

      {visibleTabs.length > 1 && (
        <nav class="settings-tabs" aria-label="Settings sections">
          {visibleTabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                class={`settings-tab-btn${active ? " active" : ""}`}
                aria-current={active ? "page" : undefined}
                onClick={() => {
                  setActiveTab(tab.id);
                  setSavedBanner(null);
                }}
              >
                <Icon size={15} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </nav>
      )}

      {savedBanner && (
        <div class="settings-saved-banner" role="status">
          <CheckCircle2 size={16} />
          <span>{savedBanner}</span>
        </div>
      )}

      {activeTab === "appearance" && (
        <div class="settings-grid">
          <section class="settings-card">
            <div class="settings-card-head">
              <Palette size={18} />
              <div>
                <h2>Color Mode</h2>
                <p class="text-muted">Switch between Swiss Slate Light, Dark, or follow your OS preference.</p>
              </div>
            </div>

            <div class="settings-choice-grid cols-3" role="radiogroup" aria-label="Theme mode">
              {[
                { id: "system" as ThemeMode, label: "System", sub: "Match device OS", icon: Monitor },
                { id: "light" as ThemeMode, label: "Light", sub: "Crisp Swiss paper", icon: Sun },
                { id: "dark" as ThemeMode, label: "Dark", sub: "Low-glare night slate", icon: Moon },
              ].map((opt) => {
                const Icon = opt.icon;
                const selected = prefs.theme === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    class={`settings-choice-card${selected ? " is-selected" : ""}`}
                    onClick={() => updateAppearance({ theme: opt.id }, `Theme switched to ${opt.label}.`)}
                  >
                    <Icon size={16} />
                    <strong>{opt.label}</strong>
                    <span>{opt.sub}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section class="settings-card">
            <div class="settings-card-head">
              <SlidersHorizontal size={18} />
              <div>
                <h2>Interface Density</h2>
                <p class="text-muted">Adjust table row height, padding, and control spacing across operational views.</p>
              </div>
            </div>

            <div class="settings-choice-grid cols-2" role="radiogroup" aria-label="Interface density">
              {[
                { id: "comfortable" as DensityMode, label: "Comfortable", sub: "Standard Swiss spacing for touch & desktop" },
                { id: "compact" as DensityMode, label: "Compact", sub: "Higher information density for dispatch consoles" },
              ].map((opt) => {
                const selected = prefs.density === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    class={`settings-choice-card${selected ? " is-selected" : ""}`}
                    onClick={() => updateAppearance({ density: opt.id }, `Density set to ${opt.label}.`)}
                  >
                    <strong>{opt.label}</strong>
                    <span>{opt.sub}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section class="settings-card settings-card-full">
            <div class="settings-card-head">
              <Palette size={18} />
              <div>
                <h2>Accent Color</h2>
                <p class="text-muted">Applied to active navigation items, primary actions, focus rings, and chart highlights.</p>
              </div>
            </div>

            <div class="settings-accent-grid" role="radiogroup" aria-label="Accent color">
              {ACCENT_OPTIONS.map((opt) => {
                const selected = prefs.accent === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    class={`settings-accent-card${selected ? " is-selected" : ""}`}
                    onClick={() => updateAppearance({ accent: opt.id as AccentPreset }, `Accent color set to ${opt.label}.`)}
                  >
                    <span class="settings-accent-swatch" style={{ background: opt.swatch }} />
                    <div>
                      <strong>{opt.label}</strong>
                      <span>{opt.description}</span>
                    </div>
                  </button>
                );
              })}
            </div>

            <div class="settings-preview-strip">
              <div class="settings-preview-meta">
                <span class="mono-num">{wsForm.job_prefix}-0428</span>
                <span>·</span>
                <span>{wsForm.company_name}</span>
                <span>·</span>
                <span class="mono-num">{wsForm.currency_symbol}485.00</span>
              </div>
              <div class="settings-preview-actions">
                <span class="status-badge status-en_route">En Route</span>
                <button type="button" class="btn btn-primary btn-sm">Primary Action</button>
              </div>
            </div>
          </section>
        </div>
      )}

      {canManageAdmin && activeTab === "branding" && (
        <div class="settings-grid">
          <section class="settings-card settings-card-full">
            <div class="settings-card-head">
              <Building2 size={18} />
              <div>
                <h2>Company Branding &amp; Financial Defaults</h2>
                <p class="text-muted">
                  Displayed in the workspace header and zero-login Customer Portal. Tax and prefix defaults pre-fill new quotes, jobs, and invoices.
                </p>
              </div>
            </div>

            <form class="settings-form" onSubmit={(e) => void handleSaveWorkspace(e)}>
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

              <div class="settings-form-grid cols-3">
                <div class="form-group">
                  <label htmlFor="ws-tax">Default Tax Rate (%)</label>
                  <input
                    id="ws-tax"
                    type="number"
                    step="0.01"
                    min="0"
                    max="30"
                    value={wsForm.default_tax_rate}
                    onInput={(e) => setWsForm({ ...wsForm, default_tax_rate: parseFloat((e.target as HTMLInputElement).value) || 0 })}
                  />
                </div>
                <div class="form-group">
                  <label htmlFor="ws-terms">Payment Terms (Days)</label>
                  <input
                    id="ws-terms"
                    type="number"
                    min="0"
                    max="365"
                    value={wsForm.default_payment_terms_days}
                    onInput={(e) =>
                      setWsForm({ ...wsForm, default_payment_terms_days: parseInt((e.target as HTMLInputElement).value, 10) || 0 })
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
                <div class="form-group">
                  <label htmlFor="ws-job-prefix">Job ID Prefix</label>
                  <input
                    id="ws-job-prefix"
                    type="text"
                    maxLength={8}
                    pattern="[A-Z0-9]{2,8}"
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
                <button type="submit" class="btn btn-primary" disabled={savingWorkspace}>
                  <Save size={15} /> {savingWorkspace ? "Saving..." : "Save Branding & Defaults"}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {canManageAdmin && activeTab === "services" && <ServiceTypeList embedded />}

      {canManageAdmin && activeTab === "field" && (
        loading ? (
          <div class="loading-text">Loading field tools and API integrations...</div>
        ) : (
          <div class="settings-grid">
            <section class="settings-card">
              <div class="settings-card-head">
                <MapIcon size={18} />
                <div>
                  <h2>Maps, Geocoding &amp; Route Optimization</h2>
                  <p class="text-muted">
                    Active engine:{" "}
                    <strong>{activeProvider === "google" ? "Google Maps Platform" : "OpenStreetMap + Leaflet + Nominatim"}</strong>
                  </p>
                </div>
              </div>

              <form class="settings-form" onSubmit={(e) => void handleSaveMaps(e)}>
                <div class="settings-provider-options" role="radiogroup" aria-label="Map provider">
                  <label class={`settings-provider-card${provider === "osm" ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="map_provider"
                      value="osm"
                      checked={provider === "osm"}
                      onChange={() => setProvider("osm")}
                    />
                    <div>
                      <strong>OpenStreetMap + Leaflet + Nominatim (Default)</strong>
                      <p>
                        Free and ready immediately with no API key. Powers the Dispatch Map, live address autocomplete,
                        geocoding, and OSRM/distance-matrix route optimization.
                      </p>
                    </div>
                  </label>

                  <label class={`settings-provider-card${provider === "google" ? " is-selected" : ""}`}>
                    <input
                      type="radio"
                      name="map_provider"
                      value="google"
                      checked={provider === "google"}
                      onChange={() => setProvider("google")}
                    />
                    <div>
                      <strong>Google Maps Platform (Optional)</strong>
                      <p>
                        Uses Google Maps tiles, Places Autocomplete, Google Geocoding, and Google Routes API when an API key
                        is stored in the server vault or environment variables.
                      </p>
                    </div>
                  </label>
                </div>

                {hasSavedKey && !editingMapsKey ? (
                  <div class="vault-status-box">
                    <div class="vault-status-info">
                      <Lock size={15} class="vault-lock-icon" />
                      <div>
                        <strong>Google Maps API Key</strong>
                        <span class="vault-status-text">Saved &amp; encrypted on server — hidden from view</span>
                      </div>
                    </div>
                    <div class="vault-status-actions">
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => {
                          setEditingMapsKey(true);
                          setApiKeyInput("");
                          setShowKey(false);
                        }}
                      >
                        Replace Key
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={saving}
                        onClick={() =>
                          setPendingRemoval({ kind: "mapsKey", label: "Saved Google Maps API Key" })
                        }
                      >
                        <Trash2 size={14} /> Remove
                      </button>
                    </div>
                  </div>
                ) : (
                  <div class="settings-key-box">
                    <label class="form-group" htmlFor="settings-gmaps-key">
                      <span class="settings-label-row">
                        <KeyRound size={14} />{" "}
                        {editingMapsKey ? "Replace Google Maps API Key" : "Google Maps API Key (Write-Only Vault)"}
                      </span>
                      <div class="settings-key-input-row">
                        <input
                          id="settings-gmaps-key"
                          type={showKey ? "text" : "password"}
                          value={apiKeyInput}
                          autoComplete="new-password"
                          placeholder="AIza... (encrypted on server once saved)"
                          onInput={(e) => setApiKeyInput((e.target as HTMLInputElement).value)}
                        />
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => setShowKey((s) => !s)}
                          aria-label={showKey ? "Hide API key" : "Show API key"}
                        >
                          {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      </div>
                    </label>

                    <div class="settings-key-meta">
                      {hasEnvKey ? (
                        <span>Server environment Google Maps key is available (skipped while OpenStreetMap is selected).</span>
                      ) : (
                        <span>Once saved, keys are encrypted on the server and no longer displayed in Settings.</span>
                      )}
                    </div>
                  </div>
                )}

                <div class="settings-actions">
                  <button type="submit" class="btn btn-primary" disabled={saving}>
                    <Save size={15} /> {saving ? "Saving..." : "Save Map Settings"}
                  </button>
                  {editingMapsKey && (
                    <button
                      type="button"
                      class="btn"
                      onClick={() => {
                        setEditingMapsKey(false);
                        setApiKeyInput("");
                        setShowKey(false);
                      }}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            </section>

            <section class="settings-card">
              <div class="settings-card-head">
                <MessageSquarePlus size={18} />
                <div>
                  <h2>Field Quick-Note Presets</h2>
                  <p class="text-muted">One-tap diagnostic chips shown in the Field HUD and Job Detail notes.</p>
                </div>
              </div>

              <form class="settings-preset-form" onSubmit={(e) => void handleAddPreset(e)}>
                <input
                  type="text"
                  placeholder="Chip label (e.g. Coil cleaned)"
                  value={newLabel}
                  onInput={(e) => setNewLabel((e.target as HTMLInputElement).value)}
                  maxLength={60}
                />
                <input
                  type="text"
                  placeholder="Full note inserted on tap..."
                  value={newContent}
                  onInput={(e) => setNewContent((e.target as HTMLInputElement).value)}
                  maxLength={500}
                />
                <button
                  type="submit"
                  class="btn btn-sm btn-primary"
                  disabled={addingPreset || !newLabel.trim() || !newContent.trim()}
                >
                  Add Chip
                </button>
              </form>

              <div class="settings-preset-list">
                {presets.map((preset) => (
                  <div key={preset.id} class="settings-preset-row">
                    <div>
                      <strong>{preset.label}</strong>
                      <div class="text-muted">{preset.content}</div>
                    </div>
                    <button
                      type="button"
                      class="btn-icon danger"
                      aria-label={`Delete ${preset.label}`}
                      onClick={() => setPendingRemoval({ kind: "preset", id: preset.id, label: preset.label })}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            </section>

            <section class="settings-card settings-card-full">
              <div class="settings-card-head">
                <Bell size={18} />
                <div>
                  <h2>Automated Lifecycle Webhooks</h2>
                  <p class="text-muted">
                    Fires JSON events for <code>job.scheduled</code>, <code>job.en_route</code>, <code>quote.sent</code>,{" "}
                    <code>job.completed</code>, <code>invoice.overdue</code>, and <code>part.received</code>.
                  </p>
                </div>
              </div>

              {hasSavedWebhook && !editingWebhook ? (
                <div class="vault-status-box">
                  <div class="vault-status-info">
                    <Lock size={15} class="vault-lock-icon" />
                    <div>
                      <strong>Webhook Endpoint URL</strong>
                      <span class="vault-status-text">Saved &amp; encrypted on server — hidden from view</span>
                    </div>
                  </div>
                  <div class="vault-status-actions">
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => {
                        setEditingWebhook(true);
                        setWebhookUrl("");
                      }}
                    >
                      Replace Endpoint
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={savingWebhook}
                      onClick={() =>
                        setPendingRemoval({ kind: "webhookUrl", label: "Saved Lifecycle Webhook URL" })
                      }
                    >
                      <Trash2 size={14} /> Remove
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={testingWebhook}
                      onClick={() => void handleTestWebhook()}
                    >
                      <Send size={14} /> {testingWebhook ? "Sending..." : "Send Test Event"}
                    </button>
                  </div>
                </div>
              ) : (
                <form class="settings-form" onSubmit={(e) => void handleSaveWebhook(e)}>
                  <div class="form-group">
                    <label htmlFor="settings-webhook-url">
                      {editingWebhook
                        ? "Replace Webhook Endpoint URL (Write-Only Vault)"
                        : "Webhook Endpoint URL (Twilio, Resend, Postmark, Zapier)"}
                    </label>
                    <input
                      id="settings-webhook-url"
                      type="url"
                      required
                      autoComplete="off"
                      placeholder={
                        hasEnvWebhook
                          ? "Server environment WEBHOOK_URL active — paste URL to override"
                          : "https://hooks.example.com/fsm-events"
                      }
                      value={webhookUrl}
                      onInput={(e) => setWebhookUrl((e.target as HTMLInputElement).value)}
                    />
                    <span class="settings-key-meta">
                      Once saved, the endpoint URL is encrypted on the server and no longer visible in Settings.
                    </span>
                  </div>

                  <div class="settings-actions">
                    <button
                      type="submit"
                      class="btn btn-primary btn-sm"
                      disabled={savingWebhook || !webhookUrl.trim()}
                    >
                      <Save size={14} /> {savingWebhook ? "Encrypting..." : "Save & Encrypt Endpoint"}
                    </button>
                    {editingWebhook && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => {
                          setEditingWebhook(false);
                          setWebhookUrl("");
                        }}
                      >
                        Cancel
                      </button>
                    )}
                    {activeWebhookConfigured && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={testingWebhook}
                        onClick={() => void handleTestWebhook()}
                      >
                        <Send size={14} /> {testingWebhook ? "Sending..." : "Send Test Event"}
                      </button>
                    )}
                  </div>
                </form>
              )}

              {webhookDeliveries.length > 0 && (
                <div class="webhook-log-list">
                  <div class="text-muted" style={{ fontSize: "12px", fontWeight: 600 }}>
                    Recent Event Deliveries
                  </div>
                  {webhookDeliveries.slice(0, 6).map((d) => (
                    <div key={d.id} class="webhook-log-row">
                      <div>
                        <code>{d.event_type}</code>
                        <div class="text-muted" style={{ fontSize: "11px" }}>
                          {d.target_url || "No endpoint configured"}
                          {d.error_message ? ` · ${d.error_message}` : ""}
                        </div>
                      </div>
                      <span
                        class={`parts-status-tag tone-${
                          d.status === "delivered" ? "received" : d.status === "skipped" ? "ordered" : "requested"
                        }`}
                      >
                        {d.status}
                        {d.response_code ? ` ${d.response_code}` : ""}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section class="settings-card settings-card-full">
              <div class="settings-card-head">
                <CreditCard size={18} />
                <div>
                  <h2>Stripe Customer Portal Payments</h2>
                  <p class="text-muted">
                    Customers can pay full remaining invoice balances online from their zero-login portal link. Keys entered here are encrypted on the server and hidden once saved.
                  </p>
                </div>
              </div>

              {stripeStatus && (
                <div class="stripe-status-grid">
                  {stripeStatus.hasSavedStripeKey && !editingStripeKey ? (
                    <div class="vault-status-box">
                      <div class="vault-status-info">
                        <Lock size={15} class="vault-lock-icon" />
                        <div>
                          <strong>Stripe Secret Key</strong>
                          <span class="vault-status-text">Saved &amp; encrypted on server — hidden from view</span>
                        </div>
                      </div>
                      <div class="vault-status-actions">
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => {
                            setEditingStripeKey(true);
                            setStripeKeyInput("");
                            setShowStripeKey(false);
                          }}
                        >
                          Replace Key
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={savingStripe}
                          onClick={() =>
                            setPendingRemoval({ kind: "stripeKey", label: "Saved Stripe Secret Key" })
                          }
                        >
                          <Trash2 size={14} /> Remove
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div class="settings-key-box">
                      <div class="form-group">
                        <label htmlFor="settings-stripe-key">
                          <span class="settings-label-row">
                            <KeyRound size={14} />{" "}
                            {editingStripeKey ? "Replace Stripe Secret Key" : "Stripe Secret Key (sk_live_... or sk_test_...)"}
                          </span>
                        </label>
                        <div class="settings-key-input-row">
                          <input
                            id="settings-stripe-key"
                            type={showStripeKey ? "text" : "password"}
                            autoComplete="new-password"
                            placeholder="sk_live_... or sk_test_..."
                            value={stripeKeyInput}
                            onInput={(e) => setStripeKeyInput((e.target as HTMLInputElement).value)}
                          />
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => setShowStripeKey((s) => !s)}
                            aria-label={showStripeKey ? "Hide Stripe key" : "Show Stripe key"}
                          >
                            {showStripeKey ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                          <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            disabled={savingStripe || !stripeKeyInput.trim()}
                            onClick={() => void handleSaveStripeField("key")}
                          >
                            <Save size={14} /> {savingStripe ? "Encrypting..." : "Save Key"}
                          </button>
                          {editingStripeKey && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() => {
                                setEditingStripeKey(false);
                                setStripeKeyInput("");
                                setShowStripeKey(false);
                              }}
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </div>
                      <div class="settings-key-meta">
                        {stripeStatus.hasEnvStripeKey ? (
                          <span>Server environment <code>STRIPE_SECRET_KEY</code> is active (enter a key above to override).</span>
                        ) : (
                          <span>Enables Pay Balance Online on unpaid Customer Portal invoices. Hidden from Settings after saving.</span>
                        )}
                      </div>
                    </div>
                  )}

                  {stripeStatus.hasSavedWebhookSecret && !editingStripeWebhook ? (
                    <div class="vault-status-box">
                      <div class="vault-status-info">
                        <Lock size={15} class="vault-lock-icon" />
                        <div>
                          <strong>Stripe Webhook Signing Secret</strong>
                          <span class="vault-status-text">Saved &amp; encrypted on server — hidden from view</span>
                        </div>
                      </div>
                      <div class="vault-status-actions">
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => {
                            setEditingStripeWebhook(true);
                            setStripeWebhookInput("");
                            setShowStripeWebhook(false);
                          }}
                        >
                          Replace Secret
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={savingStripe}
                          onClick={() =>
                            setPendingRemoval({ kind: "stripeWebhook", label: "Saved Stripe Webhook Signing Secret" })
                          }
                        >
                          <Trash2 size={14} /> Remove
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div class="settings-key-box">
                      <div class="form-group">
                        <label htmlFor="settings-stripe-whsec">
                          <span class="settings-label-row">
                            <KeyRound size={14} />{" "}
                            {editingStripeWebhook ? "Replace Stripe Webhook Secret" : "Stripe Webhook Signing Secret (whsec_...)"}
                          </span>
                        </label>
                        <div class="settings-key-input-row">
                          <input
                            id="settings-stripe-whsec"
                            type={showStripeWebhook ? "text" : "password"}
                            autoComplete="new-password"
                            placeholder="whsec_..."
                            value={stripeWebhookInput}
                            onInput={(e) => setStripeWebhookInput((e.target as HTMLInputElement).value)}
                          />
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => setShowStripeWebhook((s) => !s)}
                            aria-label={showStripeWebhook ? "Hide Stripe webhook secret" : "Show Stripe webhook secret"}
                          >
                            {showStripeWebhook ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                          <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            disabled={savingStripe || !stripeWebhookInput.trim()}
                            onClick={() => void handleSaveStripeField("webhook")}
                          >
                            <Save size={14} /> {savingStripe ? "Encrypting..." : "Save Secret"}
                          </button>
                          {editingStripeWebhook && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() => {
                                setEditingStripeWebhook(false);
                                setStripeWebhookInput("");
                                setShowStripeWebhook(false);
                              }}
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </div>
                      <div class="settings-key-meta">
                        {stripeStatus.hasEnvWebhookSecret ? (
                          <span>
                            Server environment <code>STRIPE_WEBHOOK_SECRET</code> is active for{" "}
                            <code>POST /api/webhooks/stripe</code>.
                          </span>
                        ) : (
                          <span>
                            Verifies signed <code>POST /api/webhooks/stripe</code> events for{" "}
                            <code>checkout.session.completed</code>.
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        )
      )}

      {canManageAdmin && activeTab === "access" && (
        loading ? (
          <div class="loading-text">Loading access controls...</div>
        ) : (
          <div class="settings-grid">
            <section class="settings-card settings-card-full">
              <div class="settings-card-head">
                <ShieldCheck size={18} />
                <div>
                  <h2>Role-Based Access Control (PIN Auth)</h2>
                  <p class="text-muted">
                    {authStatus.authenticated && authStatus.user
                      ? `Signed in as ${authStatus.user.name} (${authStatus.user.role})`
                      : authStatus.rbacEnabled
                        ? "RBAC is active — sign in with your PIN to manage restricted views."
                        : "Open preview mode — claim an Admin PIN to enable role restrictions."}
                  </p>
                </div>
              </div>

              <div class="action-btns" style={{ marginBottom: "14px", flexWrap: "wrap" }}>
                <button type="button" class="btn btn-primary btn-sm" onClick={onOpenAuth}>
                  <KeyRound size={14} />{" "}
                  {authStatus.needsAdminSetup
                    ? "Claim Admin PIN"
                    : authStatus.authenticated
                      ? "Switch Staff PIN"
                      : "Sign In with PIN"}
                </button>
                {authStatus.authenticated && (
                  <button type="button" class="btn btn-sm" onClick={() => void onLogout()}>
                    <LogOut size={14} /> Sign Out
                  </button>
                )}
              </div>

              {canManageAdmin ? (
                <>
                  <form class="settings-staff-form" onSubmit={(e) => void handleAddStaff(e)}>
                    <input
                      type="text"
                      required
                      placeholder="Staff name"
                      value={newStaff.name}
                      onInput={(e) => setNewStaff({ ...newStaff, name: (e.target as HTMLInputElement).value })}
                    />
                    <select
                      value={newStaff.role}
                      onChange={(e) =>
                        setNewStaff({ ...newStaff, role: (e.target as HTMLSelectElement).value as StaffRole })
                      }
                    >
                      <option value="admin">Admin (Full + Financials)</option>
                      <option value="dispatcher">Dispatcher (Intake, Map, Parts, Quotes)</option>
                      <option value="technician">Technician (Route, HUD, Van Stock)</option>
                    </select>
                    {newStaff.role === "technician" && (
                      <select
                        value={newStaff.technician_id}
                        onChange={(e) =>
                          setNewStaff({ ...newStaff, technician_id: (e.target as HTMLSelectElement).value })
                        }
                      >
                        <option value="">Link to technician profile...</option>
                        {technicianLookup.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                      </select>
                    )}
                    <input
                      type="password"
                      inputMode="numeric"
                      required
                      maxLength={8}
                      placeholder="4–8 digit PIN"
                      value={newStaff.pin}
                      onInput={(e) =>
                        setNewStaff({
                          ...newStaff,
                          pin: (e.target as HTMLInputElement).value.replace(/\D/g, "").slice(0, 8),
                        })
                      }
                    />
                    <button
                      type="submit"
                      class="btn btn-sm btn-primary"
                      disabled={addingStaff || !newStaff.name.trim() || newStaff.pin.length < 4}
                    >
                      <Plus size={14} /> Add Staff PIN
                    </button>
                  </form>

                  {staff.length > 0 && (
                    <div class="settings-preset-list" style={{ marginTop: "12px" }}>
                      {staff.map((member) => (
                        <div key={member.id} class="settings-preset-row">
                          <div>
                            <strong>{member.name}</strong>
                            <span class="meta-dot"> · </span>
                            <span class="role-label">{member.role}</span>
                            {member.technician_name && (
                              <div class="text-muted" style={{ fontSize: "12px" }}>
                                Linked technician: {member.technician_name}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            class="btn-icon danger"
                            aria-label={`Remove ${member.name}`}
                            onClick={() => setPendingRemoval({ kind: "staff", id: member.id, label: `${member.name} (${member.role})` })}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <p class="text-muted" style={{ fontSize: "13px" }}>
                  Sign in with an Admin PIN to manage staff accounts and role permissions.
                </p>
              )}
            </section>
          </div>
        )
      )}

      {pendingRemoval && (
        <ConfirmDeleteModal
          title={
            pendingRemoval.kind === "mapsKey"
              ? "Remove Saved Google Maps API Key"
              : pendingRemoval.kind === "webhookUrl"
                ? "Remove Saved Webhook Endpoint"
                : pendingRemoval.kind === "stripeKey"
                  ? "Remove Saved Stripe Secret Key"
                  : pendingRemoval.kind === "stripeWebhook"
                    ? "Remove Saved Stripe Webhook Secret"
                    : pendingRemoval.kind === "preset"
                      ? "Remove Quick-Note Preset"
                      : "Remove Staff PIN Account"
          }
          itemName={pendingRemoval.label}
          description={
            pendingRemoval.kind === "mapsKey"
              ? "Maps, address autocomplete, and route optimization will revert to OpenStreetMap and Nominatim."
              : pendingRemoval.kind === "webhookUrl"
                ? "Automated lifecycle webhook deliveries to this saved endpoint will stop unless a server environment WEBHOOK_URL is configured."
                : pendingRemoval.kind === "stripeKey"
                  ? "Online Stripe Checkout payments in the Customer Portal will be disabled unless STRIPE_SECRET_KEY is configured on the server."
                  : pendingRemoval.kind === "stripeWebhook"
                    ? "Signed Stripe webhook verification will revert to STRIPE_WEBHOOK_SECRET from the server environment if present."
                    : pendingRemoval.kind === "preset"
                      ? "Technicians will no longer see this one-tap quick-note chip in the Field HUD or Job Detail."
                      : "This staff account will immediately lose PIN sign-in access."
          }
          confirmLabel="Remove"
          countdownSeconds={3}
          busy={removingBusy}
          onConfirm={handleConfirmRemoval}
          onCancel={() => !removingBusy && setPendingRemoval(null)}
        />
      )}
    </div>
  );
}
