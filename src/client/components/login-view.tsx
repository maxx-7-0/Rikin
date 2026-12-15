import { useState } from "preact/hooks";
import { api, ApiError, setAuthToken } from "../api";
import { saveCachedSession } from "../offline-auth";
import type { StaffSessionUser, WorkspaceSettings } from "../types";
import { BrandLogo } from "./brand-logo";
import { AlertCircle, Eye, EyeOff, Lock, WifiOff } from "lucide-preact";

export interface LoginSuccessPayload {
  token?: string;
  user: StaffSessionUser;
  landingRoute?: string;
  sessionExpiresAt?: string;
}

export function LoginView({
  companyName,
  branding,
  notice,
  onSuccess,
}: {
  companyName?: string;
  branding?: Partial<WorkspaceSettings> | null;
  notice?: string | null;
  onSuccess: (payload: LoginSuccessPayload) => void | Promise<void>;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const isOffline = typeof navigator !== "undefined" && !navigator.onLine;

  const submit = async (e: Event) => {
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
      const res = await api<LoginSuccessPayload>("POST", "/api/auth/login", {
        username: cleanUsername,
        password,
      });
      if (res.token) setAuthToken(res.token);
      if (res.user) {
        await saveCachedSession(res.user);
      }
      await onSuccess(res);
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

  return (
    <div class="login-screen">
      <div class="login-card">
        <div class="login-header">
          <BrandLogo branding={branding} variant="login" />
          <h1>{companyName || branding?.company_name || "OpenFieldService"}</h1>
          <p class="login-subtitle">
            {branding?.company_tagline || "Sign in to access your dispatch and field workspace."}
          </p>
        </div>

        {notice && (
          <div class="login-notice" role="status">
            <AlertCircle size={15} />
            <span>{notice}</span>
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

        <form class="login-form" onSubmit={submit} autocomplete="on">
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
            <label for="login-password">Password</label>
            <div class="login-password-wrap">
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

        <div class="login-footer">
          <span>Sessions stay signed in for 30 days and support offline field access.</span>
        </div>
      </div>
    </div>
  );
}
