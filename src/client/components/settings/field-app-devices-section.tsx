import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  AlertTriangle,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileArchive,
  MapPin,
  MessageSquarePlus,
  QrCode,
  RefreshCw,
  Save,
  Smartphone,
  Trash2,
  UploadCloud,
} from "lucide-preact";
import { api, getAuthToken } from "../../api";
import type { FieldGpsTrackingMode, MobileAppVersionInfo, QuickNotePreset, WorkspaceSettings } from "../../types";
import { ConfirmDeleteModal } from "../confirm-delete-modal";
import { InlineQrSvg } from "../inline-qr-svg";
import { MOBILE_APK_UPDATED_EVENT } from "../mobile-app-settings-tab";

const GPS_MODE_OPTIONS: Array<{
  value: FieldGpsTrackingMode;
  title: string;
  desc: string;
}> = [
  {
    value: "always_on",
    title: "Always On",
    desc: "Continuous location reporting while signed into Rikin Field.",
  },
  {
    value: "clocked_in_only",
    title: "Clocked-In Only (Default)",
    desc: "Tracks while technician is clocked in or actively working a shift.",
  },
  {
    value: "en_route_only",
    title: "En Route Only",
    desc: "Reports GPS only while a ticket is marked En Route (On My Way).",
  },
  {
    value: "off",
    title: "Off",
    desc: "Disables live technician GPS location reporting workspace-wide.",
  },
];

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

