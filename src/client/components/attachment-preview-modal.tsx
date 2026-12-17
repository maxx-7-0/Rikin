import { useEffect, useState } from "preact/hooks";
import { Download, FileText, Loader2, X } from "lucide-preact";
import { fetchAttachmentBlobUrl } from "../api";
import { useBackLayer } from "../hooks/use-back-layer";

export function AttachmentPreviewModal({
  attachmentId,
  filename,
  mimeType,
  onClose,
}: {
  attachmentId: string;
  filename?: string | null;
  mimeType?: string | null;
  onClose: () => void;
}) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [fetchedMimeType, setFetchedMimeType] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useBackLayer({
    open: true,
    id: "attachment-preview-modal",
    onClose,
  });

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;
    setLoading(true);
    setError(null);
    setBlobUrl(null);
    setFetchedMimeType(null);

    void fetchAttachmentBlobUrl(attachmentId)
      .then((res) => {
        if (!active) {
          URL.revokeObjectURL(res.blobUrl);
          return;
        }
        createdUrl = res.blobUrl;
        setBlobUrl(res.blobUrl);
        setFetchedMimeType(res.mimeType);
      })
      .catch((err) => {
        if (active) setError((err as Error).message || "Could not load attachment.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [attachmentId]);

  const resolvedName = filename || "document";
  const resolvedMime = (fetchedMimeType || mimeType || "").toLowerCase();
  const isPdf = resolvedMime === "application/pdf" || resolvedName.toLowerCase().endsWith(".pdf");

  return (
    <div class="modal-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label={`Preview ${resolvedName}`}>
      <div class="modal modal-lg attachment-preview-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2 style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
            <FileText size={16} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {resolvedName}
            </span>
          </h2>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {blobUrl && (
              <a href={blobUrl} download={resolvedName} class="btn btn-sm">
                <Download size={14} /> Download
              </a>
            )}
            <button type="button" class="btn-icon" aria-label="Close preview" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </div>

        <div class="modal-body attachment-preview-body">
          {loading ? (
            <div class="attachment-preview-state">
              <Loader2 size={20} class="spin" />
              <span>Loading document...</span>
            </div>
          ) : error ? (
            <div class="alert-error">{error}</div>
          ) : !blobUrl ? (
            <div class="alert-error">Attachment unavailable.</div>
          ) : isPdf ? (
            <iframe
              src={blobUrl}
              title={resolvedName}
              class="attachment-preview-frame"
            />
          ) : (
            <div class="attachment-preview-image-wrap">
              <img src={blobUrl} alt={resolvedName} class="attachment-preview-image" />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
