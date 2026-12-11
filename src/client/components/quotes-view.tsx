import { useEffect, useState } from "preact/hooks";
import {
  Briefcase,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileText,
  Layers,
  MonitorPlay,
  Plus,
  Send,
  Star,
  Trash2,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import type { PricebookItem, QuoteOption, QuoteRecord } from "../types";

interface DraftItem {
  pricebook_item_id: string | null;
  description: string;
  quantity: number;
  unit_cost: number;
  unit_price: number;
  taxable: boolean;
}

interface DraftOption {
  tier: "good" | "better" | "best";
  name: string;
  summary: string;
  recommended: boolean;
  items: DraftItem[];
}

const DEFAULT_OPTIONS: DraftOption[] = [
  {
    tier: "good",
    name: "Good — Basic Repair",
    summary: "Resolves the immediate fault with standard OEM parts.",
    recommended: false,
    items: [{ pricebook_item_id: null, description: "Standard Diagnostic & Repair", quantity: 1, unit_cost: 60, unit_price: 245, taxable: true }],
  },
  {
    tier: "better",
    name: "Better — Recommended Rebuild",
    summary: "Fixes the primary issue plus preventive component refresh and extended warranty.",
    recommended: true,
    items: [{ pricebook_item_id: null, description: "Recommended System Rebuild", quantity: 1, unit_cost: 320, unit_price: 795, taxable: true }],
  },
  {
    tier: "best",
    name: "Best — Full Replacement",
    summary: "Complete high-efficiency replacement with 10-year manufacturer coverage.",
    recommended: false,
    items: [{ pricebook_item_id: null, description: "Full High-Efficiency Replacement", quantity: 1, unit_cost: 2140, unit_price: 4250, taxable: true }],
  },
];

export function QuotesView() {
  const { customerLookup, navigate, setError, refreshAll, workspace } = useApp();
  const cur = workspace.currency_symbol || "$";
  const [quotes, setQuotes] = useState<QuoteRecord[]>([]);
  const [pricebook, setPricebook] = useState<PricebookItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [showBuilder, setShowBuilder] = useState(false);
  const [presentingQuote, setPresentingQuote] = useState<QuoteRecord | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [portalLinks, setPortalLinks] = useState<Record<string, string>>({});

  // Builder state
  const [customerId, setCustomerId] = useState("");
  const [title, setTitle] = useState("System Repair & Upgrade Options");
  const [taxRate, setTaxRate] = useState(workspace.default_tax_rate ?? 8.25);
  const [notes, setNotes] = useState("");
  const [draftOptions, setDraftOptions] = useState<DraftOption[]>(DEFAULT_OPTIONS);
  const [saving, setSaving] = useState(false);

  const loadData = async () => {
    setLoading(true);
    try {
      const [qRes, pbRes] = await Promise.all([
        api<{ quotes: QuoteRecord[] }>("GET", "/api/quotes"),
        api<{ items: PricebookItem[] }>("GET", "/api/pricebook"),
      ]);
      setQuotes(qRes.quotes || []);
      setPricebook(pbRes.items || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  const openBuilder = () => {
    setCustomerId(customerLookup[0]?.id || "");
    setTitle("System Repair & Upgrade Options");
    setTaxRate(workspace.default_tax_rate ?? 8.25);
    setNotes("");
    // Pre-seed Good/Better/Best from actual pricebook items if available
    if (pricebook.length >= 3) {
      const sorted = [...pricebook].sort((a, b) => a.retail_price - b.retail_price);
      const picks = [sorted[0], sorted[Math.floor(sorted.length / 2)], sorted[sorted.length - 1]];
      setDraftOptions([
        {
          tier: "good",
          name: `Good — ${picks[0].name}`,
          summary: picks[0].description || "Essential repair option.",
          recommended: false,
          items: [{ pricebook_item_id: picks[0].id, description: picks[0].name, quantity: 1, unit_cost: picks[0].unit_cost, unit_price: picks[0].retail_price, taxable: picks[0].taxable !== 0 }],
        },
        {
          tier: "better",
          name: `Better — ${picks[1].name}`,
          summary: picks[1].description || "Recommended value & reliability.",
          recommended: true,
          items: [{ pricebook_item_id: picks[1].id, description: picks[1].name, quantity: 1, unit_cost: picks[1].unit_cost, unit_price: picks[1].retail_price, taxable: picks[1].taxable !== 0 }],
        },
        {
          tier: "best",
          name: `Best — ${picks[2].name}`,
          summary: picks[2].description || "Comprehensive long-term upgrade.",
          recommended: false,
          items: [{ pricebook_item_id: picks[2].id, description: picks[2].name, quantity: 1, unit_cost: picks[2].unit_cost, unit_price: picks[2].retail_price, taxable: picks[2].taxable !== 0 }],
        },
      ]);
    } else {
      setDraftOptions(DEFAULT_OPTIONS);
    }
    setShowBuilder(true);
  };

  const addPricebookToOption = (optIdx: number, pbId: string) => {
    const item = pricebook.find((p) => p.id === pbId);
    if (!item) return;
    setDraftOptions((prev) =>
      prev.map((opt, idx) =>
        idx === optIdx
          ? {
              ...opt,
              items: [
                ...opt.items,
                {
                  pricebook_item_id: item.id,
                  description: item.name,
                  quantity: 1,
                  unit_cost: item.unit_cost,
                  unit_price: item.retail_price,
                  taxable: item.taxable !== 0,
                },
              ],
            }
          : opt,
      ),
    );
  };

  const removeOptionTier = (optIdx: number) => {
    if (draftOptions.length <= 1) return;
    setDraftOptions((prev) => prev.filter((_, idx) => idx !== optIdx));
  };

  const addOptionTier = () => {
    if (draftOptions.length >= 3) return;
    const used = new Set(draftOptions.map((o) => o.tier));
    const nextTier: "good" | "better" | "best" = !used.has("good") ? "good" : !used.has("better") ? "better" : "best";
    setDraftOptions((prev) => [
      ...prev,
      {
        tier: nextTier,
        name: `${nextTier[0].toUpperCase()}${nextTier.slice(1)} Option`,
        summary: "",
        recommended: nextTier === "better",
        items: [{ pricebook_item_id: null, description: "Service Bundle", quantity: 1, unit_cost: 50, unit_price: 200, taxable: true }],
      },
    ]);
  };

  const handleCreateQuote = async (e: Event) => {
    e.preventDefault();
    if (!customerId) {
      setError("Select a customer first");
      return;
    }
    setSaving(true);
    try {
      const res = await api<{ quote: QuoteRecord; portal_url: string }>("POST", "/api/quotes", {
        customer_id: customerId,
        title,
        tax_rate: taxRate,
        notes,
        options: draftOptions,
      });
      setPortalLinks((prev) => ({ ...prev, [res.quote.id]: res.portal_url }));
      setShowBuilder(false);
      setNotice(`Created ${res.quote.identifier} with ${res.quote.options.length} option(s).`);
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleSendQuote = async (q: QuoteRecord) => {
    try {
      const res = await api<{ portal_url: string }>("POST", `/api/quotes/${q.id}/send`);
      setPortalLinks((prev) => ({ ...prev, [q.id]: res.portal_url }));
      const fullUrl = `${window.location.origin}${res.portal_url}`;
      try {
        await navigator.clipboard.writeText(fullUrl);
        setNotice(`Sent ${q.identifier} & copied customer portal link to clipboard.`);
      } catch {
        setNotice(`Sent ${q.identifier} — Portal link ready: ${res.portal_url}`);
      }
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleApproveOption = async (quoteId: string, optionId: string) => {
    try {
      await api("POST", `/api/quotes/${quoteId}/approve`, { option_id: optionId });
      setNotice("Option approved! Ready for 1-click conversion to Job or Invoice.");
      setPresentingQuote(null);
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleConvert = async (quote: QuoteRecord, target: "job" | "invoice", optionId?: string) => {
    try {
      const res = await api<{ job_id?: string; invoice_id?: string; identifier: string }>(
        "POST",
        `/api/quotes/${quote.id}/convert`,
        { target, option_id: optionId || quote.approved_option_id || undefined },
      );
      await refreshAll();
      await loadData();
      if (target === "job" && res.job_id) {
        navigate(`/jobs/${res.job_id}`);
      } else if (target === "invoice" && res.invoice_id) {
        navigate(`/invoices/${res.invoice_id}`);
      }
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleOpenPortal = async (q: QuoteRecord) => {
    const known = portalLinks[q.id];
    if (known) {
      navigate(known);
      return;
    }
    try {
      const res = await api<{ portal_url: string }>("GET", `/api/quotes/${q.id}`);
      setPortalLinks((prev) => ({ ...prev, [q.id]: res.portal_url }));
      navigate(res.portal_url);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const optionTotalPreview = (opt: DraftOption) => {
    const sub = opt.items.reduce((s, it) => s + it.quantity * it.unit_price, 0);
    const taxSub = opt.items.reduce((s, it) => s + (it.taxable ? it.quantity * it.unit_price : 0), 0);
    return sub + taxSub * (taxRate / 100);
  };

  return (
    <div class="page">
      <div class="page-header">
        <div>
          <h1>Good-Better-Best Estimates</h1>
          <p class="text-muted">Build 1-to-3 option proposals from the pricebook and convert approved options in one click.</p>
        </div>
        <div class="page-header-right">
          <button type="button" class="btn btn-primary" onClick={openBuilder}>
            <Plus size={16} /> New Estimate
          </button>
        </div>
      </div>

      {notice && (
        <div class="settings-saved-banner" role="status">
          <CheckCircle2 size={15} />
          <span>{notice}</span>
        </div>
      )}

      {loading ? (
        <div class="loading-text">Loading estimates...</div>
      ) : quotes.length === 0 ? (
        <div class="empty-state">
          <Layers size={24} />
          <p>No multi-option estimates yet.</p>
          <button type="button" class="btn btn-primary" onClick={openBuilder}>Build First Estimate</button>
        </div>
      ) : (
        <div class="quotes-list">
          {quotes.map((q) => {
            const approvedOpt = q.options.find((o) => o.id === q.approved_option_id);
            return (
              <div key={q.id} class="quote-card">
                <div class="quote-card-head">
                  <div>
                    <div class="quote-card-title-row">
                      <span class="identifier">{q.identifier}</span>
                      <strong>{q.title}</strong>
                      <span class={`badge ${q.status === "approved" || q.status === "converted" ? "badge-success" : q.status === "sent" ? "badge-info" : "badge-muted"}`}>
                        {q.status}
                      </span>
                    </div>
                    <div class="text-muted" style={{ fontSize: 13 }}>
                      Customer: <strong>{q.customer_name || "—"}</strong>
                      {approvedOpt && <> · Approved: <strong>{approvedOpt.name} ({cur}{approvedOpt.total.toFixed(2)})</strong></>}
                    </div>
                  </div>
                  <div class="quote-card-actions">
                    <button type="button" class="btn btn-sm" onClick={() => setPresentingQuote(q)}>
                      <MonitorPlay size={14} /> Present
                    </button>
                    <button type="button" class="btn btn-sm" onClick={() => void handleSendQuote(q)}>
                      <Send size={14} /> {q.status === "draft" ? "Send & Copy Link" : "Resend Link"}
                    </button>
                    <button type="button" class="btn btn-sm" onClick={() => void handleOpenPortal(q)}>
                      <ExternalLink size={14} /> Portal
                    </button>
                    {approvedOpt && !q.converted_job_id && (
                      <button type="button" class="btn btn-sm btn-primary" onClick={() => void handleConvert(q, "job")}>
                        <Briefcase size={14} /> Schedule Job
                      </button>
                    )}
                    {approvedOpt && !q.converted_invoice_id && (
                      <button type="button" class="btn btn-sm btn-primary" onClick={() => void handleConvert(q, "invoice")}>
                        <FileText size={14} /> Create Invoice
                      </button>
                    )}
                    {q.converted_job_id && (
                      <button type="button" class="btn btn-sm" onClick={() => navigate(`/jobs/${q.converted_job_id}`)}>
                        View Job
                      </button>
                    )}
                    {q.converted_invoice_id && (
                      <button type="button" class="btn btn-sm" onClick={() => navigate(`/invoices/${q.converted_invoice_id}`)}>
                        View Invoice
                      </button>
                    )}
                  </div>
                </div>

                <div class="gbb-options-grid">
                  {q.options.map((opt: QuoteOption) => {
                    const isApproved = opt.id === q.approved_option_id;
                    return (
                      <div key={opt.id} class={`gbb-option-card tier-${opt.tier}${opt.recommended ? " is-recommended" : ""}${isApproved ? " is-approved" : ""}`}>
                        <div class="gbb-option-top">
                          <span class="gbb-tier-label">{opt.tier.toUpperCase()}</span>
                          {opt.recommended === 1 && <span class="gbb-rec-badge"><Star size={11} /> Recommended</span>}
                          {isApproved && <span class="badge badge-success">Approved</span>}
                        </div>
                        <div class="gbb-option-name">{opt.name}</div>
                        {opt.summary && <p class="gbb-option-summary">{opt.summary}</p>}
                        <ul class="gbb-option-items">
                          {opt.items.map((it) => (
                            <li key={it.id}>
                              <span>{it.quantity}× {it.description}</span>
                              <span class="tabular-nums">{cur}{it.total.toFixed(2)}</span>
                            </li>
                          ))}
                        </ul>
                        <div class="gbb-option-footer">
                          <div>
                            <div class="gbb-option-price tabular-nums">{cur}{opt.total.toFixed(2)}</div>
                            {opt.margin_percent !== undefined && (
                              <small class="text-muted tabular-nums">Margin {opt.margin_percent}%</small>
                            )}
                          </div>
                          {!isApproved && q.status !== "converted" && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() => void handleApproveOption(q.id, opt.id)}
                            >
                              Approve
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Multi-Option Quote Builder Modal */}
      {showBuilder && (
        <div class="modal-overlay" onClick={() => setShowBuilder(false)}>
          <div class="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Build Good-Better-Best Estimate</h2>
              <button type="button" class="btn-icon" onClick={() => setShowBuilder(false)}><X size={16} /></button>
            </div>
            <form onSubmit={(e) => void handleCreateQuote(e)}>
              <div class="form-grid">
                <div class="form-group">
                  <label>Customer *</label>
                  <select required value={customerId} onChange={(e) => setCustomerId((e.target as HTMLSelectElement).value)}>
                    <option value="">Select customer...</option>
                    {customerLookup.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div class="form-group">
                  <label>Tax Rate (%)</label>
                  <input
                    type="number"
                    step="0.05"
                    min={0}
                    max={30}
                    value={taxRate}
                    onInput={(e) => setTaxRate(parseFloat((e.target as HTMLInputElement).value) || 0)}
                  />
                </div>
                <div class="form-group full-width">
                  <label>Proposal Title</label>
                  <input type="text" value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
                </div>
              </div>

              <div class="quote-builder-options">
                <div class="quote-builder-bar">
                  <strong>Options ({draftOptions.length} of 3)</strong>
                  {draftOptions.length < 3 && (
                    <button type="button" class="btn btn-sm" onClick={addOptionTier}>
                      <Plus size={13} /> Add Option Tier
                    </button>
                  )}
                </div>

                {draftOptions.map((opt, optIdx) => (
                  <div key={optIdx} class="quote-builder-tier">
                    <div class="quote-builder-tier-head">
                      <select
                        value={opt.tier}
                        onChange={(e) =>
                          setDraftOptions((prev) =>
                            prev.map((o, i) => (i === optIdx ? { ...o, tier: (e.target as HTMLSelectElement).value as DraftOption["tier"] } : o)),
                          )
                        }
                      >
                        <option value="good">Good</option>
                        <option value="better">Better</option>
                        <option value="best">Best</option>
                      </select>
                      <input
                        type="text"
                        value={opt.name}
                        placeholder="Option Name"
                        onInput={(e) =>
                          setDraftOptions((prev) =>
                            prev.map((o, i) => (i === optIdx ? { ...o, name: (e.target as HTMLInputElement).value } : o)),
                          )
                        }
                      />
                      <label class="pb-checkbox-row" style={{ whiteSpace: "nowrap" }}>
                        <input
                          type="checkbox"
                          checked={opt.recommended}
                          onChange={(e) =>
                            setDraftOptions((prev) =>
                              prev.map((o, i) => ({ ...o, recommended: i === optIdx ? (e.target as HTMLInputElement).checked : false })),
                            )
                          }
                        />
                        <span>Recommended</span>
                      </label>
                      {draftOptions.length > 1 && (
                        <button type="button" class="btn-icon danger" onClick={() => removeOptionTier(optIdx)}>
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>

                    <input
                      type="text"
                      class="quote-summary-input"
                      placeholder="Short customer-friendly summary..."
                      value={opt.summary}
                      onInput={(e) =>
                        setDraftOptions((prev) =>
                          prev.map((o, i) => (i === optIdx ? { ...o, summary: (e.target as HTMLInputElement).value } : o)),
                        )
                      }
                    />

                    <div class="quote-builder-items">
                      {opt.items.map((it, itIdx) => (
                        <div key={itIdx} class="quote-builder-item-row">
                          <input
                            type="text"
                            value={it.description}
                            placeholder="Line description"
                            onInput={(e) =>
                              setDraftOptions((prev) =>
                                prev.map((o, i) =>
                                  i === optIdx
                                    ? { ...o, items: o.items.map((x, j) => (j === itIdx ? { ...x, description: (e.target as HTMLInputElement).value } : x)) }
                                    : o,
                                ),
                              )
                            }
                          />
                          <input
                            type="number"
                            min={1}
                            value={it.quantity}
                            style={{ width: 64 }}
                            onInput={(e) =>
                              setDraftOptions((prev) =>
                                prev.map((o, i) =>
                                  i === optIdx
                                    ? { ...o, items: o.items.map((x, j) => (j === itIdx ? { ...x, quantity: parseFloat((e.target as HTMLInputElement).value) || 1 } : x)) }
                                    : o,
                                ),
                              )
                            }
                          />
                          <input
                            type="number"
                            min={0}
                            step="0.01"
                            value={it.unit_price}
                            style={{ width: 100 }}
                            onInput={(e) =>
                              setDraftOptions((prev) =>
                                prev.map((o, i) =>
                                  i === optIdx
                                    ? { ...o, items: o.items.map((x, j) => (j === itIdx ? { ...x, unit_price: parseFloat((e.target as HTMLInputElement).value) || 0 } : x)) }
                                    : o,
                                ),
                              )
                            }
                          />
                          {opt.items.length > 1 && (
                            <button
                              type="button"
                              class="btn-icon danger"
                              onClick={() =>
                                setDraftOptions((prev) =>
                                  prev.map((o, i) => (i === optIdx ? { ...o, items: o.items.filter((_, j) => j !== itIdx) } : o)),
                                )
                              }
                            >
                              <X size={13} />
                            </button>
                          )}
                        </div>
                      ))}
                      <div class="quote-builder-add-row">
                        <select
                          value=""
                          onChange={(e) => {
                            const val = (e.target as HTMLSelectElement).value;
                            if (val) addPricebookToOption(optIdx, val);
                          }}
                        >
                          <option value="">+ Add from Flat-Rate Pricebook...</option>
                          {pricebook.map((pb) => (
                            <option key={pb.id} value={pb.id}>
                              {pb.code ? `[${pb.code}] ` : ""}{pb.name} (${pb.retail_price.toFixed(2)})
                            </option>
                          ))}
                        </select>
                        <strong class="tabular-nums">Est. Total: ${optionTotalPreview(opt).toFixed(2)}</strong>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div class="modal-footer">
                <button type="button" class="btn" onClick={() => setShowBuilder(false)}>Cancel</button>
                <button type="submit" class="btn btn-primary" disabled={saving}>
                  {saving ? "Saving..." : "Save Multi-Option Estimate"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Customer-Facing Presentation Modal (Tablet/On-Site Presentation) */}
      {presentingQuote && (
        <div class="modal-overlay" onClick={() => setPresentingQuote(null)}>
          <div class="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <div>
                <h2>{presentingQuote.title}</h2>
                <div class="text-muted" style={{ fontSize: 13 }}>
                  Prepared for {presentingQuote.customer_name} · {presentingQuote.identifier}
                </div>
              </div>
              <button type="button" class="btn-icon" onClick={() => setPresentingQuote(null)}><X size={16} /></button>
            </div>
            <div style={{ padding: "16px 20px 24px" }}>
              <div class="gbb-options-grid">
                {presentingQuote.options.map((opt) => (
                  <div key={opt.id} class={`gbb-option-card tier-${opt.tier}${opt.recommended ? " is-recommended" : ""}`}>
                    <div class="gbb-option-top">
                      <span class="gbb-tier-label">{opt.tier.toUpperCase()}</span>
                      {opt.recommended === 1 && <span class="gbb-rec-badge"><Star size={11} /> Most Popular</span>}
                    </div>
                    <div class="gbb-option-name" style={{ fontSize: 16 }}>{opt.name}</div>
                    {opt.summary && <p class="gbb-option-summary">{opt.summary}</p>}
                    <ul class="gbb-option-items">
                      {opt.items.map((it) => (
                        <li key={it.id}>
                          <span>{it.quantity}× {it.description}</span>
                          <span class="tabular-nums">${it.total.toFixed(2)}</span>
                        </li>
                      ))}
                    </ul>
                    <div class="gbb-option-footer" style={{ marginTop: "auto" }}>
                      <div>
                        <div class="gbb-option-price tabular-nums" style={{ fontSize: 22 }}>${opt.total.toFixed(2)}</div>
                        <small class="text-muted">Includes ${opt.tax_amount.toFixed(2)} tax</small>
                      </div>
                      <button
                        type="button"
                        class="btn btn-primary"
                        onClick={() => void handleApproveOption(presentingQuote.id, opt.id)}
                      >
                        <CheckCircle2 size={15} /> Select Option
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              {portalLinks[presentingQuote.id] && (
                <div class="portal-share-strip">
                  <span>Customer Self-Service Link: <code>{window.location.origin}{portalLinks[presentingQuote.id]}</code></span>
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => void navigator.clipboard?.writeText(`${window.location.origin}${portalLinks[presentingQuote.id]}`)}
                  >
                    <Copy size={13} /> Copy
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
