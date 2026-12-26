import { useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  Bell,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CreditCard,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  HardDriveDownload,
  Keyboard,
  KeyRound,
  Landmark,
  Lock,
  LogOut,
  Map as MapIcon,
  MapPin,
  MessageSquarePlus,
  Monitor,
  Moon,
  Palette,
  Plug,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Sun,
  Tag,
  Terminal,
  Trash2,
  Unlock,
  UserCog,
  Wrench,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { refreshMapConfig } from "../maps/google-loader";
import {
  ACCENT_OPTIONS,
  getShortcutLabels,
  loadDisplayPreferences,
  saveDisplayPreferences,
  subscribeDisplayPreferences,
  type AccentPreset,
  type DensityMode,
  type DisplayPreferences,
  type ThemeMode,
} from "../preferences";
import type {
  AiIngestionLog,
  AiProviderMode,
  AiSettingsPublic,
  AuthStatusState,
  QuickNotePreset,
  WorkspaceSettings,
} from "../types";
import { ServiceTypeList } from "./service-type-list";
import { JobTemplatesManager } from "./job-templates-manager";
import { ConfirmDeleteModal } from "./confirm-delete-modal";
import { AttachmentPreviewModal } from "./attachment-preview-modal";
import { UsersRolesView } from "./users-roles-view";
import { BrandStudioSection } from "./brand-studio-section";
import { isValidHexColor } from "../branding";
import { FieldsTagsManager } from "./fields-tags-manager";
import { CommsSettingsTab } from "./comms-settings-tab";
import { BrowserBridgeSettings } from "./browser-bridge-settings";
import { AccountingSettingsTab } from "./accounting-settings-tab";
import { MobileAppSettingsTab } from "./mobile-app-settings-tab";
import { TicketStatusesSettings } from "./ticket-statuses-settings";
import { AccountSecurityCards } from "./account-security-cards";
import { PortalModal } from "./portal-modal";
import { useConnectivity } from "../hooks/use-connectivity";
import {
  clearSavedFieldData,
  enableOfflineStorage,
  getPendingOutboxCount,
  purgeCostReadCachesOnly,
} from "../offline";

export type SettingsTab =
  | "appearance"
  | "account"
  | "branding"
  | "services"
  | "ticket-statuses"
  | "field"
  | "bridge"
  | "comms"
  | "accounting"
  | "mobile"
  | "customization"
  | "access";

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
  stripe_mode?: "byok" | "connect" | "unconfigured";
  stripe_connect_account_id?: string | null;
  stripe_connect_details_submitted?: boolean;
  stripe_connect_charges_enabled?: boolean;
  stripe_terminal_location_id?: string | null;
  platformConnectConfigured?: boolean;
  platformPublishableConfigured?: boolean;
  platformWebhookConfigured?: boolean;
  byokConfigured?: boolean;
  stripeConfigured: boolean;
  hasSavedStripeKey: boolean;
  hasEnvStripeKey: boolean;
  publishableKeyConfigured?: boolean;
  hasSavedPublishableKey?: boolean;
  hasEnvPublishableKey?: boolean;
  stripePublishableKeyPreview?: string;
  webhookSecretConfigured: boolean;
  hasSavedWebhookSecret: boolean;
  hasEnvWebhookSecret: boolean;
}

interface StripeTerminalLocationItem {
  id: string;
  display_name: string;
  address?: {
    line1?: string;
    city?: string;
    state?: string;
    postal_code?: string;
    country?: string;
  };
}

const SETTINGS_TABS: Array<{ id: SettingsTab; label: string; icon: typeof Palette }> = [
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "account", label: "Account & Security", icon: UserCog },
  { id: "branding", label: "Branding & Defaults", icon: Building2 },
  { id: "services", label: "Service Types", icon: Wrench },
  { id: "ticket-statuses", label: "Ticket Statuses", icon: Tag },
  { id: "field", label: "Field Tools & AI", icon: SlidersHorizontal },
  { id: "bridge", label: "Browser Bridge", icon: Plug },
  { id: "comms", label: "Communications", icon: Bell },
  { id: "accounting", label: "Accounting", icon: Landmark },
  { id: "mobile", label: "Mobile App", icon: Smartphone },
  { id: "customization", label: "Fields & Tags", icon: Tag },
  { id: "access", label: "Users & Roles", icon: ShieldCheck },
];

