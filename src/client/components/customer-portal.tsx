import { useCallback, useEffect, useState } from "preact/hooks";
import {
  CheckCircle2,
  Clock,
  CreditCard,
  Download,
  FileText,
  MapPin,
  MessageSquare,
  Printer,
  Send,
  Star,
  Truck,
  User,
} from "lucide-preact";
import { StatusBadge } from "./status-badge";
import { ServiceReportModal } from "./service-report-modal";
import { BrandLogo } from "./brand-logo";
import { syncDocumentBranding } from "../branding";
import { usePortalRealtime } from "../hooks/use-realtime";
import { formatLocalDateTime } from "../utils/billing-format";
import type { ChecklistItem, InvoiceStatus, JobPhoto, JobStatus, QuoteRecord, WorkspaceSettings } from "../types";

interface PortalMessage {
  id: string;
  job_id: string;
  audience: "customer";
  sender_type: "staff" | "customer" | "system";
  sender_name: string;
  sender_role: string;
  body: string;
  created_at: string;
}

interface PortalJob {
  id: string;
  identifier: string;
  status: JobStatus;
  scheduled_date: string;
  scheduled_time: string;
  duration: number;
  address: string;
  en_route_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  drive_minutes?: number;
  notes?: string;
  completion_notes?: string;
  service_report_published?: boolean;
  service_report_pdf_url?: string | null;
  portal_custom_fields?: Array<{ field_key: string; label: string; value: string }>;
  technician_name?: string | null;
  service_type_name?: string | null;
  asset_name?: string | null;
  asset_serial_number?: string | null;
  asset_manufacturer?: string | null;
  asset_model?: string | null;
  checklist?: ChecklistItem[];
  job_materials?: Array<{
    id: string;
    quantity: number;
    material_name?: string;
    material_unit?: string;
    material_sku?: string;
  }>;
  photos?: JobPhoto[];
  signature?: {
    id: string;
    job_id: string;
    signer_name: string;
    signature_data: string;
    signed_at: string;
  } | null;
}

interface PortalInvoice {
  id: string;
  identifier: string;
  status: InvoiceStatus;
  subtotal: number;
  tax_rate: number;
  tax_amount: number;
  total: number;
  amount_paid?: number;
  balance_due?: number;
  notes: string;
  due_date: string;
  paid_date: string;
  created_at: string;
  lines: Array<{ id: string; description: string; quantity: number; unit_price: number; total: number }>;
}

interface PortalBranding {
  company_name: string;
  company_tagline: string;
  support_phone: string;
  support_email: string;
  company_address?: string;
  company_timezone?: string;
  company_business_hours?: string;
  company_license_number?: string;
  company_epa_number?: string;
  terms_estimate_authorization?: string;
  terms_diagnostic_fee?: string;
  terms_invoice_warranty?: string;
  currency_symbol: string;
  brand_accent_color?: string;
  browser_title_suffix?: string;
  logo_light_url?: string | null;
  logo_dark_url?: string | null;
  favicon_url?: string | null;
  app_icon_180_url?: string | null;
  app_icon_192_url?: string | null;
  app_icon_512_url?: string | null;
}

interface PortalPayload {
  stripe_enabled?: boolean;
  branding?: PortalBranding;
  customer: { id: string; name: string; address: string; city: string; state: string; zip: string };
  focus_job_id: string | null;
  jobs: PortalJob[];
  quotes: QuoteRecord[];
  invoices: PortalInvoice[];
}

