import { useState } from "preact/hooks";
import { api, ApiError } from "../api";
import { AlertCircle, ShieldAlert, X } from "lucide-preact";
import { useBackLayer } from "../hooks/use-back-layer";

export function AdminPinModal({
  title = "Admin Verification Required",
  description = "Enter your Admin PIN to unlock sensitive system settings, AI provider credentials, and user permissions for 20 minutes (sliding while active).",
  onClose,
  onUnlocked,
}: {
  title?: string;
  description?: string;
  onClose: () => void;
  onUnlocked: (adminUnlockedUntil: string) => void | Promise<void>;
}) {
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useBackLayer({
    open: true,
    id: "admin-pin-modal",
    disabled: busy,
    onClose,
  });

  const submit = async (e: Event) => {
    e.preventDefault();
    const cleaned = pin.trim();
    if (cleaned.length < 4) {
      setErr("Enter your 4–8 digit Admin PIN.");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const res = await api<{ ok: boolean; adminUnlocked: boolean; adminUnlockedUntil: string }>(
        "POST",
        "/api/auth/verify-admin-pin",
        { pin: cleaned },
      );
      await onUnlocked(res.adminUnlockedUntil);
      onClose();
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        setErr(error.message || "Too many failed PIN attempts. Wait 15 minutes and try again.");
      } else {
        setErr((error as Error).message || "Invalid Admin PIN.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal modal-sm" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="admin-pin-title">
        <div class="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <ShieldAlert size={18} style={{ color: "var(--warning)" }} />
            <h2 id="admin-pin-title">{title}</h2>
          </div>
          <button type="button" class="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <form onSubmit={submit}>
          <div class="modal-body">
            <p class="form-hint" style={{ marginTop: 0, marginBottom: "14px" }}>
              {description}
            </p>
            {err && (
              <div class="login-error" role="alert" style={{ marginBottom: "12px" }}>
                <AlertCircle size={15} />
                <span>{err}</span>
              </div>
            )}
            <div class="form-group" style={{ marginBottom: 0 }}>
              <label for="sudo-admin-pin">Admin Step-Up PIN</label>
              <input
                id="sudo-admin-pin"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                autoFocus
                maxLength={12}
                value={pin}
                onInput={(e) => setPin((e.target as HTMLInputElement).value)}
                placeholder="Enter Admin PIN"
                disabled={busy}
              />
            </div>
          </div>

          <div class="modal-footer">
            <button type="button" class="btn" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={busy || pin.trim().length < 4}>
              {busy ? "Verifying..." : "Unlock for 20 Minutes"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
