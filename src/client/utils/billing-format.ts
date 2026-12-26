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

/**
 * Returns true for transient/unsettled attempt statuses that belong in the
 * collapsed "Payment Attempts" drawer rather than the primary Payments ledger.
 */
export function isPaymentAttemptStatus(status: string | null | undefined): boolean {
  const s = String(status || "").toLowerCase().trim();
  return s === "pending" || s === "expired" || s === "failed";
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
