import { Download, Info, Smartphone, X } from "lucide-preact";
import type { MobileAppVersionInfo } from "../types";
import { useBackLayer } from "../hooks/use-back-layer";
import { InlineQrSvg } from "./inline-qr-svg";

function formatFileMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AndroidAppModal({
  versionInfo,
  onClose,
}: {
  versionInfo: MobileAppVersionInfo;
  onClose: () => void;
}) {
  useBackLayer({
    open: true,
    id: "android-app-modal",
    onClose,
  });

  const publicOrigin = (
    versionInfo.publicOrigin || (typeof window !== "undefined" ? window.location.origin : "")
  ).replace(/\/+$/, "");
  const downloadPath = versionInfo.downloadPath || "/api/mobile/app.apk";
  const downloadUrl = `${publicOrigin}${downloadPath}`;
  const sizeLabel = formatFileMb(versionInfo.fileSizeBytes);

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal android-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>
            <Smartphone size={18} style={{ verticalAlign: "-3px", marginRight: "8px" }} />
            Get Android App
          </h2>
          <button type="button" class="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div class="modal-body android-modal-body">
          <div class="android-modal-summary">
            <div>
              <strong>Rikin Field Android App</strong>
              <div class="text-muted">
                Version {versionInfo.nativeVersion || "1.0.0"}
                {sizeLabel ? ` · ${sizeLabel}` : ""}
              </div>
            </div>
            <a href={downloadPath} download="rikin-field.apk" class="btn btn-primary">
              <Download size={15} />
              <span>Download Android APK</span>
            </a>
          </div>

          <div class="android-modal-qr-box">
            <div class="mobile-qr-frame">
              <InlineQrSvg
                value={downloadUrl}
                size={184}
                label={`QR code to download Android APK from ${downloadUrl}`}
              />
            </div>
            <div class="android-modal-qr-copy">
              <strong>Scan from your Android camera</strong>
              <span class="text-muted">
                Open your phone camera and scan this QR code to download the APK directly onto your device.
              </span>
              <code class="mobile-pairing-origin">{downloadUrl}</code>
            </div>
          </div>

          <div class="android-sideload-note" role="note">
            <Info size={16} />
            <div>
              <strong>Quick Install Guide:</strong> Open the downloaded <code>rikin-field.apk</code> notification and{" "}
              <strong>Allow Install Unknown Apps for your browser when prompted</strong>. Sign in using your Rikin
              account credentials.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