export function SettingsView({
  initialTab = "appearance",
  authStatus,
  onRequestAdminPin,
  onLockAdminPin,
  onLogout,
  onRefreshAuth,
}: {
  initialTab?: SettingsTab;
  authStatus: AuthStatusState;
  onRequestAdminPin: () => void;
  onLockAdminPin: () => Promise<void>;
  onLogout: () => Promise<void>;
  onRefreshAuth: () => Promise<void>;
}) {
  const { setError, hasPermission, workspace, refreshWorkspace } = useApp();
  const {
    isOffline,
    usingSavedData,
    hasSavedData,
    offlineStorageEnabled,
    pendingCount,
    failedMutations,
    syncing,
    syncNow,
  } = useConnectivity();
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [prefs, setPrefs] = useState<DisplayPreferences>(() => loadDisplayPreferences());

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingWorkspace, setSavingWorkspace] = useState(false);
  const [savedBanner, setSavedBanner] = useState<string | null>(null);
  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [clearOutboxCount, setClearOutboxCount] = useState(0);
  const [confirmDiscardOutbox, setConfirmDiscardOutbox] = useState(false);
  const [clearingOfflineData, setClearingOfflineData] = useState(false);

  // Account & Security forms
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [newAdminPin, setNewAdminPin] = useState("");
  const [savingAdminPin, setSavingAdminPin] = useState(false);
  const [dismissedDefaultPwBanner, setDismissedDefaultPwBanner] = useState(false);
  const [dismissed2faBanner, setDismissed2faBanner] = useState(false);

  // Workspace branding & financial defaults form
  const [wsForm, setWsForm] = useState<WorkspaceSettings>(workspace);

  const isSystemAdmin = Boolean(authStatus.user?.isSystemAdmin);
  const isAdminUnlocked = Boolean(authStatus.adminUnlocked);
  const canManageSettings = hasPermission("tab.settings") || isSystemAdmin;
  const canManageUsers = isSystemAdmin && hasPermission("action.users.manage");
  const requiresPinUnlock = isSystemAdmin && !isAdminUnlocked;
  const canLoadSensitiveSettings = canManageSettings && !requiresPinUnlock;

  const visibleTabs = SETTINGS_TABS.filter((t) => {
    if (t.id === "appearance" || t.id === "account") return true;
    if (t.id === "access") return canManageUsers;
    if (
      t.id === "customization" ||
      t.id === "ticket-statuses" ||
      t.id === "comms" ||
      t.id === "bridge" ||
      t.id === "accounting" ||
      t.id === "mobile"
    ) {
      return isSystemAdmin;
    }
    return canManageSettings;
  });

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

  // Stripe Payments (Connect Standard, Terminal Location & Manual API Keys BYOK)
  const [stripeStatus, setStripeStatus] = useState<PaymentSettingsResponse | null>(null);
  const [stripeKeyInput, setStripeKeyInput] = useState("");
  const [showStripeKey, setShowStripeKey] = useState(false);
  const [editingStripeKey, setEditingStripeKey] = useState(false);
  const [stripePubKeyInput, setStripePubKeyInput] = useState("");
  const [editingStripePubKey, setEditingStripePubKey] = useState(false);
  const [stripeWebhookInput, setStripeWebhookInput] = useState("");
  const [showStripeWebhook, setShowStripeWebhook] = useState(false);
  const [editingStripeWebhook, setEditingStripeWebhook] = useState(false);
  const [savingStripe, setSavingStripe] = useState(false);
  const [showManualStripeKeys, setShowManualStripeKeys] = useState(false);
  const [connectBusy, setConnectBusy] = useState(false);
  const [checkingConnectStatus, setCheckingConnectStatus] = useState(false);
  const [switchingStripeMode, setSwitchingStripeMode] = useState(false);
  const [terminalLocationInput, setTerminalLocationInput] = useState("");
  const [savingTerminalLocation, setSavingTerminalLocation] = useState(false);
  const [terminalLocations, setTerminalLocations] = useState<StripeTerminalLocationItem[]>([]);
  const [loadingTerminalLocations, setLoadingTerminalLocations] = useState(false);
  const [showCreateTerminalLoc, setShowCreateTerminalLoc] = useState(false);
  const [creatingTerminalLoc, setCreatingTerminalLoc] = useState(false);
  const [newLocName, setNewLocName] = useState("");
  const [newLocLine1, setNewLocLine1] = useState("");
  const [newLocCity, setNewLocCity] = useState("");
  const [newLocState, setNewLocState] = useState("");
  const [newLocPostal, setNewLocPostal] = useState("");
  const [newLocCountry, setNewLocCountry] = useState("US");

  // AI Document Parser (write-only server vault)
  const [aiSettings, setAiSettings] = useState<AiSettingsPublic | null>(null);
  const [aiForm, setAiForm] = useState<{
    enabled: boolean;
    provider_mode: AiProviderMode | "";
    base_url: string;
    model: string;
    cli_command: string;
    timeout_sec: number;
  }>({
    enabled: true,
    provider_mode: "",
    base_url: "",
    model: "",
    cli_command: "",
    timeout_sec: 45,
  });
  const [aiKeyInput, setAiKeyInput] = useState("");
  const [showAiKey, setShowAiKey] = useState(false);
  const [editingAiKey, setEditingAiKey] = useState(false);
  const [savingAi, setSavingAi] = useState(false);
  const [testingAi, setTestingAi] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<{
    ok: boolean;
    message?: string;
    error?: string;
    duration_ms?: number;
    provider_mode?: string;
    model_used?: string;
    sample?: { status: string; echo: string };
  } | null>(null);
  const [aiLogs, setAiLogs] = useState<AiIngestionLog[]>([]);
  const [showAiLogs, setShowAiLogs] = useState(false);
  const [expandedAiLogId, setExpandedAiLogId] = useState<string | null>(null);
  const [previewAttachment, setPreviewAttachment] = useState<{
    id: string;
    filename?: string | null;
    mime_type?: string | null;
  } | null>(null);

  const [removingBusy, setRemovingBusy] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<
    | { kind: "mapsKey"; label: string }
    | { kind: "webhookUrl"; label: string }
    | { kind: "stripeKey"; label: string }
    | { kind: "stripePubKey"; label: string }
    | { kind: "stripeWebhook"; label: string }
    | { kind: "stripeConnectDisconnect"; label: string }
    | { kind: "aiKey"; label: string }
    | { kind: "preset"; id: string; label: string }
    | null
  >(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const qs = new URLSearchParams(window.location.search);
      if (qs.get("stripe_connect") && canManageSettings) {
        setActiveTab("field");
        return;
      }
    }
    setActiveTab(canManageSettings ? initialTab : "appearance");
  }, [initialTab, canManageSettings]);

  useEffect(() => {
    const allowedIds = new Set(visibleTabs.map((t) => t.id));
    if (!allowedIds.has(activeTab)) {
      setActiveTab("appearance");
    }
  }, [canManageSettings, canManageUsers, activeTab]);

  useEffect(() => {
    setWsForm(workspace);
  }, [workspace]);

  useEffect(() => subscribeDisplayPreferences(setPrefs), []);

  const applyAiSettingsState = (res: AiSettingsPublic) => {
    setAiSettings(res);
    setAiForm({
      enabled: Boolean(res.enabled),
      provider_mode: res.provider_mode || "",
      base_url: res.base_url || "",
      model: res.model || "",
      cli_command: res.cli_command || "",
      timeout_sec: res.timeout_sec || 45,
    });
    setEditingAiKey(false);
    setAiKeyInput("");
    setShowAiKey(false);
  };

  const refreshAiLogs = async () => {
    try {
      const logsRes = await api<{ logs: AiIngestionLog[] }>("GET", "/api/ai/logs");
      setAiLogs(logsRes.logs || []);
    } catch {
      setAiLogs([]);
    }
  };

  const loadSettings = async () => {
    if (!canLoadSensitiveSettings) {
      setLoading(false);
      setStripeStatus(null);
      setAiSettings(null);
      setAiLogs([]);
      setWebhookDeliveries([]);
      setPresets([]);
      return;
    }

    setLoading(true);
    try {
      const [mapsRes, notesRes, webhookRes, payRes, aiRes, aiLogsRes] = await Promise.all([
        api<MapSettingsResponse>("GET", "/api/settings/maps"),
        api<{ presets: QuickNotePreset[] }>("GET", "/api/quick-notes"),
        api<WebhookSettingsResponse>("GET", "/api/settings/webhooks"),
        api<PaymentSettingsResponse>("GET", "/api/settings/payments"),
        api<AiSettingsPublic>("GET", "/api/settings/ai").catch(() => null),
        api<{ logs: AiIngestionLog[] }>("GET", "/api/ai/logs").catch(() => ({ logs: [] })),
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
      setTerminalLocationInput(payRes.stripe_terminal_location_id || "");
      setEditingStripeKey(false);
      setEditingStripeWebhook(false);
      setStripeKeyInput("");
      setStripeWebhookInput("");
      if (aiRes) applyAiSettingsState(aiRes);
      setAiLogs(aiLogsRes.logs || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSettings();
  }, [authStatus.authenticated, authStatus.user?.userId, authStatus.adminUnlocked, canLoadSensitiveSettings]);

  // Auto-refresh Stripe Connect verification status when returning from Stripe-hosted onboarding
  useEffect(() => {
    if (!canLoadSensitiveSettings || typeof window === "undefined") return;
    const url = new URL(window.location.href);
    const connectParam = url.searchParams.get("stripe_connect");
    if (!connectParam) return;

    setActiveTab("field");
    url.searchParams.delete("stripe_connect");
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);

    void (async () => {
      setCheckingConnectStatus(true);
      try {
        const res = await api<PaymentSettingsResponse & { ok?: boolean }>(
          "GET",
          "/api/stripe/connect/status",
        );
        setStripeStatus(res);
        setTerminalLocationInput(res.stripe_terminal_location_id || "");
        if (res.stripe_connect_charges_enabled) {
          setSavedBanner(
            res.stripe_mode === "byok"
              ? "Stripe Connect verification complete (charges enabled). Your workspace remains on Manual API Keys (BYOK) until you click Switch to Stripe Connect."
              : "Stripe Connect Standard is connected and charges are enabled.",
          );
        } else {
          setSavedBanner(
            connectParam === "refresh"
              ? "Onboarding link expired — click Resume Onboarding to continue Stripe setup."
              : "Stripe Connect details updated. Complete any remaining verification steps to enable charges.",
          );
        }
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setCheckingConnectStatus(false);
      }
    })();
  }, [canLoadSensitiveSettings]);

  const updateAppearance = (patch: Partial<DisplayPreferences>, msg: string) => {
    const next = saveDisplayPreferences(patch);
    setPrefs(next);
    setSavedBanner(msg);
  };

  const handleSaveWorkspace = async (e: Event) => {
    e.preventDefault();
    const rawAccent = (wsForm.brand_accent_color || "").trim();
    if (rawAccent && !isValidHexColor(rawAccent)) {
      setError("Brand accent color must be a valid #RRGGBB hex value or left empty for user presets.");
      return;
    }
    setSavingWorkspace(true);
    setSavedBanner(null);
    try {
      await api<WorkspaceSettings>("PUT", "/api/settings/workspace", {
        company_name: wsForm.company_name.trim() || "Rikin",
        company_tagline: wsForm.company_tagline.trim(),
        support_phone: wsForm.support_phone.trim(),
        support_email: wsForm.support_email.trim(),
        default_tax_rate: Number(wsForm.default_tax_rate) || 0,
        credit_before_tax_default: wsForm.credit_before_tax_default !== false,
        default_payment_terms_days: Math.max(0, Math.round(Number(wsForm.default_payment_terms_days) || 0)),
        currency_symbol: wsForm.currency_symbol.trim() || "$",
        job_prefix: wsForm.job_prefix.trim().toUpperCase(),
        invoice_prefix: wsForm.invoice_prefix.trim().toUpperCase(),
        quote_prefix: wsForm.quote_prefix.trim().toUpperCase(),
        brand_accent_color: rawAccent ? rawAccent.toLowerCase() : "",
        browser_title_suffix: (wsForm.browser_title_suffix || "").trim(),
      });
      await refreshWorkspace();
      setSavedBanner("Workspace branding, theme accent, numbering prefixes, and pricing defaults saved.");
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

  const handleSaveStripeField = async (kind: "key" | "publishable" | "webhook") => {
    const val =
      kind === "key"
        ? stripeKeyInput.trim()
        : kind === "publishable"
          ? stripePubKeyInput.trim()
          : stripeWebhookInput.trim();
    if (!val || savingStripe) return;
    setSavingStripe(true);
    setSavedBanner(null);
    try {
      const payload =
        kind === "key"
          ? { stripe_secret_key: val }
          : kind === "publishable"
            ? { stripe_publishable_key: val }
            : { stripe_webhook_secret: val };
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "PUT",
        "/api/settings/payments",
        payload,
      );
      setStripeStatus(res);
      if (kind === "key") {
        setStripeKeyInput("");
        setShowStripeKey(false);
        setEditingStripeKey(false);
        setSavedBanner("Stripe secret key encrypted and saved on server — hidden from view.");
      } else if (kind === "publishable") {
        setStripePubKeyInput("");
        setEditingStripePubKey(false);
        setSavedBanner("Stripe publishable key saved — embedded Card Element is now enabled on tickets.");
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

  const handleClearStripeField = async (kind: "key" | "publishable" | "webhook") => {
    setSavingStripe(true);
    setSavedBanner(null);
    try {
      const payload =
        kind === "key"
          ? { clear_stripe_key: true }
          : kind === "publishable"
            ? { clear_publishable_key: true }
            : { clear_webhook_secret: true };
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "PUT",
        "/api/settings/payments",
        payload,
      );
      setStripeStatus(res);
      if (kind === "key") {
        setStripeKeyInput("");
        setEditingStripeKey(false);
        setSavedBanner("Removed saved Stripe secret key from server.");
      } else if (kind === "publishable") {
        setStripePubKeyInput("");
        setEditingStripePubKey(false);
        setSavedBanner("Removed saved Stripe publishable key from server.");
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

  const handleStartStripeConnectOnboarding = async () => {
    if (connectBusy) return;
    setConnectBusy(true);
    setSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean; url?: string }>(
        "POST",
        "/api/stripe/connect/onboard",
        {},
      );
      setStripeStatus(res);
      if (res.url && /^https:\/\//i.test(res.url)) {
        window.location.assign(res.url);
      } else {
        setError("Stripe did not return a valid onboarding URL.");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setConnectBusy(false);
    }
  };

  const handleRefreshStripeConnectStatus = async () => {
    if (checkingConnectStatus) return;
    setCheckingConnectStatus(true);
    setSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "GET",
        "/api/stripe/connect/status",
      );
      setStripeStatus(res);
      setTerminalLocationInput(res.stripe_terminal_location_id || "");
      setSavedBanner(
        res.stripe_connect_charges_enabled
          ? "Stripe Connect status refreshed — charges are enabled."
          : res.stripe_connect_details_submitted
            ? "Stripe Connect details submitted — waiting on Stripe to enable charges."
            : "Stripe Connect status refreshed — additional onboarding details are still required.",
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setCheckingConnectStatus(false);
    }
  };

  const handleDisconnectStripeConnect = async () => {
    setConnectBusy(true);
    setSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "POST",
        "/api/stripe/connect/disconnect",
        {},
      );
      setStripeStatus(res);
      setTerminalLocations([]);
      setSavedBanner(
        res.stripe_mode === "byok"
          ? "Stripe Connect disconnected. Your workspace automatically fell back to your saved Manual API Keys (BYOK)."
          : "Stripe Connect disconnected.",
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setConnectBusy(false);
    }
  };

  const handleSwitchStripeMode = async (nextMode: "connect" | "byok") => {
    if (switchingStripeMode) return;
    setSwitchingStripeMode(true);
    setSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "PUT",
        "/api/settings/payments",
        { stripe_mode: nextMode },
      );
      setStripeStatus(res);
      setTerminalLocations([]);
      setSavedBanner(
        nextMode === "connect"
          ? "Switched active payment processing to Stripe Connect Standard."
          : "Switched active payment processing to Manual API Keys (BYOK).",
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSwitchingStripeMode(false);
    }
  };

  const handleSaveTerminalLocationId = async (overrideId?: string) => {
    const targetId = (overrideId !== undefined ? overrideId : terminalLocationInput).trim();
    setSavingTerminalLocation(true);
    setSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "PUT",
        "/api/settings/payments",
        targetId ? { stripe_terminal_location_id: targetId } : { clear_terminal_location_id: true },
      );
      setStripeStatus(res);
      setTerminalLocationInput(res.stripe_terminal_location_id || "");
      setSavedBanner(
        res.stripe_terminal_location_id
          ? `Saved Stripe Terminal Location (${res.stripe_terminal_location_id}).`
          : "Cleared Stripe Terminal Location.",
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingTerminalLocation(false);
    }
  };

  const handleLoadTerminalLocations = async () => {
    if (loadingTerminalLocations) return;
    setLoadingTerminalLocations(true);
    setSavedBanner(null);
    try {
      const res = await api<{
        ok: boolean;
        locations: StripeTerminalLocationItem[];
        active_location_id: string | null;
      }>("GET", "/api/terminal/locations");
      setTerminalLocations(res.locations || []);
      if ((res.locations || []).length === 0) {
        setSavedBanner("No Stripe Terminal Locations found on this account yet. Use Create Location below.");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingTerminalLocations(false);
    }
  };

  const handleCreateTerminalLocation = async (e: Event) => {
    e.preventDefault();
    if (creatingTerminalLoc) return;
    setCreatingTerminalLoc(true);
    setSavedBanner(null);
    try {
      const res = await api<
        PaymentSettingsResponse & {
          ok: boolean;
          location?: StripeTerminalLocationItem;
        }
      >("POST", "/api/terminal/locations", {
        display_name: newLocName.trim(),
        address: {
          line1: newLocLine1.trim(),
          city: newLocCity.trim(),
          state: newLocState.trim() || undefined,
          postal_code: newLocPostal.trim() || undefined,
          country: (newLocCountry.trim() || "US").toUpperCase(),
        },
        set_active: true,
      });
      setStripeStatus(res);
      if (res.location) {
        setTerminalLocationInput(res.location.id);
        setTerminalLocations((prev) => [
          res.location!,
          ...prev.filter((l) => l.id !== res.location!.id),
        ]);
      }
      setShowCreateTerminalLoc(false);
      setNewLocName("");
      setNewLocLine1("");
      setNewLocCity("");
      setNewLocState("");
      setNewLocPostal("");
      setSavedBanner(
        res.location
          ? `Created and activated Terminal Location "${res.location.display_name}" (${res.location.id}).`
          : "Created and activated Stripe Terminal Location.",
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setCreatingTerminalLoc(false);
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

  const handleSaveAiSettings = async (e: Event) => {
    e.preventDefault();
    if (savingAi) return;
    setSavingAi(true);
    setSavedBanner(null);
    setAiTestResult(null);
    const trimmedKey = (aiKeyInput || "").trim();
    const trimmedMode = (aiForm.provider_mode || "").trim();
    try {
      const updated = await api<AiSettingsPublic>("PUT", "/api/settings/ai", {
        enabled: aiForm.enabled,
        ...(trimmedMode ? { provider_mode: trimmedMode as AiProviderMode } : {}),
        base_url: (aiForm.base_url || "").trim(),
        model: (aiForm.model || "").trim(),
        cli_command: (aiForm.cli_command || "").trim(),
        timeout_sec: Math.max(5, Math.min(180, Math.round(Number(aiForm.timeout_sec) || 45))),
        ...(trimmedKey ? { api_key: trimmedKey } : {}),
      });
      applyAiSettingsState(updated);
      setSavedBanner(
        updated.enabled
          ? trimmedKey
            ? "AI Document Parser settings saved & API key encrypted on server."
            : "AI Document Parser settings saved."
          : "AI Document Parser disabled — all manual workflows and file attachments remain active.",
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingAi(false);
    }
  };

  const handleClearAiKey = async () => {
    setSavingAi(true);
    setSavedBanner(null);
    try {
      const updated = await api<AiSettingsPublic>("PUT", "/api/settings/ai", {
        clear_api_key: true,
      });
      applyAiSettingsState(updated);
      setSavedBanner("Removed saved AI Provider API key from server.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingAi(false);
    }
  };

  const handleTestAiConnection = async () => {
    if (testingAi) return;
    setTestingAi(true);
    setAiTestResult(null);
    const trimmedKey = (aiKeyInput || "").trim();
    const trimmedMode = (aiForm.provider_mode || "").trim();
    try {
      const res = await api<{
        ok: boolean;
        provider_mode: string;
        model_used: string;
        duration_ms: number;
        sample?: { status: string; echo: string };
        error?: string;
      }>("POST", "/api/ai/test", {
        ...(trimmedMode ? { provider_mode: trimmedMode as AiProviderMode } : {}),
        base_url: (aiForm.base_url || "").trim(),
        model: (aiForm.model || "").trim(),
        cli_command: (aiForm.cli_command || "").trim(),
        timeout_sec: Math.max(5, Math.min(180, Math.round(Number(aiForm.timeout_sec) || 45))),
        ...(trimmedKey ? { api_key: trimmedKey } : {}),
      });
      setAiTestResult({
        ok: res.ok,
        error: res.error,
        duration_ms: res.duration_ms,
        provider_mode: res.provider_mode,
        model_used: res.model_used,
        sample: res.sample,
      });
      await refreshAiLogs();
    } catch (err) {
      setAiTestResult({ ok: false, error: (err as Error).message });
    } finally {
      setTestingAi(false);
    }
  };

  const handleChangePassword = async (e: Event) => {
    e.preventDefault();
    if (savingPassword) return;
    if (newPassword.length < 6) {
      setError("New password must be at least 6 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("New password and confirmation do not match.");
      return;
    }
    setSavingPassword(true);
    setSavedBanner(null);
    try {
      await api("PUT", "/api/auth/password", {
        current_password: currentPassword,
        new_password: newPassword,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      await onRefreshAuth();
      setSavedBanner("Password updated. Other device sessions were signed out.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingPassword(false);
    }
  };

  const handleUpdateAdminPin = async (e: Event) => {
    e.preventDefault();
    if (savingAdminPin || newAdminPin.trim().length < 4) return;
    setSavingAdminPin(true);
    setSavedBanner(null);
    try {
      await api("PUT", "/api/auth/admin-pin", { new_pin: newAdminPin.trim() });
      setNewAdminPin("");
      setSavedBanner("Admin Step-Up PIN updated.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingAdminPin(false);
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
      } else if (pendingRemoval.kind === "stripePubKey") {
        await handleClearStripeField("publishable");
      } else if (pendingRemoval.kind === "stripeWebhook") {
        await handleClearStripeField("webhook");
      } else if (pendingRemoval.kind === "stripeConnectDisconnect") {
        await handleDisconnectStripeConnect();
      } else if (pendingRemoval.kind === "aiKey") {
        await handleClearAiKey();
      } else if (pendingRemoval.kind === "preset") {
        await handleDeletePreset(pendingRemoval.id);
      }
      setPendingRemoval(null);
    } finally {
      setRemovingBusy(false);
    }
  };

  const renderSudoGate = (sectionLabel: string) => (
    <div class="sudo-gate-card">
      <div class="sudo-gate-icon">
        <Lock size={24} />
      </div>
      <h2>Admin Step-Up PIN Required</h2>
      <p class="text-muted">
        Verify your Admin PIN to unlock <strong>{sectionLabel}</strong> and system credentials for 15 minutes.
      </p>
      <button type="button" data-tour="admin-pin-unlock" class="btn btn-primary" onClick={onRequestAdminPin}>
        <KeyRound size={15} /> Unlock with Admin PIN
      </button>
    </div>
  );

  return (
    <div class="page settings-page">
      <div class="page-header">
        <div>
          <h1>{canManageSettings ? "Settings & Customization" : "Preferences & Account"}</h1>
          <p class="text-muted">
            {canManageSettings
              ? "Personalize workspace appearance, manage your account password, and configure company settings, AI providers, and user permissions."
              : "Personalize color mode, interface density, accent color, and manage your account password."}
          </p>
        </div>
        {isSystemAdmin && (
          <div class="page-header-right">
            {isAdminUnlocked ? (
              <button type="button" data-tour="admin-pin-unlock" class="btn btn-sm" onClick={() => void onLockAdminPin()}>
                <Unlock size={14} /> Lock Admin PIN
              </button>
            ) : (
              <button type="button" data-tour="admin-pin-unlock" class="btn btn-primary btn-sm" onClick={onRequestAdminPin}>
                <Lock size={14} /> Unlock Admin PIN
              </button>
            )}
          </div>
        )}
      </div>

      {authStatus.user?.mustChangePassword && !dismissedDefaultPwBanner && (
        <div class="default-password-banner" role="status">
          <AlertTriangle size={16} />
          <span>
            You are signed in with the seeded default Admin password. Please update your password in{" "}
            <button
              type="button"
              class="btn-link-inline"
              onClick={() => setActiveTab("account")}
            >
              Account &amp; Security
            </button>{" "}
            before sharing this workspace.
          </span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => setDismissedDefaultPwBanner(true)}
          >
            Dismiss
          </button>
        </div>
      )}

      {isSystemAdmin && authStatus.user && !authStatus.user.totpEnabled && !dismissed2faBanner && activeTab !== "account" && (
        <div class="default-password-banner" role="status">
          <ShieldCheck size={16} />
          <span>
            <strong>Recommended for Administrators:</strong> Protect your account with Two-Factor Authentication (TOTP)
            and 8 backup recovery codes in{" "}
            <button
              type="button"
              class="btn-link-inline"
              onClick={() => setActiveTab("account")}
            >
              Account &amp; Security
            </button>
            .
          </span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => setDismissed2faBanner(true)}
          >
            Dismiss
          </button>
        </div>
      )}

      {visibleTabs.length > 1 && (
        <nav class="settings-tabs" data-tour="settings-customization-access" aria-label="Settings sections">
          {visibleTabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-tour={`settings-tab-${tab.id}`}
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

          <section class="settings-card settings-card-full">
            <div class="settings-card-head">
              <Keyboard size={18} />
              <div>
                <h2>Keyboard Shortcuts</h2>
                <p class="text-muted">
                  Enable or disable global workspace hotkeys on this device. Dialog keys like Esc remain active.
                </p>
              </div>
            </div>

            <div class="settings-choice-grid cols-2" role="radiogroup" aria-label="Global keyboard shortcuts">
              <button
                type="button"
                class={`settings-choice-card${prefs.keyboardShortcutsEnabled ? " is-selected" : ""}`}
                onClick={() =>
                  updateAppearance({ keyboardShortcutsEnabled: true }, "Global keyboard shortcuts enabled.")
                }
              >
                <strong>Enabled</strong>
                <span>Use {getShortcutLabels().searchLabel} for Search and {getShortcutLabels().intakeLabel} for Quick Intake</span>
              </button>
              <button
                type="button"
                class={`settings-choice-card${!prefs.keyboardShortcutsEnabled ? " is-selected" : ""}`}
                onClick={() =>
                  updateAppearance({ keyboardShortcutsEnabled: false }, "Global keyboard shortcuts disabled.")
                }
              >
                <strong>Disabled</strong>
                <span>Turn off global hotkeys to avoid accidental triggers while browsing</span>
              </button>
            </div>

            <div class="settings-shortcut-list" aria-label="Configured keyboard shortcuts">
              <div class="settings-shortcut-row">
                <span>Global Search</span>
                <kbd class="settings-shortcut-kbd">{getShortcutLabels().searchLabel}</kbd>
              </div>
              <div class="settings-shortcut-row">
                <span>Rapid Call Intake</span>
                <kbd class="settings-shortcut-kbd">{getShortcutLabels().intakeLabel}</kbd>
              </div>
              <div class="settings-shortcut-row">
                <span>Send Job Message</span>
                <kbd class="settings-shortcut-kbd">{getShortcutLabels().sendLabel}</kbd>
              </div>
              <div class="settings-shortcut-row">
                <span>Close Modal / Drawer</span>
                <kbd class="settings-shortcut-kbd">Esc</kbd>
              </div>
            </div>
          </section>

          <section class="settings-card settings-card-full">
            <div class="settings-card-head">
              <HardDriveDownload size={18} />
              <div>
                <h2>Offline Storage &amp; Saved Data</h2>
                <p class="text-muted">
                  Manage locally cached schedules, job packets, and queued offline changes on this device.
                </p>
              </div>
            </div>

            <div class="settings-offline-summary">
              <div class="settings-offline-metrics">
                <span class={`badge ${offlineStorageEnabled ? "badge-success" : "badge-muted"}`}>
                  {offlineStorageEnabled ? "Offline access enabled" : "Offline access disabled"}
                </span>
                <span class="text-muted" style={{ fontSize: "13px" }}>
                  {hasSavedData ? "Saved schedule & job packets present on device" : "No cached offline packets stored"}
                </span>
                {(pendingCount > 0 || failedMutations.length > 0) && (
                  <span class="text-warning text-bold" style={{ fontSize: "13px" }}>
                    {pendingCount} pending · {failedMutations.length} needs review
                  </span>
                )}
              </div>

              <div class="action-btns" style={{ flexWrap: "wrap" }}>
                {!offlineStorageEnabled && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => {
                      void enableOfflineStorage().then(() => {
                        setSavedBanner("Offline access enabled on this device.");
                      });
                    }}
                  >
                    <HardDriveDownload size={14} /> Enable Offline Access
                  </button>
                )}
                {!isOffline && pendingCount > 0 && (
                  <button
                    type="button"
                    class="btn btn-sm btn-primary"
                    disabled={syncing}
                    onClick={() => void syncNow()}
                  >
                    <RotateCw size={14} /> {syncing ? "Syncing..." : `Sync Now (${pendingCount})`}
                  </button>
                )}
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  disabled={!hasSavedData && pendingCount === 0 && failedMutations.length === 0}
                  onClick={() => {
                    void getPendingOutboxCount().then((dbCount) => {
                      const total = Math.max(dbCount, pendingCount + failedMutations.length);
                      setClearOutboxCount(total);
                      setConfirmDiscardOutbox(false);
                      setClearModalOpen(true);
                    });
                  }}
                >
                  <Trash2 size={14} /> Clear saved data
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {activeTab === "account" && (
        <div class="settings-grid">
          <section class="settings-card">
            <div class="settings-card-head">
              <UserCog size={18} />
              <div>
                <h2>Signed-In Profile</h2>
                <p class="text-muted">30-day persistent session with offline PWA continuity.</p>
              </div>
            </div>
            {authStatus.user ? (
              <div class="account-profile-summary">
                <div class="account-profile-row">
                  <span class="text-muted">Name</span>
                  <strong>{authStatus.user.displayName}</strong>
                </div>
                <div class="account-profile-row">
                  <span class="text-muted">Username</span>
                  <span class="mono-num">@{authStatus.user.username}</span>
                </div>
                <div class="account-profile-row">
                  <span class="text-muted">Role</span>
                  <span>{authStatus.user.roleName}</span>
                </div>
                {authStatus.sessionExpiresAt && (
                  <div class="account-profile-row">
                    <span class="text-muted">Session Valid Until</span>
                    <span class="mono-num">
                      {new Date(authStatus.sessionExpiresAt).toLocaleDateString()}
                    </span>
                  </div>
                )}
                <div class="settings-actions" style={{ marginTop: "14px" }}>
                  <button type="button" class="btn btn-sm" onClick={() => void onLogout()}>
                    <LogOut size={14} /> Sign Out This Device
                  </button>
                </div>
              </div>
            ) : (
              <p class="text-muted">Agent preview session.</p>
            )}
          </section>

          <section class="settings-card">
            <div class="settings-card-head">
              <KeyRound size={18} />
              <div>
                <h2>Change Password</h2>
                <p class="text-muted">Updating your password signs out all other devices immediately.</p>
              </div>
            </div>
            <form class="settings-form" onSubmit={(e) => void handleChangePassword(e)}>
              <div class="form-group">
                <label htmlFor="acct-cur-pw">Current Password</label>
                <input
                  id="acct-cur-pw"
                  type="password"
                  required
                  autoComplete="current-password"
                  value={currentPassword}
                  onInput={(e) => setCurrentPassword((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="form-group">
                <label htmlFor="acct-new-pw">New Password (min 6 characters)</label>
                <input
                  id="acct-new-pw"
                  type="password"
                  required
                  minLength={6}
                  autoComplete="new-password"
                  value={newPassword}
                  onInput={(e) => setNewPassword((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="form-group">
                <label htmlFor="acct-confirm-pw">Confirm New Password</label>
                <input
                  id="acct-confirm-pw"
                  type="password"
                  required
                  minLength={6}
                  autoComplete="new-password"
                  value={confirmPassword}
                  onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="settings-actions">
                <button
                  type="submit"
                  class="btn btn-primary btn-sm"
                  disabled={savingPassword || !currentPassword || newPassword.length < 6}
                >
                  <Save size={14} /> {savingPassword ? "Updating..." : "Update Password"}
                </button>
              </div>
            </form>
          </section>

          <AccountSecurityCards
            authStatus={authStatus}
            onRefreshAuth={onRefreshAuth}
            onSavedBanner={(msg) => setSavedBanner(msg)}
            onError={(msg) => setError(msg)}
            onLogout={onLogout}
          />

          {isSystemAdmin && (
            <section class="settings-card settings-card-full">
              <div class="settings-card-head">
                <ShieldCheck size={18} />
                <div>
                  <h2>Admin Step-Up PIN (Sudo Mode)</h2>
                  <p class="text-muted">
                    Required to unlock full system settings, AI provider credentials, and user/role administration.
                  </p>
                </div>
              </div>
              {!isAdminUnlocked ? (
                <div class="settings-actions">
                  <button type="button" class="btn btn-primary btn-sm" onClick={onRequestAdminPin}>
                    <Lock size={14} /> Unlock Admin PIN to Change PIN
                  </button>
                </div>
              ) : (
                <form class="settings-form" onSubmit={(e) => void handleUpdateAdminPin(e)}>
                  <div class="settings-form-grid">
                    <div class="form-group">
                      <label htmlFor="acct-admin-pin">New Admin PIN (4–16 characters)</label>
                      <input
                        id="acct-admin-pin"
                        type="password"
                        inputMode="numeric"
                        required
                        minLength={4}
                        maxLength={16}
                        autoComplete="new-password"
                        placeholder="Enter new Admin PIN"
                        value={newAdminPin}
                        onInput={(e) => setNewAdminPin((e.target as HTMLInputElement).value)}
                      />
                    </div>
                  </div>
                  <div class="settings-actions">
                    <button
                      type="submit"
                      class="btn btn-primary btn-sm"
                      disabled={savingAdminPin || newAdminPin.trim().length < 4}
                    >
                      <Save size={14} /> {savingAdminPin ? "Updating..." : "Save New Admin PIN"}
                    </button>
                    <button type="button" class="btn btn-sm" onClick={() => void onLockAdminPin()}>
                      <Lock size={14} /> Lock Sudo Mode Now
                    </button>
                  </div>
                </form>
              )}
            </section>
          )}
        </div>
      )}

      {canManageSettings && activeTab === "branding" && (
        requiresPinUnlock ? (
          renderSudoGate("Company Branding & Financial Defaults")
        ) : (
        <div class="settings-grid">
          <BrandStudioSection
            workspace={workspace}
            wsForm={wsForm}
            setWsForm={setWsForm}
            onWorkspaceUpdated={refreshWorkspace}
            onError={(msg) => setError(msg)}
            onSavedMessage={(msg) => setSavedBanner(msg)}
          />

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
        )
      )}

      {canManageSettings && activeTab === "services" && (
        requiresPinUnlock ? renderSudoGate("Service Types & Pricing") : (
          <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
            <ServiceTypeList embedded />
            <JobTemplatesManager />
          </div>
        )
      )}

      {canManageSettings && activeTab === "field" && (
        requiresPinUnlock ? (
          renderSudoGate("Field Tools, Webhooks & AI Provider Credentials")
        ) : loading ? (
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
                  <h2>Stripe Online, In-App &amp; Tap to Pay</h2>
                  <p class="text-muted">
                    Powers embedded Card payments, Scan-to-Pay QR checkouts, Customer Portal balance payoffs, and mobile Tap to Pay Terminal.
                  </p>
                </div>
              </div>

              {stripeStatus && (
                <div class="stripe-status-grid">
                  {/* Active Stripe Mode Status Summary */}
                  <div
                    class="vault-status-box"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "12px",
                      flexWrap: "wrap",
                    }}
                  >
                    <div class="vault-status-info">
                      {stripeStatus.stripe_mode === "byok" ? (
                        <CheckCircle2 size={16} style={{ color: "#16a34a", flexShrink: 0 }} />
                      ) : stripeStatus.stripe_mode === "connect" ? (
                        stripeStatus.stripe_connect_charges_enabled ? (
                          <CheckCircle2 size={16} style={{ color: "#16a34a", flexShrink: 0 }} />
                        ) : (
                          <AlertTriangle size={16} style={{ color: "#d97706", flexShrink: 0 }} />
                        )
                      ) : (
                        <CreditCard size={16} class="vault-lock-icon" />
                      )}
                      <div>
                        <strong>
                          {stripeStatus.stripe_mode === "byok"
                            ? "Connected via Manual API Keys (BYOK)"
                            : stripeStatus.stripe_mode === "connect"
                              ? stripeStatus.stripe_connect_charges_enabled
                                ? "Connected via Stripe Connect Standard"
                                : "Stripe Connect Standard — Pending Verification"
                              : "Stripe Not Connected Yet"}
                        </strong>
                        <span class="vault-status-text">
                          {stripeStatus.stripe_mode === "byok"
                            ? "Active mode: Manual API Keys (BYOK) · Card, Scan QR, Customer Portal, webhooks, and Terminal route directly through your saved keys."
                            : stripeStatus.stripe_mode === "connect"
                              ? `${stripeStatus.stripe_connect_account_id || ""} · ${
                                  stripeStatus.stripe_connect_charges_enabled
                                    ? "Charges enabled"
                                    : stripeStatus.stripe_connect_details_submitted
                                      ? "Details submitted · Awaiting charges activation"
                                      : "Onboarding incomplete"
                                }`
                              : "Connect your Stripe account in one step below, or expand Advanced / Manual API Keys."}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Primary Default: Stripe Connect Standard Onboarding */}
                  <div
                    class="settings-key-box"
                    style={{
                      borderTop: "1px solid var(--border)",
                      paddingTop: "14px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "12px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        gap: "12px",
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                        <strong style={{ display: "block", fontSize: "0.95rem" }}>
                          Stripe Connect Standard
                        </strong>
                        <span class="text-muted" style={{ fontSize: "0.82rem", display: "block", marginTop: "2px" }}>
                          {stripeStatus.stripe_connect_account_id ? (
                            <>
                              Account{" "}
                              <code style={{ fontVariantNumeric: "tabular-nums" }}>
                                {stripeStatus.stripe_connect_account_id}
                              </code>
                              {" · "}
                              {stripeStatus.stripe_connect_charges_enabled
                                ? "Connected · Charges enabled"
                                : stripeStatus.stripe_connect_details_submitted
                                  ? "Pending verification · Details submitted"
                                  : "Pending verification · Details not yet submitted"}
                            </>
                          ) : (
                            "Recommended for new shops. Onboard directly with Stripe without copying secret API keys."
                          )}
                        </span>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        {!stripeStatus.stripe_connect_account_id ? (
                          <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            disabled={connectBusy || !stripeStatus.platformConnectConfigured}
                            onClick={() => void handleStartStripeConnectOnboarding()}
                          >
                            <ExternalLink size={14} />{" "}
                            {connectBusy ? "Opening Stripe..." : "Connect with Stripe"}
                          </button>
                        ) : (
                          <>
                            {(!stripeStatus.stripe_connect_details_submitted ||
                              !stripeStatus.stripe_connect_charges_enabled) && (
                              <button
                                type="button"
                                class="btn btn-primary btn-sm"
                                disabled={connectBusy || !stripeStatus.platformConnectConfigured}
                                onClick={() => void handleStartStripeConnectOnboarding()}
                              >
                                <ExternalLink size={14} />{" "}
                                {connectBusy ? "Opening Stripe..." : "Resume Onboarding"}
                              </button>
                            )}
                            <button
                              type="button"
                              class="btn btn-sm"
                              disabled={checkingConnectStatus || !stripeStatus.platformConnectConfigured}
                              onClick={() => void handleRefreshStripeConnectStatus()}
                            >
                              <RefreshCw size={14} />{" "}
                              {checkingConnectStatus ? "Checking..." : "Refresh Status"}
                            </button>
                            {stripeStatus.stripe_mode !== "connect" &&
                              stripeStatus.platformConnectConfigured && (
                                <button
                                  type="button"
                                  class="btn btn-primary btn-sm"
                                  disabled={switchingStripeMode}
                                  onClick={() => void handleSwitchStripeMode("connect")}
                                >
                                  {switchingStripeMode ? "Switching..." : "Switch to Stripe Connect"}
                                </button>
                              )}
                            {stripeStatus.stripe_mode === "connect" && stripeStatus.byokConfigured && (
                              <button
                                type="button"
                                class="btn btn-sm"
                                disabled={switchingStripeMode}
                                onClick={() => void handleSwitchStripeMode("byok")}
                              >
                                {switchingStripeMode ? "Switching..." : "Use Manual API Keys"}
                              </button>
                            )}
                            <button
                              type="button"
                              class="btn btn-sm"
                              disabled={connectBusy}
                              onClick={() =>
                                setPendingRemoval({
                                  kind: "stripeConnectDisconnect",
                                  label: `Stripe Connect (${stripeStatus.stripe_connect_account_id})`,
                                })
                              }
                            >
                              <Trash2 size={14} /> Disconnect
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {!stripeStatus.platformConnectConfigured && (
                      <div class="settings-key-meta">
                        <span>
                          Server environment <code>RIKIN_STRIPE_SECRET_KEY</code> (and{" "}
                          <code>RIKIN_STRIPE_PUBLISHABLE_KEY</code>) must be set to start Stripe Connect onboarding.
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Tap to Pay / Stripe Terminal Location (works for BOTH Connect & BYOK) */}
                  <div
                    class="settings-key-box"
                    style={{
                      borderTop: "1px solid var(--border)",
                      paddingTop: "14px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "10px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "10px",
                        flexWrap: "wrap",
                      }}
                    >
                      <div>
                        <strong style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "0.92rem" }}>
                          <MapPin size={14} /> Tap to Pay / Stripe Terminal Location
                        </strong>
                        <span class="text-muted" style={{ display: "block", fontSize: "0.8rem", marginTop: "2px" }}>
                          Required by Stripe Terminal SDKs on mobile. Works with both Stripe Connect and Manual API Keys (BYOK).
                        </span>
                      </div>
                      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={loadingTerminalLocations || !stripeStatus.stripeConfigured}
                          onClick={() => void handleLoadTerminalLocations()}
                        >
                          <RefreshCw size={13} />{" "}
                          {loadingTerminalLocations ? "Loading..." : "Load from Stripe"}
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={!stripeStatus.stripeConfigured}
                          onClick={() => setShowCreateTerminalLoc((v) => !v)}
                        >
                          <Plus size={13} /> {showCreateTerminalLoc ? "Close Form" : "Create Location"}
                        </button>
                      </div>
                    </div>

                    <div class="form-group" style={{ marginBottom: 0 }}>
                      <label htmlFor="settings-stripe-terminal-loc">
                        <span class="settings-label-row">
                          Terminal Location ID (<code>tml_...</code>)
                        </span>
                      </label>
                      <div class="settings-key-input-row">
                        <input
                          id="settings-stripe-terminal-loc"
                          type="text"
                          autoComplete="off"
                          placeholder="tml_..."
                          style={{ fontVariantNumeric: "tabular-nums" }}
                          value={terminalLocationInput}
                          onInput={(e) => setTerminalLocationInput((e.target as HTMLInputElement).value)}
                        />
                        <button
                          type="button"
                          class="btn btn-primary btn-sm"
                          disabled={savingTerminalLocation}
                          onClick={() => void handleSaveTerminalLocationId()}
                        >
                          <Save size={14} /> {savingTerminalLocation ? "Saving..." : "Save Location"}
                        </button>
                        {stripeStatus.stripe_terminal_location_id && (
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={savingTerminalLocation}
                            onClick={() => void handleSaveTerminalLocationId("")}
                          >
                            Clear
                          </button>
                        )}
                      </div>
                    </div>

                    {terminalLocations.length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                        <span class="text-muted" style={{ fontSize: "0.78rem" }}>
                          Select an existing Stripe Terminal Location:
                        </span>
                        {terminalLocations.map((loc) => {
                          const isSelected = stripeStatus.stripe_terminal_location_id === loc.id;
                          return (
                            <div
                              key={loc.id}
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: "10px",
                                padding: "8px 10px",
                                border: "1px solid var(--border)",
                                borderRadius: "6px",
                              }}
                            >
                              <div style={{ minWidth: 0 }}>
                                <strong style={{ fontSize: "0.84rem" }}>{loc.display_name}</strong>
                                <span
                                  class="text-muted"
                                  style={{ display: "block", fontSize: "0.78rem", fontVariantNumeric: "tabular-nums" }}
                                >
                                  <code>{loc.id}</code>
                                  {loc.address?.city
                                    ? ` · ${[loc.address.line1, loc.address.city, loc.address.state].filter(Boolean).join(", ")}`
                                    : ""}
                                </span>
                              </div>
                              <button
                                type="button"
                                class={isSelected ? "btn btn-sm" : "btn btn-primary btn-sm"}
                                disabled={savingTerminalLocation || isSelected}
                                onClick={() => void handleSaveTerminalLocationId(loc.id)}
                              >
                                {isSelected ? "Active" : "Use Location"}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {showCreateTerminalLoc && (
                      <form
                        onSubmit={(e) => void handleCreateTerminalLocation(e)}
                        style={{
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
                          gap: "10px",
                          paddingTop: "10px",
                          borderTop: "1px solid var(--border)",
                        }}
                      >
                        <div class="form-group" style={{ marginBottom: 0 }}>
                          <label htmlFor="new-tml-name">Location Name *</label>
                          <input
                            id="new-tml-name"
                            type="text"
                            required
                            placeholder="Main Shop / Service Van"
                            value={newLocName}
                            onInput={(e) => setNewLocName((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div class="form-group" style={{ marginBottom: 0 }}>
                          <label htmlFor="new-tml-line1">Street Address *</label>
                          <input
                            id="new-tml-line1"
                            type="text"
                            required
                            placeholder="123 Main St"
                            value={newLocLine1}
                            onInput={(e) => setNewLocLine1((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div class="form-group" style={{ marginBottom: 0 }}>
                          <label htmlFor="new-tml-city">City *</label>
                          <input
                            id="new-tml-city"
                            type="text"
                            required
                            placeholder="Miami"
                            value={newLocCity}
                            onInput={(e) => setNewLocCity((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div class="form-group" style={{ marginBottom: 0 }}>
                          <label htmlFor="new-tml-state">State / Province</label>
                          <input
                            id="new-tml-state"
                            type="text"
                            placeholder="FL"
                            value={newLocState}
                            onInput={(e) => setNewLocState((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div class="form-group" style={{ marginBottom: 0 }}>
                          <label htmlFor="new-tml-postal">Postal Code</label>
                          <input
                            id="new-tml-postal"
                            type="text"
                            placeholder="33101"
                            value={newLocPostal}
                            onInput={(e) => setNewLocPostal((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div class="form-group" style={{ marginBottom: 0 }}>
                          <label htmlFor="new-tml-country">Country (2-letter) *</label>
                          <input
                            id="new-tml-country"
                            type="text"
                            required
                            maxLength={2}
                            placeholder="US"
                            value={newLocCountry}
                            onInput={(e) => setNewLocCountry((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div style={{ gridColumn: "1 / -1", display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => setShowCreateTerminalLoc(false)}
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            class="btn btn-primary btn-sm"
                            disabled={creatingTerminalLoc || !newLocName.trim() || !newLocLine1.trim() || !newLocCity.trim()}
                          >
                            <Plus size={14} />{" "}
                            {creatingTerminalLoc ? "Creating..." : "Create & Activate Location"}
                          </button>
                        </div>
                      </form>
                    )}
                  </div>

                  {/* Collapsible Advanced / Manual API Keys (BYOK) */}
                  <div style={{ borderTop: "1px solid var(--border)", paddingTop: "12px" }}>
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => setShowManualStripeKeys((open) => !open)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        textAlign: "left",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        {showManualStripeKeys ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                        <strong>Advanced / Manual API Keys (BYOK)</strong>
                      </span>
                      <span class="text-muted" style={{ fontSize: "0.78rem" }}>
                        {stripeStatus.stripe_mode === "byok"
                          ? "Active · Connected via Manual API Keys (BYOK)"
                          : stripeStatus.byokConfigured
                            ? "Saved · Standby"
                            : "Optional legacy keys"}
                      </span>
                    </button>

                    {showManualStripeKeys && (
                      <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginTop: "12px" }}>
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
                                <span>Enables Pay Balance Online on Customer Portal and Scan-to-Pay QR on open tickets.</span>
                              )}
                            </div>
                          </div>
                        )}

                        {stripeStatus.hasSavedPublishableKey && !editingStripePubKey ? (
                          <div class="vault-status-box">
                            <div class="vault-status-info">
                              <CreditCard size={15} class="vault-lock-icon" />
                              <div>
                                <strong>Stripe Publishable Key</strong>
                                <span class="vault-status-text">
                                  Saved on server{stripeStatus.stripePublishableKeyPreview ? ` (${stripeStatus.stripePublishableKeyPreview})` : ""} — powers embedded Card Element
                                </span>
                              </div>
                            </div>
                            <div class="vault-status-actions">
                              <button
                                type="button"
                                class="btn btn-sm"
                                onClick={() => {
                                  setEditingStripePubKey(true);
                                  setStripePubKeyInput("");
                                }}
                              >
                                Replace Key
                              </button>
                              <button
                                type="button"
                                class="btn btn-sm"
                                disabled={savingStripe}
                                onClick={() =>
                                  setPendingRemoval({ kind: "stripePubKey", label: "Saved Stripe Publishable Key" })
                                }
                              >
                                <Trash2 size={14} /> Remove
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div class="settings-key-box">
                            <div class="form-group">
                              <label htmlFor="settings-stripe-pk">
                                <span class="settings-label-row">
                                  <CreditCard size={14} />{" "}
                                  {editingStripePubKey ? "Replace Stripe Publishable Key" : "Stripe Publishable Key (pk_live_... or pk_test_...)"}
                                </span>
                              </label>
                              <div class="settings-key-input-row">
                                <input
                                  id="settings-stripe-pk"
                                  type="text"
                                  autoComplete="off"
                                  placeholder="pk_live_... or pk_test_..."
                                  value={stripePubKeyInput}
                                  onInput={(e) => setStripePubKeyInput((e.target as HTMLInputElement).value)}
                                />
                                <button
                                  type="button"
                                  class="btn btn-primary btn-sm"
                                  disabled={savingStripe || !stripePubKeyInput.trim()}
                                  onClick={() => void handleSaveStripeField("publishable")}
                                >
                                  <Save size={14} /> {savingStripe ? "Saving..." : "Save Key"}
                                </button>
                                {editingStripePubKey && (
                                  <button
                                    type="button"
                                    class="btn btn-sm"
                                    onClick={() => {
                                      setEditingStripePubKey(false);
                                      setStripePubKeyInput("");
                                    }}
                                  >
                                    Cancel
                                  </button>
                                )}
                              </div>
                            </div>
                            <div class="settings-key-meta">
                              {stripeStatus.hasEnvPublishableKey ? (
                                <span>Server environment <code>STRIPE_PUBLISHABLE_KEY</code> is active (enter a key above to override).</span>
                              ) : (
                                <span>Required alongside your Secret Key to enable the embedded &ldquo;Charge Card Here&rdquo; tab on open tickets.</span>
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
                                  <code>checkout.session.completed</code> and <code>payment_intent.succeeded</code>.
                                </span>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>

            {/* AI Document Parser (API, Ollama Local SLM, or Allowlisted Local CLI) */}
            <section class="settings-card settings-card-full">
              <div class="settings-card-head">
                <Sparkles size={18} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
                    <h2>AI Document Parser</h2>
                    <label class="ai-master-toggle">
                      <input
                        type="checkbox"
                        checked={aiForm.enabled}
                        onChange={(e) => setAiForm({ ...aiForm, enabled: (e.target as HTMLInputElement).checked })}
                      />
                      <span>{aiForm.enabled ? "Enabled" : "Disabled (Manual Only)"}</span>
                    </label>
                  </div>
                  <p class="text-muted">
                    Optional AI extraction for distributor part invoices and dispatch sheets via OpenAI-compatible APIs, local Ollama SLMs, or allowlisted CLI tools.
                    Manual forms and file attachments always work when AI is off or offline.
                  </p>
                </div>
              </div>

              {(Object.values(aiSettings?.env_overrides || {}).some(Boolean) || aiSettings?.has_env_gemini_fallback) && (
                <div class="ai-env-notice">
                  {Object.values(aiSettings?.env_overrides || {}).some(Boolean) ? (
                    <span>
                      Server environment variables (<code>AI_PROVIDER_MODE</code> / <code>AI_BASE_URL</code> / <code>AI_API_KEY</code>) override matching fields below at runtime.
                    </span>
                  ) : (
                    <span>
                      Server <code>GEMINI_API_KEY</code> is available as an automatic fallback when no custom provider key is configured.
                    </span>
                  )}
                </div>
              )}

              {aiSettings && aiSettings.presets.length > 0 && (
                <div class="ai-presets-bar">
                  <span class="ai-presets-label">Quick Presets:</span>
                  <div class="ai-presets-list">
                    {aiSettings.presets
                      .filter((p) => aiSettings.cli_available || p.provider_mode !== "cli")
                      .map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          class="btn btn-sm"
                          title={preset.notes}
                          onClick={() => {
                            setAiTestResult(null);
                            setAiForm((prev) => ({
                              ...prev,
                              provider_mode: preset.provider_mode || "",
                              base_url: preset.base_url || "",
                              model: preset.model || "",
                              cli_command: preset.cli_command || "",
                            }));
                          }}
                        >
                          {preset.label}
                        </button>
                      ))}
                  </div>
                </div>
              )}

              <form class="settings-form" onSubmit={(e) => void handleSaveAiSettings(e)}>
                <div class="settings-form-grid">
                  <div class="form-group">
                    <label htmlFor="ai-provider-mode">Provider Transport Mode</label>
                    <select
                      id="ai-provider-mode"
                      value={aiForm.provider_mode}
                      onChange={(e) =>
                        setAiForm({
                          ...aiForm,
                          provider_mode: (e.target as HTMLSelectElement).value as AiProviderMode | "",
                        })
                      }
                    >
                      {!aiForm.provider_mode && (
                        <option value="" disabled>
                          Select provider transport mode...
                        </option>
                      )}
                      <option value="openai_compat">OpenAI-Compatible HTTP API (Gemini, OpenAI, OpenRouter, LM Studio)</option>
                      <option value="ollama">Native Ollama HTTP API (Grammar-Constrained JSON)</option>
                      {aiSettings?.cli_available && (
                        <option value="cli">Local CLI Command Runner (Allowlisted Executable)</option>
                      )}
                    </select>
                  </div>

                  <div class="form-group">
                    <label htmlFor="ai-timeout">Request Timeout (Seconds)</label>
                    <input
                      id="ai-timeout"
                      type="number"
                      min={5}
                      max={180}
                      value={aiForm.timeout_sec}
                      onInput={(e) =>
                        setAiForm({ ...aiForm, timeout_sec: parseInt((e.target as HTMLInputElement).value, 10) || 45 })
                      }
                    />
                  </div>

                  {aiForm.provider_mode === "cli" ? (
                    <div class="form-group full-width">
                      <label htmlFor="ai-cli-command">
                        <span class="settings-label-row">
                          <Terminal size={14} /> Local CLI Command Template
                        </span>
                      </label>
                      <input
                        id="ai-cli-command"
                        type="text"
                        class="mono-num"
                        placeholder="ollama run qwen3:8b --format json"
                        value={aiForm.cli_command}
                        onInput={(e) => setAiForm({ ...aiForm, cli_command: (e.target as HTMLInputElement).value })}
                      />
                      <span class="settings-key-meta">
                        Admin-only, executed without a shell. Allowed executables:{" "}
                        <code>{(aiSettings?.allowed_cli_executables || ["ollama", "llm", "claude"]).join(", ")}</code>.
                      </span>
                    </div>
                  ) : (
                    <>
                      <div class="form-group">
                        <label htmlFor="ai-base-url">Base URL</label>
                        <input
                          id="ai-base-url"
                          type="url"
                          placeholder={
                            aiForm.provider_mode === "ollama"
                              ? "http://127.0.0.1:11434"
                              : "https://generativelanguage.googleapis.com/v1beta/openai"
                          }
                          value={aiForm.base_url}
                          onInput={(e) => setAiForm({ ...aiForm, base_url: (e.target as HTMLInputElement).value })}
                        />
                      </div>
                      <div class="form-group">
                        <label htmlFor="ai-model">Model Name</label>
                        <input
                          id="ai-model"
                          type="text"
                          class="mono-num"
                          placeholder={aiForm.provider_mode === "ollama" ? "qwen3:8b" : "gemini-2.5-flash"}
                          value={aiForm.model}
                          onInput={(e) => setAiForm({ ...aiForm, model: (e.target as HTMLInputElement).value })}
                        />
                      </div>
                    </>
                  )}
                </div>

                {aiForm.provider_mode !== "cli" && (
                  aiSettings?.has_saved_key && !editingAiKey ? (
                    <div class="vault-status-box">
                      <div class="vault-status-info">
                        <Lock size={15} class="vault-lock-icon" />
                        <div>
                          <strong>AI Provider API Key</strong>
                          <span class="vault-status-text">Saved &amp; encrypted on server — hidden from view</span>
                        </div>
                      </div>
                      <div class="vault-status-actions">
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => {
                            setEditingAiKey(true);
                            setAiKeyInput("");
                            setShowAiKey(false);
                          }}
                        >
                          Replace Key
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={savingAi}
                          onClick={() => setPendingRemoval({ kind: "aiKey", label: "Saved AI Provider API Key" })}
                        >
                          <Trash2 size={14} /> Remove
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div class="settings-key-box">
                      <label class="form-group" htmlFor="settings-ai-key">
                        <span class="settings-label-row">
                          <KeyRound size={14} />{" "}
                          {editingAiKey
                            ? "Replace AI Provider API Key"
                            : "API Key (Write-Only Vault · Leave blank for local Ollama / LM Studio)"}
                        </span>
                        <div class="settings-key-input-row">
                          <input
                            id="settings-ai-key"
                            type={showAiKey ? "text" : "password"}
                            autoComplete="new-password"
                            placeholder="sk-... or AIza... (encrypted on server once saved)"
                            value={aiKeyInput}
                            onInput={(e) => setAiKeyInput((e.target as HTMLInputElement).value)}
                          />
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => setShowAiKey((s) => !s)}
                            aria-label={showAiKey ? "Hide AI API key" : "Show AI API key"}
                          >
                            {showAiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                          {editingAiKey && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() => {
                                setEditingAiKey(false);
                                setAiKeyInput("");
                                setShowAiKey(false);
                              }}
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </label>
                    </div>
                  )
                )}

                <div class="settings-actions">
                  <button type="submit" class="btn btn-primary btn-sm" disabled={savingAi}>
                    <Save size={14} /> {savingAi ? "Saving..." : "Save AI Settings"}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={testingAi}
                    onClick={() => void handleTestAiConnection()}
                  >
                    <Sparkles size={14} /> {testingAi ? "Testing Connection..." : "Test Connection"}
                  </button>
                </div>
              </form>

              {aiTestResult && (
                <div class={aiTestResult.ok ? "settings-saved-banner" : "alert-error"} role="status">
                  <span>
                    {aiTestResult.ok
                      ? `${aiTestResult.message || "Connected and validated JSON schema."} (${aiTestResult.provider_mode || aiForm.provider_mode || "provider"} · ${aiTestResult.model_used || aiForm.model || "default"} · ${aiTestResult.duration_ms ?? 0}ms)`
                      : `Connection test failed: ${aiTestResult.error || "Unknown error"}`}
                  </span>
                </div>
              )}

              <div class="ai-logs-section">
                <div class="ai-logs-header">
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => setShowAiLogs((v) => !v)}
                  >
                    {showAiLogs ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    Recent AI Ingestion Logs ({aiLogs.length})
                  </button>
                  {showAiLogs && (
                    <button type="button" class="btn btn-sm" onClick={() => void refreshAiLogs()}>
                      <RefreshCw size={13} /> Refresh
                    </button>
                  )}
                </div>

                {showAiLogs && (
                  aiLogs.length === 0 ? (
                    <div class="text-muted" style={{ fontSize: "12.5px", padding: "8px 2px" }}>
                      No AI ingestion attempts logged yet.
                    </div>
                  ) : (
                    <div class="ai-logs-list">
                      {aiLogs.slice(0, 25).map((log) => {
                        const expanded = expandedAiLogId === log.id;
                        return (
                          <div key={log.id} class="ai-log-item">
                            <div class="ai-log-row">
                              <div class="ai-log-meta">
                                <span class="mono-num text-bold">{log.doc_type.toUpperCase()}</span>
                                <span>{log.filename || "—"}</span>
                                <span class="text-muted mono-num" style={{ fontSize: "11.5px" }}>
                                  {log.provider_mode || "—"} · {log.model_used || "—"} · {log.duration_ms}ms
                                </span>
                                {log.error_message && (
                                  <div class="text-danger" style={{ fontSize: "12px" }}>
                                    {log.error_message}
                                  </div>
                                )}
                              </div>
                              <div class="action-btns">
                                <span
                                  class={`parts-status-tag tone-${
                                    log.status === "success"
                                      ? "received"
                                      : log.status === "disabled"
                                        ? "ordered"
                                        : "requested"
                                  }`}
                                >
                                  {log.status}
                                </span>
                                {log.attachment_id && (
                                  <button
                                    type="button"
                                    class="btn btn-sm"
                                    onClick={() =>
                                      setPreviewAttachment({
                                        id: log.attachment_id!,
                                        filename: log.attachment_filename || log.filename,
                                        mime_type: log.attachment_mime_type,
                                      })
                                    }
                                  >
                                    <FileText size={13} /> File
                                  </button>
                                )}
                                {log.raw_json && (
                                  <button
                                    type="button"
                                    class="btn btn-sm"
                                    onClick={() => setExpandedAiLogId(expanded ? null : log.id)}
                                  >
                                    {expanded ? "Hide JSON" : "JSON"}
                                  </button>
                                )}
                              </div>
                            </div>
                            {expanded && log.raw_json && (
                              <pre class="ai-log-json">{log.raw_json}</pre>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )
                )}
              </div>
            </section>
          </div>
        )
      )}

      {isSystemAdmin && activeTab === "bridge" && (
        requiresPinUnlock ? (
          renderSudoGate("Browser Bridge, Token Vault & Portal Profiles")
        ) : (
          <BrowserBridgeSettings onBanner={setSavedBanner} onError={setError} />
        )
      )}

      {isSystemAdmin && activeTab === "comms" && (
        <CommsSettingsTab
          adminUnlocked={isAdminUnlocked}
          onRequestAdminPin={onRequestAdminPin}
        />
      )}

      {isSystemAdmin && activeTab === "accounting" && (
        requiresPinUnlock ? (
          renderSudoGate("Accounting Integration & Bigcapital Sync")
        ) : (
          <AccountingSettingsTab
            onSaved={() => refreshWorkspace()}
            onBanner={setSavedBanner}
            onError={setError}
          />
        )
      )}

      {isSystemAdmin && activeTab === "mobile" && (
        requiresPinUnlock ? (
          renderSudoGate("Android APK Distribution & Mobile App")
        ) : (
          <MobileAppSettingsTab
            onBanner={setSavedBanner}
            onError={setError}
          />
        )
      )}

      {isSystemAdmin && activeTab === "ticket-statuses" && (
        <TicketStatusesSettings
          onBanner={setSavedBanner}
          onError={setError}
        />
      )}

      {isSystemAdmin && activeTab === "customization" && (
        requiresPinUnlock ? (
          renderSudoGate("Core Field Labels, Custom Fields & Admin Tags")
        ) : (
          <FieldsTagsManager onBanner={setSavedBanner} />
        )
      )}

      {canManageUsers && activeTab === "access" && (
        <UsersRolesView
          embedded
          authStatus={authStatus}
          onRequestAdminPin={onRequestAdminPin}
          onRefreshAuth={onRefreshAuth}
        />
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
                  : pendingRemoval.kind === "stripePubKey"
                    ? "Remove Saved Stripe Publishable Key"
                    : pendingRemoval.kind === "stripeWebhook"
                      ? "Remove Saved Stripe Webhook Secret"
                      : pendingRemoval.kind === "stripeConnectDisconnect"
                        ? "Disconnect Stripe Connect Standard"
                        : pendingRemoval.kind === "aiKey"
                          ? "Remove Saved AI Provider API Key"
                          : "Remove Quick-Note Preset"
          }
          itemName={pendingRemoval.label}
          description={
            pendingRemoval.kind === "mapsKey"
              ? "Maps, address autocomplete, and route optimization will revert to OpenStreetMap and Nominatim."
              : pendingRemoval.kind === "webhookUrl"
                ? "Automated lifecycle webhook deliveries to this saved endpoint will stop unless a server environment WEBHOOK_URL is configured."
                : pendingRemoval.kind === "stripeKey"
                  ? "Online Stripe Checkout and in-app Stripe payments will be disabled unless STRIPE_SECRET_KEY is configured on the server."
                  : pendingRemoval.kind === "stripePubKey"
                    ? "Embedded Card Element on open tickets will be disabled unless STRIPE_PUBLISHABLE_KEY is configured on the server."
                    : pendingRemoval.kind === "stripeWebhook"
                      ? "Signed Stripe webhook verification will revert to STRIPE_WEBHOOK_SECRET from the server environment if present."
                      : pendingRemoval.kind === "stripeConnectDisconnect"
                        ? "Clears only your Stripe Connect account link. Any saved Manual API Keys (BYOK) stay intact and will automatically be used again if present."
                        : pendingRemoval.kind === "aiKey"
                          ? "Saved AI provider credentials will be erased; local Ollama/LM Studio or server environment fallbacks will still work if configured."
                          : "Technicians will no longer see this one-tap quick-note chip in the Field HUD or Job Detail."
          }
          confirmLabel={pendingRemoval.kind === "stripeConnectDisconnect" ? "Disconnect" : "Remove"}
          countdownSeconds={3}
          busy={removingBusy}
          onConfirm={handleConfirmRemoval}
          onCancel={() => !removingBusy && setPendingRemoval(null)}
        />
      )}

      {previewAttachment && (
        <AttachmentPreviewModal
          attachmentId={previewAttachment.id}
          filename={previewAttachment.filename}
          mimeType={previewAttachment.mime_type}
          onClose={() => setPreviewAttachment(null)}
        />
      )}

      <PortalModal
        open={clearModalOpen}
        title="Clear Saved Offline Data"
        subtitle={
          clearOutboxCount > 0
            ? `${clearOutboxCount} unsynced offline change${clearOutboxCount === 1 ? "" : "s"} still queued on this device.`
            : "Remove cached offline schedule and ticket packets from this browser."
        }
        onClose={() => {
          if (!clearingOfflineData) setClearModalOpen(false);
        }}
        busy={clearingOfflineData}
        size="sm"
        testId="settings-clear-saved-data-modal"
      >
        {clearOutboxCount > 0 ? (
          <>
            <div class="portal-modal-error" role="alert" style={{ marginBottom: "12px" }}>
              <AlertTriangle size={16} />
              <span>
                Clearing all offline storage will permanently discard {clearOutboxCount} queued change
                {clearOutboxCount === 1 ? "" : "s"} that have not synced to the server yet.
              </span>
            </div>
            <label class="checkbox-label" style={{ marginBottom: "14px" }}>
              <input
                type="checkbox"
                checked={confirmDiscardOutbox}
                disabled={clearingOfflineData}
                onChange={(e) => setConfirmDiscardOutbox((e.target as HTMLInputElement).checked)}
              />
              <span>
                I understand this will permanently discard {clearOutboxCount} unsynced offline change
                {clearOutboxCount === 1 ? "" : "s"}.
              </span>
            </label>
          </>
        ) : (
          <p style={{ margin: "0 0 14px", fontSize: "13.5px", lineHeight: 1.5 }}>
            This removes cached schedule and ticket read data from this device and pauses background offline caching until re-enabled.
          </p>
        )}

        <div class="action-btns" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
          <button
            type="button"
            class="btn"
            disabled={clearingOfflineData}
            onClick={() => setClearModalOpen(false)}
          >
            Cancel
          </button>
          {clearOutboxCount > 0 && !isOffline && (
            <button
              type="button"
              class="btn"
              disabled={clearingOfflineData || syncing}
              onClick={() => {
                void syncNow().then(async () => {
                  const next = await getPendingOutboxCount();
                  setClearOutboxCount(next);
                });
              }}
            >
              <RotateCw size={14} /> {syncing ? "Syncing..." : "Sync Now First"}
            </button>
          )}
          {clearOutboxCount > 0 && (
            <button
              type="button"
              class="btn"
              disabled={clearingOfflineData}
              onClick={() => {
                setClearingOfflineData(true);
                void purgeCostReadCachesOnly()
                  .then(() => {
                    setClearModalOpen(false);
                    setSavedBanner("Cleared cached read data while preserving queued offline mutations.");
                  })
                  .finally(() => setClearingOfflineData(false));
              }}
            >
              Clear Read Cache Only
            </button>
          )}
          <button
            type="button"
            class="btn btn-danger"
            disabled={clearingOfflineData || (clearOutboxCount > 0 && !confirmDiscardOutbox)}
            onClick={() => {
              setClearingOfflineData(true);
              void clearSavedFieldData()
                .then(() => {
                  setClearModalOpen(false);
                  setSavedBanner("Saved offline data cleared from this device.");
                  if (isOffline || usingSavedData) {
                    window.location.reload();
                  }
                })
                .finally(() => setClearingOfflineData(false));
            }}
          >
            <Trash2 size={14} />{" "}
            {clearOutboxCount > 0 ? "Discard Outbox & Clear All" : "Clear Saved Data"}
          </button>
        </div>
      </PortalModal>
    </div>
  );
}
