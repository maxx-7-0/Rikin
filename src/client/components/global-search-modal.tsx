import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import {
  Briefcase,
  Cpu,
  FileSpreadsheet,
  FileText,
  Search,
  User,
  X,
} from "lucide-preact";
import type { GlobalSearchResults } from "../types";

interface FlatHit {
  key: string;
  group: string;
  title: string;
  subtitle: string;
  meta: string;
  href: string;
}

export function GlobalSearchModal({ onClose }: { onClose: () => void }) {
  const { navigate, workspace } = useApp();
  const [queryText, setQueryText] = useState("");
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<GlobalSearchResults | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useBackLayer({
    open: true,
    id: "global-search-modal",
    onClose,
  });

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const trimmed = queryText.trim();
    if (trimmed.length < 2) {
      setResults(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      api<GlobalSearchResults>("GET", `/api/search?q=${encodeURIComponent(trimmed)}`)
        .then((res) => {
          if (!cancelled) {
            setResults(res);
            setActiveIndex(0);
          }
        })
        .catch(() => {
          if (!cancelled) setResults(null);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 160);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [queryText]);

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
        meta: `${j.scheduled_date} · ${j.status.replace("_", " ")}`,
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
        href: `/customers/${c.id}`,
      });
    }
    for (const a of results.assets || []) {
      list.push({
        key: `asset-${a.id}`,
        group: "Equipment & Assets",
        title: a.name,
        subtitle: [a.manufacturer, a.model, a.customer_name].filter(Boolean).join(" · "),
        meta: a.serial_number ? `SN ${a.serial_number}` : a.status.replace("_", " "),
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
        href: `/invoices/${inv.id}`,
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
      e.preventDefault();
      openHit(flatHits[activeIndex]);
    }
  };

  const groupIcon = (group: string) => {
    if (group === "Jobs") return <Briefcase size={14} />;
    if (group === "Customers") return <User size={14} />;
    if (group === "Equipment & Assets") return <Cpu size={14} />;
    if (group === "Quotes") return <FileSpreadsheet size={14} />;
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
            placeholder="Search jobs, customers, serial numbers, invoices..."
            value={queryText}
            onInput={(e) => setQueryText((e.target as HTMLInputElement).value)}
            aria-label="Search across workspace"
          />
          <button type="button" class="btn-icon" onClick={onClose} aria-label="Close search">
            <X size={16} />
          </button>
        </div>

        <div class="global-search-body">
          {queryText.trim().length < 2 ? (
            <div class="global-search-empty">
              <p>Type at least 2 characters to search jobs, customers, serialized equipment, quotes, and invoices.</p>
              <div class="global-search-hints">
                <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
                <span><kbd>Enter</kbd> open</span>
                <span><kbd>Esc</kbd> close</span>
              </div>
            </div>
          ) : loading ? (
            <div class="global-search-empty">Searching workspace records...</div>
          ) : flatHits.length === 0 ? (
            <div class="global-search-empty">No matching jobs, customers, assets, or invoices found for “{queryText.trim()}”.</div>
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
