import { useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CreditCard,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  MapPin,
  Plus,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-preact";
import { api } from "../../api";
import { ConfirmDeleteModal } from "../confirm-delete-modal";

export interface PaymentSettingsResponse {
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
  stripe_secret_key_vault_status?: "valid" | "unreadable_or_invalid" | "env_fallback" | "unset";
  stripe_publishable_key_vault_status?: "valid" | "unreadable_or_invalid" | "env_fallback" | "unset";
  stripe_webhook_secret_vault_status?: "valid" | "unreadable_or_invalid" | "env_fallback" | "unset";
  vault_status?: {
    stripe_secret_key: "valid" | "unreadable_or_invalid" | "env_fallback" | "unset";
    stripe_publishable_key: "valid" | "unreadable_or_invalid" | "env_fallback" | "unset";
    stripe_webhook_secret: "valid" | "unreadable_or_invalid" | "env_fallback" | "unset";
  };
  vault_env_fallback?: {
    stripe_secret_key: boolean;
    stripe_publishable_key: boolean;
    stripe_webhook_secret: boolean;
  };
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

export function StripePaymentsSection({
  onSavedBanner,
  onError,
}: {
  onSavedBanner: (msg: string | null) => void;
  onError: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(true);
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

  const [removingBusy, setRemovingBusy] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<
    | { kind: "stripeKey"; label: string }
    | { kind: "stripePubKey"; label: string }
    | { kind: "stripeWebhook"; label: string }
    | { kind: "stripeConnectDisconnect"; label: string }
    | null
  >(null);

  const loadPayments = async () => {
    setLoading(true);
    try {
      const payRes = await api<PaymentSettingsResponse>("GET", "/api/settings/payments");
      setStripeStatus(payRes);
      setTerminalLocationInput(payRes.stripe_terminal_location_id || "");
      if (
        payRes.stripe_secret_key_vault_status === "unreadable_or_invalid" ||
        payRes.stripe_publishable_key_vault_status === "unreadable_or_invalid" ||
        payRes.stripe_webhook_secret_vault_status === "unreadable_or_invalid"
      ) {
        setShowManualStripeKeys(true);
      }
      setEditingStripeKey(false);
      setEditingStripePubKey(false);
      setEditingStripeWebhook(false);
      setStripeKeyInput("");
      setStripePubKeyInput("");
      setStripeWebhookInput("");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadPayments();
  }, []);

  // Auto-refresh Stripe Connect verification status when returning from Stripe-hosted onboarding
  useEffect(() => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    const connectParam = url.searchParams.get("stripe_connect");
    if (!connectParam) return;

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
          onSavedBanner(
            res.stripe_mode === "byok"
              ? "Stripe Connect verification complete (charges enabled). Your workspace remains on Manual API Keys (BYOK) until you click Switch to Stripe Connect."
              : "Stripe Connect Standard is connected and charges are enabled.",
          );
        } else {
          onSavedBanner(
            connectParam === "refresh"
              ? "Onboarding link expired — click Resume Onboarding to continue Stripe setup."
              : "Stripe Connect details updated. Complete any remaining verification steps to enable charges.",
          );
        }
      } catch (err) {
        onError((err as Error).message);
      } finally {
        setCheckingConnectStatus(false);
      }
    })();
  }, []);

  const handleSaveStripeField = async (kind: "key" | "publishable" | "webhook") => {
    const val =
      kind === "key"
        ? stripeKeyInput.trim()
        : kind === "publishable"
          ? stripePubKeyInput.trim()
          : stripeWebhookInput.trim();
    if (!val || savingStripe) return;
    setSavingStripe(true);
    onSavedBanner(null);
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
        onSavedBanner("Stripe secret key encrypted and saved on server — hidden from view.");
      } else if (kind === "publishable") {
        setStripePubKeyInput("");
        setEditingStripePubKey(false);
        onSavedBanner("Stripe publishable key saved — embedded Card Element is now enabled on tickets.");
      } else {
        setStripeWebhookInput("");
        setShowStripeWebhook(false);
        setEditingStripeWebhook(false);
        onSavedBanner("Stripe webhook secret encrypted and saved on server — hidden from view.");
      }
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingStripe(false);
    }
  };

  const handleClearStripeField = async (kind: "key" | "publishable" | "webhook") => {
    setSavingStripe(true);
    onSavedBanner(null);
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
        onSavedBanner("Removed saved Stripe secret key from server.");
      } else if (kind === "publishable") {
        setStripePubKeyInput("");
        setEditingStripePubKey(false);
        onSavedBanner("Removed saved Stripe publishable key from server.");
      } else {
        setStripeWebhookInput("");
        setEditingStripeWebhook(false);
        onSavedBanner("Removed saved Stripe webhook secret from server.");
      }
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingStripe(false);
    }
  };

  const handleStartStripeConnectOnboarding = async () => {
    if (connectBusy) return;
    setConnectBusy(true);
    onSavedBanner(null);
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
        onError("Stripe did not return a valid onboarding URL.");
      }
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setConnectBusy(false);
    }
  };

  const handleRefreshStripeConnectStatus = async () => {
    if (checkingConnectStatus) return;
    setCheckingConnectStatus(true);
    onSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "GET",
        "/api/stripe/connect/status",
      );
      setStripeStatus(res);
      setTerminalLocationInput(res.stripe_terminal_location_id || "");
      onSavedBanner(
        res.stripe_connect_charges_enabled
          ? "Stripe Connect status refreshed — charges are enabled."
          : res.stripe_connect_details_submitted
            ? "Stripe Connect details submitted — waiting on Stripe to enable charges."
            : "Stripe Connect status refreshed — additional onboarding details are still required.",
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setCheckingConnectStatus(false);
    }
  };

  const handleDisconnectStripeConnect = async () => {
    setConnectBusy(true);
    onSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "POST",
        "/api/stripe/connect/disconnect",
        {},
      );
      setStripeStatus(res);
      setTerminalLocations([]);
      onSavedBanner(
        res.stripe_mode === "byok"
          ? "Stripe Connect disconnected. Your workspace automatically fell back to your saved Manual API Keys (BYOK)."
          : "Stripe Connect disconnected.",
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setConnectBusy(false);
    }
  };

  const handleSwitchStripeMode = async (nextMode: "connect" | "byok") => {
    if (switchingStripeMode) return;
    setSwitchingStripeMode(true);
    onSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "PUT",
        "/api/settings/payments",
        { stripe_mode: nextMode },
      );
      setStripeStatus(res);
      setTerminalLocations([]);
      onSavedBanner(
        nextMode === "connect"
          ? "Switched active payment processing to Stripe Connect Standard."
          : "Switched active payment processing to Manual API Keys (BYOK).",
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSwitchingStripeMode(false);
    }
  };

  const handleSaveTerminalLocationId = async (overrideId?: string) => {
    const targetId = (overrideId !== undefined ? overrideId : terminalLocationInput).trim();
    setSavingTerminalLocation(true);
    onSavedBanner(null);
    try {
      const res = await api<PaymentSettingsResponse & { ok: boolean }>(
        "PUT",
        "/api/settings/payments",
        targetId ? { stripe_terminal_location_id: targetId } : { clear_terminal_location_id: true },
      );
      setStripeStatus(res);
      setTerminalLocationInput(res.stripe_terminal_location_id || "");
      onSavedBanner(
        res.stripe_terminal_location_id
          ? `Saved Stripe Terminal Location (${res.stripe_terminal_location_id}).`
          : "Cleared Stripe Terminal Location.",
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingTerminalLocation(false);
    }
  };

  const handleLoadTerminalLocations = async () => {
    if (loadingTerminalLocations) return;
    setLoadingTerminalLocations(true);
    onSavedBanner(null);
    try {
      const res = await api<{
        ok: boolean;
        locations: StripeTerminalLocationItem[];
        active_location_id: string | null;
      }>("GET", "/api/terminal/locations");
      setTerminalLocations(res.locations || []);
      if ((res.locations || []).length === 0) {
        onSavedBanner("No Stripe Terminal Locations found on this account yet. Use Create Location below.");
      }
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoadingTerminalLocations(false);
    }
  };

  const handleCreateTerminalLocation = async (e: Event) => {
    e.preventDefault();
    if (creatingTerminalLoc) return;
    setCreatingTerminalLoc(true);
    onSavedBanner(null);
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
      onSavedBanner(
        res.location
          ? `Created and activated Terminal Location "${res.location.display_name}" (${res.location.id}).`
          : "Created and activated Stripe Terminal Location.",
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setCreatingTerminalLoc(false);
    }
  };

  const handleConfirmRemoval = async () => {
    if (!pendingRemoval) return;
    setRemovingBusy(true);
    try {
      if (pendingRemoval.kind === "stripeKey") {
        await handleClearStripeField("key");
      } else if (pendingRemoval.kind === "stripePubKey") {
        await handleClearStripeField("publishable");
      } else if (pendingRemoval.kind === "stripeWebhook") {
        await handleClearStripeField("webhook");
      } else if (pendingRemoval.kind === "stripeConnectDisconnect") {
        await handleDisconnectStripeConnect();
      }
      setPendingRemoval(null);
    } finally {
      setRemovingBusy(false);
    }
  };

  if (loading && !stripeStatus) {
    return <div class="loading-text">Loading Stripe payment settings...</div>;
  }

  return (
    <div class="settings-grid">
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

            {/* Tap to Pay / Stripe Terminal Location */}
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
                  {stripeStatus.stripe_secret_key_vault_status === "unreadable_or_invalid" && !editingStripeKey && (
                    <div
                      class="vault-status-box"
                      role="alert"
                      style={{ borderColor: "var(--warning)", background: "var(--warning-tint)" }}
                    >
                      <div class="vault-status-info">
                        <AlertTriangle size={16} style={{ color: "var(--warning)", flexShrink: 0, marginTop: 2 }} />
                        <div>
                          <strong>Stripe Secret Key</strong>
                          <span style={{ fontSize: "12.5px", color: "var(--warning)", fontWeight: 500 }}>
                            Stored value could not be decrypted or failed validation. Replace or clear it.
                          </span>
                          {stripeStatus.vault_env_fallback?.stripe_secret_key && (
                            <span class="text-muted" style={{ fontSize: "12px", display: "block", marginTop: 2 }}>
                              Server environment <code>STRIPE_SECRET_KEY</code> fallback is currently active.
                            </span>
                          )}
                        </div>
                      </div>
                      <div class="vault-status-actions">
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => {
                            setEditingStripeKey(true);
                            setStripeKeyInput("");
                          }}
                        >
                          Replace Key
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={savingStripe}
                          onClick={() => void handleClearStripeField("key")}
                        >
                          <Trash2 size={14} /> Clear Stored Value
                        </button>
                      </div>
                    </div>
                  )}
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

                  {stripeStatus.stripe_publishable_key_vault_status === "unreadable_or_invalid" && !editingStripePubKey && (
                    <div
                      class="vault-status-box"
                      role="alert"
                      style={{ borderColor: "var(--warning)", background: "var(--warning-tint)" }}
                    >
                      <div class="vault-status-info">
                        <AlertTriangle size={16} style={{ color: "var(--warning)", flexShrink: 0, marginTop: 2 }} />
                        <div>
                          <strong>Stripe Publishable Key</strong>
                          <span style={{ fontSize: "12.5px", color: "var(--warning)", fontWeight: 500 }}>
                            Stored value could not be decrypted or failed validation. Replace or clear it.
                          </span>
                          {stripeStatus.vault_env_fallback?.stripe_publishable_key && (
                            <span class="text-muted" style={{ fontSize: "12px", display: "block", marginTop: 2 }}>
                              Server environment <code>STRIPE_PUBLISHABLE_KEY</code> fallback is currently active.
                            </span>
                          )}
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
                          onClick={() => void handleClearStripeField("publishable")}
                        >
                          <Trash2 size={14} /> Clear Stored Value
                        </button>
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

                  {stripeStatus.stripe_webhook_secret_vault_status === "unreadable_or_invalid" && !editingStripeWebhook && (
                    <div
                      class="vault-status-box"
                      role="alert"
                      style={{ borderColor: "var(--warning)", background: "var(--warning-tint)" }}
                    >
                      <div class="vault-status-info">
                        <AlertTriangle size={16} style={{ color: "var(--warning)", flexShrink: 0, marginTop: 2 }} />
                        <div>
                          <strong>Stripe Webhook Signing Secret</strong>
                          <span style={{ fontSize: "12.5px", color: "var(--warning)", fontWeight: 500 }}>
                            Stored value could not be decrypted or failed validation. Replace or clear it.
                          </span>
                          {stripeStatus.vault_env_fallback?.stripe_webhook_secret && (
                            <span class="text-muted" style={{ fontSize: "12px", display: "block", marginTop: 2 }}>
                              Server environment <code>STRIPE_WEBHOOK_SECRET</code> fallback is currently active.
                            </span>
                          )}
                        </div>
                      </div>
                      <div class="vault-status-actions">
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => {
                            setEditingStripeWebhook(true);
                            setStripeWebhookInput("");
                          }}
                        >
                          Replace Secret
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={savingStripe}
                          onClick={() => void handleClearStripeField("webhook")}
                        >
                          <Trash2 size={14} /> Clear Stored Value
                        </button>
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

      {pendingRemoval && (
        <ConfirmDeleteModal
          title={
            pendingRemoval.kind === "stripeKey"
              ? "Remove Saved Stripe Secret Key"
              : pendingRemoval.kind === "stripePubKey"
                ? "Remove Saved Stripe Publishable Key"
                : pendingRemoval.kind === "stripeWebhook"
                  ? "Remove Saved Stripe Webhook Secret"
                  : "Disconnect Stripe Connect Standard"
          }
          itemName={pendingRemoval.label}
          description={
            pendingRemoval.kind === "stripeKey"
              ? "Online Stripe Checkout and in-app Stripe payments will be disabled unless STRIPE_SECRET_KEY is configured on the server."
              : pendingRemoval.kind === "stripePubKey"
                ? "Embedded Card Element on open tickets will be disabled unless STRIPE_PUBLISHABLE_KEY is configured on the server."
                : pendingRemoval.kind === "stripeWebhook"
                  ? "Signed Stripe webhook verification will revert to STRIPE_WEBHOOK_SECRET from the server environment if present."
                  : "Clears only your Stripe Connect account link. Any saved Manual API Keys (BYOK) stay intact and will automatically be used again if present."
          }
          confirmLabel={pendingRemoval.kind === "stripeConnectDisconnect" ? "Disconnect" : "Remove"}
          countdownSeconds={3}
          busy={removingBusy}
          onConfirm={handleConfirmRemoval}
          onCancel={() => !removingBusy && setPendingRemoval(null)}
        />
      )}
    </div>
  );
}
