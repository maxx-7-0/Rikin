import { useState } from "preact/hooks";
import { KeyRound, Lock, LogOut, Save, ShieldCheck, UserCog } from "lucide-preact";
import { api } from "../../api";
import type { AuthStatusState } from "../../types";
import { AccountSecurityCards } from "../account-security-cards";

export function AccountSecuritySection({
  authStatus,
  onRequestAdminPin,
  onLockAdminPin,
  onLogout,
  onRefreshAuth,
  onSavedBanner,
  onError,
}: {
  authStatus: AuthStatusState;
  onRequestAdminPin: () => void;
  onLockAdminPin: () => Promise<void>;
  onLogout: () => Promise<void>;
  onRefreshAuth: () => Promise<void>;
  onSavedBanner: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);

  const [newAdminPin, setNewAdminPin] = useState("");
  const [savingAdminPin, setSavingAdminPin] = useState(false);

  const isSystemAdmin = Boolean(authStatus.user?.isSystemAdmin);
  const isAdminUnlocked = Boolean(authStatus.adminUnlocked);

  const handleChangePassword = async (e: Event) => {
    e.preventDefault();
    if (savingPassword) return;
    if (newPassword.length < 12) {
      onError("New password must be at least 12 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      onError("New password and confirmation do not match.");
      return;
    }
    setSavingPassword(true);
    onSavedBanner(null);
    try {
      await api("PUT", "/api/auth/password", {
        current_password: currentPassword,
        new_password: newPassword,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      await onRefreshAuth();
      onSavedBanner("Password updated. Other device sessions were signed out.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingPassword(false);
    }
  };

  const handleUpdateAdminPin = async (e: Event) => {
    e.preventDefault();
    if (savingAdminPin || newAdminPin.trim().length < 4) return;
    setSavingAdminPin(true);
    onSavedBanner(null);
    try {
      await api("PUT", "/api/auth/admin-pin", { new_pin: newAdminPin.trim() });
      setNewAdminPin("");
      onSavedBanner("Admin Step-Up PIN updated.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingAdminPin(false);
    }
  };

  return (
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
            <label htmlFor="acct-new-pw">New Password (min 12 characters)</label>
            <input
              id="acct-new-pw"
              type="password"
              required
              minLength={12}
              autoComplete="new-password"
              placeholder="At least 12 characters"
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
              minLength={12}
              autoComplete="new-password"
              value={confirmPassword}
              onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
            />
          </div>
          <div class="settings-actions">
            <button
              type="submit"
              class="btn btn-primary btn-sm"
              disabled={savingPassword || !currentPassword || newPassword.length < 12}
            >
              <Save size={14} /> {savingPassword ? "Updating..." : "Update Password"}
            </button>
          </div>
        </form>
      </section>

      <AccountSecurityCards
        authStatus={authStatus}
        onRefreshAuth={onRefreshAuth}
        onSavedBanner={(msg) => onSavedBanner(msg)}
        onError={(msg) => onError(msg)}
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
  );
}