export function CustomerPortalView({ token }: { token: string }) {
  const [data, setData] = useState<PortalPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [payingInvoiceId, setPayingInvoiceId] = useState<string | null>(null);
  const [approvedBanner, setApprovedBanner] = useState<string | null>(null);
  const [paymentNotice, setPaymentNotice] = useState<string | null>(null);
  const [printInvoice, setPrintInvoice] = useState<PortalInvoice | null>(null);
  const [printQuote, setPrintQuote] = useState<QuoteRecord | null>(null);
  const [reportJob, setReportJob] = useState<PortalJob | null>(null);
  const [portalMsgJobId, setPortalMsgJobId] = useState<string | null>(null);
  const [portalMessages, setPortalMessages] = useState<PortalMessage[]>([]);
  const [portalDraft, setPortalDraft] = useState("");
  const [sendingPortalMsg, setSendingPortalMsg] = useState(false);

  const loadPortalMessages = useCallback(
    async (jobId?: string | null) => {
      try {
        const qs = jobId ? `?job_id=${encodeURIComponent(jobId)}` : "";
        const res = await fetch(`/api/portal/${encodeURIComponent(token)}/messages${qs}`);
        if (!res.ok) return;
        const json = (await res.json()) as { job_id: string | null; messages: PortalMessage[] };
        setPortalMsgJobId(json.job_id);
        setPortalMessages(json.messages || []);
      } catch {
        // non-fatal
      }
    },
    [token],
  );

  const loadPortal = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const res = await fetch(`/api/portal/${encodeURIComponent(token)}`);
      const json = (await res.json()) as PortalPayload & { error?: string };
      if (!res.ok) throw new Error(json.error || "Unable to load customer portal");
      setData(json);
      const focusId = json.focus_job_id || json.jobs[0]?.id || null;
      if (focusId) {
        void loadPortalMessages(focusId);
      }
    } catch (err) {
      if (!silent) setError((err as Error).message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [token, loadPortalMessages]);

  usePortalRealtime(token, portalMsgJobId, (ev) => {
    if (ev.type === "message:created" && ev.message.audience === "customer") {
      if (!portalMsgJobId || ev.message.job_id === portalMsgJobId) {
        setPortalMessages((prev) =>
          prev.some((m) => m.id === ev.message.id)
            ? prev
            : [
                ...prev,
                {
                  id: ev.message.id,
                  job_id: ev.message.job_id,
                  audience: "customer",
                  sender_type: ev.message.sender_type,
                  sender_name: ev.message.sender_name,
                  sender_role: ev.message.sender_role,
                  body: ev.message.body,
                  created_at: ev.message.created_at,
                },
              ],
        );
      }
    }
  });

  const handleSendPortalReply = async (e: Event) => {
    e.preventDefault();
    const text = portalDraft.trim();
    if (!text) return;
    setSendingPortalMsg(true);
    try {
      const res = await fetch(`/api/portal/${encodeURIComponent(token)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          job_id: portalMsgJobId || data?.focus_job_id || data?.jobs[0]?.id || undefined,
          body: text,
        }),
      });
      const json = (await res.json()) as { message?: PortalMessage; error?: string };
      if (!res.ok) throw new Error(json.error || "Unable to send message");
      if (json.message) {
        setPortalMessages((prev) => (prev.some((m) => m.id === json.message!.id) ? prev : [...prev, json.message!]));
      }
      setPortalDraft("");
    } catch (err) {
      setPaymentNotice((err as Error).message);
    } finally {
      setSendingPortalMsg(false);
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const paymentFlag = params.get("payment");
    const sessionId = params.get("session_id");

    const verifyThenLoad = async () => {
      if (paymentFlag === "success" && sessionId) {
        try {
          const res = await fetch(
            `/api/portal/${encodeURIComponent(token)}/checkout-status?session_id=${encodeURIComponent(sessionId)}`,
          );
          const verifyJson = (await res.json()) as { paid?: boolean; error?: string };
          if (res.ok && verifyJson.paid) {
            setApprovedBanner("Payment received! Thank you — your invoice balance has been updated.");
          } else if (verifyJson.error) {
            setPaymentNotice(verifyJson.error);
          }
        } catch {
          setPaymentNotice("We received your return from Stripe Checkout. Balance will sync momentarily.");
        }
        window.history.replaceState({}, "", window.location.pathname);
      } else if (paymentFlag === "cancelled") {
        setPaymentNotice("Online payment was cancelled. You can pay the remaining balance anytime below.");
        window.history.replaceState({}, "", window.location.pathname);
      }
      await loadPortal();
    };

    void verifyThenLoad();
  }, [token, loadPortal]);

  useEffect(() => {
    if (!data?.branding) return;
    syncDocumentBranding({
      workspace: data.branding as Partial<WorkspaceSettings>,
      view: "portal",
    });
  }, [data?.branding]);

  // Live auto-refresh every 20s when a technician is actively En Route or On Site
  useEffect(() => {
    const hasLiveVisit = data?.jobs.some((j) => j.status === "en_route" || j.status === "in_progress");
    if (!hasLiveVisit) return;
    const id = window.setInterval(() => {
      void loadPortal(true);
    }, 20000);
    return () => window.clearInterval(id);
  }, [data?.jobs, loadPortal]);

  const handlePayBalance = async (inv: PortalInvoice) => {
    setPayingInvoiceId(inv.id);
    setPaymentNotice(null);
    try {
      const res = await fetch(
        `/api/portal/${encodeURIComponent(token)}/invoices/${encodeURIComponent(inv.id)}/checkout`,
        { method: "POST" },
      );
      const json = (await res.json()) as {
        already_succeeded?: boolean;
        paid?: boolean;
        checkout_url?: string;
        error?: string;
      };
      if (res.ok && (json.already_succeeded || json.paid)) {
        setApprovedBanner("Payment received! Thank you — your invoice balance has been updated.");
        setPayingInvoiceId(null);
        await loadPortal(true);
        return;
      }
      if (!res.ok || !json.checkout_url) {
        throw new Error(json.error || "Unable to start online checkout.");
      }
      window.location.assign(json.checkout_url);
    } catch (err) {
      setPaymentNotice((err as Error).message);
      setPayingInvoiceId(null);
    }
  };

  const handleApproveOption = async (quoteId: string, optionId: string) => {
    setApprovingId(optionId);
    try {
      const res = await fetch(`/api/portal/${encodeURIComponent(token)}/quotes/${encodeURIComponent(quoteId)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ option_id: optionId }),
      });
      const json = (await res.json()) as { ok?: boolean; option_name?: string; total?: number; error?: string };
      if (!res.ok) throw new Error(json.error || "Approval failed");
      const cur = data?.branding?.currency_symbol || "$";
      setApprovedBanner(`Thank you! "${json.option_name}" (${cur}${Number(json.total || 0).toFixed(2)}) has been approved.`);
      await loadPortal();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setApprovingId(null);
    }
  };

  const handlePrintInvoice = (inv: PortalInvoice) => {
    setPrintQuote(null);
    setPrintInvoice(inv);
    window.setTimeout(() => window.print(), 120);
  };

  const handlePrintQuote = (q: QuoteRecord) => {
    setPrintInvoice(null);
    setPrintQuote(q);
    window.setTimeout(() => window.print(), 120);
  };

  if (loading) {
    return (
      <div class="portal-shell">
        <div class="portal-container"><div class="loading-text">Loading your service portal...</div></div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div class="portal-shell">
        <div class="portal-container">
          <div class="empty-state">
            <h2>Customer Link Unavailable</h2>
            <p>{error || "This portal link is invalid or expired."}</p>
          </div>
        </div>
      </div>
    );
  }

  const brandName = data.branding?.company_name || "Rikin";
  const brandTagline = data.branding?.company_tagline || "Customer Portal";
  const supportLine = [data.branding?.support_phone, data.branding?.support_email].filter(Boolean).join(" · ");
  const cur = data.branding?.currency_symbol || "$";
  const enRouteJob = data.jobs.find((j) => j.status === "en_route") || null;

  return (
    <div class="portal-shell">
      <div class="portal-container">
        <header class="portal-header no-print">
          <div class="portal-brand">
            <BrandLogo branding={data.branding} variant="portal" />
            <div>
              <h1>{brandName} · {brandTagline}</h1>
              <p class="text-muted">
                Prepared for <strong>{data.customer.name}</strong>
                {supportLine && <> · {supportLine}</>}
              </p>
            </div>
          </div>
          <div class="portal-addr text-muted">
            <MapPin size={14} /> {[data.customer.address, data.customer.city, data.customer.state, data.customer.zip].filter(Boolean).join(", ") || "Service Location"}
          </div>
        </header>

        {enRouteJob && (
          <div class="portal-enroute-hero no-print" role="status">
            <div class="portal-enroute-icon">
              <Truck size={20} />
            </div>
            <div>
              <strong>
                {enRouteJob.technician_name || "Your technician"} is on the way for {enRouteJob.identifier}
              </strong>
              <div class="text-muted tabular-nums" style={{ fontSize: "13px" }}>
                Estimated arrival ~{enRouteJob.drive_minutes || 15} min · {enRouteJob.address || "your service address"}
              </div>
            </div>
          </div>
        )}

        {approvedBanner && (
          <div class="settings-saved-banner no-print" role="status">
            <CheckCircle2 size={16} />
            <span>{approvedBanner}</span>
          </div>
        )}

        {paymentNotice && (
          <div class="rbac-notice-strip no-print" role="status">
            <span>{paymentNotice}</span>
          </div>
        )}

        {/* Active & Upcoming Appointments */}
        <section class="portal-section no-print">
          <h2>Appointments &amp; Live Status</h2>
          {data.jobs.length === 0 ? (
            <p class="text-muted">No scheduled appointments on file.</p>
          ) : (
            <div class="portal-jobs-grid">
              {data.jobs.map((job) => {
                const canViewReport = Boolean(job.service_report_published);
                return (
                  <div key={job.id} class={`portal-card${job.id === data.focus_job_id ? " is-highlighted" : ""}`}>
                    <div class="portal-card-top">
                      <strong>{job.identifier}</strong>
                      <div class="action-btns">
                        <StatusBadge status={job.status} />
                        {canViewReport && (
                          <>
                            <button type="button" class="btn btn-sm" onClick={() => setReportJob(job)}>
                              <Printer size={13} /> Service Report
                            </button>
                            {job.service_report_pdf_url && (
                              <a
                                href={job.service_report_pdf_url}
                                class="btn btn-sm"
                                download={`Service-Report-${job.identifier}.pdf`}
                              >
                                <Download size={13} /> PDF
                              </a>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                    <div class="portal-job-title">{job.service_type_name || "Service Visit"}</div>
                    <div class="portal-meta-row">
                      <Clock size={14} /> {job.scheduled_date} · Arrival window {job.scheduled_time} ({job.duration} min)
                    </div>
                    <div class="portal-meta-row">
                      <User size={14} /> Technician: <strong>{job.technician_name || "Assigning technician"}</strong>
                    </div>
                    {job.status === "en_route" && (
                      <div class="portal-live-banner">
                        Your technician is on the way — estimated arrival ~{job.drive_minutes || 15} min.
                      </div>
                    )}
                    {job.status === "in_progress" && (
                      <div class="portal-live-banner">
                        Technician has arrived on site and work is in progress.
                      </div>
                    )}
                    {job.portal_custom_fields && job.portal_custom_fields.length > 0 && (
                      <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--border)", display: "flex", flexWrap: "wrap", gap: "6px 16px", fontSize: 12.5 }}>
                        {job.portal_custom_fields.map((cf) => (
                          <div key={cf.field_key}>
                            <span class="text-muted">{cf.label}:</span>{" "}
                            <strong>{cf.value}</strong>
                          </div>
                        ))}
                      </div>
                    )}
                    {job.signature && (
                      <div class="portal-signature-box">
                        <div class="portal-signature-head">
                          <CheckCircle2 size={14} /> Signed off by <strong>{job.signature.signer_name}</strong>
                          {job.signature.signed_at && (
                            <span class="text-muted"> · {formatLocalDateTime(job.signature.signed_at, { dateOnly: true })}</span>
                          )}
                        </div>
                        <div class="signature-preview-img-wrap is-compact">
                          <img
                            src={job.signature.signature_data}
                            alt={`Signature by ${job.signature.signer_name}`}
                            class="signature-preview-img"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Two-Way Service Messages & Alerts */}
        {data.jobs.length > 0 && (
          <section class="portal-section no-print">
            <div class="portal-card-top" style={{ marginBottom: 10 }}>
              <h2 style={{ margin: 0 }}>
                <MessageSquare size={16} style={{ verticalAlign: "-2px", marginRight: 6 }} />
                Messages &amp; Service Updates
              </h2>
              {data.jobs.length > 1 && (
                <select
                  aria-label="Select appointment thread"
                  value={portalMsgJobId || data.jobs[0].id}
                  onChange={(e) => {
                    const nextId = (e.target as HTMLSelectElement).value;
                    setPortalMsgJobId(nextId);
                    void loadPortalMessages(nextId);
                  }}
                >
                  {data.jobs.map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.identifier} · {j.scheduled_date}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div class="portal-card">
              <div class="comms-feed" style={{ maxHeight: 280 }}>
                {portalMessages.length === 0 ? (
                  <div class="comms-empty text-muted">
                    No messages yet. Have a gate code, parking tip, or question for our team? Send us a note below.
                  </div>
                ) : (
                  portalMessages.map((msg) => (
                    <div
                      key={msg.id}
                      class={`comms-msg${msg.sender_type === "customer" ? " is-self" : ""}${
                        msg.sender_type === "system" ? " is-system" : ""
                      }`}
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
                          <span class="tabular-nums">
                            {formatLocalDateTime(msg.created_at)}
                          </span>
                        </div>
                      </div>
                      <div class="comms-msg-body">{msg.body}</div>
                    </div>
                  ))
                )}
              </div>
              <form class="comms-composer" style={{ marginTop: 10 }} onSubmit={handleSendPortalReply}>
                <textarea
                  rows={2}
                  placeholder={`Message ${brandName} about your appointment (gate code, pet notes, timing questions)...`}
                  value={portalDraft}
                  disabled={sendingPortalMsg}
                  onInput={(e) => setPortalDraft((e.target as HTMLTextAreaElement).value)}
                />
                <div class="comms-composer-bar">
                  <span class="text-muted" style={{ fontSize: 12 }}>
                    Replies go directly to our dispatch &amp; service team.
                  </span>
                  <button
                    type="submit"
                    class="btn btn-primary btn-sm"
                    disabled={sendingPortalMsg || !portalDraft.trim()}
                  >
                    <Send size={13} /> {sendingPortalMsg ? "Sending..." : "Send Message"}
                  </button>
                </div>
              </form>
            </div>
          </section>
        )}

        {/* Good-Better-Best Estimates */}
        {data.quotes.length > 0 && (
          <section class="portal-section no-print">
            <h2>Estimates for Review</h2>
            <div class="quotes-list">
              {data.quotes.map((q) => {
                const isApproved =
                  q.status === "approved" || q.status === "converted" || Boolean(q.approved_option_id);
                return (
                <div key={q.id} class="portal-card">
                  <div class="portal-card-top">
                    <div>
                      <strong>{q.title}</strong> <span class="text-muted">({q.identifier})</span>
                      {isApproved && q.approved_at && (
                        <div class="text-muted" style={{ fontSize: 12, marginTop: 2 }}>
                          Approved {formatLocalDateTime(q.approved_at, { dateOnly: true })}
                        </div>
                      )}
                    </div>
                    <div class="action-btns">
                      <span class={`badge ${isApproved ? "badge-success" : "badge-info"}`}>
                        {isApproved ? "Approved" : "Awaiting Selection"}
                      </span>
                      <button type="button" class="btn btn-sm" onClick={() => handlePrintQuote(q)}>
                        <Printer size={13} /> PDF / Print
                      </button>
                    </div>
                  </div>
                  <div class="gbb-options-grid" style={{ marginTop: 12 }}>
                    {q.options.map((opt) => {
                      const isChosen = opt.id === q.approved_option_id;
                      return (
                        <div key={opt.id} class={`gbb-option-card tier-${opt.tier}${opt.recommended ? " is-recommended" : ""}${isChosen ? " is-approved" : ""}`}>
                          <div class="gbb-option-top">
                            <span class="gbb-tier-label">{opt.tier.toUpperCase()}</span>
                            {opt.recommended === 1 && <span class="gbb-rec-badge"><Star size={11} /> Recommended</span>}
                            {isChosen && <span class="badge badge-success">Selected</span>}
                          </div>
                          <div class="gbb-option-name">{opt.name}</div>
                          {opt.summary && <p class="gbb-option-summary">{opt.summary}</p>}
                          <ul class="gbb-option-items">
                            {opt.items.map((it) => (
                              <li key={it.id}>
                                <span>{it.quantity}× {it.description}</span>
                                <span class="tabular-nums">{cur}{it.total.toFixed(2)}</span>
                              </li>
                            ))}
                          </ul>
                          <div class="gbb-option-footer">
                            <div>
                              <div class="gbb-option-price tabular-nums">{cur}{opt.total.toFixed(2)}</div>
                              {opt.tax_amount > 0 && <small class="text-muted">Incl. {cur}{opt.tax_amount.toFixed(2)} tax</small>}
                            </div>
                            {!isApproved && (
                              <button
                                type="button"
                                class="btn btn-primary btn-sm"
                                disabled={approvingId === opt.id}
                                onClick={() => void handleApproveOption(q.id, opt.id)}
                              >
                                <CheckCircle2 size={14} /> {approvingId === opt.id ? "Approving..." : "Approve Option"}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {(data.branding?.terms_estimate_authorization || data.branding?.terms_diagnostic_fee) && (
                    <div class="text-muted" style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--border)", fontSize: 12, lineHeight: 1.45 }}>
                      {data.branding.terms_estimate_authorization && (
                        <div style={{ marginBottom: data.branding.terms_diagnostic_fee ? 6 : 0 }}>
                          <strong>Authorization Terms:</strong> {data.branding.terms_estimate_authorization}
                        </div>
                      )}
                      {data.branding.terms_diagnostic_fee && (
                        <div>
                          <strong>Diagnostic Fee Disclosure:</strong> {data.branding.terms_diagnostic_fee}
                        </div>
                      )}
                    </div>
                  )}
                </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Invoices & PDF Print View */}
        <section class="portal-section no-print">
          <h2>Invoices</h2>
          {data.invoices.length === 0 ? (
            <p class="text-muted">No invoices issued yet.</p>
          ) : (
            <div class="portal-invoices-list">
              {data.invoices.map((inv) => {
                const paid = inv.amount_paid ?? (inv.status === "paid" ? inv.total : 0);
                const balance = inv.balance_due ?? Math.max(0, Number((inv.total - paid).toFixed(2)));
                return (
                <div key={inv.id} class="portal-card">
                  <div class="portal-card-top">
                    <div>
                      <strong><FileText size={14} /> {inv.identifier}</strong>
                      <span class="text-muted" style={{ marginLeft: 8 }}>
                        {inv.due_date
                          ? `Due ${formatLocalDateTime(inv.due_date, { dateOnly: true })}`
                          : formatLocalDateTime(inv.created_at, { dateOnly: true })}
                      </span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <StatusBadge status={inv.status} />
                      <strong class="tabular-nums">{cur}{inv.total.toFixed(2)}</strong>
                      {balance > 0 && (
                        <span class="text-muted tabular-nums" style={{ fontSize: 12 }}>
                          Paid {cur}{paid.toFixed(2)} · Balance <strong>{cur}{balance.toFixed(2)}</strong>
                        </span>
                      )}
                      <button type="button" class="btn btn-sm" onClick={() => handlePrintInvoice(inv)}>
                        <Printer size={14} /> PDF / Print
                      </button>
                      {data.stripe_enabled && balance > 0.005 && (
                        <button
                          type="button"
                          class="btn btn-sm btn-primary"
                          disabled={payingInvoiceId === inv.id}
                          onClick={() => void handlePayBalance(inv)}
                        >
                          <CreditCard size={14} />{" "}
                          {payingInvoiceId === inv.id
                            ? "Opening Checkout..."
                            : `Pay ${cur}${balance.toFixed(2)} Online`}
                        </button>
                      )}
                    </div>
                  </div>
                  <div class="table-scroll" style={{ marginTop: 10 }}>
                    <table class="table">
                      <thead>
                        <tr><th>Description</th><th>Qty</th><th class="text-right">Unit Price</th><th class="text-right">Total</th></tr>
                      </thead>
                      <tbody>
                        {inv.lines.map((line) => (
                          <tr key={line.id}>
                            <td>{line.description}</td>
                            <td class="tabular-nums">{line.quantity}</td>
                            <td class="text-right tabular-nums">{cur}{line.unit_price.toFixed(2)}</td>
                            <td class="text-right tabular-nums">{cur}{line.total.toFixed(2)}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr>
                          <td colSpan={3} class="text-right text-muted">Subtotal</td>
                          <td class="text-right tabular-nums">{cur}{inv.subtotal.toFixed(2)}</td>
                        </tr>
                        {(inv.tax_rate > 0 || inv.tax_amount > 0) && (
                          <tr>
                            <td colSpan={3} class="text-right text-muted">Tax ({inv.tax_rate}%)</td>
                            <td class="text-right tabular-nums">{cur}{inv.tax_amount.toFixed(2)}</td>
                          </tr>
                        )}
                        <tr>
                          <td colSpan={3} class="text-right text-bold">Total</td>
                          <td class="text-right text-bold tabular-nums">{cur}{inv.total.toFixed(2)}</td>
                        </tr>
                        <tr>
                          <td colSpan={3} class="text-right text-muted">Amount Paid</td>
                          <td class="text-right tabular-nums">{cur}{paid.toFixed(2)}</td>
                        </tr>
                        <tr>
                          <td colSpan={3} class="text-right text-bold">Balance Due</td>
                          <td class="text-right text-bold tabular-nums">{cur}{balance.toFixed(2)}</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Dedicated Print/PDF Invoice Sheet */}
        {printInvoice && (
          <div class="portal-print-sheet">
            <div class="portal-print-head">
              <div class="doc-brand-row">
                <BrandLogo branding={data.branding} variant="document" forceLightSurface />
                <div>
                  <h1>INVOICE {printInvoice.identifier}</h1>
                  <p>{brandName}{supportLine ? ` · ${supportLine}` : ""}</p>
                  {data.branding?.company_address && <p style={{ fontSize: 11, margin: "2px 0 0" }}>{data.branding.company_address}</p>}
                  {(data.branding?.company_license_number || data.branding?.company_epa_number) && (
                    <p style={{ fontSize: 11, margin: "2px 0 0" }}>
                      {[
                        data.branding.company_license_number ? `License #${data.branding.company_license_number}` : "",
                        data.branding.company_epa_number ? `EPA #${data.branding.company_epa_number}` : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  )}
                </div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div><strong>Bill To:</strong> {data.customer.name}</div>
                <div>{[data.customer.address, data.customer.city, data.customer.state, data.customer.zip].filter(Boolean).join(", ")}</div>
                <div>Status: {printInvoice.status.toUpperCase()}</div>
                {printInvoice.due_date && <div>Due: {printInvoice.due_date}</div>}
              </div>
            </div>
            <table class="table" style={{ marginTop: 16 }}>
              <thead>
                <tr><th>Description</th><th>Qty</th><th class="text-right">Unit Price</th><th class="text-right">Total</th></tr>
              </thead>
              <tbody>
                {printInvoice.lines.map((line) => (
                  <tr key={line.id}>
                    <td>{line.description}</td>
                    <td>{line.quantity}</td>
                    <td class="text-right">{cur}{line.unit_price.toFixed(2)}</td>
                    <td class="text-right">{cur}{line.total.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr><td colSpan={3} class="text-right">Subtotal</td><td class="text-right tabular-nums">{cur}{printInvoice.subtotal.toFixed(2)}</td></tr>
                {(printInvoice.tax_rate > 0 || printInvoice.tax_amount > 0) && (
                  <tr><td colSpan={3} class="text-right">Tax ({printInvoice.tax_rate}%)</td><td class="text-right tabular-nums">{cur}{printInvoice.tax_amount.toFixed(2)}</td></tr>
                )}
                <tr><td colSpan={3} class="text-right text-bold">Total</td><td class="text-right text-bold tabular-nums">{cur}{printInvoice.total.toFixed(2)}</td></tr>
                <tr>
                  <td colSpan={3} class="text-right">Amount Paid</td>
                  <td class="text-right">{cur}{(printInvoice.amount_paid ?? (printInvoice.status === "paid" ? printInvoice.total : 0)).toFixed(2)}</td>
                </tr>
                <tr>
                  <td colSpan={3} class="text-right text-bold">Balance Due</td>
                  <td class="text-right text-bold">
                    {cur}{(printInvoice.balance_due ?? Math.max(0, printInvoice.total - (printInvoice.amount_paid ?? (printInvoice.status === "paid" ? printInvoice.total : 0)))).toFixed(2)}
                  </td>
                </tr>
              </tfoot>
            </table>
            {(data.branding?.terms_invoice_warranty || data.branding?.terms_diagnostic_fee) && (
              <div style={{ marginTop: 18, paddingTop: 10, borderTop: "1px solid #cbd5e1", fontSize: 11, color: "#475569", lineHeight: 1.45 }}>
                {data.branding.terms_invoice_warranty && (
                  <p style={{ margin: "0 0 6px" }}><strong>Warranty &amp; Payment Terms:</strong> {data.branding.terms_invoice_warranty}</p>
                )}
                {data.branding.terms_diagnostic_fee && (
                  <p style={{ margin: 0 }}><strong>Diagnostic Fee Disclosure:</strong> {data.branding.terms_diagnostic_fee}</p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Dedicated Print/PDF Quote Sheet */}
        {printQuote && (
          <div class="portal-print-sheet">
            <div class="portal-print-head">
              <div class="doc-brand-row">
                <BrandLogo branding={data.branding} variant="document" forceLightSurface />
                <div>
                  <h1>ESTIMATE {printQuote.identifier}</h1>
                  <p>{brandName}{supportLine ? ` · ${supportLine}` : ""}</p>
                  {data.branding?.company_address && <p style={{ fontSize: 11, margin: "2px 0 0" }}>{data.branding.company_address}</p>}
                  {(data.branding?.company_license_number || data.branding?.company_epa_number) && (
                    <p style={{ fontSize: 11, margin: "2px 0 0" }}>
                      {[
                        data.branding.company_license_number ? `License #${data.branding.company_license_number}` : "",
                        data.branding.company_epa_number ? `EPA #${data.branding.company_epa_number}` : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  )}
                </div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div><strong>Prepared For:</strong> {data.customer.name}</div>
                <div>{[data.customer.address, data.customer.city, data.customer.state, data.customer.zip].filter(Boolean).join(", ")}</div>
                <div>{printQuote.title}</div>
              </div>
            </div>
            <div class="quote-print-options">
              {printQuote.options.map((opt) => (
                <div key={opt.id} class="quote-print-option">
                  <div class="quote-print-option-head">
                    <strong>
                      {opt.tier.toUpperCase()} — {opt.name}
                      {opt.id === printQuote.approved_option_id ? " (APPROVED)" : opt.recommended === 1 ? " (RECOMMENDED)" : ""}
                    </strong>
                    <strong class="tabular-nums">{cur}{opt.total.toFixed(2)}</strong>
                  </div>
                  {opt.summary && <p style={{ margin: "4px 0 8px", fontSize: 12, color: "#475569" }}>{opt.summary}</p>}
                  <table class="table">
                    <thead>
                      <tr><th>Item</th><th>Qty</th><th class="text-right">Total</th></tr>
                    </thead>
                    <tbody>
                      {opt.items.map((it) => (
                        <tr key={it.id}>
                          <td>{it.description}</td>
                          <td class="tabular-nums">{it.quantity}</td>
                          <td class="text-right tabular-nums">{cur}{it.total.toFixed(2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
            {(data.branding?.terms_estimate_authorization || data.branding?.terms_diagnostic_fee) && (
              <div style={{ marginTop: 18, paddingTop: 10, borderTop: "1px solid #cbd5e1", fontSize: 11, color: "#475569", lineHeight: 1.45 }}>
                {data.branding.terms_estimate_authorization && (
                  <p style={{ margin: "0 0 6px" }}><strong>Estimate Authorization Terms:</strong> {data.branding.terms_estimate_authorization}</p>
                )}
                {data.branding.terms_diagnostic_fee && (
                  <p style={{ margin: 0 }}><strong>Diagnostic Fee Disclosure:</strong> {data.branding.terms_diagnostic_fee}</p>
                )}
              </div>
            )}
          </div>
        )}

        {reportJob && (
          <ServiceReportModal
            job={{
              ...reportJob,
              customer_name: data.customer.name,
            }}
            branding={data.branding}
            customerAddress={[data.customer.address, data.customer.city, data.customer.state, data.customer.zip].filter(Boolean).join(", ")}
            onClose={() => setReportJob(null)}
          />
        )}
      </div>
    </div>
  );
}
