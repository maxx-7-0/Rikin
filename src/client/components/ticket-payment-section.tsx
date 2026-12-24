import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  Ban,
  ChevronDown,
  ChevronUp,
  CreditCard,
  Loader2,
  Mail,
} from "lucide-preact";
import { api } from "../api";
import { useConnectivity } from "../hooks/use-connectivity";
import {
  listPendingTicketPayments,
  OFFLINE_OUTBOX_EVENT,
  type PendingOfflineTicketPayment,
} from "../lib/offline-outbox";
import { PortalModal } from "./portal-modal";
import { CollectPaymentModal, type TicketPaymentRecord } from "./collect-payment-modal";

interface TicketPaymentsApiResponse {
  ticket_id: string;
  invoice_id: string | null;
  invoice_identifier: string | null;
  invoice_total_cents: number;
  amount_paid_cents: number;
  balance_due_cents: number;
  payment_status: "unpaid" | "partial" | "paid";
  is_demo: boolean;
  job_identifier: string;
  customer_name: string;
  customer_email: string;
  currency_symbol: string;
  stripe_configured: boolean;
  stripe_card_enabled: boolean;
  can_collect: boolean;
  can_void: boolean;
  payments: TicketPaymentRecord[];
}

function formatMoney(cents: number, symbol = "$"): string {
  return `${symbol}${(Math.max(0, cents) / 100).toFixed(2)}`;
}

function formatMethodLabel(method: TicketPaymentRecord["method"]): string {
  switch (method) {
    case "cash":
      return "Cash";
    case "check":
      return "Check";
    case "stripe_card":
      return "Card";
    case "stripe_qr":
      return "Scan QR";
    case "customer_portal":
      return "Portal";
    default:
      return method;
  }
}

function formatStatusLabel(status: TicketPaymentRecord["status"]): string {
  switch (status) {
    case "succeeded":
      return "Paid";
    case "pending":
      return "Pending";
    case "pending_sync":
      return "Pending Sync";
    case "voided":
      return "Voided";
    case "failed":
      return "Failed";
    case "refunded":
      return "Refunded";
    default:
      return status;
  }
}

