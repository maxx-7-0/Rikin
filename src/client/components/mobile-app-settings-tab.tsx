import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  Check,
  Copy,
  Download,
  FileArchive,
  QrCode,
  RefreshCw,
  Smartphone,
  Trash2,
  UploadCloud,
} from "lucide-preact";
import { api, getAuthToken } from "../api";
import type { MobileAppVersionInfo } from "../types";
import { ConfirmDeleteModal } from "./confirm-delete-modal";
import { InlineQrSvg } from "./inline-qr-svg";

export const MOBILE_APK_UPDATED_EVENT = "rikin:mobile-apk-updated";

function formatFileMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0.00 MB";
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

export function MobileAppSettingsTab({
  onBanner,
  onError,
}: {
  onBanner: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [info, setInfo] = useState<MobileAppVersionInfo | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [nativeVersion, setNativeVersion] = useState("1.0.0");
  const [minSupportedVersion, setMinSupportedVersion] = useState("1.0.0");
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number>(0);

  const [copiedDownloadUrl, setCopiedDownloadUrl] = useState(false);
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const broadcastUpdate = (nextInfo: MobileAppVersionInfo) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(MOBILE_APK_UPDATED_EVENT, { detail: nextInfo }));
    }
  };

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<MobileAppVersionInfo>("GET", "/api/settings/mobile");
      setInfo(res);
      if (res.nativeVersion) setNativeVersion(res.nativeVersion);
      if (res.minSupportedVersion) setMinSupportedVersion(res.minSupportedVersion);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const handleSelectFile = (file: File | null) => {
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (!file.name.toLowerCase().endsWith(".apk")) {
      onError("Please select an Android package ending in .apk.");
      return;
    }
    if (file.size > 150 * 1024 * 1024) {
      onError("Selected APK exceeds the 150 MB upload limit.");
      return;
    }
    setSelectedFile(file);
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const file = e.dataTransfer?.files?.[0] || null;
    handleSelectFile(file);
  };

  const handleUpload = (e: Event) => {
    e.preventDefault();
    if (!selectedFile || uploading) return;

    const cleanNative = nativeVersion.trim() || "1.0.0";
    const cleanMin = minSupportedVersion.trim() || "1.0.0";

    setUploading(true);
    setUploadProgress(0);

    const formData = new FormData();
    formData.append("apk", selectedFile);
    formData.append("nativeVersion", cleanNative);
    formData.append("minSupportedVersion", cleanMin);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/settings/mobile/apk", true);
    xhr.withCredentials = true;
    xhr.setRequestHeader("X-Requested-With", "Rikin");
    const token = getAuthToken();
    if (token) {
      xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        setUploadProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      setUploading(false);
      let parsed: Record<string, unknown> = {};
      try {
        parsed = xhr.responseText ? (JSON.parse(xhr.responseText) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        const updated = parsed as unknown as MobileAppVersionInfo;
        setInfo(updated);
        setSelectedFile(null);
        setUploadProgress(100);
        if (fileInputRef.current) fileInputRef.current.value = "";
        broadcastUpdate(updated);
        onBanner(`Android APK v${updated.nativeVersion || cleanNative} uploaded and published.`);
      } else {
        onError(typeof parsed.error === "string" ? parsed.error : `Upload failed (${xhr.status})`);
      }
    };

    xhr.onerror = () => {
      setUploading(false);
      onError("Network error while uploading Android APK.");
    };

    xhr.send(formData);
  };

  const handleCopyDownloadUrl = async () => {
    const origin = info?.publicOrigin || window.location.origin;
    const downloadUrl = `${origin.replace(/\/+$/, "")}${info?.downloadPath || "/api/mobile/app.apk"}`;
    try {
      await navigator.clipboard.writeText(downloadUrl);
      setCopiedDownloadUrl(true);
      setTimeout(() => setCopiedDownloadUrl(false), 2000);
      onBanner("Download URL copied to clipboard.");
    } catch {
      onError("Clipboard copy failed. You can copy the URL directly.");
    }
  };

  const handleConfirmRemove = async () => {
    setRemoving(true);
    try {
      const updated = await api<MobileAppVersionInfo & { ok: boolean }>("DELETE", "/api/settings/mobile/apk");
      setInfo(updated);
      setConfirmRemoveOpen(false);
      broadcastUpdate(updated);
      onBanner("Android APK removed from workspace storage.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setRemoving(false);
    }
  };

  const pairingOrigin = (info?.publicOrigin || (typeof window !== "undefined" ? window.location.origin : "")).replace(
    /\/+$/,
    "",
  );
  const downloadFullUrl = `${pairingOrigin}${info?.downloadPath || "/api/mobile/app.apk"}`;

  return (
    <div class="mobile-settings-stack">
      <div class="mobile-settings-grid">
        <section class="settings-card">
          <div class="settings-card-header">
            <div class="settings-card-title-row">
              <Smartphone size={18} />
              <div>
                <h2>Android APK Hosting</h2>
                <p class="text-muted">
                  Publish a workspace-signed Android field app APK for authenticated staff downloads and automatic
                  version updates.
                </p>
              </div>
            </div>
            <span class={`accounting-status-badge ${info?.apkAvailable ? "is-active" : "is-inactive"}`}>
              {info?.apkAvailable ? `Published · v${info.nativeVersion || "1.0.0"}` : "Not Provisioned"}
            </span>
          </div>

          {loading ? (
            <div class="loading-text">Loading mobile app configuration…</div>
          ) : (
            <div class="mobile-settings-body">
              {info?.apkAvailable && (
                <div class="mobile-active-card">
                  <div class="mobile-active-head">
                    <div class="mobile-active-file">
                      <FileArchive size={18} />
                      <div>
                        <strong>{info.originalFilename || "rikin-field.apk"}</strong>
                        <span class="text-muted">
                          {formatFileMb(info.fileSizeBytes)} · Native v{info.nativeVersion || "1.0.0"} (min v
                          {info.minSupportedVersion || "1.0.0"})
                        </span>
                      </div>
                    </div>
                    <span class="mobile-timestamp">Uploaded {formatTimestamp(info.updatedAt)}</span>
                  </div>
                  <div class="mobile-active-actions">
                    <a
                      href={info.downloadPath || "/api/mobile/app.apk"}
                      download="rikin-field.apk"
                      class="btn btn-sm"
                    >
                      <Download size={14} />
                      <span>Download APK</span>
                    </a>
                    <button type="button" class="btn btn-sm" onClick={() => void handleCopyDownloadUrl()}>
                      {copiedDownloadUrl ? <Check size={14} /> : <Copy size={14} />}
                      <span>{copiedDownloadUrl ? "Copied URL" : "Copy Download URL"}</span>
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm btn-danger"
                      onClick={() => setConfirmRemoveOpen(true)}
                    >
                      <Trash2 size={14} />
                      <span>Remove APK</span>
                    </button>
                  </div>
                </div>
              )}

              <form onSubmit={handleUpload} class="mobile-upload-form">
                <div
                  class={`mobile-dropzone ${isDragging ? "is-dragging" : ""} ${selectedFile ? "has-file" : ""}`}
                  role="button"
                  tabIndex={0}
                  aria-label="Upload APK Dropzone"
                  onClick={() => fileInputRef.current?.click()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsDragging(true);
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsDragging(false);
                  }}
                  onDrop={handleDrop}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".apk,application/vnd.android.package-archive"
                    class="mobile-file-input-hidden"
                    onChange={(e) => {
                      const f = (e.target as HTMLInputElement).files?.[0] || null;
                      handleSelectFile(f);
                    }}
                  />
                  <UploadCloud size={26} />
                  {selectedFile ? (
                    <div class="mobile-dropzone-copy">
                      <strong>{selectedFile.name}</strong>
                      <span>{formatFileMb(selectedFile.size)} selected · Click or drop to replace</span>
                    </div>
                  ) : (
                    <div class="mobile-dropzone-copy">
                      <strong>Drop your .apk file here or click to browse</strong>
                      <span>Supports signed Android APK archives up to 150 MB</span>
                    </div>
                  )}
                </div>

                {uploading && (
                  <div class="mobile-upload-progress" role="progressbar" aria-valuenow={uploadProgress} aria-valuemin={0} aria-valuemax={100}>
                    <div class="mobile-upload-progress-track">
                      <div class="mobile-upload-progress-fill" style={{ width: `${uploadProgress}%` }} />
                    </div>
                    <span class="mono-num">{uploadProgress}%</span>
                  </div>
                )}

                <div class="form-row">
                  <div class="form-group">
                    <label for="mobile-native-version">Native Version</label>
                    <input
                      id="mobile-native-version"
                      type="text"
                      value={nativeVersion}
                      placeholder="1.0.0"
                      onInput={(e) => setNativeVersion((e.target as HTMLInputElement).value)}
                      required
                    />
                  </div>
                  <div class="form-group">
                    <label for="mobile-min-version">Minimum Supported Version</label>
                    <input
                      id="mobile-min-version"
                      type="text"
                      value={minSupportedVersion}
                      placeholder="1.0.0"
                      onInput={(e) => setMinSupportedVersion((e.target as HTMLInputElement).value)}
                      required
                    />
                  </div>
                </div>

                <div class="mobile-upload-actions">
                  <button
                    type="submit"
                    class="btn btn-primary"
                    disabled={!selectedFile || uploading}
                  >
                    <UploadCloud size={15} />
                    <span>{uploading ? `Uploading (${uploadProgress}%)…` : "Upload & Publish APK"}</span>
                  </button>
                  <button
                    type="button"
                    class="btn"
                    disabled={loading || uploading}
                    onClick={() => void loadSettings()}
                  >
                    <RefreshCw size={15} />
                    <span>Refresh</span>
                  </button>
                </div>
              </form>
            </div>
          )}
        </section>

        <section class="settings-card mobile-pairing-card">
          <div class="settings-card-header">
            <div class="settings-card-title-row">
              <QrCode size={18} />
              <div>
                <h2>Workspace Pairing QR Code</h2>
                <p class="text-muted">
                  Technicians installing the universal APK scan this QR code during first launch to pair with this
                  workspace origin.
                </p>
              </div>
            </div>
          </div>

          <div class="mobile-pairing-body">
            <div class="mobile-qr-frame">
              <InlineQrSvg value={pairingOrigin} size={184} label={`Workspace pairing QR for ${pairingOrigin}`} />
            </div>
            <div class="mobile-pairing-meta">
              <span class="mobile-pairing-label">Resolved Workspace Origin</span>
              <code class="mobile-pairing-origin">{pairingOrigin}</code>
              {info?.apkAvailable && (
                <>
                  <span class="mobile-pairing-label">Authenticated APK Download URL</span>
                  <code class="mobile-pairing-origin">{downloadFullUrl}</code>
                </>
              )}
            </div>
          </div>
        </section>
      </div>

      {confirmRemoveOpen && (
        <ConfirmDeleteModal
          title="Remove Published Android APK"
          itemName={info?.originalFilename || "rikin-field.apk"}
          description="Removes the APK binary from persistent storage and hides staff download prompts until a new build is uploaded."
          confirmLabel="Remove APK"
          countdownSeconds={3}
          busy={removing}
          onConfirm={handleConfirmRemove}
          onCancel={() => !removing && setConfirmRemoveOpen(false)}
        />
      )}
    </div>
  );
}
