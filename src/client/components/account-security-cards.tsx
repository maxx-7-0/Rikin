import { useCallback, useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  KeyRound,
  Mail,
  MonitorSmartphone,
  RefreshCw,
  Save,
  ShieldCheck,
  ShieldOff,
  Trash2,
} from "lucide-preact";
import { api } from "../api";
import type { AdminUserSessionRecord, AuthStatusState } from "../types";
import { InlineQrSvg } from "./inline-qr-svg";

interface TwoFactorStatusResponse {
  enabled: boolean;
  enabledAt: string | null;
  backupCodesRemaining: number;
}

interface TwoFactorSetupResponse {
  secret: string;
  otpauthUrl: string;
  issuer: string;
}

function summarizeUserAgent(ua: string): string {
  if (!ua) return "Unknown device";
  const isMobile = /Mobile|Android|iPhone|iPad/i.test(ua);
  const browser = /Edg\//i.test(ua)
    ? "Edge"
    : /Chrome\//i.test(ua)
      ? "Chrome"
      : /Firefox\//i.test(ua)
        ? "Firefox"
        : /Safari\//i.test(ua)
          ? "Safari"
          : "HTTP Client";
  const os = /iPhone|iPad/i.test(ua)
    ? "iOS"
    : /Android/i.test(ua)
      ? "Android"
      : /Mac OS X/i.test(ua)
        ? "macOS"
        : /Windows/i.test(ua)
          ? "Windows"
          : /Linux/i.test(ua)
            ? "Linux"
            : "Device";
  return `${browser} on ${os}${isMobile ? " (Mobile)" : ""}`;
}

function formatDateShort(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
      return true;
    } catch {
      return false;
    }
  }
}

