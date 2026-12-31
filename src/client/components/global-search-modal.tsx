import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import {
  Briefcase,
  Cpu,
  FileSpreadsheet,
  FileText,
  Package,
  RotateCcw,
  Search,
  SlidersHorizontal,
  User,
  X,
} from "lucide-preact";
import type { GlobalSearchResults, GlobalSearchScope } from "../types";

interface FlatHit {
  key: string;
  group: string;
  title: string;
  subtitle: string;
  meta: string;
  matchedField?: string;
  matchedValue?: string;
  href: string;
}

interface SearchFiltersState {
  scope: GlobalSearchScope;
  field: string;
  status: string;
  serviceTypeId: string;
  dispatchSource: string;
  techId: string;
  dateFrom: string;
  dateTo: string;
}

const SESSION_FILTERS_KEY = "rikin_search_filters_v1";

const DEFAULT_FILTERS: SearchFiltersState = {
  scope: "all",
  field: "any",
  status: "",
  serviceTypeId: "",
  dispatchSource: "",
  techId: "",
  dateFrom: "",
  dateTo: "",
};

const SCOPE_OPTIONS: Array<{ value: GlobalSearchScope; label: string }> = [
  { value: "all", label: "All" },
  { value: "jobs", label: "Jobs" },
  { value: "customers", label: "Customers" },
  { value: "assets", label: "Assets" },
  { value: "quotes", label: "Quotes" },
  { value: "invoices", label: "Invoices" },
  { value: "materials", label: "Materials" },
];

