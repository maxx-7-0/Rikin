import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { createPortal } from "preact/compat";
import { Briefcase, Loader2, Search, User, X } from "lucide-preact";
import { api } from "../api";
import type { GlobalSearchResults } from "../types";

export interface EntitySearchJobOption {
  kind: "job";
  id: string;
  identifier: string;
  status: string;
  scheduled_date: string;
  address: string;
  warranty_claim_number?: string;
  approval_number?: string;
  customer_id?: string;
  customer_name?: string;
  technician_id?: string | null;
  technician_name?: string;
  service_type_name?: string;
  matchedField?: string;
  matchedValue?: string;
}

export interface EntitySearchCustomerOption {
  kind: "customer";
  id: string;
  name: string;
  phone: string;
  email: string;
  address: string;
  city: string;
  matchedField?: string;
  matchedValue?: string;
}

export type EntitySearchOption = EntitySearchJobOption | EntitySearchCustomerOption;

export interface EntitySearchComboboxProps {
  mode: "job" | "customer";
  value: string;
  selectedLabel?: string;
  selectedSublabel?: string;
  emptyOptionLabel?: string;
  recentItems?: EntitySearchOption[];
  customerId?: string;
  id?: string;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onSelect: (item: EntitySearchOption | null) => void;
}

interface PopoverCoords {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  openUpward: boolean;
}

type RenderEntry =
  | { type: "empty"; label: string }
  | { type: "option"; item: EntitySearchOption };

function formatJobStatus(status: string): string {
  return (status || "").replace(/_/g, " ");
}

