import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { Download, FileText, RefreshCw, Search, ShieldAlert, ShieldCheck } from "lucide-preact";
import { api } from "../../api";
import type { AuthAuditLogEntry } from "../../types";
import type { ReviewAuditEntry } from "../google-reviews-settings-card";

export type UnifiedAuditCategory =
  | "all"
  | "security"
  | "settings_compliance"
  | "billing_credits"
  | "roles";

interface BillingCreditAuditRow {
  id: string;
  event_type: "credit_issued" | "credit_applied";
  actor: string;
  customer_name: string;
  invoice_number: string;
  amount_cents: number;
  reason: string;
  created_at: string;
}

interface AuditDetailChip {
  label: string;
  tone?: "neutral" | "info" | "warning" | "success";
}

interface UnifiedAuditRow {
  id: string;
  category: Exclude<UnifiedAuditCategory, "all">;
  timestamp: string;
  sortKey: number;
  eventLabel: string;
  badgeClass: string;
  actor: string;
  target: string;
  targetSub?: string;
  chips: AuditDetailChip[];
  summaryText: string;
  ipAddress?: string;
  deviceLabel?: string;
  rawUserAgent?: string;
}

function summarizeAuditDevice(ua: string | null | undefined): string {
  const raw = (ua || "").trim();
  if (!raw) return "—";
  const isMobile = /Mobile|Android|iPhone|iPad/i.test(raw);
  const browser = /Edg\//i.test(raw)
    ? "Edge"
    : /Chrome\//i.test(raw)
      ? "Chrome"
      : /Firefox\//i.test(raw)
        ? "Firefox"
        : /Safari\//i.test(raw)
          ? "Safari"
          : /Rikin/i.test(raw)
            ? "Rikin Field"
            : "HTTP Client";
  const os = /iPhone|iPad/i.test(raw)
    ? "iOS"
    : /Android/i.test(raw)
      ? "Android"
      : /Mac OS X/i.test(raw)
        ? "macOS"
        : /Windows/i.test(raw)
          ? "Windows"
          : /Linux/i.test(raw)
            ? "Linux"
            : "";
  if (!os) return browser;
  return `${browser} · ${os}${isMobile ? " (Mobile)" : ""}`;
}

const AUDIT_ACTION_LABELS: Record<string, { label: string; badgeClass: string }> = {
  user_login: { label: "Sign In", badgeClass: "badge-info" },
  user_deactivated: { label: "User Deactivated", badgeClass: "badge-warning" },
  user_reactivated: { label: "User Reactivated", badgeClass: "badge-success" },
  user_deleted: { label: "User Deleted", badgeClass: "badge-warning" },
  admin_password_reset: { label: "Admin Password Reset", badgeClass: "badge-warning" },
  admin_password_set: { label: "Admin Set Password", badgeClass: "badge-warning" },
  self_password_change: { label: "Password Changed", badgeClass: "badge-info" },
  password_reset_requested: { label: "Reset Link Requested", badgeClass: "badge-info" },
  self_password_reset_completed: { label: "Reset Link Completed", badgeClass: "badge-success" },
  totp_enabled: { label: "2FA Enabled", badgeClass: "badge-success" },
  totp_disabled: { label: "2FA Disabled", badgeClass: "badge-warning" },
  totp_backup_codes_regenerated: { label: "Backup Codes Regenerated", badgeClass: "badge-info" },
  totp_backup_code_used: { label: "Backup Code Used", badgeClass: "badge-warning" },
  admin_totp_reset: { label: "Admin Reset 2FA", badgeClass: "badge-warning" },
  self_email_updated: { label: "Recovery Email Updated", badgeClass: "badge-info" },
  self_session_revoked: { label: "Device Session Revoked", badgeClass: "badge-info" },
  role_created: { label: "Role Created", badgeClass: "badge-success" },
  role_updated: { label: "Role Permissions Updated", badgeClass: "badge-info" },
  role_deleted: { label: "Role Deleted", badgeClass: "badge-warning" },
};

