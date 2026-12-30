import { useCallback, useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Package,
  RefreshCw,
  ShieldCheck,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { PortalModal } from "./portal-modal";
import type { Invoice, Job, JobBillingSummary, PayerAuthStatus } from "../types";

interface PortalClaimPanelProps {
  job: Job;
  readOnly?: boolean;
  refreshSignal?: number;
  onUpdated?: () => void | Promise<void>;
}

function roundMoney(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

function fmtUsd(val: number | undefined | null): string {
  return `$${roundMoney(Number(val || 0)).toFixed(2)}`;
}

function getAuthBadgeMeta(
  payerInvoice: Invoice | null,
): { label: string; className: string } {
  if (!payerInvoice) {
    return {
      label: "Draft / Pending",
      className:
        "bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700",
    };
  }
  const status = payerInvoice.status;
  const auth: PayerAuthStatus | undefined = payerInvoice.auth_status;
  if (status === "paid" || auth === "paid") {
    return {
      label: "Paid",
      className:
        "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800",
    };
  }
  if (status === "cancelled" || auth === "denied") {
    return {
      label: "Denied",
      className:
        "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800",
    };
  }
  if (status === "sent" || auth === "claim_submitted") {
    return {
      label: "Claim Submitted (A/R)",
      className:
        "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800",
    };
  }
  if (auth === "approved_partial") {
    return {
      label: "Approved Partial",
      className:
        "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800",
    };
  }
  if (auth === "approved_full") {
    return {
      label: "Approved Full",
      className:
        "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800",
    };
  }
  if (auth === "submitted") {
    return {
      label: "Estimate Submitted",
      className:
        "bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-800",
    };
  }
  return {
    label: "Draft / Pending",
    className:
      "bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700",
  };
}

export function PortalClaimPanel({
  job,
  readOnly = false,
  refreshSignal = 0,
  onUpdated,
}: PortalClaimPanelProps) {
  const { navigate, selectJob, setError } = useApp();

  const [summary, setSummary] = useState<JobBillingSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState(true);
  const [hasSetInitialExpand, setHasSetInitialExpand] = useState(false);

  // Synced Claim # / Approval #
  const [claimNumberDraft, setClaimNumberDraft] = useState(job.warranty_claim_number || "");
  const [approvalNumberDraft, setApprovalNumberDraft] = useState(job.approval_number || "");
  const [savingClaimMeta, setSavingClaimMeta] = useState(false);

  // Home Warranty Diagnostic Split state
  const [diagTotalDraft, setDiagTotalDraft] = useState("");
  const [copayDraft, setCopayDraft] = useState("");
  const [savingSplit, setSavingSplit] = useState(false);

  // Estimate / Claim submission state
  const [coveredTotalDraft, setCoveredTotalDraft] = useState("");
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);

  // Approve Partial / Cap Modal
  const [showPartialModal, setShowPartialModal] = useState(false);
  const [partialCoveredTotal, setPartialCoveredTotal] = useState("");
  const [partialApprovedAmount, setPartialApprovedAmount] = useState("");
  const [partialAuthNumber, setPartialAuthNumber] = useState("");
  const [partialBillOvercap, setPartialBillOvercap] = useState(true);

  // Denied: Convert to COD Modal
  const [showDenyModal, setShowDenyModal] = useState(false);
  const [denyRepairTotal, setDenyRepairTotal] = useState("");
  const [denyApplyCopayCredit, setDenyApplyCopayCredit] = useState(true);
  const [denyNotes, setDenyNotes] = useState("");

  const loadSummary = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<JobBillingSummary>(
        "GET",
        `/api/jobs/${encodeURIComponent(job.id)}/billing/summary`,
      );
      setSummary(res);
      setClaimNumberDraft(res.warranty_claim_number || "");
      setApprovalNumberDraft(res.approval_number || "");

      const activePayerInv =
        (res.payer_invoices || []).find((i) => i.status !== "cancelled") ||
        (res.payer_invoices || [])[0] ||
        null;

      const defaultDiag =
        res.diagnostic_total_fee > 0
          ? res.diagnostic_total_fee
          : res.payer?.default_diagnostic_fee || 0;
      setDiagTotalDraft(defaultDiag > 0 ? String(defaultDiag) : "0");
      setCopayDraft(String(res.customer_copay_amount || 0));

      const defaultCovered =
        activePayerInv && Number(activePayerInv.total || 0) > 0
          ? Number(activePayerInv.total)
          : Number(job.price || 0);
      setCoveredTotalDraft(defaultCovered > 0 ? String(defaultCovered) : "");

      if (!hasSetInitialExpand) {
        const isPaid =
          Boolean(activePayerInv) &&
          (activePayerInv!.status === "paid" || activePayerInv!.auth_status === "paid");
        setExpanded(!isPaid);
        setHasSetInitialExpand(true);
      }
    } catch (err) {
      setInlineError((err as Error).message || "Failed to load payer claim summary.");
    } finally {
      setLoading(false);
    }
  }, [job.id, job.price, hasSetInitialExpand]);

  useEffect(() => {
    setHasSetInitialExpand(false);
  }, [job.id]);

  useEffect(() => {
    void loadSummary();
  }, [job.id, refreshSignal]);

  const activePayerInvoice: Invoice | null =
    (summary?.payer_invoices || []).find((i) => i.status !== "cancelled") ||
    (summary?.payer_invoices || [])[0] ||
    null;

  const payer = summary?.payer || null;
  const badge = getAuthBadgeMeta(activePayerInvoice);
  const isPaid =
    Boolean(activePayerInvoice) &&
    (activePayerInvoice!.status === "paid" || activePayerInvoice!.auth_status === "paid");
  const isClaimSubmitted =
    Boolean(activePayerInvoice) &&
    (activePayerInvoice!.status === "sent" || activePayerInvoice!.auth_status === "claim_submitted");
  const isDenied =
    Boolean(activePayerInvoice) &&
    (activePayerInvoice!.status === "cancelled" || activePayerInvoice!.auth_status === "denied");

  const diagTotalNum = Math.max(0, Number.parseFloat(diagTotalDraft || "0") || 0);
  const copayNum = Math.max(0, Number.parseFloat(copayDraft || "0") || 0);
  const livePayerDiagShare = roundMoney(Math.max(0, diagTotalNum - copayNum));

  // Guardrail #1: Exact live preview math matching Pass 2A backend
  const partialCoveredNum = Math.max(0, Number.parseFloat(partialCoveredTotal || "0") || 0);
  const partialApprovedNum = Math.max(0, Number.parseFloat(partialApprovedAmount || "0") || 0);
  const creditedCopay =
    !summary?.has_split_diagnostic_line &&
    Boolean(payer?.diagnostic_credits_toward_repair) &&
    Number(summary?.customer_copay_amount || 0) > 0
      ? roundMoney(Number(summary?.customer_copay_amount || 0))
      : 0;
  const overcapPreview = Math.max(
    0,
    roundMoney(partialCoveredNum - partialApprovedNum - creditedCopay),
  );

  const notifyAndRefresh = async (notice?: string) => {
    if (notice) setInlineNotice(notice);
    setInlineError(null);
    await loadSummary();
    await selectJob(job.id);
    if (onUpdated) await onUpdated();
  };

  const handleSaveClaimMeta = async () => {
    if (savingClaimMeta || readOnly) return;
    setSavingClaimMeta(true);
    setInlineError(null);
    setInlineNotice(null);
    try {
      await api("PATCH", `/api/jobs/${encodeURIComponent(job.id)}/billing/config`, {
        warranty_claim_number: claimNumberDraft.trim(),
        approval_number: approvalNumberDraft.trim(),
      });
      await notifyAndRefresh("Claim identifiers synced to job and payer invoice.");
    } catch (err) {
      const msg = (err as Error).message || "Failed to save claim details.";
      setInlineError(msg);
      setError(msg);
    } finally {
      setSavingClaimMeta(false);
    }
  };

  const handleApplyDiagnosticSplit = async () => {
    if (savingSplit || readOnly) return;
    if (copayNum > diagTotalNum && diagTotalNum > 0) {
      setInlineError("Customer copay cannot exceed total diagnostic fee.");
      return;
    }
    setSavingSplit(true);
    setInlineError(null);
    setInlineNotice(null);
    try {
      await api("POST", `/api/jobs/${encodeURIComponent(job.id)}/billing/diagnostic-split`, {
        diagnostic_total_fee: diagTotalNum,
        customer_copay_amount: copayNum,
        payer_id: summary?.payer_id || undefined,
        warranty_claim_number: claimNumberDraft.trim() || undefined,
        approval_number: approvalNumberDraft.trim() || undefined,
      });
      await notifyAndRefresh(
        `Diagnostic split applied: ${fmtUsd(copayNum)} customer copay invoice created, ${fmtUsd(livePayerDiagShare)} routed to payer A/R draft.`,
      );
    } catch (err) {
      const msg = (err as Error).message || "Failed to apply diagnostic split.";
      setInlineError(msg);
      setError(msg);
    } finally {
      setSavingSplit(false);
    }
  };

  const handleSimpleAuthAction = async (
    action: "submit" | "approve_full" | "submit_claim",
    successMsg: string,
  ) => {
    if (actionBusy || readOnly) return;
    setActionBusy(action);
    setInlineError(null);
    setInlineNotice(null);
    try {
      const coveredVal = Number.parseFloat(coveredTotalDraft || "");
      await api("POST", `/api/jobs/${encodeURIComponent(job.id)}/billing/payer-auth`, {
        action,
        payer_invoice_id: activePayerInvoice?.id || undefined,
        covered_total: Number.isFinite(coveredVal) && coveredVal > 0 ? coveredVal : undefined,
        warranty_claim_number: claimNumberDraft.trim() || undefined,
        approval_number: approvalNumberDraft.trim() || undefined,
      });
      await notifyAndRefresh(successMsg);
    } catch (err) {
      const msg = (err as Error).message || "Claim action failed.";
      setInlineError(msg);
      setError(msg);
    } finally {
      setActionBusy(null);
    }
  };

  const openPartialCapModal = () => {
    const baseCovered =
      Number.parseFloat(coveredTotalDraft || "") ||
      Number(activePayerInvoice?.total || 0) ||
      Number(job.price || 0);
    setPartialCoveredTotal(baseCovered > 0 ? String(baseCovered) : "0");
    setPartialApprovedAmount(
      activePayerInvoice?.approved_payout_amount
        ? String(activePayerInvoice.approved_payout_amount)
        : "",
    );
    setPartialAuthNumber(approvalNumberDraft || "");
    setPartialBillOvercap(true);
    setShowPartialModal(true);
  };

  const handleConfirmPartialCap = async (e: Event) => {
    e.preventDefault();
    if (actionBusy || readOnly) return;
    setActionBusy("approve_partial");
    setInlineError(null);
    try {
      await api("POST", `/api/jobs/${encodeURIComponent(job.id)}/billing/payer-auth`, {
        action: "approve_partial",
        payer_invoice_id: activePayerInvoice?.id || undefined,
        covered_total: partialCoveredNum,
        approved_payout_amount: partialApprovedNum,
        warranty_claim_number: claimNumberDraft.trim() || undefined,
        approval_number: partialAuthNumber.trim() || undefined,
        bill_overcap_to_customer: partialBillOvercap,
      });
      setShowPartialModal(false);
      await notifyAndRefresh(
        partialBillOvercap && overcapPreview > 0
          ? `Partial cap recorded (${fmtUsd(partialApprovedNum)} payer) & Visit 2 customer invoice created (${fmtUsd(overcapPreview)}).`
          : `Partial cap recorded (${fmtUsd(partialApprovedNum)} approved payout).`,
      );
    } catch (err) {
      const msg = (err as Error).message || "Failed to record partial approval.";
      setInlineError(msg);
      setError(msg);
    } finally {
      setActionBusy(null);
    }
  };

  const openDenyModal = () => {
    const baseTotal =
      Number.parseFloat(coveredTotalDraft || "") ||
      Number(activePayerInvoice?.total || 0) ||
      Number(job.price || 0);
    setDenyRepairTotal(baseTotal > 0 ? String(baseTotal) : "0");
    setDenyApplyCopayCredit(
      Boolean(payer?.diagnostic_credits_toward_repair) &&
        Number(summary?.customer_copay_amount || 0) > 0,
    );
    setDenyNotes("");
    setShowDenyModal(true);
  };

  const handleConfirmDenyConvert = async (e: Event) => {
    e.preventDefault();
    if (actionBusy || readOnly) return;
    setActionBusy("convert_to_cod");
    setInlineError(null);
    try {
      const codTotal = Math.max(0, Number.parseFloat(denyRepairTotal || "0") || 0);
      await api("POST", `/api/jobs/${encodeURIComponent(job.id)}/billing/payer-auth`, {
        action: "convert_to_cod",
        payer_invoice_id: activePayerInvoice?.id || undefined,
        cod_repair_total: codTotal,
        apply_copay_credit: denyApplyCopayCredit,
        claim_notes: denyNotes.trim() || undefined,
      });
      setShowDenyModal(false);
      await notifyAndRefresh(
        "Claim denied and converted to COD. Visit 1 paid copay remains intact and Visit 2 customer invoice created.",
      );
    } catch (err) {
      const msg = (err as Error).message || "Failed to convert ticket to COD.";
      setInlineError(msg);
      setError(msg);
    } finally {
      setActionBusy(null);
    }
  };

  const showDiagnosticSplitBox =
    (summary?.billing_mode || job.billing_mode) === "home_warranty" ||
    Boolean(payer?.allow_variable_copay_split);
  const showOemRmaChip =
    (summary?.billing_mode || job.billing_mode) === "oem_warranty" ||
    (summary?.rma_units || []).length > 0;
  const rmaUnits = summary?.rma_units || [];

  return (
    <div
      class="mt-4 rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
      data-testid="portal-claim-panel"
    >
      <button
        type="button"
        class="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/50 rounded-t-xl"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
      >
        <div class="flex items-center gap-2.5 min-w-0">
          {expanded ? (
            <ChevronDown size={16} class="shrink-0 text-slate-500" />
          ) : (
            <ChevronRight size={16} class="shrink-0 text-slate-500" />
          )}
          <ShieldCheck size={16} class="shrink-0 text-slate-700 dark:text-slate-300" />
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Portal Claim / A/R Record
              </span>
              {payer?.name && (
                <span class="text-xs font-medium text-slate-500 dark:text-slate-400">
                  · {payer.name}
                </span>
              )}
              <span
                class={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold ${badge.className}`}
              >
                {badge.label}
              </span>
            </div>
          </div>
        </div>
        <div class="flex items-center gap-3 shrink-0 tabular-nums text-xs text-slate-600 dark:text-slate-400">
          {activePayerInvoice ? (
            <span>
              <strong class="text-slate-900 dark:text-slate-100">{activePayerInvoice.identifier}</strong>
              {" · "}
              {fmtUsd(activePayerInvoice.total)}
            </span>
          ) : (
            <span>No payer invoice yet</span>
          )}
        </div>
      </button>

      {expanded && (
        <div class="border-t border-slate-200 dark:border-slate-800 p-4 space-y-4">
          <p class="text-xs text-slate-600 dark:text-slate-400 m-0">
            Internal A/R tracking for claims filed in external warranty portals. Marking submitted posts to A/R aging and Bigcapital without emailing the payer.
          </p>

          {inlineError && (
            <div
              role="alert"
              class="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200"
            >
              {inlineError}
            </div>
          )}

          {inlineNotice && (
            <div
              role="status"
              class="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200"
            >
              <CheckCircle2 size={14} class="shrink-0" />
              <span>{inlineNotice}</span>
            </div>
          )}

          {loading && !summary ? (
            <div class="flex items-center gap-2 text-xs text-slate-500">
              <RefreshCw size={13} class="animate-spin" /> Loading claim summary...
            </div>
          ) : (
            <>
              {/* Payer Invoice Summary Strip */}
              {activePayerInvoice && (
                <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-800/40">
                  <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums">
                    <span class="font-semibold text-slate-900 dark:text-slate-100">
                      {activePayerInvoice.identifier}
                    </span>
                    <span class="text-slate-600 dark:text-slate-300">
                      Total: <strong>{fmtUsd(activePayerInvoice.total)}</strong>
                    </span>
                    <span class="text-slate-600 dark:text-slate-300">
                      Paid: <strong>{fmtUsd(activePayerInvoice.amount_paid)}</strong>
                    </span>
                    <span class="text-slate-600 dark:text-slate-300">
                      Balance: <strong>{fmtUsd(activePayerInvoice.balance_due ?? activePayerInvoice.total)}</strong>
                    </span>
                  </div>
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => navigate(`/invoices/${activePayerInvoice.id}`)}
                  >
                    <FileText size={13} /> Open Payer A/R Invoice
                  </button>
                </div>
              )}

              {/* Tax-Inclusive Quote Helper */}
              {payer?.tax_treatment === "tax_inclusive_payout" &&
                summary?.estimated_contractor_tax_hint?.applicable && (
                  <div class="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
                    <AlertTriangle size={15} class="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <div>
                      <div class="font-semibold">
                        Tax-Inclusive Payer Payout — Estimated Implied Tax:{" "}
                        <span class="tabular-nums">
                          {fmtUsd(summary.estimated_contractor_tax_hint.estimated_implied_tax)}
                        </span>{" "}
                        ({summary.estimated_contractor_tax_hint.workspace_tax_rate}% local rate)
                      </div>
                      <div class="mt-0.5 text-amber-800 dark:text-amber-300/90">
                        {summary.estimated_contractor_tax_hint.note}
                      </div>
                    </div>
                  </div>
                )}

              {/* Home Warranty Variable Diagnostic Split Box */}
              {showDiagnosticSplitBox && (
                <div class="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-800/30">
                  <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div class="text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                      Diagnostic Fee &amp; Customer Copay Split
                    </div>
                    {summary && summary.customer_copay_amount > 0 && (
                      <span class="text-xs tabular-nums text-slate-600 dark:text-slate-400">
                        Saved: {fmtUsd(summary.customer_copay_amount)} copay ·{" "}
                        {fmtUsd(summary.payer_diagnostic_share)} payer share
                      </span>
                    )}
                  </div>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div class="form-group" style={{ marginBottom: 0 }}>
                      <label htmlFor={`diag-total-${job.id}`} class="text-xs">
                        Diagnostic Total ($)
                      </label>
                      <input
                        id={`diag-total-${job.id}`}
                        type="number"
                        min="0"
                        step="0.01"
                        disabled={readOnly || savingSplit}
                        value={diagTotalDraft}
                        onInput={(e) => setDiagTotalDraft((e.target as HTMLInputElement).value)}
                      />
                    </div>
                    <div class="form-group" style={{ marginBottom: 0 }}>
                      <label htmlFor={`cust-copay-${job.id}`} class="text-xs">
                        Customer Copay ($)
                      </label>
                      <input
                        id={`cust-copay-${job.id}`}
                        type="number"
                        min="0"
                        step="0.01"
                        disabled={readOnly || savingSplit}
                        value={copayDraft}
                        onInput={(e) => setCopayDraft((e.target as HTMLInputElement).value)}
                      />
                    </div>
                    <div class="form-group" style={{ marginBottom: 0 }}>
                      <label class="text-xs">Payer Diagnostic Share</label>
                      <div class="flex h-[38px] items-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-semibold tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">
                        {fmtUsd(livePayerDiagShare)}
                      </div>
                    </div>
                  </div>
                  <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <span class="text-[11px] text-slate-500 dark:text-slate-400">
                      Creates/updates Visit 1 Customer Copay invoice and logs the remaining share on the Payer A/R draft.
                    </span>
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      disabled={readOnly || savingSplit || !summary?.payer_id}
                      onClick={() => void handleApplyDiagnosticSplit()}
                    >
                      {savingSplit ? "Applying..." : "Apply Split & Create Copay Invoice"}
                    </button>
                  </div>
                </div>
              )}

              {/* Synced Warranty # & Optional Approval # + Claim Total */}
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div class="form-group" style={{ marginBottom: 0 }}>
                  <label htmlFor={`claim-num-${job.id}`} class="text-xs">
                    Warranty #
                  </label>
                  <input
                    id={`claim-num-${job.id}`}
                    type="text"
                    disabled={readOnly || savingClaimMeta}
                    placeholder="e.g. AHS-992014"
                    value={claimNumberDraft}
                    onInput={(e) => setClaimNumberDraft((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group" style={{ marginBottom: 0 }}>
                  <label htmlFor={`approval-num-${job.id}`} class="text-xs">
                    Approval # <span class="text-slate-400 font-normal">(optional)</span>
                  </label>
                  <input
                    id={`approval-num-${job.id}`}
                    type="text"
                    disabled={readOnly || savingClaimMeta}
                    placeholder="e.g. AUTH-4410"
                    value={approvalNumberDraft}
                    onInput={(e) => setApprovalNumberDraft((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group" style={{ marginBottom: 0 }}>
                  <label htmlFor={`covered-total-${job.id}`} class="text-xs">
                    Covered Claim Total ($)
                  </label>
                  <div class="flex gap-2">
                    <input
                      id={`covered-total-${job.id}`}
                      type="number"
                      min="0"
                      step="0.01"
                      disabled={readOnly || isPaid}
                      placeholder="Auto from lines"
                      value={coveredTotalDraft}
                      onInput={(e) => setCoveredTotalDraft((e.target as HTMLInputElement).value)}
                    />
                    <button
                      type="button"
                      class="btn btn-sm shrink-0"
                      disabled={readOnly || savingClaimMeta}
                      onClick={() => void handleSaveClaimMeta()}
                    >
                      {savingClaimMeta ? "Saving..." : "Save #s"}
                    </button>
                  </div>
                </div>
              </div>

              {/* Pre-Authorization & Direct A/R Claim Controls */}
              {!isPaid && !isDenied && (
                <div class="flex flex-wrap items-center gap-2 pt-1">
                  {payer?.requires_pre_authorization && !isClaimSubmitted && (
                    <>
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={readOnly || Boolean(actionBusy)}
                        onClick={() =>
                          void handleSimpleAuthAction(
                            "submit",
                            "Estimate marked submitted in external portal.",
                          )
                        }
                      >
                        {actionBusy === "submit" ? "Saving..." : "Mark Estimate Submitted"}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={readOnly || Boolean(actionBusy)}
                        onClick={() =>
                          void handleSimpleAuthAction(
                            "approve_full",
                            "Full authorization recorded. Payer invoice remains in draft until Mark Claim Submitted.",
                          )
                        }
                      >
                        {actionBusy === "approve_full" ? "Saving..." : "Approve Full"}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={readOnly || Boolean(actionBusy)}
                        onClick={openPartialCapModal}
                      >
                        Approve Partial / Cap
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        disabled={readOnly || Boolean(actionBusy)}
                        onClick={openDenyModal}
                      >
                        Denied: Convert to COD
                      </button>
                    </>
                  )}

                  {!isClaimSubmitted && (
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      disabled={readOnly || Boolean(actionBusy)}
                      onClick={() =>
                        void handleSimpleAuthAction(
                          "submit_claim",
                          "Claim marked submitted — posted to A/R aging and Bigcapital without emailing the payer.",
                        )
                      }
                    >
                      {actionBusy === "submit_claim" ? "Submitting..." : "Mark Claim Submitted"}
                    </button>
                  )}

                  {isClaimSubmitted && activePayerInvoice && (
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      onClick={() => navigate(`/invoices/${activePayerInvoice.id}`)}
                    >
                      Record ACH / Check Settlement
                    </button>
                  )}
                </div>
              )}

              {/* OEM Auto-RMA Chip */}
              {showOemRmaChip && (
                <div class="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-800/40">
                  <div class="flex items-start gap-2 min-w-0">
                    <Package size={15} class="mt-0.5 shrink-0 text-slate-600 dark:text-slate-300" />
                    <div class="text-xs min-w-0">
                      <div class="font-semibold text-slate-900 dark:text-slate-100">
                        OEM Distributor Auto-RMA{" "}
                        {rmaUnits.length > 0 ? `(${rmaUnits.length} staged)` : "(No parts staged yet)"}
                      </div>
                      {rmaUnits.length > 0 ? (
                        <div class="mt-1 flex flex-wrap gap-1.5">
                          {rmaUnits.map((u) => (
                            <span
                              key={u.id}
                              class="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                            >
                              <strong>{u.unit_code}</strong>
                              {u.part_number ? ` · ${u.part_number}` : ""}
                              {u.distributor_name ? ` (${u.distributor_name})` : ""}
                              <span class="text-slate-400">[{u.status.replace("rma_", "")}]</span>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <div class="text-slate-500 dark:text-slate-400">
                          Serialized parts installed under Distributor RMA automatically stage here for vendor credit.
                        </div>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    class="btn btn-sm shrink-0"
                    onClick={() => navigate("/materials?tab=rmas")}
                  >
                    <ExternalLink size={13} /> Distributor RMAs
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Approve Partial / Cap Modal */}
      <PortalModal
        open={showPartialModal}
        title="Approve Partial / Payout Cap"
        subtitle={`${job.identifier}${payer?.name ? ` · ${payer.name}` : ""}`}
        onClose={() => !actionBusy && setShowPartialModal(false)}
        size="md"
      >
        <form onSubmit={(e) => void handleConfirmPartialCap(e)} class="space-y-4">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div class="form-group" style={{ marginBottom: 0 }}>
              <label htmlFor="partial-covered-total">Covered Repair Total ($)</label>
              <input
                id="partial-covered-total"
                type="number"
                min="0"
                step="0.01"
                required
                value={partialCoveredTotal}
                onInput={(e) => setPartialCoveredTotal((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="form-group" style={{ marginBottom: 0 }}>
              <label htmlFor="partial-approved-amount">Approved Payer Payout ($)</label>
              <input
                id="partial-approved-amount"
                type="number"
                min="0"
                step="0.01"
                required
                value={partialApprovedAmount}
                onInput={(e) => setPartialApprovedAmount((e.target as HTMLInputElement).value)}
              />
            </div>
          </div>

          <div class="form-group" style={{ marginBottom: 0 }}>
            <label htmlFor="partial-auth-number">
              Approval # <span class="text-slate-400 font-normal">(optional)</span>
            </label>
            <input
              id="partial-auth-number"
              type="text"
              placeholder="Portal authorization code"
              value={partialAuthNumber}
              onInput={(e) => setPartialAuthNumber((e.target as HTMLInputElement).value)}
            />
          </div>

          <label class="flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              class="shrink-0 mt-0.5"
              checked={partialBillOvercap}
              onChange={(e) => setPartialBillOvercap((e.target as HTMLInputElement).checked)}
            />
            <span class="min-w-0">
              <strong class="block">Create Visit 2 Customer Invoice for Over-Cap Balance</strong>
              <span class="block text-slate-500 dark:text-slate-400">
                Leaves any paid Visit 1 copay invoice untouched and creates a separate customer invoice for the customer-paid difference.
              </span>
            </span>
          </label>

          {/* Guardrail #1: Exact live preview math */}
          <div class="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs tabular-nums dark:border-slate-800 dark:bg-slate-800/40 space-y-1.5">
            <div class="flex justify-between text-slate-600 dark:text-slate-400">
              <span>Covered Repair Total</span>
              <span>{fmtUsd(partialCoveredNum)}</span>
            </div>
            <div class="flex justify-between text-slate-600 dark:text-slate-400">
              <span>Approved Payer Payout</span>
              <span>− {fmtUsd(partialApprovedNum)}</span>
            </div>
            {creditedCopay > 0 && (
              <div class="flex justify-between text-emerald-700 dark:text-emerald-400">
                <span>Paid Customer Copay Credit</span>
                <span>− {fmtUsd(creditedCopay)}</span>
              </div>
            )}
            <div class="flex justify-between border-t border-slate-200 pt-1.5 font-semibold text-slate-900 dark:border-slate-700 dark:text-slate-100">
              <span>Visit 2 Customer Over-Cap Balance</span>
              <span>{fmtUsd(overcapPreview)}</span>
            </div>
          </div>

          <div class="flex justify-end gap-2 pt-2">
            <button
              type="button"
              class="btn"
              disabled={Boolean(actionBusy)}
              onClick={() => setShowPartialModal(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              class="btn btn-primary"
              disabled={Boolean(actionBusy)}
            >
              {actionBusy === "approve_partial" ? "Saving..." : "Confirm Partial Cap"}
            </button>
          </div>
        </form>
      </PortalModal>

      {/* Denied: Convert to COD Modal */}
      <PortalModal
        open={showDenyModal}
        title="Claim Denied — Convert to COD"
        subtitle={`${job.identifier}${payer?.name ? ` · ${payer.name}` : ""}`}
        onClose={() => !actionBusy && setShowDenyModal(false)}
        size="md"
      >
        <form onSubmit={(e) => void handleConfirmDenyConvert(e)} class="space-y-4">
          <div class="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
            Cancels the draft payer claim, switches this job to COD, and leaves any already-paid Visit 1 copay invoice untouched while creating a new Visit 2 customer invoice.
          </div>

          <div class="form-group" style={{ marginBottom: 0 }}>
            <label htmlFor="deny-repair-total">Customer COD Repair Total ($)</label>
            <input
              id="deny-repair-total"
              type="number"
              min="0"
              step="0.01"
              required
              value={denyRepairTotal}
              onInput={(e) => setDenyRepairTotal((e.target as HTMLInputElement).value)}
            />
          </div>

          {Number(summary?.customer_copay_amount || 0) > 0 && (
            <label class="flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                class="shrink-0 mt-0.5"
                checked={denyApplyCopayCredit}
                onChange={(e) => setDenyApplyCopayCredit((e.target as HTMLInputElement).checked)}
              />
              <span class="min-w-0">
                <strong class="block">Apply Paid Copay Credit ({fmtUsd(summary?.customer_copay_amount)})</strong>
                <span class="block text-slate-500 dark:text-slate-400">
                  Adds a credit line on the Visit 2 customer invoice for the diagnostic copay already collected on Visit 1.
                </span>
              </span>
            </label>
          )}

          <div class="form-group" style={{ marginBottom: 0 }}>
            <label htmlFor="deny-notes">Denial Reason / Notes (optional)</label>
            <textarea
              id="deny-notes"
              rows={2}
              placeholder="e.g. Pre-existing condition excluded under homeowner plan"
              value={denyNotes}
              onInput={(e) => setDenyNotes((e.target as HTMLTextAreaElement).value)}
            />
          </div>

          <div class="flex justify-end gap-2 pt-2">
            <button
              type="button"
              class="btn"
              disabled={Boolean(actionBusy)}
              onClick={() => setShowDenyModal(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              class="btn btn-danger"
              disabled={Boolean(actionBusy)}
            >
              {actionBusy === "convert_to_cod" ? "Converting..." : "Convert Ticket to COD"}
            </button>
          </div>
        </form>
      </PortalModal>
    </div>
  );
}