export function EntitySearchCombobox({
  mode,
  value,
  selectedLabel,
  selectedSublabel,
  emptyOptionLabel,
  recentItems = [],
  customerId,
  id,
  placeholder,
  required = false,
  disabled = false,
  ariaLabel,
  onSelect,
}: EntitySearchComboboxProps) {
  const [open, setOpen] = useState(false);
  const [queryText, setQueryText] = useState("");
  const [loading, setLoading] = useState(false);
  const [remoteItems, setRemoteItems] = useState<EntitySearchOption[] | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const seqRef = useRef(0);

  const trimmed = queryText.trim();
  const shouldFetchRemote = open && !disabled && (trimmed.length >= 2 || (mode === "job" && Boolean(customerId)));

  const updatePopoverPosition = () => {
    const anchor = rootRef.current;
    if (!anchor || typeof window === "undefined") return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;
    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(140, Math.min(300, openUpward ? spaceAbove - 4 : spaceBelow - 4));
    const width = Math.min(Math.max(rect.width, 260), vw - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin));
    const top = openUpward ? Math.max(margin, rect.top - 4) : rect.bottom + 4;
    setCoords({ top, left, width, maxHeight, openUpward });
  };

  useEffect(() => {
    if (!open) return;
    updatePopoverPosition();
    const onScrollOrResize = () => updatePopoverPosition();
    const onDocMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    document.addEventListener("mousedown", onDocMouseDown);
    return () => {
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
      document.removeEventListener("mousedown", onDocMouseDown);
    };
  }, [open]);

  useEffect(() => {
    if (!shouldFetchRemote) {
      setRemoteItems(null);
      setLoading(false);
      return;
    }

    const seq = ++seqRef.current;
    const controller = new AbortController();
    setLoading(true);

    const qs = new URLSearchParams();
    if (trimmed.length >= 2) qs.set("q", trimmed);
    qs.set("scope", mode === "job" ? "jobs" : "customers");
    qs.set("limit", "12");
    if (mode === "job" && customerId) {
      qs.set("customerId", customerId);
    }

    const delay = trimmed.length >= 2 ? 180 : 0;
    const timer = window.setTimeout(() => {
      api<GlobalSearchResults>("GET", `/api/search?${qs.toString()}`, undefined, {
        signal: controller.signal,
      })
        .then((res) => {
          if (seq !== seqRef.current) return;
          if (mode === "job") {
            const mapped: EntitySearchJobOption[] = (res.jobs || []).map((j) => ({
              kind: "job",
              id: j.id,
              identifier: j.identifier,
              status: j.status,
              scheduled_date: j.scheduled_date,
              address: j.address,
              warranty_claim_number: j.warranty_claim_number,
              approval_number: j.approval_number,
              customer_id: j.customer_id,
              customer_name: j.customer_name,
              technician_id: j.technician_id,
              technician_name: j.technician_name,
              service_type_name: j.service_type_name,
              matchedField: j.matchedField,
              matchedValue: j.matchedValue,
            }));
            setRemoteItems(mapped);
          } else {
            const mapped: EntitySearchCustomerOption[] = (res.customers || []).map((c) => ({
              kind: "customer",
              id: c.id,
              name: c.name,
              phone: c.phone,
              email: c.email,
              address: c.address,
              city: c.city,
              matchedField: c.matchedField,
              matchedValue: c.matchedValue,
            }));
            setRemoteItems(mapped);
          }
          setActiveIndex(0);
        })
        .catch((err) => {
          if ((err as { name?: string } | null)?.name === "AbortError") return;
          if (seq === seqRef.current) setRemoteItems([]);
        })
        .finally(() => {
          if (seq === seqRef.current) setLoading(false);
        });
    }, delay);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [shouldFetchRemote, trimmed, mode, customerId]);

  const fallbackRecent = useMemo(() => {
    const filtered = recentItems.filter((it) => it.kind === mode);
    if (trimmed.length === 1) {
      const lower = trimmed.toLowerCase();
      return filtered
        .filter((it) =>
          it.kind === "job"
            ? `${it.identifier} ${it.customer_name || ""} ${it.address || ""}`.toLowerCase().includes(lower)
            : `${it.name} ${it.phone || ""} ${it.email || ""} ${it.address || ""}`.toLowerCase().includes(lower),
        )
        .slice(0, 8);
    }
    return filtered.slice(0, 8);
  }, [recentItems, mode, trimmed]);

  const visibleItems = shouldFetchRemote ? (remoteItems ?? []) : fallbackRecent;

  const entries = useMemo<RenderEntry[]>(() => {
    const list: RenderEntry[] = [];
    if (emptyOptionLabel && trimmed.length < 2) {
      list.push({ type: "empty", label: emptyOptionLabel });
    }
    for (const item of visibleItems) {
      list.push({ type: "option", item });
    }
    return list;
  }, [emptyOptionLabel, trimmed.length, visibleItems]);

  useEffect(() => {
    if (activeIndex >= entries.length) {
      setActiveIndex(0);
    }
  }, [entries.length, activeIndex]);

  const commitEntry = (entry: RenderEntry) => {
    if (entry.type === "empty") {
      onSelect(null);
    } else {
      onSelect(entry.item);
    }
    setQueryText("");
    setOpen(false);
  };

  const handleClear = () => {
    if (disabled) return;
    onSelect(null);
    setQueryText("");
    setOpen(true);
    window.setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      if (open) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      if (entries.length > 0) {
        setActiveIndex((prev) => (prev + 1) % entries.length);
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      if (entries.length > 0) {
        setActiveIndex((prev) => (prev - 1 + entries.length) % entries.length);
      }
      return;
    }
    if (e.key === "Enter" && open && entries[activeIndex]) {
      e.preventDefault();
      e.stopPropagation();
      commitEntry(entries[activeIndex]);
    }
  };

  const defaultPlaceholder =
    mode === "job"
      ? "Search ticket #, warranty #, approval #, customer, serial #..."
      : "Search customer name, phone, email, address...";

  const showSelectedChip = Boolean(value);

  return (
    <div ref={rootRef} class={`entity-combobox${disabled ? " is-disabled" : ""}`}>
      {showSelectedChip ? (
        <div class="entity-combobox-selected" role="group" aria-label={ariaLabel || (mode === "job" ? "Selected job" : "Selected customer")}>
          <span class="entity-combobox-selected-icon">
            {mode === "job" ? <Briefcase size={14} /> : <User size={14} />}
          </span>
          <div class="entity-combobox-selected-copy">
            <span class="entity-combobox-selected-label">
              {selectedLabel || value}
            </span>
            {selectedSublabel && (
              <span class="entity-combobox-selected-sub">{selectedSublabel}</span>
            )}
          </div>
          {!disabled && (
            <button
              type="button"
              class="entity-combobox-clear"
              aria-label={`Clear ${mode === "job" ? "selected job" : "selected customer"}`}
              title="Clear selection"
              onClick={handleClear}
            >
              <X size={14} />
            </button>
          )}
        </div>
      ) : (
        <div class="entity-combobox-input-wrap">
          <Search size={14} class="entity-combobox-search-icon" />
          <input
            ref={inputRef}
            id={id}
            type="text"
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            aria-required={required || undefined}
            aria-label={ariaLabel}
            disabled={disabled}
            autoComplete="off"
            class="entity-combobox-input"
            placeholder={placeholder || defaultPlaceholder}
            value={queryText}
            onFocus={() => {
              if (!disabled) setOpen(true);
            }}
            onInput={(e) => {
              setQueryText((e.target as HTMLInputElement).value);
              if (!open) setOpen(true);
            }}
            onKeyDown={handleKeyDown}
          />
          {loading && <Loader2 size={14} class="entity-combobox-spinner spin" />}
        </div>
      )}

      {open &&
        !disabled &&
        !showSelectedChip &&
        coords &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            role="listbox"
            class={`entity-combobox-popover${coords.openUpward ? " is-upward" : ""}`}
            style={{
              top: `${coords.top}px`,
              left: `${coords.left}px`,
              width: `${coords.width}px`,
              maxHeight: `${coords.maxHeight}px`,
              zIndex: "var(--z-combobox-popover)",
            }}
          >
            {loading && entries.length === 0 ? (
              <div class="entity-combobox-empty">
                <Loader2 size={14} class="spin" />
                <span>Searching...</span>
              </div>
            ) : entries.length === 0 ? (
              <div class="entity-combobox-empty">
                {trimmed.length >= 2
                  ? `No matching ${mode === "job" ? "jobs" : "customers"} found for “${trimmed}”.`
                  : trimmed.length === 1
                    ? "Keep typing (at least 2 characters) to search all records."
                    : mode === "job" && customerId
                      ? "No jobs found for this customer."
                      : `Type at least 2 characters to search ${mode === "job" ? "tickets, warranty #, or serial #" : "customers by name, phone, or email"}.`}
              </div>
            ) : (
              entries.map((entry, idx) => {
                const isActive = idx === activeIndex;
                if (entry.type === "empty") {
                  return (
                    <button
                      key="__empty__"
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      class={`entity-combobox-option is-empty-option${isActive ? " is-active" : ""}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        commitEntry(entry);
                      }}
                    >
                      <span class="entity-combobox-option-title">{entry.label}</span>
                    </button>
                  );
                }

                const item = entry.item;
                if (item.kind === "job") {
                  const secondary = [
                    item.customer_name,
                    item.service_type_name,
                    item.scheduled_date || "Unscheduled",
                    item.address,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <button
                      key={`job-${item.id}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      class={`entity-combobox-option${isActive ? " is-active" : ""}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        commitEntry(entry);
                      }}
                    >
                      <div class="entity-combobox-option-head">
                        <span class="entity-combobox-option-title mono-num">{item.identifier}</span>
                        {item.status && (
                          <span class="entity-combobox-status-pill">{formatJobStatus(item.status)}</span>
                        )}
                      </div>
                      {secondary && <div class="entity-combobox-option-sub">{secondary}</div>}
                      {item.matchedField && item.matchedValue && (
                        <div class="entity-combobox-match-badge">
                          <span class="entity-combobox-match-label">{item.matchedField}:</span>{" "}
                          <span class="entity-combobox-match-val mono-num">{item.matchedValue}</span>
                        </div>
                      )}
                    </button>
                  );
                }

                const secondary = [item.phone, item.email, [item.address, item.city].filter(Boolean).join(", ")]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <button
                    key={`cust-${item.id}`}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    class={`entity-combobox-option${isActive ? " is-active" : ""}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      commitEntry(entry);
                    }}
                  >
                    <div class="entity-combobox-option-head">
                      <span class="entity-combobox-option-title">{item.name}</span>
                    </div>
                    {secondary && <div class="entity-combobox-option-sub">{secondary}</div>}
                    {item.matchedField && item.matchedValue && (
                      <div class="entity-combobox-match-badge">
                        <span class="entity-combobox-match-label">{item.matchedField}:</span>{" "}
                        <span class="entity-combobox-match-val mono-num">{item.matchedValue}</span>
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
