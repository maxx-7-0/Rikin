import { useEffect, useState } from "preact/hooks";
import {
  Briefcase,
  CheckCircle2,
  Copy,
  Edit3,
  ExternalLink,
  FileText,
  Layers,
  MonitorPlay,
  Plus,
  Printer,
  Send,
  Star,
  Trash2,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { applyOutboxToQuotes } from "../offline";
import { BrandLogo } from "./brand-logo";
import { useBackLayer } from "../hooks/use-back-layer";
import { formatCurrency } from "../utils/billing-format";
import type { PricebookItem, QuoteOption, QuoteRecord, WorkspaceSettings } from "../types";

export interface DraftQuoteItem {
  pricebook_item_id: string | null;
  material_id: string | null;
  part_unit_id: string | null;
  description: string;
  quantity: number;
  unit_cost: number;
  unit_price: number;
  taxable: boolean;
}

export interface DraftQuoteOption {
  tier: "good" | "better" | "best";
  name: string;
  summary: string;
  recommended: boolean;
  items: DraftQuoteItem[];
}

const DEFAULT_OPTIONS: DraftQuoteOption[] = [
  {
    tier: "good",
    name: "Good — Basic Repair",
    summary: "Resolves the immediate fault with standard OEM parts.",
    recommended: false,
    items: [
      {
        pricebook_item_id: null,
        material_id: null,
        part_unit_id: null,
        description: "Standard Diagnostic & Repair",
        quantity: 1,
        unit_cost: 60,
        unit_price: 245,
        taxable: true,
      },
    ],
  },
  {
    tier: "better",
    name: "Better — Recommended Rebuild",
    summary: "Fixes the primary issue plus preventive component refresh and extended warranty.",
    recommended: true,
    items: [
      {
        pricebook_item_id: null,
        material_id: null,
        part_unit_id: null,
        description: "Recommended System Rebuild",
        quantity: 1,
        unit_cost: 320,
        unit_price: 795,
        taxable: true,
      },
    ],
  },
  {
    tier: "best",
    name: "Best — Full Replacement",
    summary: "Complete high-efficiency replacement with 10-year manufacturer coverage.",
    recommended: false,
    items: [
      {
        pricebook_item_id: null,
        material_id: null,
        part_unit_id: null,
        description: "Full High-Efficiency Replacement",
        quantity: 1,
        unit_cost: 2140,
        unit_price: 4250,
        taxable: true,
      },
    ],
  },
];

export function QuoteBuilderModal({
  editingQuote,
  initialCustomerId,
  initialJobId,
  initialAssetId,
  pricebook,
  onClose,
  onSaved,
}: {
  editingQuote?: QuoteRecord | null;
  initialCustomerId?: string | null;
  initialJobId?: string | null;
  initialAssetId?: string | null;
  pricebook: PricebookItem[];
  onClose: () => void;
  onSaved: (result: { offlineQueued: boolean; quote?: QuoteRecord; portal_url?: string }) => Promise<void> | void;
}) {
  const { customerLookup, materials, workspace, saveQuoteOffline, setError } = useApp();
  const [customerId, setCustomerId] = useState(
    () => editingQuote?.customer_id || initialCustomerId || customerLookup[0]?.id || "",
  );
  const [jobId] = useState<string | null>(() => editingQuote?.job_id ?? initialJobId ?? null);
  const [assetId] = useState<string | null>(() => editingQuote?.asset_id ?? initialAssetId ?? null);
  const [title, setTitle] = useState(() => editingQuote?.title || "System Repair & Upgrade Options");
  const [taxRate, setTaxRate] = useState(() => editingQuote?.tax_rate ?? workspace.default_tax_rate ?? 8.25);
  const [notes, setNotes] = useState(() => editingQuote?.notes || "");
  const [saving, setSaving] = useState(false);

  useBackLayer({
    open: true,
    id: "quote-builder-modal",
    onClose,
    disabled: saving,
  });

  const [draftOptions, setDraftOptions] = useState<DraftQuoteOption[]>(() => {
    if (editingQuote && editingQuote.options.length > 0) {
      return editingQuote.options.map((o) => ({
        tier: o.tier,
        name: o.name,
        summary: o.summary || "",
        recommended: o.recommended === 1,
        items: o.items.map((it) => ({
          pricebook_item_id: it.pricebook_item_id ?? null,
          material_id: it.material_id ?? null,
          part_unit_id: it.part_unit_id ?? null,
          description: it.description,
          quantity: Number(it.quantity || 1),
          unit_cost: Number(it.unit_cost ?? 0),
          unit_price: Number(it.unit_price || 0),
          taxable: it.taxable !== 0,
        })),
      }));
    }
    if (pricebook.length >= 3) {
      const sorted = [...pricebook].sort((a, b) => a.retail_price - b.retail_price);
      const picks = [sorted[0], sorted[Math.floor(sorted.length / 2)], sorted[sorted.length - 1]];
      return [
        {
          tier: "good",
          name: `Good — ${picks[0].name}`,
          summary: picks[0].description || "Essential repair option.",
          recommended: false,
          items: [
            {
              pricebook_item_id: picks[0].id,
              material_id: null,
              part_unit_id: null,
              description: picks[0].name,
              quantity: 1,
              unit_cost: Number(picks[0].unit_cost ?? 0),
              unit_price: picks[0].retail_price,
              taxable: picks[0].taxable !== 0,
            },
          ],
        },
        {
          tier: "better",
          name: `Better — ${picks[1].name}`,
          summary: picks[1].description || "Recommended value & reliability.",
          recommended: true,
          items: [
            {
              pricebook_item_id: picks[1].id,
              material_id: null,
              part_unit_id: null,
              description: picks[1].name,
              quantity: 1,
              unit_cost: Number(picks[1].unit_cost ?? 0),
              unit_price: picks[1].retail_price,
              taxable: picks[1].taxable !== 0,
            },
          ],
        },
        {
          tier: "best",
          name: `Best — ${picks[2].name}`,
          summary: picks[2].description || "Comprehensive long-term upgrade.",
          recommended: false,
          items: [
            {
              pricebook_item_id: picks[2].id,
              material_id: null,
              part_unit_id: null,
              description: picks[2].name,
              quantity: 1,
              unit_cost: Number(picks[2].unit_cost ?? 0),
              unit_price: picks[2].retail_price,
              taxable: picks[2].taxable !== 0,
            },
          ],
        },
      ];
    }
    return DEFAULT_OPTIONS;
  });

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
                  material_id: null,
                  part_unit_id: null,
                  description: item.name,
                  quantity: 1,
                  unit_cost: Number(item.unit_cost ?? 0),
                  unit_price: item.retail_price,
                  taxable: item.taxable !== 0,
                },
              ],
            }
          : opt,
      ),
    );
  };

  const addMaterialToOption = (optIdx: number, matId: string) => {
    const mat = materials.find((m) => m.id === matId);
    if (!mat) return;
    const label = mat.part_number ? `[${mat.part_number}] ${mat.name}` : mat.name;
    const unitCost = Number(mat.unit_cost ?? 0);
    const retailSuggest =
      Number(mat.retail_price ?? 0) > 0
        ? Number(mat.retail_price)
        : Math.max(15, Math.round(unitCost * 2.2 * 100) / 100);
    setDraftOptions((prev) =>
      prev.map((opt, idx) =>
        idx === optIdx
          ? {
              ...opt,
              items: [
                ...opt.items,
                {
                  pricebook_item_id: null,
                  material_id: mat.id,
                  part_unit_id: null,
                  description: label,
                  quantity: 1,
                  unit_cost: unitCost,
                  unit_price: retailSuggest,
                  taxable: workspace.tax_parts_default !== false,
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
        items: [
          {
            pricebook_item_id: null,
            material_id: null,
            part_unit_id: null,
            description: "Service Bundle",
            quantity: 1,
            unit_cost: 50,
            unit_price: 200,
            taxable: true,
          },
        ],
      },
    ]);
  };

  const optionTotalPreview = (opt: DraftQuoteOption) => {
    const sub = opt.items.reduce((s, it) => s + it.quantity * it.unit_price, 0);
    const taxSub = opt.items.reduce((s, it) => s + (it.taxable ? it.quantity * it.unit_price : 0), 0);
    return sub + taxSub * (taxRate / 100);
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (!customerId) {
      setError("Select a customer first");
      return;
    }
    setSaving(true);
    try {
      const res = await saveQuoteOffline({
        quoteId: editingQuote?.id,
        payload: {
          customer_id: customerId,
          job_id: jobId,
          asset_id: assetId,
          title,
          tax_rate: taxRate,
          notes,
          options: draftOptions,
        },
      });
      await onSaved(res);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const cur = workspace.currency_symbol || "$";

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal modal-wide quote-builder-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header quote-builder-modal-header">
          <h2>{editingQuote ? `Edit Estimate ${editingQuote.identifier}` : "Build Good-Better-Best Estimate"}</h2>
          <button type="button" class="btn-icon" aria-label="Close modal" onClick={onClose}><X size={16} /></button>
        </div>
        <form class="quote-builder-form" onSubmit={(e) => void handleSubmit(e)}>
          <div class="quote-builder-scroll">
            <div class="form-grid">
              <div class="form-group">
                <label>Customer *</label>
                <select
                  required
                  disabled={Boolean(initialCustomerId)}
                  value={customerId}
                  onChange={(e) => setCustomerId((e.target as HTMLSelectElement).value)}
                >
                  <option value="">Select customer...</option>
                  {customerLookup.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div class="form-group">
                <label>Tax Rate (%)</label>
                <div style={{ display: "flex", gap: 8, minWidth: 0 }}>
                  {workspace.tax_zones && workspace.tax_zones.length > 0 && (
                    <select
                      aria-label="Tax Zone"
                      style={{ flex: 1, minWidth: 0 }}
                      value=""
                      onChange={(e) => {
                        const val = (e.target as HTMLSelectElement).value;
                        if (val !== "") setTaxRate(parseFloat(val) || 0);
                      }}
                    >
                      <option value="">Zone preset...</option>
                      {workspace.tax_zones.map((z) => (
                        <option key={z.id} value={String(z.rate_percent)}>
                          {z.name} ({z.rate_percent}%)
                        </option>
                      ))}
                    </select>
                  )}
                  <input
                    type="number"
                    step="0.05"
                    min={0}
                    max={30}
                    class="tabular-nums"
                    style={{ width: workspace.tax_zones && workspace.tax_zones.length > 0 ? 96 : "100%" }}
                    value={taxRate}
                    onInput={(e) => setTaxRate(parseFloat((e.target as HTMLInputElement).value) || 0)}
                  />
                </div>
              </div>
              <div class="form-group full-width">
                <label>Proposal Title</label>
                <input type="text" value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
              </div>
            </div>

            <div class="quote-builder-options">
              <div class="quote-builder-bar">
                <div>
                  <strong>Options ({draftOptions.length} of 3)</strong>
                  <span class="text-muted" style={{ fontSize: 12, marginLeft: 8 }}>
                    Present tiered repair and upgrade choices side by side.
                  </span>
                </div>
                {draftOptions.length < 3 && (
                  <button type="button" class="btn btn-sm" onClick={addOptionTier}>
                    <Plus size={13} /> Add Option Tier
                  </button>
                )}
              </div>

              {draftOptions.map((opt, optIdx) => (
                <div
                  key={optIdx}
                  class={`quote-builder-tier tier-${opt.tier}${opt.recommended ? " is-recommended" : ""}`}
                >
                  <div class="quote-builder-tier-head">
                    <div class="quote-builder-tier-head-left">
                      <select
                        aria-label={`Option ${optIdx + 1} tier`}
                        class={`quote-tier-select tier-${opt.tier}`}
                        value={opt.tier}
                        onChange={(e) =>
                          setDraftOptions((prev) =>
                            prev.map((o, i) => (i === optIdx ? { ...o, tier: (e.target as HTMLSelectElement).value as DraftQuoteOption["tier"] } : o)),
                          )
                        }
                      >
                        <option value="good">Good</option>
                        <option value="better">Better</option>
                        <option value="best">Best</option>
                      </select>

                      <label class={`quote-rec-toggle${opt.recommended ? " is-active" : ""}`}>
                        <input
                          type="checkbox"
                          checked={opt.recommended}
                          onChange={(e) =>
                            setDraftOptions((prev) =>
                              prev.map((o, i) => ({ ...o, recommended: i === optIdx ? (e.target as HTMLInputElement).checked : false })),
                            )
                          }
                        />
                        <Star size={12} />
                        <span>Recommended</span>
                      </label>
                    </div>

                    {draftOptions.length > 1 && (
                      <button
                        type="button"
                        class="btn-icon danger"
                        title="Remove option tier"
                        aria-label={`Remove option ${optIdx + 1}`}
                        onClick={() => removeOptionTier(optIdx)}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>

                  <div class="form-group">
                    <label htmlFor={`quote-opt-title-${optIdx}`}>Option Title</label>
                    <input
                      id={`quote-opt-title-${optIdx}`}
                      type="text"
                      value={opt.name}
                      placeholder="e.g., Better — Recommended System Rebuild"
                      onInput={(e) =>
                        setDraftOptions((prev) =>
                          prev.map((o, i) => (i === optIdx ? { ...o, name: (e.target as HTMLInputElement).value } : o)),
                        )
                      }
                    />
                  </div>

                  <div class="form-group">
                    <label htmlFor={`quote-opt-scope-${optIdx}`}>Scope / Description</label>
                    <textarea
                      id={`quote-opt-scope-${optIdx}`}
                      rows={2}
                      class="quote-scope-textarea"
                      placeholder="Short customer-friendly scope of work, parts covered, and warranty highlights..."
                      value={opt.summary}
                      onInput={(e) => {
                        const el = e.target as HTMLTextAreaElement;
                        el.style.height = "auto";
                        el.style.height = `${Math.min(180, Math.max(58, el.scrollHeight))}px`;
                        setDraftOptions((prev) =>
                          prev.map((o, i) => (i === optIdx ? { ...o, summary: el.value } : o)),
                        );
                      }}
                    />
                  </div>

                  <div class="quote-builder-items-section">
                    <div class="quote-builder-items-head">
                      <span>Line Items</span>
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() =>
                          setDraftOptions((prev) =>
                            prev.map((o, i) =>
                              i === optIdx
                                ? {
                                    ...o,
                                    items: [
                                      ...o.items,
                                      {
                                        pricebook_item_id: null,
                                        material_id: null,
                                        part_unit_id: null,
                                        description: "",
                                        quantity: 1,
                                        unit_cost: 0,
                                        unit_price: 0,
                                        taxable: workspace.tax_labor_default !== false,
                                      },
                                    ],
                                  }
                                : o,
                            ),
                          )
                        }
                      >
                        <Plus size={12} /> Add Line
                      </button>
                    </div>

                    <div class="quote-builder-items">
                      {opt.items.map((it, itIdx) => (
                        <div key={itIdx} class="quote-builder-item-row">
                          <div class="form-group quote-item-desc-col">
                            <label htmlFor={`quote-item-desc-${optIdx}-${itIdx}`}>Description</label>
                            <input
                              id={`quote-item-desc-${optIdx}-${itIdx}`}
                              type="text"
                              value={it.description}
                              placeholder="Line item description"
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
                          </div>

                          <div class="quote-item-nums-row">
                            <div class="form-group quote-item-qty-col">
                              <label htmlFor={`quote-item-qty-${optIdx}-${itIdx}`}>Qty</label>
                              <input
                                id={`quote-item-qty-${optIdx}-${itIdx}`}
                                type="number"
                                min={0.1}
                                step={0.1}
                                class="tabular-nums"
                                value={it.quantity}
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
                            </div>

                            <div class="form-group quote-item-price-col">
                              <label htmlFor={`quote-item-price-${optIdx}-${itIdx}`}>Unit Price</label>
                              <div class="quote-price-input-wrap">
                                <span class="quote-price-prefix" aria-hidden="true">{cur}</span>
                                <input
                                  id={`quote-item-price-${optIdx}-${itIdx}`}
                                  type="number"
                                  min={0}
                                  step="0.01"
                                  class="tabular-nums"
                                  value={it.unit_price}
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
                              </div>
                            </div>

                            {opt.items.length > 1 && (
                              <button
                                type="button"
                                class="btn-icon danger quote-item-remove-btn"
                                title="Remove line item"
                                aria-label={`Remove line item ${itIdx + 1}`}
                                onClick={() =>
                                  setDraftOptions((prev) =>
                                    prev.map((o, i) => (i === optIdx ? { ...o, items: o.items.filter((_, j) => j !== itIdx) } : o)),
                                  )
                                }
                              >
                                <X size={14} />
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>

                    <div class="quote-builder-add-row">
                      <div class="quote-builder-add-selects">
                        <div class="form-group">
                          <select
                            aria-label="Add from Flat-Rate Pricebook"
                            value=""
                            onChange={(e) => {
                              const val = (e.target as HTMLSelectElement).value;
                              if (val) addPricebookToOption(optIdx, val);
                            }}
                          >
                            <option value="">+ Add from Flat-Rate Pricebook...</option>
                            {pricebook.map((pb) => (
                              <option key={pb.id} value={pb.id}>
                                {pb.code ? `[${pb.code}] ` : ""}{pb.name} ({formatCurrency(pb.retail_price, cur)})
                              </option>
                            ))}
                          </select>
                        </div>
                        <div class="form-group">
                          <select
                            aria-label="Add MPN Part from Inventory"
                            value=""
                            onChange={(e) => {
                              const val = (e.target as HTMLSelectElement).value;
                              if (val) addMaterialToOption(optIdx, val);
                            }}
                          >
                            <option value="">+ Add MPN Part from Inventory...</option>
                            {materials.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.part_number ? `[${m.part_number}] ` : ""}{m.name} ({m.in_stock} in stock)
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div class="quote-builder-option-total">
                        <span class="text-muted">Est. Total</span>
                        <strong class="tabular-nums">{formatCurrency(optionTotalPreview(opt), cur)}</strong>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div class="modal-footer quote-builder-modal-footer">
            <button type="button" class="btn" onClick={onClose}>Cancel</button>
            <button type="submit" class="btn btn-primary" disabled={saving}>
              {saving ? "Saving..." : editingQuote ? "Update Estimate" : "Save Multi-Option Estimate"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function QuotePresentationModal({
  quote,
  branding,
  portalLink,
  onPrint,
  onApprove,
  onClose,
}: {
  quote: QuoteRecord;
  branding?: Partial<WorkspaceSettings>;
  portalLink?: string;
  onPrint?: () => void;
  onApprove: (quoteId: string, optionId: string) => Promise<void> | void;
  onClose: () => void;
}) {
  useBackLayer({
    open: true,
    id: "quote-presentation-modal",
    onClose,
  });

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <div class="doc-brand-row">
            <BrandLogo branding={branding} variant="portal" />
            <div>
              <h2>{quote.title}</h2>
              <div class="text-muted" style={{ fontSize: 13 }}>
                {branding?.company_name ? `${branding.company_name} · ` : ""}
                Prepared for {quote.customer_name} · {quote.identifier}
              </div>
            </div>
          </div>
          <div class="action-btns">
            {onPrint && (
              <button type="button" class="btn btn-sm" onClick={onPrint}>
                <Printer size={14} /> Print / PDF
              </button>
            )}
            <button type="button" class="btn-icon" onClick={onClose}><X size={16} /></button>
          </div>
        </div>
        <div style={{ padding: "16px 20px 24px" }}>
          <div class="gbb-options-grid">
            {quote.options.map((opt) => (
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
                      <span class="tabular-nums">{formatCurrency(it.total, branding?.currency_symbol || "$")}</span>
                    </li>
                  ))}
                </ul>
                <div class="gbb-option-footer" style={{ marginTop: "auto" }}>
                  <div>
                    <div class="gbb-option-price tabular-nums" style={{ fontSize: 22 }}>{formatCurrency(opt.total, branding?.currency_symbol || "$")}</div>
                    <small class="text-muted">Includes {formatCurrency(opt.tax_amount, branding?.currency_symbol || "$")} tax</small>
                  </div>
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={quote.id.startsWith("offline-") || quote.status === "converted"}
                    onClick={() => void onApprove(quote.id, opt.id)}
                  >
                    <CheckCircle2 size={15} /> Select Option
                  </button>
                </div>
              </div>
            ))}
          </div>
          {portalLink && (
            <div class="portal-share-strip">
              <span>Customer Self-Service Link: <code>{window.location.origin}{portalLink}</code></span>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => void navigator.clipboard?.writeText(`${window.location.origin}${portalLink}`)}
              >
                <Copy size={13} /> Copy
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function QuotesView({
  initialJobId = null,
  initialCustomerId = null,
  hideCosts = false,
}: {
  initialJobId?: string | null;
  initialCustomerId?: string | null;
  hideCosts?: boolean;
}) {
  const { customerLookup, navigate, setError, refreshAll, workspace, outboxMutations } = useApp();
  const cur = workspace.currency_symbol || "$";
  const [rawQuotes, setRawQuotes] = useState<QuoteRecord[]>([]);
  const [pricebook, setPricebook] = useState<PricebookItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [showBuilder, setShowBuilder] = useState(false);
  const [editingQuote, setEditingQuote] = useState<QuoteRecord | null>(null);
  const [presentingQuote, setPresentingQuote] = useState<QuoteRecord | null>(null);
  const [printingQuote, setPrintingQuote] = useState<QuoteRecord | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [portalLinks, setPortalLinks] = useState<Record<string, string>>({});

  const loadData = async () => {
    setLoading(true);
    try {
      const [qRes, pbRes] = await Promise.all([
        api<{ quotes: QuoteRecord[] }>("GET", "/api/quotes"),
        api<{ items: PricebookItem[] }>("GET", "/api/pricebook"),
      ]);
      setRawQuotes(qRes.quotes || []);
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

  const quotes = applyOutboxToQuotes(rawQuotes, outboxMutations, { customers: customerLookup });

  const openCreate = () => {
    setEditingQuote(null);
    setShowBuilder(true);
  };

  const openEdit = (q: QuoteRecord) => {
    setEditingQuote(q);
    setShowBuilder(true);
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
      const res = await api<{
        job_id?: string;
        invoice_id?: string;
        identifier: string;
        reserved_box_identifier?: string | null;
        reserved_units_count?: number;
        parts_orders_created?: number;
      }>(
        "POST",
        `/api/quotes/${quote.id}/convert`,
        { target, option_id: optionId || quote.approved_option_id || undefined },
      );
      await refreshAll();
      await loadData();
      if (target === "job" && res.job_id) {
        if (res.reserved_box_identifier || (res.parts_orders_created ?? 0) > 0) {
          const extras = [
            res.reserved_box_identifier
              ? `reserved ${res.reserved_units_count || 0} P-xxxx unit(s) into ${res.reserved_box_identifier}`
              : "",
            res.parts_orders_created
              ? `queued ${res.parts_orders_created} part order(s) for out-of-stock MPNs`
              : "",
          ]
            .filter(Boolean)
            .join(" & ");
          setNotice(`Converted ${quote.identifier} to ${res.identifier} (${extras}).`);
        } else {
          navigate(`/jobs/${res.job_id}`);
        }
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

  const handlePrintQuote = (q: QuoteRecord) => {
    setPrintingQuote(q);
    window.setTimeout(() => window.print(), 120);
  };

  const supportLine = [workspace.support_phone, workspace.support_email].filter(Boolean).join(" · ");

  return (
    <div class={`page${printingQuote ? " quote-print-active" : ""}`}>
      {printingQuote && (
        <div class="doc-print-only quote-print-sheet">
          <div class="doc-print-header">
            <div class="doc-brand-row">
              <BrandLogo branding={workspace} variant="document" forceLightSurface />
              <div>
                <div class="doc-print-company">{workspace.company_name || "Rikin"}</div>
                {workspace.company_tagline && <div class="doc-print-sub">{workspace.company_tagline}</div>}
                {workspace.company_address && <div class="doc-print-sub">{workspace.company_address}</div>}
                {supportLine && <div class="doc-print-sub">{supportLine}</div>}
                {(workspace.company_license_number || workspace.company_epa_number) && (
                  <div class="doc-print-sub">
                    {[
                      workspace.company_license_number ? `License #${workspace.company_license_number}` : "",
                      workspace.company_epa_number ? `EPA #${workspace.company_epa_number}` : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                )}
              </div>
            </div>
            <div class="doc-print-meta">
              <div class="doc-print-type">ESTIMATE</div>
              <div class="doc-print-id">{printingQuote.identifier}</div>
              <div class="doc-print-sub">Customer: {printingQuote.customer_name || "—"}</div>
            </div>
          </div>
          <h2 style={{ margin: "12px 0 8px", fontSize: 16 }}>{printingQuote.title}</h2>
          <div class="quote-print-options">
            {printingQuote.options.map((opt) => (
              <div key={opt.id} class="quote-print-option">
                <div class="quote-print-option-head">
                  <strong>
                    {opt.tier.toUpperCase()} — {opt.name}
                    {opt.id === printingQuote.approved_option_id ? " (APPROVED)" : opt.recommended === 1 ? " (RECOMMENDED)" : ""}
                  </strong>
                  <strong class="tabular-nums">{formatCurrency(opt.total, cur)}</strong>
                </div>
                {opt.summary && <p style={{ margin: "4px 0 8px", fontSize: 12, color: "#475569" }}>{opt.summary}</p>}
                <table class="table">
                  <thead>
                    <tr><th>Description</th><th>Qty</th><th class="text-right">Unit Price</th><th class="text-right">Total</th></tr>
                  </thead>
                  <tbody>
                    {opt.items.map((it) => (
                      <tr key={it.id}>
                        <td>{it.description}</td>
                        <td class="tabular-nums">{it.quantity}</td>
                        <td class="text-right tabular-nums">{formatCurrency(it.unit_price, cur)}</td>
                        <td class="text-right tabular-nums">{formatCurrency(it.total, cur)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={3} class="text-right">Subtotal</td>
                      <td class="text-right tabular-nums">{formatCurrency(opt.subtotal, cur)}</td>
                    </tr>
                    {opt.tax_amount > 0 && (
                      <tr>
                        <td colSpan={3} class="text-right">Tax</td>
                        <td class="text-right tabular-nums">{formatCurrency(opt.tax_amount, cur)}</td>
                      </tr>
                    )}
                    <tr>
                      <td colSpan={3} class="text-right text-bold">Option Total</td>
                      <td class="text-right text-bold tabular-nums">{formatCurrency(opt.total, cur)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            ))}
          </div>
          {(workspace.terms_estimate_authorization || workspace.terms_diagnostic_fee) && (
            <div style={{ marginTop: 18, paddingTop: 10, borderTop: "1px solid #cbd5e1", fontSize: 11, color: "#475569", lineHeight: 1.45 }}>
              {workspace.terms_estimate_authorization && (
                <p style={{ margin: "0 0 6px" }}><strong>Estimate Authorization Terms:</strong> {workspace.terms_estimate_authorization}</p>
              )}
              {workspace.terms_diagnostic_fee && (
                <p style={{ margin: 0 }}><strong>Diagnostic Fee Disclosure:</strong> {workspace.terms_diagnostic_fee}</p>
              )}
            </div>
          )}
        </div>
      )}

      <div class="page-header no-print">
        <div>
          <h1>Good-Better-Best Estimates</h1>
          <p class="text-muted">Build 1-to-3 option proposals from the pricebook and convert approved options in one click.</p>
        </div>
        <div class="page-header-right">
          <button type="button" class="btn btn-primary" onClick={openCreate}>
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
          <button type="button" class="btn btn-primary" onClick={openCreate}>Build First Estimate</button>
        </div>
      ) : (
        <div class="quotes-list">
          {quotes.map((q) => {
            const approvedOpt = q.options.find((o) => o.id === q.approved_option_id);
            const isPendingOffline = q.id.startsWith("offline-");
            const displayStatus = q.converted_invoice_id
              ? "converted"
              : q.approved_option_id
                ? "approved"
                : q.status;
            return (
              <div key={q.id} class="quote-card">
                <div class="quote-card-head">
                  <div>
                    <div class="quote-card-title-row">
                      <span class="identifier">{q.identifier}</span>
                      <strong>{q.title}</strong>
                      <span class={`badge ${displayStatus === "approved" || displayStatus === "converted" ? "badge-success" : displayStatus === "sent" ? "badge-info" : "badge-muted"}`}>
                        {isPendingOffline ? "queued offline" : displayStatus}
                      </span>
                    </div>
                    <div class="text-muted" style={{ fontSize: 13 }}>
                      Customer: <strong>{q.customer_name || "—"}</strong>
                      {q.job_identifier && <> · Job <span class="mono-num">{q.job_identifier}</span></>}
                      {approvedOpt && <> · Approved: <strong>{approvedOpt.name} ({formatCurrency(approvedOpt.total, cur)})</strong></>}
                    </div>
                  </div>
                  <div class="quote-card-actions">
                    {displayStatus !== "converted" && !isPendingOffline && (
                      <button type="button" class="btn btn-sm" onClick={() => openEdit(q)}>
                        <Edit3 size={14} /> Edit
                      </button>
                    )}
                    <button type="button" class="btn btn-sm" onClick={() => setPresentingQuote(q)}>
                      <MonitorPlay size={14} /> Present
                    </button>
                    <button type="button" class="btn btn-sm" onClick={() => handlePrintQuote(q)}>
                      <Printer size={14} /> Print
                    </button>
                    {!isPendingOffline && (
                      <>
                        <button type="button" class="btn btn-sm" onClick={() => void handleSendQuote(q)}>
                          <Send size={14} /> {q.status === "draft" ? "Send & Copy Link" : "Resend Link"}
                        </button>
                        <button type="button" class="btn btn-sm" onClick={() => void handleOpenPortal(q)}>
                          <ExternalLink size={14} /> Portal
                        </button>
                      </>
                    )}
                    {approvedOpt && !q.converted_job_id && !isPendingOffline && (
                      <button type="button" class="btn btn-sm btn-primary" onClick={() => void handleConvert(q, "job")}>
                        <Briefcase size={14} /> Schedule Job
                      </button>
                    )}
                    {approvedOpt && !q.converted_invoice_id && !isPendingOffline && (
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
                              <span class="tabular-nums">{formatCurrency(it.total, cur)}</span>
                            </li>
                          ))}
                        </ul>
                        <div class="gbb-option-footer">
                          <div>
                            <div class="gbb-option-price tabular-nums">{formatCurrency(opt.total, cur)}</div>
                            {!hideCosts && opt.margin_percent !== undefined && (
                              <small class="text-muted tabular-nums">Margin {opt.margin_percent}%</small>
                            )}
                          </div>
                          {!q.approved_option_id && displayStatus !== "converted" && !isPendingOffline && (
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

      {showBuilder && (
        <QuoteBuilderModal
          editingQuote={editingQuote}
          initialCustomerId={initialCustomerId}
          initialJobId={initialJobId}
          pricebook={pricebook}
          onClose={() => {
            setShowBuilder(false);
            setEditingQuote(null);
          }}
          onSaved={async (res) => {
            if (res.offlineQueued) {
              setNotice("Estimate saved to offline queue — will sync automatically when connected.");
            } else if (res.quote) {
              if (res.portal_url) {
                setPortalLinks((prev) => ({ ...prev, [res.quote!.id]: res.portal_url! }));
              }
              setNotice(
                `${editingQuote ? "Updated" : "Created"} ${res.quote.identifier} with ${res.quote.options.length} option(s).`,
              );
            }
            await loadData();
          }}
        />
      )}

      {presentingQuote && (
        <QuotePresentationModal
          quote={presentingQuote}
          branding={workspace}
          portalLink={portalLinks[presentingQuote.id]}
          onPrint={() => handlePrintQuote(presentingQuote)}
          onApprove={handleApproveOption}
          onClose={() => setPresentingQuote(null)}
        />
      )}
    </div>
  );
}
