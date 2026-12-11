import { useState } from "preact/hooks";
import { KeyRound, ShieldCheck, X } from "lucide-preact";
import { api, setAuthToken } from "../api";
import type { StaffSessionUser } from "../types";

export interface AuthStatusState {
  rbacEnabled: boolean;
  envAdminConfigured: boolean;
  needsAdminSetup: boolean;
  authenticated: boolean;
  user: StaffSessionUser | null;
}

export function AuthModal({
  authStatus,
  onClose,
  onAuthenticated,
}: {
  authStatus: AuthStatusState;
  onClose: () => void;
  onAuthenticated: (user: StaffSessionUser) => void;
}) {
  const [mode, setMode] = useState<"login" | "setup">(authStatus.needsAdminSetup ? "setup" : "login");
  const [name, setName] = useState("Primary Admin");
  const [pin, setPin] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (submitting) return;
    setErrMsg(null);
    setSubmitting(true);
    try {
      if (mode === "setup") {
        const res = await api<{ token: string; user: StaffSessionUser }>("POST", "/api/auth/setup", {
          name: name.trim() || "Primary Admin",
          pin: pin.trim(),
        });
        setAuthToken(res.token);
        onAuthenticated(res.user);
      } else {
        const res = await api<{ token: string; user: StaffSessionUser }>("POST", "/api/auth/login", {
          pin: pin.trim(),
        });
        setAuthToken(res.token);
        onAuthenticated(res.user);
      }
      onClose();
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div class="modal-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label="Staff PIN Sign-In">
      <div class="modal auth-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <ShieldCheck size={18} />
            <h2>{mode === "setup" ? "Set Up Admin PIN" : "Staff PIN Sign-In"}</h2>
          </div>
          <button type="button" class="btn-icon" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <form class="modal-body" onSubmit={(e) => void handleSubmit(e)}>
          {mode === "setup" ? (
            <p class="text-muted" style={{ marginTop: 0, fontSize: "13px" }}>
              Create a 4–8 digit Admin PIN to turn on role-based access control (Admin, Dispatcher, and Technician).
              Your session stays strictly in memory while this tab is open.
            </p>
          ) : (
            <p class="text-muted" style={{ marginTop: 0, fontSize: "13px" }}>
              Enter your 4–8 digit staff PIN to sign in as Admin, Dispatcher, or Technician.
            </p>
          )}

          {errMsg && (
            <div class="auth-error-box" role="alert">
              {errMsg}
            </div>
          )}

          {mode === "setup" && (
            <div class="form-group" style={{ marginBottom: "12px" }}>
              <label htmlFor="auth-admin-name">Admin Name</label>
              <input
                id="auth-admin-name"
                type="text"
                required
                value={name}
                onInput={(e) => setName((e.target as HTMLInputElement).value)}
              />
            </div>
          )}

          <div class="form-group">
            <label htmlFor="auth-pin-input">
              <KeyRound size={13} /> {mode === "setup" ? "Choose 4–8 Digit PIN" : "Staff PIN"}
            </label>
            <input
              id="auth-pin-input"
              type="password"
              inputMode="numeric"
              pattern="\d{4,8}"
              maxLength={8}
              required
              autoFocus
              placeholder="••••"
              value={pin}
              onInput={(e) => setPin((e.target as HTMLInputElement).value.replace(/\D/g, "").slice(0, 8))}
            />
          </div>

          <div class="modal-footer" style={{ justifyContent: "space-between", marginTop: "16px" }}>
            {!authStatus.envAdminConfigured && authStatus.needsAdminSetup && (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setMode(mode === "setup" ? "login" : "setup")}
              >
                {mode === "setup" ? "Have a PIN? Sign In" : "Claim First Admin PIN"}
              </button>
            )}
            <div class="action-btns" style={{ marginLeft: "auto" }}>
              <button type="button" class="btn" onClick={onClose}>Cancel</button>
              <button type="submit" class="btn btn-primary" disabled={submitting || pin.length < 4}>
                {submitting ? "Verifying..." : mode === "setup" ? "Enable RBAC & Sign In" : "Sign In"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
