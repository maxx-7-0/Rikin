import { useContext, useRef, useState } from "preact/hooks";
import { Camera, CloudOff, FolderOpen, Loader2, Smartphone, Trash2, Video, X } from "lucide-preact";
import type { JobPhoto, PhotoCategory } from "../types";
import { AppContext } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import { compressImageFile, readOriginalImageFile } from "../utils/image-compress";
import { CameraCaptureModal } from "./camera-capture-modal";

const CATEGORY_OPTIONS: Array<{ value: PhotoCategory; label: string }> = [
  { value: "before", label: "Before" },
  { value: "after", label: "After" },
  { value: "data_plate", label: "Data Plate" },
  { value: "damage", label: "Damage" },
];

const CATEGORY_LABEL: Record<PhotoCategory, string> = {
  before: "Before",
  after: "After",
  data_plate: "Data Plate",
  damage: "Damage",
};

export function PhotoCapturePanel({
  photos,
  onUpload,
  onDelete,
  defaultCategory = "before",
  compact = false,
}: {
  photos: JobPhoto[];
  onUpload: (payload: {
    data_url: string;
    blob?: Blob;
    mime_type?: string;
    category: PhotoCategory;
    caption?: string;
    width?: number;
    height?: number;
  }) => Promise<void>;
  onDelete?: (photoId: string) => Promise<void>;
  defaultCategory?: PhotoCategory;
  compact?: boolean;
}) {
  const [category, setCategory] = useState<PhotoCategory>(defaultCategory);
  const [caption, setCaption] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewPhoto, setPreviewPhoto] = useState<JobPhoto | null>(null);
  const [liveCameraOpen, setLiveCameraOpen] = useState(false);
  const nativeCameraInputRef = useRef<HTMLInputElement>(null);
  const filePickerInputRef = useRef<HTMLInputElement>(null);

  const appCtx = useContext(AppContext);
  const compressPhotos = appCtx?.workspace?.field_photo_compression_enabled !== false;

  useBackLayer({
    open: Boolean(previewPhoto),
    id: "photo-lightbox",
    onClose: () => setPreviewPhoto(null),
  });

  const processAndUploadFile = async (file: File) => {
    setBusy(true);
    setError(null);
    try {
      const processed = compressPhotos ? await compressImageFile(file) : await readOriginalImageFile(file);
      await onUpload({
        data_url: processed.dataUrl,
        blob: processed.blob,
        mime_type: processed.mimeType,
        category,
        caption: caption.trim(),
        width: processed.width,
        height: processed.height,
      });
      setCaption("");
    } catch (err) {
      const message = (err as Error).message || "Could not process photo";
      setError(message);
      throw err;
    } finally {
      setBusy(false);
    }
  };

  const handleInputChange = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      await processAndUploadFile(file);
    } catch {
      // Error state already surfaced via setError
    }
  };

  return (
    <div class="photo-capture-panel">
      <div class={`photo-capture-controls${compact ? " is-compact" : ""}`}>
        <div class="photo-category-group" role="group" aria-label="Photo category">
          {CATEGORY_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              class={`btn btn-sm${category === opt.value ? " btn-primary" : ""}`}
              onClick={() => setCategory(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div class="photo-capture-row">
          <input
            type="text"
            value={caption}
            onInput={(e) => setCaption((e.target as HTMLInputElement).value)}
            placeholder="Optional photo caption..."
            maxLength={250}
          />
          <input
            ref={nativeCameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            class="sr-only"
            onChange={handleInputChange}
          />
          <input
            ref={filePickerInputRef}
            type="file"
            accept="image/*"
            class="sr-only"
            onChange={handleInputChange}
          />
          <div class="photo-capture-btns">
            <button
              type="button"
              class="btn btn-primary photo-snap-btn"
              disabled={busy}
              onClick={() => setLiveCameraOpen(true)}
              title="Open live camera viewfinder"
            >
              {busy ? <Loader2 size={16} class="spin" /> : <Video size={16} />}
              <span>{busy ? "Uploading..." : "Live Camera"}</span>
            </button>
            <button
              type="button"
              class="btn photo-snap-btn"
              disabled={busy}
              onClick={() => nativeCameraInputRef.current?.click()}
              title="Open native device camera app"
            >
              <Smartphone size={15} />
              <span>Device Camera</span>
            </button>
            <button
              type="button"
              class="btn photo-snap-btn"
              disabled={busy}
              onClick={() => filePickerInputRef.current?.click()}
              title="Upload an existing image from device storage or gallery"
            >
              <FolderOpen size={15} />
              <span>Upload File</span>
            </button>
          </div>
        </div>
        {error && <p class="equipment-error" role="alert">{error}</p>}
      </div>

      {photos.length === 0 ? (
        <div class="text-muted photo-empty">
          No photos attached yet. Capture live via webcam/phone camera or upload an image file{" "}
          {compressPhotos ? "(auto-compressed to 1600px)" : "(full resolution)"}.
        </div>
      ) : (
        <div class="photo-grid">
          {photos.map((photo) => (
            <div key={photo.id} class="photo-card">
              <button
                type="button"
                class="photo-thumb-btn"
                onClick={() => setPreviewPhoto(photo)}
                title="View full photo"
              >
                <img src={photo.url} alt={photo.caption || CATEGORY_LABEL[photo.category]} loading="lazy" />
              </button>
              <div class="photo-card-footer">
                <div class="photo-card-meta">
                  <span class={`photo-cat-tag cat-${photo.category}`}>{CATEGORY_LABEL[photo.category]}</span>
                  {photo.pending && (
                    <span class="photo-pending-tag" title="Queued offline — syncs automatically when connected">
                      <CloudOff size={11} /> Queued
                    </span>
                  )}
                </div>
                {onDelete && !photo.pending && (
                  <button
                    type="button"
                    class="btn-icon"
                    aria-label="Delete photo"
                    onClick={() => void onDelete(photo.id)}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
              {photo.caption && <div class="photo-card-caption">{photo.caption}</div>}
            </div>
          ))}
        </div>
      )}

      {liveCameraOpen && (
        <CameraCaptureModal
          title={`Capture ${CATEGORY_LABEL[category]} Photo`}
          onCapture={processAndUploadFile}
          onClose={() => setLiveCameraOpen(false)}
        />
      )}

      {previewPhoto && (
        <div class="modal-overlay" onClick={() => setPreviewPhoto(null)}>
          <div class="modal photo-lightbox" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>
                <Camera size={16} style={{ verticalAlign: "-2px", marginRight: "6px" }} />
                {CATEGORY_LABEL[previewPhoto.category]} Photo
              </h2>
              <button type="button" class="btn-icon" aria-label="Close preview" onClick={() => setPreviewPhoto(null)}>
                <X size={18} />
              </button>
            </div>
            <img src={previewPhoto.url} alt={previewPhoto.caption || "Job photo"} class="photo-lightbox-img" />
            <div class="photo-lightbox-meta">
              <span>{previewPhoto.caption || "No caption"}</span>
              {previewPhoto.width > 0 && (
                <span class="text-muted tabular-nums">
                  {previewPhoto.width}×{previewPhoto.height}
                  {previewPhoto.size_bytes > 0 ? ` · ${Math.round(previewPhoto.size_bytes / 1024)} KB` : ""}
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
