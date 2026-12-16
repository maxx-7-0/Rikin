import { useState } from "preact/hooks";
import { ArrowDownCircle, Smartphone, X } from "lucide-preact";
import { compareSemver, parseRikinNativeAndroidVersion } from "../../shared/mobile-version";
import type { MobileAppVersionInfo } from "../types";

export function NativeUpdateBanner({
  versionInfo,
}: {
  versionInfo: MobileAppVersionInfo | null;
}) {
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);

  if (!versionInfo?.apkAvailable || !versionInfo.nativeVersion) {
    return null;
  }

  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const installedVersion = parseRikinNativeAndroidVersion(ua);
  if (!installedVersion) {
    return null;
  }

  const serverVersion = versionInfo.nativeVersion;
  if (compareSemver(serverVersion, installedVersion) <= 0) {
    return null;
  }

  if (dismissedVersion === serverVersion) {
    return null;
  }

  const mustUpdate =
    Boolean(versionInfo.minSupportedVersion) &&
    compareSemver(installedVersion, versionInfo.minSupportedVersion) < 0;

  return (
    <div class={`native-update-banner ${mustUpdate ? "is-required" : ""}`} role="status">
      <div class="native-update-copy">
        <Smartphone size={16} />
        <span>
          <strong>Android App Update Available (v{serverVersion})</strong> — You are running v{installedVersion}.
          {mustUpdate ? " Please update to maintain full compatibility." : ""}
        </span>
      </div>
      <div class="native-update-actions">
        <a
          href={versionInfo.downloadPath || "/api/mobile/app.apk"}
          download="rikin-field.apk"
          class="btn btn-sm btn-primary"
        >
          <ArrowDownCircle size={14} />
          <span>Update App</span>
        </a>
        <button
          type="button"
          class="btn-icon"
          aria-label="Dismiss Android app update notice"
          onClick={() => setDismissedVersion(serverVersion)}
        >
          <X size={16} />
        </button>
      </div>
    </div>
  );
}