export function TicketPaymentSection({
  ticketId,
  jobIdentifier = "",
  jobPrice = 0,
  customerName = "",
  customerEmail = "",
  compact = false,
  onPaymentsChanged,
}: {
  ticketId: string;
  jobIdentifier?: string;
  jobPrice?: number;
  customerName?: string;
  customerEmail?: string;
  compact?: boolean;
  onPaymentsChanged?: () => void;
}) {
  const { isOffline } = useConnectivity();
  const [data, setData] = useState<TicketPaymentsApiResponse | null>(null);
  const [pendingOffline, setPendingOffline] = useState<PendingOfflineTicketPayment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [showCollectModal, setShowCollectModal] = useState(false);
  const [previewPhotoUrl, setPreviewPhotoUrl] = useState<string | null>(null);
  const [voidTarget, setVoidTarget] = useState<TicketPaymentRecord | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [voidBusy, setVoidBusy] = useState(false);
  const [voidError, setVoidError] = useState<string | null>(null);
  const [receiptBusyId, setReceiptBusyId] = useState<string | null>(null);
  const [receiptToast, setReceiptToast] = useState<string | null>(null);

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
    } catch (err) {
      if (!isOffline) {
        setError((err as Error).message || "Unable to load payments.");
      }
    } finally {
      setLoading(false);
    }
  }, [ticketId, isOffline]);

  useEffect(() => {
    setLoading(true);
    void loadPayments();
  }, [loadPayments]);

  useEffect(() => {
    const onOutboxChange = () => {
      void loadPayments();
    };
    window.addEventListener(OFFLINE_OUTBOX_EVENT, onOutboxChange);
    return () => window.removeEventListener(OFFLINE_OUTBOX_EVENT, onOutboxChange);
  }, [loadPayments]);

  const sym = data?.currency_symbol || "$";
  const invoiceTotalCents = data?.invoice_total_cents ?? Math.max(0, Math.round(Number(jobPrice || 0) * 100));
  const pendingOfflineCents = useMemo(
    () => pendingOffline.reduce((sum, p) => sum + Math.max(0, p.amount_cents), 0),
    [pendingOffline],
  );
  const serverPaidCents = data?.amount_paid_cents ?? 0;
  const effectivePaidCents = serverPaidCents + pendingOfflineCents;
  const effectiveBalanceCents = Math.max(0, invoiceTotalCents - effectivePaidCents);

  const effectiveStatus: "unpaid" | "partial" | "paid" = useMemo(() => {
    if (effectivePaidCents > 0 && effectiveBalanceCents === 0) return "paid";
    if (effectivePaidCents > 0) return "partial";
    return data?.payment_status || "unpaid";
  }, [effectivePaidCents, effectiveBalanceCents, data?.payment_status]);

  const combinedHistory = useMemo<TicketPaymentRecord[]>(() => {
    const serverRows = data?.payments || [];
    const serverIdempKeys = new Set(
      serverRows
        .map((r) => (r as TicketPaymentRecord & { idempotency_key?: string | null }).idempotency_key)
        .filter(Boolean),
    );
    const localRows: TicketPaymentRecord[] = pendingOffline
      .filter((p) => !serverIdempKeys.has(p.idempotencyKey))
      .map((p) => ({
        id: `pending-${p.mutationId}`,
        ticket_id: p.ticket_id,
        invoice_id: data?.invoice_id ?? null,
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
      }));
    return [...localRows, ...serverRows];
  }, [data, pendingOffline]);

  const canCollect = data ? data.can_collect : true;
  const canVoid = Boolean(data?.can_void && !isOffline);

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
      setReceiptToast(res.message || "Receipt sent.");
      window.setTimeout(() => setReceiptToast(null), 4000);
    } catch (err) {
      setError((err as Error).message || "Unable to send receipt.");
    } finally {
      setReceiptBusyId(null);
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
            {data?.invoice_identifier && (
              <span class="ticket-pay-meta-sep">· {data.invoice_identifier}</span>
            )}
          </div>
          {pendingOfflineCents > 0 && (
            <div class="ticket-pay-pending-hint">
              {formatMoney(pendingOfflineCents, sym)} pending sync
            </div>
          )}
        </div>

        {canCollect && effectiveBalanceCents > 0 && (
          <button
            type="button"
            class="btn btn-primary btn-sm ticket-pay-cta"
            onClick={() => setShowCollectModal(true)}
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

          {error && <div class="pay-inline-error" role="alert">{error}</div>}
          {receiptToast && <div class="pay-inline-success">{receiptToast}</div>}

          {combinedHistory.length > 0 && (
            <div class="ticket-pay-history">
              <button
                type="button"
                class="ticket-pay-history-toggle"
                onClick={() => setHistoryOpen((v) => !v)}
                aria-expanded={historyOpen}
              >
                <span>Payment History ({combinedHistory.length})</span>
                {historyOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
              </button>

              {historyOpen && (
                <div class="ticket-pay-list">
                  {combinedHistory.map((p) => {
                    const isVoided = p.status === "voided";
                    const isPendingSync = p.status === "pending_sync";
                    const canVoidRow =
                      canVoid &&
                      !isPendingSync &&
                      p.status === "succeeded" &&
                      (p.method === "cash" || p.method === "check");
                    const canEmailReceipt =
                      !isOffline &&
                      !isPendingSync &&
                      p.status === "succeeded" &&
                      Boolean(data?.customer_email || customerEmail);

                    return (
                      <div key={p.id} class={`ticket-pay-row${isVoided ? " is-voided" : ""}`}>
                        <div class="ticket-pay-row-main">
                          <div class="ticket-pay-row-top">
                            <strong class={`ticket-pay-row-amt tabular-nums${isVoided ? " is-strike" : ""}`}>
                              {formatMoney(p.amount_cents, sym)}
                            </strong>
                            <span class="ticket-pay-row-method">
                              {formatMethodLabel(p.method)}
                              {p.check_number ? ` #${p.check_number}` : ""}
                            </span>
                            <span class={`ticket-pay-row-state is-${p.status}`}>
                              {formatStatusLabel(p.status)}
                            </span>
                          </div>
                          <div class="ticket-pay-row-meta">
                            <span>{p.collected_by_name}</span>
                            <span aria-hidden="true">·</span>
                            <span>{new Date(p.collected_at).toLocaleString()}</span>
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
            </div>
          )}
        </>
      )}

      <CollectPaymentModal
        open={showCollectModal}
        ticketId={ticketId}
        jobIdentifier={data?.job_identifier || jobIdentifier}
        customerName={data?.customer_name || customerName}
        customerEmail={data?.customer_email || customerEmail}
        currencySymbol={sym}
        invoiceTotalCents={invoiceTotalCents}
        amountPaidCents={effectivePaidCents}
        balanceDueCents={effectiveBalanceCents}
        stripeConfigured={Boolean(data?.stripe_configured)}
        stripeCardEnabled={Boolean(data?.stripe_card_enabled)}
        isDemo={Boolean(data?.is_demo)}
        isOffline={isOffline}
        onClose={() => setShowCollectModal(false)}
        onPaymentRecorded={async () => {
          await loadPayments();
          onPaymentsChanged?.();
        }}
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
            ? `${formatMethodLabel(voidTarget.method)} · ${formatMoney(voidTarget.amount_cents, sym)}`
            : undefined
        }
        onClose={() => {
          if (!voidBusy) setVoidTarget(null);
        }}
        busy={voidBusy}
        size="sm"
      >
        <p class="text-muted" style={{ marginBottom: "12px", fontSize: "13.5px" }}>
          Voiding marks this payment as voided without deleting the audit record and restores the ticket&apos;s balance due.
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
