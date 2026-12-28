import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  AlertTriangle,
  Ban,
  ChevronDown,
  ChevronUp,
  CreditCard,
  FileEdit,
  Loader2,
  Mail,
  RefreshCw,
  Trash2,
  XCircle,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import {
  listPendingTicketPayments,
  OFFLINE_OUTBOX_EVENT,
  type PendingOfflineTicketPayment,
} from "../lib/offline-outbox";
import { PortalModal } from "./portal-modal";
import { DraftDeleteDialog } from "./draft-delete-dialog";
import {
  CollectPaymentModal,
  type TicketInvoiceSummary,
  type TicketPaymentRecord,
} from "./collect-payment-modal";
import {
  classifyPaymentRecord,
  formatCents,
  formatClassifiedStatusLabel,
  formatLocalDateTime,
  formatPaymentMethodLabel,
  formatPaymentStatusLabel,
  isManualVoidableMethod,
  isStripeMethod,
} from "../utils/billing-format";

export interface DraftInvoiceSummary {
  id: string;
  identifier: string;
  status: string;
  subtotal_cents: number;
  tax_cents: number;
  total_cents: number;
  created_at: string;
}

export interface TicketBillingSummary {
  invoices: TicketInvoiceSummary[];
  draft_invoices: DraftInvoiceSummary[];
  balance_due_cents: number;
  payment_status: "unpaid" | "partial" | "paid";
}

interface TicketPaymentsApiResponse {
  ticket_id: string;
  customer_id?: string | null;
  invoice_id: string | null;
  invoice_identifier: string | null;
  invoice_total_cents: number;
  amount_paid_cents: number;
  balance_due_cents: number;
  payment_status: "unpaid" | "partial" | "paid";
  invoices?: TicketInvoiceSummary[];
  draft_invoices?: DraftInvoiceSummary[];
  unassigned_payments?: TicketPaymentRecord[];
  is_demo: boolean;
  job_identifier: string;
  customer_name: string;
  customer_email: string;
  currency_symbol: string;
  stripe_configured: boolean;
  stripe_card_enabled: boolean;
  can_collect: boolean;
  can_void: boolean;
  can_external_payment?: boolean;
  is_admin?: boolean;
  customer_credits_remaining_cents?: number;
  payments: TicketPaymentRecord[];
}

function formatMoney(cents: number, symbol = "$"): string {
  return formatCents(Math.max(0, cents), symbol);
}

type SettledFilter = "paid" | "refunded_voided" | "all";
type IncompleteFilter = "all" | "cancelled" | "expired";

