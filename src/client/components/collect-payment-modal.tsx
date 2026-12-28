import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Banknote,
  Building2,
  Camera,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  FileCheck2,
  Loader2,
  Mail,
  Nfc,
  QrCode,
  RefreshCw,
  Trash2,
  Upload,
  Wallet,
  WifiOff,
  X,
} from "lucide-preact";
import { api, getAuthToken } from "../api";
import { PortalModal } from "./portal-modal";
import { InlineQrSvg } from "./inline-qr-svg";
import { CameraCaptureModal } from "./camera-capture-modal";
import { compressImageFile, type CompressedImageResult } from "../utils/image-compress";
import { enqueueOfflinePaymentMutation } from "../lib/offline-outbox";
import { loadStripeJs, type StripeElementsInstance, type StripeJsInstance, type StripePaymentElement } from "../lib/stripe-js-loader";
import {
  getTapToPayStageCopy,
  isNativeTapToPaySupported,
  parseRikinTerminalEvent,
  RIKIN_TERMINAL_EVENT_NAME,
  type RikinTerminalStage,
} from "../lib/rikin-terminal-bridge";
import { computeFifoAllocations, formatCents, sortInvoicesFifo } from "../utils/billing-format";
import type { CustomerCreditRecord, PaymentAllocationItem } from "../types";

export type CollectPaymentTab = "tap_to_pay" | "card" | "qr" | "cash" | "check" | "external" | "credit";

export const ALL_UNPAID_INVOICES_VALUE = "__all_unpaid__";

export interface TicketInvoiceSummary {
  id: string;
  identifier: string;
  status: string;
  total_cents: number;
  amount_paid_cents: number;
  balance_due_cents: number;
  payment_status: "unpaid" | "partial" | "paid";
  due_date: string | null;
  created_at: string;
}

export interface TicketPaymentRecord {
  id: string;
  ticket_id: string | null;
  invoice_id: string | null;
  invoice_identifier?: string | null;
  allocation_mode?: "single" | "all_unpaid" | "custom" | string;
  allocations?: PaymentAllocationItem[];
  unallocated_excess_cents?: number;
  needs_admin_review?: boolean | number;
  method: "cash" | "check" | "stripe_card" | "stripe_qr" | "stripe_terminal" | "customer_portal" | "stripe_portal" | "external" | "customer_credit";
  amount_cents: number;
  tendered_cents: number | null;
  change_due_cents: number | null;
  status: "pending" | "succeeded" | "failed" | "voided" | "refunded" | "expired" | "pending_sync";
  check_number: string | null;
  check_photo_url: string | null;
  credit_id?: string | null;
  stripe_payment_intent_id?: string | null;
  stripe_checkout_session_id?: string | null;
  collected_by_name: string;
  collected_at: string;
  voided_by_name?: string | null;
  voided_at?: string | null;
  void_reason?: string | null;
  notes: string | null;
  is_demo: number;
}

interface CollectPaymentModalProps {
  open: boolean;
  ticketId: string;
  jobIdentifier: string;
  customerId?: string | null;
  customerName: string;
  customerEmail: string;
  currencySymbol: string;
  invoiceTotalCents: number;
  amountPaidCents: number;
  balanceDueCents: number;
  invoices?: TicketInvoiceSummary[];
  initialInvoiceId?: string | null;
  stripeConfigured: boolean;
  stripeCardEnabled: boolean;
  canExternalPayment?: boolean;
  customerCreditsRemainingCents?: number;
  isDemo: boolean;
  isOffline: boolean;
  onClose: () => void;
  onPaymentRecorded: () => Promise<void> | void;
}

interface CompletedSummary {
  paymentId: string | null;
  invoiceIdentifier?: string | null;
  allocationsSummary?: string | null;
  method: "cash" | "check" | "stripe_card" | "stripe_qr" | "stripe_terminal" | "external" | "customer_credit";
  amountCents: number;
  tenderedCents?: number | null;
  changeDueCents?: number | null;
  remainingBalanceCents: number;
  invoiceRemainingBalanceCents?: number;
  checkNumber?: string | null;
  queuedOffline: boolean;
}

function resolveInitialTarget(
  invoices: TicketInvoiceSummary[] | undefined,
  preferredId: string | null | undefined,
): string | null {
  if (!invoices || invoices.length === 0) return null;
  const unpaid = sortInvoicesFifo(invoices.filter((inv) => inv.balance_due_cents > 0));
  if (preferredId && preferredId !== ALL_UNPAID_INVOICES_VALUE) {
    const match = unpaid.find((inv) => inv.id === preferredId);
    if (match) return match.id;
  }
  if (unpaid.length >= 2) {
    return ALL_UNPAID_INVOICES_VALUE;
  }
  return unpaid[0]?.id ?? invoices[0]?.id ?? null;
}

function formatMoney(cents: number, symbol = "$"): string {
  return formatCents(Math.max(0, cents), symbol);
}

function parseDollarInputToCents(raw: string): number {
  const cleaned = raw.replace(/[^0-9.]/g, "");
  if (!cleaned) return 0;
  const num = Number.parseFloat(cleaned);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100);
}

function generateUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `pay-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function methodLabel(method: CompletedSummary["method"]): string {
  switch (method) {
    case "cash":
      return "Cash";
    case "check":
      return "Check";
    case "stripe_card":
      return "Card";
    case "stripe_qr":
      return "Scan QR";
    case "stripe_terminal":
      return "Tap to Pay";
    case "external":
      return "External";
    case "customer_credit":
      return "Customer Credit";
  }
}

export function CollectPaymentModal({
  open,
  ticketId,
  jobIdentifier,
  customerId,
  customerName,
  customerEmail,
  currencySymbol,
  invoiceTotalCents,
  amountPaidCents,
  balanceDueCents,
  invoices,
  initialInvoiceId,
  stripeConfigured,
  stripeCardEnabled,
  canExternalPayment = false,
  customerCreditsRemainingCents = 0,
  isDemo,
  isOffline,
  onClose,
  onPaymentRecorded,
}: CollectPaymentModalProps) {
  const [tapToPaySupported, setTapToPaySupported] = useState<boolean>(() => isNativeTapToPaySupported());
  const defaultTab: CollectPaymentTab = isOffline
    ? "cash"
    : tapToPaySupported
      ? "tap_to_pay"
      : stripeCardEnabled || isDemo
        ? "card"
        : stripeConfigured
          ? "qr"
          : "cash";
  const [activeTab, setActiveTab] = useState<CollectPaymentTab>(defaultTab);
  const [selectedTarget, setSelectedTarget] = useState<string | null>(() =>
    resolveInitialTarget(invoices, initialInvoiceId),
  );
  const [amountInput, setAmountInput] = useState<string>(((balanceDueCents || 0) / 100).toFixed(2));
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Native Android Tap to Pay state (window.RikinTerminal)
  const [tapActive, setTapActive] = useState(false);
  const [tapCanceling, setTapCanceling] = useState(false);
  const [tapStage, setTapStage] = useState<RikinTerminalStage>("idle");
  const [tapStatusMessage, setTapStatusMessage] = useState<string | null>(null);

  // Cash state
  const [cashTenderedInput, setCashTenderedInput] = useState<string>(((balanceDueCents || 0) / 100).toFixed(2));
  const [cashTenderedTouched, setCashTenderedTouched] = useState(false);
  const [cashNotes, setCashNotes] = useState("");

  // Check state
  const [checkNumber, setCheckNumber] = useState("");
  const [checkNotes, setCheckNotes] = useState("");
  const [checkPhoto, setCheckPhoto] = useState<CompressedImageResult | null>(null);
  const [compressingPhoto, setCompressingPhoto] = useState(false);
  const [showCameraModal, setShowCameraModal] = useState(false);
  const checkFileInputRef = useRef<HTMLInputElement>(null);

  // Stripe Card state
  const [cardLoading, setCardLoading] = useState(false);
  const [cardReady, setCardReady] = useState(false);
  const [cardPaymentId, setCardPaymentId] = useState<string | null>(null);
  const [cardIntentAmount, setCardIntentAmount] = useState<number>(0);
  const [cardDemoMode, setCardDemoMode] = useState(false);
  const cardMountRef = useRef<HTMLDivElement>(null);
  const stripeRef = useRef<StripeJsInstance | null>(null);
  const elementsRef = useRef<StripeElementsInstance | null>(null);
  const paymentElementRef = useRef<StripePaymentElement | null>(null);
  const inFlightKeyRef = useRef<string | null>(null);
  const mountedKeyRef = useRef<string | null>(null);
  const cardDemoMountedRef = useRef<boolean>(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const cardGenRef = useRef<number>(0);
  const wasOpenRef = useRef<boolean>(false);
  const openedKeyRef = useRef<string>("");

  // Stripe QR state
  const [qrLoading, setQrLoading] = useState(false);
  const [qrPaymentId, setQrPaymentId] = useState<string | null>(null);
  const [qrCheckoutUrl, setQrCheckoutUrl] = useState<string | null>(null);
  const [qrAmountCents, setQrAmountCents] = useState<number>(0);
  const [qrTargetKey, setQrTargetKey] = useState<string | null>(null);
  const [qrDemoMode, setQrDemoMode] = useState(false);
  const [qrCopied, setQrCopied] = useState(false);

  // Prior / External Payment state (Admin / Dispatcher only)
  const [externalNotes, setExternalNotes] = useState("");
  const [externalDate, setExternalDate] = useState(() => new Date().toISOString().slice(0, 10));

  // Customer Account Credit state (Admin / Dispatcher only, non-demo)
  const [creditMemos, setCreditMemos] = useState<CustomerCreditRecord[]>([]);
  const [creditsLoading, setCreditsLoading] = useState(false);
  const [selectedCreditId, setSelectedCreditId] = useState<string>("");
  const [creditNotes, setCreditNotes] = useState("");

  // Post-payment confirmation state
  const [completed, setCompleted] = useState<CompletedSummary | null>(null);
  const [sendingReceipt, setSendingReceipt] = useState(false);
  const [receiptFeedback, setReceiptFeedback] = useState<string | null>(null);

  const showExternalTab = Boolean(canExternalPayment && !isOffline);
  const showCreditTab = Boolean(
    canExternalPayment && !isDemo && !isOffline && customerId && customerCreditsRemainingCents > 0,
  );
  const selectedCredit = useMemo(
    () => creditMemos.find((c) => c.id === selectedCreditId) || null,
    [creditMemos, selectedCreditId],
  );

  const activeInvoices = useMemo(() => invoices || [], [invoices]);
  const unpaidInvoices = useMemo(
    () => sortInvoicesFifo(activeInvoices.filter((inv) => inv.balance_due_cents > 0)),
    [activeInvoices],
  );
  const isAllUnpaid = selectedTarget === ALL_UNPAID_INVOICES_VALUE && unpaidInvoices.length >= 2;
  const selectedInvoice = useMemo(
    () => (!isAllUnpaid ? activeInvoices.find((inv) => inv.id === selectedTarget) || null : null),
    [activeInvoices, selectedTarget, isAllUnpaid],
  );
  const selectedInvoiceId = selectedInvoice?.id ?? null;

  const totalUnpaidCents = useMemo(
    () => unpaidInvoices.reduce((s, inv) => s + inv.balance_due_cents, 0),
    [unpaidInvoices],
  );

  const targetTotalCents = selectedInvoice ? selectedInvoice.total_cents : invoiceTotalCents;
  const targetPaidCents = selectedInvoice ? selectedInvoice.amount_paid_cents : amountPaidCents;
  const targetBalanceCents = selectedInvoice
    ? selectedInvoice.balance_due_cents
    : isAllUnpaid
      ? totalUnpaidCents
      : balanceDueCents;

  const amountCents = useMemo(() => parseDollarInputToCents(amountInput), [amountInput]);
  const cashTenderedCents = useMemo(() => parseDollarInputToCents(cashTenderedInput), [cashTenderedInput]);
  const changeDueCents = useMemo(() => Math.max(0, cashTenderedCents - amountCents), [cashTenderedCents, amountCents]);

  const plannedAllocations = useMemo(() => {
    if (isAllUnpaid) {
      return computeFifoAllocations(unpaidInvoices, amountCents);
    }
    if (selectedInvoice && amountCents > 0) {
      return [
        {
          invoice_id: selectedInvoice.id,
          identifier: selectedInvoice.identifier,
          amount_cents: Math.min(amountCents, selectedInvoice.balance_due_cents || amountCents),
          remaining_after_cents: Math.max(0, selectedInvoice.balance_due_cents - amountCents),
        },
      ];
    }
    return [];
  }, [isAllUnpaid, unpaidInvoices, selectedInvoice, amountCents]);

  const allocationsSummaryText = useMemo(() => {
    if (plannedAllocations.length === 0) return null;
    return plannedAllocations
      .map((a) => `${a.identifier} (${formatMoney(a.amount_cents, currencySymbol)})`)
      .join(" + ");
  }, [plannedAllocations, currencySymbol]);

  const buildAllocationRequestFields = useCallback(() => {
    if (isAllUnpaid) {
      return {
        allocation_mode: "all_unpaid" as const,
        allocations: plannedAllocations.map((a) => ({
          invoice_id: a.invoice_id,
          amount_cents: a.amount_cents,
        })),
      };
    }
    return {
      allocation_mode: "single" as const,
      invoice_id: selectedInvoiceId || undefined,
      ...(selectedInvoiceId
        ? {
            allocations: [{ invoice_id: selectedInvoiceId, amount_cents: amountCents }],
          }
        : {}),
    };
  }, [isAllUnpaid, plannedAllocations, selectedInvoiceId, amountCents]);

  const amountValidationError = useMemo(() => {
    if (amountCents <= 0) return "Enter an amount greater than $0.00.";
    if (targetBalanceCents > 0 && amountCents > targetBalanceCents) {
      const label = selectedInvoice
        ? `${selectedInvoice.identifier}'s`
        : isAllUnpaid
          ? "the combined unpaid"
          : "the";
      return `Amount cannot exceed ${label} remaining balance of ${formatMoney(targetBalanceCents, currencySymbol)}.`;
    }
    return null;
  }, [amountCents, targetBalanceCents, selectedInvoice, isAllUnpaid, currencySymbol]);

  const allocationKey = useMemo(() => {
    if (isAllUnpaid) {
      return `all:${plannedAllocations.map((a) => `${a.invoice_id}:${a.amount_cents}`).join(",")}`;
    }
    return `single:${selectedInvoiceId || selectedTarget || ""}:${amountCents}`;
  }, [isAllUnpaid, plannedAllocations, selectedInvoiceId, selectedTarget, amountCents]);
  const hasCompleted = Boolean(completed);

  const latestRef = useRef({
    onPaymentRecorded,
    buildAllocationRequestFields,
    plannedAllocations,
    allocationsSummaryText,
    selectedInvoice,
    isAllUnpaid,
    balanceDueCents,
    targetBalanceCents,
    activeInvoices,
    totalUnpaidCents,
    isOffline,
    stripeCardEnabled,
    stripeConfigured,
    isDemo,
    initialInvoiceId,
  });
  latestRef.current = {
    onPaymentRecorded,
    buildAllocationRequestFields,
    plannedAllocations,
    allocationsSummaryText,
    selectedInvoice,
    isAllUnpaid,
    balanceDueCents,
    targetBalanceCents,
    activeInvoices,
    totalUnpaidCents,
    isOffline,
    stripeCardEnabled,
    stripeConfigured,
    isDemo,
    initialInvoiceId,
  };

  const cleanupStripeElement = useCallback((_reason = "manual") => {
    cardGenRef.current += 1;
    if (abortControllerRef.current) {
      try {
        abortControllerRef.current.abort();
      } catch {
        // ignore abort error
      }
      abortControllerRef.current = null;
    }
    inFlightKeyRef.current = null;
    mountedKeyRef.current = null;
    cardDemoMountedRef.current = false;
    if (paymentElementRef.current) {
      try {
        paymentElementRef.current.unmount();
      } catch {
        // ignore unmount error
      }
      try {
        paymentElementRef.current.destroy();
      } catch {
        // ignore destroy error
      }
      paymentElementRef.current = null;
    }
    elementsRef.current = null;
    setCardReady(false);
  }, []);

  const handleSelectTarget = useCallback(
    (nextTarget: string) => {
      setSelectedTarget(nextTarget || null);
      let nextBal = balanceDueCents;
      if (nextTarget === ALL_UNPAID_INVOICES_VALUE) {
        nextBal = totalUnpaidCents;
      } else {
        const nextInv = activeInvoices.find((inv) => inv.id === nextTarget) || null;
        if (nextInv) nextBal = nextInv.balance_due_cents;
      }
      const nextDollars = ((nextBal || 0) / 100).toFixed(2);
      setAmountInput(nextDollars);
      setCashTenderedInput(nextDollars);
      setCashTenderedTouched(false);
      setError(null);
      cleanupStripeElement("target_changed");
      setCardPaymentId(null);
      setCardIntentAmount(0);
      setCardDemoMode(false);
      setQrPaymentId(null);
      setQrCheckoutUrl(null);
      setQrAmountCents(0);
      setQrTargetKey(null);
    },
    [activeInvoices, balanceDueCents, totalUnpaidCents, cleanupStripeElement],
  );

  // Reset modal state ONLY when opening transitions false -> true or target ticket/initial invoice changes
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      openedKeyRef.current = "";
      cleanupStripeElement("modal_closed");
      setCardLoading(false);
      setCardDemoMode(false);
      setTapActive(false);
      setTapCanceling(false);
      setTapStage("idle");
      setTapStatusMessage(null);
      return;
    }
    const nextOpenKey = `${ticketId}|${initialInvoiceId || ""}`;
    if (wasOpenRef.current && openedKeyRef.current === nextOpenKey) {
      return;
    }
    wasOpenRef.current = true;
    openedKeyRef.current = nextOpenKey;

    const nativeTapSupported = isNativeTapToPaySupported();
    setTapToPaySupported(nativeTapSupported);

    const latest = latestRef.current;
    const nextTarget = resolveInitialTarget(latest.activeInvoices, latest.initialInvoiceId);
    let initialBal = latest.balanceDueCents;
    if (nextTarget === ALL_UNPAID_INVOICES_VALUE) {
      initialBal = latest.totalUnpaidCents;
    } else {
      const nextInv = latest.activeInvoices.find((inv) => inv.id === nextTarget) || null;
      if (nextInv) initialBal = nextInv.balance_due_cents;
    }
    const initialDollars = ((initialBal || 0) / 100).toFixed(2);
    cleanupStripeElement("modal_open_reset");
    setSelectedTarget(nextTarget);
    setActiveTab(
      latest.isOffline
        ? "cash"
        : nativeTapSupported
          ? "tap_to_pay"
          : latest.stripeCardEnabled || latest.isDemo
            ? "card"
            : latest.stripeConfigured
              ? "qr"
              : "cash",
    );
    setAmountInput(initialDollars);
    setCashTenderedInput(initialDollars);
    setCashTenderedTouched(false);
    setCashNotes("");
    setCheckNumber("");
    setCheckNotes("");
    setCheckPhoto(null);
    setError(null);
    setSubmitting(false);
    setTapActive(false);
    setTapCanceling(false);
    setTapStage("idle");
    setTapStatusMessage(null);
    setCompleted(null);
    setReceiptFeedback(null);
    setQrPaymentId(null);
    setQrCheckoutUrl(null);
    setQrAmountCents(0);
    setQrTargetKey(null);
    setCardPaymentId(null);
    setCardIntentAmount(0);
    setCardDemoMode(false);
    setCardLoading(false);
    setExternalNotes("");
    setExternalDate(new Date().toISOString().slice(0, 10));
    setCreditNotes("");
    setSelectedCreditId("");
    setCreditMemos([]);
  }, [open, ticketId, initialInvoiceId, cleanupStripeElement]);

  // Listen to native Rikin Field Android Tap to Pay lifecycle events while modal is mounted
  useEffect(() => {
    if (!open || !tapToPaySupported || typeof window === "undefined") return;
    const onTerminalEvent = (event: Event) => {
      const parsed = parseRikinTerminalEvent(event);
      if (!parsed) return;
      setTapStage(parsed.stage);
      if (parsed.message) {
        setTapStatusMessage(parsed.message);
      } else {
        setTapStatusMessage(null);
      }
    };
    window.addEventListener(RIKIN_TERMINAL_EVENT_NAME, onTerminalEvent);
    return () => {
      window.removeEventListener(RIKIN_TERMINAL_EVENT_NAME, onTerminalEvent);
    };
  }, [open, tapToPaySupported]);

  // Honor explicit server-side TAP_TO_PAY_ENABLED=false override without altering default behavior
  useEffect(() => {
    if (!open || isOffline || !isNativeTapToPaySupported()) return;
    let cancelled = false;
    void api<{ tapToPayEnabled?: boolean }>("GET", "/api/runtime-config")
      .then((cfg) => {
        if (cancelled) return;
        if (cfg?.tapToPayEnabled === false) {
          setTapToPaySupported(false);
          setActiveTab((prev) =>
            prev === "tap_to_pay"
              ? stripeCardEnabled || isDemo
                ? "card"
                : stripeConfigured
                  ? "qr"
                  : "cash"
              : prev,
          );
        }
      })
      .catch(() => {
        // Leave existing client bridge detection intact if runtime-config cannot be reached
      });
    return () => {
      cancelled = true;
    };
  }, [open, isOffline, isDemo, stripeCardEnabled, stripeConfigured]);

  // Load available customer credit memos when Account Credit tab is available
  useEffect(() => {
    if (!open || !showCreditTab || !customerId) return;
    let cancelled = false;
    setCreditsLoading(true);
    void api<{ credits: CustomerCreditRecord[] }>(
      "GET",
      `/api/customers/${encodeURIComponent(customerId)}/credits`,
    )
      .then((res) => {
        if (cancelled) return;
        const available = (res.credits || []).filter((c) => c.remaining_cents > 0);
        setCreditMemos(available);
        if (available.length > 0) {
          setSelectedCreditId(available[0].id);
        }
      })
      .catch(() => {
        if (!cancelled) setCreditMemos([]);
      })
      .finally(() => {
        if (!cancelled) setCreditsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, showCreditTab, customerId]);

  // If browser goes offline while on online-only tabs, switch to Cash
  useEffect(() => {
    if (
      isOffline &&
      (activeTab === "tap_to_pay" ||
        activeTab === "card" ||
        activeTab === "qr" ||
        activeTab === "external" ||
        activeTab === "credit")
    ) {
      cleanupStripeElement("went_offline");
      setActiveTab("cash");
    }
  }, [isOffline, activeTab, cleanupStripeElement]);

  // Keep Cash Amount Received synced to Amount to Collect unless user edited it
  useEffect(() => {
    if (!cashTenderedTouched) {
      setCashTenderedInput(amountInput);
    }
  }, [amountInput, cashTenderedTouched]);

  const shouldMountCard = Boolean(
    open &&
    activeTab === "card" &&
    !isOffline &&
    !hasCompleted &&
    !amountValidationError &&
    amountCents >= 50 &&
    (isDemo || stripeCardEnabled),
  );
  const cardMountKey = shouldMountCard
    ? `${ticketId}|${allocationKey}|${amountCents}|${isDemo ? 1 : 0}`
    : "";

  // Final teardown only when CollectPaymentModal itself unmounts
  useEffect(() => {
    return () => {
      cleanupStripeElement("component_unmount");
    };
  }, [cleanupStripeElement]);

  // Initialize Stripe Payment Element strictly once per unique primitive cardMountKey
  useEffect(() => {
    if (!cardMountKey) {
      cleanupStripeElement("inactive");
      setCardLoading(false);
      return;
    }

    if (
      mountedKeyRef.current === cardMountKey &&
      (cardDemoMountedRef.current || paymentElementRef.current)
    ) {
      return;
    }
    if (inFlightKeyRef.current === cardMountKey) {
      return;
    }

    let cancelled = false;
    const activeTicketId = ticketId;
    const activeAmountCents = amountCents;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      if (
        mountedKeyRef.current === cardMountKey &&
        (cardDemoMountedRef.current || paymentElementRef.current)
      ) {
        return;
      }
      if (inFlightKeyRef.current === cardMountKey) {
        return;
      }

      cleanupStripeElement("key_changed");
      const gen = cardGenRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;
      inFlightKeyRef.current = cardMountKey;
      setCardLoading(true);
      setError(null);

      void (async () => {
        let waitingForElementReady = false;
        try {
          const latest = latestRef.current;
          const allocFields = latest.buildAllocationRequestFields();
          const res = await api<{
            payment_id: string;
            client_secret?: string;
            publishable_key?: string;
            stripe_account?: string | null;
            amount_cents: number;
            is_demo: boolean;
            already_succeeded?: boolean;
            balance_due_cents?: number;
          }>(
            "POST",
            `/api/tickets/${encodeURIComponent(activeTicketId)}/payments/stripe/intent`,
            {
              amount_cents: activeAmountCents,
              ...allocFields,
              idempotency_key: `card_${activeTicketId}_${generateUuid()}`,
            },
            { signal: controller.signal },
          );

          if (cancelled || controller.signal.aborted || gen !== cardGenRef.current) return;

          if (res.already_succeeded) {
            inFlightKeyRef.current = null;
            mountedKeyRef.current = null;
            setCardLoading(false);
            setCompleted({
              paymentId: res.payment_id,
              invoiceIdentifier: latest.isAllUnpaid
                ? `${latest.plannedAllocations.length} Invoices`
                : latest.selectedInvoice?.identifier ?? null,
              allocationsSummary: latest.isAllUnpaid ? latest.allocationsSummaryText : null,
              method: "stripe_card",
              amountCents: res.amount_cents,
              remainingBalanceCents:
                res.balance_due_cents ?? Math.max(0, latest.balanceDueCents - res.amount_cents),
              invoiceRemainingBalanceCents: Math.max(0, latest.targetBalanceCents - res.amount_cents),
              queuedOffline: false,
            });
            await latest.onPaymentRecorded();
            return;
          }

          setCardPaymentId(res.payment_id);
          setCardIntentAmount(res.amount_cents);
          setCardDemoMode(Boolean(res.is_demo));

          if (res.is_demo) {
            inFlightKeyRef.current = null;
            mountedKeyRef.current = cardMountKey;
            cardDemoMountedRef.current = true;
            setCardReady(true);
            setCardLoading(false);
            return;
          }

          const pubKey = (res.publishable_key || "").trim();
          const clientSecret = (res.client_secret || "").trim();
          if (!pubKey || !clientSecret) {
            inFlightKeyRef.current = null;
            mountedKeyRef.current = null;
            setCardLoading(false);
            setError("Stripe Card form is unavailable. Missing publishable key or client secret.");
            return;
          }

          let stripe: StripeJsInstance;
          try {
            stripe = await loadStripeJs(pubKey, res.stripe_account);
          } catch (loadErr) {
            if (cancelled || controller.signal.aborted || gen !== cardGenRef.current) return;
            throw new Error((loadErr as Error)?.message || "Failed to load Stripe.js.");
          }

          if (cancelled || controller.signal.aborted || gen !== cardGenRef.current) return;
          stripeRef.current = stripe;

          let paymentEl: StripePaymentElement;
          try {
            const isDark = document.documentElement.getAttribute("data-theme") === "dark";
            const elements = stripe.elements({
              clientSecret,
              appearance: {
                theme: isDark ? "night" : "stripe",
              },
            });
            elementsRef.current = elements;
            paymentEl = elements.create("payment", {
              layout: "tabs",
              paymentMethodOrder: ["card"],
              wallets: { link: "never" },
            });
          } catch (createErr) {
            if (cancelled || controller.signal.aborted || gen !== cardGenRef.current) return;
            elementsRef.current = null;
            throw new Error(
              (createErr as Error)?.message || "Unable to initialize Stripe Payment Element.",
            );
          }

          if (cancelled || controller.signal.aborted || gen !== cardGenRef.current) {
            try {
              paymentEl.destroy();
            } catch {
              // ignore cleanup error
            }
            return;
          }

          paymentElementRef.current = paymentEl;
          mountedKeyRef.current = cardMountKey;
          waitingForElementReady = true;

          paymentEl.on("ready", () => {
            if (cancelled || controller.signal.aborted || gen !== cardGenRef.current) return;
            inFlightKeyRef.current = null;
            setCardReady(true);
            setCardLoading(false);
          });

          paymentEl.on("loaderror", (event?: unknown) => {
            if (cancelled || controller.signal.aborted || gen !== cardGenRef.current) return;
            const errMsg =
              (event as { error?: { message?: string; code?: string } } | undefined)?.error?.message ||
              "Unable to load Stripe Card form. Check your Stripe configuration and network.";
            inFlightKeyRef.current = null;
            mountedKeyRef.current = null;
            if (paymentElementRef.current === paymentEl) {
              try {
                paymentEl.unmount();
              } catch {
                // ignore unmount error
              }
              try {
                paymentEl.destroy();
              } catch {
                // ignore destroy error
              }
              paymentElementRef.current = null;
            }
            elementsRef.current = null;
            setCardReady(false);
            setCardLoading(false);
            setError(errMsg);
          });

          try {
            if (!cardMountRef.current) {
              throw new Error("Stripe Card mount container is not ready. Please reopen the Card tab.");
            }
            paymentEl.mount(cardMountRef.current);
          } catch (mountErr) {
            waitingForElementReady = false;
            try {
              paymentEl.destroy();
            } catch {
              // ignore destroy error
            }
            if (paymentElementRef.current === paymentEl) {
              paymentElementRef.current = null;
            }
            elementsRef.current = null;
            mountedKeyRef.current = null;
            throw new Error(
              (mountErr as Error)?.message || "Unable to mount Stripe Card input field.",
            );
          }
        } catch (err) {
          if (
            cancelled ||
            controller.signal.aborted ||
            gen !== cardGenRef.current ||
            (err as { name?: string } | null)?.name === "AbortError"
          ) {
            return;
          }
          inFlightKeyRef.current = null;
          mountedKeyRef.current = null;
          setCardReady(false);
          setCardLoading(false);
          setError((err as Error)?.message || "Unable to start Stripe card payment.");
        } finally {
          if (
            !waitingForElementReady &&
            !cancelled &&
            !controller.signal.aborted &&
            gen === cardGenRef.current
          ) {
            inFlightKeyRef.current = null;
            setCardLoading(false);
          }
        }
      })();
    }, 350);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      cleanupStripeElement("effect_key_change");
    };
  }, [cardMountKey]);

  // Create Stripe QR Checkout Session when on Scan QR tab
  const generateQrSession = useCallback(async () => {
    if (!open || activeTab !== "qr" || isOffline || completed) return;
    if (amountValidationError || amountCents < 50) return;
    if (!isDemo && !stripeConfigured) return;

    setQrLoading(true);
    setError(null);
    setQrCopied(false);

    try {
      const allocFields = buildAllocationRequestFields();
      const res = await api<{
        already_succeeded?: boolean;
        reused?: boolean;
        payment_id: string;
        session_id: string;
        checkout_url?: string;
        amount_cents: number;
        balance_due_cents?: number;
        is_demo?: boolean;
      }>("POST", `/api/tickets/${encodeURIComponent(ticketId)}/payments/stripe/qr-session`, {
        amount_cents: amountCents,
        ...allocFields,
      });
      if (res.already_succeeded) {
        setCompleted({
          paymentId: res.payment_id,
          invoiceIdentifier: isAllUnpaid ? `${plannedAllocations.length} Invoices` : selectedInvoice?.identifier ?? null,
          allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
          method: "stripe_qr",
          amountCents: res.amount_cents || amountCents,
          remainingBalanceCents:
            res.balance_due_cents ?? Math.max(0, balanceDueCents - (res.amount_cents || amountCents)),
          invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - (res.amount_cents || amountCents)),
          queuedOffline: false,
        });
        await onPaymentRecorded();
        return;
      }
      setQrPaymentId(res.payment_id);
      setQrCheckoutUrl(res.checkout_url || null);
      setQrAmountCents(res.amount_cents);
      setQrTargetKey(selectedTarget);
      setQrDemoMode(Boolean(res.is_demo));
    } catch (err) {
      setError((err as Error).message || "Unable to create QR payment link.");
    } finally {
      setQrLoading(false);
    }
  }, [
    open,
    activeTab,
    isOffline,
    completed,
    amountValidationError,
    amountCents,
    isDemo,
    stripeConfigured,
    ticketId,
    selectedTarget,
    buildAllocationRequestFields,
  ]);

  useEffect(() => {
    if (!open || activeTab !== "qr" || isOffline || completed) return;
    if (amountValidationError || amountCents < 50) return;
    if (!isDemo && !stripeConfigured) return;
    if (qrCheckoutUrl && qrAmountCents === amountCents && qrTargetKey === selectedTarget) return;
    const timer = window.setTimeout(() => {
      void generateQrSession();
    }, 350);
    return () => window.clearTimeout(timer);
  }, [
    open,
    activeTab,
    amountCents,
    selectedTarget,
    isOffline,
    completed,
    amountValidationError,
    isDemo,
    stripeConfigured,
    qrCheckoutUrl,
    qrAmountCents,
    qrTargetKey,
    generateQrSession,
  ]);

  // Poll QR payment status every 3 seconds while Scan QR tab is open
  useEffect(() => {
    if (!open || activeTab !== "qr" || !qrPaymentId || completed || isOffline) return;
    let active = true;

    const poll = async () => {
      try {
        const res = await api<{
          payment: TicketPaymentRecord;
          balance_due_cents: number;
        }>("GET", `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(qrPaymentId)}/status`);
        if (!active) return;
        if (res.payment?.status === "succeeded") {
          setCompleted({
            paymentId: res.payment.id,
            invoiceIdentifier: isAllUnpaid
              ? `${plannedAllocations.length} Invoices`
              : selectedInvoice?.identifier ?? null,
            allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
            method: "stripe_qr",
            amountCents: res.payment.amount_cents,
            remainingBalanceCents: res.balance_due_cents ?? Math.max(0, balanceDueCents - res.payment.amount_cents),
            invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - res.payment.amount_cents),
            queuedOffline: false,
          });
          await onPaymentRecorded();
        }
      } catch {
        // Keep polling quietly on transient network hiccups
      }
    };

    const interval = window.setInterval(() => {
      void poll();
    }, 3000);

    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [
    open,
    activeTab,
    qrPaymentId,
    completed,
    isOffline,
    ticketId,
    balanceDueCents,
    targetBalanceCents,
    selectedInvoice,
    isAllUnpaid,
    plannedAllocations.length,
    allocationsSummaryText,
    onPaymentRecorded,
  ]);

  const handleConfirmCard = async () => {
    if (!cardPaymentId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      if (cardDemoMode) {
        const res = await api<{ payment: TicketPaymentRecord; balance_due_cents: number }>(
          "POST",
          `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(cardPaymentId)}/demo-confirm`,
          {},
        );
        setCompleted({
          paymentId: res.payment.id,
          invoiceIdentifier: isAllUnpaid
            ? `${plannedAllocations.length} Invoices`
            : selectedInvoice?.identifier ?? null,
          allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
          method: "stripe_card",
          amountCents: res.payment.amount_cents,
          remainingBalanceCents: res.balance_due_cents ?? 0,
          invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - res.payment.amount_cents),
          queuedOffline: false,
        });
        await onPaymentRecorded();
        return;
      }

      if (!stripeRef.current || !elementsRef.current) {
        setError("Card input is still loading. Please wait a moment.");
        return;
      }

      const result = await stripeRef.current.confirmPayment({
        elements: elementsRef.current,
        redirect: "if_required",
      });

      if (result.error) {
        setError(result.error.message || "Card payment was declined.");
        return;
      }

      const statusRes = await api<{ payment: TicketPaymentRecord; balance_due_cents: number }>(
        "GET",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(cardPaymentId)}/status`,
      );

      setCompleted({
        paymentId: statusRes.payment.id,
        invoiceIdentifier: isAllUnpaid
          ? `${plannedAllocations.length} Invoices`
          : selectedInvoice?.identifier ?? null,
        allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
        method: "stripe_card",
        amountCents: statusRes.payment.amount_cents,
        remainingBalanceCents: statusRes.balance_due_cents ?? Math.max(0, balanceDueCents - statusRes.payment.amount_cents),
        invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - statusRes.payment.amount_cents),
        queuedOffline: false,
      });
      await onPaymentRecorded();
    } catch (err) {
      setError((err as Error).message || "Unable to complete card payment.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDemoConfirmQr = async () => {
    if (!qrPaymentId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api<{ payment: TicketPaymentRecord; balance_due_cents: number }>(
        "POST",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(qrPaymentId)}/demo-confirm`,
        {},
      );
      setCompleted({
        paymentId: res.payment.id,
        invoiceIdentifier: isAllUnpaid
          ? `${plannedAllocations.length} Invoices`
          : selectedInvoice?.identifier ?? null,
        allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
        method: "stripe_qr",
        amountCents: res.payment.amount_cents,
        remainingBalanceCents: res.balance_due_cents ?? 0,
        invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - res.payment.amount_cents),
        queuedOffline: false,
      });
      await onPaymentRecorded();
    } catch (err) {
      setError((err as Error).message || "Unable to simulate QR payment.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordCash = async () => {
    if (submitting) return;
    if (amountValidationError) {
      setError(amountValidationError);
      return;
    }
    if (cashTenderedCents < amountCents) {
      setError("Amount Received must be at least the Amount to Collect.");
      return;
    }

    setSubmitting(true);
    setError(null);
    const idempotencyKey = generateUuid();
    const allocFields = buildAllocationRequestFields();
    const targetLabel = isAllUnpaid
      ? `All Unpaid (${plannedAllocations.length} invoices) on ${jobIdentifier}`
      : selectedInvoice?.identifier || jobIdentifier;

    const queueCashOffline = async () => {
      await enqueueOfflinePaymentMutation({
        ticketId,
        invoiceId: isAllUnpaid ? null : selectedInvoiceId,
        allocationMode: allocFields.allocation_mode,
        allocations: allocFields.allocations,
        method: "cash",
        amount_cents: amountCents,
        tendered_cents: cashTenderedCents,
        change_due_cents: changeDueCents,
        notes: cashNotes.trim() || null,
        idempotencyKey,
        label: `Cash payment (${formatMoney(amountCents, currencySymbol)}) on ${targetLabel}`,
      });
      setCompleted({
        paymentId: null,
        invoiceIdentifier: isAllUnpaid ? `${plannedAllocations.length} Invoices` : selectedInvoice?.identifier ?? null,
        allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
        method: "cash",
        amountCents,
        tenderedCents: cashTenderedCents,
        changeDueCents,
        remainingBalanceCents: Math.max(0, balanceDueCents - amountCents),
        invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - amountCents),
        queuedOffline: true,
      });
      await onPaymentRecorded();
    };

    try {
      if (isOffline || (typeof navigator !== "undefined" && navigator.onLine === false)) {
        await queueCashOffline();
        return;
      }

      const res = await api<{ payment: TicketPaymentRecord; balance_due_cents: number }>(
        "POST",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/offline`,
        {
          ...allocFields,
          method: "cash",
          amount_cents: amountCents,
          tendered_cents: cashTenderedCents,
          notes: cashNotes.trim() || undefined,
          idempotency_key: idempotencyKey,
        },
      );
      setCompleted({
        paymentId: res.payment.id,
        invoiceIdentifier: isAllUnpaid ? `${plannedAllocations.length} Invoices` : selectedInvoice?.identifier ?? null,
        allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
        method: "cash",
        amountCents: res.payment.amount_cents,
        tenderedCents: res.payment.tendered_cents,
        changeDueCents: res.payment.change_due_cents,
        remainingBalanceCents: res.balance_due_cents ?? Math.max(0, balanceDueCents - res.payment.amount_cents),
        invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - res.payment.amount_cents),
        queuedOffline: false,
      });
      await onPaymentRecorded();
    } catch (err) {
      const isNetErr = err instanceof TypeError || (typeof navigator !== "undefined" && navigator.onLine === false);
      if (isNetErr) {
        await queueCashOffline();
      } else {
        setError((err as Error).message || "Failed to record cash payment.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCheckFileSelected = async (file: File | null | undefined) => {
    if (!file) return;
    setCompressingPhoto(true);
    setError(null);
    try {
      const compressed = await compressImageFile(file);
      setCheckPhoto(compressed);
    } catch (err) {
      setError((err as Error).message || "Could not process check photo.");
    } finally {
      setCompressingPhoto(false);
    }
  };

  const handleRecordCheck = async () => {
    if (submitting) return;
    if (amountValidationError) {
      setError(amountValidationError);
      return;
    }
    const trimmedCheck = checkNumber.trim();
    if (!trimmedCheck) {
      setError("Check number is required.");
      return;
    }

    setSubmitting(true);
    setError(null);
    const idempotencyKey = generateUuid();
    const allocFields = buildAllocationRequestFields();
    const targetLabel = isAllUnpaid
      ? `All Unpaid (${plannedAllocations.length} invoices) on ${jobIdentifier}`
      : selectedInvoice?.identifier || jobIdentifier;

    const queueCheckOffline = async () => {
      await enqueueOfflinePaymentMutation({
        ticketId,
        invoiceId: isAllUnpaid ? null : selectedInvoiceId,
        allocationMode: allocFields.allocation_mode,
        allocations: allocFields.allocations,
        method: "check",
        amount_cents: amountCents,
        check_number: trimmedCheck,
        notes: checkNotes.trim() || null,
        checkPhotoBlob: checkPhoto?.blob ?? null,
        checkPhotoPreviewDataUrl: checkPhoto?.dataUrl ?? null,
        idempotencyKey,
        label: `Check #${trimmedCheck} (${formatMoney(amountCents, currencySymbol)}) on ${targetLabel}`,
      });
      setCompleted({
        paymentId: null,
        invoiceIdentifier: isAllUnpaid ? `${plannedAllocations.length} Invoices` : selectedInvoice?.identifier ?? null,
        allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
        method: "check",
        amountCents,
        checkNumber: trimmedCheck,
        remainingBalanceCents: Math.max(0, balanceDueCents - amountCents),
        invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - amountCents),
        queuedOffline: true,
      });
      await onPaymentRecorded();
    };

    try {
      if (isOffline || (typeof navigator !== "undefined" && navigator.onLine === false)) {
        await queueCheckOffline();
        return;
      }

      let data: { payment: TicketPaymentRecord; balance_due_cents: number };
      if (checkPhoto?.blob) {
        const form = new FormData();
        const ext = checkPhoto.mimeType.includes("png") ? "png" : checkPhoto.mimeType.includes("webp") ? "webp" : "jpg";
        if (!isAllUnpaid && selectedInvoiceId) form.append("invoice_id", selectedInvoiceId);
        form.append("allocation_mode", allocFields.allocation_mode);
        if (allocFields.allocations && allocFields.allocations.length > 0) {
          form.append("allocations", JSON.stringify(allocFields.allocations));
        }
        form.append("method", "check");
        form.append("amount_cents", String(amountCents));
        form.append("check_number", trimmedCheck);
        if (checkNotes.trim()) form.append("notes", checkNotes.trim());
        form.append("idempotency_key", idempotencyKey);
        form.append("file", checkPhoto.blob, `check-${trimmedCheck}.${ext}`);

        const res = await fetch(`/api/tickets/${encodeURIComponent(ticketId)}/payments/offline`, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "X-Requested-With": "RikinSPA",
            "X-Idempotency-Key": idempotencyKey,
          },
          body: form,
        });
        const parsed = (await res.json().catch(() => ({}))) as {
          error?: string;
          payment?: TicketPaymentRecord;
          balance_due_cents?: number;
        };
        if (!res.ok || !parsed.payment) {
          throw new Error(parsed.error || `Server error (${res.status})`);
        }
        data = {
          payment: parsed.payment,
          balance_due_cents: parsed.balance_due_cents ?? Math.max(0, balanceDueCents - parsed.payment.amount_cents),
        };
      } else {
        data = await api<{ payment: TicketPaymentRecord; balance_due_cents: number }>(
          "POST",
          `/api/tickets/${encodeURIComponent(ticketId)}/payments/offline`,
          {
            ...allocFields,
            method: "check",
            amount_cents: amountCents,
            check_number: trimmedCheck,
            notes: checkNotes.trim() || undefined,
            idempotency_key: idempotencyKey,
          },
        );
      }

      setCompleted({
        paymentId: data.payment.id,
        invoiceIdentifier: isAllUnpaid ? `${plannedAllocations.length} Invoices` : selectedInvoice?.identifier ?? null,
        allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
        method: "check",
        amountCents: data.payment.amount_cents,
        checkNumber: data.payment.check_number,
        remainingBalanceCents: data.balance_due_cents,
        invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - data.payment.amount_cents),
        queuedOffline: false,
      });
      await onPaymentRecorded();
    } catch (err) {
      const isNetErr = err instanceof TypeError || (typeof navigator !== "undefined" && navigator.onLine === false);
      if (isNetErr) {
        await queueCheckOffline();
      } else {
        setError((err as Error).message || "Failed to record check payment.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordExternal = async () => {
    if (submitting || amountValidationError) return;
    if (!isAllUnpaid && !selectedInvoiceId) {
      setError("Select an issued invoice before recording a prior/external payment.");
      return;
    }
    if (externalNotes.trim().length < 2) {
      setError("Notes are required (e.g. Zelle ref #, wire #, or office check date).");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const idempotencyKey = generateUuid();
      const collectedAt = externalDate ? `${externalDate}T12:00:00.000Z` : undefined;
      const allocFields = buildAllocationRequestFields();
      const data = await api<{ payment: TicketPaymentRecord; balance_due_cents: number }>(
        "POST",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/external`,
        {
          ...allocFields,
          amount_cents: amountCents,
          notes: externalNotes.trim(),
          collected_at: collectedAt,
          idempotency_key: idempotencyKey,
        },
      );
      setCompleted({
        paymentId: data.payment.id,
        invoiceIdentifier: isAllUnpaid ? `${plannedAllocations.length} Invoices` : selectedInvoice?.identifier ?? null,
        allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
        method: "external",
        amountCents: data.payment.amount_cents,
        remainingBalanceCents: data.balance_due_cents,
        invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - data.payment.amount_cents),
        queuedOffline: false,
      });
      await onPaymentRecorded();
    } catch (err) {
      setError((err as Error).message || "Failed to record prior/external payment.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleApplyCustomerCredit = async () => {
    if (submitting || amountValidationError) return;
    if (!isAllUnpaid && !selectedInvoiceId) {
      setError("Select an issued invoice before applying an account credit.");
      return;
    }
    if (!selectedCreditId || !selectedCredit) {
      setError("Select a customer credit memo to apply.");
      return;
    }
    if (amountCents > selectedCredit.remaining_cents) {
      setError(
        `Amount exceeds this credit memo's remaining balance of ${formatMoney(selectedCredit.remaining_cents, currencySymbol)}.`,
      );
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const allocFields = buildAllocationRequestFields();
      const data = await api<{ payment: TicketPaymentRecord; balance_due_cents: number }>(
        "POST",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/apply-credit`,
        {
          ...allocFields,
          credit_id: selectedCreditId,
          amount_cents: amountCents,
          notes: creditNotes.trim() || undefined,
        },
      );
      setCompleted({
        paymentId: data.payment.id,
        invoiceIdentifier: isAllUnpaid ? `${plannedAllocations.length} Invoices` : selectedInvoice?.identifier ?? null,
        allocationsSummary: isAllUnpaid ? allocationsSummaryText : null,
        method: "customer_credit",
        amountCents: data.payment.amount_cents,
        remainingBalanceCents: data.balance_due_cents,
        invoiceRemainingBalanceCents: Math.max(0, targetBalanceCents - data.payment.amount_cents),
        queuedOffline: false,
      });
      await onPaymentRecorded();
    } catch (err) {
      setError((err as Error).message || "Failed to apply customer account credit.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSendReceipt = async () => {
    if (!completed?.paymentId || sendingReceipt) return;
    setSendingReceipt(true);
    setReceiptFeedback(null);
    setError(null);
    try {
      const res = await api<{ ok: boolean; message: string }>(
        "POST",
        `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(completed.paymentId)}/receipt`,
        {},
      );
      setReceiptFeedback(res.message || `Receipt sent to ${customerEmail}.`);
    } catch (err) {
      setError((err as Error).message || "Could not send receipt email.");
    } finally {
      setSendingReceipt(false);
    }
  };

  const handleCopyQrLink = async () => {
    if (!qrCheckoutUrl) return;
    try {
      await navigator.clipboard.writeText(qrCheckoutUrl);
      setQrCopied(true);
      window.setTimeout(() => setQrCopied(false), 2500);
    } catch {
      setError("Could not copy payment link.");
    }
  };

  const handleCancelTapToPay = async () => {
    if (!tapActive || tapCanceling) return;
    setTapCanceling(true);
    try {
      await window.RikinTerminal?.cancelTapToPay?.();
    } catch {
      // Ignore bridge cancellation errors; startTapToPay promise settles the session
    } finally {
      setTapCanceling(false);
    }
  };

  const handleTapToCharge = async () => {
    if (submitting || tapActive) return;
    if (amountValidationError) {
      setError(amountValidationError);
      return;
    }
    if (amountCents < 50) {
      setError("Tap to Pay payments must be at least $0.50.");
      return;
    }
    if (!isDemo && !stripeConfigured) {
      setError("Stripe is not configured. Ask an Admin to connect Stripe in Settings → Payments.");
      return;
    }

    setSubmitting(true);
    setTapActive(true);
    setTapCanceling(false);
    setTapStage("initializing");
    setTapStatusMessage(null);
    setError(null);

    try {
      const authToken = getAuthToken();
      const allocFields = buildAllocationRequestFields();

      // 1. Warm-init native Terminal bridge on live tickets
      if (!isDemo && typeof window.RikinTerminal?.initTerminal === "function") {
        await window.RikinTerminal.initTerminal(window.location.origin, authToken || "");
      }

      // 2. Create server-side Stripe Terminal PaymentIntent (with credentials: 'include')
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Requested-With": "Rikin",
      };
      if (authToken) {
        headers.Authorization = `Bearer ${authToken}`;
      }
      const res = await fetch("/api/terminal/payment-intent", {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({
          ticket_id: ticketId,
          invoice_id: isAllUnpaid ? "all_unpaid" : selectedInvoiceId || undefined,
          allocation_mode: allocFields.allocation_mode,
          allocations: allocFields.allocations,
          amount_cents: amountCents,
          idempotency_key: `terminal_${ticketId}_${generateUuid()}`,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        payment_id?: string;
        payment_intent_id?: string;
        client_secret?: string;
        location_id?: string | null;
        amount_cents?: number;
        is_demo?: boolean;
      };
      if (!res.ok) {
        throw new Error(data.error || `Unable to start Tap to Pay (${res.status}).`);
      }

      // Demo ticket isolation: simulate locally via demo-confirm without invoking the native NFC reader
      if (isDemo || data.is_demo) {
        if (!data.payment_id) {
          throw new Error("Demo payment could not be initialized.");
        }
        setTapStage("processing");
        await api<{ payment: TicketPaymentRecord; balance_due_cents: number }>(
          "POST",
          `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(data.payment_id)}/demo-confirm`,
          {},
        );
        await onPaymentRecorded();
        onClose();
        return;
      }

      // 3. Require configured Terminal Location ID from server settings
      if (!data.location_id) {
        setError(
          "No Stripe Terminal Location is configured yet. Ask an Admin to set a Terminal Location in Settings → Payments.",
        );
        return;
      }

      if (!data.client_secret) {
        throw new Error("Stripe Terminal client secret was not returned by the server.");
      }

      if (typeof window.RikinTerminal?.startTapToPay !== "function") {
        throw new Error("Tap to Pay is not available on this device.");
      }

      // 4. Hand off to native Rikin Field Android Tap to Pay reader
      setTapStage((prev) => (prev === "idle" ? "discovering" : prev));
      const result = await window.RikinTerminal.startTapToPay(
        String(data.payment_id || ""),
        data.client_secret,
        data.location_id,
        false,
      );

      // 5. Refresh ticket payments and close modal immediately upon succeeded status
      if (result?.status === "succeeded") {
        setTapStage("processing");
        if (data.payment_id) {
          try {
            await api<{ payment: TicketPaymentRecord; balance_due_cents: number }>(
              "GET",
              `/api/tickets/${encodeURIComponent(ticketId)}/payments/${encodeURIComponent(data.payment_id)}/status`,
            );
          } catch {
            // Webhook will also settle the ledger; proceed with ticket refresh
          }
        }
        await onPaymentRecorded();
        onClose();
        return;
      }

      if (result?.status === "canceled") {
        return;
      }

      if (result?.message) {
        setError(result.message);
      }
    } catch (err) {
      const bridgeErr = err as { canceled?: boolean; cancelled?: boolean; message?: string } | null;
      // 6. On user cancellation, reset silently without an error banner
      if (bridgeErr?.canceled || bridgeErr?.cancelled) {
        return;
      }
      setError(bridgeErr?.message || "Tap to Pay could not be completed. Please try again.");
    } finally {
      setTapActive(false);
      setTapCanceling(false);
      setTapStage("idle");
      setTapStatusMessage(null);
      setSubmitting(false);
    }
  };

  const renderStickyFooterCta = () => {
    if (activeTab === "tap_to_pay" && tapToPaySupported) {
      if (!isDemo && !stripeConfigured) return null;
      if (tapActive) {
        return (
          <button
            type="button"
            class="btn pay-submit-btn"
            disabled={tapCanceling}
            onClick={() => void handleCancelTapToPay()}
          >
            {tapCanceling ? <Loader2 size={16} class="spin" /> : <X size={16} />}
            {tapCanceling ? "Canceling Tap to Pay..." : "Cancel"}
          </button>
        );
      }
      return (
        <button
          type="button"
          class="btn btn-primary pay-submit-btn"
          disabled={submitting || Boolean(amountValidationError) || amountCents < 50}
          onClick={() => void handleTapToCharge()}
        >
          <Nfc size={17} />
          {isDemo
            ? `Simulate Tap to Pay · ${formatMoney(amountCents, currencySymbol)}`
            : `Tap to Charge ${formatMoney(amountCents, currencySymbol)}`}
        </button>
      );
    }
    if (activeTab === "card") {
      if (!isDemo && !stripeCardEnabled) return null;
      return (
        <button
          type="button"
          class="btn btn-primary pay-submit-btn"
          disabled={
            submitting ||
            Boolean(amountValidationError) ||
            (cardDemoMode ? !cardPaymentId : cardLoading || !cardReady)
          }
          onClick={() => void handleConfirmCard()}
        >
          {submitting ? <Loader2 size={16} class="spin" /> : <CreditCard size={16} />}
          {submitting
            ? cardDemoMode
              ? "Processing..."
              : "Charging Card..."
            : cardDemoMode
              ? `Simulate Card Charge · ${formatMoney(amountCents, currencySymbol)}`
              : `Charge ${formatMoney(amountCents, currencySymbol)}`}
        </button>
      );
    }
    if (activeTab === "qr") {
      if (!isDemo && !stripeConfigured) return null;
      if (qrCheckoutUrl && qrDemoMode) {
        return (
          <button
            type="button"
            class="btn btn-primary pay-submit-btn"
            disabled={submitting}
            onClick={() => void handleDemoConfirmQr()}
          >
            {submitting ? <Loader2 size={16} class="spin" /> : <CheckCircle2 size={16} />}
            Simulate Customer QR Payment · {formatMoney(qrAmountCents || amountCents, currencySymbol)}
          </button>
        );
      }
      if (!qrCheckoutUrl && !qrLoading) {
        return (
          <button
            type="button"
            class="btn btn-primary pay-submit-btn"
            disabled={Boolean(amountValidationError) || amountCents < 50}
            onClick={() => void generateQrSession()}
          >
            <QrCode size={16} /> Generate QR · {formatMoney(amountCents, currencySymbol)}
          </button>
        );
      }
      return null;
    }
    if (activeTab === "cash") {
      return (
        <button
          type="button"
          class="btn btn-primary pay-submit-btn"
          disabled={submitting || Boolean(amountValidationError) || cashTenderedCents < amountCents}
          onClick={() => void handleRecordCash()}
        >
          {submitting ? <Loader2 size={16} class="spin" /> : <Banknote size={16} />}
          {submitting
            ? "Recording..."
            : `Record Cash · ${formatMoney(amountCents, currencySymbol)}`}
        </button>
      );
    }
    if (activeTab === "check") {
      return (
        <button
          type="button"
          class="btn btn-primary pay-submit-btn"
          disabled={submitting || compressingPhoto || Boolean(amountValidationError) || !checkNumber.trim()}
          onClick={() => void handleRecordCheck()}
        >
          {submitting ? <Loader2 size={16} class="spin" /> : <FileCheck2 size={16} />}
          {submitting
            ? "Recording..."
            : `Record Check · ${formatMoney(amountCents, currencySymbol)}`}
        </button>
      );
    }
    if (activeTab === "external" && showExternalTab) {
      return (
        <button
          type="button"
          class="btn btn-primary pay-submit-btn"
          disabled={
            submitting ||
            Boolean(amountValidationError) ||
            externalNotes.trim().length < 2 ||
            (!isAllUnpaid && !selectedInvoiceId)
          }
          onClick={() => void handleRecordExternal()}
        >
          {submitting ? <Loader2 size={16} class="spin" /> : <Building2 size={16} />}
          {submitting
            ? "Recording..."
            : `Record External · ${formatMoney(amountCents, currencySymbol)}`}
        </button>
      );
    }
    if (activeTab === "credit" && showCreditTab && creditMemos.length > 0) {
      return (
        <button
          type="button"
          class="btn btn-primary pay-submit-btn"
          disabled={
            submitting ||
            Boolean(amountValidationError) ||
            (!isAllUnpaid && !selectedInvoiceId) ||
            !selectedCredit ||
            amountCents > selectedCredit.remaining_cents
          }
          onClick={() => void handleApplyCustomerCredit()}
        >
          {submitting ? <Loader2 size={16} class="spin" /> : <Wallet size={16} />}
          {submitting
            ? "Applying..."
            : `Apply Credit · ${formatMoney(amountCents, currencySymbol)}`}
        </button>
      );
    }
    return null;
  };

  const stickyCta = !completed ? renderStickyFooterCta() : null;

  return (
    <>
      <PortalModal
        open={open}
        title={completed ? "Payment Recorded" : `Collect Payment · ${jobIdentifier}`}
        subtitle={customerName || undefined}
        onClose={() => {
          if (!submitting && !tapActive) onClose();
        }}
        busy={submitting || tapActive}
        size="md"
        testId="collect-payment-modal"
      >
        {completed ? (
          <div class="pay-confirm-screen">
            <div class="pay-confirm-icon">
              <CheckCircle2 size={44} />
            </div>
            <h3 class="pay-confirm-title">
              {completed.queuedOffline ? "Payment Queued Offline" : "Payment Received"}
            </h3>
            <div class="pay-confirm-amount tabular-nums">
              {formatMoney(completed.amountCents, currencySymbol)}
            </div>
            <div class="pay-confirm-meta">
              {completed.invoiceIdentifier && (
                <>
                  <span>{completed.invoiceIdentifier}</span>
                  <span aria-hidden="true">·</span>
                </>
              )}
              <span>{methodLabel(completed.method)}</span>
              {completed.checkNumber && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Check #{completed.checkNumber}</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span class="tabular-nums">
                {completed.remainingBalanceCents <= 0
                  ? "Paid in Full"
                  : completed.invoiceIdentifier &&
                      !completed.allocationsSummary &&
                      completed.invoiceRemainingBalanceCents != null &&
                      completed.invoiceRemainingBalanceCents <= 0
                    ? `${completed.invoiceIdentifier} Paid · Ticket Remaining ${formatMoney(completed.remainingBalanceCents, currencySymbol)}`
                    : `Remaining ${formatMoney(completed.remainingBalanceCents, currencySymbol)}`}
              </span>
            </div>

            {completed.allocationsSummary && (
              <div class="pay-allocation-preview tabular-nums" style={{ marginTop: 8 }}>
                <strong>Applied to:</strong> {completed.allocationsSummary}
              </div>
            )}

            {completed.changeDueCents != null && completed.changeDueCents > 0 && (
              <div class="pay-change-callout tabular-nums">
                Change Due to Customer: <strong>{formatMoney(completed.changeDueCents, currencySymbol)}</strong>
              </div>
            )}

            {completed.queuedOffline && (
              <p class="pay-offline-note">
                Saved locally with a Pending Sync marker. Payment and any captured check photo will upload automatically when back online.
              </p>
            )}

            {error && <div class="pay-inline-error">{error}</div>}
            {receiptFeedback && <div class="pay-inline-success">{receiptFeedback}</div>}

            <div class="pay-confirm-actions">
              {!completed.queuedOffline && completed.paymentId && customerEmail && (
                <button
                  type="button"
                  class="btn"
                  disabled={sendingReceipt}
                  onClick={() => void handleSendReceipt()}
                >
                  {sendingReceipt ? <Loader2 size={15} class="spin" /> : <Mail size={15} />}
                  {sendingReceipt ? "Sending..." : `Send Receipt Email (${customerEmail})`}
                </button>
              )}
              <button type="button" class="btn btn-primary" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <div class="pay-modal-shell">
            <div class="pay-modal-body pay-modal-scroll">
              {/* Multi-Invoice Selector (includes All Unpaid Invoices option when 2+ unpaid) */}
              {activeInvoices.length > 1 && (
                <div class="form-group pay-invoice-selector">
                  <label htmlFor="collect-invoice-select">Apply to Invoice</label>
                  <select
                    id="collect-invoice-select"
                    value={selectedTarget || ""}
                    disabled={tapActive}
                    onChange={(e) => handleSelectTarget((e.target as HTMLSelectElement).value)}
                  >
                    {unpaidInvoices.length >= 2 && (
                      <option value={ALL_UNPAID_INVOICES_VALUE}>
                        All Unpaid Invoices ({unpaidInvoices.length} · {formatMoney(totalUnpaidCents, currencySymbol)} due)
                      </option>
                    )}
                    {activeInvoices.map((inv) => {
                      const isPaid = inv.balance_due_cents <= 0;
                      const suffix = isPaid
                        ? `Paid (${formatMoney(inv.total_cents, currencySymbol)})`
                        : `${formatMoney(inv.balance_due_cents, currencySymbol)} due`;
                      return (
                        <option key={inv.id} value={inv.id} disabled={isPaid}>
                          {inv.identifier} — {suffix}
                        </option>
                      );
                    })}
                  </select>
                </div>
              )}

              {/* Financial Summary Strip */}
              <div class="pay-summary-strip">
                <div class="pay-summary-metric">
                  <span class="pay-metric-label">
                    {selectedInvoice ? `${selectedInvoice.identifier} Total` : "Ticket Total"}
                  </span>
                  <strong class="pay-metric-val tabular-nums">{formatMoney(targetTotalCents, currencySymbol)}</strong>
                </div>
                <div class="pay-summary-metric">
                  <span class="pay-metric-label">Paid</span>
                  <strong class="pay-metric-val tabular-nums">{formatMoney(targetPaidCents, currencySymbol)}</strong>
                </div>
                <div class="pay-summary-metric">
                  <span class="pay-metric-label">Balance Due</span>
                  <strong class="pay-metric-val is-due tabular-nums">{formatMoney(targetBalanceCents, currencySymbol)}</strong>
                </div>
              </div>

              {/* Editable Amount to Collect */}
              <div class="pay-amount-row">
                <div class="form-group" style={{ marginBottom: 0, flex: 1 }}>
                  <label htmlFor="collect-amount-input">Amount to Collect ({currencySymbol})</label>
                  <div class="pay-currency-input">
                    <span class="pay-currency-prefix">{currencySymbol}</span>
                    <input
                      id="collect-amount-input"
                      type="text"
                      inputMode="decimal"
                      disabled={tapActive}
                      value={amountInput}
                      onInput={(e) => {
                        setAmountInput((e.target as HTMLInputElement).value);
                        setError(null);
                      }}
                      placeholder="0.00"
                      class="tabular-nums"
                    />
                  </div>
                </div>
                {targetBalanceCents >= 100 && (
                  <div class="pay-amount-presets">
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={tapActive}
                      onClick={() => {
                        setAmountInput((targetBalanceCents / 100).toFixed(2));
                        setError(null);
                      }}
                    >
                      Full
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={tapActive}
                      onClick={() => {
                        setAmountInput((Math.round(targetBalanceCents / 2) / 100).toFixed(2));
                        setError(null);
                      }}
                    >
                      50%
                    </button>
                  </div>
                )}
              </div>

              {/* Live FIFO Split Preview for All Unpaid */}
              {isAllUnpaid && plannedAllocations.length > 0 && (
                <div class="pay-allocation-preview tabular-nums" role="status">
                  <strong>Applies to:</strong> {allocationsSummaryText}
                </div>
              )}

              {isOffline && (
                <div class="pay-offline-banner" role="status">
                  <WifiOff size={15} />
                  <span>Internet connection required for Stripe. Cash and Check payments work offline.</span>
                </div>
              )}

              {isDemo && (
                <div class="pay-demo-banner" role="status">
                  <span>Demo ticket — Stripe payments simulate confirmation locally and never affect revenue reports.</span>
                </div>
              )}

              {/* Prominent Native Tap to Pay Tab (shown ONLY when window.RikinTerminal is supported) */}
              {tapToPaySupported && (
                <div class="pay-method-tabs-tap-row" role="tablist" aria-label="Contactless Tap to Pay">
                  <button
                    type="button"
                    role="tab"
                    data-testid="pay-tab-tap-to-pay"
                    aria-selected={activeTab === "tap_to_pay"}
                    disabled={isOffline || tapActive}
                    class={`pay-tab-btn pay-tab-btn-tap-primary${activeTab === "tap_to_pay" ? " is-active" : ""}`}
                    onClick={() => {
                      setError(null);
                      setActiveTab("tap_to_pay");
                    }}
                  >
                    <Nfc size={17} />
                    <span>Tap to Pay</span>
                  </button>
                </div>
              )}

              {/* 4 Core Payment Method Tabs in Single 4-Column Row */}
              <div class="pay-method-tabs pay-method-tabs-core" role="tablist" aria-label="Payment method">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "card"}
                  disabled={isOffline || tapActive}
                  class={`pay-tab-btn${activeTab === "card" ? " is-active" : ""}`}
                  onClick={() => {
                    setError(null);
                    setActiveTab("card");
                  }}
                >
                  <CreditCard size={15} />
                  <span>Card</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "qr"}
                  disabled={isOffline || tapActive}
                  class={`pay-tab-btn${activeTab === "qr" ? " is-active" : ""}`}
                  onClick={() => {
                    setError(null);
                    setActiveTab("qr");
                  }}
                >
                  <QrCode size={15} />
                  <span>Scan QR</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "cash"}
                  disabled={tapActive}
                  class={`pay-tab-btn${activeTab === "cash" ? " is-active" : ""}`}
                  onClick={() => {
                    setError(null);
                    setActiveTab("cash");
                  }}
                >
                  <Banknote size={15} />
                  <span>Cash</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "check"}
                  disabled={tapActive}
                  class={`pay-tab-btn${activeTab === "check" ? " is-active" : ""}`}
                  onClick={() => {
                    setError(null);
                    setActiveTab("check");
                  }}
                >
                  <FileCheck2 size={15} />
                  <span>Check</span>
                </button>
              </div>

              {/* Compact Secondary Row for Office-Only Methods (External / Account Credit) */}
              {(showExternalTab || showCreditTab) && (
                <div class="pay-method-tabs-secondary" role="tablist" aria-label="Office payment options">
                  {showExternalTab && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "external"}
                      disabled={tapActive}
                      class={`pay-tab-btn pay-tab-btn-secondary${activeTab === "external" ? " is-active" : ""}`}
                      onClick={() => {
                        setError(null);
                        setActiveTab("external");
                      }}
                    >
                      <Building2 size={14} />
                      <span>External / Prior</span>
                    </button>
                  )}
                  {showCreditTab && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "credit"}
                      disabled={tapActive}
                      class={`pay-tab-btn pay-tab-btn-secondary${activeTab === "credit" ? " is-active" : ""}`}
                      onClick={() => {
                        setError(null);
                        setActiveTab("credit");
                      }}
                    >
                      <Wallet size={14} />
                      <span>Account Credit</span>
                    </button>
                  )}
                </div>
              )}

              {error && <div class="pay-inline-error" role="alert">{error}</div>}
              {!error && amountValidationError && <div class="pay-inline-error">{amountValidationError}</div>}

              {/* TAB 0: NATIVE ANDROID TAP TO PAY */}
              {activeTab === "tap_to_pay" && tapToPaySupported && (
                <div class="pay-tab-panel" data-testid="pay-panel-tap-to-pay">
                  {!isDemo && !stripeConfigured ? (
                    <div class="pay-config-notice">
                      <p>
                        Tap to Pay requires Stripe to be connected in{" "}
                        <em>Settings → Payments</em> along with a configured Terminal Location.
                      </p>
                    </div>
                  ) : tapActive ? (
                    <div class="pay-tap-status-card" role="status" aria-live="polite">
                      <div class="pay-tap-status-icon">
                        {tapStage === "waiting_for_tap" ? (
                          <Nfc size={30} />
                        ) : (
                          <Loader2 size={28} class="spin" />
                        )}
                      </div>
                      <div class="pay-tap-status-copy">
                        <strong class="pay-tap-status-title">
                          {getTapToPayStageCopy(tapStage).title}
                        </strong>
                        <p class="pay-tap-status-sub">
                          {tapStatusMessage || getTapToPayStageCopy(tapStage).subtitle}
                        </p>
                        <div class="pay-tap-status-amount tabular-nums">
                          Charging {formatMoney(amountCents, currencySymbol)}
                        </div>
                      </div>
                      <button
                        type="button"
                        class="btn btn-sm pay-tap-inline-cancel"
                        disabled={tapCanceling}
                        onClick={() => void handleCancelTapToPay()}
                      >
                        {tapCanceling ? "Canceling…" : "Cancel"}
                      </button>
                    </div>
                  ) : (
                    <div class="pay-tap-ready-card">
                      <div class="pay-tap-ready-icon">
                        <Nfc size={24} />
                      </div>
                      <div class="pay-tap-ready-copy">
                        <strong>{getTapToPayStageCopy("idle").title}</strong>
                        <p class="text-muted">
                          {isDemo
                            ? "Demo ticket — tapping below simulates a contactless Tap to Pay charge locally without using the NFC reader."
                            : getTapToPayStageCopy("idle").subtitle}
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* TAB 1: CARD */}
              <div class="pay-tab-panel" hidden={activeTab !== "card"}>
                {!isDemo && !stripeCardEnabled && (
                  <div class="pay-config-notice">
                    <p>
                      Embedded Card payments require both a <strong>Stripe Secret Key</strong> and{" "}
                      <strong>Stripe Publishable Key</strong> in <em>Settings → Field Tools &amp; AI → Stripe Online Payments</em>.
                    </p>
                    {stripeConfigured && (
                      <button type="button" class="btn btn-sm" onClick={() => setActiveTab("qr")}>
                        Use Scan QR Instead
                      </button>
                    )}
                  </div>
                )}
                {cardDemoMode && (
                  <div class="pay-demo-card-box">
                    <p class="text-muted" style={{ margin: 0 }}>
                      Demo Stripe Card Element ready for{" "}
                      <strong class="tabular-nums">{formatMoney(cardIntentAmount || amountCents, currencySymbol)}</strong>.
                    </p>
                  </div>
                )}
                <div
                  class="pay-stripe-element-wrap"
                  hidden={(!isDemo && !stripeCardEnabled) || cardDemoMode}
                >
                  <div
                    ref={cardMountRef}
                    key="stripe-card-mount"
                    class="pay-stripe-mount-target"
                  />
                  <div
                    class={`pay-element-loading is-overlay${cardLoading ? " is-visible" : ""}`}
                    hidden={!cardLoading}
                    aria-hidden={!cardLoading}
                  >
                    <Loader2 size={18} class="spin" />
                    <span>Loading secure Stripe card form…</span>
                  </div>
                </div>
              </div>

              {/* TAB 2: SCAN QR */}
              {activeTab === "qr" && (
                <div class="pay-tab-panel">
                  {!isDemo && !stripeConfigured ? (
                    <div class="pay-config-notice">
                      <p>
                        Stripe Scan-to-Pay QR requires a <strong>Stripe Secret Key</strong> in{" "}
                        <em>Settings → Field Tools &amp; AI → Stripe Online Payments</em>.
                      </p>
                    </div>
                  ) : qrLoading ? (
                    <div class="pay-element-loading">
                      <Loader2 size={20} class="spin" />
                      <span>Generating Stripe Checkout QR…</span>
                    </div>
                  ) : qrCheckoutUrl ? (
                    <div class="pay-qr-panel">
                      <div class="pay-qr-frame">
                        <InlineQrSvg value={qrCheckoutUrl} size={200} label="Scan to Pay QR Code" />
                      </div>
                      <div class="pay-qr-caption">
                        <strong class="tabular-nums">{formatMoney(qrAmountCents || amountCents, currencySymbol)}</strong>
                        <span class="text-muted">Ask customer to scan with their phone camera. Waiting for payment…</span>
                      </div>
                      <div class="pay-qr-actions">
                        <button type="button" class="btn btn-sm" onClick={() => void handleCopyQrLink()}>
                          {qrCopied ? <Check size={14} /> : <Copy size={14} />}
                          {qrCopied ? "Copied Link" : "Copy Link"}
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={qrLoading || Boolean(amountValidationError)}
                          onClick={() => void generateQrSession()}
                        >
                          <RefreshCw size={14} /> Refresh QR
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div class="pay-element-loading">
                      <span class="text-muted">Tap Generate QR below to create a Stripe Checkout link.</span>
                    </div>
                  )}
                </div>
              )}

              {/* TAB 3: CASH */}
              {activeTab === "cash" && (
                <div class="pay-tab-panel">
                  <div class="pay-cash-grid">
                    <div class="form-group" style={{ marginBottom: 0 }}>
                      <label htmlFor="cash-received-input">Amount Received ({currencySymbol})</label>
                      <div class="pay-currency-input">
                        <span class="pay-currency-prefix">{currencySymbol}</span>
                        <input
                          id="cash-received-input"
                          type="text"
                          inputMode="decimal"
                          value={cashTenderedInput}
                          onInput={(e) => {
                            setCashTenderedTouched(true);
                            setCashTenderedInput((e.target as HTMLInputElement).value);
                            setError(null);
                          }}
                          placeholder="0.00"
                          class="tabular-nums"
                        />
                      </div>
                    </div>
                    <div class="pay-change-box">
                      <span class="pay-metric-label">Change Due</span>
                      <strong class={`pay-change-val tabular-nums${changeDueCents > 0 ? " has-change" : ""}`}>
                        {formatMoney(changeDueCents, currencySymbol)}
                      </strong>
                    </div>
                  </div>
                  <div class="form-group" style={{ marginBottom: 0 }}>
                    <label htmlFor="cash-notes-input">Notes (optional)</label>
                    <input
                      id="cash-notes-input"
                      type="text"
                      value={cashNotes}
                      onInput={(e) => setCashNotes((e.target as HTMLInputElement).value)}
                      placeholder="e.g. Paid on site to technician"
                      maxLength={300}
                    />
                  </div>
                </div>
              )}

              {/* TAB 4: CHECK */}
              {activeTab === "check" && (
                <div class="pay-tab-panel">
                  <div class="form-group">
                    <label htmlFor="check-number-input">Check Number *</label>
                    <input
                      id="check-number-input"
                      type="text"
                      value={checkNumber}
                      onInput={(e) => {
                        setCheckNumber((e.target as HTMLInputElement).value);
                        setError(null);
                      }}
                      placeholder="e.g. 1048"
                      maxLength={80}
                    />
                  </div>
                  <div class="form-group">
                    <label htmlFor="check-notes-input">Bank / Memo Note (optional)</label>
                    <input
                      id="check-notes-input"
                      type="text"
                      value={checkNotes}
                      onInput={(e) => setCheckNotes((e.target as HTMLInputElement).value)}
                      placeholder="e.g. Chase Bank — AC repair"
                      maxLength={300}
                    />
                  </div>

                  <div class="pay-check-photo-box">
                    <div class="pay-check-photo-header">
                      <span class="pay-metric-label">Check Photo (optional)</span>
                      <div class="pay-check-photo-btns">
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={compressingPhoto}
                          onClick={() => setShowCameraModal(true)}
                        >
                          <Camera size={14} /> Capture Check Photo
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={compressingPhoto}
                          onClick={() => checkFileInputRef.current?.click()}
                        >
                          <Upload size={14} /> Upload
                        </button>
                        <input
                          ref={checkFileInputRef}
                          type="file"
                          accept="image/*"
                          style={{ display: "none" }}
                          onChange={(e) => {
                            const input = e.target as HTMLInputElement;
                            void handleCheckFileSelected(input.files?.[0]);
                            input.value = "";
                          }}
                        />
                      </div>
                    </div>
                    {compressingPhoto && (
                      <div class="text-muted" style={{ fontSize: "12.5px", marginTop: "6px" }}>
                        Compressing check image…
                      </div>
                    )}
                    {checkPhoto && (
                      <div class="pay-check-thumb-row">
                        <img
                          src={checkPhoto.dataUrl}
                          alt="Captured check preview"
                          class="pay-check-thumb"
                        />
                        <div class="pay-check-thumb-meta">
                          <span>Check photo ready ({Math.max(1, Math.round(checkPhoto.sizeBytes / 1024))} KB)</span>
                          {isOffline && (
                            <span class="text-muted">Will upload automatically when back online.</span>
                          )}
                        </div>
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => setCheckPhoto(null)}
                          aria-label="Remove check photo"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* TAB 5: PRIOR / EXTERNAL PAYMENT (Admin & Dispatcher only) */}
              {activeTab === "external" && showExternalTab && (
                <div class="pay-tab-panel">
                  <p class="text-muted" style={{ fontSize: "12.5px", margin: "0 0 10px" }}>
                    Record a verified payment received outside Rikin (Zelle, ACH/wire, office card terminal, or mailed check). Auditable in Payment History.
                  </p>
                  <div class="form-group">
                    <label htmlFor="external-date-input">Payment Date</label>
                    <input
                      id="external-date-input"
                      type="date"
                      value={externalDate}
                      onInput={(e) => setExternalDate((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="form-group" style={{ marginBottom: 0 }}>
                    <label htmlFor="external-notes-input">Reference / Notes *</label>
                    <input
                      id="external-notes-input"
                      type="text"
                      value={externalNotes}
                      onInput={(e) => {
                        setExternalNotes((e.target as HTMLInputElement).value);
                        setError(null);
                      }}
                      placeholder="e.g. Zelle confirmation #88412 or office terminal batch"
                      maxLength={400}
                    />
                  </div>
                </div>
              )}

              {/* TAB 6: CUSTOMER ACCOUNT CREDIT (Admin & Dispatcher only, non-demo) */}
              {activeTab === "credit" && showCreditTab && (
                <div class="pay-tab-panel">
                  {creditsLoading ? (
                    <div class="pay-element-loading">
                      <Loader2 size={18} class="spin" />
                      <span>Loading available customer credits…</span>
                    </div>
                  ) : creditMemos.length === 0 ? (
                    <p class="text-muted" style={{ fontSize: "13px" }}>
                      No available account credits remaining for this customer.
                    </p>
                  ) : (
                    <>
                      <div class="form-group">
                        <label htmlFor="credit-memo-select">Credit Memo</label>
                        <select
                          id="credit-memo-select"
                          value={selectedCreditId}
                          onChange={(e) => {
                            const id = (e.target as HTMLSelectElement).value;
                            setSelectedCreditId(id);
                            const memo = creditMemos.find((c) => c.id === id);
                            if (memo) {
                              const maxApply = Math.min(targetBalanceCents, memo.remaining_cents);
                              if (maxApply > 0) {
                                setAmountInput((maxApply / 100).toFixed(2));
                              }
                            }
                            setError(null);
                          }}
                        >
                          {creditMemos.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.reason} — {formatMoney(c.remaining_cents, currencySymbol)} available
                            </option>
                          ))}
                        </select>
                      </div>
                      {selectedCredit && (
                        <div class="text-muted" style={{ fontSize: "12.5px", marginBottom: "10px" }}>
                          Available on memo:{" "}
                          <strong class="tabular-nums">
                            {formatMoney(selectedCredit.remaining_cents, currencySymbol)}
                          </strong>
                          {selectedCredit.source_invoice_identifier
                            ? ` · From ${selectedCredit.source_invoice_identifier}`
                            : ""}
                        </div>
                      )}
                      <div class="form-group" style={{ marginBottom: 0 }}>
                        <label htmlFor="credit-notes-input">Application Note (optional)</label>
                        <input
                          id="credit-notes-input"
                          type="text"
                          value={creditNotes}
                          onInput={(e) => setCreditNotes((e.target as HTMLInputElement).value)}
                          placeholder="e.g. Applied credit memo to repair balance"
                          maxLength={300}
                        />
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>

            {stickyCta && <div class="pay-modal-sticky-footer">{stickyCta}</div>}
          </div>
        )}
      </PortalModal>

      {showCameraModal && (
        <CameraCaptureModal
          title="Capture Check Photo"
          onCapture={async (file) => {
            await handleCheckFileSelected(file);
            setShowCameraModal(false);
          }}
          onClose={() => setShowCameraModal(false)}
        />
      )}
    </>
  );
}
