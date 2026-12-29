import { KeyRound, Lock, ShieldAlert, Unlock } from "lucide-preact";
import { useAdminPinCountdown } from "../hooks/use-admin-pin-countdown";
import type { AuthStatusState } from "../types";
import { UnifiedAuditLogSection } from "./settings/unified-audit-log-section";

export function AuditLogPage({
  authStatus,
  onRequestAdminPin,
  onLockAdminPin,
  onRefreshAuth,
}: {
  authStatus: AuthStatusState;
  onRequestAdminPin: () => void;
  onLockAdminPin: () => Promise<void>;
  onRefreshAuth?: () => Promise<void>;
}) {
  const isSystemAdmin = Boolean(authStatus.user?.isSystemAdmin);
  const isAdminUnlocked = Boolean(authStatus.adminUnlocked);
  const adminUnlockedUntil =
    authStatus.adminUnlockedUntil ?? authStatus.expires_at ?? authStatus.user?.adminUnlockedUntil ?? null;
  const adminPinCountdown = useAdminPinCountdown(isAdminUnlocked, adminUnlockedUntil, () => {
    if (onRefreshAuth) void onRefreshAuth();
  });

  if (!isSystemAdmin) {
    return (
      <div class="page">
        <div class="empty-state">
          <ShieldAlert size={36} />
          <h2>Administrator Access Required</h2>
          <p>Only active Administrators can view the workspace Audit Log and export compliance history.</p>
        </div>
      </div>
    );
  }

  return (
    <div class="page audit-log-standalone-page">
      <div class="page-header">
        <div>
          <h1>Audit Log</h1>
          <p class="text-muted">
            Unified security authentication, compliance policy, billing &amp; credit, and role permission activity trail.
          </p>
        </div>
        <div class="page-header-right">
          {isAdminUnlocked ? (
            <div class="admin-pin-status-group">
              <span class="sudo-active-pill tabular-nums" title={adminPinCountdown.tooltip}>
                <Unlock size={13} /> {adminPinCountdown.badgeLabel}
              </span>
              <button
                type="button"
                data-tour="admin-pin-unlock"
                class="btn btn-sm"
                onClick={() => void onLockAdminPin()}
              >
                <Lock size={14} /> Lock Admin PIN
              </button>
            </div>
          ) : (
            <button
              type="button"
              data-tour="admin-pin-unlock"
              class="btn btn-primary btn-sm"
              onClick={onRequestAdminPin}
            >
              <Lock size={14} /> Unlock Admin PIN
            </button>
          )}
        </div>
      </div>

      {!isAdminUnlocked ? (
        <div class="sudo-gate-card">
          <div class="sudo-gate-icon">
            <Lock size={24} />
          </div>
          <h2>Admin Step-Up PIN Required</h2>
          <p class="text-muted">
            Verify your Admin PIN to inspect the <strong>Unified Audit Log &amp; Data</strong> and export CSV history for 20 minutes (sliding while active).
          </p>
          <button type="button" data-tour="admin-pin-unlock" class="btn btn-primary" onClick={onRequestAdminPin}>
            <KeyRound size={15} /> Unlock with Admin PIN
          </button>
        </div>
      ) : (
        <UnifiedAuditLogSection />
      )}
    </div>
  );
}
