import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  AtSign,
  Bell,
  CheckCircle2,
  Clock,
  Lock,
  MessageSquare,
  Pin,
  PinOff,
  Send,
  Users,
  WifiOff,
  X,
} from "lucide-preact";
import { api, OfflineError } from "../api";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { subscribeStaffJobRoom, useStaffRealtime } from "../hooks/use-realtime";
import { enqueueOfflineMutation } from "../offline";
import type { JobMessage, MentionableUser, NotificationTemplate, OutboundMessage } from "../types";

function formatShortTime(ts?: string): string {
  if (!ts) return "";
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
    : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} · ${d.toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      })}`;
}

function renderMessageBodyWithMentions(body: string, currentUsername?: string) {
  const parts = body.split(/(@[a-zA-Z0-9._-]{2,40})/g);
  return parts.map((part, idx) => {
    if (part.startsWith("@")) {
      const isSelf = currentUsername && part.slice(1).toLowerCase() === currentUsername.toLowerCase();
      return (
        <span key={idx} class={`comms-mention-token${isSelf ? " is-self" : ""}`}>
          {part}
        </span>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

function randomClientMsgId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

interface JobMessagesResponse {
  job_id: string;
  job_identifier: string;
  internal: JobMessage[];
  customer: JobMessage[];
  pinned: JobMessage[];
  unread: { internal: number; customer: number };
  staff_mentions: MentionableUser[];
  recent_outbound: OutboundMessage[];
}

interface TemplatePreviewResponse {
  template_key: string;
  template_name: string;
  channel: "sms" | "email" | "both";
  recipient_phone: string;
  recipient_email: string;
  subject: string;
  body: string;
  portal_url: string;
}

export function JobCommsPanel({
  jobId,
  jobIdentifier,
  customerName,
  initialAudience = "internal",
  compact = false,
  onUnreadChange,
}: {
  jobId: string;
  jobIdentifier?: string;
  customerName?: string;
  initialAudience?: "internal" | "customer";
  compact?: boolean;
  onUnreadChange?: () => void;
}) {
  const { authStatus, hasPermission, outboxMutations, setError } = useApp();
  const { readOnly, canEditOffline } = useConnectivity();
  const currentUser = authStatus.user;

  const canInternalChat = hasPermission("action.comms.internal_chat");
  const canSendCustomer = hasPermission("action.comms.send_customer");

  const [audience, setAudience] = useState<"internal" | "customer">(initialAudience);
  const [internalMsgs, setInternalMsgs] = useState<JobMessage[]>([]);
  const [customerMsgs, setCustomerMsgs] = useState<JobMessage[]>([]);
  const [unread, setUnread] = useState<{ internal: number; customer: number }>({ internal: 0, customer: 0 });
  const [staffMentions, setStaffMentions] = useState<MentionableUser[]>([]);
  const [recentOutbound, setRecentOutbound] = useState<OutboundMessage[]>([]);
  const [templates, setTemplates] = useState<NotificationTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);

  // Composer state
  const [draft, setDraft] = useState("");
  const [pinOnSend, setPinOnSend] = useState(false);
  const [deliverChannel, setDeliverChannel] = useState<"portal" | "sms" | "email" | "both">("portal");
  const [sending, setSending] = useState(false);
  const [showMentionBar, setShowMentionBar] = useState(false);

  // Template alert drawer state
  const [showTemplateComposer, setShowTemplateComposer] = useState(false);
  const [selectedTemplateKey, setSelectedTemplateKey] = useState("appointment_reminder");
  const [etaMinutes, setEtaMinutes] = useState("15");
  const [templateChannel, setTemplateChannel] = useState<"sms" | "email" | "both" | "portal">("both");
  const [preview, setPreview] = useState<TemplatePreviewResponse | null>(null);
  const [previewSubject, setPreviewSubject] = useState("");
  const [previewBody, setPreviewBody] = useState("");
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [sendingTemplate, setSendingTemplate] = useState(false);

  const listEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Pending offline internal messages for this job from the shared IndexedDB outbox
  const pendingOfflineInternal = useMemo<JobMessage[]>(() => {
    const out: JobMessage[] = [];
    for (const m of outboxMutations) {
      if (m.status === "failed") continue;
      if (m.method === "POST" && m.url === `/api/jobs/${jobId}/messages`) {
        const body = (m.body && typeof m.body === "object" ? m.body : {}) as Record<string, unknown>;
        if (body.audience !== "internal" || typeof body.body !== "string") continue;
        const cid = typeof body.client_msg_id === "string" ? body.client_msg_id : String(m.id);
        out.push({
          id: `pending-${cid}`,
          job_id: jobId,
          client_msg_id: cid,
          audience: "internal",
          sender_type: "staff",
          sender_user_id: currentUser?.userId ?? null,
          sender_username: currentUser?.username ?? "",
          sender_name: currentUser?.displayName ?? "You",
          sender_role: currentUser?.roleName ?? "Staff",
          body: body.body,
          pinned: body.pinned ? 1 : 0,
          mentions: [],
          created_at: new Date(m.createdAt || Date.now()).toISOString(),
          pending: true,
        });
      }
    }
    return out;
  }, [outboxMutations, jobId, currentUser]);

  const mergedInternal = useMemo(() => {
    const serverClientIds = new Set(internalMsgs.map((m) => m.client_msg_id).filter(Boolean));
    const extras = pendingOfflineInternal.filter((p) => !p.client_msg_id || !serverClientIds.has(p.client_msg_id));
    return [...internalMsgs, ...extras];
  }, [internalMsgs, pendingOfflineInternal]);

  const pinnedInternal = useMemo(() => mergedInternal.filter((m) => m.pinned === 1), [mergedInternal]);

  const markAudienceRead = useCallback(
    async (aud: "internal" | "customer") => {
      if (!navigator.onLine) return;
      try {
        await api("POST", `/api/jobs/${encodeURIComponent(jobId)}/messages/read`, { audience: aud });
        setUnread((prev) => ({ ...prev, [aud]: 0 }));
        onUnreadChange?.();
      } catch {
        // non-fatal
      }
    },
    [jobId, onUnreadChange],
  );

  const loadMessages = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<JobMessagesResponse>("GET", `/api/jobs/${encodeURIComponent(jobId)}/messages`);
      setInternalMsgs(res.internal || []);
      setCustomerMsgs(res.customer || []);
      setUnread(res.unread || { internal: 0, customer: 0 });
      setStaffMentions(res.staff_mentions || []);
      setRecentOutbound(res.recent_outbound || []);
    } catch (err) {
      if (!(err instanceof OfflineError)) {
        setError((err as Error).message);
      }
    } finally {
      setLoading(false);
    }
  }, [jobId, setError]);

  useEffect(() => {
    void loadMessages();
  }, [loadMessages]);

  useEffect(() => {
    if (!canSendCustomer) return;
    void api<{ templates: NotificationTemplate[] }>("GET", "/api/comms/templates")
      .then((res) => setTemplates((res.templates || []).filter((t) => Number(t.is_active) === 1)))
      .catch(() => undefined);
  }, [canSendCustomer]);

  // Mark active tab read once loaded if there are unread messages
  useEffect(() => {
    if (loading) return;
    if (audience === "internal" && unread.internal > 0) {
      void markAudienceRead("internal");
    } else if (audience === "customer" && unread.customer > 0) {
      void markAudienceRead("customer");
    }
  }, [audience, loading, unread.internal, unread.customer, markAudienceRead]);

  // Subscribe to real-time WebSocket updates for this job
  useEffect(() => {
    return subscribeStaffJobRoom(jobId);
  }, [jobId]);

  useStaffRealtime(true, (ev) => {
    if (ev.type === "message:created" && ev.message.job_id === jobId) {
      const msg = ev.message;
      if (msg.audience === "internal") {
        setInternalMsgs((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
        if (audience === "internal") {
          void markAudienceRead("internal");
        } else if (msg.sender_user_id !== currentUser?.userId) {
          setUnread((prev) => ({ ...prev, internal: prev.internal + 1 }));
        }
      } else {
        setCustomerMsgs((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
        if (audience === "customer") {
          void markAudienceRead("customer");
        } else if (msg.sender_user_id !== currentUser?.userId) {
          setUnread((prev) => ({ ...prev, customer: prev.customer + 1 }));
        }
      }
    } else if (ev.type === "message:pinned" && ev.job_id === jobId) {
      setInternalMsgs((prev) =>
        prev.map((m) => (m.id === ev.message_id ? { ...m, pinned: ev.pinned } : m)),
      );
    } else if (ev.type === "outbound:logged" && ev.entry.job_id === jobId) {
      setRecentOutbound((prev) => {
        const filtered = prev.filter((o) => o.id !== ev.entry.id);
        return [ev.entry, ...filtered].slice(0, 20);
      });
    }
  });

  // Load template preview whenever template composer is opened or selection changes
  useEffect(() => {
    if (!showTemplateComposer || !selectedTemplateKey) return;
    let cancelled = false;
    setLoadingPreview(true);
    const qs = new URLSearchParams({ template_key: selectedTemplateKey });
    if (selectedTemplateKey === "tech_en_route" && etaMinutes) qs.set("eta_minutes", etaMinutes);
    void api<TemplatePreviewResponse>(
      "GET",
      `/api/jobs/${encodeURIComponent(jobId)}/notifications/preview?${qs.toString()}`,
    )
      .then((res) => {
        if (cancelled) return;
        setPreview(res);
        setPreviewSubject(res.subject);
        setPreviewBody(res.body);
        setTemplateChannel(res.channel);
      })
      .catch((err) => {
        if (!cancelled) setError((err as Error).message);
      })
      .finally(() => {
        if (!cancelled) setLoadingPreview(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showTemplateComposer, selectedTemplateKey, etaMinutes, jobId, setError]);

  const insertMention = (username: string) => {
    const token = `@${username} `;
    setDraft((prev) => {
      const trimmed = prev.trimEnd();
      return trimmed ? `${trimmed} ${token}` : token;
    });
    setShowMentionBar(false);
    textareaRef.current?.focus();
  };

  const handleSendMessage = async (e: Event) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;

    if (audience === "internal" && !canInternalChat) return;
    if (audience === "customer" && !canSendCustomer) return;

    const clientMsgId = randomClientMsgId();
    setSending(true);
    setNotice(null);

    try {
      if (!navigator.onLine) {
        if (audience === "internal" && canEditOffline) {
          await enqueueOfflineMutation({
            method: "POST",
            url: `/api/jobs/${encodeURIComponent(jobId)}/messages`,
            label: `Internal note on ${jobIdentifier || "job"}`,
            body: {
              audience: "internal",
              body: text,
              pinned: pinOnSend,
              client_msg_id: clientMsgId,
            },
          });
          setDraft("");
          setPinOnSend(false);
          setNotice("Saved offline — will sync to the team thread when signal returns.");
          return;
        }
        throw new OfflineError("Sending customer messages requires an active connection.", "write");
      }

      const res = await api<{ message: JobMessage; deliveries?: OutboundMessage[] }>(
        "POST",
        `/api/jobs/${encodeURIComponent(jobId)}/messages`,
        {
          audience,
          body: text,
          pinned: audience === "internal" ? pinOnSend : false,
          client_msg_id: clientMsgId,
          deliver_channel: audience === "customer" ? deliverChannel : undefined,
        },
      );

      if (res.message) {
        if (audience === "internal") {
          setInternalMsgs((prev) => (prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message]));
        } else {
          setCustomerMsgs((prev) => (prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message]));
        }
      }
      setDraft("");
      setPinOnSend(false);
      if (audience === "customer" && deliverChannel !== "portal") {
        setNotice(`Posted to Customer Portal & queued ${deliverChannel.toUpperCase()} delivery.`);
      }
      window.setTimeout(() => listEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 60);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const handleTogglePin = async (msg: JobMessage) => {
    if (msg.pending || !canInternalChat) return;
    try {
      const res = await api<{ ok: boolean; pinned: number }>("PATCH", `/api/messages/${encodeURIComponent(msg.id)}/pin`, {
        pinned: msg.pinned !== 1,
      });
      setInternalMsgs((prev) => prev.map((m) => (m.id === msg.id ? { ...m, pinned: res.pinned } : m)));
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleSendTemplateAlert = async (e: Event) => {
    e.preventDefault();
    if (!canSendCustomer || !previewBody.trim()) return;
    setSendingTemplate(true);
    setNotice(null);
    try {
      const res = await api<{ ok: boolean; deliveries: OutboundMessage[]; portal_message?: JobMessage }>(
        "POST",
        `/api/jobs/${encodeURIComponent(jobId)}/notifications/send`,
        {
          template_key: selectedTemplateKey,
          channel: templateChannel,
          subject: previewSubject,
          body: previewBody,
          eta_minutes: selectedTemplateKey === "tech_en_route" ? parseInt(etaMinutes, 10) || 15 : undefined,
        },
      );
      if (res.portal_message) {
        setCustomerMsgs((prev) =>
          prev.some((m) => m.id === res.portal_message!.id) ? prev : [...prev, res.portal_message!],
        );
      }
      if (res.deliveries?.length) {
        setRecentOutbound((prev) => [...res.deliveries, ...prev].slice(0, 20));
      }
      setShowTemplateComposer(false);
      const summary = res.deliveries.map((d) => `${d.channel.toUpperCase()} (${d.status})`).join(" · ");
      setNotice(`Customer alert recorded: ${summary || "Posted to portal"}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSendingTemplate(false);
    }
  };

  const activeMessages = audience === "internal" ? mergedInternal : customerMsgs;

  return (
    <div class={`comms-panel${compact ? " is-compact" : ""}`}>
      <div class="comms-panel-head">
        <div class="comms-segmented" role="tablist" aria-label="Job messaging audience">
          <button
            type="button"
            role="tab"
            aria-selected={audience === "internal"}
            class={`comms-seg-btn${audience === "internal" ? " is-active" : ""}`}
            onClick={() => setAudience("internal")}
          >
            <Lock size={13} />
            <span>Internal Staff</span>
            <span class="comms-seg-count tabular-nums">{mergedInternal.length}</span>
            {unread.internal > 0 && <span class="comms-unread-count tabular-nums">+{unread.internal} new</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={audience === "customer"}
            class={`comms-seg-btn${audience === "customer" ? " is-active" : ""}`}
            onClick={() => setAudience("customer")}
          >
            <MessageSquare size={13} />
            <span>Customer &amp; Alerts</span>
            <span class="comms-seg-count tabular-nums">{customerMsgs.length}</span>
            {unread.customer > 0 && <span class="comms-unread-count tabular-nums">+{unread.customer} new</span>}
          </button>
        </div>

        {audience === "customer" && canSendCustomer && (
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => setShowTemplateComposer((v) => !v)}
            disabled={readOnly}
          >
            <Bell size={13} />
            <span>{showTemplateComposer ? "Close Template" : "Send Template Alert"}</span>
          </button>
        )}
      </div>

      {/* Clear Audience Guardrail Strip */}
      <div class={`comms-audience-strip ${audience === "internal" ? "is-internal" : "is-customer"}`}>
        {audience === "internal" ? (
          <>
            <Lock size={13} />
            <span>
              <strong>Internal Staff Only</strong> · Hidden from {customerName || "customers"} · Visible to Admin,
              Dispatch, Technicians &amp; Warehouse
            </span>
          </>
        ) : (
          <>
            <Users size={13} />
            <span>
              <strong>Customer-Visible Thread</strong> · Synced with {customerName || "customer"}&apos;s live portal link
              {recentOutbound.length > 0 && (
                <span class="text-muted tabular-nums"> · {recentOutbound.length} logged alerts</span>
              )}
            </span>
          </>
        )}
      </div>

      {notice && (
        <div class="comms-notice-strip" role="status">
          <CheckCircle2 size={14} />
          <span>{notice}</span>
          <button type="button" class="btn-icon" aria-label="Dismiss" onClick={() => setNotice(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {/* Template Alert Composer (Customer Tab) */}
      {audience === "customer" && showTemplateComposer && canSendCustomer && (
        <form class="comms-template-drawer" onSubmit={handleSendTemplateAlert}>
          <div class="comms-template-row">
            <div class="form-group">
              <label>Alert Template</label>
              <select
                value={selectedTemplateKey}
                onChange={(e) => setSelectedTemplateKey((e.target as HTMLSelectElement).value)}
              >
                {templates.map((t) => (
                  <option key={t.template_key} value={t.template_key}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>
            <div class="form-group">
              <label>Delivery Channel</label>
              <select
                value={templateChannel}
                onChange={(e) =>
                  setTemplateChannel((e.target as HTMLSelectElement).value as "sms" | "email" | "both" | "portal")
                }
              >
                <option value="both">SMS + Email + Portal</option>
                <option value="sms">SMS + Portal</option>
                <option value="email">Email + Portal</option>
                <option value="portal">Customer Portal Only</option>
              </select>
            </div>
            {selectedTemplateKey === "tech_en_route" && (
              <div class="form-group" style={{ maxWidth: 110 }}>
                <label>ETA (min)</label>
                <input
                  type="number"
                  min={1}
                  max={240}
                  value={etaMinutes}
                  onInput={(e) => setEtaMinutes((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
          </div>

          {preview && (
            <div class="comms-preview-meta text-muted">
              <span>To: {preview.recipient_phone || preview.recipient_email || "Customer Portal"}</span>
              {preview.recipient_phone && preview.recipient_email && (
                <>
                  <span>·</span>
                  <span>{preview.recipient_email}</span>
                </>
              )}
            </div>
          )}

          {loadingPreview ? (
            <div class="text-muted" style={{ fontSize: 13, padding: "8px 0" }}>
              Rendering live preview...
            </div>
          ) : (
            <>
              {(templateChannel === "email" || templateChannel === "both") && (
                <div class="form-group">
                  <label>Email Subject</label>
                  <input
                    type="text"
                    value={previewSubject}
                    onInput={(e) => setPreviewSubject((e.target as HTMLInputElement).value)}
                  />
                </div>
              )}
              <div class="form-group">
                <label>Message Preview (editable before sending)</label>
                <textarea
                  rows={3}
                  value={previewBody}
                  onInput={(e) => setPreviewBody((e.target as HTMLTextAreaElement).value)}
                />
              </div>
              <div class="comms-template-actions">
                <button type="button" class="btn btn-sm" onClick={() => setShowTemplateComposer(false)}>
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary btn-sm" disabled={sendingTemplate || !previewBody.trim()}>
                  <Send size={13} />
                  <span>{sendingTemplate ? "Sending..." : "Send Alert Now"}</span>
                </button>
              </div>
            </>
          )}
        </form>
      )}

      {/* Pinned Internal Handoff Notes */}
      {audience === "internal" && pinnedInternal.length > 0 && (
        <div class="comms-pinned-box">
          <div class="comms-pinned-label">
            <Pin size={12} />
            <span>Pinned Handoff Notes</span>
          </div>
          {pinnedInternal.map((pm) => (
            <div key={pm.id} class="comms-pinned-item">
              <div class="comms-pinned-body">
                <strong>{pm.sender_name}</strong>
                <span class="text-muted"> · {pm.sender_role}</span>
                <p>{renderMessageBodyWithMentions(pm.body, currentUser?.username)}</p>
              </div>
              {canInternalChat && !pm.pending && (
                <button
                  type="button"
                  class="btn-icon"
                  title="Unpin note"
                  aria-label="Unpin note"
                  onClick={() => void handleTogglePin(pm)}
                >
                  <PinOff size={13} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Message Feed */}
      <div class="comms-feed" aria-live="polite">
        {loading ? (
          <div class="comms-empty text-muted">Loading messages...</div>
        ) : activeMessages.length === 0 ? (
          <div class="comms-empty text-muted">
            {audience === "internal"
              ? "No internal staff messages yet. Coordinate gate codes, parts readiness, or diagnostics with @mentions below."
              : "No customer updates yet. Send an On My Way alert, appointment reminder, or reply directly below."}
          </div>
        ) : (
          activeMessages.map((msg) => {
            const isMine = Boolean(currentUser?.userId && msg.sender_user_id === currentUser.userId);
            const isCustomer = msg.sender_type === "customer";
            const isSystem = msg.sender_type === "system";
            return (
              <div
                key={msg.id}
                class={`comms-msg${isMine ? " is-self" : ""}${isCustomer ? " is-customer-reply" : ""}${
                  isSystem ? " is-system" : ""
                }${msg.pending ? " is-pending" : ""}`}
              >
                <div class="comms-msg-head">
                  <div class="comms-msg-meta">
                    <strong>{msg.sender_name}</strong>
                    {msg.sender_role && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{msg.sender_role}</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span class="tabular-nums">{formatShortTime(msg.created_at)}</span>
                    {msg.pending && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span class="comms-queued-label">
                          <WifiOff size={11} /> Queued offline
                        </span>
                      </>
                    )}
                  </div>
                  {audience === "internal" && canInternalChat && !msg.pending && (
                    <button
                      type="button"
                      class={`btn-icon comms-pin-btn${msg.pinned ? " is-pinned" : ""}`}
                      title={msg.pinned ? "Unpin internal note" : "Pin to top of job"}
                      aria-label={msg.pinned ? "Unpin internal note" : "Pin to top of job"}
                      onClick={() => void handleTogglePin(msg)}
                    >
                      <Pin size={12} />
                    </button>
                  )}
                </div>
                <div class="comms-msg-body">
                  {audience === "internal"
                    ? renderMessageBodyWithMentions(msg.body, currentUser?.username)
                    : msg.body}
                </div>
              </div>
            );
          })
        )}
        <div ref={listEndRef} />
      </div>

      {/* Composer */}
      {(audience === "internal" ? canInternalChat : canSendCustomer) ? (
        <form class="comms-composer" onSubmit={handleSendMessage}>
          {audience === "internal" && showMentionBar && staffMentions.length > 0 && (
            <div class="comms-mention-bar">
              {staffMentions.map((u) => (
                <button
                  key={u.username}
                  type="button"
                  class="comms-mention-pick"
                  onClick={() => insertMention(u.username)}
                >
                  <strong>@{u.username}</strong>
                  <span class="text-muted"> · {u.display_name} ({u.role_name})</span>
                </button>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            rows={compact ? 2 : 3}
            placeholder={
              audience === "internal"
                ? "Post an internal note for Admin, Dispatch, Techs, or Warehouse... (type @username to mention)"
                : `Reply to ${customerName || "customer"} in their live portal thread...`
            }
            value={draft}
            disabled={sending || (audience === "customer" && readOnly)}
            onInput={(e) => {
              const val = (e.target as HTMLTextAreaElement).value;
              setDraft(val);
              if (audience === "internal" && /(^|\s)@$/.test(val)) {
                setShowMentionBar(true);
              }
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void handleSendMessage(e);
              }
            }}
          />

          <div class="comms-composer-bar">
            <div class="comms-composer-tools">
              {audience === "internal" ? (
                <>
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => setShowMentionBar((v) => !v)}
                    title="Mention a staff teammate"
                  >
                    <AtSign size={13} />
                    <span>Mention</span>
                  </button>
                  <label class="comms-pin-toggle">
                    <input
                      type="checkbox"
                      checked={pinOnSend}
                      onChange={(e) => setPinOnSend((e.target as HTMLInputElement).checked)}
                    />
                    <Pin size={12} />
                    <span>Pin note</span>
                  </label>
                </>
              ) : (
                <label class="comms-channel-select">
                  <span class="text-muted">Also send via</span>
                  <select
                    value={deliverChannel}
                    onChange={(e) =>
                      setDeliverChannel((e.target as HTMLSelectElement).value as "portal" | "sms" | "email" | "both")
                    }
                    disabled={readOnly}
                  >
                    <option value="portal">Customer Portal Only</option>
                    <option value="sms">Portal + SMS Hook</option>
                    <option value="email">Portal + Email Hook</option>
                    <option value="both">Portal + SMS &amp; Email</option>
                  </select>
                </label>
              )}
            </div>

            <button
              type="submit"
              class="btn btn-primary btn-sm"
              disabled={sending || !draft.trim() || (audience === "customer" && readOnly)}
            >
              {audience === "internal" && !navigator.onLine ? <Clock size={13} /> : <Send size={13} />}
              <span>
                {sending
                  ? "Sending..."
                  : audience === "internal" && !navigator.onLine
                    ? "Queue Offline"
                    : audience === "internal"
                      ? "Post Internal"
                      : "Send to Customer"}
              </span>
            </button>
          </div>
        </form>
      ) : (
        <div class="comms-readonly-note text-muted">
          {audience === "customer"
            ? "You have read-only access to customer threads. Ask an Admin to enable Send Customer Alerts & Portal Messages."
            : "Internal staff chat is disabled for your account."}
        </div>
      )}
    </div>
  );
}
