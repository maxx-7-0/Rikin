import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  AlertTriangle,
  ArrowLeft,
  Ban,
  Check,
  ChevronDown,
  ChevronUp,
  CreditCard,
  ExternalLink,
  Printer,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from "lucide-preact";
import { api } from "../api";
import { StatusBadge } from "./status-badge";
import { BrandLogo } from "./brand-logo";
import { InvoiceEditorPanel } from "./invoice-editor-panel";
import { PortalModal } from "./portal-modal";
import {
  CollectPaymentModal,
  type TicketInvoiceSummary,
} from "./collect-payment-modal";
import { useApp } from "../context";
import { useBackHandler } from "../hooks/use-back-layer";
import {
  classifyPaymentRecord,
  formatCents,
  formatClassifiedStatusLabel,
  formatCurrency,
  formatLocalDateTime,
  formatPaymentMethodLabel,
  formatPaymentStatusLabel,
  isManualVoidableMethod,
  isStripeMethod,
} from "../utils/billing-format";
import type { Invoice, InvoicePayment, PaymentMethod } from "../types";

const STANDALONE_PAYMENT_METHODS: { value: PaymentMethod; label: string }[] = [
  { value: "cash", label: "Cash" },
  { value: "check", label: "Check" },
  { value: "ach", label: "External / ACH" },
  { value: "card", label: "Card" },
  { value: "other", label: "Other" },
];

const PAYER_SETTLEMENT_METHODS: { value: PaymentMethod; label: string }[] = [
  { value: "ach", label: "ACH / Direct Deposit" },
  { value: "check", label: "Check" },
  { value: "other", label: "Other Settlement" },
];

interface TicketPaymentContextState {
  customer_name: string;
  customer_email: string;
  invoice_total_cents: number;
  amount_paid_cents: number;
  balance_due_cents: number;
  invoices: TicketInvoiceSummary[];
  stripe_configured: boolean;
  stripe_card_enabled: boolean;
  customer_credits_remaining_cents: number;
  is_demo: boolean;
}

