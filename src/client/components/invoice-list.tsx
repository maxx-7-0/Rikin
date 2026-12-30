import { useEffect, useState } from "preact/hooks";
import { Plus, Trash2 } from "lucide-preact";
import { api } from "../api";
import { StatusBadge } from "./status-badge";
import { OfflineUnavailable } from "./offline-unavailable";
import { PortalModal } from "./portal-modal";
import { DraftDeleteDialog } from "./draft-delete-dialog";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { isOfflineReadUnavailable } from "../offline";
import { Pagination } from "./pagination";
import { formatCurrency, formatLocalDateTime } from "../utils/billing-format";
import type { Invoice, Job } from "../types";

const STATUSES: { value: string; label: string }[] = [
  { value: "", label: "All" },
  { value: "draft", label: "Draft" },
  { value: "sent", label: "Sent" },
  { value: "partial", label: "Partial" },
  { value: "paid", label: "Paid" },
  { value: "overdue", label: "Overdue" },
  { value: "cancelled", label: "Cancelled" },
];

function computeDefaultDueDate(termsDays: number): string {
  const days = Number.isFinite(termsDays) && termsDays >= 0 ? termsDays : 14;
  return new Date(Date.now() + days * 86400000).toISOString().split("T")[0];
}

export function InvoiceList() {
  const {
    invoices,
    invoicesPag,
    setInvoicesPage,
    invoicesStatusFilter,
    setInvoicesStatusFilter,
    invoicesBillToFilter,
    setInvoicesBillToFilter,
    workspace,
    navigate,
    addInvoice,
    deleteInvoice,
    customerLookup,
    authStatus,
    liveDataLoaded,
    setError,
  } = useApp();
  const { readOnly } = useConnectivity();

  const [deleteTarget, setDeleteTarget] = useState<Invoice | null>(null);
  const [showNewDraftModal, setShowNewDraftModal] = useState(false);
  const [newCustomerId, setNewCustomerId] = useState("");
  const [newJobId, setNewJobId] = useState("");
  const [newDueDate, setNewDueDate] = useState(() =>
    computeDefaultDueDate(workspace.default_payment_terms_days),
  );
  const [customerJobs, setCustomerJobs] = useState<Job[]>([]);
  const [loadingCustomerJobs, setLoadingCustomerJobs] = useState(false);
  const [creatingDraft, setCreatingDraft] = useState(false);

  const cur = workspace.currency_symbol || "$";
  const perms = authStatus.user?.effectivePermissions;
  const isSystemAdmin = Boolean(authStatus.user?.isSystemAdmin || authStatus.user?.role === "admin");
  const isAdminOrDispatcher =
    !authStatus.rbacEnabled ||
    isSystemAdmin ||
    authStatus.user?.role === "dispatcher" ||
    Boolean(perms?.["action.jobs.assign_dispatch"]);
  const showPayerFilterTabs = Boolean(workspace.warranty_billing_enabled) && isAdminOrDispatcher;
  const canCreateInvoice =
    !readOnly &&
    (!authStatus.rbacEnabled || isSystemAdmin || Boolean(perms?.["action.quotes.create_send"]));
  const canDeleteDraft =
    !readOnly &&
    (!authStatus.rbacEnabled || isSystemAdmin || Boolean(perms?.["action.jobs.delete"]));

  useEffect(() => {
    if (!showNewDraftModal || !newCustomerId) {
      setCustomerJobs([]);
      return;
    }
    let cancelled = false;
    setLoadingCustomerJobs(true);
    api<{ jobs?: Job[]; data?: Job[] }>(
      "GET",
      `/api/jobs?customer_id=${encodeURIComponent(newCustomerId)}&limit=50`,
    )
      .then((res) => {
        if (!cancelled) {
          const list = Array.isArray(res.jobs) ? res.jobs : Array.isArray(res.data) ? res.data : [];
          setCustomerJobs(list.filter((j) => j.customer_id === newCustomerId));
        }
      })
      .catch(() => {
        if (!cancelled) setCustomerJobs([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingCustomerJobs(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showNewDraftModal, newCustomerId]);

  const openNewDraftModal = () => {
    setNewCustomerId(customerLookup[0]?.id || "");
    setNewJobId("");
    setNewDueDate(computeDefaultDueDate(workspace.default_payment_terms_days));
    setShowNewDraftModal(true);
  };

  const handleCreateQuickDraft = async (e: Event) => {
    e.preventDefault();
    if (!newCustomerId || creatingDraft) return;
    setCreatingDraft(true);
    try {
      const created = await addInvoice({
        customer_id: newCustomerId,
        job_id: newJobId || null,
        due_date: newDueDate || undefined,
        lines: [],
      });
      setShowNewDraftModal(false);
      if (created?.id) {
        navigate(`/invoices/${created.id}`);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setCreatingDraft(false);
    }
  };

  if (isOfflineReadUnavailable(liveDataLoaded, readOnly)) {
    return (
      <div class="page">
        <div class="page-header">
          <h1>Invoices</h1>
        </div>
        <OfflineUnavailable
          title="Invoices"
          description="Billing and invoice records stay off-device. Open Schedule to view saved visits and job packets."
        />
      </div>
    );
  }

  // Separate Drafts from Issued A/R so Draft invoices never inflate Issued Balances Due
  const draftInvoices = invoices.filter((inv) => inv.status === "draft");
  const issuedInvoices = invoices.filter((inv) => inv.status !== "draft" && inv.status !== "cancelled");

  const draftTotal = draftInvoices.reduce((sum, inv) => sum + Number(inv.total || 0), 0);
  const issuedTotal = issuedInvoices.reduce((sum, inv) => sum + Number(inv.total || 0), 0);
  const issuedPaid = issuedInvoices.reduce((sum, inv) => {
    const paid = inv.amount_paid ?? (inv.status === "paid" ? inv.total : 0);
    return sum + Number(paid || 0);
  }, 0);
  const issuedBalance = issuedInvoices.reduce((sum, inv) => {
    const paid = inv.amount_paid ?? (inv.status === "paid" ? inv.total : 0);
    const bal = inv.balance_due ?? Math.max(0, Number(inv.total || 0) - Number(paid || 0));
    return sum + Number(bal || 0);
  }, 0);

  return (
    <div class="page">
      <div class="page-header">
        <h1>Invoices</h1>
        {canCreateInvoice && (
          <div class="page-header-right">
            <button
              type="button"
              class="btn btn-primary"
              disabled={creatingDraft}
              onClick={openNewDraftModal}
            >
              <Plus size={15} /> New Invoice
            </button>
          </div>
        )}
      </div>

      <div class="toolbar" style={{ flexWrap: "wrap", gap: "10px" }}>
        {showPayerFilterTabs && (
          <div class="filter-group" role="tablist" aria-label="Invoice billing target">
            {(
              [
                ["customer", "Customer Invoices"],
                ["payer", "Warranty Payers (A/R)"],
                ["all", "All"],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={invoicesBillToFilter === val}
                class={`filter-btn ${invoicesBillToFilter === val ? "active" : ""}`}
                onClick={() => setInvoicesBillToFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div class="filter-group">
          {STATUSES.map((s) => (
            <button
              key={s.value}
              class={`filter-btn ${invoicesStatusFilter === s.value ? "active" : ""}`}
              onClick={() => setInvoicesStatusFilter(s.value)}
            >
              {s.value === "sent" && invoicesBillToFilter === "payer" ? "Claim Submitted" : s.label}
            </button>
          ))}
        </div>
      </div>

      {invoices.length === 0 ? (
        <div class="empty-state">
          <p>No invoices yet</p>
          <p class="text-muted">Create a new Draft invoice above or convert an approved estimate</p>
        </div>
      ) : (
        <>
          <div class="table-scroll desktop-only-table">
            <table class="table">
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Customer</th>
                  <th>Job</th>
                  <th>Status</th>
                  <th>Due Date</th>
                  <th class="text-right">Total</th>
                  <th class="text-right">Paid</th>
                  <th class="text-right">Balance</th>
                  {canDeleteDraft && <th class="text-right">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {invoices.map((inv) => {
                  const isDraft = inv.status === "draft";
                  const isCancelled = inv.status === "cancelled";
                  const paid = isDraft ? 0 : inv.amount_paid ?? (inv.status === "paid" ? inv.total : 0);
                  const balance =
                    isDraft || isCancelled
                      ? 0
                      : inv.balance_due ?? Math.max(0, Number((inv.total - paid).toFixed(2)));
                  const canDeleteRow =
                    canDeleteDraft &&
                    isDraft &&
                    Math.round(Number(inv.amount_paid || 0) * 100) === 0;
                  const isPayer = inv.bill_to_type === "payer";
                  return (
                    <tr key={inv.id} class="table-row clickable" onClick={() => navigate(`/invoices/${inv.id}`)}>
                      <td>
                        <div class="flex flex-wrap items-center gap-1.5">
                          <span class="identifier">{inv.identifier}</span>
                          {isPayer && (
                            <span class="inline-flex items-center rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300">
                              Payer A/R
                            </span>
                          )}
                        </div>
                        {isPayer && (inv.claim_number || inv.auth_number) && (
                          <div class="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {inv.claim_number ? `Warranty #${inv.claim_number}` : ""}
                            {inv.claim_number && inv.auth_number ? " · " : ""}
                            {inv.auth_number ? `Approval #${inv.auth_number}` : ""}
                          </div>
                        )}
                      </td>
                      <td>{inv.customer_name || "—"}</td>
                      <td class="text-muted">{inv.job_identifier || "—"}</td>
                      <td>
                        {isPayer && inv.status === "sent" ? (
                          <span class="inline-flex items-center rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300">
                            Claim Submitted
                          </span>
                        ) : (
                          <StatusBadge status={inv.status} />
                        )}
                      </td>
                      <td class="text-muted">
                        {inv.due_date ? formatLocalDateTime(inv.due_date, { dateOnly: true }) : "—"}
                      </td>
                      <td class="text-bold text-right tabular-nums">{formatCurrency(inv.total, cur)}</td>
                      <td class="text-muted text-right tabular-nums">
                        {isDraft ? "—" : formatCurrency(paid, cur)}
                      </td>
                      <td
                        class="text-bold text-right tabular-nums"
                        style={{
                          color: isDraft || isCancelled
                            ? "var(--text-muted)"
                            : balance > 0
                              ? "var(--warning)"
                              : "var(--success)",
                        }}
                      >
                        {isDraft ? "Draft" : isCancelled ? "—" : formatCurrency(balance, cur)}
                      </td>
                      {canDeleteDraft && (
                        <td class="text-right" onClick={(e) => e.stopPropagation()}>
                          {canDeleteRow ? (
                            <button
                              type="button"
                              class="btn btn-sm btn-danger"
                              onClick={() => setDeleteTarget(inv)}
                              title={`Delete Draft ${inv.identifier}`}
                            >
                              <Trash2 size={13} /> Delete Draft
                            </button>
                          ) : (
                            <span class="text-muted" style={{ fontSize: 12 }}>—</span>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={5}>
                    Issued A/R · {issuedInvoices.length} invoice{issuedInvoices.length === 1 ? "" : "s"}
                  </td>
                  <td class="text-right tabular-nums">{formatCurrency(issuedTotal, cur)}</td>
                  <td class="text-right text-muted tabular-nums">{formatCurrency(issuedPaid, cur)}</td>
                  <td class="text-right text-bold tabular-nums">{formatCurrency(issuedBalance, cur)}</td>
                  {canDeleteDraft && <td />}
                </tr>
                {draftInvoices.length > 0 && (
                  <tr class="text-muted">
                    <td colSpan={5}>
                      Drafts (excluded from Balance Due) · {draftInvoices.length} draft{draftInvoices.length === 1 ? "" : "s"}
                    </td>
                    <td class="text-right tabular-nums">{formatCurrency(draftTotal, cur)}</td>
                    <td class="text-right tabular-nums">—</td>
                    <td class="text-right tabular-nums">—</td>
                    {canDeleteDraft && <td />}
                  </tr>
                )}
              </tfoot>
            </table>
          </div>

          <div class="mobile-card-list">
            {invoices.map((inv) => {
              const isDraft = inv.status === "draft";
              const isCancelled = inv.status === "cancelled";
              const paid = isDraft ? 0 : inv.amount_paid ?? (inv.status === "paid" ? inv.total : 0);
              const balance =
                isDraft || isCancelled
                  ? 0
                  : inv.balance_due ?? Math.max(0, Number((inv.total - paid).toFixed(2)));
              const canDeleteRow =
                canDeleteDraft &&
                isDraft &&
                Math.round(Number(inv.amount_paid || 0) * 100) === 0;
              const isPayer = inv.bill_to_type === "payer";
              return (
                <div key={inv.id} class="mobile-record-card" onClick={() => navigate(`/invoices/${inv.id}`)}>
                  <div class="mobile-record-top">
                    <div class="flex items-center gap-1.5">
                      <span class="identifier">{inv.identifier}</span>
                      {isPayer && (
                        <span class="inline-flex items-center rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300">
                          Payer A/R
                        </span>
                      )}
                    </div>
                    {isPayer && inv.status === "sent" ? (
                      <span class="inline-flex items-center rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300">
                        Claim Submitted
                      </span>
                    ) : (
                      <StatusBadge status={inv.status} />
                    )}
                  </div>
                  <div class="mobile-record-title">{inv.customer_name || (isPayer ? "Billing Payer" : "Customer")}</div>
                  {isPayer && (inv.claim_number || inv.auth_number) && (
                    <div class="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      {inv.claim_number ? `Warranty #${inv.claim_number}` : ""}
                      {inv.claim_number && inv.auth_number ? " · " : ""}
                      {inv.auth_number ? `Approval #${inv.auth_number}` : ""}
                    </div>
                  )}
                  <div class="mobile-record-meta">
                    <span>
                      {inv.due_date
                        ? `Due ${formatLocalDateTime(inv.due_date, { dateOnly: true })}`
                        : "No due date"}
                    </span>
                    {inv.job_identifier && <span> · {inv.job_identifier}</span>}
                  </div>
                  <div class="mobile-record-foot">
                    <span class="tabular-nums text-muted">
                      Total {formatCurrency(inv.total, cur)}{!isDraft ? ` · Paid ${formatCurrency(paid, cur)}` : ""}
                    </span>
                    <strong
                      class="tabular-nums"
                      style={{
                        color: isDraft || isCancelled
                          ? "var(--text-muted)"
                          : balance > 0
                            ? "var(--warning)"
                            : "var(--success)",
                      }}
                    >
                      {isDraft ? "Draft" : isCancelled ? "Cancelled" : `Bal ${formatCurrency(balance, cur)}`}
                    </strong>
                  </div>
                  {canDeleteRow && (
                    <div
                      style={{ marginTop: 8, display: "flex", justifyContent: "flex-end" }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        onClick={() => setDeleteTarget(inv)}
                      >
                        <Trash2 size={13} /> Delete Draft
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      <Pagination pag={invoicesPag} setPage={setInvoicesPage} />

      {/* Quick New Draft Invoice Modal */}
      <PortalModal
        open={showNewDraftModal}
        title="New Draft Invoice"
        subtitle="Create a Draft invoice and add line items on the next screen"
        size="sm"
        onClose={() => {
          if (!creatingDraft) setShowNewDraftModal(false);
        }}
      >
        <form onSubmit={handleCreateQuickDraft} class="form-stack">
          <div class="form-field">
            <label htmlFor="new-draft-customer">Customer *</label>
            <select
              id="new-draft-customer"
              class="input"
              value={newCustomerId}
              onChange={(e) => {
                setNewCustomerId((e.target as HTMLSelectElement).value);
                setNewJobId("");
              }}
              required
            >
              <option value="">Select customer...</option>
              {customerLookup.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          <div class="form-field">
            <label htmlFor="new-draft-job">Link to Job (optional)</label>
            <select
              id="new-draft-job"
              class="input"
              value={newJobId}
              disabled={!newCustomerId || loadingCustomerJobs}
              onChange={(e) => setNewJobId((e.target as HTMLSelectElement).value)}
            >
              <option value="">
                {loadingCustomerJobs ? "Loading customer jobs..." : "Standalone invoice (no job)"}
              </option>
              {customerJobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.identifier} — {j.service_type_name || j.status}
                  {j.scheduled_date ? ` (${j.scheduled_date})` : ""}
                </option>
              ))}
            </select>
          </div>

          <div class="form-field">
            <label htmlFor="new-draft-due">Due Date</label>
            <input
              id="new-draft-due"
              type="date"
              class="input"
              value={newDueDate}
              onInput={(e) => setNewDueDate((e.target as HTMLInputElement).value)}
            />
          </div>

          <div class="modal-actions">
            <button
              type="button"
              class="btn"
              disabled={creatingDraft}
              onClick={() => setShowNewDraftModal(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              class="btn btn-primary"
              disabled={creatingDraft || !newCustomerId}
            >
              {creatingDraft ? "Creating..." : "Create Draft"}
            </button>
          </div>
        </form>
      </PortalModal>

      {/* Safe Draft Delete Dialog */}
      <DraftDeleteDialog
        open={Boolean(deleteTarget)}
        invoice={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleted={(deletedId) => {
          void deleteInvoice(deletedId, { skipApi: true });
        }}
        onError={(msg) => setError(msg)}
      />
    </div>
  );
}
