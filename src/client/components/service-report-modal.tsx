import { CheckSquare, Printer, Square, X } from "lucide-preact";
import type { ChecklistItem, JobPhoto, JobSignature, PhotoCategory, WorkspaceSettings } from "../types";
import { useBackLayer } from "../hooks/use-back-layer";
import { BrandLogo } from "./brand-logo";

export interface ServiceReportJobData {
  id: string;
  identifier: string;
  status: string;
  scheduled_date: string;
  scheduled_time: string;
  duration: number;
  address: string;
  en_route_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  customer_name?: string;
  customer_phone?: string;
  technician_name?: string | null;
  service_type_name?: string | null;
  asset_name?: string | null;
  asset_serial_number?: string | null;
  asset_manufacturer?: string | null;
  asset_model?: string | null;
  notes?: string;
  completion_notes?: string;
  checklist?: ChecklistItem[];
  job_materials?: Array<{
    id: string;
    quantity: number;
    material_name?: string;
    material_unit?: string;
    material_sku?: string;
  }>;
  photos?: JobPhoto[];
  portal_custom_fields?: Array<{ field_key: string; label: string; value: string }>;
  signature?: JobSignature | null;
}

function fmtShortTime(iso?: string | null): string {
  if (!iso) return "—";
  const norm = iso.includes("T") ? iso : iso.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ms = Date.parse(withTz);
  if (Number.isNaN(ms)) return "—";
  return new Date(ms).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

const CATEGORY_ORDER: Array<{ key: PhotoCategory; title: string }> = [
  { key: "before", title: "Before Service" },
  { key: "after", title: "After Service" },
  { key: "data_plate", title: "Equipment Data Plate" },
  { key: "damage", title: "Issue / Damage Documentation" },
];

export function ServiceReportModal({
  job,
  branding,
  customerAddress,
  onClose,
}: {
  job: ServiceReportJobData;
  branding?: Partial<WorkspaceSettings>;
  customerAddress?: string;
  onClose: () => void;
}) {
  useBackLayer({
    open: true,
    id: "service-report-modal",
    onClose,
  });

  const companyName = branding?.company_name || "Rikin";
  const tagline = branding?.company_tagline || "Field Service Report";
  const supportLine = [branding?.support_phone, branding?.support_email].filter(Boolean).join(" · ");

  const photos = job.photos || [];
  const beforePhotos = photos.filter((p) => p.category === "before");
  const afterPhotos = photos.filter((p) => p.category === "after");
  const otherPhotos = photos.filter((p) => p.category !== "before" && p.category !== "after");
  const checklist = job.checklist || [];
  const materialsUsed = job.job_materials || [];

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal modal-wide service-report-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header no-print">
          <h2>Before &amp; After Service Report · {job.identifier}</h2>
          <div class="action-btns">
            <button type="button" class="btn btn-primary btn-sm" onClick={() => window.print()}>
              <Printer size={14} /> Print / Save PDF
            </button>
            <button type="button" class="btn-icon" aria-label="Close" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </div>

        <div class="modal-body service-report-scroll">
          <article class="service-report-sheet">
            <header class="sr-header">
              <div class="doc-brand-row">
                <BrandLogo branding={branding} variant="document" forceLightSurface />
                <div>
                  <div class="sr-brand">{companyName}</div>
                  <div class="sr-tagline">{tagline}</div>
                  {branding?.company_address && <div class="sr-support">{branding.company_address}</div>}
                  {supportLine && <div class="sr-support">{supportLine}</div>}
                  {(branding?.company_license_number || branding?.company_epa_number) && (
                    <div class="sr-support">
                      {[
                        branding.company_license_number ? `License #${branding.company_license_number}` : "",
                        branding.company_epa_number ? `EPA #${branding.company_epa_number}` : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  )}
                </div>
              </div>
              <div class="sr-header-right">
                <div class="sr-doc-type">SERVICE REPORT</div>
                <div class="sr-doc-id mono-num">{job.identifier}</div>
                <div class="sr-doc-status">{job.status.replaceAll("_", " ").toUpperCase()}</div>
              </div>
            </header>

            <section class="sr-meta-grid">
              <div class="sr-meta-block">
                <div class="sr-label">Customer &amp; Site</div>
                <strong>{job.customer_name || "Customer"}</strong>
                <div>{job.address || customerAddress || "Service Address"}</div>
                {job.customer_phone && <div class="mono-num">{job.customer_phone}</div>}
              </div>
              <div class="sr-meta-block">
                <div class="sr-label">Service Visit</div>
                <strong>{job.service_type_name || "Field Service"}</strong>
                <div class="mono-num">
                  Scheduled: {job.scheduled_date} at {job.scheduled_time} ({job.duration}m)
                </div>
                <div>Technician: {job.technician_name || "Assigned Technician"}</div>
              </div>
              <div class="sr-meta-block">
                <div class="sr-label">Equipment Unit</div>
                <strong>{job.asset_name || "General Site Service"}</strong>
                {(job.asset_manufacturer || job.asset_model) && (
                  <div>{[job.asset_manufacturer, job.asset_model].filter(Boolean).join(" · ")}</div>
                )}
                {job.asset_serial_number && <div class="mono-num">S/N: {job.asset_serial_number}</div>}
              </div>
              <div class="sr-meta-block">
                <div class="sr-label">Visit Timestamps</div>
                <div class="mono-num">En Route: {fmtShortTime(job.en_route_at)}</div>
                <div class="mono-num">Started: {fmtShortTime(job.started_at)}</div>
                <div class="mono-num">Completed: {fmtShortTime(job.completed_at)}</div>
              </div>
            </section>

            {(job.notes || job.completion_notes) && (
              <section class="sr-section">
                <h3>Service Notes &amp; Findings</h3>
                {job.notes && (
                  <p class="sr-note">
                    <strong>Dispatch / Scope:</strong> {job.notes}
                  </p>
                )}
                {job.completion_notes && (
                  <p class="sr-note">
                    <strong>Technician Summary:</strong> {job.completion_notes}
                  </p>
                )}
              </section>
            )}

            {(beforePhotos.length > 0 || afterPhotos.length > 0 || otherPhotos.length > 0) && (
              <section class="sr-section">
                <h3>Before &amp; After Photographic Evidence</h3>
                {(beforePhotos.length > 0 || afterPhotos.length > 0) && (
                  <div class="sr-compare-grid">
                    <div class="sr-compare-col">
                      <div class="sr-compare-head">Before Service ({beforePhotos.length})</div>
                      {beforePhotos.length === 0 ? (
                        <div class="sr-photo-empty">No before-service photos attached.</div>
                      ) : (
                        <div class="sr-photo-stack">
                          {beforePhotos.map((p) => (
                            <figure key={p.id} class="sr-photo-card">
                              <img src={p.url} alt={p.caption || "Before service"} />
                              {p.caption && <figcaption>{p.caption}</figcaption>}
                            </figure>
                          ))}
                        </div>
                      )}
                    </div>
                    <div class="sr-compare-col">
                      <div class="sr-compare-head is-after">After Service ({afterPhotos.length})</div>
                      {afterPhotos.length === 0 ? (
                        <div class="sr-photo-empty">No after-service photos attached.</div>
                      ) : (
                        <div class="sr-photo-stack">
                          {afterPhotos.map((p) => (
                            <figure key={p.id} class="sr-photo-card">
                              <img src={p.url} alt={p.caption || "After service"} />
                              {p.caption && <figcaption>{p.caption}</figcaption>}
                            </figure>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {otherPhotos.length > 0 && (
                  <div class="sr-other-photos">
                    {CATEGORY_ORDER.filter((c) => c.key !== "before" && c.key !== "after").map((cat) => {
                      const list = otherPhotos.filter((p) => p.category === cat.key);
                      if (list.length === 0) return null;
                      return (
                        <div key={cat.key} class="sr-other-group">
                          <div class="sr-compare-head">{cat.title} ({list.length})</div>
                          <div class="sr-photo-grid-3">
                            {list.map((p) => (
                              <figure key={p.id} class="sr-photo-card">
                                <img src={p.url} alt={p.caption || cat.title} />
                                {p.caption && <figcaption>{p.caption}</figcaption>}
                              </figure>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            <div class="sr-two-col">
              {checklist.length > 0 && (
                <section class="sr-section">
                  <h3>
                    Inspection Checklist ({checklist.filter((c) => c.checked).length}/{checklist.length})
                  </h3>
                  <ul class="sr-checklist">
                    {checklist.map((item) => (
                      <li key={item.id}>
                        {item.checked ? <CheckSquare size={14} /> : <Square size={14} />}
                        <span>{item.label}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {materialsUsed.length > 0 && (
                <section class="sr-section">
                  <h3>Parts &amp; Materials Used ({materialsUsed.length})</h3>
                  <table class="sr-table">
                    <thead>
                      <tr>
                        <th>Part</th>
                        <th class="text-right">Qty</th>
                      </tr>
                    </thead>
                    <tbody>
                      {materialsUsed.map((m) => (
                        <tr key={m.id}>
                          <td>
                            {m.material_name || "Material"}
                            {m.material_sku ? ` (${m.material_sku})` : ""}
                          </td>
                          <td class="text-right mono-num">
                            {m.quantity} {m.material_unit || "ea"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}
            </div>

            {job.portal_custom_fields && job.portal_custom_fields.length > 0 && (
              <section class="sr-section">
                <h3>Additional Service Details</h3>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "8px 16px", fontSize: 13 }}>
                  {job.portal_custom_fields.map((cf) => (
                    <div key={cf.field_key}>
                      <div class="sr-label">{cf.label}</div>
                      <div><strong>{cf.value}</strong></div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {job.signature && (
              <section class="sr-section sr-signature-section">
                <h3>Customer Acceptance &amp; Sign-Off</h3>
                <div class="sr-signature-box">
                  <img
                    src={job.signature.signature_data}
                    alt={`Signature by ${job.signature.signer_name}`}
                    class="sr-signature-img"
                  />
                  <div class="sr-signature-meta">
                    <div>
                      Signed by <strong>{job.signature.signer_name}</strong>
                    </div>
                    <div class="mono-num">Date: {fmtShortTime(job.signature.signed_at)}</div>
                  </div>
                </div>
              </section>
            )}

            {(branding?.terms_diagnostic_fee || branding?.terms_invoice_warranty) && (
              <section class="sr-section" style={{ borderTop: "1px solid #cbd5e1", paddingTop: 10, fontSize: 11.5, color: "#475569" }}>
                {branding.terms_diagnostic_fee && (
                  <p style={{ margin: "0 0 6px" }}><strong>Diagnostic Fee Disclosure:</strong> {branding.terms_diagnostic_fee}</p>
                )}
                {branding.terms_invoice_warranty && (
                  <p style={{ margin: 0 }}><strong>Warranty &amp; Service Terms:</strong> {branding.terms_invoice_warranty}</p>
                )}
              </section>
            )}
          </article>
        </div>
      </div>
    </div>
  );
}
