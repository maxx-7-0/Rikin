import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  AtSign,
  ExternalLink,
  Lock,
  Mail,
  MessageSquare,
  Pin,
  RefreshCw,
  Search,
  Send,
  Smartphone,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useStaffRealtime } from "../hooks/use-realtime";
import { StatusBadge } from "./status-badge";
import { JobCommsPanel } from "./job-comms-panel";
import type { InboxThread, OutboundMessage } from "../types";

type InboxTab = "threads" | "outbound";
type ThreadFilter = "all" | "unread" | "internal" | "customer" | "mentions";

function formatCompactTime(ts?: string): string {
  if (!ts) return "—";
  const norm = ts.includes("T") ? ts : ts.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ms = Date.parse(withTz);
  if (Number.isNaN(ms)) return ts;
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${d.toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      })}`;
}

export function MessagesInboxView({ initialJobId }: { initialJobId?: string | null }) {
  const { navigate, hasPermission, setError } = useApp();
  const canSendCustomer = hasPermission("action.comms.send_customer");

  const [tab, setTab] = useState<InboxTab>("threads");
  const [filter, setFilter] = useState<ThreadFilter>("all");
  const [search, setSearch] = useState("");
  const [threads, setThreads] = useState<InboxThread[]>([]);
  const [loadingThreads, setLoadingThreads] = useState(true);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(initialJobId || null);

  // Outbound log state
  const [outbound, setOutbound] = useState<OutboundMessage[]>([]);
  const [loadingOutbound, setLoadingOutbound] = useState(false);
  const [outChannel, setOutChannel] = useState("");
  const [outStatus, setOutStatus] = useState("");
  const [outSearch, setOutSearch] = useState("");
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const loadThreads = useCallback(async () => {
    setLoadingThreads(true);
    try {
      const qs = new URLSearchParams({ filter });
      if (search.trim()) qs.set("search", search.trim());
      const res = await api<{ threads: InboxThread[] }>("GET", `/api/comms/inbox?${qs.toString()}`);
      const list = res.threads || [];
      setThreads(list);
      setSelectedJobId((prev) => {
        if (prev && list.some((t) => t.job_id === prev)) return prev;
        if (initialJobId && list.some((t) => t.job_id === initialJobId)) return initialJobId;
        return list[0]?.job_id || null;
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingThreads(false);
    }
  }, [filter, search, initialJobId, setError]);

  const loadOutbound = useCallback(async () => {
    setLoadingOutbound(true);
    try {
      const qs = new URLSearchParams();
      if (outChannel) qs.set("channel", outChannel);
      if (outStatus) qs.set("status", outStatus);
      if (outSearch.trim()) qs.set("search", outSearch.trim());
      const res = await api<{ outbound: OutboundMessage[] }>("GET", `/api/comms/outbound?${qs.toString()}`);
      setOutbound(res.outbound || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingOutbound(false);
    }
  }, [outChannel, outStatus, outSearch, setError]);

  useEffect(() => {
    if (tab === "threads") void loadThreads();
  }, [tab, loadThreads]);

  useEffect(() => {
    if (tab === "outbound") void loadOutbound();
  }, [tab, loadOutbound]);

  useStaffRealtime(true, (ev) => {
    if (ev.type === "message:created" || ev.type === "message:read" || ev.type === "message:pinned") {
      if (tab === "threads") void loadThreads();
    } else if (ev.type === "outbound:logged") {
      if (tab === "outbound") {
        setOutbound((prev) => [ev.entry, ...prev.filter((o) => o.id !== ev.entry.id)]);
      }
    }
  });

  const selectedThread = useMemo(
    () => threads.find((t) => t.job_id === selectedJobId) || null,
    [threads, selectedJobId],
  );

  const handleRetryOutbound = async (id: string) => {
    setRetryingId(id);
    try {
      const res = await api<{ ok: boolean; outbound: OutboundMessage }>(
        "POST",
        `/api/comms/outbound/${encodeURIComponent(id)}/retry`,
      );
      if (res.outbound) {
        setOutbound((prev) => prev.map((o) => (o.id === id ? res.outbound : o)));
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRetryingId(null);
    }
  };

  return (
    <div class="page-view comms-inbox-page">
      <div class="page-header">
        <div>
          <h1>Messages &amp; Notifications</h1>
          <p class="text-muted">
            Internal staff job threads, two-way customer portal replies, and outbound SMS/Email delivery log.
          </p>
        </div>
        <div class="comms-segmented" role="tablist" aria-label="Messages workspace tabs">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "threads"}
            class={`comms-seg-btn${tab === "threads" ? " is-active" : ""}`}
            onClick={() => setTab("threads")}
          >
            <MessageSquare size={14} />
            <span>Job Threads</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "outbound"}
            class={`comms-seg-btn${tab === "outbound" ? " is-active" : ""}`}
            onClick={() => setTab("outbound")}
          >
            <Send size={14} />
            <span>Outbound Log</span>
          </button>
        </div>
      </div>

      {tab === "threads" ? (
        <div class="comms-inbox-layout">
          {/* Left: Thread List */}
          <div class="comms-thread-sidebar">
            <div class="comms-filter-row">
              {(
                [
                  ["all", "All"],
                  ["unread", "Unread"],
                  ["internal", "Internal"],
                  ["customer", "Customer"],
                  ["mentions", "@Mentions"],
                ] as Array<[ThreadFilter, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  class={`comms-filter-btn${filter === key ? " is-active" : ""}`}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div class="comms-search-wrap">
              <Search size={14} />
              <input
                type="search"
                placeholder="Filter by job #, customer, tech, or text..."
                value={search}
                onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="comms-thread-list">
              {loadingThreads ? (
                <div class="comms-empty text-muted">Loading threads...</div>
              ) : threads.length === 0 ? (
                <div class="comms-empty text-muted">
                  No job threads match this filter. Open any work order to start an internal team note or customer
                  conversation.
                </div>
              ) : (
                threads.map((t) => {
                  const active = t.job_id === selectedJobId;
                  return (
                    <button
                      key={t.job_id}
                      type="button"
                      class={`comms-thread-item${active ? " is-active" : ""}${t.total_unread > 0 ? " has-unread" : ""}`}
                      onClick={() => setSelectedJobId(t.job_id)}
                    >
                      <div class="comms-thread-item-top">
                        <strong>
                          {t.job_identifier} · {t.customer_name}
                        </strong>
                        <span class="text-muted tabular-nums" style={{ fontSize: 12 }}>
                          {formatCompactTime(t.last_message_at)}
                        </span>
                      </div>
                      <div class="comms-thread-preview">
                        <span class="comms-thread-aud">
                          {t.last_audience === "internal" ? <Lock size={11} /> : <MessageSquare size={11} />}
                        </span>
                        <span class="comms-thread-preview-text">
                          {t.last_sender_name}: {t.last_message_body}
                        </span>
                      </div>
                      <div class="comms-thread-meta text-muted tabular-nums">
                        <span>{t.technician_name || "Unassigned"}</span>
                        <span>·</span>
                        <span>{t.internal_count} internal</span>
                        <span>·</span>
                        <span>{t.customer_count} customer</span>
                        {t.pinned_count > 0 && (
                          <>
                            <span>·</span>
                            <span>
                              <Pin size={10} style={{ verticalAlign: "-1px" }} /> {t.pinned_count}
                            </span>
                          </>
                        )}
                        {t.mention_unread > 0 && (
                          <>
                            <span>·</span>
                            <span class="comms-mention-flag">
                              <AtSign size={10} style={{ verticalAlign: "-1px" }} /> {t.mention_unread} mention
                            </span>
                          </>
                        )}
                        {t.total_unread > 0 && (
                          <>
                            <span>·</span>
                            <strong class="comms-unread-inline">{t.total_unread} unread</strong>
                          </>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Right: Active Thread Pane */}
          <div class="comms-thread-detail">
            {selectedThread ? (
              <>
                <div class="comms-thread-detail-head">
                  <div>
                    <div class="comms-thread-detail-title">
                      <strong>{selectedThread.job_identifier}</strong>
                      <span>·</span>
                      <span>{selectedThread.customer_name}</span>
                      <StatusBadge status={selectedThread.job_status} />
                    </div>
                    <div class="text-muted tabular-nums" style={{ fontSize: 12.5, marginTop: 2 }}>
                      {selectedThread.scheduled_date} {selectedThread.scheduled_time}
                      {selectedThread.technician_name ? ` · Tech: ${selectedThread.technician_name}` : ""}
                      {selectedThread.customer_phone ? ` · ${selectedThread.customer_phone}` : ""}
                    </div>
                  </div>
                  <div class="action-btns">
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => navigate(`/jobs/${selectedThread.job_id}`)}
                    >
                      <ExternalLink size={13} /> Open Ticket
                    </button>
                  </div>
                </div>
                <JobCommsPanel
                  key={selectedThread.job_id}
                  jobId={selectedThread.job_id}
                  jobIdentifier={selectedThread.job_identifier}
                  customerName={selectedThread.customer_name}
                  initialAudience={selectedThread.customer_unread > 0 ? "customer" : "internal"}
                  onUnreadChange={() => void loadThreads()}
                />
              </>
            ) : (
              <div class="empty-state">
                <h3>Select a Job Thread</h3>
                <p class="text-muted">
                  Choose any work order on the left to view Internal Staff Messages or Customer Alerts.
                </p>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div class="comms-outbound-view">
          <div class="comms-outbound-toolbar">
            <div class="comms-search-wrap" style={{ flex: "1 1 240px" }}>
              <Search size={14} />
              <input
                type="search"
                placeholder="Search customer, job #, recipient, or message body..."
                value={outSearch}
                onInput={(e) => setOutSearch((e.target as HTMLInputElement).value)}
              />
            </div>
            <select value={outChannel} onChange={(e) => setOutChannel((e.target as HTMLSelectElement).value)}>
              <option value="">All Channels</option>
              <option value="sms">SMS</option>
              <option value="email">Email</option>
              <option value="portal">Portal</option>
            </select>
            <select value={outStatus} onChange={(e) => setOutStatus((e.target as HTMLSelectElement).value)}>
              <option value="">All Statuses</option>
              <option value="sent">Sent</option>
              <option value="logged">Logged (Portal Only)</option>
              <option value="failed">Failed</option>
              <option value="blocked">Blocked</option>
            </select>
            <button type="button" class="btn btn-sm" onClick={() => void loadOutbound()} disabled={loadingOutbound}>
              <RefreshCw size={13} /> Refresh
            </button>
          </div>

          {loadingOutbound ? (
            <div class="empty-state">Loading outbound delivery log...</div>
          ) : outbound.length === 0 ? (
            <div class="empty-state">
              <h3>No Outbound Alerts Recorded Yet</h3>
              <p class="text-muted">
                Customer notifications (On My Way, reminders, quotes, invoices) will be logged here with delivery
                status and one-click retry.
              </p>
            </div>
          ) : (
            <div class="table-scroll">
              <table class="table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Job / Customer</th>
                    <th>Channel</th>
                    <th>Recipient</th>
                    <th>Message</th>
                    <th>Status</th>
                    <th class="text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {outbound.map((row) => (
                    <tr key={row.id}>
                      <td class="tabular-nums comms-cell-nowrap">{formatCompactTime(row.created_at)}</td>
                      <td>
                        <div>
                          {row.job_id && row.job_identifier ? (
                            <button
                              type="button"
                              class="link-btn"
                              onClick={() => navigate(`/jobs/${row.job_id}`)}
                            >
                              {row.job_identifier}
                            </button>
                          ) : (
                            <span class="text-muted">—</span>
                          )}
                        </div>
                        <div class="text-muted" style={{ fontSize: 12 }}>
                          {row.customer_name || "Customer"}
                        </div>
                      </td>
                      <td class="comms-cell-nowrap">
                        {row.channel === "sms" ? (
                          <span>
                            <Smartphone size={12} style={{ verticalAlign: "-1px" }} /> SMS
                          </span>
                        ) : row.channel === "email" ? (
                          <span>
                            <Mail size={12} style={{ verticalAlign: "-1px" }} /> Email
                          </span>
                        ) : (
                          <span>Portal</span>
                        )}
                      </td>
                      <td class="tabular-nums">{row.recipient}</td>
                      <td style={{ maxWidth: 360 }}>
                        {row.subject && <div style={{ fontWeight: 600, fontSize: 12.5 }}>{row.subject}</div>}
                        <div class="text-muted" style={{ fontSize: 12.5 }}>
                          {row.body}
                        </div>
                        {row.provider_response && (
                          <div class="text-muted" style={{ fontSize: 11.5, marginTop: 2 }}>
                            {row.provider} · {row.provider_response}
                          </div>
                        )}
                      </td>
                      <td class="comms-cell-nowrap">
                        <span class={`comms-status-text is-${row.status}`}>
                          {row.status === "sent"
                            ? "Sent"
                            : row.status === "logged"
                              ? "Logged"
                              : row.status === "failed"
                                ? "Failed"
                                : row.status === "blocked"
                                  ? "Blocked"
                                  : row.status}
                        </span>
                        {row.retry_count > 0 && (
                          <span class="text-muted tabular-nums" style={{ fontSize: 11.5 }}>
                            {" "}
                            · {row.retry_count}x
                          </span>
                        )}
                      </td>
                      <td class="text-right comms-cell-nowrap">
                        {canSendCustomer && (row.channel === "sms" || row.channel === "email") && (
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={retryingId === row.id}
                            onClick={() => void handleRetryOutbound(row.id)}
                          >
                            <RefreshCw size={12} /> {retryingId === row.id ? "Retrying..." : "Retry"}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
