import { useState } from "preact/hooks";
import { StatusBadge } from "./status-badge";
import { OfflineUnavailable } from "./offline-unavailable";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { isOfflineReadUnavailable } from "../offline";
import { Pagination } from "./pagination";
import { Trash2 } from "lucide-preact";

const STATUSES: { value: string; label: string }[] = [
  { value: "", label: "All" },
  { value: "draft", label: "Draft" },
  { value: "sent", label: "Sent" },
  { value: "partial", label: "Partial" },
  { value: "paid", label: "Paid" },
  { value: "overdue", label: "Overdue" },
  { value: "cancelled", label: "Cancelled" },
];

export function InvoiceList() {
  const {
    invoices, invoicesPag, setInvoicesPage, invoicesStatusFilter, setInvoicesStatusFilter,
    workspace, navigate, deleteInvoice, isAgent, liveDataLoaded,
  } = useApp();
  const { readOnly } = useConnectivity();
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const cur = workspace.currency_symbol || "$";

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
      </div>

      <div class="toolbar">
        <div class="filter-group">
          {STATUSES.map((s) => (
            <button
              key={s.value}
              class={`filter-btn ${invoicesStatusFilter === s.value ? "active" : ""}`}
              onClick={() => setInvoicesStatusFilter(s.value)}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      {invoices.length === 0 ? (
        <div class="empty-state">
          <p>No invoices yet</p>
          <p class="text-muted">Create invoices from jobs or approved estimates</p>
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
                  {isAgent && <th>Actions</th>}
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
                  return (
                    <tr key={inv.id} class="table-row clickable" onClick={() => navigate(`/invoices/${inv.id}`)}>
                      <td><span class="identifier">{inv.identifier}</span></td>
                      <td>{inv.customer_name || "—"}</td>
                      <td class="text-muted">{inv.job_identifier || "—"}</td>
                      <td>
                        <StatusBadge status={inv.status} />
                      </td>
                      <td class="text-muted">{inv.due_date || "—"}</td>
                      <td class="text-bold text-right tabular-nums">{cur}{inv.total.toFixed(2)}</td>
                      <td class="text-muted text-right tabular-nums">
                        {isDraft ? "—" : `${cur}${paid.toFixed(2)}`}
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
                        {isDraft ? "Draft" : isCancelled ? "—" : `${cur}${balance.toFixed(2)}`}
                      </td>
                      {isAgent && (
                        <td onClick={(e) => e.stopPropagation()}>
                          {confirmDeleteId === inv.id ? (
                            <span class="inline-confirm-group">
                              <button class="btn btn-sm btn-danger" onClick={() => { setConfirmDeleteId(null); void deleteInvoice(inv.id); }}>
                                Confirm
                              </button>
                              <button class="btn btn-sm" onClick={() => setConfirmDeleteId(null)}>
                                Cancel
                              </button>
                            </span>
                          ) : (
                            <button class="btn-icon danger" onClick={() => setConfirmDeleteId(inv.id)}>
                              <Trash2 size={14} />
                            </button>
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
                  <td class="text-right tabular-nums">{cur}{issuedTotal.toFixed(2)}</td>
                  <td class="text-right text-muted tabular-nums">{cur}{issuedPaid.toFixed(2)}</td>
                  <td class="text-right text-bold tabular-nums">{cur}{issuedBalance.toFixed(2)}</td>
                  {isAgent && <td />}
                </tr>
                {draftInvoices.length > 0 && (
                  <tr class="text-muted">
                    <td colSpan={5}>
                      Drafts (excluded from Balance Due) · {draftInvoices.length} draft{draftInvoices.length === 1 ? "" : "s"}
                    </td>
                    <td class="text-right tabular-nums">{cur}{draftTotal.toFixed(2)}</td>
                    <td class="text-right tabular-nums">—</td>
                    <td class="text-right tabular-nums">—</td>
                    {isAgent && <td />}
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
              return (
                <div key={inv.id} class="mobile-record-card" onClick={() => navigate(`/invoices/${inv.id}`)}>
                  <div class="mobile-record-top">
                    <span class="identifier">{inv.identifier}</span>
                    <StatusBadge status={inv.status} />
                  </div>
                  <div class="mobile-record-title">{inv.customer_name || "Customer"}</div>
                  <div class="mobile-record-meta">
                    <span>{inv.due_date ? `Due ${inv.due_date}` : "No due date"}</span>
                    {inv.job_identifier && <span> · {inv.job_identifier}</span>}
                  </div>
                  <div class="mobile-record-foot">
                    <span class="tabular-nums text-muted">
                      Total {cur}{inv.total.toFixed(2)}{!isDraft ? ` · Paid ${cur}${paid.toFixed(2)}` : ""}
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
                      {isDraft ? "Draft" : isCancelled ? "Cancelled" : `Bal ${cur}${balance.toFixed(2)}`}
                    </strong>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      <Pagination pag={invoicesPag} setPage={setInvoicesPage} />
    </div>
  );
}
