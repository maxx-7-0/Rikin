export interface AllocatableInvoiceLike {
  id: string;
  identifier: string;
  due_date?: string | null;
  created_at?: string | null;
  balance_due_cents: number;
}

export interface PlannedAllocationPreview {
  invoice_id: string;
  identifier: string;
  amount_cents: number;
  remaining_after_cents: number;
}

/**
 * Normalizes SQLite UTC timestamps ("YYYY-MM-DD HH:MM:SS" or "YYYY-MM-DDTHH:MM:SS"
 * without a timezone suffix) as explicit UTC before converting to the user's
 * browser local timezone.
 */
export function parseUtcAwareTimestamp(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  // Date-only strings ("YYYY-MM-DD") should stay local calendar dates, not shift backward a day.
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split("-").map((v) => Number.parseInt(v, 10));
    const dt = new Date(y, m - 1, d);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }

  let normalized = trimmed;
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(normalized)) {
    normalized = `${normalized.replace(/\s+/, "T")}Z`;
  } else if (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(normalized)
  ) {
    normalized = `${normalized}Z`;
  }

  const dt = new Date(normalized);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

export function formatLocalDateTime(
  raw: string | null | undefined,
  options?: { dateOnly?: boolean },
): string {
  if (!raw) return "—";
  const trimmed = String(raw).trim();
  if (!trimmed) return "—";
  const dt = parseUtcAwareTimestamp(trimmed);
  if (!dt) return trimmed;

  const isDateOnly = options?.dateOnly || /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  if (isDateOnly) {
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).format(dt);
  }

  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(dt);
}

export function formatPaymentMethodLabel(method: string | null | undefined): string {
  const m = String(method || "").toLowerCase().trim();
  switch (m) {
    case "stripe_card":
    case "card":
      return "Card";
    case "stripe_qr":
    case "scan_qr":
      return "Scan QR";
    case "stripe_terminal":
    case "tap_to_pay":
      return "Tap to Pay";
    case "stripe_portal":
    case "customer_portal":
    case "portal":
      return "Portal";
    case "cash":
      return "Cash";
    case "check":
      return "Check";
    case "external":
    case "ach":
    case "other":
      return "External";
    case "customer_credit":
      return "Customer Credit";
    default:
      return m ? m.replaceAll("_", " ") : "Payment";
  }
}

export function formatPaymentStatusLabel(status: string | null | undefined): string {
  const s = String(status || "succeeded").toLowerCase().trim();
  switch (s) {
    case "succeeded":
    case "paid":
      return "Paid";
    case "pending":
      return "Pending";
    case "failed":
      return "Failed";
    case "expired":
      return "Expired";
    case "voided":
      return "Voided";
    case "refunded":
      return "Refunded";
    default:
      return s ? s.charAt(0).toUpperCase() + s.slice(1) : "Paid";
  }
}

export function isManualVoidableMethod(method: string | null | undefined): boolean {
  const m = String(method || "").toLowerCase().trim();
  return (
    m === "cash" ||
    m === "check" ||
    m === "external" ||
    m === "customer_credit" ||
    m === "ach" ||
    m === "other"
  );
}

export function isStripeMethod(method: string | null | undefined): boolean {
  const m = String(method || "").toLowerCase().trim();
  return (
    m === "stripe_card" ||
    m === "stripe_qr" ||
    m === "stripe_terminal" ||
    m === "stripe_portal" ||
    m === "customer_portal"
  );
}

const USD_CURRENCY_FORMATTER = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const NUMBER_TWO_DECIMALS = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/**
 * Formats a dollar/major-unit numeric amount with proper thousands separators
 * (e.g., `$4,547.50`). Uses Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
 * for default `$` workspaces, and preserves custom currency symbols cleanly.
 */
export function formatCurrency(amount: number, currencySymbol = "$"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const sym = (currencySymbol || "$").trim() || "$";
  if (sym === "$") {
    return USD_CURRENCY_FORMATTER.format(safe);
  }
  const absFormatted = NUMBER_TWO_DECIMALS.format(Math.abs(safe));
  return safe < 0 ? `-${sym}${absFormatted}` : `${sym}${absFormatted}`;
}

export function formatCents(cents: number, currencySymbol = "$"): string {
  const safeCents = Number.isFinite(cents) ? cents : 0;
  return formatCurrency(safeCents / 100, currencySymbol);
}

export interface ClassifiablePaymentLike {
  status?: string | null;
  method?: string | null;
  void_reason?: string | null;
  notes?: string | null;
  stripe_payment_intent_id?: string | null;
  stripe_checkout_session_id?: string | null;
}

export type PaymentLedgerSection = "pending" | "payments" | "incomplete";
export type PaymentLedgerBucket = "pending" | "paid" | "refunded_voided" | "cancelled" | "expired";

export interface PaymentClassification {
  section: PaymentLedgerSection;
  bucket: PaymentLedgerBucket;
}