const ROLE_ACTIONS = new Set(["role_created", "role_updated", "role_deleted"]);

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const normalized = iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`;
  const t = Date.parse(normalized);
  return Number.isFinite(t) ? t : 0;
}

function formatAuditTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const normalized = iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatCents(cents: number): string {
  const dollars = (Number(cents || 0) / 100).toFixed(2);
  return `$${dollars}`;
}

function formatAuthDetailBadges(meta: Record<string, unknown> | null | undefined): AuditDetailChip[] {
  const entries = Object.entries(meta || {}).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (entries.length === 0) return [];
  const chips: AuditDetailChip[] = [];

  for (const [key, rawVal] of entries) {
    if (key === "scope") {
      const scopeStr = String(rawVal).toLowerCase();
      if (scopeStr === "single_device") {
        chips.push({ label: "Single device", tone: "info" });
      } else if (scopeStr === "current_device") {
        chips.push({ label: "Current device", tone: "info" });
      } else if (scopeStr === "other_devices") {
        chips.push({ label: "Other devices", tone: "warning" });
      } else if (scopeStr === "all_devices") {
        chips.push({ label: "All devices", tone: "warning" });
      } else {
        chips.push({ label: scopeStr.replace(/_/g, " "), tone: "neutral" });
      }
      continue;
    }

    if (key === "forced") {
      if (rawVal === true || rawVal === "true" || rawVal === 1) {
        chips.push({ label: "Forced password update", tone: "warning" });
      } else {
        chips.push({ label: "Voluntary change", tone: "neutral" });
      }
      continue;
    }

    if (key === "sessions_revoked") {
      if (rawVal === true || rawVal === "true" || rawVal === 1) {
        chips.push({ label: "Sessions revoked", tone: "warning" });
      }
      continue;
    }

    if (key === "revoked_count") {
      const count = Number(rawVal);
      if (Number.isFinite(count)) {
        chips.push({
          label: `${count} ${count === 1 ? "session" : "sessions"} signed out`,
          tone: count > 0 ? "warning" : "neutral",
        });
      }
      continue;
    }

    if (key === "has_email") {
      chips.push({
        label: rawVal ? "Recovery email set" : "Recovery email cleared",
        tone: rawVal ? "success" : "neutral",
      });
      continue;
    }

    if (key === "remaining_codes") {
      const count = Number(rawVal);
      if (Number.isFinite(count)) {
        chips.push({ label: `${count} backup ${count === 1 ? "code" : "codes"} left`, tone: "info" });
      }
      continue;
    }

    if (key === "role_name") {
      chips.push({ label: `Role: ${String(rawVal)}`, tone: "info" });
      continue;
    }

    if (key === "affected_users") {
      const count = Number(rawVal);
      if (Number.isFinite(count)) {
        chips.push({ label: `${count} ${count === 1 ? "user" : "users"} affected`, tone: "neutral" });
      }
      continue;
    }

    if (key === "cloned") {
      chips.push({ label: rawVal ? "Cloned from template" : "Created blank", tone: "neutral" });
      continue;
    }

    if (key === "method") {
      const m = String(rawVal).replace(/_/g, " ");
      chips.push({ label: m.charAt(0).toUpperCase() + m.slice(1), tone: "neutral" });
      continue;
    }

    if (typeof rawVal === "boolean") {
      const prettyKey = key.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
      chips.push({ label: `${prettyKey}: ${rawVal ? "Yes" : "No"}`, tone: rawVal ? "info" : "neutral" });
      continue;
    }

    const prettyKey = key.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
    chips.push({ label: `${prettyKey}: ${String(rawVal)}`, tone: "neutral" });
  }

  return chips;
}

const REVIEW_AUDIT_LABELS: Record<string, { label: string; badgeClass: string; chip: string }> = {
  enabled_reviews: { label: "Enabled Automated Reviews", badgeClass: "badge-success", chip: "Google Reviews enabled" },
  disabled_reviews: { label: "Disabled Automated Reviews", badgeClass: "badge-warning", chip: "Google Reviews disabled" },
  enabled_review_gating: {
    label: "Enabled 1-3 Star Review Gating",
    badgeClass: "badge-warning",
    chip: "Review suppression turned ON",
  },
  disabled_review_gating: {
    label: "Disabled 1-3 Star Review Gating",
    badgeClass: "badge-success",
    chip: "Review suppression turned OFF",
  },
  updated_review_url: { label: "Updated Google Review URL", badgeClass: "badge-info", chip: "Review URL changed" },
  updated_trigger_event: {
    label: "Updated Review Trigger Event",
    badgeClass: "badge-info",
    chip: "Trigger event updated",
  },
};

function csvSafeCell(value: string): string {
  const raw = String(value ?? "");
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

const CATEGORY_LABELS: Record<UnifiedAuditCategory, string> = {
  all: "All",
  security: "Security & Auth",
  settings_compliance: "Settings & Compliance",
  billing_credits: "Billing & Credits",
  roles: "Roles",
};

export function UnifiedAuditLogSection() {
  const [rows, setRows] = useState<UnifiedAuditRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<UnifiedAuditCategory>("all");
  const [query, setQuery] = useState("");
  const [exporting, setExporting] = useState(false);

  const loadAllLogs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [authRes, reviewRes, billingRes] = await Promise.all([
        api<{ entries: AuthAuditLogEntry[] }>("GET", "/api/admin/audit-log?limit=200").catch(() => ({
          entries: [] as AuthAuditLogEntry[],
        })),
        api<{ audit_logs?: ReviewAuditEntry[] }>("GET", "/api/settings/reviews").catch(() => ({
          audit_logs: [] as ReviewAuditEntry[],
        })),
        api<{ entries?: BillingCreditAuditRow[] }>("GET", "/api/admin/audit-log/billing-credits?limit=150").catch(
          () => ({ entries: [] as BillingCreditAuditRow[] }),
        ),
      ]);

      const merged: UnifiedAuditRow[] = [];

      for (const entry of authRes.entries || []) {
        const isRole = ROLE_ACTIONS.has(entry.action);
        const meta = AUDIT_ACTION_LABELS[entry.action];
        const chips = formatAuthDetailBadges(entry.metadata);
        const roleName =
          typeof entry.metadata?.role_name === "string" ? entry.metadata.role_name : undefined;
        merged.push({
          id: `auth-${entry.id}`,
          category: isRole ? "roles" : "security",
          timestamp: entry.created_at,
          sortKey: parseTimestampMs(entry.created_at),
          eventLabel: meta?.label || entry.action,
          badgeClass: meta?.badgeClass || "badge-info",
          actor: entry.actor_username ? `@${entry.actor_username}` : "system",
          target: isRole
            ? roleName || "Role Matrix"
            : entry.target_display_name || entry.target_username || "—",
          targetSub: !isRole && entry.target_username ? `@${entry.target_username}` : undefined,
          chips,
          summaryText: chips.map((c) => c.label).join("; "),
          ipAddress: entry.ip_address || "",
          deviceLabel: summarizeAuditDevice(entry.user_agent),
          rawUserAgent: entry.user_agent || "",
        });
      }

      for (const r of reviewRes.audit_logs || []) {
        const meta = REVIEW_AUDIT_LABELS[r.action];
        const label =
          meta?.label || r.action.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
        const chips: AuditDetailChip[] = [
          {
            label: meta?.chip || label,
            tone: r.action === "enabled_review_gating" ? "warning" : "info",
          },
        ];
        merged.push({
          id: `review-${r.id}`,
          category: "settings_compliance",
          timestamp: r.created_at,
          sortKey: parseTimestampMs(r.created_at),
          eventLabel: label,
          badgeClass: meta?.badgeClass || "badge-info",
          actor: r.username ? `@${r.username}` : r.display_name || "Admin",
          target: "Google Reviews Policy",
          chips,
          summaryText: chips.map((c) => c.label).join("; "),
        });
      }

      for (const b of billingRes.entries || []) {
        const isIssued = b.event_type === "credit_issued";
        const chips: AuditDetailChip[] = [
          { label: formatCents(b.amount_cents), tone: isIssued ? "success" : "info" },
        ];
        if (b.invoice_number) {
          chips.push({ label: `Invoice #${b.invoice_number}`, tone: "neutral" });
        }
        if (b.reason) {
          chips.push({ label: b.reason, tone: "neutral" });
        }
        merged.push({
          id: `billing-${b.id}`,
          category: "billing_credits",
          timestamp: b.created_at,
          sortKey: parseTimestampMs(b.created_at),
          eventLabel: isIssued ? "Account Credit Issued" : "Credit Applied to Invoice",
          badgeClass: isIssued ? "badge-success" : "badge-info",
          actor: b.actor || "system",
          target: b.customer_name || "Customer",
          chips,
          summaryText: chips.map((c) => c.label).join("; "),
        });
      }

      merged.sort((a, b) => b.sortKey - a.sortKey);
      setRows(merged);
    } catch (err) {
      setError((err as Error).message || "Unable to load unified audit log.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAllLogs();
  }, [loadAllLogs]);

  const counts = useMemo(() => {
    const out: Record<UnifiedAuditCategory, number> = {
      all: rows.length,
      security: 0,
      settings_compliance: 0,
      billing_credits: 0,
      roles: 0,
    };
    for (const r of rows) {
      out[r.category] += 1;
    }
    return out;
  }, [rows]);

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (category !== "all" && r.category !== category) return false;
      if (!q) return true;
      return (
        r.eventLabel.toLowerCase().includes(q) ||
        r.actor.toLowerCase().includes(q) ||
        r.target.toLowerCase().includes(q) ||
        (r.targetSub && r.targetSub.toLowerCase().includes(q)) ||
        (r.ipAddress && r.ipAddress.toLowerCase().includes(q)) ||
        (r.deviceLabel && r.deviceLabel.toLowerCase().includes(q)) ||
        r.summaryText.toLowerCase().includes(q) ||
        CATEGORY_LABELS[r.category].toLowerCase().includes(q)
      );
    });
  }, [rows, category, query]);

  const handleExportCsv = () => {
    if (exporting || filteredRows.length === 0) return;
    setExporting(true);
    try {
      const header = ["Timestamp", "Category", "Event", "Actor", "Target", "IP Address", "Device", "Details"].join(",");
      const lines = filteredRows.map((r) =>
        [
          csvSafeCell(r.timestamp),
          csvSafeCell(CATEGORY_LABELS[r.category]),
          csvSafeCell(r.eventLabel),
          csvSafeCell(r.actor),
          csvSafeCell(r.targetSub ? `${r.target} (${r.targetSub})` : r.target),
          csvSafeCell(r.ipAddress || ""),
          csvSafeCell(r.rawUserAgent || r.deviceLabel || ""),
          csvSafeCell(r.summaryText),
        ].join(","),
      );
      const csv = [header, ...lines].join("\r\n");
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `rikin-unified-audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  return (
    <section class="settings-section-block">
      <div class="settings-section-head">
        <div class="settings-section-title">
          <FileText size={16} />
          <div>
            <h2>Audit Log &amp; Data</h2>
            <p class="form-hint" style={{ margin: "2px 0 0" }}>
              Unified activity ledger combining authentication &amp; security events, Google Review compliance changes,
              billing credits, and role permission updates.
            </p>
          </div>
        </div>
        <div class="action-btns">
          <button type="button" class="btn btn-sm" disabled={loading} onClick={() => void loadAllLogs()}>
            <RefreshCw size={13} /> Refresh
          </button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            disabled={exporting || filteredRows.length === 0}
            onClick={handleExportCsv}
          >
            <Download size={13} /> {exporting ? "Exporting..." : "Export CSV"}
          </button>
        </div>
      </div>

      {error && (
        <div class="login-error" role="alert" style={{ marginBottom: "14px" }}>
          <ShieldAlert size={15} />
          <span>{error}</span>
        </div>
      )}

      <div class="audit-unified-toolbar">
        <div class="audit-category-pills" role="tablist" aria-label="Filter audit log by category">
          {(
            ["all", "security", "settings_compliance", "billing_credits", "roles"] as UnifiedAuditCategory[]
          ).map((cat) => (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={category === cat}
              class={`audit-category-btn${category === cat ? " is-active" : ""}`}
              onClick={() => setCategory(cat)}
            >
              <span>{CATEGORY_LABELS[cat]}</span>
              <span class="audit-category-count mono-num">{counts[cat]}</span>
            </button>
          ))}
        </div>

        <div class="audit-search-row">
          <div class="audit-search-input-wrap">
            <Search size={14} class="audit-search-icon" />
            <input
              type="search"
              placeholder="Search actor, target, event, or details..."
              value={query}
              onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            />
          </div>
          <span class="text-muted mono-num" style={{ fontSize: "12px", whiteSpace: "nowrap" }}>
            Showing {filteredRows.length} of {rows.length} events
          </span>
        </div>
      </div>

      {loading && rows.length === 0 ? (
        <div class="loading-text">Loading unified audit log...</div>
      ) : filteredRows.length === 0 ? (
        <div class="empty-state" style={{ padding: "36px 16px" }}>
          <ShieldCheck size={30} />
          <h3>No audit events match your filter</h3>
          <p class="text-muted">
            Password changes, 2FA updates, session revocations, Google Review policy changes, customer account credits,
            and role updates appear here automatically.
          </p>
        </div>
      ) : (
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Category</th>
                <th>Event</th>
                <th>Actor</th>
                <th>Target</th>
                <th>IP Address</th>
                <th>Device</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {filteredRows.map((entry) => (
                <tr key={entry.id}>
                  <td class="mono-num text-muted" style={{ fontSize: "12px", whiteSpace: "nowrap" }}>
                    {formatAuditTimestamp(entry.timestamp)}
                  </td>
                  <td style={{ whiteSpace: "nowrap", fontSize: "12px" }}>
                    <span class="audit-cat-label">{CATEGORY_LABELS[entry.category]}</span>
                  </td>
                  <td>
                    <span class={`badge ${entry.badgeClass}`}>{entry.eventLabel}</span>
                  </td>
                  <td class="mono-num" style={{ fontSize: "12.5px", whiteSpace: "nowrap" }}>
                    {entry.actor}
                  </td>
                  <td style={{ fontSize: "12.5px" }}>
                    <strong>{entry.target}</strong>
                    {entry.targetSub && (
                      <>
                        {" "}
                        <span class="mono-num text-muted">{entry.targetSub}</span>
                      </>
                    )}
                  </td>
                  <td class="mono-num text-muted" style={{ fontSize: "12px", whiteSpace: "nowrap" }}>
                    {entry.ipAddress || "—"}
                  </td>
                  <td
                    class="text-muted"
                    style={{ fontSize: "12px", whiteSpace: "nowrap" }}
                    title={entry.rawUserAgent || undefined}
                  >
                    {entry.deviceLabel || "—"}
                  </td>
                  <td class="audit-details-cell">
                    {entry.chips.length === 0 ? (
                      <span class="text-muted">—</span>
                    ) : (
                      <div class="audit-detail-chips">
                        {entry.chips.map((chip, idx) => (
                          <span
                            key={`${entry.id}-chip-${idx}`}
                            class={`audit-detail-chip tone-${chip.tone || "neutral"}`}
                          >
                            {chip.label}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
