import { useEffect, useState } from "preact/hooks";
import { api } from "../api";
import { useApp } from "../context";
import { useBackHandler } from "../hooks/use-back-layer";
import type { Asset, AssetHistory, JobPhoto, PhotoCategory, Site } from "../types";
import { QrCode } from "lucide-preact";
import { AssetForm } from "./equipment-forms";
import { Pagination } from "./pagination";
import { CreateJob } from "./create-job";
import { PhotoCapturePanel } from "./photo-capture";
import { QrLabelModal } from "./qr-label-modal";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";

export function AssetDetail({ id }: { id: string }) {
  const { navigate, getCoreFieldMeta } = useApp();
  const [detail, setDetail] = useState<{ asset: Asset; site: Site } | null>(null);
  const [history, setHistory] = useState<AssetHistory[]>([]);
  const [photos, setPhotos] = useState<JobPhoto[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [editSites, setEditSites] = useState<Site[] | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const [showQrModal, setShowQrModal] = useState(false);

  useBackHandler(true, () => {
    navigate(detail ? `/customers/${detail.asset.customer_id}` : "/customers");
    return true;
  });

  useEffect(() => {
    let current = true;
    setError("");
    setLoading(true);
    Promise.all([
      api<{ asset: Asset; site: Site }>("GET", `/api/assets/${id}`),
      api<{ history: AssetHistory[]; total: number }>("GET", `/api/assets/${id}/history?page=${page}`),
      api<{ photos: JobPhoto[] }>("GET", `/api/assets/${id}/photos`).catch(() => ({ photos: [] })),
    ])
      .then(([d, h, p]) => {
        if (current) {
          setDetail(d);
          setHistory(h.history);
          setTotal(h.total);
          setPhotos(p.photos || []);
        }
      })
      .catch((err) => {
        if (current) setError(err.message);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [id, page, revision]);

  const edit = async () => {
    try {
      const data = await api<{ sites: Site[] }>("GET", `/api/customers/${detail!.asset.customer_id}/sites`);
      setEditSites(data.sites);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleUploadAssetPhoto = async (payload: {
    data_url: string;
    category: PhotoCategory;
    caption?: string;
    width?: number;
    height?: number;
  }) => {
    const created = await api<JobPhoto>("POST", `/api/assets/${id}/photos`, payload);
    setPhotos((prev) => [created, ...prev]);
  };

  const handleDeleteAssetPhoto = async (photoId: string) => {
    await api("DELETE", `/api/photos/${photoId}`);
    setPhotos((prev) => prev.filter((p) => p.id !== photoId));
  };

  const equipFacts = detail
    ? [
        { key: "serial_number", value: detail.asset.serial_number },
        { key: "manufacturer", value: detail.asset.manufacturer },
        { key: "model", value: detail.asset.model },
        { key: "status", value: detail.asset.status.replaceAll("_", " ") },
        { key: "installation_date", value: detail.asset.installation_date },
        { key: "commissioning_date", value: detail.asset.commissioning_date },
        { key: "warranty_start", value: detail.asset.warranty_start },
        { key: "warranty_end", value: detail.asset.warranty_end },
      ]
        .map((row) => ({ ...row, meta: getCoreFieldMeta("equipment", row.key) }))
        .filter((row) => !row.meta.is_hidden)
    : [];

  return (
    <div class="page equipment-page">
      <div class="page-header">
        <button class="btn" onClick={() => navigate(detail ? `/customers/${detail.asset.customer_id}` : "/customers")}>
          Back to customer
        </button>
        <div class="equipment-actions">
          <button class="btn" disabled={!detail || loading} onClick={() => setShowQrModal(true)}>
            <QrCode size={14} /> Print Asset QR Tag
          </button>
          <button class="btn" disabled={!detail || loading} onClick={edit}>Edit equipment</button>
          <button class="btn btn-primary" disabled={!detail || loading || !!error} onClick={() => setScheduling(true)}>Schedule job</button>
        </div>
      </div>
      {error && <p class="equipment-error" role="alert">{error} <button class="btn" onClick={() => setRevision((n) => n + 1)}>Retry</button></p>}
      {loading ? <p role="status">Loading equipment…</p> : detail && (
        <>
          <div class="equipment-record">
            <aside class="equipment-rail">
              <h1>{detail.asset.name}</h1>
              <p class="text-muted">{detail.asset.customer_name} · {detail.asset.site_name}</p>
              <div style={{ margin: "6px 0 10px" }}>
                <EntityTagsPicker
                  entityType="equipment"
                  entityId={detail.asset.id}
                  tags={detail.asset.tags}
                  onTagsUpdated={(nextTags) =>
                    setDetail((d) => (d ? { ...d, asset: { ...d.asset, tags: nextTags } } : d))
                  }
                  label={null}
                  compact
                />
              </div>
              {(() => {
                const end = detail.asset.warranty_end;
                if (detail.asset.status === "retired" || !end) return null;
                const endMs = Date.parse(`${end}T00:00:00Z`);
                if (Number.isNaN(endMs)) return null;
                const todayStr = new Date().toISOString().split("T")[0];
                const days = Math.round((endMs - Date.parse(`${todayStr}T00:00:00Z`)) / 86400000);
                if (days < -30 || days > 60) return null;
                const expired = days < 0;
                const msg = expired
                  ? `Warranty expired ${Math.abs(days)}d ago (${end})`
                  : days === 0
                    ? `Warranty expires today (${end})`
                    : `Warranty expires in ${days}d (${end})`;
                return (
                  <p class={`warranty-status-text ${expired ? "is-expired" : "is-expiring"} tabular-nums`} style={{ margin: "6px 0 10px" }}>
                    {msg}
                  </p>
                );
              })()}
              <dl class="equipment-facts">
                {equipFacts.map((row) => (
                  <div key={row.key}>
                    <dt>{row.meta.label}</dt>
                    <dd>{row.value || "Not recorded"}</dd>
                  </div>
                ))}
              </dl>
              {detail.asset.notes && <p class="detail-notes">{detail.asset.notes}</p>}
              <DynamicCustomFields
                entityType="equipment"
                values={detail.asset.custom_fields || {}}
                coreValues={detail.asset as unknown as Record<string, unknown>}
                assignedTags={detail.asset.tags || []}
                readOnly
                title="Custom Fields"
              />
              <section class="detail-section">
                <h3>Current site</h3>
                <p>{detail.site.name} · {detail.site.address || "No address recorded"}</p>
                <p>{[detail.site.contact_name, detail.site.contact_phone, detail.site.contact_email].filter(Boolean).join(" · ")}</p>
                <p class="text-muted">Timezone: {detail.site.timezone}</p>
                {detail.site.access_instructions && <p class="detail-notes"><strong>Access: </strong>{detail.site.access_instructions}</p>}
                {detail.site.safety_notes && <p class="detail-notes"><strong>Safety: </strong>{detail.site.safety_notes}</p>}
              </section>
            </aside>
            <div class="equipment-timeline">
              <section class="detail-section">
                <h3>Equipment Photos ({photos.length})</h3>
                <PhotoCapturePanel
                  defaultCategory="data_plate"
                  photos={photos}
                  onUpload={handleUploadAssetPhoto}
                  onDelete={handleDeleteAssetPhoto}
                />
              </section>
              <section class="detail-section">
                <h3>Equipment history ({total})</h3>
                <ol class="equipment-history">
                  {history.map((event) => (
                    <li key={event.id} class="card equipment-card">
                      <div class="equipment-heading">
                        <strong>{event.summary}</strong>
                        <time dateTime={event.created_at.replace(" ", "T") + "Z"}>
                          {new Date(event.created_at.replace(" ", "T") + "Z").toLocaleString()}
                        </time>
                      </div>
                      {event.details && <p class="detail-notes">{event.details}</p>}
                      {event.available_job_id && (
                        <button class="btn btn-sm" onClick={() => navigate(`/jobs/${event.available_job_id}`)}>
                          View job, checklist & materials
                        </button>
                      )}
                    </li>
                  ))}
                </ol>
                <Pagination pag={{ page, total, limit: 50 }} setPage={setPage} />
              </section>
            </div>
          </div>
        </>
      )}
      {editSites && detail && (
        <AssetForm
          customerId={detail.asset.customer_id}
          asset={detail.asset}
          sites={editSites}
          onClose={() => setEditSites(null)}
          onSaved={() => { setEditSites(null); setPage(1); setRevision((n) => n + 1); }}
        />
      )}
      {scheduling && detail && (
        <CreateJob
          initialAsset={detail.asset}
          onClose={() => setScheduling(false)}
          onCreated={(job) => navigate(`/jobs/${job.id}`)}
        />
      )}
      {showQrModal && detail && (
        <QrLabelModal
          target={{ kind: "asset", asset: detail.asset }}
          onClose={() => setShowQrModal(false)}
        />
      )}
    </div>
  );
}
