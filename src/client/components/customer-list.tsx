import { useState } from "preact/hooks";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { isOfflineReadUnavailable } from "../offline";
import { CreateCustomer } from "./create-customer";
import { EditCustomerModal } from "./edit-customer-modal";
import { OfflineUnavailable } from "./offline-unavailable";
import { Pagination } from "./pagination";
import { EntityTagBadges } from "./entity-tags-picker";
import { TagFilterBar } from "./tag-filter-bar";
import { Edit3, Plus, Search, Trash2 } from "lucide-preact";
import type { Customer } from "../types";

export function CustomerList() {
  const {
    customers, customersPag, setCustomersPage, customersSearch, setCustomersSearch,
    customersTagFilter, setCustomersTagFilter, customersTagMatch, setCustomersTagMatch,
    customersKindFilter, setCustomersKindFilter,
    workspace, authStatus,
    navigate, deleteCustomer, isAgent, liveDataLoaded,
  } = useApp();
  const { readOnly } = useConnectivity();
  const [showCreate, setShowCreate] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);
  const hasActiveFilters = Boolean(customersSearch || customersTagFilter.length > 0);
  const isAdminOrDispatcher =
    !authStatus.rbacEnabled ||
    Boolean(authStatus.user?.isSystemAdmin) ||
    authStatus.user?.role === "admin" ||
    authStatus.user?.role === "dispatcher" ||
    Boolean(authStatus.user?.effectivePermissions?.["action.jobs.assign_dispatch"]);
  const showPayerKindTabs = Boolean(workspace.warranty_billing_enabled) && isAdminOrDispatcher;
  const viewingPayers = showPayerKindTabs && customersKindFilter === "billing_payer";

  if (isOfflineReadUnavailable(liveDataLoaded, readOnly)) {
    return (
      <div class="page">
        <div class="page-header">
          <h1>Customers</h1>
        </div>
        <OfflineUnavailable
          title="Customers"
          description="Customer records stay off-device. Open Schedule to view saved visits and job packets."
        />
      </div>
    );
  }

  return (
    <div class="page">
      <div class="page-header">
        <h1>Customers</h1>
        <button class="btn btn-primary" disabled={readOnly} onClick={() => setShowCreate(true)}>
          <Plus size={16} /> New Customer
        </button>
      </div>

      <div class="toolbar" style={{ flexWrap: "wrap", gap: "10px" }}>
        {showPayerKindTabs && (
          <div class="filter-group" role="tablist" aria-label="Customer account kind">
            <button
              type="button"
              role="tab"
              aria-selected={customersKindFilter === "customer"}
              class={`filter-btn ${customersKindFilter === "customer" ? "active" : ""}`}
              onClick={() => setCustomersKindFilter("customer")}
            >
              Customers
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={customersKindFilter === "billing_payer"}
              class={`filter-btn ${customersKindFilter === "billing_payer" ? "active" : ""}`}
              onClick={() => setCustomersKindFilter("billing_payer")}
            >
              Billing Payers
            </button>
          </div>
        )}
        <div class="search-box">
          <Search size={14} class="search-icon" />
          <input
            type="text"
            placeholder={viewingPayers ? "Search billing payers..." : "Search customers..."}
            value={customersSearch}
            onInput={(e) => setCustomersSearch((e.target as HTMLInputElement).value)}
          />
        </div>
      </div>

      <TagFilterBar
        entityType="customer"
        selectedTagIds={customersTagFilter}
        onChangeSelectedTagIds={setCustomersTagFilter}
        matchMode={customersTagMatch}
        onChangeMatchMode={setCustomersTagMatch}
      />

      {customers.length === 0 ? (
        <div class="empty-state">
          <p>
            {hasActiveFilters
              ? viewingPayers
                ? "No billing payers match your current filters."
                : "No customers match your current filters."
              : viewingPayers
                ? "No billing payer accounts yet. Configure Payer Profiles in Settings to create corporate warranty payers."
                : "Add a customer to start scheduling service."}
          </p>
          <button
            class="btn"
            onClick={() => {
              if (hasActiveFilters) {
                setCustomersSearch("");
                setCustomersTagFilter([]);
              } else if (viewingPayers) {
                navigate("/settings/billing/payers");
              } else {
                setShowCreate(true);
              }
            }}
          >
            {hasActiveFilters
              ? "Clear filters"
              : viewingPayers
                ? "Open Payers & Warranties Settings"
                : "Add your first customer"}
          </button>
        </div>
      ) : (
        <>
          <div class="table-scroll desktop-only-table">
            <table class="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Phone</th>
                  <th>Email</th>
                  <th>Address</th>
                  <th>Jobs</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {customers.map((c) => (
                  <tr key={c.id} class="table-row clickable" onClick={() => navigate(`/customers/${c.id}`)}>
                    <td class="text-bold">
                      <div class="table-cell-with-tags">
                        <span>{c.name}</span>
                        <EntityTagBadges tags={c.tags} maxVisible={2} />
                      </div>
                    </td>
                    <td class="text-muted">{c.phone || "—"}</td>
                    <td class="text-muted">{c.email || "—"}</td>
                    <td class="text-muted">{[c.address, c.city, c.state].filter(Boolean).join(", ") || "—"}</td>
                    <td class="tabular-nums">{c.job_count || 0}</td>
                    <td>
                      <div class="action-btns">
                        <button
                          type="button"
                          class="btn-icon"
                          title="Edit customer"
                          aria-label={`Edit ${c.name}`}
                          disabled={readOnly}
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditingCustomer(c);
                          }}
                        >
                          <Edit3 size={14} />
                        </button>
                        {isAgent && (
                          <button
                            type="button"
                            class="btn-icon danger"
                            title="Delete customer"
                            aria-label={`Delete ${c.name}`}
                            disabled={readOnly}
                            onClick={(e) => { e.stopPropagation(); deleteCustomer(c.id); }}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div class="mobile-card-list">
            {customers.map((c) => (
              <div key={c.id} class="mobile-record-card" onClick={() => navigate(`/customers/${c.id}`)}>
                <div class="mobile-record-top">
                  <strong class="mobile-record-title">{c.name}</strong>
                  <span class="badge badge-muted tabular-nums">{c.job_count || 0} jobs</span>
                </div>
                {c.tags && c.tags.length > 0 && (
                  <div style={{ marginTop: "2px" }}>
                    <EntityTagBadges tags={c.tags} maxVisible={3} />
                  </div>
                )}
                <div class="mobile-record-meta">
                  <span>{[c.address, c.city, c.state].filter(Boolean).join(", ") || "No address on file"}</span>
                </div>
                <div class="mobile-record-foot">
                  <span class="text-muted">{c.phone || c.email || "No contact info"}</span>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={readOnly}
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditingCustomer(c);
                    }}
                  >
                    <Edit3 size={13} /> Edit
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <Pagination pag={customersPag} setPage={setCustomersPage} />
      {showCreate && <CreateCustomer onClose={() => setShowCreate(false)} />}
      {editingCustomer && (
        <EditCustomerModal
          customerId={editingCustomer.id}
          initialCustomer={editingCustomer}
          onClose={() => setEditingCustomer(null)}
        />
      )}
    </div>
  );
}
