import { useEffect, useState } from "preact/hooks";
import { api, ApiError, setAuthToken } from "../api";
import { clearCachedSession, saveCachedSession } from "../offline-auth";
import type { StaffSessionUser, WorkspaceSettings } from "../types";
import { BrandLogo } from "./brand-logo";
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  ShieldCheck,
  WifiOff,
} from "lucide-preact";

export interface LoginSuccessPayload {
  token?: string;
  user: StaffSessionUser;
  landingRoute?: string;
  sessionExpiresAt?: string;
}

interface LoginChallengeResponse {
  requiresTwoFactor?: boolean;
  challengeToken?: string;
  challengeExpiresAt?: string;
  username?: string;
  displayName?: string;
  token?: string;
  user?: StaffSessionUser;
  landingRoute?: string;
  sessionExpiresAt?: string;
}

type AuthScreenMode = "login" | "2fa" | "forgot" | "reset";

export function LoginView({
  companyName,
  branding,
  notice,
  initialMode = "login",
  initialResetToken = "",
  onClearResetRoute,
  onSuccess,
}: {
  companyName?: string;
  branding?: Partial<WorkspaceSettings> | null;
  notice?: string | null;
  initialMode?: AuthScreenMode;
  initialResetToken?: string;
  onClearResetRoute?: () => void;
  onSuccess: (payload: LoginSuccessPayload) => void | Promise<void>;
}) {
  const [mode, setMode] = useState<AuthScreenMode>(initialResetToken ? "reset" : initialMode);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  // 2FA challenge state
  const [challengeToken, setChallengeToken] = useState("");
  const [challengeDisplayName, setChallengeDisplayName] = useState("");
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [useBackupCode, setUseBackupCode] = useState(false);

  // Forgot password state
  const [forgotIdentifier, setForgotIdentifier] = useState("");
  const [forgotSuccessMessage, setForgotSuccessMessage] = useState<string | null>(null);

  // Reset password state
  const [resetToken, setResetToken] = useState(initialResetToken);
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showNewPassword, setShowNewPassword] = useState(false);

  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const isOffline = typeof navigator !== "undefined" && !navigator.onLine;

  useEffect(() => {
    if (initialResetToken) {
      setResetToken(initialResetToken);
      setMode("reset");
      setErr(null);
    } else if (initialMode === "reset") {
      setMode("reset");
    }
  }, [initialResetToken, initialMode]);

  const switchToLogin = (successBanner?: string) => {
    setMode("login");
    setErr(null);
    setForgotSuccessMessage(null);
    setChallengeToken("");
    setChallengeDisplayName("");
    setTwoFactorCode("");
    setUseBackupCode(false);
    if (successBanner) setLocalNotice(successBanner);
    onClearResetRoute?.();
  };

  const completeAuthenticatedLogin = async (res: LoginSuccessPayload) => {
    if (res.token) setAuthToken(res.token);
    if (res.user) {
      if (res.user.mustChangePassword) {
        await clearCachedSession();
      } else {
        await saveCachedSession(res.user);
      }
    }
    await onSuccess(res);
  };

  const submitLogin = async (e: Event) => {
    e.preventDefault();
    if (isOffline) {
      setErr("An internet connection is required to sign in for the first time.");
      return;
    }
    const cleanUsername = username.trim().toLowerCase();
    if (!cleanUsername || !password) {
      setErr("Enter both your username and password.");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const res = await api<LoginChallengeResponse>("POST", "/api/auth/login", {
        username: cleanUsername,
        password,
      });
      if (res.requiresTwoFactor && res.challengeToken) {
        setChallengeToken(res.challengeToken);
        setChallengeDisplayName(res.displayName || res.username || cleanUsername);
        setTwoFactorCode("");
        setUseBackupCode(false);
        setPassword("");
        setMode("2fa");
        return;
      }
      if (res.user) {
        await completeAuthenticatedLogin(res as LoginSuccessPayload);
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        setErr(error.message || "Too many failed attempts. Please wait 15 minutes and try again.");
      } else {
        setErr((error as Error).message || "Invalid username or password.");
      }
    } finally {
      setBusy(false);
    }
  };

  const submitTwoFactor = async (e: Event) => {
    e.preventDefault();
    if (isOffline) {
      setErr("An internet connection is required to verify two-factor authentication.");
      return;
    }
    const cleaned = twoFactorCode.trim();
    if (!cleaned) {
      setErr(useBackupCode ? "Enter one of your single-use backup codes." : "Enter the 6-digit code from your authenticator app.");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const res = await api<LoginSuccessPayload>("POST", "/api/auth/login/verify-2fa", {
        challenge_token: challengeToken,
        code: cleaned,
        use_backup_code: useBackupCode,
      });
      await completeAuthenticatedLogin(res);
    } catch (error) {
      if (error instanceof ApiError && error.code === "TWO_FACTOR_CHALLENGE_EXPIRED") {
        switchToLogin();
        setErr(error.message || "Your verification session expired. Please sign in again.");
      } else if (error instanceof ApiError && error.status === 429) {
        setErr(error.message || "Too many failed attempts. Please wait 15 minutes and try again.");
      } else {
        setErr((error as Error).message || "Invalid verification code.");
      }
    } finally {
      setBusy(false);
    }
  };

  const submitForgot = async (e: Event) => {
    e.preventDefault();
    if (isOffline) {
      setErr("An internet connection is required to request a password reset.");
      return;
    }
    const cleaned = forgotIdentifier.trim();
    if (!cleaned) {
      setErr("Enter your username or email address.");
      return;
    }
    setBusy(true);
    setErr(null);
    setForgotSuccessMessage(null);
    try {
      const res = await api<{ ok: boolean; message: string }>("POST", "/api/auth/forgot-password", {
        identifier: cleaned,
      });
      setForgotSuccessMessage(
        res.message ||
          "If an active account with an email address matches what you entered, a password reset link has been sent.",
      );
    } catch (error) {
      setErr((error as Error).message || "Unable to process your request right now.");
    } finally {
      setBusy(false);
    }
  };

  const submitReset = async (e: Event) => {
    e.preventDefault();
    if (isOffline) {
      setErr("An internet connection is required to reset your password.");
      return;
    }
    if (!resetToken.trim()) {
      setErr("Reset token is missing. Please open the full link from your email or request a new one.");
      return;
    }
    if (newPassword.length < 6) {
      setErr("New password must be at least 6 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setErr("New password and confirmation do not match.");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const res = await api<{ ok: boolean; message: string }>("POST", "/api/auth/reset-password", {
        token: resetToken.trim(),
        new_password: newPassword,
      });
      setNewPassword("");
      setConfirmPassword("");
      setResetToken("");
      switchToLogin(res.message || "Your password has been updated. Please sign in with your new password.");
    } catch (error) {
      setErr((error as Error).message || "Invalid or expired reset link. Please request a new one.");
    } finally {
      setBusy(false);
    }
  };

  const activeNotice = localNotice || notice;

  return (
    <div class="login-screen">
      <div class="login-card">
        <div class="login-header">
          <BrandLogo branding={branding} variant="login" />
          <h1>
            {mode === "2fa"
              ? "Two-Factor Verification"
              : mode === "forgot"
                ? "Forgot Password"
                : mode === "reset"
                  ? "Set New Password"
                  : companyName || branding?.company_name || "Rikin"}
          </h1>
          <p class="login-subtitle">
            {mode === "2fa"
              ? useBackupCode
                ? `Enter one of your single-use backup recovery codes for ${challengeDisplayName || username}.`
                : `Enter the 6-digit code from your authenticator app for ${challengeDisplayName || username}.`
              : mode === "forgot"
                ? "Enter your username or email to receive a 30-minute one-time reset link."
                : mode === "reset"
                  ? "Choose a new password for your account."
                  : branding?.company_tagline || "Sign in to access your dispatch and field workspace."}
          </p>
        </div>

        {mode === "login" && activeNotice && (
          <div class="login-notice" role="status">
            <CheckCircle2 size={15} />
            <span>{activeNotice}</span>
          </div>
        )}

        {isOffline && (
          <div class="login-notice login-notice-warn" role="alert">
            <WifiOff size={15} />
            <span>You are currently offline. Connect to the internet to verify your credentials.</span>
          </div>
        )}

        {err && (
          <div class="login-error" role="alert">
            <AlertCircle size={15} />
            <span>{err}</span>
          </div>
        )}

        {mode === "login" && (
          <form class="login-form" onSubmit={submitLogin} autocomplete="on">
            <div class="form-group">
              <label for="login-username">Username</label>
              <input
                id="login-username"
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellcheck={false}
                required
                autoFocus
                disabled={busy || isOffline}
                value={username}
                onInput={(e) => setUsername((e.target as HTMLInputElement).value)}
                placeholder="Enter username"
              />
            </div>

            <div class="form-group">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                <label for="login-password" style={{ marginBottom: 0 }}>
                  Password
                </label>
                <button
                  type="button"
                  class="btn-link-inline"
                  style={{ fontSize: "12.5px" }}
                  disabled={busy}
                  onClick={() => {
                    setMode("forgot");
                    setErr(null);
                    setLocalNotice(null);
                    setForgotSuccessMessage(null);
                    setForgotIdentifier(username.trim());
                  }}
                >
                  Forgot Password?
                </button>
              </div>
              <div class="login-password-wrap" style={{ marginTop: "6px" }}>
                <input
                  id="login-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  required
                  disabled={busy || isOffline}
                  value={password}
                  onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
                  placeholder="Enter password"
                />
                <button
                  type="button"
                  class="login-password-toggle"
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowPassword((prev) => !prev)}
                  tabIndex={-1}
                >
                  {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            <button type="submit" class="btn btn-primary login-submit-btn" disabled={busy || isOffline}>
              <Lock size={15} />
              <span>{busy ? "Signing in..." : "Sign In"}</span>
            </button>
          </form>
        )}

        {mode === "2fa" && (
          <form class="login-form" onSubmit={submitTwoFactor} autocomplete="off">
            <div class="form-group">
              <label for="login-2fa-code">
                {useBackupCode ? "Backup Recovery Code" : "6-Digit Authenticator Code"}
              </label>
              <input
                id="login-2fa-code"
                type="text"
                inputMode={useBackupCode ? "text" : "numeric"}
                autoComplete="one-time-code"
                autoCapitalize="characters"
                autoCorrect="off"
                spellcheck={false}
                required
                autoFocus
                disabled={busy || isOffline}
                value={twoFactorCode}
                onInput={(e) => setTwoFactorCode((e.target as HTMLInputElement).value)}
                placeholder={useBackupCode ? "XXXXX-XXXXX" : "000000"}
                class="mono-num"
                style={{ letterSpacing: useBackupCode ? "0.08em" : "0.2em", textAlign: "center", fontSize: "1.05rem" }}
              />
            </div>

            <button type="submit" class="btn btn-primary login-submit-btn" disabled={busy || isOffline}>
              <ShieldCheck size={15} />
              <span>{busy ? "Verifying..." : "Verify & Sign In"}</span>
            </button>

            <button
              type="button"
              class="btn-link-inline"
              style={{ fontSize: "12.5px", alignSelf: "center" }}
              disabled={busy}
              onClick={() => {
                setUseBackupCode((prev) => !prev);
                setTwoFactorCode("");
                setErr(null);
              }}
            >
              {useBackupCode ? "Use 6-digit authenticator app code instead" : "Lost your phone? Use a backup recovery code"}
            </button>

            <button
              type="button"
              class="btn login-submit-btn"
              disabled={busy}
              onClick={() => switchToLogin()}
            >
              <ArrowLeft size={15} />
              <span>Back to Sign In</span>
            </button>
          </form>
        )}

        {mode === "forgot" && (
          <div class="login-form">
            {forgotSuccessMessage ? (
              <div class="login-notice" role="status">
                <CheckCircle2 size={15} />
                <span>{forgotSuccessMessage}</span>
              </div>
            ) : (
              <form class="login-form" onSubmit={submitForgot}>
                <div class="form-group">
                  <label for="forgot-identifier">Username or Email Address</label>
                  <input
                    id="forgot-identifier"
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellcheck={false}
                    required
                    autoFocus
                    disabled={busy || isOffline}
                    value={forgotIdentifier}
                    onInput={(e) => setForgotIdentifier((e.target as HTMLInputElement).value)}
                    placeholder="name@company.com or username"
                  />
                </div>
                <button type="submit" class="btn btn-primary login-submit-btn" disabled={busy || isOffline}>
                  <Mail size={15} />
                  <span>{busy ? "Sending Reset Link..." : "Send Reset Link"}</span>
                </button>
              </form>
            )}

            <div class="login-notice" style={{ fontSize: "12.5px" }}>
              <AlertCircle size={15} />
              <span>
                <strong>No email on your account?</strong> Field technicians without an email address on file should
                contact dispatch or an administrator for a one-time temporary password reset.
              </span>
            </div>

            <button
              type="button"
              class="btn login-submit-btn"
              disabled={busy}
              onClick={() => switchToLogin()}
            >
              <ArrowLeft size={15} />
              <span>Back to Sign In</span>
            </button>
          </div>
        )}

        {mode === "reset" && (
          <form class="login-form" onSubmit={submitReset} autocomplete="off">
            {!initialResetToken && (
              <div class="form-group">
                <label for="reset-token-input">Reset Token</label>
                <input
                  id="reset-token-input"
                  type="text"
                  required
                  disabled={busy || isOffline}
                  value={resetToken}
                  onInput={(e) => setResetToken((e.target as HTMLInputElement).value)}
                  placeholder="Paste reset token from your email"
                />
              </div>
            )}

            <div class="form-group">
              <label for="reset-new-password">New Password</label>
              <div class="login-password-wrap">
                <input
                  id="reset-new-password"
                  type={showNewPassword ? "text" : "password"}
                  autoComplete="new-password"
                  required
                  minLength={6}
                  autoFocus={Boolean(initialResetToken)}
                  disabled={busy || isOffline}
                  value={newPassword}
                  onInput={(e) => setNewPassword((e.target as HTMLInputElement).value)}
                  placeholder="At least 6 characters"
                />
                <button
                  type="button"
                  class="login-password-toggle"
                  aria-label={showNewPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowNewPassword((prev) => !prev)}
                  tabIndex={-1}
                >
                  {showNewPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            <div class="form-group">
              <label for="reset-confirm-password">Confirm New Password</label>
              <input
                id="reset-confirm-password"
                type={showNewPassword ? "text" : "password"}
                autoComplete="new-password"
                required
                minLength={6}
                disabled={busy || isOffline}
                value={confirmPassword}
                onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
                placeholder="Re-enter new password"
              />
            </div>

            <button type="submit" class="btn btn-primary login-submit-btn" disabled={busy || isOffline}>
              <KeyRound size={15} />
              <span>{busy ? "Resetting Password..." : "Reset Password"}</span>
            </button>

            <button
              type="button"
              class="btn login-submit-btn"
              disabled={busy}
              onClick={() => switchToLogin()}
            >
              <ArrowLeft size={15} />
              <span>Back to Sign In</span>
            </button>
          </form>
        )}

        <div class="login-footer-hint">
          <span>Sessions stay signed in for 30 days and support offline field access.</span>
        </div>
      </div>
    </div>
  );
}