export function InvoiceDetail() {
  const {
    selectedInvoice: invoice,
    workspace,
    navigate,
    selectInvoice,
    deleteInvoice,
    addInvoicePayment,
    authStatus,
    setError,
  } = useApp();

  const [dueDateInput, setDueDateInput] = useState(invoice?.due_date || "");
  const [savingDueDate, setSavingDueDate] = useState(false);
  const [dueDateSaved, setDueDateSaved] = useState(false);

  // Unified CollectPaymentModal state (for job-linked invoices)
  const [showCollectModal, setShowCollectModal] = useState(false);
  const [ticketPayCtx, setTicketPayCtx] = useState<TicketPaymentContextState | null>(null);
  const [loadingTicketPayCtx, setLoadingTicketPayCtx] = useState(false);

  // Standalone fallback modal (only when invoice.job_id is null)
  const [showStandalonePayModal, setShowStandalonePayModal] = useState(false);
  const [payAmount, setPayAmount] = useState("");
  const [payMethod, setPayMethod] = useState<PaymentMethod>("cash");
  const [payDate, setPayDate] = useState(() => new Date().toISOString().split("T")[0]);
  const [payReference, setPayReference] = useState("");
  const [payNotes, setPayNotes] = useState("");
  const [submittingPay, setSubmittingPay] = useState(false);

  // Pending Stripe actions, Payments filter, Attempts drawer & Manual Void modal
  const [busyPaymentId, setBusyPaymentId] = useState<string | null>(null);
  const [ledgerNotice, setLedgerNotice] = useState<string | null>(null);
  const [paymentsFilter, setPaymentsFilter] = useState<"paid" | "refunded_voided" | "all">("paid");
  const [attemptsOpen, setAttemptsOpen] = useState(false);
  const [attemptsFilter, setAttemptsFilter] = useState<"all" | "cancelled" | "expired">("all");
  const [voidTarget, setVoidTarget] = useState<InvoicePayment | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [voiding, setVoiding] = useState(false);

  const computedPaid = invoice
    ? invoice.amount_paid ?? (invoice.status === "paid" ? invoice.total : 0)
    : 0;
  const computedBalance = invoice
    ? invoice.balance_due ?? Math.max(0, Number((invoice.total - computedPaid).toFixed(2)))
    : 0;

  useEffect(() => {
    if (!invoice) return;
    setDueDateInput(invoice.due_date || "");
    setDueDateSaved(false);
    setLedgerNotice(null);
    setPaymentsFilter("paid");
    setAttemptsOpen(false);
    setAttemptsFilter("all");
    setVoidTarget(null);
    setVoidReason("");
    setPayAmount(computedBalance > 0 ? computedBalance.toFixed(2) : "");
  }, [invoice?.id, invoice?.due_date, computedBalance]);

  useBackHandler(true, () => {
    navigate("/invoices");
    return true;
  });

  const loadTicketPaymentContext = useCallback(async (jobId: string) => {
    setLoadingTicketPayCtx(true);
    try {
      const res = await api<{
        ticket?: {
          customer_name?: string;
          customer_email?: string;
          is_demo?: number;
        };
        summary?: {
          invoice_total_cents?: number;
          amount_paid_cents?: number;
          balance_due_cents?: number;
        };
        invoices?: TicketInvoiceSummary[];
        stripe?: {
          configured?: boolean;
          card_enabled?: boolean;
        };
        customer_credits_remaining_cents?: number;
      }>("GET", `/api/tickets/${jobId}/payments`);
      setTicketPayCtx({
        customer_name: res.ticket?.customer_name || invoice?.customer_name || "Customer",
        customer_email: res.ticket?.customer_email || "",
        invoice_total_cents: res.summary?.invoice_total_cents ?? Math.round((invoice?.total || 0) * 100),
        amount_paid_cents: res.summary?.amount_paid_cents ?? Math.round(computedPaid * 100),
        balance_due_cents: res.summary?.balance_due_cents ?? Math.round(computedBalance * 100),
        invoices: res.invoices || [],
        stripe_configured: Boolean(res.stripe?.configured),
        stripe_card_enabled: Boolean(res.stripe?.card_enabled),
        customer_credits_remaining_cents: res.customer_credits_remaining_cents ?? 0,
        is_demo: Boolean(res.ticket?.is_demo || invoice?.is_demo),
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingTicketPayCtx(false);
    }
  }, [invoice?.customer_name, invoice?.total, invoice?.is_demo, computedPaid, computedBalance, setError]);

  const openUnifiedCollectModal = useCallback(async (targetInvoice: Invoice) => {
    if (targetInvoice.bill_to_type === "payer") {
      const bal = Number(targetInvoice.balance_due ?? targetInvoice.total ?? 0);
      setPayAmount(bal > 0 ? bal.toFixed(2) : "");
      setPayMethod("ach");
      setShowStandalonePayModal(true);
      return;
    }
    if (targetInvoice.job_id) {
      await loadTicketPaymentContext(targetInvoice.job_id);
      setShowCollectModal(true);
    } else {
      const bal = Number(targetInvoice.balance_due ?? targetInvoice.total ?? 0);
      setPayAmount(bal > 0 ? bal.toFixed(2) : "");
      setPayMethod("cash");
      setShowStandalonePayModal(true);
    }
  }, [loadTicketPaymentContext]);

  const payments = invoice?.payments || [];
  const {
    activePendingPayments,
    paidPayments,
    refundedVoidedPayments,
    settledPayments,
    cancelledAttempts,
    expiredAttempts,
    incompleteAttempts,
    hasFlaggedAttempts,
  } = useMemo(() => {
    const pending: InvoicePayment[] = [];
    const paid: InvoicePayment[] = [];
    const refundedVoided: InvoicePayment[] = [];
    const cancelled: InvoicePayment[] = [];
    const expired: InvoicePayment[] = [];
    let flagged = false;

    for (const p of payments) {
      const cls = classifyPaymentRecord(p);
      if (cls.section === "pending") {
        pending.push(p);
      } else if (cls.section === "payments") {
        if (cls.bucket === "refunded_voided") {
          refundedVoided.push(p);
        } else {
          paid.push(p);
        }
      } else {
        if (cls.bucket === "cancelled") {
          cancelled.push(p);
        } else {
          expired.push(p);
        }
        if (Number(p.needs_admin_review || 0) === 1) flagged = true;
      }
    }

    return {
      activePendingPayments: pending,
      paidPayments: paid,
      refundedVoidedPayments: refundedVoided,
      settledPayments: [...paid, ...refundedVoided],
      cancelledAttempts: cancelled,
      expiredAttempts: expired,
      incompleteAttempts: [...cancelled, ...expired],
      hasFlaggedAttempts: flagged,
    };
  }, [payments]);

  const visibleSettledPayments = useMemo(() => {
    if (paymentsFilter === "paid") return paidPayments;
    if (paymentsFilter === "refunded_voided") return refundedVoidedPayments;
    return settledPayments;
  }, [paymentsFilter, paidPayments, refundedVoidedPayments, settledPayments]);

  const visibleIncompleteAttempts = useMemo(() => {
    if (attemptsFilter === "cancelled") return cancelledAttempts;
    if (attemptsFilter === "expired") return expiredAttempts;
    return incompleteAttempts;
  }, [attemptsFilter, cancelledAttempts, expiredAttempts, incompleteAttempts]);

  const incompleteSubtitle = useMemo(() => {
    const parts: string[] = [];
    if (cancelledAttempts.length > 0) parts.push(`${cancelledAttempts.length} cancelled`);
    if (expiredAttempts.length > 0) parts.push(`${expiredAttempts.length} expired`);
    return parts.join(" · ");
  }, [cancelledAttempts.length, expiredAttempts.length]);

  if (!invoice) return null;

  const cur = workspace.currency_symbol || "$";
  const isDraft = invoice.status === "draft";
  const isPayerInvoice = invoice.bill_to_type === "payer";
  const isSystemAdmin = Boolean(authStatus.user?.isSystemAdmin || authStatus.user?.role === "admin");
  const perms = authStatus.user?.effectivePermissions;
  const canManagePayments =
    !authStatus.rbacEnabled ||
    isSystemAdmin ||
    authStatus.user?.role === "dispatcher" ||
    Boolean(perms?.["action.jobs.assign_dispatch"]);

  const handleInvoiceUpdated = (_updated: Invoice) => {
    void selectInvoice(invoice.id);
  };

  const handleDueDateChange = async (nextDate: string) => {
    setDueDateInput(nextDate);
    if (!isDraft) return;
    setSavingDueDate(true);
    setDueDateSaved(false);
    try {
      await api("PUT", `/api/invoices/${invoice.id}`, { due_date: nextDate });
      await selectInvoice(invoice.id);
      setDueDateSaved(true);
      setTimeout(() => setDueDateSaved(false), 2000);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingDueDate(false);
    }
  };

  const handleCheckPaymentStatus = async (payment: InvoicePayment) => {
    setBusyPaymentId(payment.id);
    setLedgerNotice(null);
    try {
      const res = await api<{
        ok?: boolean;
        status?: string;
        settled?: boolean;
        message?: string;
      }>("GET", `/api/invoices/${invoice.id}/payments/${payment.id}/status`);
      await selectInvoice(invoice.id);
      if (res.settled || res.status === "succeeded") {
        setLedgerNotice(`Stripe confirmed payment succeeded — ${invoice.identifier} balance updated.`);
      } else if (res.status === "expired") {
        setLedgerNotice("Pending Stripe attempt has expired and been marked Expired.");
      } else {
        setLedgerNotice(res.message || `Latest Stripe status: ${formatPaymentStatusLabel(res.status)}.`);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyPaymentId(null);
    }
  };

  const handleCancelPendingAttempt = async (payment: InvoicePayment) => {
    setBusyPaymentId(payment.id);
    setLedgerNotice(null);
    try {
      const res = await api<{
        ok?: boolean;
        status?: string;
        settled_instead_of_cancelled?: boolean;
        message?: string;
      }>("POST", `/api/invoices/${invoice.id}/payments/${payment.id}/cancel`);
      await selectInvoice(invoice.id);
      if (res.settled_instead_of_cancelled) {
        setLedgerNotice(
          res.message ||
            "Stripe already settled this payment — recorded as Paid instead of canceling.",
        );
      } else {
        setLedgerNotice(res.message || "Pending Stripe payment attempt canceled.");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyPaymentId(null);
    }
  };

  const handleConfirmVoidManualPayment = async (e: Event) => {
    e.preventDefault();
    if (!voidTarget) return;
    if (voidReason.trim().length < 3) {
      setError("Enter a short reason (at least 3 characters) to void this payment.");
      return;
    }
    setVoiding(true);
    try {
      await api("POST", `/api/invoices/${invoice.id}/payments/${voidTarget.id}/void`, {
        void_reason: voidReason.trim(),
        reason: voidReason.trim(),
      });
      setVoidTarget(null);
      setVoidReason("");
      setLedgerNotice("Payment voided and invoice balance recalculated.");
      await selectInvoice(invoice.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setVoiding(false);
    }
  };

  const handleStandalonePaymentSubmit = async (e: Event) => {
    e.preventDefault();
    const numericAmount = parseFloat(payAmount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      setError("Enter a valid payment amount greater than 0.");
      return;
    }
    setSubmittingPay(true);
    try {
      await addInvoicePayment(invoice.id, {
        amount: numericAmount,
        method: payMethod,
        paid_date: payDate || new Date().toISOString().split("T")[0],
        reference: payReference.trim() || undefined,
        notes: payNotes.trim() || undefined,
      });
      setPayReference("");
      setPayNotes("");
      setShowStandalonePayModal(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmittingPay(false);
    }
  };

  const supportLine = [workspace.support_phone, workspace.support_email].filter(Boolean).join(" · ");
  const paymentsHeadingSummary = `Payments (${settledPayments.length})`;

  return (
    <div class={`page invoice-print-page ${isDraft ? "invoice-print-is-draft" : ""}`}>
      {isDraft && (
        <div class="doc-print-only doc-print-draft-watermark" aria-hidden="true">
          DRAFT — NOT AN INVOICE
        </div>
      )}

      <div class="doc-print-only doc-print-header">
        <div class="doc-brand-row">
          <BrandLogo branding={workspace} variant="document" forceLightSurface />
          <div>
            <div class="doc-print-company">{workspace.company_name || "Rikin"}</div>
            {workspace.company_tagline && <div class="doc-print-sub">{workspace.company_tagline}</div>}
            {workspace.company_address && <div class="doc-print-sub">{workspace.company_address}</div>}
            {supportLine && <div class="doc-print-sub">{supportLine}</div>}
            {(workspace.company_license_number || workspace.company_epa_number) && (
              <div class="doc-print-sub">
                {[
                  workspace.company_license_number ? `License #${workspace.company_license_number}` : "",
                  workspace.company_epa_number ? `EPA #${workspace.company_epa_number}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            )}
          </div>
        </div>
        <div class="doc-print-meta">
          <div class="doc-print-type">{isDraft ? "DRAFT INVOICE" : "INVOICE"}</div>
          <div class="doc-print-id">{invoice.identifier}</div>
          <div class="doc-print-sub">
            {isDraft ? "DRAFT — NOT AN INVOICE" : `Status: ${invoice.status.toUpperCase()}`}
          </div>
        </div>
      </div>

      <div class="page-header no-print">
        <button class="btn btn-back" onClick={() => navigate("/invoices")}>
          <ArrowLeft size={16} /> Back
        </button>
        <div class="page-header-right">
          {isPayerInvoice && invoice.job_id && (
            <button
              type="button"
              class="btn btn-primary"
              onClick={() => navigate(`/jobs/${invoice.job_id}`)}
            >
              <ExternalLink size={14} /> Open Linked Job &amp; Claim Panel
            </button>
          )}
          <button type="button" class="btn" onClick={() => window.print()}>
            <Printer size={14} /> Print / Save PDF
          </button>
        </div>
      </div>

      <div class="detail-layout">
        <div class="detail-main">
          <div class="detail-title-row">
            <span class="identifier-lg">{invoice.identifier}</span>
            {isPayerInvoice && (
              <span class="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-xs font-semibold text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300">
                <ShieldCheck size={12} /> Warranty Payer A/R
              </span>
            )}
            {isPayerInvoice && invoice.status === "sent" ? (
              <span class="inline-flex items-center rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-xs font-semibold text-blue-700 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300">
                Claim Submitted
              </span>
            ) : (
              <StatusBadge status={invoice.status} />
            )}
          </div>

          <div class="detail-meta-grid">
            <div class="detail-meta-item">
              <span class="detail-meta-label">{isPayerInvoice ? "Billing Payer" : "Customer"}</span>
              <span
                class="clickable-link"
                onClick={() => navigate(`/customers/${invoice.customer_id}`)}
                style={{ cursor: "pointer", textDecoration: "underline" }}
              >
                {invoice.customer_name || "—"}
              </span>
            </div>
            {invoice.job_identifier && invoice.job_id && (
              <div class="detail-meta-item">
                <span class="detail-meta-label">Job</span>
                <span
                  class="identifier"
                  style={{ cursor: "pointer", textDecoration: "underline" }}
                  onClick={() => navigate(`/jobs/${invoice.job_id}`)}
                >
                  {invoice.job_identifier}
                </span>
              </div>
            )}
            {isPayerInvoice && invoice.claim_number && (
              <div class="detail-meta-item">
                <span class="detail-meta-label">Warranty #</span>
                <span class="mono-num">{invoice.claim_number}</span>
              </div>
            )}
            {isPayerInvoice && invoice.auth_number && (
              <div class="detail-meta-item">
                <span class="detail-meta-label">Approval #</span>
                <span class="mono-num">{invoice.auth_number}</span>
              </div>
            )}
            <div class="detail-meta-item">
              <span class="detail-meta-label">Due Date</span>
              {isDraft ? (
                <span class="draft-due-date-editor no-print">
                  <input
                    type="date"
                    class="input input-sm"
                    value={dueDateInput}
                    disabled={savingDueDate}
                    onChange={(e) => void handleDueDateChange((e.target as HTMLInputElement).value)}
                  />
                  {dueDateSaved && (
                    <span class="due-saved-tag">
                      <Check size={12} /> Saved
                    </span>
                  )}
                </span>
              ) : (
                <span>{invoice.due_date ? formatLocalDateTime(invoice.due_date, { dateOnly: true }) : "Not set"}</span>
              )}
              {isDraft && (
                <span class="doc-print-only">
                  {invoice.due_date ? formatLocalDateTime(invoice.due_date, { dateOnly: true }) : "Not set"}
                </span>
              )}
            </div>
            {invoice.paid_date && (
              <div class="detail-meta-item">
                <span class="detail-meta-label">Paid Date</span>
                <span>{formatLocalDateTime(invoice.paid_date, { dateOnly: true })}</span>
              </div>
            )}
          </div>

          <div class="invoice-balance-strip">
            <div class="invoice-balance-cell">
              <span>Subtotal</span>
              <strong class="tabular-nums">{formatCurrency(Number(invoice.subtotal || 0), cur)}</strong>
            </div>
            <div class="invoice-balance-cell">
              <span>Tax ({Number(invoice.tax_rate || 0)}%)</span>
              <strong class="tabular-nums">{formatCurrency(Number(invoice.tax_amount || 0), cur)}</strong>
            </div>
            <div class="invoice-balance-cell">
              <span>Invoice Total</span>
              <strong class="tabular-nums">{formatCurrency(Number(invoice.total || 0), cur)}</strong>
            </div>
            <div class="invoice-balance-cell">
              <span>Amount Paid</span>
              <strong class="tabular-nums" style={{ color: "var(--success)" }}>{formatCurrency(computedPaid, cur)}</strong>
            </div>
            <div class="invoice-balance-cell">
              <span>Balance Due</span>
              <strong
                class="tabular-nums"
                style={{ color: isDraft ? "var(--text-muted)" : computedBalance > 0 ? "var(--warning)" : "var(--success)" }}
              >
                {isDraft ? "Draft" : formatCurrency(computedBalance, cur)}
              </strong>
            </div>
          </div>

          {/* Unified Draft / Issued Line-Item Editor & Lifecycle Actions */}
          <InvoiceEditorPanel
            invoice={invoice}
            currencySymbol={cur}
            onInvoiceUpdated={handleInvoiceUpdated}
            onInvoiceDeleted={(deletedId) => {
              void deleteInvoice(deletedId, { skipApi: true });
            }}
            onIssueAndCollect={(issued) => {
              handleInvoiceUpdated(issued);
              void openUnifiedCollectModal(issued);
            }}
            onRequestCollectPayment={(issued) => {
              void openUnifiedCollectModal(issued);
            }}
          />

          {/* Payments & Balance Ledger (Issued invoices only — hidden on Drafts) */}
          {!isDraft && (
            <div class="detail-section">
              <div class="equipment-heading">
                <h3>
                  <CreditCard size={16} style={{ verticalAlign: "text-bottom" }} /> {paymentsHeadingSummary}
                </h3>
                {loadingTicketPayCtx && (
                  <span class="text-muted" style={{ fontSize: 12 }}>Loading payment options...</span>
                )}
              </div>

              {ledgerNotice && (
                <div class="inline-success-banner no-print" style={{ marginBottom: 10 }}>
                  <Check size={14} /> <span>{ledgerNotice}</span>
                </div>
              )}

              {activePendingPayments.length > 0 && (
                <div class="pay-pending-strip no-print" style={{ marginBottom: 12 }} aria-label="Active Pending Payments">
                  <div class="pay-pending-strip-head">
                    <span class="pay-pending-strip-title">
                      Active Pending ({activePendingPayments.length})
                    </span>
                    <span class="pay-pending-strip-sub">
                      Awaiting confirmation or cancellation
                    </span>
                  </div>
                  <div class="table-scroll">
                    <table class="table">
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Method</th>
                          <th>Status</th>
                          <th>Invoice / Notes</th>
                          <th class="text-right">Amount</th>
                          {canManagePayments && <th class="no-print text-right">Actions</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {activePendingPayments.map((p) => {
                          const isStripe = isStripeMethod(p.method);
                          const allocatedDollars =
                            p.allocated_amount_cents != null
                              ? p.allocated_amount_cents / 100
                              : Number(p.amount || 0);
                          const totalPaymentDollars =
                            p.amount_cents != null ? p.amount_cents / 100 : allocatedDollars;
                          const isSplitMulti = Array.isArray(p.allocations) && p.allocations.length > 1;
                          const needsReview = Boolean(p.needs_admin_review);
                          const displayDate = formatLocalDateTime(
                            p.collected_at || p.created_at || p.paid_date,
                          );

                          return (
                            <tr key={p.id} class="table-row">
                              <td class="tabular-nums" style={{ whiteSpace: "nowrap" }}>
                                {displayDate}
                              </td>
                              <td>
                                <span>{formatPaymentMethodLabel(p.method)}</span>
                                {isSplitMulti && (
                                  <div class="text-muted" style={{ fontSize: 11, marginTop: 2 }}>
                                    Multi-invoice ({formatCurrency(totalPaymentDollars, cur)} total)
                                  </div>
                                )}
                              </td>
                              <td>
                                <span class="pay-status-pill pay-status-pending">
                                  {formatClassifiedStatusLabel(p)}
                                </span>
                                {needsReview && (
                                  <div class="pay-admin-review-tag">
                                    <AlertTriangle size={11} /> Admin Review
                                  </div>
                                )}
                              </td>
                              <td class="text-muted">
                                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                                  {isSplitMulti && p.allocations ? (
                                    <span class="pay-invoice-badge tabular-nums">
                                      {p.allocations
                                        .map(
                                          (a) =>
                                            `${a.invoice_identifier || "Invoice"} (${formatCents(a.amount_cents, cur)})`,
                                        )
                                        .join(" + ")}
                                    </span>
                                  ) : p.invoice_id ? (
                                    <span class="pay-invoice-badge tabular-nums">{invoice.identifier}</span>
                                  ) : (
                                    <span class="pay-unassigned-tag">Unassigned / Multi-invoice</span>
                                  )}
                                  {[p.reference, p.notes].filter(Boolean).length > 0 && (
                                    <span>{[p.reference, p.notes].filter(Boolean).join(" · ")}</span>
                                  )}
                                </div>
                              </td>
                              <td class="text-right text-bold tabular-nums">
                                {formatCurrency(allocatedDollars, cur)}
                              </td>
                              {canManagePayments && (
                                <td class="no-print text-right" style={{ whiteSpace: "nowrap" }}>
                                  {isStripe ? (
                                    <span class="inline-confirm-group" style={{ justifyContent: "flex-end" }}>
                                      <button
                                        type="button"
                                        class="btn btn-sm"
                                        disabled={busyPaymentId === p.id}
                                        onClick={() => void handleCheckPaymentStatus(p)}
                                        title="Poll Stripe for latest payment status"
                                      >
                                        <RefreshCw size={12} /> Check Status
                                      </button>
                                      <button
                                        type="button"
                                        class="btn btn-sm btn-danger"
                                        disabled={busyPaymentId === p.id}
                                        onClick={() => void handleCancelPendingAttempt(p)}
                                        title="Verify with Stripe and cancel if still pending"
                                      >
                                        <XCircle size={12} /> Cancel Attempt
                                      </button>
                                    </span>
                                  ) : (
                                    <span class="text-muted" style={{ fontSize: 11 }}>—</span>
                                  )}
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {settledPayments.length > 0 && (
                <div class="pay-filter-pills no-print" role="tablist" aria-label="Filter settled payments" style={{ marginBottom: 10 }}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={paymentsFilter === "paid"}
                    class={`pay-filter-pill${paymentsFilter === "paid" ? " is-active" : ""}`}
                    onClick={() => setPaymentsFilter("paid")}
                  >
                    Paid <span class="pay-filter-count">{paidPayments.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={paymentsFilter === "refunded_voided"}
                    class={`pay-filter-pill${paymentsFilter === "refunded_voided" ? " is-active" : ""}`}
                    onClick={() => setPaymentsFilter("refunded_voided")}
                  >
                    Refunded / Voided{" "}
                    <span class="pay-filter-count">{refundedVoidedPayments.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={paymentsFilter === "all"}
                    class={`pay-filter-pill${paymentsFilter === "all" ? " is-active" : ""}`}
                    onClick={() => setPaymentsFilter("all")}
                  >
                    All <span class="pay-filter-count">{settledPayments.length}</span>
                  </button>
                </div>
              )}

              {settledPayments.length === 0 ? (
                <p class="text-muted" style={{ fontSize: 13 }}>
                  No payments recorded on this invoice yet.
                </p>
              ) : visibleSettledPayments.length === 0 ? (
                <div class="pay-filter-empty">
                  {paymentsFilter === "paid"
                    ? "No paid transactions recorded on this invoice yet."
                    : "No refunded or voided payments on this invoice."}
                </div>
              ) : (
                <div class="table-scroll">
                  <table class="table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Method</th>
                        <th>Status</th>
                        <th>Reference / Notes</th>
                        <th class="text-right">Amount</th>
                        {canManagePayments && <th class="no-print text-right">Actions</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {visibleSettledPayments.map((p) => {
                        const rawStatus = String(p.status || "succeeded").toLowerCase();
                        const isSucceeded = rawStatus === "succeeded" || rawStatus === "paid";
                        const isMuted = !isSucceeded;
                        const canSoftVoid = isSucceeded && isManualVoidableMethod(p.method);
                        const allocatedDollars =
                          p.allocated_amount_cents != null
                            ? p.allocated_amount_cents / 100
                            : Number(p.amount || 0);
                        const totalPaymentDollars =
                          p.amount_cents != null ? p.amount_cents / 100 : allocatedDollars;
                        const isSplitMulti = Array.isArray(p.allocations) && p.allocations.length > 1;
                        const needsReview = Boolean(p.needs_admin_review);
                        const displayDate = formatLocalDateTime(
                          p.collected_at || p.created_at || p.paid_date,
                        );

                        return (
                          <tr
                            key={p.id}
                            class={`table-row ${isMuted ? "payment-row-muted" : ""}`}
                          >
                            <td class="tabular-nums" style={{ whiteSpace: "nowrap" }}>
                              {displayDate}
                            </td>
                            <td>
                              <span>{formatPaymentMethodLabel(p.method)}</span>
                              {isSplitMulti && (
                                <div class="text-muted" style={{ fontSize: 11, marginTop: 2 }}>
                                  Multi-invoice ({formatCurrency(totalPaymentDollars, cur)} total)
                                </div>
                              )}
                            </td>
                            <td>
                              <span class={`pay-status-pill pay-status-${rawStatus}`}>
                                {formatClassifiedStatusLabel(p)}
                              </span>
                              {needsReview && (
                                <div class="pay-admin-review-tag">
                                  <AlertTriangle size={11} /> Admin Review
                                </div>
                              )}
                            </td>
                            <td class="text-muted">
                              <div>{[p.reference, p.notes].filter(Boolean).join(" · ") || "—"}</div>
                              {isSplitMulti && p.allocations && (
                                <div style={{ fontSize: 11, marginTop: 2 }}>
                                  Split:{" "}
                                  {p.allocations
                                    .map(
                                      (a) =>
                                        `${a.invoice_identifier || "Invoice"} (${formatCents(a.amount_cents, cur)})`,
                                    )
                                    .join(" + ")}
                                </div>
                              )}
                              {needsReview && (p.unallocated_excess_cents || 0) > 0 && (
                                <div style={{ fontSize: 11, color: "var(--warning)", marginTop: 2 }}>
                                  Unallocated excess: {formatCents(p.unallocated_excess_cents || 0, cur)}
                                </div>
                              )}
                            </td>
                            <td class="text-right text-bold tabular-nums">
                              {formatCurrency(allocatedDollars, cur)}
                            </td>
                            {canManagePayments && (
                              <td class="no-print text-right" style={{ whiteSpace: "nowrap" }}>
                                {canSoftVoid ? (
                                  <button
                                    type="button"
                                    class="btn btn-sm"
                                    onClick={() => {
                                      setVoidTarget(p);
                                      setVoidReason("");
                                    }}
                                    title="Soft-void manual payment (preserves audit trail)"
                                  >
                                    <Ban size={12} /> Void
                                  </button>
                                ) : (
                                  <span class="text-muted" style={{ fontSize: 11 }}>—</span>
                                )}
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {incompleteAttempts.length > 0 && (
                <div class="payment-attempts-drawer no-print">
                  <button
                    type="button"
                    class="payment-attempts-toggle"
                    onClick={() => setAttemptsOpen((v) => !v)}
                    aria-expanded={attemptsOpen}
                  >
                    <span class="payment-attempts-toggle-left">
                      <span>Incomplete Attempts ({incompleteAttempts.length})</span>
                      {incompleteSubtitle && (
                        <span class="payment-attempts-subtitle">{incompleteSubtitle}</span>
                      )}
                      {hasFlaggedAttempts && (
                        <span
                          class="pay-admin-review-tag pay-drawer-review-alert"
                          title="One or more payment attempts require Admin review"
                        >
                          <AlertTriangle size={11} /> Admin Review
                        </span>
                      )}
                    </span>
                    {attemptsOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                  </button>

                  {attemptsOpen && (
                    <div class="payment-attempts-body">
                      <div
                        class="pay-filter-pills pay-filter-pills-sub"
                        role="tablist"
                        aria-label="Filter incomplete attempts"
                        style={{ marginBottom: 10 }}
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={attemptsFilter === "all"}
                          class={`pay-filter-pill${attemptsFilter === "all" ? " is-active" : ""}`}
                          onClick={() => setAttemptsFilter("all")}
                        >
                          All <span class="pay-filter-count">{incompleteAttempts.length}</span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={attemptsFilter === "cancelled"}
                          class={`pay-filter-pill${attemptsFilter === "cancelled" ? " is-active" : ""}`}
                          onClick={() => setAttemptsFilter("cancelled")}
                        >
                          Cancelled <span class="pay-filter-count">{cancelledAttempts.length}</span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={attemptsFilter === "expired"}
                          class={`pay-filter-pill${attemptsFilter === "expired" ? " is-active" : ""}`}
                          onClick={() => setAttemptsFilter("expired")}
                        >
                          Expired <span class="pay-filter-count">{expiredAttempts.length}</span>
                        </button>
                      </div>

                      {visibleIncompleteAttempts.length === 0 ? (
                        <div class="pay-filter-empty">
                          {attemptsFilter === "cancelled"
                            ? "No cancelled attempts."
                            : "No expired or failed attempts."}
                        </div>
                      ) : (
                        <div class="table-scroll">
                          <table class="table">
                            <thead>
                              <tr>
                                <th>Date</th>
                                <th>Method</th>
                                <th>Status</th>
                                <th>Invoice / Reference</th>
                                <th class="text-right">Amount</th>
                              </tr>
                            </thead>
                            <tbody>
                              {visibleIncompleteAttempts.map((p) => {
                                const cls = classifyPaymentRecord(p);
                                const rawStatus = String(p.status || "expired").toLowerCase();
                                const statusClass =
                                  cls.bucket === "cancelled" ? "cancelled" : rawStatus;
                                const allocatedDollars =
                                  p.allocated_amount_cents != null
                                    ? p.allocated_amount_cents / 100
                                    : Number(p.amount || 0);
                                const totalPaymentDollars =
                                  p.amount_cents != null ? p.amount_cents / 100 : allocatedDollars;
                                const isSplitMulti = Array.isArray(p.allocations) && p.allocations.length > 1;
                                const needsReview = Boolean(p.needs_admin_review);
                                const displayDate = formatLocalDateTime(
                                  p.collected_at || p.created_at || p.paid_date,
                                );

                                return (
                                  <tr key={p.id} class="table-row payment-row-muted">
                                    <td class="tabular-nums" style={{ whiteSpace: "nowrap" }}>
                                      {displayDate}
                                    </td>
                                    <td>
                                      <span>{formatPaymentMethodLabel(p.method)}</span>
                                      {isSplitMulti && (
                                        <div class="text-muted" style={{ fontSize: 11, marginTop: 2 }}>
                                          Multi-invoice ({formatCurrency(totalPaymentDollars, cur)} total)
                                        </div>
                                      )}
                                    </td>
                                    <td>
                                      <span class={`pay-status-pill pay-status-${statusClass}`}>
                                        {formatClassifiedStatusLabel(p)}
                                      </span>
                                      {needsReview && (
                                        <div class="pay-admin-review-tag">
                                          <AlertTriangle size={11} /> Admin Review
                                        </div>
                                      )}
                                    </td>
                                    <td class="text-muted">
                                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                                        {isSplitMulti && p.allocations ? (
                                          <span class="pay-invoice-badge tabular-nums">
                                            {p.allocations
                                              .map(
                                                (a) =>
                                                  `${a.invoice_identifier || "Invoice"} (${formatCents(a.amount_cents, cur)})`,
                                              )
                                              .join(" + ")}
                                          </span>
                                        ) : p.invoice_id ? (
                                          <span class="pay-invoice-badge tabular-nums">{invoice.identifier}</span>
                                        ) : (
                                          <span class="pay-unassigned-tag">Unassigned / Multi-invoice</span>
                                        )}
                                        {[p.reference, p.notes, p.void_reason].filter(Boolean).length > 0 && (
                                          <span>{[p.reference, p.notes, p.void_reason].filter(Boolean).join(" · ")}</span>
                                        )}
                                      </div>
                                      {needsReview && (p.unallocated_excess_cents || 0) > 0 && (
                                        <div style={{ fontSize: 11, color: "var(--warning)", marginTop: 2 }}>
                                          Unallocated excess: {formatCents(p.unallocated_excess_cents || 0, cur)}
                                        </div>
                                      )}
                                    </td>
                                    <td class="text-right text-bold tabular-nums">
                                      {formatCurrency(allocatedDollars, cur)}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {invoice.notes && (
            <div class="detail-section">
              <h3>Notes</h3>
              <p class="notes-text">{invoice.notes}</p>
            </div>
          )}

          {(workspace.terms_invoice_warranty || workspace.terms_diagnostic_fee) && (
            <div class="doc-print-only" style={{ marginTop: 18, paddingTop: 10, borderTop: "1px solid #cbd5e1", fontSize: 11, color: "#475569", lineHeight: 1.45 }}>
              {workspace.terms_invoice_warranty && (
                <p style={{ margin: "0 0 6px" }}><strong>Warranty &amp; Late-Fee Terms:</strong> {workspace.terms_invoice_warranty}</p>
              )}
              {workspace.terms_diagnostic_fee && (
                <p style={{ margin: 0 }}><strong>Diagnostic Fee Disclosure:</strong> {workspace.terms_diagnostic_fee}</p>
              )}
            </div>
          )}
        </div>

        <div class="detail-sidebar no-print">
          <div class="sidebar-section">
            <h4>{isPayerInvoice ? "Payer A/R Status" : "Ledger Status"}</h4>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div>
                {isPayerInvoice && invoice.status === "sent" ? (
                  <span class="inline-flex items-center rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-xs font-semibold text-blue-700 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300">
                    Claim Submitted
                  </span>
                ) : (
                  <StatusBadge status={invoice.status} />
                )}
              </div>
              <p class="text-muted" style={{ fontSize: 12, margin: 0, lineHeight: 1.5 }}>
                {isPayerInvoice
                  ? isDraft
                    ? "Internal Warranty Payer A/R draft. Mark Claim Submitted to post to A/R aging and Bigcapital without emailing the payer or homeowner."
                    : "Internal Warranty Payer A/R record. Never exposed in Customer Portal or Stripe checkout. Record ACH or Check settlement when paid."
                  : `Status is driven automatically by invoice issuance and recorded payments.${
                      isDraft
                        ? " Issue this invoice to make it payable and visible in the Customer Portal."
                        : " Collect a payment, apply a customer credit, or reopen ($0 paid) to adjust."
                    }`}
              </p>
              {isPayerInvoice && invoice.job_id && (
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => navigate(`/jobs/${invoice.job_id}`)}
                >
                  <ExternalLink size={13} /> Open Linked Job
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Unified CollectPaymentModal (for Job-linked customer invoices ONLY — never shown for Payer A/R) */}
      {!isPayerInvoice && invoice.job_id && ticketPayCtx && (
        <CollectPaymentModal
          open={showCollectModal}
          ticketId={invoice.job_id}
          jobIdentifier={invoice.job_identifier || invoice.identifier}
          customerId={invoice.customer_id}
          customerName={ticketPayCtx.customer_name}
          customerEmail={ticketPayCtx.customer_email}
          currencySymbol={cur}
          invoiceTotalCents={ticketPayCtx.invoice_total_cents}
          amountPaidCents={ticketPayCtx.amount_paid_cents}
          balanceDueCents={ticketPayCtx.balance_due_cents}
          invoices={ticketPayCtx.invoices}
          initialInvoiceId={invoice.id}
          stripeConfigured={ticketPayCtx.stripe_configured}
          stripeCardEnabled={ticketPayCtx.stripe_card_enabled}
          canExternalPayment={canManagePayments}
          customerCreditsRemainingCents={ticketPayCtx.customer_credits_remaining_cents}
          isDemo={ticketPayCtx.is_demo}
          isOffline={typeof navigator !== "undefined" && !navigator.onLine}
          onClose={() => setShowCollectModal(false)}
          onPaymentRecorded={async () => {
            await selectInvoice(invoice.id);
            if (invoice.job_id) await loadTicketPaymentContext(invoice.job_id);
          }}
        />
      )}

      {/* Standalone / Payer ACH & Check Settlement Modal */}
      <PortalModal
        open={showStandalonePayModal}
        title={
          isPayerInvoice
            ? `Record Payer Settlement — ${invoice.identifier}`
            : `Collect Payment — ${invoice.identifier}`
        }
        size="sm"
        onClose={() => setShowStandalonePayModal(false)}
      >
        <form onSubmit={handleStandalonePaymentSubmit} class="form-stack">
          <div class="form-field">
            <label>Amount ({cur})</label>
            <input
              type="number"
              step="0.01"
              min="0.01"
              class="input tabular-nums"
              value={payAmount}
              onInput={(e) => setPayAmount((e.target as HTMLInputElement).value)}
              required
            />
          </div>
          <div class="form-field">
            <label>Method</label>
            <select
              class="input"
              value={payMethod}
              onChange={(e) => setPayMethod((e.target as HTMLSelectElement).value as PaymentMethod)}
            >
              {(isPayerInvoice ? PAYER_SETTLEMENT_METHODS : STANDALONE_PAYMENT_METHODS).map((m) => (
                <option key={m.value} value={m.value}>{m.label}</option>
              ))}
            </select>
          </div>
          <div class="form-field">
            <label>Paid Date</label>
            <input
              type="date"
              class="input"
              value={payDate}
              onInput={(e) => setPayDate((e.target as HTMLInputElement).value)}
            />
          </div>
          <div class="form-field">
            <label>Reference / Check #</label>
            <input
              type="text"
              class="input"
              placeholder="e.g., Check #1042"
              value={payReference}
              onInput={(e) => setPayReference((e.target as HTMLInputElement).value)}
            />
          </div>
          <div class="form-field">
            <label>Notes</label>
            <input
              type="text"
              class="input"
              placeholder="Optional payment memo"
              value={payNotes}
              onInput={(e) => setPayNotes((e.target as HTMLInputElement).value)}
            />
          </div>
          <div class="modal-actions">
            <button type="button" class="btn" onClick={() => setShowStandalonePayModal(false)}>
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={submittingPay}>
              {submittingPay ? "Recording..." : "Record Payment"}
            </button>
          </div>
        </form>
      </PortalModal>

      {/* Soft-Void Manual Payment Confirmation Modal */}
      <PortalModal
        open={Boolean(voidTarget)}
        title="Void Manual Payment"
        size="sm"
        onClose={() => {
          if (!voiding) setVoidTarget(null);
        }}
      >
        {voidTarget && (
          <form onSubmit={handleConfirmVoidManualPayment} class="form-stack">
            <p class="text-muted" style={{ margin: 0, fontSize: 13 }}>
              Void {formatPaymentMethodLabel(voidTarget.method)} payment of{" "}
              <strong>
                {formatCurrency(
                  voidTarget.amount_cents != null
                    ? voidTarget.amount_cents / 100
                    : Number(voidTarget.amount || 0),
                  cur,
                )}
              </strong>
              ? The payment will remain in the audit log as Voided and affected invoice balances
              will recalculate automatically.
            </p>
            <div class="form-field">
              <label>Void Reason (required)</label>
              <input
                type="text"
                class="input"
                placeholder="e.g., Entered wrong check number, duplicate cash entry"
                value={voidReason}
                onInput={(e) => setVoidReason((e.target as HTMLInputElement).value)}
                required
              />
            </div>
            <div class="modal-actions">
              <button
                type="button"
                class="btn"
                disabled={voiding}
                onClick={() => setVoidTarget(null)}
              >
                Cancel
              </button>
              <button
                type="submit"
                class="btn btn-danger"
                disabled={voiding || voidReason.trim().length < 3}
              >
                {voiding ? "Voiding..." : "Void Payment"}
              </button>
            </div>
          </form>
        )}
      </PortalModal>
    </div>
  );
}
