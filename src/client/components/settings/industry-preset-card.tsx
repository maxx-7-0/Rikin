import { useState } from "preact/hooks";
import { CheckCircle2, Layers, PackagePlus, Sparkles, X } from "lucide-preact";
import { api } from "../../api";
import { useApp } from "../../context";

interface IndustryPresetPreview {
  id: string;
  name: string;
  tagline: string;
  description: string;
  counts: {
    service_types: number;
    checklist_items: number;
    job_templates: number;
    quick_notes: number;
  };
  service_types: Array<{
    name: string;
    default_duration: number;
    default_price: number;
    checklist_count: number;
  }>;
  job_templates: Array<{
    name: string;
    default_priority: string;
    checklist_count: number;
  }>;
  quick_notes: Array<{
    label: string;
    category: string;
  }>;
}

interface ApplyPresetResponse {
  ok: boolean;
  pack_id: string;
  pack_name: string;
  appended: {
    service_types: number;
    checklist_items: number;
    job_templates: number;
    quick_notes: number;
  };
  skipped: {
    service_types: number;
    checklist_items: number;
    job_templates: number;
    quick_notes: number;
  };
}

export function IndustryPresetLoaderCard({
  onApplied,
  onSavedBanner,
  onError,
}: {
  onApplied: () => void;
  onSavedBanner: (msg: string | null) => void;
  onError: (msg: string) => void;
}) {
  const { refreshAll, workspace } = useApp();
  const cur = workspace.currency_symbol || "$";

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [presets, setPresets] = useState<IndustryPresetPreview[]>([]);
  const [selectedId, setSelectedId] = useState<string>("appliance_repair");
  const [applying, setApplying] = useState(false);

  const openModal = async () => {
    setOpen(true);
    if (presets.length > 0) return;
    setLoading(true);
    try {
      const res = await api<{ presets: IndustryPresetPreview[] }>("GET", "/api/settings/industry-presets");
      const list = res.presets || [];
      setPresets(list);
      if (list.length > 0 && !list.some((p) => p.id === selectedId)) {
        setSelectedId(list[0].id);
      }
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const selectedPack = presets.find((p) => p.id === selectedId) || presets[0] || null;

  const handleApply = async () => {
    if (!selectedPack || applying) return;
    setApplying(true);
    onSavedBanner(null);
    try {
      const res = await api<ApplyPresetResponse>("POST", "/api/settings/industry-presets/apply", {
        pack_id: selectedPack.id,
      });
      await refreshAll();
      onApplied();
      setOpen(false);
      const a = res.appended;
      const totalAdded = a.service_types + a.checklist_items + a.job_templates + a.quick_notes;
      onSavedBanner(
        totalAdded > 0
          ? `Loaded ${res.pack_name} pack: appended ${a.service_types} service types, ${a.checklist_items} checklist steps, ${a.job_templates} job templates, and ${a.quick_notes} quick notes (existing records untouched).`
          : `${res.pack_name} pack is already loaded — all items already exist and no existing records were modified.`,
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setApplying(false);
    }
  };

  return (
    <>
      <section class="settings-card settings-card-full">
        <div class="settings-card-head" style={{ alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
            <Layers size={18} />
            <div>
              <h2>Industry Preset Packs</h2>
              <p class="text-muted">
                Quick-load trade-specific Service Types, Auto-Checklists, Job Templates, and Field Quick-Note chips for Appliance Repair, Residential HVAC, Commercial Refrigeration, or Multi-Trade shops. Strictly append-only — never overwrites or deletes existing entries.
              </p>
            </div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" onClick={() => void openModal()}>
            <PackagePlus size={14} /> Load Industry Preset Pack
          </button>
        </div>
      </section>

      {open && (
        <div class="modal-overlay" onClick={() => !applying && setOpen(false)}>
          <div
            class="modal-content"
            style={{ maxWidth: 680, width: "94vw", maxHeight: "88vh", overflowY: "auto" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div class="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Sparkles size={17} />
                <h3>Load Industry Preset Pack</h3>
              </div>
              <button
                type="button"
                class="btn-icon"
                disabled={applying}
                aria-label="Close modal"
                onClick={() => setOpen(false)}
              >
                <X size={16} />
              </button>
            </div>

            <div class="modal-body" style={{ display: "grid", gap: 14 }}>
              <div class="settings-inline-notice" role="note">
                <CheckCircle2 size={15} />
                <span>
                  <strong>Append-Only Guarantee:</strong> Loading a pack only adds missing Service Types, Checklists, Job Templates, and Field Quick Notes. Your existing catalog and custom edits are never overwritten or deleted.
                </span>
              </div>

              {loading ? (
                <div class="text-muted">Loading trade packs...</div>
              ) : (
                <>
                  <div class="settings-mode-selector" role="radiogroup" aria-label="Select Industry Pack">
                    {presets.map((pack) => (
                      <button
                        key={pack.id}
                        type="button"
                        role="radio"
                        aria-checked={selectedPack?.id === pack.id}
                        class={`settings-mode-option${selectedPack?.id === pack.id ? " is-active" : ""}`}
                        onClick={() => setSelectedId(pack.id)}
                      >
                        <strong>{pack.name}</strong>
                        <span class="text-muted">{pack.tagline}</span>
                        <span class="mono-num text-muted" style={{ fontSize: 11.5 }}>
                          {pack.counts.service_types} services · {pack.counts.checklist_items} checklist steps · {pack.counts.job_templates} templates · {pack.counts.quick_notes} quick notes
                        </span>
                      </button>
                    ))}
                  </div>

                  {selectedPack && (
                    <div
                      style={{
                        border: "1px solid var(--border)",
                        borderRadius: 8,
                        padding: 14,
                        background: "var(--bg-subtle, rgba(148,163,184,0.06))",
                        display: "grid",
                        gap: 12,
                      }}
                    >
                      <div>
                        <strong>{selectedPack.name} Preview</strong>
                        <p class="text-muted" style={{ fontSize: 12.5, marginTop: 2 }}>
                          {selectedPack.description}
                        </p>
                      </div>

                      <div style={{ display: "grid", gap: 10, gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))" }}>
                        <div>
                          <div class="text-muted" style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                            SERVICE TYPES ({selectedPack.service_types.length})
                          </div>
                          <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12.5, display: "grid", gap: 3 }}>
                            {selectedPack.service_types.map((st) => (
                              <li key={st.name}>
                                {st.name}{" "}
                                <span class="text-muted mono-num">
                                  ({st.default_duration}m{st.default_price > 0 ? ` · ${cur}${st.default_price}` : ""})
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>

                        <div>
                          <div class="text-muted" style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                            JOB TEMPLATES ({selectedPack.job_templates.length})
                          </div>
                          <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12.5, display: "grid", gap: 3 }}>
                            {selectedPack.job_templates.map((jt) => (
                              <li key={jt.name}>{jt.name}</li>
                            ))}
                          </ul>
                        </div>

                        <div>
                          <div class="text-muted" style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                            QUICK-NOTE CHIPS ({selectedPack.quick_notes.length})
                          </div>
                          <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12.5, display: "grid", gap: 3 }}>
                            {selectedPack.quick_notes.map((qn) => (
                              <li key={qn.label}>{qn.label}</li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            <div class="modal-footer" style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" class="btn btn-sm" disabled={applying} onClick={() => setOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                class="btn btn-primary btn-sm"
                disabled={!selectedPack || applying}
                onClick={() => void handleApply()}
              >
                <PackagePlus size={14} /> {applying ? "Appending Pack..." : `Append ${selectedPack?.name || "Pack"}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