const CANCELLED_PENDING_REASON_RE =
  /cancelled\s+pending|canceled\s+pending|expired\/cancelled\s+pending|paymentintent\s+already\s+canceled|checkout\s+session\s+already\s+expired|pending\s+stripe\s+attempt\s+cancelled|abandoned\s+attempt/i;

const SETTLED_REFUND_REASON_RE = /refund|chargeback|dispute|settled|captured/i;

/**
 * Distinguishes cancelled *pending* Stripe/Tap-to-Pay/Card/QR attempts (where money
 * was never captured) from genuine voids/refunds of settled payments.
 */
export function isCancelledPendingAttempt(payment: ClassifiablePaymentLike): boolean {
  const status = String(payment.status || "").toLowerCase().trim();
  if (status === "canceled" || status === "cancelled") {
    return true;
  }
  if (status !== "voided") {
    return false;
  }
  const reasonText = `${payment.void_reason || ""} ${payment.notes || ""}`.trim();
  if (CANCELLED_PENDING_REASON_RE.test(reasonText)) {
    return true;
  }
  // Stripe card/terminal/QR/portal methods cannot be manually soft-voided after settlement
  // in Rikin; `status='voided'` on a Stripe method without a refund/settled marker is a
  // cancelled pending attempt.
  if (isStripeMethod(payment.method) && !SETTLED_REFUND_REASON_RE.test(reasonText)) {
    return true;
  }
  return false;
}

/**
 * Classifies every payment/attempt record into:
 * - `pending`: active pending Stripe/offline-sync attempts pinned above Payments
 * - `payments` (`paid` | `refunded_voided`): settled money ledger
 * - `incomplete` (`cancelled` | `expired`): collapsed Incomplete Attempts drawer
 */
export function classifyPaymentRecord(payment: ClassifiablePaymentLike): PaymentClassification {
  const status = String(payment.status || "succeeded").toLowerCase().trim();
  if (status === "pending" || status === "pending_sync") {
    return { section: "pending", bucket: "pending" };
  }
  if (status === "succeeded" || status === "paid") {
    return { section: "payments", bucket: "paid" };
  }
  if (status === "refunded") {
    return { section: "payments", bucket: "refunded_voided" };
  }
  if (isCancelledPendingAttempt(payment)) {
    return { section: "incomplete", bucket: "cancelled" };
  }
  if (status === "expired" || status === "failed") {
    return { section: "incomplete", bucket: "expired" };
  }
  if (status === "voided") {
    return { section: "payments", bucket: "refunded_voided" };
  }
  return { section: "payments", bucket: "paid" };
}

export function formatClassifiedStatusLabel(payment: ClassifiablePaymentLike): string {
  const cls = classifyPaymentRecord(payment);
  if (cls.bucket === "cancelled") return "Cancelled";
  const raw = String(payment.status || "succeeded").toLowerCase().trim();
  if (raw === "pending_sync") return "Pending Sync";
  return formatPaymentStatusLabel(raw);
}

/**
 * Returns true for transient/unsettled attempt statuses that belong outside
 * the primary settled Payments ledger.
 */
export function isPaymentAttemptStatus(
  statusOrPayment: string | ClassifiablePaymentLike | null | undefined,
): boolean {
  if (statusOrPayment && typeof statusOrPayment === "object") {
    const cls = classifyPaymentRecord(statusOrPayment);
    return cls.section !== "payments";
  }
  const s = String(statusOrPayment || "").toLowerCase().trim();
  return s === "pending" || s === "expired" || s === "failed" || s === "canceled" || s === "cancelled";
}

export function parseInvoiceSeq(identifier: string): number {
  const match = String(identifier || "").match(/(\d+)\s*$/);
  if (!match) return Number.MAX_SAFE_INTEGER;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

export function sortInvoicesFifo<T extends AllocatableInvoiceLike>(invoices: T[]): T[] {
  return [...invoices].sort((a, b) => {
    const dueA = (a.due_date || "").trim() || "9999-12-31";
    const dueB = (b.due_date || "").trim() || "9999-12-31";
    if (dueA !== dueB) return dueA.localeCompare(dueB);
    const seqA = parseInvoiceSeq(a.identifier);
    const seqB = parseInvoiceSeq(b.identifier);
    if (seqA !== seqB) return seqA - seqB;
    return (a.created_at || "").localeCompare(b.created_at || "");
  });
}

export function computeFifoAllocations(
  invoices: AllocatableInvoiceLike[],
  amountCents: number,
): PlannedAllocationPreview[] {
  const ordered = sortInvoicesFifo(invoices).filter((inv) => inv.balance_due_cents > 0);
  let remaining = Math.max(0, Math.round(amountCents));
  const result: PlannedAllocationPreview[] = [];
  for (const inv of ordered) {
    if (remaining <= 0) break;
    const alloc = Math.min(remaining, inv.balance_due_cents);
    if (alloc > 0) {
      result.push({
        invoice_id: inv.id,
        identifier: inv.identifier,
        amount_cents: alloc,
        remaining_after_cents: Math.max(0, inv.balance_due_cents - alloc),
      });
      remaining -= alloc;
    }
  }
  return result;
}
