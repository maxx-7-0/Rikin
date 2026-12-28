import { useState } from "preact/hooks";
import { api } from "../api";
import type { StaffSessionUser, WorkspaceSettings } from "../types";
import { BrandLogo } from "./brand-logo";
import { AlertCircle, Eye, EyeOff, KeyRound, LogOut, ShieldAlert } from "lucide-preact";

export function ForcePasswordChangeView({
  companyName,
  branding,
  user,
  onSuccess,
  onLogout,
}: {
  companyName?: string;
  branding?: Partial<WorkspaceSettings> | null;
  user: StaffSessionUser;
  onSuccess: () => void | Promise<void>;
  onLogout: () => void | Promise<void>;
}) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    if (!currentPassword) {
      setErr("Enter your current or temporary password.");
      return;
    }
    if (newPassword.length < 12) {
      setErr("New password must be at least 12 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setErr("New password and confirmation do not match.");
      return;
    }
    if (newPassword === currentPassword) {
      setErr("New password must be different from your temporary password.");
      return;
    }

    setBusy(true);
    setErr(null);
    try {
      await api("POST", "/api/auth/change-password", {
        current_password: currentPassword,
        new_password: newPassword,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      await onSuccess();
    } catch (error) {
      setErr((error as Error).message || "Unable to update password.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="login-screen">
      <div class="login-card">
        <div class="login-header">
          <BrandLogo branding={branding} variant="login" />
          <h1>Password Change Required</h1>
          <p class="login-subtitle">
            Signed in as <strong>{user.displayName}</strong> (@{user.username}). Set a new password before continuing
            to {companyName || branding?.company_name || "Rikin"}.
          </p>
        </div>

        <div class="login-notice" role="status">
          <ShieldAlert size={15} />
          <span>
            Your account requires a new password before workspace access is unlocked. Other device sessions will be
            signed out automatically.
          </span>
        </div>

        {err && (
          <div class="login-error" role="alert">
            <AlertCircle size={15} />
            <span>{err}</span>
          </div>
        )}

        <form class="login-form" onSubmit={submit} autocomplete="off">
          <div class="form-group">
            <label for="force-current-password">Current / Temporary Password</label>
            <div class="login-password-wrap">
              <input
                id="force-current-password"
                type={showCurrent ? "text" : "password"}
                autoComplete="current-password"
                required
                autoFocus
                disabled={busy}
                value={currentPassword}
                onInput={(e) => setCurrentPassword((e.target as HTMLInputElement).value)}
                placeholder="Enter current or temporary password"
              />
              <button
                type="button"
                class="login-password-toggle"
                aria-label={showCurrent ? "Hide password" : "Show password"}
                onClick={() => setShowCurrent((prev) => !prev)}
                tabIndex={-1}
              >
                {showCurrent ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          </div>

          <div class="form-group">
            <label for="force-new-password">New Password</label>
            <div class="login-password-wrap">
              <input
                id="force-new-password"
                type={showNew ? "text" : "password"}
                autoComplete="new-password"
                required
                minLength={12}
                disabled={busy}
                value={newPassword}
                onInput={(e) => setNewPassword((e.target as HTMLInputElement).value)}
                placeholder="At least 12 characters"
              />
              <button
                type="button"
                class="login-password-toggle"
                aria-label={showNew ? "Hide new password" : "Show new password"}
                onClick={() => setShowNew((prev) => !prev)}
                tabIndex={-1}
              >
                {showNew ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          </div>

          <div class="form-group">
            <label for="force-confirm-password">Confirm New Password</label>
            <input
              id="force-confirm-password"
              type={showNew ? "text" : "password"}
              autoComplete="new-password"
              required
              minLength={12}
              disabled={busy}
              value={confirmPassword}
              onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
              placeholder="Re-enter new password"
            />
          </div>

          <button type="submit" class="btn btn-primary login-submit-btn" disabled={busy}>
            <KeyRound size={15} />
            <span>{busy ? "Updating Password..." : "Update Password & Continue"}</span>
          </button>

          <button
            type="button"
            class="btn login-submit-btn"
            disabled={busy}
            onClick={() => void onLogout()}
          >
            <LogOut size={15} />
            <span>Sign Out</span>
          </button>
        </form>
      </div>
    </div>
  );
}
