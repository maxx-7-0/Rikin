import { useEffect, useState } from "preact/hooks";
import { ArrowLeft, CreditCard, Plus, Printer, Trash2 } from "lucide-preact";
import { StatusBadge } from "./status-badge";
import { BrandLogo } from "./brand-logo";
import { useApp } from "../context";
import { useBackHandler } from "../hooks/use-back-layer";
import type { InvoiceStatus, PaymentMethod } from "../types";

const ALL_STATUSES: InvoiceStatus[] = ["draft", "sent", "paid", "overdue", "cancelled"];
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
    updateInvoice,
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
  }, [invoice?.id, computedBalance]);

  useBackHandler(true, () => {
    navigate("/invoices");
    return true;
  });

  if (!invoice) return null;

  const cur = workspace.currency_symbol || "$";
  const canManagePayments = !authStatus.rbacEnabled || authStatus.user?.role === "admin" || authStatus.user?.role === "dispatcher";
  const payments = invoice.payments || [];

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
          {confirmDeleteInv ? (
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
              <Trash2 size={14} /> Delete
            </button>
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
              <span>{invoice.customer_name || "—"}</span>
            </div>
            {invoice.job_identifier && (
              <div class="detail-meta-item">
                <span class="detail-meta-label">Job</span>
                <span class="identifier">{invoice.job_identifier}</span>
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
              <span>Invoice Total</span>
              <strong class="tabular-nums">{cur}{invoice.total.toFixed(2)}</strong>
            </div>
            <div class="invoice-balance-cell">
              <span>Amount Paid</span>
              <strong class="tabular-nums" style={{ color: "var(--success)" }}>{cur}{computedPaid.toFixed(2)}</strong>
            </div>
            <div class="invoice-balance-cell">
              <span>Balance Due</span>
              <strong class="tabular-nums" style={{ color: computedBalance > 0 ? "var(--warning)" : "var(--success)" }}>
                {cur}{computedBalance.toFixed(2)}
              </strong>
            </div>
          </div>

          {/* Line items */}
          <div class="detail-section">
            <h3>Line Items</h3>
            <div class="table-scroll">
              <table class="table">
                <thead>
                  <tr><th>Description</th><th>Qty</th><th>Unit Price</th><th class="text-right">Total</th></tr>
                </thead>
                <tbody>
                  {(invoice.lines || []).map((line) => (
                    <tr key={line.id} class="table-row">
                      <td>{line.description}</td>
                      <td class="tabular-nums">{line.quantity}</td>
                      <td class="tabular-nums">{cur}{line.unit_price.toFixed(2)}</td>
                      <td class="text-right tabular-nums">{cur}{line.total.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={3} class="text-right text-muted">Subtotal</td>
                    <td class="text-right tabular-nums">{cur}{invoice.subtotal.toFixed(2)}</td>
                  </tr>
                  {invoice.tax_rate > 0 && (
                    <tr>
                      <td colSpan={3} class="text-right text-muted">Tax ({invoice.tax_rate}%)</td>
                      <td class="text-right tabular-nums">{cur}{invoice.tax_amount.toFixed(2)}</td>
                    </tr>
                  )}
                  <tr>
                    <td colSpan={3} class="text-right text-bold">Total</td>
                    <td class="text-right text-bold tabular-nums" style={{ fontSize: 16 }}>{cur}{invoice.total.toFixed(2)}</td>
                  </tr>
                  <tr>
                    <td colSpan={3} class="text-right text-muted">Amount Paid</td>
                    <td class="text-right tabular-nums">{cur}{computedPaid.toFixed(2)}</td>
                  </tr>
                  <tr>
                    <td colSpan={3} class="text-right text-bold">Balance Due</td>
                    <td class="text-right text-bold tabular-nums">{cur}{computedBalance.toFixed(2)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {/* Payments & Balance Ledger */}
          <div class="detail-section">
            <div class="equipment-heading">
              <h3><CreditCard size={16} style={{ verticalAlign: "text-bottom" }} /> Payments ({payments.length})</h3>
              {canManagePayments ? (
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  onClick={() => {
                    setPayAmount(computedBalance > 0 ? computedBalance.toFixed(2) : "");
                    setShowPaymentForm((v) => !v);
                  }}
                >
                  <Plus size={14} /> {showPaymentForm ? "Close Form" : "Record Payment"}
                </button>
              ) : (
                <button type="button" class="btn btn-sm" onClick={openAuthModal}>
                  Sign in as Office/Admin to record payments
                </button>
              )}
            </div>

            {showPaymentForm && canManagePayments && (
              <form class="invoice-payment-form" onSubmit={handleRecordPayment}>
                <div class="invoice-payment-grid">
                  <div class="form-group">
                    <label>Amount ({cur}) *</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      required
                      value={payAmount}
                      onInput={(e) => setPayAmount((e.target as HTMLInputElement).value)}
                      placeholder="0.00"
                    />
                  </div>
                  <div class="form-group">
                    <label>Method</label>
                    <select value={payMethod} onChange={(e) => setPayMethod((e.target as HTMLSelectElement).value as PaymentMethod)}>
                      {PAYMENT_METHODS.map((m) => (
                        <option key={m.value} value={m.value}>{m.label}</option>
                      ))}
                    </select>
                  </div>
                  <div class="form-group">
                    <label>Date</label>
                    <input
                      type="date"
                      value={payDate}
                      onChange={(e) => setPayDate((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="form-group">
                    <label>Reference / Check #</label>
                    <input
                      type="text"
                      value={payReference}
                      onInput={(e) => setPayReference((e.target as HTMLInputElement).value)}
                      placeholder="Auth code, Check #..."
                    />
                  </div>
                </div>
                <div class="form-group" style={{ marginTop: 10 }}>
                  <label>Notes (optional)</label>
                  <input
                    type="text"
                    value={payNotes}
                    onInput={(e) => setPayNotes((e.target as HTMLInputElement).value)}
                    placeholder="Deposit, partial payment, final balance..."
                  />
                </div>
                <div class="invoice-payment-actions">
                  <button type="button" class="btn btn-sm" onClick={() => setShowPaymentForm(false)}>
                    Cancel
                  </button>
                  <button type="submit" class="btn btn-sm btn-primary" disabled={submittingPay}>
                    {submittingPay ? "Recording..." : "Save Payment"}
                  </button>
                </div>
              </form>
            )}

            {payments.length === 0 ? (
              <p class="text-muted">No payments recorded yet.</p>
            ) : (
              <div class="invoice-payment-list">
                {payments.map((p) => (
                  <div key={p.id} class="invoice-payment-row">
                    <div class="invoice-payment-main">
                      <div class="invoice-payment-top">
                        <strong class="tabular-nums">{cur}{p.amount.toFixed(2)}</strong>
                        <span class="badge badge-info">{p.method.toUpperCase()}</span>
                        {p.reference && <span class="text-muted">Ref: {p.reference}</span>}
                      </div>
                      <div class="text-muted" style={{ fontSize: 12 }}>
                        {p.paid_date}{p.created_by ? ` · Recorded by ${p.created_by}` : ""}{p.notes ? ` · ${p.notes}` : ""}
                      </div>
                    </div>
                    {canManagePayments && (
                      confirmVoidPaymentId === p.id ? (
                        <span class="inline-confirm-group">
                          <button
                            type="button"
                            class="btn btn-sm btn-danger"
                            onClick={() => {
                              setConfirmVoidPaymentId(null);
                              void deleteInvoicePayment(invoice.id, p.id);
                            }}
                          >
                            Confirm
                          </button>
                          <button type="button" class="btn btn-sm" onClick={() => setConfirmVoidPaymentId(null)}>
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          class="btn-icon danger"
                          title="Void payment"
                          onClick={() => setConfirmVoidPaymentId(p.id)}
                        >
                          <Trash2 size={14} />
                        </button>
                      )
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {invoice.notes && (
            <div class="detail-section">
              <h3>Notes</h3>
              <p class="detail-notes">{invoice.notes}</p>
            </div>
          )}
        </div>

        <div class="detail-sidebar">
          <div class="detail-sidebar-section">
            <h4>Status</h4>
            <div class="status-buttons">
              {ALL_STATUSES.map((s) => (
                <button
                  key={s}
                  class={`status-btn ${invoice.status === s ? "active" : ""}`}
                  onClick={() => updateInvoice(invoice.id, { status: s, ...(s === "paid" ? { paid_date: new Date().toISOString().split("T")[0] } : {}) })}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>

          <div class="detail-sidebar-section">
            <h4>Due Date</h4>
            <input
              type="date"
              value={invoice.due_date}
              onChange={(e) => updateInvoice(invoice.id, { due_date: (e.target as HTMLInputElement).value })}
              style={{ width: "100%", padding: "6px 8px", border: "1px solid var(--border)", borderRadius: "var(--radius-sm)", fontSize: 13 }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