const TICKET_STATUS_OPTIONS = [
  { value: "", label: "All statuses" },
  { value: "scheduled", label: "Scheduled" },
  { value: "en_route", label: "En Route" },
  { value: "in_progress", label: "In Progress" },
  { value: "parts_pending", label: "Parts Pending" },
  { value: "parts_received", label: "Parts Received" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled" },
  { value: "closed", label: "Closed" },
];

function loadSavedFilters(): SearchFiltersState {
  try {
    const raw = window.sessionStorage.getItem(SESSION_FILTERS_KEY);
    if (!raw) return DEFAULT_FILTERS;
    const parsed = JSON.parse(raw) as Partial<SearchFiltersState>;
    const validScope = SCOPE_OPTIONS.some((o) => o.value === parsed.scope)
      ? (parsed.scope as GlobalSearchScope)
      : "all";
    return {
      scope: validScope,
      field: typeof parsed.field === "string" && parsed.field ? parsed.field : "any",
      status: typeof parsed.status === "string" ? parsed.status : "",
      serviceTypeId: typeof parsed.serviceTypeId === "string" ? parsed.serviceTypeId : "",
      dispatchSource: typeof parsed.dispatchSource === "string" ? parsed.dispatchSource : "",
      techId: typeof parsed.techId === "string" ? parsed.techId : "",
      dateFrom: typeof parsed.dateFrom === "string" ? parsed.dateFrom : "",
      dateTo: typeof parsed.dateTo === "string" ? parsed.dateTo : "",
    };
  } catch {
    return DEFAULT_FILTERS;
  }
}

export function GlobalSearchModal({ onClose }: { onClose: () => void }) {
  const {
    navigate,
    workspace,
    serviceTypes,
    technicianLookup,
    customization,
    getCoreFieldMeta,
  } = useApp();

  const [queryText, setQueryText] = useState("");
  const [filters, setFilters] = useState<SearchFiltersState>(() => loadSavedFilters());
  const [showTicketFilters, setShowTicketFilters] = useState(() => {
    const saved = loadSavedFilters();
    return Boolean(
      saved.status ||
        saved.serviceTypeId ||
        saved.dispatchSource ||
        saved.techId ||
        saved.dateFrom ||
        saved.dateTo,
    );
  });
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<GlobalSearchResults | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const requestSeqRef = useRef(0);

  useBackLayer({
    open: true,
    id: "global-search-modal",
    onClose,
  });

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(SESSION_FILTERS_KEY, JSON.stringify(filters));
    } catch {
      // ignore storage quota errors
    }
  }, [filters]);

  const dispatchSourceOptions = useMemo(() => {
    const meta = getCoreFieldMeta("job", "dispatch_source");
    return Array.isArray(meta.options) ? meta.options.filter(Boolean) : [];
  }, [getCoreFieldMeta]);

  const customFieldOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const def of customization.customFields || []) {
      if (!def.is_active || !def.field_key) continue;
      if (!seen.has(def.field_key)) {
        seen.set(def.field_key, def.display_label || def.field_key);
      }
    }
    return Array.from(seen.entries()).map(([key, label]) => ({
      value: `custom:${key}`,
      label,
    }));
  }, [customization.customFields]);

  const activeTicketFilterCount = useMemo(() => {
    let count = 0;
    if (filters.status) count += 1;
    if (filters.serviceTypeId) count += 1;
    if (filters.dispatchSource) count += 1;
    if (filters.techId) count += 1;
    if (filters.dateFrom || filters.dateTo) count += 1;
    return count;
  }, [filters]);

  const hasStructuredFilter = activeTicketFilterCount > 0 || filters.field !== "any";
  const hasAnyFilter = hasStructuredFilter || filters.scope !== "all";
  const trimmedQuery = queryText.trim();
  const isOneCharNoFilter = trimmedQuery.length === 1 && !hasStructuredFilter;
  const canQuery = trimmedQuery.length >= 2 || hasStructuredFilter;

  useEffect(() => {
    if (!canQuery) {
      setResults(null);
      setLoading(false);
      return;
    }

    const seq = ++requestSeqRef.current;
    const controller = new AbortController();
    setLoading(true);

    const qs = new URLSearchParams();
    if (trimmedQuery) qs.set("q", trimmedQuery);
    if (filters.scope !== "all") qs.set("scope", filters.scope);
    if (filters.field !== "any") qs.set("field", filters.field);
    if (filters.status) qs.set("status", filters.status);
    if (filters.serviceTypeId) qs.set("serviceTypeId", filters.serviceTypeId);
    if (filters.dispatchSource) qs.set("dispatchSource", filters.dispatchSource);
    if (filters.techId) qs.set("techId", filters.techId);
    if (filters.dateFrom) qs.set("dateFrom", filters.dateFrom);
    if (filters.dateTo) qs.set("dateTo", filters.dateTo);

    const timer = window.setTimeout(() => {
      api<GlobalSearchResults>("GET", `/api/search?${qs.toString()}`, undefined, {
        signal: controller.signal,
      })
        .then((res) => {
          if (seq === requestSeqRef.current) {
            setResults(res);
            setActiveIndex(0);
          }
        })
        .catch((err) => {
          if ((err as { name?: string } | null)?.name === "AbortError") return;
          if (seq === requestSeqRef.current) setResults(null);
        })
        .finally(() => {
          if (seq === requestSeqRef.current) setLoading(false);
        });
    }, 180);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canQuery, trimmedQuery, filters]);

  const updateFilter = <K extends keyof SearchFiltersState>(key: K, value: SearchFiltersState[K]) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
  };

  const clearFilters = () => {
    setFilters(DEFAULT_FILTERS);
    setShowTicketFilters(false);
  };

  const totalCount = useMemo(() => {
    if (!results?.counts) return null;
    const c = results.counts;
    return (
      (c.jobs || 0) +
      (c.customers || 0) +
      (c.assets || 0) +
      (c.quotes || 0) +
      (c.invoices || 0) +
      (c.materials || 0)
    );
  }, [results?.counts]);

  const scopeCountFor = (scope: GlobalSearchScope): number | null => {
    if (!results?.counts) return null;
    if (scope === "all") return totalCount;
    return results.counts[scope] ?? 0;
  };

  const flatHits = useMemo<FlatHit[]>(() => {
    if (!results) return [];
    const cur = workspace.currency_symbol || "$";
    const list: FlatHit[] = [];

    for (const j of results.jobs || []) {
      list.push({
        key: `job-${j.id}`,
        group: "Jobs",
        title: `${j.identifier}${j.customer_name ? ` — ${j.customer_name}` : ""}`,
        subtitle: [j.service_type_name, j.address].filter(Boolean).join(" · "),
        meta: `${j.scheduled_date || "Unscheduled"} · ${j.status.replace(/_/g, " ")}`,
        matchedField: j.matchedField,
        matchedValue: j.matchedValue,
        href: `/jobs/${j.id}`,
      });
    }
    for (const c of results.customers || []) {
      list.push({
        key: `cust-${c.id}`,
        group: "Customers",
        title: c.name,
        subtitle: [c.address, c.city].filter(Boolean).join(", ") || "Customer profile",
        meta: c.phone || c.email || "",
        matchedField: c.matchedField,
        matchedValue: c.matchedValue,
        href: `/customers/${c.id}`,
      });
    }
    for (const a of results.assets || []) {
      list.push({
        key: `asset-${a.id}`,
        group: "Equipment & Assets",
        title: a.name,
        subtitle: [a.manufacturer, a.model, a.customer_name].filter(Boolean).join(" · "),
        meta: a.serial_number ? `SN ${a.serial_number}` : a.status.replace(/_/g, " "),
        matchedField: a.matchedField,
        matchedValue: a.matchedValue,
        href: `/assets/${a.id}`,
      });
    }
    for (const q of results.quotes || []) {
      list.push({
        key: `quote-${q.id}`,
        group: "Quotes",
        title: `${q.identifier} — ${q.title}`,
        subtitle: q.customer_name || "",
        meta: q.status,
        matchedField: q.matchedField,
        matchedValue: q.matchedValue,
        href: "/quotes",
      });
    }
    for (const inv of results.invoices || []) {
      list.push({
        key: `inv-${inv.id}`,
        group: "Invoices",
        title: `${inv.identifier}${inv.customer_name ? ` — ${inv.customer_name}` : ""}`,
        subtitle: inv.due_date ? `Due ${inv.due_date}` : "",
        meta: `${cur}${Number(inv.total || 0).toFixed(2)} · ${inv.status}`,
        matchedField: inv.matchedField,
        matchedValue: inv.matchedValue,
        href: `/invoices/${inv.id}`,
      });
    }
    for (const m of results.materials || []) {
      list.push({
        key: `mat-${m.id}`,
        group: "Materials",
        title: m.name,
        subtitle: [m.part_number || m.sku || m.part_code, m.supplier].filter(Boolean).join(" · "),
        meta: `${Number(m.in_stock || 0)} ${m.unit || "ea"}`,
        matchedField: m.matchedField,
        matchedValue: m.matchedValue,
        href: "/materials",
      });
    }
    return list;
  }, [results, workspace.currency_symbol]);

  const openHit = (hit: FlatHit) => {
    navigate(hit.href);
    onClose();
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown" && flatHits.length > 0) {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % flatHits.length);
    } else if (e.key === "ArrowUp" && flatHits.length > 0) {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + flatHits.length) % flatHits.length);
    } else if (e.key === "Enter" && flatHits[activeIndex]) {
      const targetTag = (e.target as HTMLElement | null)?.tagName;
      if (targetTag === "SELECT" || targetTag === "BUTTON") return;
      e.preventDefault();
      openHit(flatHits[activeIndex]);
    }
  };

  const groupIcon = (group: string) => {
    if (group === "Jobs") return <Briefcase size={14} />;
    if (group === "Customers") return <User size={14} />;
    if (group === "Equipment & Assets") return <Cpu size={14} />;
    if (group === "Quotes") return <FileSpreadsheet size={14} />;
    if (group === "Materials") return <Package size={14} />;
    return <FileText size={14} />;
  };

  const grouped = useMemo(() => {
    const map = new Map<string, Array<FlatHit & { flatIdx: number }>>();
    flatHits.forEach((hit, idx) => {
      const arr = map.get(hit.group) || [];
      arr.push({ ...hit, flatIdx: idx });
      map.set(hit.group, arr);
    });
    return Array.from(map.entries());
  }, [flatHits]);

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div
        class="modal global-search-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Global Search"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div class="global-search-bar">
          <Search size={17} />
          <input
            ref={inputRef}
            type="text"
            placeholder="Search warranty #, approval #, serial #, phone, custom fields..."
            value={queryText}
            onInput={(e) => setQueryText((e.target as HTMLInputElement).value)}
            aria-label="Search across workspace"
          />
          {queryText && (
            <button
              type="button"
              class="btn-icon"
              onClick={() => setQueryText("")}
              aria-label="Clear search text"
              title="Clear text"
            >
              <X size={14} />
            </button>
          )}
          <button type="button" class="btn-icon" onClick={onClose} aria-label="Close search">
            <X size={16} />
          </button>
        </div>

        {/* Compact, wrap-safe filter strip */}
        <div class="global-search-filters">
          <div class="global-search-scopes" role="tablist" aria-label="Search entity scope">
            {SCOPE_OPTIONS.map((opt) => {
              const cnt = scopeCountFor(opt.value);
              const isActive = filters.scope === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  class={`global-search-scope-chip${isActive ? " is-active" : ""}`}
                  onClick={() => updateFilter("scope", opt.value)}
                >
                  <span>{opt.label}</span>
                  {cnt !== null && <span class="global-search-scope-count tabular-nums">{cnt}</span>}
                </button>
              );
            })}
          </div>

          <div class="global-search-controls-row">
            <select
              class="global-search-select"
              aria-label="Search field target"
              value={filters.field}
              onChange={(e) => updateFilter("field", (e.target as HTMLSelectElement).value)}
            >
              <option value="any">Any field</option>
              <option value="identifier">Ticket / Doc #</option>
              <option value="warranty_claim_number">Warranty #</option>
              <option value="approval_number">Approval #</option>
              <option value="serial_number">Serial #</option>
              <option value="model_number">Model #</option>
              <option value="phone">Phone</option>
              <option value="email">Email</option>
              <option value="address">Address</option>
              {customFieldOptions.length > 0 && (
                <optgroup label="Custom Fields">
                  {customFieldOptions.map((cf) => (
                    <option key={cf.value} value={cf.value}>
                      Custom: {cf.label}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>

            <button
              type="button"
              class={`global-search-filter-toggle${showTicketFilters || activeTicketFilterCount > 0 ? " is-active" : ""}`}
              aria-expanded={showTicketFilters}
              onClick={() => setShowTicketFilters((prev) => !prev)}
            >
              <SlidersHorizontal size={13} />
              <span>Filters</span>
              {activeTicketFilterCount > 0 && (
                <span class="global-search-filter-badge tabular-nums">{activeTicketFilterCount}</span>
              )}
            </button>

            {hasAnyFilter && (
              <button
                type="button"
                class="global-search-clear-btn"
                onClick={clearFilters}
              >
                <RotateCcw size={12} />
                <span>Clear filters</span>
              </button>
            )}
          </div>

          {showTicketFilters && (
            <div class="global-search-ticket-filters">
              <label class="global-search-filter-field">
                <span>Status</span>
                <select
                  class="global-search-select"
                  value={filters.status}
                  onChange={(e) => updateFilter("status", (e.target as HTMLSelectElement).value)}
                >
                  {TICKET_STATUS_OPTIONS.map((st) => (
                    <option key={st.value || "all"} value={st.value}>
                      {st.label}
                    </option>
                  ))}
                </select>
              </label>

              {serviceTypes.length > 0 && (
                <label class="global-search-filter-field">
                  <span>Service Type</span>
                  <select
                    class="global-search-select"
                    value={filters.serviceTypeId}
                    onChange={(e) => updateFilter("serviceTypeId", (e.target as HTMLSelectElement).value)}
                  >
                    <option value="">All service types</option>
                    {serviceTypes.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {dispatchSourceOptions.length > 0 && (
                <label class="global-search-filter-field">
                  <span>Dispatch Source</span>
                  <select
                    class="global-search-select"
                    value={filters.dispatchSource}
                    onChange={(e) => updateFilter("dispatchSource", (e.target as HTMLSelectElement).value)}
                  >
                    <option value="">All sources</option>
                    {dispatchSourceOptions.map((src) => (
                      <option key={src} value={src}>
                        {src}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {technicianLookup.length > 0 && (
                <label class="global-search-filter-field">
                  <span>Technician</span>
                  <select
                    class="global-search-select"
                    value={filters.techId}
                    onChange={(e) => updateFilter("techId", (e.target as HTMLSelectElement).value)}
                  >
                    <option value="">All technicians</option>
                    {technicianLookup.map((tech) => (
                      <option key={tech.id} value={tech.id}>
                        {tech.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <label class="global-search-filter-field">
                <span>Date From</span>
                <input
                  type="date"
                  class="global-search-date-input"
                  value={filters.dateFrom}
                  onInput={(e) => updateFilter("dateFrom", (e.target as HTMLInputElement).value)}
                />
              </label>

              <label class="global-search-filter-field">
                <span>Date To</span>
                <input
                  type="date"
                  class="global-search-date-input"
                  value={filters.dateTo}
                  onInput={(e) => updateFilter("dateTo", (e.target as HTMLInputElement).value)}
                />
              </label>
            </div>
          )}
        </div>

        <div class="global-search-body">
          {isOneCharNoFilter ? (
            <div class="global-search-empty">
              <p>Keep typing (at least 2 characters) or choose a field/filter above to browse records.</p>
            </div>
          ) : !canQuery ? (
            <div class="global-search-empty">
              <p>
                Search across tickets, customers, equipment, quotes, invoices, and inventory by warranty #,
                approval #, serial/model #, phone, email, or custom fields.
              </p>
              <div class="global-search-hints">
                <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
                <span><kbd>Enter</kbd> open</span>
                <span><kbd>Esc</kbd> close</span>
                <span>Try warranty #, approval #, serial #, phone, or custom fields</span>
              </div>
            </div>
          ) : loading ? (
            <div class="global-search-empty">Searching workspace records...</div>
          ) : flatHits.length === 0 ? (
            <div class="global-search-empty">
              <p>
                No matching records found
                {trimmedQuery ? ` for “${trimmedQuery}”` : " for the active filters"}.
              </p>
              {hasAnyFilter && (
                <div class="global-search-empty-actions">
                  <span>Try clearing active filters or switching the field target back to Any field.</span>
                  <button type="button" class="btn btn-sm" onClick={clearFilters}>
                    Clear filters
                  </button>
                </div>
              )}
            </div>
          ) : (
            grouped.map(([group, items]) => (
              <div key={group} class="global-search-group">
                <div class="global-search-group-title">
                  {groupIcon(group)} {group}
                </div>
                {items.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    class={`global-search-item${item.flatIdx === activeIndex ? " is-active" : ""}`}
                    onMouseEnter={() => setActiveIndex(item.flatIdx)}
                    onClick={() => openHit(item)}
                  >
                    <div class="global-search-item-main">
                      <strong>{item.title}</strong>
                      {item.subtitle && <span class="text-muted">{item.subtitle}</span>}
                      {item.matchedField && item.matchedValue && (
                        <span class="global-search-match-badge">
                          <span class="global-search-match-label">{item.matchedField}:</span>{" "}
                          <span class="global-search-match-val mono-num">{item.matchedValue}</span>
                        </span>
                      )}
                    </div>
                    {item.meta && <span class="global-search-item-meta mono-num">{item.meta}</span>}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