export function TicketPaymentSection({
  ticketId,
  jobIdentifier = "",
  jobPrice = 0,
  customerName = "",
  customerEmail = "",
  compact = false,
  refreshTrigger = 0,
  openCollectForInvoiceId = null,
  onConsumeOpenCollect,
  onSummaryLoaded,
  onPaymentsChanged,
  onReviewDraft,
}: {
  ticketId: string;
  jobIdentifier?: string;
  jobPrice?: number;
  customerName?: string;
  customerEmail?: string;
  compact?: boolean;
  refreshTrigger?: number;
  openCollectForInvoiceId?: string | null;
  onConsumeOpenCollect?: () => void;
  onSummaryLoaded?: (summary: TicketBillingSummary) => void;
  onPaymentsChanged?: () => void;
  onReviewDraft?: (invoiceId: string) => void;
}) {
  const { navigate, authStatus } = useApp();
  const { isOffline } = useConnectivity();
  const [data, setData] = useState<TicketPaymentsApiResponse | null>(null);
  const [pendingOffline, setPendingOffline] = useState<PendingOfflineTicketPayment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [paymentsFilter, setPaymentsFilter] = useState<SettledFilter>("paid");
  const [attemptsOpen, setAttemptsOpen] = useState(false);
  const [attemptsFilter, setAttemptsFilter] = useState<IncompleteFilter>("all");
  const [showCollectModal, setShowCollectModal] = useState(false);
  const [collectTargetInvoiceId, setCollectTargetInvoiceId] = useState<string | null>(null);
  const [previewPhotoUrl, setPreviewPhotoUrl] = useState<string | null>(null);
  const [voidTarget, setVoidTarget] = useState<TicketPaymentRecord | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [voidBusy, setVoidBusy] = useState(false);
  const [voidError, setVoidError] = useState<string | null>(null);
  const [receiptBusyId, setReceiptBusyId] = useState<string | null>(null);
  const [stripeActionBusyId, setStripeActionBusyId] = useState<string | null>(null);
  const [receiptToast, setReceiptToast] = useState<string | null>(null);
  const [assignTargets, setAssignTargets] = useState<Record<string, string>>({});
  const [assignBusyId, setAssignBusyId] = useState<string | null>(null);
  const [deleteDraftTarget, setDeleteDraftTarget] = useState<DraftInvoiceSummary | null>(null);

  const perms = authStatus.user?.effectivePermissions;
  const isSystemAdmin = Boolean(authStatus.user?.isSystemAdmin || authStatus.user?.role === "admin");
  const canDeleteDraft =
    !authStatus.rbacEnabled || isSystemAdmin || Boolean(perms?.["action.jobs.delete"]);

  const loadPayments = useCallback(async () => {
    if (!ticketId) return;
    setError(null);
    const queued = await listPendingTicketPayments(ticketId).catch(() => [] as PendingOfflineTicketPayment[]);
    setPendingOffline(queued);
    try {
      const res = await api<TicketPaymentsApiResponse>(
        "GET",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments`,
      );
      setData(res);
      onSummaryLoaded?.({
        invoices: res.invoices || [],
        draft_invoices: res.draft_invoices || [],
        balance_due_cents: res.balance_due_cents ?? 0,
        payment_status: res.payment_status || "unpaid",
      });
    } catch (err) {
      if (!isOffline) {
        setError((err as Error).message || "Unable to load payments.");
      }
    } finally {
      setLoading(false);
    }
  }, [ticketId, isOffline, onSummaryLoaded]);

  useEffect(() => {
    setLoading(true);
    void loadPayments();
  }, [loadPayments, refreshTrigger]);

  useEffect(() => {
    if (!openCollectForInvoiceId) return;
    setCollectTargetInvoiceId(
      openCollectForInvoiceId === "__any__" ? null : openCollectForInvoiceId,
    );
    setShowCollectModal(true);
    onConsumeOpenCollect?.();
  }, [openCollectForInvoiceId, onConsumeOpenCollect]);

  useEffect(() => {
    const onOutboxChange = () => {
      void loadPayments();
    };
    window.addEventListener(OFFLINE_OUTBOX_EVENT, onOutboxChange);
    return () => window.removeEventListener(OFFLINE_OUTBOX_EVENT, onOutboxChange);
  }, [loadPayments]);

  const sym = data?.currency_symbol || "$";

  const unsyncedOffline = useMemo(() => {
    const serverRows = data?.payments || [];
    const serverIdempKeys = new Set(
      serverRows
        .map((r) => (r as TicketPaymentRecord & { idempotency_key?: string | null }).idempotency_key)
        .filter(Boolean),
    );
    return pendingOffline.filter((p) => !serverIdempKeys.has(p.idempotencyKey));
  }, [data?.payments, pendingOffline]);

  const pendingOfflineCents = useMemo(
    () => unsyncedOffline.reduce((sum, p) => sum + Math.max(0, p.amount_cents), 0),
    [unsyncedOffline],
  );

  // Per-invoice effective summaries incorporating locally queued offline payments (single & multi-invoice)
  const effectiveInvoices = useMemo<TicketInvoiceSummary[]>(() => {
    const baseInvoices = data?.invoices || [];
    if (baseInvoices.length === 0) return [];
    const queuedByInvoice = new Map<string, number>();
    let unassignedQueuedCents = 0;
    for (const p of unsyncedOffline) {
      if (Array.isArray(p.allocations) && p.allocations.length > 0) {
        for (const a of p.allocations) {
          if (a.invoice_id && baseInvoices.some((inv) => inv.id === a.invoice_id)) {
            queuedByInvoice.set(
              a.invoice_id,
              (queuedByInvoice.get(a.invoice_id) || 0) + Math.max(0, a.amount_cents),
            );
          }
        }
      } else {
        const amt = Math.max(0, p.amount_cents);
        if (p.invoice_id && baseInvoices.some((inv) => inv.id === p.invoice_id)) {
          queuedByInvoice.set(p.invoice_id, (queuedByInvoice.get(p.invoice_id) || 0) + amt);
        } else {
          unassignedQueuedCents += amt;
        }
      }
    }
    const defaultUnpaidId = baseInvoices.find((inv) => inv.balance_due_cents > 0)?.id ?? null;
    if (unassignedQueuedCents > 0 && defaultUnpaidId) {
      queuedByInvoice.set(
        defaultUnpaidId,
        (queuedByInvoice.get(defaultUnpaidId) || 0) + unassignedQueuedCents,
      );
    }
    return baseInvoices.map((inv) => {
      const extraPaid = queuedByInvoice.get(inv.id) || 0;
      const paid = inv.amount_paid_cents + extraPaid;
      const bal = Math.max(0, inv.total_cents - paid);
      const payStatus: "unpaid" | "partial" | "paid" =
        bal === 0 && inv.total_cents > 0 ? "paid" : paid > 0 ? "partial" : "unpaid";
      return {
        ...inv,
        amount_paid_cents: paid,
        balance_due_cents: bal,
        payment_status: payStatus,
      };
    });
  }, [data?.invoices, unsyncedOffline]);

  const draftInvoices = data?.draft_invoices || [];
  const unassignedPayments = data?.unassigned_payments || [];
  const hasDraftOnly = effectiveInvoices.length === 0 && draftInvoices.length > 0;

  const invoiceTotalCents = useMemo(() => {
    if (effectiveInvoices.length > 0) {
      return effectiveInvoices.reduce((sum, inv) => sum + inv.total_cents, 0);
    }
    if (hasDraftOnly) return 0;
    return data?.invoice_total_cents ?? Math.max(0, Math.round(Number(jobPrice || 0) * 100));
  }, [effectiveInvoices, hasDraftOnly, data?.invoice_total_cents, jobPrice]);

  const effectivePaidCents = useMemo(() => {
    if (effectiveInvoices.length > 0) {
      return effectiveInvoices.reduce((sum, inv) => sum + inv.amount_paid_cents, 0);
    }
    return (data?.amount_paid_cents ?? 0) + pendingOfflineCents;
  }, [effectiveInvoices, data?.amount_paid_cents, pendingOfflineCents]);

  const effectiveBalanceCents = useMemo(() => {
    if (effectiveInvoices.length > 0) {
      return effectiveInvoices.reduce((sum, inv) => sum + inv.balance_due_cents, 0);
    }
    return Math.max(0, invoiceTotalCents - effectivePaidCents);
  }, [effectiveInvoices, invoiceTotalCents, effectivePaidCents]);

  const effectiveStatus: "unpaid" | "partial" | "paid" = useMemo(() => {
    if (effectiveBalanceCents === 0 && invoiceTotalCents > 0) return "paid";
    if (effectivePaidCents > 0) return "partial";
    return data?.payment_status || "unpaid";
  }, [effectivePaidCents, effectiveBalanceCents, invoiceTotalCents, data?.payment_status]);

  const orderedBreakdownInvoices = useMemo(() => {
    const unpaid = effectiveInvoices.filter((inv) => inv.balance_due_cents > 0);
    const paid = effectiveInvoices.filter((inv) => inv.balance_due_cents <= 0);
    return [...unpaid, ...paid];
  }, [effectiveInvoices]);

  const invoiceIdentifierMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const inv of effectiveInvoices) {
      map.set(inv.id, inv.identifier);
    }
    return map;
  }, [effectiveInvoices]);

  const combinedHistory = useMemo<TicketPaymentRecord[]>(() => {
    const serverRows = data?.payments || [];
    const localRows: TicketPaymentRecord[] = unsyncedOffline.map((p) => {
      const invId = p.invoice_id ?? data?.invoice_id ?? null;
      return {
        id: `pending-${p.mutationId}`,
        ticket_id: p.ticket_id,
        invoice_id: invId,
        invoice_identifier: invId ? invoiceIdentifierMap.get(invId) ?? null : null,
        allocation_mode: p.allocation_mode,
        allocations: p.allocations?.map((a) => ({
          invoice_id: a.invoice_id,
          invoice_identifier: invoiceIdentifierMap.get(a.invoice_id) ?? null,
          amount_cents: a.amount_cents,
        })),
        method: p.method,
        amount_cents: p.amount_cents,
        tendered_cents: p.tendered_cents,
        change_due_cents: p.change_due_cents,
        status: "pending_sync",
        check_number: p.check_number,
        check_photo_url: p.check_photo_url,
        collected_by_name: "Queued on this device",
        collected_at: new Date(p.createdAt).toISOString(),
        notes: p.notes,
        is_demo: data?.is_demo ? 1 : 0,
      };
    });
    return [...localRows, ...serverRows];
  }, [data, unsyncedOffline, invoiceIdentifierMap]);

  const {
    activePending,
    paidPayments,
    refundedVoidedPayments,
    settledPayments,
    cancelledAttempts,
    expiredAttempts,
    incompleteAttempts,
    hasFlaggedAttempts,
  } = useMemo(() => {
    const pending: TicketPaymentRecord[] = [];
    const paid: TicketPaymentRecord[] = [];
    const refundedVoided: TicketPaymentRecord[] = [];
    const cancelled: TicketPaymentRecord[] = [];
    const expired: TicketPaymentRecord[] = [];
    let flagged = false;

    for (const p of combinedHistory) {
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
      activePending: pending,
      paidPayments: paid,
      refundedVoidedPayments: refundedVoided,
      settledPayments: [...paid, ...refundedVoided],
      cancelledAttempts: cancelled,
      expiredAttempts: expired,
      incompleteAttempts: [...cancelled, ...expired],
      hasFlaggedAttempts: flagged,
    };
  }, [combinedHistory]);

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

  const renderInvoiceLinkMeta = (p: TicketPaymentRecord, showUnassignedFallback: boolean) => {
    const isSplitMulti = Array.isArray(p.allocations) && p.allocations.length > 1;
    if (isSplitMulti && p.allocations) {
      return (
        <>
          <span class="pay-invoice-badge tabular-nums">
            {p.allocations
              .map(
                (a) =>
                  `${a.invoice_identifier || invoiceIdentifierMap.get(a.invoice_id) || "Invoice"} ${formatMoney(a.amount_cents, sym)}`,
              )
              .join(" + ")}
          </span>
          <span aria-hidden="true">·</span>
        </>
      );
    }
    const singleInvId =
      p.invoice_identifier ||
      (p.invoice_id ? invoiceIdentifierMap.get(p.invoice_id) : null) ||
      null;
    if (singleInvId) {
      return (
        <>
          <span class="pay-invoice-badge tabular-nums">{singleInvId}</span>
          <span aria-hidden="true">·</span>
        </>
      );
    }
    if (showUnassignedFallback) {
      return (
        <>
          <span class="pay-unassigned-tag">Unassigned / Multi-invoice</span>
          <span aria-hidden="true">·</span>
        </>
      );
    }
    return null;
  };

  const canCollect = data ? data.can_collect : true;
  const canVoid = Boolean(data?.can_void && !isOffline);
  const hasCollectibleBalance =
    effectiveBalanceCents > 0 || effectiveInvoices.some((inv) => inv.balance_due_cents > 0);

  const showToast = (msg: string) => {
    setReceiptToast(msg);
    window.setTimeout(() => setReceiptToast(null), 5000);
  };

  const handleConfirmVoid = async () => {
    if (!voidTarget || voidBusy) return;
    const reason = voidReason.trim();
    if (reason.length < 2) {
      setVoidError("Please enter a reason for voiding this payment.");
      return;
    }
    setVoidBusy(true);
    setVoidError(null);
    try {
      await api(
        "POST",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(voidTarget.id)}/void`,
        { void_reason: reason },
      );
      setVoidTarget(null);
      setVoidReason("");
      await loadPayments();
      onPaymentsChanged?.();
    } catch (err) {
      setVoidError((err as Error).message || "Unable to void payment.");
    } finally {
      setVoidBusy(false);
    }
  };

  const handleCheckPendingStripe = async (paymentId: string) => {
    if (stripeActionBusyId) return;
    setStripeActionBusyId(paymentId);
    setError(null);
    try {
      const res = await api<{
        payment?: TicketPaymentRecord;
        status?: string;
        settled?: boolean;
        message?: string;
      }>(
        "GET",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(paymentId)}/status`,
      );
      await loadPayments();
      onPaymentsChanged?.();
      const st = res.payment?.status || res.status;
      if (res.settled || st === "succeeded") {
        showToast("Stripe confirmed payment succeeded — balances updated.");
      } else if (st === "expired") {
        showToast("Pending Stripe payment attempt expired.");
      } else {
        showToast(res.message || `Latest Stripe status: ${formatPaymentStatusLabel(st)}.`);
      }
    } catch (err) {
      setError((err as Error).message || "Unable to check Stripe payment status.");
    } finally {
      setStripeActionBusyId(null);
    }
  };

  const handleCancelPendingStripe = async (paymentId: string) => {
    if (stripeActionBusyId) return;
    setStripeActionBusyId(paymentId);
    setError(null);
    try {
      const res = await api<{
        ok?: boolean;
        status?: string;
        settled_instead_of_cancelled?: boolean;
        message?: string;
      }>(
        "POST",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(paymentId)}/cancel`,
        {},
      );
      await loadPayments();
      onPaymentsChanged?.();
      if (res.settled_instead_of_cancelled) {
        showToast(
          res.message ||
            "Stripe already settled this payment — recorded as Paid instead of canceling.",
        );
      } else {
        showToast(res.message || "Pending Stripe attempt canceled.");
      }
    } catch (err) {
      setError((err as Error).message || "Unable to cancel pending Stripe attempt.");
    } finally {
      setStripeActionBusyId(null);
    }
  };

  const handleSendRowReceipt = async (paymentId: string) => {
    if (receiptBusyId) return;
    setReceiptBusyId(paymentId);
    setReceiptToast(null);
    setError(null);
    try {
      const res = await api<{ message: string }>(
        "POST",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(paymentId)}/receipt`,
        {},
      );
      showToast(res.message || "Receipt sent.");
    } catch (err) {
      setError((err as Error).message || "Unable to send receipt.");
    } finally {
      setReceiptBusyId(null);
    }
  };

  const handleAssignUnassignedPayment = async (paymentId: string) => {
    const targetInvId = assignTargets[paymentId] || effectiveInvoices[0]?.id;
    if (!targetInvId || assignBusyId) return;
    setAssignBusyId(paymentId);
    setError(null);
    try {
      await api(
        "POST",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(paymentId)}/assign-invoice`,
        { invoice_id: targetInvId },
      );
      await loadPayments();
      onPaymentsChanged?.();
    } catch (err) {
      setError((err as Error).message || "Failed to assign payment.");
    } finally {
      setAssignBusyId(null);
    }
  };

  const statusText =
    effectiveStatus === "paid" ? "Paid" : effectiveStatus === "partial" ? "Partial" : "Unpaid";

  return (
    <section class={`ticket-pay-card${compact ? " is-compact" : ""}`} aria-label="Ticket Payments">
      <div class="ticket-pay-header">
        <div class="ticket-pay-title-block">
          <div class="ticket-pay-heading-row">
            <h3>Payments</h3>
            <span class={`ticket-pay-status is-${effectiveStatus}`}>{statusText}</span>
            {data?.is_demo && <span class="ticket-pay-meta-sep">· Demo</span>}
            {effectiveInvoices.length > 1 ? (
              <span class="ticket-pay-meta-sep">· {effectiveInvoices.length} invoices</span>
            ) : effectiveInvoices.length === 1 ? (
              <span class="ticket-pay-meta-sep">· {effectiveInvoices[0].identifier}</span>
            ) : (
              data?.invoice_identifier && (
                <span class="ticket-pay-meta-sep">· {data.invoice_identifier}</span>
              )
            )}
          </div>
          {pendingOfflineCents > 0 && (
            <div class="ticket-pay-pending-hint">
              {formatMoney(pendingOfflineCents, sym)} pending sync
            </div>
          )}
        </div>

        {canCollect && hasCollectibleBalance && (
          <button
            type="button"
            class="btn btn-primary btn-sm ticket-pay-cta"
            onClick={() => {
              setCollectTargetInvoiceId(null);
              setShowCollectModal(true);
            }}
          >
            <CreditCard size={15} />
            <span>Collect Payment</span>
          </button>
        )}
      </div>

      {loading && !data ? (
        <div class="ticket-pay-loading">
          <Loader2 size={15} class="spin" />
          <span>Loading payment summary…</span>
        </div>
      ) : (
        <>
          <div class="ticket-pay-metrics">
            <div class="ticket-pay-metric">
              <span class="ticket-pay-metric-label">Total</span>
              <strong class="ticket-pay-metric-val tabular-nums">
                {formatMoney(invoiceTotalCents, sym)}
              </strong>
            </div>
            <div class="ticket-pay-metric">
              <span class="ticket-pay-metric-label">Paid</span>
              <strong class="ticket-pay-metric-val tabular-nums">
                {formatMoney(effectivePaidCents, sym)}
              </strong>
            </div>
            <div class="ticket-pay-metric">
              <span class="ticket-pay-metric-label">Balance Due</span>
              <strong
                class={`ticket-pay-metric-val tabular-nums${effectiveBalanceCents > 0 ? " is-due" : " is-paid"}`}
              >
                {formatMoney(effectiveBalanceCents, sym)}
              </strong>
            </div>
          </div>

          {orderedBreakdownInvoices.length > 1 && (
            <div class="ticket-pay-invoices" aria-label="Invoices on this ticket">
              {orderedBreakdownInvoices.map((inv) => {
                const isPaid = inv.balance_due_cents <= 0;
                const isPartial = !isPaid && inv.amount_paid_cents > 0;
                return (
                  <div key={inv.id} class="ticket-pay-invoice-row">
                    <div class="ticket-pay-invoice-info">
                      <span class="ticket-pay-invoice-id tabular-nums">{inv.identifier}</span>
                      <span
                        class={`ticket-pay-invoice-state tabular-nums${
                          isPaid ? " is-paid" : isPartial ? " is-partial" : " is-due"
                        }`}
                      >
                        {isPaid
                          ? `Paid ${formatMoney(inv.total_cents, sym)}`
                          : isPartial
                            ? `${formatMoney(inv.balance_due_cents, sym)} due of ${formatMoney(inv.total_cents, sym)}`
                            : `${formatMoney(inv.balance_due_cents, sym)} due`}
                      </span>
                    </div>
                    {canCollect && !isPaid && (
                      <button
                        type="button"
                        class="btn btn-sm ticket-pay-inv-collect"
                        onClick={() => {
                          setCollectTargetInvoiceId(inv.id);
                          setShowCollectModal(true);
                        }}
                      >
                        Collect
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {draftInvoices.length > 0 && (
            <div class="ticket-pay-drafts" aria-label="Draft invoices">
              {draftInvoices.map((d) => (
                <div key={d.id} class="ticket-pay-draft-row">
                  <div class="ticket-pay-draft-info">
                    <span class="ticket-pay-draft-tag">Draft</span>
                    <strong class="tabular-nums">{d.identifier}</strong>
                    <span class="text-muted tabular-nums">
                      {formatMoney(d.total_cents, sym)} (not yet due)
                    </span>
                  </div>
                  <div class="ticket-pay-draft-actions">
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => {
                        if (onReviewDraft) {
                          onReviewDraft(d.id);
                        } else {
                          navigate(`/invoices/${encodeURIComponent(d.id)}`);
                        }
                      }}
                    >
                      <FileEdit size={13} /> Review &amp; Issue
                    </button>
                    {canDeleteDraft && !isOffline && (
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        onClick={() => setDeleteDraftTarget(d)}
                        title={`Delete Draft ${d.identifier}`}
                      >
                        <Trash2 size={13} /> Delete Draft
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {data?.is_admin && unassignedPayments.length > 0 && effectiveInvoices.length > 0 && (
            <div class="ticket-pay-unassigned-banner" role="alert">
              <div class="ticket-pay-unassigned-head">
                <AlertTriangle size={15} />
                <span>
                  {unassignedPayments.length} legacy payment{unassignedPayments.length > 1 ? "s are" : " is"} not linked to an invoice and excluded from invoice balances.
                </span>
              </div>
              <div class="ticket-pay-unassigned-list">
                {unassignedPayments.map((up) => (
                  <div key={up.id} class="ticket-pay-unassigned-item">
                    <span class="tabular-nums">
                      <strong>{formatMoney(up.amount_cents, sym)}</strong> · {formatPaymentMethodLabel(up.method)} ·{" "}
                      {formatLocalDateTime(up.collected_at)}
                    </span>
                    <div class="ticket-pay-unassigned-ctrl">
                      <select
                        value={assignTargets[up.id] || effectiveInvoices[0]?.id || ""}
                        onChange={(e) =>
                          setAssignTargets((prev) => ({
                            ...prev,
                            [up.id]: (e.target as HTMLSelectElement).value,
                          }))
                        }
                      >
                        {effectiveInvoices.map((inv) => (
                          <option key={inv.id} value={inv.id}>
                            {inv.identifier} ({formatMoney(inv.total_cents, sym)})
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={assignBusyId === up.id}
                        onClick={() => void handleAssignUnassignedPayment(up.id)}
                      >
                        {assignBusyId === up.id ? "Assigning…" : "Assign"}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {error && <div class="pay-inline-error" role="alert">{error}</div>}
          {receiptToast && <div class="pay-inline-success">{receiptToast}</div>}

          {activePending.length > 0 && (
            <div class="pay-pending-strip" aria-label="Active Pending Payments">
              <div class="pay-pending-strip-head">
                <span class="pay-pending-strip-title">
                  Active Pending ({activePending.length})
                </span>
                <span class="pay-pending-strip-sub">
                  Awaiting confirmation or cancellation
                </span>
              </div>
              <div class="ticket-pay-list">
                {activePending.map((p) => {
                  const isPending = p.status === "pending";
                  const canManagePendingStripe = !isOffline && isPending && isStripeMethod(p.method);
                  const needsReview = Boolean(p.needs_admin_review);

                  return (
                    <div key={p.id} class="ticket-pay-row is-pending-pinned">
                      <div class="ticket-pay-row-main">
                        <div class="ticket-pay-row-top">
                          <strong class="ticket-pay-row-amt tabular-nums">
                            {formatMoney(p.amount_cents, sym)}
                          </strong>
                          <span class="ticket-pay-row-method">
                            {formatPaymentMethodLabel(p.method)}
                          </span>
                          <span class={`ticket-pay-row-state is-${p.status}`}>
                            {formatClassifiedStatusLabel(p)}
                          </span>
                          {needsReview && (
                            <span class="pay-admin-review-tag">
                              <AlertTriangle size={11} /> Admin Review
                            </span>
                          )}
                        </div>
                        <div class="ticket-pay-row-meta">
                          {renderInvoiceLinkMeta(p, true)}
                          <span>{p.collected_by_name}</span>
                          <span aria-hidden="true">·</span>
                          <span>{formatLocalDateTime(p.collected_at)}</span>
                        </div>
                        {p.notes && <div class="ticket-pay-row-note">{p.notes}</div>}
                      </div>

                      {canManagePendingStripe && (
                        <div class="ticket-pay-row-actions">
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={stripeActionBusyId === p.id}
                            onClick={() => void handleCheckPendingStripe(p.id)}
                            title="Poll Stripe for latest status"
                          >
                            <RefreshCw size={12} /> Check Status
                          </button>
                          <button
                            type="button"
                            class="btn btn-sm btn-danger"
                            disabled={stripeActionBusyId === p.id}
                            onClick={() => void handleCancelPendingStripe(p.id)}
                            title="Verify with Stripe and cancel if still pending"
                          >
                            <XCircle size={12} /> Cancel Attempt
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {settledPayments.length > 0 && (
            <div class="ticket-pay-history">
              <button
                type="button"
                class="ticket-pay-history-toggle"
                onClick={() => setHistoryOpen((v) => !v)}
                aria-expanded={historyOpen}
              >
                <span>Payments ({settledPayments.length})</span>
                {historyOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
              </button>

              {historyOpen && (
                <>
                  <div class="pay-filter-pills" role="tablist" aria-label="Filter settled payments">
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

                  {visibleSettledPayments.length === 0 ? (
                    <div class="pay-filter-empty">
                      {paymentsFilter === "paid"
                        ? "No paid transactions recorded yet."
                        : "No refunded or voided payments."}
                    </div>
                  ) : (
                    <div class="ticket-pay-list">
                      {visibleSettledPayments.map((p) => {
                        const isVoided = p.status === "voided";
                        const isRefunded = p.status === "refunded";
                        const isMuted = isVoided || isRefunded;
                        const canVoidRow =
                          canVoid &&
                          p.status === "succeeded" &&
                          isManualVoidableMethod(p.method);
                        const canEmailReceipt =
                          !isOffline &&
                          p.status === "succeeded" &&
                          Boolean(data?.customer_email || customerEmail);
                        const needsReview = Boolean(p.needs_admin_review);

                        return (
                          <div
                            key={p.id}
                            class={`ticket-pay-row${isMuted ? " is-voided" : ""}`}
                          >
                            <div class="ticket-pay-row-main">
                              <div class="ticket-pay-row-top">
                                <strong
                                  class={`ticket-pay-row-amt tabular-nums${isMuted ? " is-strike" : ""}`}
                                >
                                  {formatMoney(p.amount_cents, sym)}
                                </strong>
                                <span class="ticket-pay-row-method">
                                  {formatPaymentMethodLabel(p.method)}
                                  {p.check_number ? ` #${p.check_number}` : ""}
                                </span>
                                <span class={`ticket-pay-row-state is-${p.status}`}>
                                  {formatClassifiedStatusLabel(p)}
                                </span>
                                {needsReview && (
                                  <span class="pay-admin-review-tag">
                                    <AlertTriangle size={11} /> Admin Review
                                  </span>
                                )}
                              </div>
                              <div class="ticket-pay-row-meta">
                                {renderInvoiceLinkMeta(p, true)}
                                <span>{p.collected_by_name}</span>
                                <span aria-hidden="true">·</span>
                                <span>{formatLocalDateTime(p.collected_at)}</span>
                                {p.change_due_cents != null && p.change_due_cents > 0 && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span class="tabular-nums">
                                      Change {formatMoney(p.change_due_cents, sym)}
                                    </span>
                                  </>
                                )}
                              </div>
                              {p.notes && <div class="ticket-pay-row-note">{p.notes}</div>}
                              {needsReview && (p.unallocated_excess_cents || 0) > 0 && (
                                <div class="ticket-pay-void-note" style={{ color: "var(--warning)" }}>
                                  Excess unallocated: {formatMoney(p.unallocated_excess_cents || 0, sym)} (Admin review required)
                                </div>
                              )}
                              {isVoided && (
                                <div class="ticket-pay-void-note">
                                  Voided{p.voided_by_name ? ` by ${p.voided_by_name}` : ""}
                                  {p.void_reason ? ` — ${p.void_reason}` : ""}
                                </div>
                              )}
                            </div>

                            <div class="ticket-pay-row-actions">
                              {p.check_photo_url && (
                                <button
                                  type="button"
                                  class="ticket-pay-thumb-btn"
                                  onClick={() => setPreviewPhotoUrl(p.check_photo_url)}
                                  title="View check photo"
                                >
                                  <img
                                    src={p.check_photo_url}
                                    alt={`Check ${p.check_number || ""} photo`}
                                    class="ticket-pay-row-thumb"
                                  />
                                </button>
                              )}
                              {canEmailReceipt && (
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  disabled={receiptBusyId === p.id}
                                  onClick={() => void handleSendRowReceipt(p.id)}
                                  title="Email payment receipt"
                                >
                                  {receiptBusyId === p.id ? <Loader2 size={13} class="spin" /> : <Mail size={13} />}
                                </button>
                              )}
                              {canVoidRow && (
                                <button
                                  type="button"
                                  class="btn btn-sm btn-danger"
                                  onClick={() => {
                                    setVoidTarget(p);
                                    setVoidReason("");
                                    setVoidError(null);
                                  }}
                                >
                                  <Ban size={13} /> Void
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {incompleteAttempts.length > 0 && (
            <div class="payment-attempts-drawer">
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
                    <div class="ticket-pay-list">
                      {visibleIncompleteAttempts.map((p) => {
                        const cls = classifyPaymentRecord(p);
                        const statusClass =
                          cls.bucket === "cancelled" ? "cancelled" : p.status;
                        const needsReview = Boolean(p.needs_admin_review);

                        return (
                          <div key={p.id} class="ticket-pay-row is-voided">
                            <div class="ticket-pay-row-main">
                              <div class="ticket-pay-row-top">
                                <strong class="ticket-pay-row-amt tabular-nums is-strike">
                                  {formatMoney(p.amount_cents, sym)}
                                </strong>
                                <span class="ticket-pay-row-method">
                                  {formatPaymentMethodLabel(p.method)}
                                </span>
                                <span class={`ticket-pay-row-state is-${statusClass}`}>
                                  {formatClassifiedStatusLabel(p)}
                                </span>
                                {needsReview && (
                                  <span class="pay-admin-review-tag">
                                    <AlertTriangle size={11} /> Admin Review
                                  </span>
                                )}
                              </div>
                              <div class="ticket-pay-row-meta">
                                {renderInvoiceLinkMeta(p, true)}
                                <span>{p.collected_by_name}</span>
                                <span aria-hidden="true">·</span>
                                <span>{formatLocalDateTime(p.collected_at)}</span>
                              </div>
                              {p.notes && <div class="ticket-pay-row-note">{p.notes}</div>}
                              {p.void_reason && (
                                <div class="ticket-pay-void-note">{p.void_reason}</div>
                              )}
                              {needsReview && (p.unallocated_excess_cents || 0) > 0 && (
                                <div class="ticket-pay-void-note" style={{ color: "var(--warning)" }}>
                                  Excess unallocated: {formatMoney(p.unallocated_excess_cents || 0, sym)} (Admin review required)
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}

      <CollectPaymentModal
        open={showCollectModal}
        ticketId={ticketId}
        jobIdentifier={data?.job_identifier || jobIdentifier}
        customerId={data?.customer_id ?? null}
        customerName={data?.customer_name || customerName}
        customerEmail={data?.customer_email || customerEmail}
        currencySymbol={sym}
        invoiceTotalCents={invoiceTotalCents}
        amountPaidCents={effectivePaidCents}
        balanceDueCents={effectiveBalanceCents}
        invoices={effectiveInvoices}
        initialInvoiceId={collectTargetInvoiceId}
        stripeConfigured={Boolean(data?.stripe_configured)}
        stripeCardEnabled={Boolean(data?.stripe_card_enabled)}
        canExternalPayment={Boolean(data?.can_external_payment)}
        customerCreditsRemainingCents={data?.customer_credits_remaining_cents ?? 0}
        isDemo={Boolean(data?.is_demo)}
        isOffline={isOffline}
        onClose={() => {
          setShowCollectModal(false);
          setCollectTargetInvoiceId(null);
        }}
        onPaymentRecorded={async () => {
          await loadPayments();
          onPaymentsChanged?.();
        }}
      />

      {/* Safe Draft Delete Dialog */}
      <DraftDeleteDialog
        open={Boolean(deleteDraftTarget)}
        invoice={
          deleteDraftTarget
            ? {
                id: deleteDraftTarget.id,
                identifier: deleteDraftTarget.identifier,
                status: "draft",
                total: deleteDraftTarget.total_cents / 100,
              }
            : null
        }
        onClose={() => setDeleteDraftTarget(null)}
        onDeleted={async () => {
          await loadPayments();
          onPaymentsChanged?.();
        }}
        onError={(msg) => setError(msg)}
      />

      {/* Check Photo Preview Modal */}
      <PortalModal
        open={Boolean(previewPhotoUrl)}
        title="Check Photo"
        onClose={() => setPreviewPhotoUrl(null)}
        size="md"
      >
        {previewPhotoUrl && (
          <div class="pay-photo-lightbox">
            <img src={previewPhotoUrl} alt="Captured check photo" />
          </div>
        )}
      </PortalModal>

      {/* Void Payment Modal (Admin & Dispatcher only) */}
      <PortalModal
        open={Boolean(voidTarget)}
        title="Void Payment"
        subtitle={
          voidTarget
            ? `${formatPaymentMethodLabel(voidTarget.method)} · ${formatMoney(voidTarget.amount_cents, sym)}`
            : undefined
        }
        onClose={() => {
          if (!voidBusy) setVoidTarget(null);
        }}
        busy={voidBusy}
        size="sm"
      >
        <p class="text-muted" style={{ marginBottom: "12px", fontSize: "13.5px" }}>
          Voiding marks this payment as voided without deleting the audit record and restores the affected invoice balances.
        </p>
        <div class="form-group">
          <label htmlFor="void-reason-input">Void Reason *</label>
          <input
            id="void-reason-input"
            type="text"
            value={voidReason}
            onInput={(e) => {
              setVoidReason((e.target as HTMLInputElement).value);
              setVoidError(null);
            }}
            placeholder="e.g. Check bounced or duplicate cash entry"
            maxLength={300}
          />
        </div>
        {voidError && <div class="pay-inline-error" role="alert">{voidError}</div>}
        <div class="action-btns" style={{ justifyContent: "flex-end", marginTop: "14px" }}>
          <button
            type="button"
            class="btn"
            disabled={voidBusy}
            onClick={() => setVoidTarget(null)}
          >
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-danger"
            disabled={voidBusy || voidReason.trim().length < 2}
            onClick={() => void handleConfirmVoid()}
          >
            {voidBusy ? <Loader2 size={14} class="spin" /> : <Ban size={14} />}
            {voidBusy ? "Voiding..." : "Confirm Void"}
          </button>
        </div>
      </PortalModal>
    </section>
  );
}
