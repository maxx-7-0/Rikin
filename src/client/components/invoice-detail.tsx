import { useEffect, useState } from "preact/hooks";
import { ArrowLeft, CreditCard, Plus, Printer, Trash2 } from "lucide-preact";
import { StatusBadge } from "./status-badge";
import { BrandLogo } from "./brand-logo";
import { InvoiceEditorPanel } from "./invoice-editor-panel";
import { useApp } from "../context";
import { useBackHandler } from "../hooks/use-back-layer";
import type { Invoice, PaymentMethod } from "../types";

const PAYMENT_METHODS: { value: PaymentMethod; label: string }[] = [
  { value: "card", label: "Card" },
  { value: "ach", label: "ACH / Bank Transfer" },
  { value: "check", label: "Check" },
  { value: "cash", label: "Cash" },
  { value: "other", label: "Other" },
];

export function InvoiceDetail() {
  const {
    selectedInvoice: invoice,
    workspace,
    navigate,
    selectInvoice,
    deleteInvoice,
    addInvoicePayment,
    deleteInvoicePayment,
    authStatus,
    openAuthModal,
    setError,
  } = useApp();

  const [confirmDeleteInv, setConfirmDeleteInv] = useState(false);
  const [confirmVoidPaymentId, setConfirmVoidPaymentId] = useState<string | null>(null);
  const [showPaymentForm, setShowPaymentForm] = useState(false);

  const computedPaid = invoice
    ? invoice.amount_paid ?? (invoice.status === "paid" ? invoice.total : 0)
    : 0;
  const computedBalance = invoice
    ? invoice.balance_due ?? Math.max(0, Number((invoice.total - computedPaid).toFixed(2)))
    : 0;

  const [payAmount, setPayAmount] = useState(() => (computedBalance > 0 ? computedBalance.toFixed(2) : ""));
  const [payMethod, setPayMethod] = useState<PaymentMethod>("card");
  const [payDate, setPayDate] = useState(() => new Date().toISOString().split("T")[0]);
  const [payReference, setPayReference] = useState("");
  const [payNotes, setPayNotes] = useState("");
  const [submittingPay, setSubmittingPay] = useState(false);

  useEffect(() => {
    if (!invoice) return;
    setPayAmount(computedBalance > 0 ? computedBalance.toFixed(2) : "");
    setConfirmDeleteInv(false);
    setConfirmVoidPaymentId(null);
    if (invoice.status === "draft") setShowPaymentForm(false);
  }, [invoice?.id, invoice?.status, computedBalance]);

  useBackHandler(true, () => {
    navigate("/invoices");
    return true;
  });

  if (!invoice) return null;

  const cur = workspace.currency_symbol || "$";
  const isDraft = invoice.status === "draft";
  const isCancelled = invoice.status === "cancelled";
  const canManagePayments =
    !authStatus.rbacEnabled || authStatus.user?.role === "admin" || authStatus.user?.role === "dispatcher";
  const payments = invoice.payments || [];

  const handleInvoiceUpdated = (_updated: Invoice) => {
    void selectInvoice(invoice.id);
  };

  const handleRecordPayment = async (e: Event) => {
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
      setShowPaymentForm(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmittingPay(false);
    }
  };

  const supportLine = [workspace.support_phone, workspace.support_email].filter(Boolean).join(" · ");

  return (
    <div class="page invoice-print-page">
      <div class="doc-print-only doc-print-header">
        <div class="doc-brand-row">
          <BrandLogo branding={workspace} variant="document" forceLightSurface />
          <div>
            <div class="doc-print-company">{workspace.company_name || "Rikin"}</div>
            {workspace.company_tagline && <div class="doc-print-sub">{workspace.company_tagline}</div>}
            {supportLine && <div class="doc-print-sub">{supportLine}</div>}
          </div>
        </div>
        <div class="doc-print-meta">
          <div class="doc-print-type">INVOICE</div>
          <div class="doc-print-id">{invoice.identifier}</div>
          <div class="doc-print-sub">Status: {invoice.status.toUpperCase()}</div>
        </div>
      </div>

      <div class="page-header no-print">
        <button class="btn btn-back" onClick={() => navigate("/invoices")}>
          <ArrowLeft size={16} /> Back
        </button>
        <div class="page-header-right">
          <button type="button" class="btn" onClick={() => window.print()}>
            <Printer size={14} /> Print / Save PDF
          </button>
          {isDraft && !invoice.has_succeeded_payments && (invoice.locked_used_parts_count || 0) === 0 && (
            confirmDeleteInv ? (
              <span class="inline-confirm-group">
                <button class="btn btn-danger btn-sm" onClick={() => void deleteInvoice(invoice.id)}>
                  Confirm Delete
                </button>
                <button class="btn btn-sm" onClick={() => setConfirmDeleteInv(false)}>
                  Cancel
                </button>
              </span>
            ) : (
              <button class="btn btn-danger" onClick={() => setConfirmDeleteInv(true)}>
                <Trash2 size={14} /> Delete Draft
              </button>
            )
          )}
        </div>
      </div>

      <div class="detail-layout">
        <div class="detail-main">
          <div class="detail-title-row">
            <span class="identifier-lg">{invoice.identifier}</span>
            <StatusBadge status={invoice.status} />
          </div>

          <div class="detail-meta-grid">
            <div class="detail-meta-item">
              <span class="detail-meta-label">Customer</span>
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
            <div class="detail-meta-item">
              <span class="detail-meta-label">Due Date</span>
              <span>{invoice.due_date || "Not set"}</span>
            </div>
            {invoice.paid_date && (
              <div class="detail-meta-item">
                <span class="detail-meta-label">Paid Date</span>
                <span>{invoice.paid_date}</span>
              </div>
            )}
          </div>

          <div class="invoice-balance-strip">
            <div class="invoice-balance-cell">
              <span>Subtotal</span>
              <strong class="tabular-nums">{cur}{Number(invoice.subtotal || 0).toFixed(2)}</strong>
            </div>
            <div class="invoice-balance-cell">
              <span>Tax ({Number(invoice.tax_rate || 0)}%)</span>
              <strong class="tabular-nums">{cur}{Number(invoice.tax_amount || 0).toFixed(2)}</strong>
            </div>
            <div class="invoice-balance-cell">
              <span>Invoice Total</span>
              <strong class="tabular-nums">{cur}{Number(invoice.total || 0).toFixed(2)}</strong>
            </div>
            <div class="invoice-balance-cell">
              <span>Amount Paid</span>
              <strong class="tabular-nums" style={{ color: "var(--success)" }}>{cur}{computedPaid.toFixed(2)}</strong>
            </div>
            <div class="invoice-balance-cell">
              <span>Balance Due</span>
              <strong
                class="tabular-nums"
                style={{ color: isDraft ? "var(--text-muted)" : computedBalance > 0 ? "var(--warning)" : "var(--success)" }}
              >
                {isDraft ? "Draft" : `${cur}${computedBalance.toFixed(2)}`}
              </strong>
            </div>
          </div>

          {/* Unified Draft / Issued Line-Item Editor & Lifecycle Actions */}
          <InvoiceEditorPanel
            invoice={invoice}
            currencySymbol={cur}
            onInvoiceUpdated={handleInvoiceUpdated}
            onIssueAndCollect={(issued) => {
              handleInvoiceUpdated(issued);
              setPayAmount(Number(issued.balance_due ?? issued.total ?? 0).toFixed(2));
              setShowPaymentForm(true);
            }}
            onRequestCollectPayment={(issued) => {
              setPayAmount(Number(issued.balance_due ?? issued.total ?? 0).toFixed(2));
              setShowPaymentForm(true);
            }}
          />

          {/* Payments & Balance Ledger (Issued invoices only — hidden on Drafts) */}
          {!isDraft && (
            <div class="detail-section">
              <div class="equipment-heading">
                <h3>
                  <CreditCard size={16} style={{ verticalAlign: "text-bottom" }} /> Payments ({payments.length})
                </h3>
                {!isCancelled && (
                  canManagePayments ? (
                    computedBalance > 0 && (
                      <button
                        type="button"
                        class="btn btn-sm btn-primary no-print"
                        onClick={() => {
                          setPayAmount(computedBalance > 0 ? computedBalance.toFixed(2) : "");
                          setShowPaymentForm((v) => !v);
                        }}
                      >
                        <Plus size={14} /> {showPaymentForm ? "Close Form" : "Record Payment"}
                      </button>
                    )
                  ) : (
                    <button type="button" class="btn btn-sm no-print" onClick={openAuthModal}>
                      Sign in as Office/Admin to record payments
                    </button>
                  )
                )}
              </div>

              {showPaymentForm && canManagePayments && !isCancelled && (
                <form class="payment-form-card no-print" onSubmit={handleRecordPayment}>
                  <div class="payment-form-grid">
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
                        {PAYMENT_METHODS.map((m) => (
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
                  </div>
                  <div class="form-field" style={{ marginTop: 8 }}>
                    <label>Notes</label>
                    <input
                      type="text"
                      class="input"
                      placeholder="Optional payment memo"
                      value={payNotes}
                      onInput={(e) => setPayNotes((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 10 }}>
                    <button type="button" class="btn btn-sm" onClick={() => setShowPaymentForm(false)}>
                      Cancel
                    </button>
                    <button type="submit" class="btn btn-sm btn-primary" disabled={submittingPay}>
                      {submittingPay ? "Saving..." : "Save Payment"}
                    </button>
                  </div>
                </form>
              )}

              {payments.length === 0 ? (
                <p class="text-muted" style={{ fontSize: 13 }}>
                  No payments recorded on this invoice yet.
                </p>
              ) : (
                <div class="table-scroll">
                  <table class="table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Method</th>
                        <th>Reference / Notes</th>
                        <th class="text-right">Amount</th>
                        {canManagePayments && <th class="no-print" />}
                      </tr>
                    </thead>
                    <tbody>
                      {payments.map((p) => (
                        <tr key={p.id} class="table-row">
                          <td class="tabular-nums">{p.paid_date}</td>
                          <td style={{ textTransform: "capitalize" }}>{String(p.method).replaceAll("_", " ")}</td>
                          <td class="text-muted">
                            {[p.reference, p.notes].filter(Boolean).join(" · ") || "—"}
                          </td>
                          <td class="text-right text-bold tabular-nums">
                            {cur}{Number(p.amount || 0).toFixed(2)}
                          </td>
                          {canManagePayments && (
                            <td class="no-print text-right">
                              {confirmVoidPaymentId === p.id ? (
                                <span class="inline-confirm-group">
                                  <button
                                    type="button"
                                    class="btn btn-sm btn-danger"
                                    onClick={() => {
                                      setConfirmVoidPaymentId(null);
                                      void deleteInvoicePayment(invoice.id, p.id);
                                    }}
                                  >
                                    Remove
                                  </button>
                                  <button type="button" class="btn btn-sm" onClick={() => setConfirmVoidPaymentId(null)}>
                                    Cancel
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  class="btn-icon danger"
                                  onClick={() => setConfirmVoidPaymentId(p.id)}
                                  title="Void / remove payment"
                                >
                                  <Trash2 size={13} />
                                </button>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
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
        </div>

        <div class="detail-sidebar no-print">
          <div class="sidebar-section">
            <h4>Ledger Status</h4>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div><StatusBadge status={invoice.status} /></div>
              <p class="text-muted" style={{ fontSize: 12, margin: 0, lineHeight: 1.5 }}>
                Status is driven automatically by invoice issuance and recorded payments.
                {isDraft
                  ? " Issue this invoice to make it payable and visible in the Customer Portal."
                  : " Record a payment, apply a customer credit, or reopen ($0 paid) to adjust."}
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
