export interface CameraDeviceOption {
  id: string;
  label: string;
}

export type CameraFacing = "environment" | "user";

export function isCameraApiAvailable(): { ok: boolean; reason?: string } {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return { ok: false, reason: "Camera is only available in a browser environment." };
  }
  if (window.isSecureContext === false) {
    return {
      ok: false,
      reason: "Camera access requires an HTTPS (or localhost) connection.",
    };
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
    return {
      ok: false,
      reason: "Live camera capture is unavailable in this browser or embedded frame.",
    };
  }
  return { ok: true };
}

export function buildCameraConstraintCandidates(
  preferredDeviceId?: string | null,
  preferredFacing: CameraFacing = "environment",
): MediaStreamConstraints[] {
  const candidates: MediaStreamConstraints[] = [];
  if (preferredDeviceId && preferredDeviceId.trim()) {
    candidates.push({
      audio: false,
      video: { deviceId: { exact: preferredDeviceId.trim() }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
  }
  const alternateFacing: CameraFacing = preferredFacing === "environment" ? "user" : "environment";
  candidates.push({
    audio: false,
    video: { facingMode: { ideal: preferredFacing }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
  candidates.push({
    audio: false,
    video: { facingMode: { ideal: alternateFacing } },
  });
  candidates.push({
    audio: false,
    video: true,
  });
  return candidates;
}

export function pickPreferredCamera(
  cameras: CameraDeviceOption[],
  preferredFacing: CameraFacing = "environment",
): CameraDeviceOption | null {
  if (!Array.isArray(cameras) || cameras.length === 0) return null;
  const pattern =
    preferredFacing === "environment"
      ? /back|rear|environment|world|main/i
      : /front|user|facetime|integrated|webcam|selfie/i;
  return cameras.find((cam) => pattern.test(cam.label || "")) || cameras[0];
}

export function formatCameraErrorMessage(err: unknown): string {
  const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name || "") : "";
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";

  if (name === "NotAllowedError" || name === "PermissionDeniedError" || /permission|denied|not allowed/i.test(msg)) {
    return "Camera permission was blocked. Allow camera access in your browser site settings (or parent frame), then try again.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || /not found|no camera/i.test(msg)) {
    return "No camera hardware was detected on this device. You can still choose or upload an image file.";
  }
  if (name === "NotReadableError" || name === "TrackStartError" || /in use|not readable|could not start/i.test(msg)) {
    return "Camera is currently in use by another application or tab. Close the other camera stream and retry.";
  }
  if (name === "OverconstrainedError" || name === "ConstraintNotSatisfiedError") {
    return "Selected camera mode is unsupported on this device. Switch cameras or retry.";
  }
  if (name === "SecurityError") {
    return "Camera access was blocked by security policy or an insecure (non-HTTPS) origin.";
  }
  return msg
    ? `Unable to start camera (${msg}).`
    : "Unable to start camera in this browser.";
}

export function stopMediaStream(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore individual track stop errors
      }
    }
  } catch {
    // Ignore stream cleanup errors
  }
}

export async function listVideoInputDevices(): Promise<CameraDeviceOption[]> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const videos = devices.filter((d) => d.kind === "videoinput" && d.deviceId);
    return videos.map((d, idx) => ({
      id: d.deviceId,
      label: d.label?.trim() || `Camera ${idx + 1}`,
    }));
  } catch {
    return [];
  }
}

export async function openCameraStreamWithFallback(opts?: {
  deviceId?: string | null;
  facingMode?: CameraFacing;
}): Promise<{ stream: MediaStream; devices: CameraDeviceOption[]; activeDeviceId: string | null }> {
  const check = isCameraApiAvailable();
  if (!check.ok) {
    throw new Error(check.reason || "Camera unavailable.");
  }

  const candidates = buildCameraConstraintCandidates(opts?.deviceId, opts?.facingMode || "environment");
  let lastErr: unknown = null;

  for (const constraints of candidates) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const trackSettings = stream.getVideoTracks()[0]?.getSettings?.();
      const activeDeviceId = trackSettings?.deviceId || null;
      const devices = await listVideoInputDevices();
      return { stream, devices, activeDeviceId };
    } catch (err) {
      lastErr = err;
      const errName = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name || "") : "";
      if (errName === "NotAllowedError" || errName === "PermissionDeniedError" || errName === "SecurityError") {
        throw err;
      }
    }
  }

  throw lastErr || new Error("Unable to access camera");
}
