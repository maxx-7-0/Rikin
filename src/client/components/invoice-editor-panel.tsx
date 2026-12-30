import { useEffect, useState } from "preact/hooks";
import {
  AlertTriangle,
  Ban,
  Check,
  CreditCard,
  Lock,
  Plus,
  Receipt,
  RotateCcw,
  Send,
  Trash2,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { PortalModal } from "./portal-modal";
import { DraftDeleteDialog } from "./draft-delete-dialog";
import { formatCents, formatCurrency } from "../utils/billing-format";
import type {
  EligibleFeeCreditInvoice,
  Invoice,
  InvoiceLine,
  PricebookItem,
} from "../types";

export interface InvoiceEditorPanelProps {
  invoice: Invoice;
  currencySymbol?: string;
  compact?: boolean;
  onInvoiceUpdated: (updated: Invoice) => void;
  onInvoiceDeleted?: (deletedId: string) => void;
  onIssueAndCollect?: (issuedInvoice: Invoice) => void;
  onRequestCollectPayment?: (issuedInvoice: Invoice) => void;
}

export function InvoiceEditorPanel({
  invoice,
  currencySymbol = "$",
  compact = false,
  onInvoiceUpdated,
  onInvoiceDeleted,
  onIssueAndCollect,
  onRequestCollectPayment,
}: InvoiceEditorPanelProps) {
  const { authStatus, workspace, materials, setError } = useApp();
  const cur = currencySymbol || workspace.currency_symbol || "$";

  const isDraft = invoice.status === "draft";
  const isCancelled = invoice.status === "cancelled";
  const isPaid = invoice.status === "paid";
  const isPayerInvoice = invoice.bill_to_type === "payer";

  const perms = authStatus.user?.effectivePermissions;
  const isSystemAdmin = Boolean(authStatus.user?.isSystemAdmin || authStatus.user?.role === "admin");
  const isAdminOrDispatcher =
    !authStatus.rbacEnabled ||
    isSystemAdmin ||
    authStatus.user?.role === "dispatcher" ||
    Boolean(perms?.["action.jobs.assign_dispatch"]);
  const canApplyFeeCredit =
    !authStatus.rbacEnabled || isSystemAdmin || Boolean(perms?.["action.invoice.apply_credit"]);
  const canDeleteDraft =
    !authStatus.rbacEnabled || isSystemAdmin || Boolean(perms?.["action.jobs.delete"]);

  const computedPaid = invoice.amount_paid ?? (isPaid ? invoice.total : 0);
  const computedBalance =
    invoice.balance_due ?? Math.max(0, Number((invoice.total - computedPaid).toFixed(2)));
  const hasAnyPayment = Math.round(computedPaid * 100) > 0;

  const [busyLineId, setBusyLineId] = useState<string | null>(null);
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [editDesc, setEditDesc] = useState("");
  const [editQty, setEditQty] = useState("1");
  const [editPrice, setEditPrice] = useState("0");
  const [editTaxable, setEditTaxable] = useState(true);

  // Add Line panel
  const [showAddLine, setShowAddLine] = useState(false);
  const [addMode, setAddMode] = useState<"custom" | "pricebook" | "inventory">("custom");
  const [newDesc, setNewDesc] = useState("");
  const [newQty, setNewQty] = useState("1");
  const [newPrice, setNewPrice] = useState("");
  const [newTaxable, setNewTaxable] = useState(() => Boolean(workspace.tax_labor_default));
  const [pricebookItems, setPricebookItems] = useState<PricebookItem[]>([]);
  const [pickerSearch, setPickerSearch] = useState("");
  const [addingLine, setAddingLine] = useState(false);

  // Tax rate inline edit (Draft only)
  const [editingTaxRate, setEditingTaxRate] = useState(false);
  const [taxRateInput, setTaxRateInput] = useState(String(invoice.tax_rate ?? 0));

  // Apply Fee / Credit modal
  const [showFeeCreditModal, setShowFeeCreditModal] = useState(false);
  const [eligibleCredits, setEligibleCredits] = useState<EligibleFeeCreditInvoice[]>([]);
  const [loadingEligible, setLoadingEligible] = useState(false);
  const [selectedSourceInvId, setSelectedSourceInvId] = useState("");
  const [creditAmountInput, setCreditAmountInput] = useState("");
  const [creditDescInput, setCreditDescInput] = useState("");
  const [creditBeforeTax, setCreditBeforeTax] = useState(
    workspace.credit_before_tax_default !== false,
  );
  const [applyingCredit, setApplyingCredit] = useState(false);

  // Lifecycle action busy states
  const [issuing, setIssuing] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [showDeleteDraftModal, setShowDeleteDraftModal] = useState(false);
  const [dueDateValue, setDueDateValue] = useState(invoice.due_date || "");
  const [savingDueDate, setSavingDueDate] = useState(false);

  // Cancel / Void modal (with Safeguard #3 warning confirmation)
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelWarning, setCancelWarning] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  // Issue Customer Account Credit modal (from Paid / Cancelled invoice)
  const [showIssueCustomerCredit, setShowIssueCustomerCredit] = useState(false);
  const [custCreditAmount, setCustCreditAmount] = useState("");
  const [custCreditReason, setCustCreditReason] = useState("");
  const [issuingCustCredit, setIssuingCustCredit] = useState(false);
  const [custCreditSuccess, setCustCreditSuccess] = useState<string | null>(null);

  useEffect(() => {
    setTaxRateInput(String(invoice.tax_rate ?? 0));
    setDueDateValue(invoice.due_date || "");
    setEditingLineId(null);
  }, [invoice.id, invoice.tax_rate, invoice.due_date]);

  useEffect(() => {
    if (!showAddLine || addMode !== "pricebook" || pricebookItems.length > 0) return;
    api<{ items: PricebookItem[] }>("GET", "/api/pricebook")
      .then((res) => setPricebookItems(res.items || []))
      .catch(() => {});
  }, [showAddLine, addMode, pricebookItems.length]);

  const startEditLine = (line: InvoiceLine) => {
    setEditingLineId(line.id);
    setEditDesc(line.description);
    setEditQty(String(line.quantity));
    setEditPrice(Number(line.unit_price || 0).toFixed(2));
    setEditTaxable(line.is_taxable !== 0);
  };

  const handleSaveLine = async (line: InvoiceLine) => {
    const isLocked = Number(line.is_locked_used_part || 0) === 1;
    const price = parseFloat(editPrice);
    const qty = parseFloat(editQty);
    if (!Number.isFinite(price) || price < 0) {
      setError("Unit price must be zero or positive.");
      return;
    }
    if (!isLocked && (!editDesc.trim() || !Number.isFinite(qty) || qty <= 0)) {
      setError("Description and positive quantity are required.");
      return;
    }

    setBusyLineId(line.id);
    try {
      const payload = isLocked
        ? { unit_price: price, is_taxable: editTaxable }
        : { description: editDesc.trim(), quantity: qty, unit_price: price, is_taxable: editTaxable };
      const res = await api<{ invoice: Invoice }>(
        "PUT",
        `/api/invoices/${invoice.id}/lines/${line.id}`,
        payload,
      );
      if (res.invoice) onInvoiceUpdated(res.invoice);
      setEditingLineId(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyLineId(null);
    }
  };

  const handleDeleteLine = async (line: InvoiceLine) => {
    setBusyLineId(line.id);
    try {
      const res = await api<{ invoice: Invoice }>(
        "DELETE",
        `/api/invoices/${invoice.id}/lines/${line.id}`,
      );
      if (res.invoice) onInvoiceUpdated(res.invoice);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyLineId(null);
    }
  };

  const handleAddLine = async (payload: {
    description: string;
    quantity: number;
    unit_price: number;
    source_type: string;
    source_part_id?: string | null;
    is_taxable: boolean;
  }) => {
    setAddingLine(true);
    try {
      const res = await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/lines`, payload);
      if (res.invoice) onInvoiceUpdated(res.invoice);
      setNewDesc("");
      setNewQty("1");
      setNewPrice("");
      setShowAddLine(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setAddingLine(false);
    }
  };

  const handleSaveTaxRate = async () => {
    const rate = parseFloat(taxRateInput);
    if (!Number.isFinite(rate) || rate < 0 || rate > 30) {
      setError("Tax rate must be between 0% and 30%.");
      return;
    }
    try {
      await api("PUT", `/api/invoices/${invoice.id}`, { tax_rate: rate });
      const res = await api<{ invoice: Invoice }>("GET", `/api/invoices/${invoice.id}`);
      if (res.invoice) onInvoiceUpdated(res.invoice);
      setEditingTaxRate(false);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleDueDateChange = async (nextDate: string) => {
    setDueDateValue(nextDate);
    if (!isDraft) return;
    setSavingDueDate(true);
    try {
      await api("PUT", `/api/invoices/${invoice.id}`, { due_date: nextDate });
      const res = await api<{ invoice: Invoice }>("GET", `/api/invoices/${invoice.id}`);
      if (res.invoice) onInvoiceUpdated(res.invoice);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingDueDate(false);
    }
  };

  const openFeeCreditModal = async () => {
    setShowFeeCreditModal(true);
    setLoadingEligible(true);
    try {
      const res = await api<{
        eligible_invoices: EligibleFeeCreditInvoice[];
        credit_before_tax_default: boolean;
      }>("GET", `/api/invoices/${invoice.id}/eligible-fee-credits`);
      const list = res.eligible_invoices || [];
      setEligibleCredits(list);
      setCreditBeforeTax(res.credit_before_tax_default !== false);
      if (list.length > 0) {
        const first = list[0];
        setSelectedSourceInvId(first.id);
        setCreditAmountInput((first.remaining_uncredited_cents / 100).toFixed(2));
        setCreditDescInput(`Credit: Prior Diagnostic / Service Fee (${first.identifier})`);
      } else {
        setSelectedSourceInvId("");
        setCreditAmountInput("");
        setCreditDescInput("");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingEligible(false);
    }
  };

  const handleApplyFeeCredit = async (e: Event) => {
    e.preventDefault();
    const amountCents = Math.round((parseFloat(creditAmountInput) || 0) * 100);
    if (!selectedSourceInvId || amountCents <= 0) {
      setError("Select a paid prior invoice and enter a valid credit amount.");
      return;
    }
    setApplyingCredit(true);
    try {
      const res = await api<{ invoice: Invoice }>(
        "POST",
        `/api/invoices/${invoice.id}/apply-fee-credit`,
        {
          source_invoice_id: selectedSourceInvId,
          amount_cents: amountCents,
          description: creditDescInput.trim() || undefined,
          apply_before_tax: creditBeforeTax,
        },
      );
      if (res.invoice) onInvoiceUpdated(res.invoice);
      setShowFeeCreditModal(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setApplyingCredit(false);
    }
  };

  const handleIssueInvoice = async (mode: "send" | "collect" | "payer_ar") => {
    setIssuing(true);
    try {
      const res = await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/issue`, {
        send_notification: mode === "send" && !isPayerInvoice,
      });
      if (res.invoice) {
        onInvoiceUpdated(res.invoice);
        if (mode === "collect" && !isPayerInvoice) {
          if (onIssueAndCollect) onIssueAndCollect(res.invoice);
          else if (onRequestCollectPayment) onRequestCollectPayment(res.invoice);
        }
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setIssuing(false);
    }
  };

  const handleReopenDraft = async () => {
    setReopening(true);
    try {
      const res = await api<{ invoice: Invoice }>("POST", `/api/invoices/${invoice.id}/reopen-draft`);
      if (res.invoice) onInvoiceUpdated(res.invoice);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setReopening(false);
    }
  };

  const handleCancelInvoice = async (confirmWithWarnings: boolean) => {
    if (cancelReason.trim().length < 3) {
      setError("Enter a reason (at least 3 characters) to cancel this invoice.");
      return;
    }
    setCancelling(true);
    try {
      const resp = await fetch(`/api/invoices/${invoice.id}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: cancelReason.trim(),
          confirm_with_warnings: confirmWithWarnings,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        invoice?: Invoice;
        error?: string;
        requires_confirmation?: boolean;
      };
      if (resp.status === 409 && data.requires_confirmation) {
        setCancelWarning(data.error || "This invoice has recorded payments or locked used parts.");
        return;
      }
      if (!resp.ok) {
        setError(data.error || "Failed to cancel invoice.");
        return;
      }
      if (data.invoice) onInvoiceUpdated(data.invoice);
      setShowCancelModal(false);
      setCancelReason("");
      setCancelWarning(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setCancelling(false);
    }
  };

  const handleIssueCustomerCredit = async (e: Event) => {
    e.preventDefault();
    const amountCents = Math.round((parseFloat(custCreditAmount) || 0) * 100);
    if (amountCents <= 0 || custCreditReason.trim().length < 3) {
      setError("Enter a credit amount and a reason (at least 3 characters).");
      return;
    }
    setIssuingCustCredit(true);
    try {
      await api("POST", `/api/customers/${invoice.customer_id}/credits`, {
        source_invoice_id: invoice.id,
        amount_cents: amountCents,
        reason: custCreditReason.trim(),
      });
      setCustCreditSuccess(
        `Issued ${formatCents(amountCents, cur)} Customer Account Credit linked to ${invoice.identifier}.`,
      );
      setShowIssueCustomerCredit(false);
      setCustCreditReason("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setIssuingCustCredit(false);
    }
  };

  const lines = invoice.lines || [];
  const filteredPricebook = pricebookItems.filter((p) => {
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      p.code.toLowerCase().includes(q) ||
      p.category.toLowerCase().includes(q)
    );
  });
  const filteredMaterials = materials.filter((m) => {
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      m.name.toLowerCase().includes(q) ||
      (m.part_number || "").toLowerCase().includes(q) ||
      (m.sku || "").toLowerCase().includes(q)
    );
  });

  return (
    <div class="invoice-editor-panel">
      {/* Draft Banner & Primary Action Strip */}
      {isDraft ? (
        <div class="draft-notice-bar no-print">
          <div class="draft-notice-copy">
            <strong>
              {isPayerInvoice
                ? "Draft Warranty Payer Claim (A/R) — Internal Only"
                : "Draft Invoice — Hidden from Customer Portal"}
            </strong>
            <span class="text-muted">
              {isPayerInvoice
                ? "Review claim line items before marking submitted to A/R aging and Bigcapital. Marking submitted never emails the payer."
                : "Review line items, adjust pricing, or apply a diagnostic fee credit before issuing."}
            </span>
            {compact && (
              <label class="draft-compact-due-row">
                <span class="text-muted">Due Date</span>
                <input
                  type="date"
                  class="input input-sm"
                  value={dueDateValue}
                  disabled={savingDueDate}
                  onChange={(e) => void handleDueDateChange((e.target as HTMLInputElement).value)}
                />
              </label>
            )}
          </div>
          <div class="draft-notice-actions">
            {isPayerInvoice ? (
              <button
                type="button"
                class="btn btn-sm btn-primary"
                disabled={issuing || lines.length === 0}
                onClick={() => void handleIssueInvoice("payer_ar")}
              >
                <Check size={14} /> {issuing ? "Submitting..." : "Mark Claim Submitted (A/R)"}
              </button>
            ) : (
              <>
                {canApplyFeeCredit && (
                  <button type="button" class="btn btn-sm" onClick={openFeeCreditModal}>
                    <Receipt size={14} /> Apply Fee / Credit
                  </button>
                )}
                {!compact && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={issuing || lines.length === 0}
                    onClick={() => void handleIssueInvoice("send")}
                  >
                    <Send size={14} /> {issuing ? "Issuing..." : "Issue & Send"}
                  </button>
                )}
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  disabled={issuing || lines.length === 0}
                  onClick={() => void handleIssueInvoice("collect")}
                >
                  <CreditCard size={14} /> {issuing ? "Issuing..." : "Issue & Collect"}
                </button>
              </>
            )}
            {canDeleteDraft && !invoice.has_succeeded_payments && !hasAnyPayment && (
              <button
                type="button"
                class="btn btn-sm btn-danger"
                disabled={issuing}
                onClick={() => setShowDeleteDraftModal(true)}
              >
                <Trash2 size={14} /> Delete Draft
              </button>
            )}
          </div>
        </div>
      ) : (
        <div class="issued-actions-bar no-print">
          <div class="issued-actions-meta">
            {isCancelled ? (
              <span class="text-muted">
                Cancelled{invoice.cancel_reason ? ` · ${invoice.cancel_reason}` : ""}
              </span>
            ) : (
              <span class="text-muted">
                {isPayerInvoice
                  ? "Claim submitted to A/R aging. Line items are locked."
                  : "Line items are locked on issued invoices."}
              </span>
            )}
          </div>
          <div class="issued-actions-btns">
            {!isCancelled && computedBalance > 0 && onRequestCollectPayment && (
              <button
                type="button"
                class="btn btn-sm btn-primary"
                onClick={() => onRequestCollectPayment(invoice)}
              >
                <CreditCard size={14} />{" "}
                {isPayerInvoice
                  ? `Record ACH / Check (${formatCurrency(computedBalance, cur)})`
                  : `Collect ${formatCurrency(computedBalance, cur)}`}
              </button>
            )}
            {isAdminOrDispatcher && !isCancelled && !hasAnyPayment && (
              <button
                type="button"
                class="btn btn-sm"
                disabled={reopening}
                onClick={() => void handleReopenDraft()}
              >
                <RotateCcw size={14} /> {reopening ? "Reopening..." : "Reopen to Draft"}
              </button>
            )}
            {!isPayerInvoice && isAdminOrDispatcher && (isPaid || isCancelled) && hasAnyPayment && !invoice.is_demo && (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => {
                  setCustCreditAmount(computedPaid.toFixed(2));
                  setCustCreditReason(`Credit from ${invoice.identifier}`);
                  setShowIssueCustomerCredit(true);
                }}
              >
                <Receipt size={14} /> Issue Customer Credit
              </button>
            )}
            {isAdminOrDispatcher && !isCancelled && (
              <button
                type="button"
                class="btn btn-sm btn-danger"
                onClick={() => {
                  setCancelReason("");
                  setCancelWarning(null);
                  setShowCancelModal(true);
                }}
              >
                <Ban size={14} /> Cancel / Void
              </button>
            )}
          </div>
        </div>
      )}

      {custCreditSuccess && (
        <div class="inline-success-banner no-print" style={{ marginBottom: 12 }}>
          <Check size={14} /> <span>{custCreditSuccess}</span>
        </div>
      )}

      {/* Line Items Table */}
      <div class="detail-section" style={{ marginTop: 12 }}>
        <div class="equipment-heading">
          <h3>Line Items ({lines.length})</h3>
          {isDraft && (
            <button
              type="button"
              class="btn btn-sm no-print"
              onClick={() => {
                setShowAddLine((v) => !v);
                setPickerSearch("");
              }}
            >
              <Plus size={14} /> {showAddLine ? "Close" : "Add Line Item"}
            </button>
          )}
        </div>

        {/* Add Line Item Inline Drawer (Draft only) */}
        {isDraft && showAddLine && (
          <div class="draft-add-line-box no-print">
            <div class="draft-add-mode-tabs">
              <button
                type="button"
                class={`filter-btn ${addMode === "custom" ? "active" : ""}`}
                onClick={() => setAddMode("custom")}
              >
                Custom Item
              </button>
              <button
                type="button"
                class={`filter-btn ${addMode === "pricebook" ? "active" : ""}`}
                onClick={() => setAddMode("pricebook")}
              >
                Flat-Rate Pricebook
              </button>
              <button
                type="button"
                class={`filter-btn ${addMode === "inventory" ? "active" : ""}`}
                onClick={() => setAddMode("inventory")}
              >
                Inventory Part
              </button>
            </div>

            {addMode === "custom" && (
              <div class="draft-add-custom-grid">
                <input
                  type="text"
                  class="input"
                  placeholder="Description (e.g., Diagnostic Fee, Labor)"
                  value={newDesc}
                  onInput={(e) => setNewDesc((e.target as HTMLInputElement).value)}
                />
                <input
                  type="number"
                  step="0.5"
                  min="0.01"
                  class="input"
                  placeholder="Qty"
                  value={newQty}
                  onInput={(e) => setNewQty((e.target as HTMLInputElement).value)}
                />
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  class="input"
                  placeholder={`Price (${cur})`}
                  value={newPrice}
                  onInput={(e) => setNewPrice((e.target as HTMLInputElement).value)}
                />
                <label class="checkbox-label" style={{ fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={newTaxable}
                    onChange={(e) => setNewTaxable((e.target as HTMLInputElement).checked)}
                  />
                  Taxable
                </label>
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  disabled={addingLine || !newDesc.trim()}
                  onClick={() =>
                    void handleAddLine({
                      description: newDesc.trim(),
                      quantity: parseFloat(newQty) || 1,
                      unit_price: parseFloat(newPrice) || 0,
                      source_type: "manual",
                      is_taxable: newTaxable,
                    })
                  }
                >
                  {addingLine ? "Adding..." : "Add"}
                </button>
              </div>
            )}

            {addMode === "pricebook" && (
              <div class="draft-picker-wrap">
                <input
                  type="search"
                  class="input"
                  placeholder="Search flat-rate pricebook..."
                  value={pickerSearch}
                  onInput={(e) => setPickerSearch((e.target as HTMLInputElement).value)}
                />
                <div class="draft-picker-list">
                  {filteredPricebook.slice(0, 8).map((pb) => (
                    <button
                      key={pb.id}
                      type="button"
                      class="draft-picker-item"
                      disabled={addingLine}
                      onClick={() =>
                        void handleAddLine({
                          description: `${pb.code ? `${pb.code} · ` : ""}${pb.name}`,
                          quantity: 1,
                          unit_price: Number(pb.retail_price || 0),
                          source_type: "flat_rate",
                          is_taxable: pb.taxable !== 0,
                        })
                      }
                    >
                      <span>{pb.name}</span>
                      <strong class="tabular-nums">{formatCurrency(Number(pb.retail_price || 0), cur)}</strong>
                    </button>
                  ))}
                  {filteredPricebook.length === 0 && (
                    <div class="text-muted" style={{ padding: 8, fontSize: 12 }}>
                      No matching pricebook items.
                    </div>
                  )}
                </div>
              </div>
            )}

            {addMode === "inventory" && (
              <div class="draft-picker-wrap">
                <input
                  type="search"
                  class="input"
                  placeholder="Search inventory parts by name or MPN..."
                  value={pickerSearch}
                  onInput={(e) => setPickerSearch((e.target as HTMLInputElement).value)}
                />
                <div class="draft-picker-list">
                  {filteredMaterials.slice(0, 8).map((m) => {
                    const price = Number(m.retail_price || m.unit_cost || 0);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        class="draft-picker-item"
                        disabled={addingLine}
                        onClick={() =>
                          void handleAddLine({
                            description: m.part_number ? `${m.name} (${m.part_number})` : m.name,
                            quantity: 1,
                            unit_price: price,
                            source_type: "manual",
                            source_part_id: m.id,
                            is_taxable: workspace.tax_parts_default !== false,
                          })
                        }
                      >
                        <span>
                          {m.name}
                          {m.part_number ? <small class="text-muted"> · {m.part_number}</small> : null}
                        </span>
                        <strong class="tabular-nums">{formatCurrency(price, cur)}</strong>
                      </button>
                    );
                  })}
                  {filteredMaterials.length === 0 && (
                    <div class="text-muted" style={{ padding: 8, fontSize: 12 }}>
                      No matching inventory parts.
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <div class="table-scroll">
          <table class="table">
            <thead>
              <tr>
                <th>Description</th>
                <th style={{ width: 72 }}>Qty</th>
                <th style={{ width: 110 }}>Unit Price</th>
                <th class="text-right" style={{ width: 100 }}>Total</th>
                {isDraft && <th class="no-print text-right" style={{ width: 112 }}>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => {
                const isLocked = Number(line.is_locked_used_part || 0) === 1;
                const isCreditLine = line.source_type === "prior_invoice_credit";
                const isEditing = editingLineId === line.id;
                const canEditThisRow =
                  isDraft &&
                  !isCreditLine &&
                  (!isLocked || isAdminOrDispatcher);

                return (
                  <tr key={line.id} class={`table-row ${isCreditLine ? "credit-line-row" : ""}`}>
                    <td>
                      {isEditing && !isLocked ? (
                        <input
                          type="text"
                          class="input input-sm"
                          value={editDesc}
                          onInput={(e) => setEditDesc((e.target as HTMLInputElement).value)}
                        />
                      ) : (
                        <div>
                          <span>{line.description}</span>
                          {isLocked && (
                            <div class="line-source-meta">
                              <Lock size={11} />
                              <span>
                                Used Part{line.source_box_identifier ? ` · ${line.source_box_identifier}` : ""}
                              </span>
                              {line.duplicate_of_invoice_identifier && (
                                <span class="duplicate-part-badge">
                                  Duplicate of {line.duplicate_of_invoice_identifier}
                                </span>
                              )}
                            </div>
                          )}
                          {isCreditLine && (
                            <div class="line-source-meta">
                              <span>
                                Auditable Credit{line.source_invoice_identifier ? ` · ${line.source_invoice_identifier}` : ""}
                                {line.is_taxable === 0 ? " · Post-tax" : " · Pre-tax"}
                              </span>
                            </div>
                          )}
                          {!isCreditLine && line.is_taxable === 0 && (
                            <div class="line-source-meta">Non-taxable</div>
                          )}
                        </div>
                      )}
                    </td>
                    <td class="tabular-nums">
                      {isEditing && !isLocked ? (
                        <input
                          type="number"
                          step="0.5"
                          min="0.01"
                          class="input input-sm"
                          style={{ width: 64 }}
                          value={editQty}
                          onInput={(e) => setEditQty((e.target as HTMLInputElement).value)}
                        />
                      ) : (
                        line.quantity
                      )}
                    </td>
                    <td class="tabular-nums">
                      {isEditing ? (
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          class="input input-sm"
                          style={{ width: 90 }}
                          value={editPrice}
                          onInput={(e) => setEditPrice((e.target as HTMLInputElement).value)}
                        />
                      ) : (
                        formatCurrency(line.unit_price, cur)
                      )}
                    </td>
                    <td
                      class="text-right tabular-nums"
                      style={line.total < 0 ? { color: "var(--success)", fontWeight: 600 } : undefined}
                    >
                      {formatCurrency(line.total, cur)}
                    </td>
                    {isDraft && (
                      <td class="no-print text-right">
                        {isEditing ? (
                          <span class="inline-confirm-group">
                            <button
                              type="button"
                              class="btn btn-sm btn-primary"
                              disabled={busyLineId === line.id}
                              onClick={() => void handleSaveLine(line)}
                              title="Save changes"
                            >
                              <Check size={13} />
                            </button>
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() => setEditingLineId(null)}
                              title="Cancel edit"
                            >
                              <X size={13} />
                            </button>
                          </span>
                        ) : (
                          <span class="inline-confirm-group">
                            {canEditThisRow && (
                              <button
                                type="button"
                                class="btn btn-sm"
                                onClick={() => startEditLine(line)}
                                title={isLocked ? "Override unit price (Admin/Dispatcher)" : "Edit line"}
                              >
                                {isLocked ? "Price" : "Edit"}
                              </button>
                            )}
                            {isLocked ? (
                              <button
                                type="button"
                                class="btn-icon"
                                disabled
                                title="Used parts must be unmarked or returned in Parts Used to remove them."
                                style={{ opacity: 0.4, cursor: "not-allowed" }}
                              >
                                <Lock size={13} />
                              </button>
                            ) : (
                              <button
                                type="button"
                                class="btn-icon danger"
                                disabled={busyLineId === line.id}
                                onClick={() => void handleDeleteLine(line)}
                                title="Remove line item"
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
              {lines.length === 0 && (
                <tr>
                  <td colSpan={isDraft ? 5 : 4} class="text-muted" style={{ textAlign: "center", padding: 16 }}>
                    No line items yet. Add an item above before issuing this invoice.
                  </td>
                </tr>
              )}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={3} class="text-right text-muted">Subtotal</td>
                <td class="text-right tabular-nums">{formatCurrency(Number(invoice.subtotal || 0), cur)}</td>
                {isDraft && <td class="no-print" />}
              </tr>
              <tr>
                <td colSpan={3} class="text-right text-muted">
                  {isDraft && editingTaxRate ? (
                    <span class="inline-confirm-group" style={{ justifyContent: "flex-end", flexWrap: "wrap" }}>
                      {workspace.tax_zones && workspace.tax_zones.length > 0 && (
                        <select
                          class="input input-sm"
                          style={{ width: "auto", maxWidth: 165 }}
                          aria-label="Select Tax Zone"
                          value=""
                          onChange={(e) => {
                            const val = (e.target as HTMLSelectElement).value;
                            if (val !== "") setTaxRateInput(val);
                          }}
                        >
                          <option value="">Tax zone...</option>
                          {workspace.tax_zones.map((z) => (
                            <option key={z.id} value={String(z.rate_percent)}>
                              {z.name} ({z.rate_percent}%)
                            </option>
                          ))}
                        </select>
                      )}
                      <span>Tax %</span>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        max="30"
                        class="input input-sm"
                        style={{ width: 70 }}
                        value={taxRateInput}
                        onInput={(e) => setTaxRateInput((e.target as HTMLInputElement).value)}
                      />
                      <button type="button" class="btn btn-sm btn-primary" onClick={() => void handleSaveTaxRate()}>
                        Save
                      </button>
                      <button type="button" class="btn btn-sm" onClick={() => setEditingTaxRate(false)}>
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <span>
                      Tax ({Number(invoice.tax_rate || 0)}%)
                      {isDraft && (
                        <button
                          type="button"
                          class="btn-link no-print"
                          style={{ marginLeft: 6, fontSize: 11 }}
                          onClick={() => setEditingTaxRate(true)}
                        >
                          edit
                        </button>
                      )}
                    </span>
                  )}
                </td>
                <td class="text-right tabular-nums">{formatCurrency(Number(invoice.tax_amount || 0), cur)}</td>
                {isDraft && <td class="no-print" />}
              </tr>
              <tr>
                <td colSpan={3} class="text-right text-bold">Total</td>
                <td class="text-right text-bold tabular-nums" style={{ fontSize: 16 }}>
                  {formatCurrency(Number(invoice.total || 0), cur)}
                </td>
                {isDraft && <td class="no-print" />}
              </tr>
              {!isDraft && (
                <>
                  <tr>
                    <td colSpan={3} class="text-right text-muted">Amount Paid</td>
                    <td class="text-right tabular-nums" style={{ color: "var(--success)" }}>
                      {formatCurrency(computedPaid, cur)}
                    </td>
                  </tr>
                  <tr>
                    <td colSpan={3} class="text-right text-bold">Balance Due</td>
                    <td
                      class="text-right text-bold tabular-nums"
                      style={{ color: computedBalance > 0 ? "var(--warning)" : "var(--success)" }}
                    >
                      {formatCurrency(computedBalance, cur)}
                    </td>
                  </tr>
                </>
              )}
            </tfoot>
          </table>
        </div>
      </div>

      {/* Modal 1: Apply Fee / Credit (Draft only) */}
      <PortalModal
        open={showFeeCreditModal}
        title="Apply Fee / Diagnostic Credit"
        size="sm"
        onClose={() => setShowFeeCreditModal(false)}
      >
        {loadingEligible ? (
          <p class="text-muted">Checking paid prior invoices...</p>
        ) : eligibleCredits.length === 0 ? (
          <div style={{ padding: "8px 0" }}>
            <p class="text-muted">
              No paid prior invoices with remaining uncredited balance were found for this customer.
            </p>
            <div class="modal-actions">
              <button type="button" class="btn" onClick={() => setShowFeeCreditModal(false)}>
                Close
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleApplyFeeCredit} class="form-stack">
            <div class="form-field">
              <label>Paid Source Invoice</label>
              <select
                class="input"
                value={selectedSourceInvId}
                onChange={(e) => {
                  const id = (e.target as HTMLSelectElement).value;
                  setSelectedSourceInvId(id);
                  const found = eligibleCredits.find((c) => c.id === id);
                  if (found) {
                    setCreditAmountInput((found.remaining_uncredited_cents / 100).toFixed(2));
                    setCreditDescInput(`Credit: Prior Diagnostic / Service Fee (${found.identifier})`);
                  }
                }}
              >
                {eligibleCredits.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.identifier}
                    {c.job_identifier ? ` (${c.job_identifier})` : ""} — {formatCents(c.remaining_uncredited_cents, cur)} available
                  </option>
                ))}
              </select>
            </div>
            <div class="form-field">
              <label>Credit Amount ({cur})</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                class="input tabular-nums"
                value={creditAmountInput}
                onInput={(e) => setCreditAmountInput((e.target as HTMLInputElement).value)}
                required
              />
            </div>
            <div class="form-field">
              <label>Line Item Description</label>
              <input
                type="text"
                class="input"
                value={creditDescInput}
                onInput={(e) => setCreditDescInput((e.target as HTMLInputElement).value)}
                required
              />
            </div>
            <label class="checkbox-label" style={{ fontSize: 13 }}>
              <input
                type="checkbox"
                checked={creditBeforeTax}
                onChange={(e) => setCreditBeforeTax((e.target as HTMLInputElement).checked)}
              />
              Apply credit before tax (reduces taxable subtotal)
            </label>
            <div class="modal-actions">
              <button type="button" class="btn" onClick={() => setShowFeeCreditModal(false)}>
                Cancel
              </button>
              <button type="submit" class="btn btn-primary" disabled={applyingCredit}>
                {applyingCredit ? "Applying..." : "Apply Credit Line"}
              </button>
            </div>
          </form>
        )}
      </PortalModal>

      {/* Modal 2: Guarded Cancel / Void Invoice (Safeguard #3) */}
      <PortalModal
        open={showCancelModal}
        title={`Cancel / Void ${invoice.identifier}`}
        size="sm"
        onClose={() => setShowCancelModal(false)}
      >
        <div class="form-stack">
          <p class="text-muted" style={{ margin: 0, fontSize: 13 }}>
            {isPayerInvoice
              ? "Cancelling removes this warranty payer claim from A/R aging and Balances Due."
              : "Cancelling hides this invoice from the Customer Portal and excludes it from Balances Due."}
          </p>
          <div class="form-field">
            <label>Reason for Cancellation (required)</label>
            <input
              type="text"
              class="input"
              placeholder="e.g., Duplicate invoice, customer rescheduled, replaced by revised quote"
              value={cancelReason}
              onInput={(e) => setCancelReason((e.target as HTMLInputElement).value)}
              required
            />
          </div>
          {cancelWarning && (
            <div class="inline-warning-banner">
              <AlertTriangle size={16} style={{ flexShrink: 0 }} />
              <div>
                <strong>Review Required Before Cancelling</strong>
                <p style={{ margin: "4px 0 0", fontSize: 12 }}>{cancelWarning}</p>
              </div>
            </div>
          )}
          <div class="modal-actions">
            <button type="button" class="btn" onClick={() => setShowCancelModal(false)}>
              Keep Invoice
            </button>
            <button
              type="button"
              class="btn btn-danger"
              disabled={cancelling || cancelReason.trim().length < 3}
              onClick={() => void handleCancelInvoice(Boolean(cancelWarning))}
            >
              {cancelling
                ? "Cancelling..."
                : cancelWarning
                  ? "Acknowledge & Cancel Invoice"
                  : "Cancel / Void Invoice"}
            </button>
          </div>
        </div>
      </PortalModal>

      {/* Modal 3: Issue Customer Account Credit from Paid / Cancelled Invoice */}
      <PortalModal
        open={showIssueCustomerCredit}
        title="Issue Customer Account Credit"
        size="sm"
        onClose={() => setShowIssueCustomerCredit(false)}
      >
        <form onSubmit={handleIssueCustomerCredit} class="form-stack">
          <p class="text-muted" style={{ margin: 0, fontSize: 13 }}>
            Creates a tracked credit memo on this customer&apos;s account linked to {invoice.identifier}.
          </p>
          <div class="form-field">
            <label>Credit Amount ({cur})</label>
            <input
              type="number"
              step="0.01"
              min="0.01"
              class="input tabular-nums"
              value={custCreditAmount}
              onInput={(e) => setCustCreditAmount((e.target as HTMLInputElement).value)}
              required
            />
          </div>
          <div class="form-field">
            <label>Reason (required)</label>
            <input
              type="text"
              class="input"
              placeholder="e.g., Overpayment / refund kept on account"
              value={custCreditReason}
              onInput={(e) => setCustCreditReason((e.target as HTMLInputElement).value)}
              required
            />
          </div>
          <div class="modal-actions">
            <button type="button" class="btn" onClick={() => setShowIssueCustomerCredit(false)}>
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={issuingCustCredit}>
              {issuingCustCredit ? "Issuing..." : "Issue Credit Memo"}
            </button>
          </div>
        </form>
      </PortalModal>

      {/* Modal 4: Guarded Draft Invoice Deletion */}
      <DraftDeleteDialog
        open={showDeleteDraftModal}
        invoice={invoice}
        onClose={() => setShowDeleteDraftModal(false)}
        onDeleted={(deletedId) => {
          onInvoiceDeleted?.(deletedId);
        }}
        onError={(msg) => setError(msg)}
      />
    </div>
  );
}
