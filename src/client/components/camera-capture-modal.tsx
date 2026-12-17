import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { Camera, Check, Loader2, RefreshCw, RotateCcw, SwitchCamera, X } from "lucide-preact";
import { useBackLayer } from "../hooks/use-back-layer";
import {
  formatCameraErrorMessage,
  openCameraStreamWithFallback,
  stopMediaStream,
  type CameraDeviceOption,
  type CameraFacing,
} from "../utils/camera";

export function CameraCaptureModal({
  title = "Live Camera Capture",
  onCapture,
  onClose,
}: {
  title?: string;
  onCapture: (file: File) => Promise<void> | void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [facingMode, setFacingMode] = useState<CameraFacing>("environment");
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [devices, setDevices] = useState<CameraDeviceOption[]>([]);
  const [starting, setStarting] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [capturedFile, setCapturedFile] = useState<File | null>(null);

  const releaseStream = useCallback(() => {
    stopMediaStream(streamRef.current);
    streamRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const clearPreview = useCallback(() => {
    setPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setCapturedFile(null);
  }, []);

  useBackLayer({
    open: true,
    id: "camera-capture-modal",
    disabled: saving,
    stopMedia: () => {
      releaseStream();
      clearPreview();
    },
    onClose,
  });

  const startStream = useCallback(
    async (opts?: { deviceId?: string | null; facing?: CameraFacing }) => {
      setStarting(true);
      setError(null);
      releaseStream();
      try {
        const res = await openCameraStreamWithFallback({
          deviceId: opts?.deviceId ?? (selectedDeviceId || null),
          facingMode: opts?.facing ?? facingMode,
        });
        streamRef.current = res.stream;
        setDevices(res.devices);
        if (res.activeDeviceId) {
          setSelectedDeviceId(res.activeDeviceId);
        }
        const video = videoRef.current;
        if (video) {
          video.srcObject = res.stream;
          try {
            await video.play();
          } catch {
            // Autoplay with playsInline + muted handles stream start on WebKit/Chromium
          }
        }
      } catch (err) {
        releaseStream();
        setError(formatCameraErrorMessage(err));
      } finally {
        setStarting(false);
      }
    },
    [facingMode, selectedDeviceId, releaseStream],
  );

  useEffect(() => {
    void startStream({ facing: "environment", deviceId: null });
    return () => {
      releaseStream();
      clearPreview();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSnap = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      setError("Camera frame is not ready yet. Wait a moment and try snapping again.");
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      setError("Unable to read frame from camera.");
      return;
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          setError("Could not encode captured photo.");
          return;
        }
        const file = new File([blob], `camera-capture-${Date.now()}.jpg`, { type: "image/jpeg" });
        const url = URL.createObjectURL(blob);
        setCapturedFile(file);
        setPreviewUrl(url);
        releaseStream();
      },
      "image/jpeg",
      0.92,
    );
  };

  const handleRetake = () => {
    clearPreview();
    void startStream({ deviceId: selectedDeviceId || null, facing: facingMode });
  };

  const handleUsePhoto = async () => {
    if (!capturedFile || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onCapture(capturedFile);
      releaseStream();
      clearPreview();
      onClose();
    } catch (err) {
      setError((err as Error).message || "Failed to save captured photo.");
    } finally {
      setSaving(false);
    }
  };

  const handleFlipCamera = () => {
    const nextFacing: CameraFacing = facingMode === "environment" ? "user" : "environment";
    setFacingMode(nextFacing);
    if (devices.length > 1) {
      const idx = devices.findIndex((d) => d.id === selectedDeviceId);
      const nextDevice = devices[(idx + 1) % devices.length];
      setSelectedDeviceId(nextDevice.id);
      void startStream({ deviceId: nextDevice.id, facing: nextFacing });
      return;
    }
    setSelectedDeviceId("");
    void startStream({ deviceId: null, facing: nextFacing });
  };

  return (
    <div
      class="modal-overlay"
      onClick={() => {
        releaseStream();
        clearPreview();
        onClose();
      }}
    >
      <div class="modal camera-capture-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>
            <Camera size={18} style={{ verticalAlign: "-3px", marginRight: "8px" }} />
            {title}
          </h2>
          <button
            type="button"
            class="btn-icon"
            aria-label="Close camera"
            onClick={() => {
              releaseStream();
              clearPreview();
              onClose();
            }}
          >
            <X size={18} />
          </button>
        </div>

        <div class="modal-body camera-capture-body">
          {!previewUrl ? (
            <>
              <div class="camera-viewfinder-box">
                <video ref={videoRef} autoPlay playsInline muted class="camera-video-feed" />
                {starting && (
                  <div class="camera-overlay-state">
                    <Loader2 size={24} class="spin" />
                    <span>Starting camera…</span>
                  </div>
                )}
              </div>

              {error && (
                <div class="camera-error-box" role="alert">
                  <p>{error}</p>
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => void startStream({ deviceId: selectedDeviceId || null, facing: facingMode })}
                  >
                    <RefreshCw size={14} /> Retry Camera
                  </button>
                </div>
              )}

              <div class="camera-controls-bar">
                {devices.length > 1 && (
                  <select
                    class="camera-device-select"
                    aria-label="Select camera"
                    value={selectedDeviceId}
                    onChange={(e) => {
                      const nextId = (e.target as HTMLSelectElement).value;
                      setSelectedDeviceId(nextId);
                      void startStream({ deviceId: nextId, facing: facingMode });
                    }}
                  >
                    {devices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                )}

                <div class="camera-controls-actions">
                  {devices.length > 1 && (
                    <button type="button" class="btn btn-sm" onClick={handleFlipCamera} disabled={starting}>
                      <SwitchCamera size={15} />
                      <span>Switch</span>
                    </button>
                  )}
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={starting || Boolean(error)}
                    onClick={handleSnap}
                  >
                    <Camera size={16} />
                    <span>Snap Photo</span>
                  </button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div class="camera-viewfinder-box">
                <img src={previewUrl} alt="Captured preview" class="camera-video-feed" />
              </div>

              {error && (
                <div class="camera-error-box" role="alert">
                  <p>{error}</p>
                </div>
              )}

              <div class="camera-controls-bar">
                <button type="button" class="btn" onClick={handleRetake} disabled={saving}>
                  <RotateCcw size={15} />
                  <span>Retake</span>
                </button>
                <button type="button" class="btn btn-primary" onClick={() => void handleUsePhoto()} disabled={saving}>
                  {saving ? <Loader2 size={15} class="spin" /> : <Check size={15} />}
                  <span>{saving ? "Saving…" : "Use Photo"}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