export function FieldAppDevicesSection({
  isSystemAdmin,
  workspace,
  onWorkspaceUpdated,
  onSavedBanner,
  onError,
}: {
  isSystemAdmin: boolean;
  workspace?: WorkspaceSettings;
  onWorkspaceUpdated?: () => Promise<void> | void;
  onSavedBanner: (msg: string | null) => void;
  onError: (msg: string) => void;
}) {
  // Quick-Note Presets state
  const [presets, setPresets] = useState<QuickNotePreset[]>([]);
  const [loadingPresets, setLoadingPresets] = useState(true);
  const [newLabel, setNewLabel] = useState("");
  const [newContent, setNewContent] = useState("");
  const [addingPreset, setAddingPreset] = useState(false);
  const [pendingDeletePreset, setPendingDeletePreset] = useState<QuickNotePreset | null>(null);
  const [deletingPreset, setDeletingPreset] = useState(false);

  // Field App Policy state (Photo Compression + GPS Tracking Mode)
  const [photoCompression, setPhotoCompression] = useState<boolean>(
    workspace?.field_photo_compression_enabled !== false,
  );
  const [gpsTrackingMode, setGpsTrackingMode] = useState<FieldGpsTrackingMode>(
    workspace?.field_gps_tracking_mode || "clocked_in_only",
  );
  const [savingPolicy, setSavingPolicy] = useState(false);

  // Mobile App / Pairing QR + Self-Hosted APK Distribution state
  const [loadingMobile, setLoadingMobile] = useState(isSystemAdmin);
  const [info, setInfo] = useState<MobileAppVersionInfo | null>(null);
  const [apkAccordionOpen, setApkAccordionOpen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [nativeVersion, setNativeVersion] = useState("1.0.0");
  const [minSupportedVersion, setMinSupportedVersion] = useState("1.0.0");
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [copiedPairingLink, setCopiedPairingLink] = useState(false);
  const [copiedDownloadUrl, setCopiedDownloadUrl] = useState(false);
  const [confirmRemoveApk, setConfirmRemoveApk] = useState(false);
  const [removingApk, setRemovingApk] = useState(false);

  useEffect(() => {
    setPhotoCompression(workspace?.field_photo_compression_enabled !== false);
    setGpsTrackingMode(workspace?.field_gps_tracking_mode || "clocked_in_only");
  }, [workspace?.field_photo_compression_enabled, workspace?.field_gps_tracking_mode]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const broadcastUpdate = (nextInfo: MobileAppVersionInfo) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(MOBILE_APK_UPDATED_EVENT, { detail: nextInfo }));
    }
  };

  const loadPresets = useCallback(async () => {
    setLoadingPresets(true);
    try {
      const notesRes = await api<{ presets: QuickNotePreset[] }>("GET", "/api/quick-notes");
      setPresets(notesRes.presets || []);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoadingPresets(false);
    }
  }, [onError]);

  const loadMobileSettings = useCallback(async () => {
    if (!isSystemAdmin) {
      setLoadingMobile(false);
      return;
    }
    setLoadingMobile(true);
    try {
      const res = await api<MobileAppVersionInfo>("GET", "/api/settings/mobile");
      setInfo(res);
      if (res.nativeVersion) setNativeVersion(res.nativeVersion);
      if (res.minSupportedVersion) setMinSupportedVersion(res.minSupportedVersion);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoadingMobile(false);
    }
  }, [isSystemAdmin, onError]);

  useEffect(() => {
    void loadPresets();
    void loadMobileSettings();
  }, [loadPresets, loadMobileSettings]);

  const handleAddPreset = async (e: Event) => {
    e.preventDefault();
    if (!newLabel.trim() || !newContent.trim() || addingPreset) return;
    setAddingPreset(true);
    try {
      const created = await api<QuickNotePreset>("POST", "/api/quick-notes", {
        label: newLabel.trim(),
        content: newContent.trim(),
      });
      setPresets((prev) => [...prev, created]);
      setNewLabel("");
      setNewContent("");
      onSavedBanner("Added field quick-note preset.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setAddingPreset(false);
    }
  };

  const handleConfirmDeletePreset = async () => {
    if (!pendingDeletePreset) return;
    setDeletingPreset(true);
    try {
      await api("DELETE", `/api/quick-notes/${pendingDeletePreset.id}`);
      setPresets((prev) => prev.filter((p) => p.id !== pendingDeletePreset.id));
      setPendingDeletePreset(null);
      onSavedBanner("Removed field quick-note preset.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setDeletingPreset(false);
    }
  };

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

  const handleUploadApk = (e: Event) => {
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
        onSavedBanner(`Android APK v${updated.nativeVersion || cleanNative} uploaded and published.`);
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
      onSavedBanner("Download URL copied to clipboard.");
    } catch {
      onError("Clipboard copy failed. You can copy the URL directly.");
    }
  };

  const handleConfirmRemoveApk = async () => {
    setRemovingApk(true);
    try {
      const updated = await api<MobileAppVersionInfo & { ok: boolean }>("DELETE", "/api/settings/mobile/apk");
      setInfo(updated);
      setConfirmRemoveApk(false);
      broadcastUpdate(updated);
      onSavedBanner("Android APK removed from workspace storage.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setRemovingApk(false);
    }
  };

  const handleCopyPairingLink = async () => {
    try {
      await navigator.clipboard.writeText(pairingOrigin);
      setCopiedPairingLink(true);
      setTimeout(() => setCopiedPairingLink(false), 2000);
      onSavedBanner("Workspace pairing link copied to clipboard.");
    } catch {
      onError("Clipboard copy failed. You can copy the pairing origin directly.");
    }
  };

  const handleSaveFieldPolicies = async (e: Event) => {
    e.preventDefault();
    if (savingPolicy) return;
    setSavingPolicy(true);
    try {
      await api("PUT", "/api/settings/workspace", {
        field_photo_compression_enabled: photoCompression,
        field_gps_tracking_mode: gpsTrackingMode,
      });
      await onWorkspaceUpdated?.();
      onSavedBanner("Field App photo compression and GPS tracking policies saved.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingPolicy(false);
    }
  };

  const pairingOrigin = (info?.publicOrigin || (typeof window !== "undefined" ? window.location.origin : "")).replace(
    /\/+$/,
    "",
  );
  const downloadFullUrl = `${pairingOrigin}${info?.downloadPath || "/api/mobile/app.apk"}`;
  const policyDirty =
    photoCompression !== (workspace?.field_photo_compression_enabled !== false) ||
    gpsTrackingMode !== (workspace?.field_gps_tracking_mode || "clocked_in_only");

  return (
    <div class="settings-grid">
      {/* Top Prominent Card: Workspace Pairing QR Code & Resolved Origin */}
      <section class="settings-card settings-card-full mobile-pairing-card">
        <div class="settings-card-head">
          <QrCode size={18} />
          <div>
            <h2>Workspace Pairing QR Code</h2>
            <p class="text-muted">
              Technicians installing the Rikin Field mobile app scan this QR code during first launch to pair immediately with this workspace.
            </p>
          </div>
        </div>

        <div class="mobile-pairing-body mobile-pairing-horizontal">
          <div class="mobile-qr-frame">
            <InlineQrSvg value={pairingOrigin} size={172} label={`Workspace pairing QR for ${pairingOrigin}`} />
          </div>
          <div class="mobile-pairing-meta">
            <span class="mobile-pairing-label">Resolved Workspace Origin</span>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" }}>
              <code class="mobile-pairing-origin">{pairingOrigin}</code>
              <button type="button" class="btn btn-sm" onClick={() => void handleCopyPairingLink()}>
                {copiedPairingLink ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedPairingLink ? "Copied Link" : "Copy Pairing Link"}</span>
              </button>
            </div>
            {info?.apkAvailable && (
              <>
                <span class="mobile-pairing-label" style={{ marginTop: "6px" }}>
                  Authenticated APK Download URL
                </span>
                <code class="mobile-pairing-origin">{downloadFullUrl}</code>
              </>
            )}
          </div>
        </div>
      </section>

      {/* Field App Policies: Photo Compression & GPS Tracking Mode */}
      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <MapPin size={18} />
          <div>
            <h2>Field App Policies</h2>
            <p class="text-muted">
              Control mobile photo upload sizing and live technician GPS reporting behavior across Rikin Field devices.
            </p>
          </div>
        </div>

        <form class="form" onSubmit={(e) => void handleSaveFieldPolicies(e)}>
          <label class="settings-toggle-row">
            <input
              type="checkbox"
              checked={photoCompression}
              onChange={(e) => setPhotoCompression((e.target as HTMLInputElement).checked)}
            />
            <div>
              <strong style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <Camera size={14} />
                Field Photo Compression (1600px max)
              </strong>
              <span class="text-muted">
                Default ON. Resizes camera and gallery uploads to 1600px on the longest edge to save technician cellular data and server disk storage.
              </span>
            </div>
          </label>

          <div class="form-group" style={{ marginTop: "8px" }}>
            <label>GPS Tracking Mode</label>
            <div class="settings-mode-selector" role="radiogroup" aria-label="GPS Tracking Mode">
              {GPS_MODE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={gpsTrackingMode === opt.value}
                  class={`settings-mode-option${gpsTrackingMode === opt.value ? " is-active" : ""}`}
                  onClick={() => setGpsTrackingMode(opt.value)}
                >
                  <strong>{opt.title}</strong>
                  <span>{opt.desc}</span>
                </button>
              ))}
            </div>
          </div>

          {gpsTrackingMode === "always_on" && (
            <div class="settings-inline-notice is-warn" role="status">
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: "2px" }} />
              <div>
                <strong>Background Location Compliance Notice:</strong> Continuous tracking requires Android{" "}
                <em>"Allow all the time"</em> location permission. Rikin Field automatically displays a one-time
                prominent disclosure banner requesting technician consent before continuous tracking begins (required
                for Google Play review compliance).
              </div>
            </div>
          )}

          <div style={{ display: "flex", alignItems: "center", gap: "10px", marginTop: "4px" }}>
            <button type="submit" class="btn btn-primary" disabled={savingPolicy || !policyDirty}>
              <Save size={15} />
              <span>{savingPolicy ? "Saving…" : "Save Field Policies"}</span>
            </button>
            {!policyDirty && (
              <span class="text-muted" style={{ fontSize: "12px" }}>
                All field policies saved.
              </span>
            )}
          </div>
        </form>
      </section>

      {/* Field Quick-Note Presets */}
      <section class="settings-card settings-card-full">
        <div class="settings-card-head">
          <MessageSquarePlus size={18} />
          <div>
            <h2>Field Quick-Note Presets</h2>
            <p class="text-muted">One-tap diagnostic chips shown in the Field HUD and Job Detail notes.</p>
          </div>
        </div>

        <form class="settings-preset-form" onSubmit={(e) => void handleAddPreset(e)}>
          <input
            type="text"
            placeholder="Chip label (e.g. Coil cleaned)"
            value={newLabel}
            onInput={(e) => setNewLabel((e.target as HTMLInputElement).value)}
            maxLength={60}
          />
          <input
            type="text"
            placeholder="Full note inserted on tap..."
            value={newContent}
            onInput={(e) => setNewContent((e.target as HTMLInputElement).value)}
            maxLength={500}
          />
          <button
            type="submit"
            class="btn btn-sm btn-primary"
            disabled={addingPreset || !newLabel.trim() || !newContent.trim()}
          >
            Add Chip
          </button>
        </form>

        {loadingPresets ? (
          <div class="text-muted" style={{ fontSize: "13px" }}>Loading quick-note presets...</div>
        ) : presets.length === 0 ? (
          <div class="text-muted" style={{ fontSize: "13px" }}>No quick-note presets yet. Add your first chip above.</div>
        ) : (
          <div class="settings-preset-list">
            {presets.map((preset) => (
              <div key={preset.id} class="settings-preset-row">
                <div>
                  <strong>{preset.label}</strong>
                  <div class="text-muted">{preset.content}</div>
                </div>
                <button
                  type="button"
                  class="btn-icon danger"
                  aria-label={`Delete ${preset.label}`}
                  onClick={() => setPendingDeletePreset(preset)}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Collapsible Accordion: Advanced Self-Hosted APK Distribution */}
      {isSystemAdmin && (
        <section class="settings-card settings-card-full settings-accordion-card">
          <button
            type="button"
            class="settings-accordion-trigger"
            aria-expanded={apkAccordionOpen}
            onClick={() => setApkAccordionOpen((open) => !open)}
          >
            <div class="settings-accordion-title">
              {apkAccordionOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              <Smartphone size={17} />
              <div>
                <strong>Advanced: Self-Hosted APK Distribution</strong>
                <span class="text-muted">
                  Host a workspace-signed Android APK for staff downloads and in-app version updates.
                </span>
              </div>
            </div>
            <span class={`accounting-status-badge ${info?.apkAvailable ? "is-active" : "is-inactive"}`}>
              {info?.apkAvailable ? `Published · v${info.nativeVersion || "1.0.0"}` : "Not Provisioned"}
            </span>
          </button>

          {apkAccordionOpen && (
            <div class="settings-accordion-body">
              {loadingMobile ? (
                <div class="loading-text" style={{ height: "auto", padding: "18px 0" }}>
                  Loading mobile app configuration…
                </div>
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
                          onClick={() => setConfirmRemoveApk(true)}
                        >
                          <Trash2 size={14} />
                          <span>Remove APK</span>
                        </button>
                      </div>
                    </div>
                  )}

                  <form onSubmit={handleUploadApk} class="mobile-upload-form">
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
                      <div
                        class="mobile-upload-progress"
                        role="progressbar"
                        aria-valuenow={uploadProgress}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div class="mobile-upload-progress-track">
                          <div class="mobile-upload-progress-fill" style={{ width: `${uploadProgress}%` }} />
                        </div>
                        <span class="mono-num">{uploadProgress}%</span>
                      </div>
                    )}

                    <div class="form-row">
                      <div class="form-group">
                        <label htmlFor="mobile-native-version">Native Version</label>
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
                        <label htmlFor="mobile-min-version">Minimum Supported Version</label>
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
                        disabled={loadingMobile || uploading}
                        onClick={() => void loadMobileSettings()}
                      >
                        <RefreshCw size={15} />
                        <span>Refresh</span>
                      </button>
                    </div>
                  </form>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {pendingDeletePreset && (
        <ConfirmDeleteModal
          title="Remove Quick-Note Preset"
          itemName={pendingDeletePreset.label}
          description="Technicians will no longer see this one-tap quick-note chip in the Field HUD or Job Detail."
          confirmLabel="Remove"
          countdownSeconds={3}
          busy={deletingPreset}
          onConfirm={handleConfirmDeletePreset}
          onCancel={() => !deletingPreset && setPendingDeletePreset(null)}
        />
      )}

      {confirmRemoveApk && (
        <ConfirmDeleteModal
          title="Remove Published Android APK"
          itemName={info?.originalFilename || "rikin-field.apk"}
          description="Removes the APK binary from persistent storage and hides staff download prompts until a new build is uploaded."
          confirmLabel="Remove APK"
          countdownSeconds={3}
          busy={removingApk}
          onConfirm={handleConfirmRemoveApk}
          onCancel={() => !removingApk && setConfirmRemoveApk(false)}
        />
      )}
    </div>
  );
}