export function AccountSecurityCards({
  authStatus,
  onRefreshAuth,
  onSavedBanner,
  onError,
  onLogout,
}: {
  authStatus: AuthStatusState;
  onRefreshAuth: () => Promise<void>;
  onSavedBanner: (msg: string) => void;
  onError: (msg: string | null) => void;
  onLogout: () => Promise<void>;
}) {
  const user = authStatus.user;
  const roleLower = (user?.roleName || "").trim().toLowerCase();
  const isEmailRequired =
    Boolean(user?.isSystemAdmin) || roleLower === "admin" || roleLower === "owner" || roleLower === "administrator";

  // 2FA State
  const [twoFaStatus, setTwoFaStatus] = useState<TwoFactorStatusResponse>({
    enabled: Boolean(user?.totpEnabled),
    enabledAt: null,
    backupCodesRemaining: 0,
  });
  const [loading2fa, setLoading2fa] = useState(false);
  const [setupData, setSetupData] = useState<TwoFactorSetupResponse | null>(null);
  const [setupCode, setSetupCode] = useState("");
  const [busy2fa, setBusy2fa] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [revealedBackupCodes, setRevealedBackupCodes] = useState<string[] | null>(null);
  const [copiedBackupCodes, setCopiedBackupCodes] = useState(false);

  // Inline Regenerate / Disable 2FA panel
  const [manage2faMode, setManage2faMode] = useState<"none" | "regenerate" | "disable">("none");
  const [managePassword, setManagePassword] = useState("");
  const [manageCode, setManageCode] = useState("");

  // Recovery Email State
  const [emailInput, setEmailInput] = useState(user?.email || "");
  const [savingEmail, setSavingEmail] = useState(false);

  // Active Sessions State
  const [sessions, setSessions] = useState<AdminUserSessionRecord[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);
  const [revokingOthers, setRevokingOthers] = useState(false);

  useEffect(() => {
    setEmailInput(user?.email || "");
  }, [user?.email]);

  const loadTwoFaStatus = useCallback(async () => {
    if (!user) return;
    setLoading2fa(true);
    try {
      const res = await api<TwoFactorStatusResponse>("GET", "/api/auth/2fa/status");
      setTwoFaStatus(res);
    } catch {
      // keep existing status on transient offline errors
    } finally {
      setLoading2fa(false);
    }
  }, [user]);

  const loadSessions = useCallback(async () => {
    if (!user) return;
    setLoadingSessions(true);
    try {
      const res = await api<{ sessions: AdminUserSessionRecord[] }>("GET", "/api/auth/sessions");
      setSessions(res.sessions || []);
    } catch {
      // ignore when offline
    } finally {
      setLoadingSessions(false);
    }
  }, [user]);

  useEffect(() => {
    void loadTwoFaStatus();
    void loadSessions();
  }, [loadTwoFaStatus, loadSessions]);

  if (!user) return null;

  const handleStart2faSetup = async () => {
    setBusy2fa(true);
    onError(null);
    try {
      const res = await api<TwoFactorSetupResponse>("POST", "/api/auth/2fa/setup", {});
      setSetupData(res);
      setSetupCode("");
      setRevealedBackupCodes(null);
    } catch (err) {
      onError((err as Error).message || "Unable to start 2FA setup.");
    } finally {
      setBusy2fa(false);
    }
  };

  const handleEnable2fa = async (e: Event) => {
    e.preventDefault();
    if (!setupCode.trim() || busy2fa) return;
    setBusy2fa(true);
    onError(null);
    try {
      const res = await api<{ ok: boolean; enabled: boolean; backupCodes: string[] }>(
        "POST",
        "/api/auth/2fa/enable",
        { code: setupCode.trim() },
      );
      setSetupData(null);
      setSetupCode("");
      setRevealedBackupCodes(res.backupCodes || []);
      setCopiedBackupCodes(false);
      await loadTwoFaStatus();
      await onRefreshAuth();
      onSavedBanner("Two-factor authentication is now enabled. Save your 8 backup codes in a safe place.");
    } catch (err) {
      onError((err as Error).message || "Invalid verification code.");
    } finally {
      setBusy2fa(false);
    }
  };

  const handleRegenerateBackupCodes = async (e: Event) => {
    e.preventDefault();
    if (!managePassword || !manageCode.trim() || busy2fa) return;
    setBusy2fa(true);
    onError(null);
    try {
      const res = await api<{ ok: boolean; backupCodes: string[] }>(
        "POST",
        "/api/auth/2fa/backup-codes/regenerate",
        { current_password: managePassword, code: manageCode.trim() },
      );
      setRevealedBackupCodes(res.backupCodes || []);
      setCopiedBackupCodes(false);
      setManage2faMode("none");
      setManagePassword("");
      setManageCode("");
      await loadTwoFaStatus();
      onSavedBanner("Generated 8 new backup recovery codes. Previous unused codes have been invalidated.");
    } catch (err) {
      onError((err as Error).message || "Unable to regenerate backup codes.");
    } finally {
      setBusy2fa(false);
    }
  };

  const handleDisable2fa = async (e: Event) => {
    e.preventDefault();
    if (!managePassword || !manageCode.trim() || busy2fa) return;
    setBusy2fa(true);
    onError(null);
    try {
      await api("POST", "/api/auth/2fa/disable", {
        current_password: managePassword,
        code: manageCode.trim(),
      });
      setManage2faMode("none");
      setManagePassword("");
      setManageCode("");
      setRevealedBackupCodes(null);
      await loadTwoFaStatus();
      await onRefreshAuth();
      onSavedBanner("Two-factor authentication has been disabled on your account.");
    } catch (err) {
      onError((err as Error).message || "Unable to disable 2FA.");
    } finally {
      setBusy2fa(false);
    }
  };

  const handleDownloadBackupCodes = () => {
    if (!revealedBackupCodes || revealedBackupCodes.length === 0) return;
    const content = [
      `Rikin Two-Factor Backup Recovery Codes`,
      `Account: @${user.username} (${user.displayName})`,
      `Generated: ${new Date().toISOString()}`,
      ``,
      `Each code can only be used once. Store these in a secure password manager or offline safe:`,
      ``,
      ...revealedBackupCodes.map((c, idx) => `${idx + 1}. ${c}`),
      ``,
    ].join("\n");
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `rikin-2fa-backup-codes-${user.username}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleSaveEmail = async (e: Event) => {
    e.preventDefault();
    if (savingEmail) return;
    const trimmed = emailInput.trim();
    if (isEmailRequired && !trimmed) {
      onError(`A valid email address is required for ${user.roleName} accounts.`);
      return;
    }
    setSavingEmail(true);
    onError(null);
    try {
      const res = await api<{ ok: boolean; email: string | null }>("PUT", "/api/auth/email", {
        email: trimmed || null,
      });
      setEmailInput(res.email || "");
      await onRefreshAuth();
      onSavedBanner(
        res.email
          ? `Recovery email updated to ${res.email}.`
          : "Recovery email removed from your account.",
      );
    } catch (err) {
      onError((err as Error).message || "Unable to update email address.");
    } finally {
      setSavingEmail(false);
    }
  };

  const handleRevokeSession = async (sessionRecord: AdminUserSessionRecord) => {
    if (revokingSessionId || revokingOthers) return;
    setRevokingSessionId(sessionRecord.id);
    onError(null);
    try {
      await api("DELETE", `/api/auth/sessions/${sessionRecord.id}`);
      if (sessionRecord.is_current) {
        await onLogout();
        return;
      }
      setSessions((prev) => prev.filter((s) => s.id !== sessionRecord.id));
      onSavedBanner("Signed out selected device session.");
    } catch (err) {
      onError((err as Error).message || "Unable to revoke session.");
    } finally {
      setRevokingSessionId(null);
    }
  };

  const handleRevokeOtherSessions = async () => {
    if (revokingOthers || revokingSessionId) return;
    setRevokingOthers(true);
    onError(null);
    try {
      const res = await api<{ ok: boolean; revokedCount: number }>("DELETE", "/api/auth/sessions");
      await loadSessions();
      onSavedBanner(
        res.revokedCount > 0
          ? `Signed out ${res.revokedCount} other device session${res.revokedCount === 1 ? "" : "s"}.`
          : "No other active device sessions to sign out.",
      );
    } catch (err) {
      onError((err as Error).message || "Unable to sign out other devices.");
    } finally {
      setRevokingOthers(false);
    }
  };

  const otherSessionsCount = sessions.filter((s) => !s.is_current).length;

  return (
    <>
      {/* 1. Recovery Email Self-Service Card */}
      <section class="settings-card">
        <div class="settings-card-head">
          <Mail size={18} />
          <div>
            <h2>Recovery Email</h2>
            <p class="text-muted">
              Used for self-service password reset links and account notifications.
              {isEmailRequired ? " Required for Admin/Owner accounts." : " Optional for field technicians."}
            </p>
          </div>
        </div>
        <form class="settings-form" onSubmit={(e) => void handleSaveEmail(e)}>
          <div class="form-group">
            <label htmlFor="acct-recovery-email">
              Email Address {isEmailRequired ? "*" : "(Optional)"}
            </label>
            <input
              id="acct-recovery-email"
              type="email"
              required={isEmailRequired}
              autoComplete="email"
              placeholder="name@company.com"
              value={emailInput}
              onInput={(e) => setEmailInput((e.target as HTMLInputElement).value)}
            />
          </div>
          <div class="settings-actions">
            <button type="submit" class="btn btn-primary btn-sm" disabled={savingEmail}>
              <Save size={14} /> {savingEmail ? "Saving..." : "Save Email"}
            </button>
          </div>
        </form>
      </section>

      {/* 2. Two-Factor Authentication (TOTP + 8 Backup Codes) Card */}
      <section class="settings-card settings-card-full" id="account-2fa-card">
        <div class="settings-card-head" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: "10px" }}>
            <ShieldCheck size={18} />
            <div>
              <h2>Two-Factor Authentication (TOTP)</h2>
              <p class="text-muted">
                Protect your account with an authenticator app (Google Authenticator, Authy, 1Password, Apple Passwords)
                and 8 single-use backup recovery codes.
              </p>
            </div>
          </div>
          <span
            class={`status-badge ${twoFaStatus.enabled ? "status-completed" : "status-scheduled"}`}
            style={{ whiteSpace: "nowrap" }}
          >
            {twoFaStatus.enabled ? "2FA Enabled" : "Not Enabled"}
          </span>
        </div>

        {!twoFaStatus.enabled && user.isSystemAdmin && !setupData && (
          <div class="default-password-banner" role="status" style={{ marginBottom: "14px" }}>
            <AlertTriangle size={16} />
            <span>
              <strong>Recommended for Administrators:</strong> Enable two-factor authentication to protect company
              settings, billing, and user accounts.
            </span>
          </div>
        )}

        {/* One-time backup codes display */}
        {revealedBackupCodes && revealedBackupCodes.length > 0 && (
          <div
            style={{
              border: "1px solid var(--border-color)",
              borderRadius: "10px",
              padding: "14px 16px",
              marginBottom: "16px",
              background: "var(--surface-2, var(--bg-subtle))",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
              <CheckCircle2 size={16} style={{ color: "var(--accent)" }} />
              <strong>Save Your 8 Backup Recovery Codes Now</strong>
            </div>
            <p class="text-muted" style={{ fontSize: "12.5px", marginBottom: "12px" }}>
              These codes will only be shown once. Each code can be used a single time if you lose access to your
              authenticator device.
            </p>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))",
                gap: "8px",
                marginBottom: "12px",
              }}
            >
              {revealedBackupCodes.map((code) => (
                <div
                  key={code}
                  class="mono-num"
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    border: "1px solid var(--border-color)",
                    background: "var(--surface-1, var(--card-bg))",
                    textAlign: "center",
                    fontWeight: 600,
                    letterSpacing: "0.06em",
                  }}
                >
                  {code}
                </div>
              ))}
            </div>
            <div class="settings-actions" style={{ flexWrap: "wrap" }}>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                onClick={() => {
                  void copyTextToClipboard(revealedBackupCodes.join("\n")).then((ok) => {
                    if (ok) {
                      setCopiedBackupCodes(true);
                      setTimeout(() => setCopiedBackupCodes(false), 2500);
                    }
                  });
                }}
              >
                {copiedBackupCodes ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedBackupCodes ? "Copied All Codes" : "Copy All"}</span>
              </button>
              <button type="button" class="btn btn-sm" onClick={handleDownloadBackupCodes}>
                <Download size={14} /> Download (.txt)
              </button>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setRevealedBackupCodes(null)}
              >
                I&apos;ve Saved These Codes
              </button>
            </div>
          </div>
        )}

        {/* Not Enabled -> Start or Complete Setup */}
        {!twoFaStatus.enabled && !setupData && (
          <div class="settings-actions">
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled={busy2fa || loading2fa}
              onClick={() => void handleStart2faSetup()}
            >
              <ShieldCheck size={14} /> {busy2fa ? "Preparing Setup..." : "Set Up Two-Factor Authentication"}
            </button>
          </div>
        )}

        {!twoFaStatus.enabled && setupData && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "minmax(180px, 210px) 1fr",
              gap: "20px",
              alignItems: "start",
            }}
          >
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: "8px",
                padding: "12px",
                borderRadius: "10px",
                border: "1px solid var(--border-color)",
                background: "#ffffff",
              }}
            >
              <InlineQrSvg value={setupData.otpauthUrl} size={180} label="Authenticator QR code" />
              <span style={{ fontSize: "11.5px", color: "#475569", textAlign: "center" }}>
                Scan with your authenticator app
              </span>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <div>
                <div style={{ fontWeight: 600, fontSize: "13.5px", marginBottom: "4px" }}>
                  Step 1: Scan QR Code or Enter Setup Key Manually
                </div>
                <p class="text-muted" style={{ fontSize: "12.5px", marginBottom: "8px" }}>
                  Issuer: <strong>{setupData.issuer}</strong> · Account:{" "}
                  <span class="mono-num">{user.email || user.username}</span>
                </p>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <code
                    class="mono-num"
                    style={{
                      padding: "6px 10px",
                      borderRadius: "6px",
                      border: "1px solid var(--border-color)",
                      fontSize: "12.5px",
                      letterSpacing: "0.08em",
                      wordBreak: "break-all",
                    }}
                  >
                    {setupData.secret}
                  </code>
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => {
                      void copyTextToClipboard(setupData.secret).then((ok) => {
                        if (ok) {
                          setCopiedSecret(true);
                          setTimeout(() => setCopiedSecret(false), 2000);
                        }
                      });
                    }}
                  >
                    {copiedSecret ? <Check size={13} /> : <Copy size={13} />}
                    <span>{copiedSecret ? "Copied" : "Copy Key"}</span>
                  </button>
                </div>
              </div>

              <form onSubmit={(e) => void handleEnable2fa(e)} class="settings-form" style={{ marginTop: "4px" }}>
                <div class="form-group">
                  <label htmlFor="acct-2fa-verify-code">Step 2: Enter 6-Digit Code to Activate</label>
                  <input
                    id="acct-2fa-verify-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    required
                    maxLength={12}
                    placeholder="000000"
                    class="mono-num"
                    style={{ maxWidth: "220px", letterSpacing: "0.18em" }}
                    value={setupCode}
                    onInput={(e) => setSetupCode((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="settings-actions">
                  <button
                    type="submit"
                    class="btn btn-primary btn-sm"
                    disabled={busy2fa || setupCode.replace(/\D/g, "").length !== 6}
                  >
                    <ShieldCheck size={14} /> {busy2fa ? "Verifying..." : "Verify & Enable 2FA"}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={busy2fa}
                    onClick={() => {
                      setSetupData(null);
                      setSetupCode("");
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* Enabled -> Status + Regenerate / Disable Controls */}
        {twoFaStatus.enabled && (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <div class="account-profile-summary">
              <div class="account-profile-row">
                <span class="text-muted">Status</span>
                <strong>Active (Authenticator App)</strong>
              </div>
              {twoFaStatus.enabledAt && (
                <div class="account-profile-row">
                  <span class="text-muted">Enabled On</span>
                  <span class="mono-num">{formatDateShort(twoFaStatus.enabledAt)}</span>
                </div>
              )}
              <div class="account-profile-row">
                <span class="text-muted">Remaining Backup Codes</span>
                <strong class="mono-num">{twoFaStatus.backupCodesRemaining} of 8 unused</strong>
              </div>
            </div>

            {manage2faMode === "none" && (
              <div class="settings-actions" style={{ flexWrap: "wrap" }}>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setManage2faMode("regenerate");
                    setManagePassword("");
                    setManageCode("");
                    onError(null);
                  }}
                >
                  <KeyRound size={14} /> Regenerate Backup Codes
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  onClick={() => {
                    setManage2faMode("disable");
                    setManagePassword("");
                    setManageCode("");
                    onError(null);
                  }}
                >
                  <ShieldOff size={14} /> Disable 2FA
                </button>
              </div>
            )}

            {manage2faMode !== "none" && (
              <form
                class="settings-form"
                style={{
                  borderTop: "1px solid var(--border-color)",
                  paddingTop: "12px",
                }}
                onSubmit={(e) =>
                  void (manage2faMode === "regenerate"
                    ? handleRegenerateBackupCodes(e)
                    : handleDisable2fa(e))
                }
              >
                <div style={{ fontWeight: 600, fontSize: "13.5px", marginBottom: "4px" }}>
                  {manage2faMode === "regenerate"
                    ? "Confirm Identity to Regenerate 8 Backup Codes"
                    : "Confirm Identity to Disable Two-Factor Authentication"}
                </div>
                <p class="text-muted" style={{ fontSize: "12.5px", marginBottom: "10px" }}>
                  {manage2faMode === "regenerate"
                    ? "Generating a new set of backup codes immediately invalidates any unused previous codes."
                    : "Enter your current password and either a 6-digit authenticator code or a backup recovery code."}
                </p>
                <div class="settings-form-grid">
                  <div class="form-group">
                    <label htmlFor="acct-2fa-manage-pw">Current Password</label>
                    <input
                      id="acct-2fa-manage-pw"
                      type="password"
                      required
                      autoComplete="current-password"
                      value={managePassword}
                      onInput={(e) => setManagePassword((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="form-group">
                    <label htmlFor="acct-2fa-manage-code">
                      {manage2faMode === "regenerate"
                        ? "Current 6-Digit Authenticator Code"
                        : "Authenticator or Backup Code"}
                    </label>
                    <input
                      id="acct-2fa-manage-code"
                      type="text"
                      required
                      autoComplete="one-time-code"
                      class="mono-num"
                      placeholder={manage2faMode === "regenerate" ? "000000" : "000000 or XXXXX-XXXXX"}
                      value={manageCode}
                      onInput={(e) => setManageCode((e.target as HTMLInputElement).value)}
                    />
                  </div>
                </div>
                <div class="settings-actions">
                  <button
                    type="submit"
                    class={`btn btn-sm ${manage2faMode === "disable" ? "btn-danger" : "btn-primary"}`}
                    disabled={busy2fa || !managePassword || !manageCode.trim()}
                  >
                    {busy2fa
                      ? "Processing..."
                      : manage2faMode === "regenerate"
                        ? "Regenerate 8 Codes"
                        : "Disable 2FA"}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={busy2fa}
                    onClick={() => {
                      setManage2faMode("none");
                      setManagePassword("");
                      setManageCode("");
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </section>

      {/* 3. Active Devices & Sessions Card */}
      <section class="settings-card settings-card-full">
        <div class="settings-card-head" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: "10px" }}>
            <MonitorSmartphone size={18} />
            <div>
              <h2>Active Devices &amp; Sessions</h2>
              <p class="text-muted">
                Review devices currently signed into your account and revoke any session you do not recognize.
              </p>
            </div>
          </div>
          <div class="settings-actions" style={{ marginTop: 0 }}>
            <button
              type="button"
              class="btn btn-sm"
              disabled={loadingSessions}
              onClick={() => void loadSessions()}
            >
              <RefreshCw size={13} /> Refresh
            </button>
            {otherSessionsCount > 0 && (
              <button
                type="button"
                class="btn btn-sm btn-danger"
                disabled={revokingOthers || revokingSessionId !== null}
                onClick={() => void handleRevokeOtherSessions()}
              >
                <Trash2 size={13} /> {revokingOthers ? "Signing Out..." : `Sign Out Other Devices (${otherSessionsCount})`}
              </button>
            )}
          </div>
        </div>

        {loadingSessions && sessions.length === 0 ? (
          <p class="text-muted">Loading active device sessions...</p>
        ) : sessions.length === 0 ? (
          <p class="text-muted">No active device sessions found.</p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {sessions.map((s) => (
              <div
                key={s.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "12px",
                  flexWrap: "wrap",
                  padding: "10px 12px",
                  borderRadius: "8px",
                  border: "1px solid var(--border-color)",
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <strong>{summarizeUserAgent(s.user_agent)}</strong>
                    {s.is_current && (
                      <span class="status-badge status-completed" style={{ fontSize: "11px" }}>
                        This device
                      </span>
                    )}
                  </div>
                  <div class="text-muted" style={{ fontSize: "12px" }}>
                    IP: <span class="mono-num">{s.ip_address || "unknown"}</span> · Signed in{" "}
                    {formatDateShort(s.created_at)} · Expires {formatDateShort(s.expires_at)}
                  </div>
                </div>
                <button
                  type="button"
                  class={`btn btn-sm ${s.is_current ? "" : "btn-danger"}`}
                  disabled={revokingSessionId !== null || revokingOthers}
                  onClick={() => void handleRevokeSession(s)}
                >
                  {revokingSessionId === s.id
                    ? "Revoking..."
                    : s.is_current
                      ? "Sign Out"
                      : "Revoke"}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  );
}
