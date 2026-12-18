import { createContext } from "preact";
import { useCallback, useContext, useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";

export type TechLocationStatus =
  | "idle"
  | "requesting"
  | "active"
  | "denied"
  | "unavailable"
  | "offline";

export interface TechLocationTrackerState {
  trackedTechnicianId: string | null;
  status: TechLocationStatus;
  accuracyMeters: number | null;
  lastSentAt: string | null;
  errorMessage: string | null;
  retry: () => void;
}

export const TechLocationContext = createContext<TechLocationTrackerState | null>(null);

export function useSharedTechLocation(): TechLocationTrackerState | null {
  return useContext(TechLocationContext);
}

interface BufferedFix {
  technician_id: string;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  heading: number | null;
  speed_mps: number | null;
  captured_at: string;
}

const MIN_SEND_INTERVAL_MS = 10_000;
const MIN_DISTANCE_METERS = 20;

function haversineMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function useTechLocationTracker({
  enabled,
  technicianId,
  isOnline,
}: {
  enabled: boolean;
  technicianId: string | null;
  isOnline: boolean;
}): TechLocationTrackerState {
  const [status, setStatus] = useState<TechLocationStatus>("idle");
  const [accuracyMeters, setAccuracyMeters] = useState<number | null>(null);
  const [lastSentAt, setLastSentAt] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);

  const lastSentFixRef = useRef<{ lat: number; lng: number; sentAtMs: number } | null>(null);
  const pendingOfflineFixRef = useRef<BufferedFix | null>(null);
  const inFlightRef = useRef(false);

  const flushFix = useCallback(async (fix: BufferedFix, force = false) => {
    if (!navigator.onLine) {
      pendingOfflineFixRef.current = fix;
      setStatus("offline");
      return;
    }

    const nowMs = Date.now();
    const prev = lastSentFixRef.current;
    if (!force && prev) {
      const elapsed = nowMs - prev.sentAtMs;
      const moved = haversineMeters({ lat: prev.lat, lng: prev.lng }, { lat: fix.lat, lng: fix.lng });
      if (elapsed < MIN_SEND_INTERVAL_MS && moved < MIN_DISTANCE_METERS) {
        setStatus("active");
        return;
      }
    }

    if (inFlightRef.current) {
      pendingOfflineFixRef.current = fix;
      return;
    }

    inFlightRef.current = true;
    try {
      const res = await api<{ ok: boolean; updated_at: string }>("POST", "/api/technicians/location", fix);
      lastSentFixRef.current = { lat: fix.lat, lng: fix.lng, sentAtMs: Date.now() };
      pendingOfflineFixRef.current = null;
      setLastSentAt(res.updated_at || fix.captured_at);
      setErrorMessage(null);
      setStatus("active");
    } catch (err) {
      const msg = (err as Error).message || "Unable to report GPS location";
      if (!navigator.onLine) {
        pendingOfflineFixRef.current = fix;
        setStatus("offline");
      } else {
        setErrorMessage(msg);
      }
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!enabled || !technicianId) {
      setStatus("idle");
      setErrorMessage(null);
      return;
    }
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      setStatus("unavailable");
      setErrorMessage("Location services are unavailable on this device or browser.");
      return;
    }

    setStatus(isOnline ? "requesting" : "offline");
    setErrorMessage(null);

    let permissionStatus: PermissionStatus | null = null;
    if (navigator.permissions?.query) {
      navigator.permissions
        .query({ name: "geolocation" })
        .then((perm) => {
          permissionStatus = perm;
          if (perm.state === "denied") {
            setStatus("denied");
            setErrorMessage("Location permission is off. Enable Location access in your phone or browser settings.");
          }
          perm.onchange = () => {
            if (perm.state === "granted") {
              setRetrySeq((n) => n + 1);
            } else if (perm.state === "denied") {
              setStatus("denied");
              setErrorMessage("Location permission is off. Enable Location access in your phone or browser settings.");
            }
          };
        })
        .catch(() => {
          // Browsers without Permissions API geolocation support fall back cleanly to watchPosition
        });
    }

    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude, longitude, accuracy, heading, speed } = pos.coords;
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;

        const cleanAccuracy = typeof accuracy === "number" && Number.isFinite(accuracy) ? Math.round(accuracy) : null;
        const cleanHeading =
          typeof heading === "number" && Number.isFinite(heading) && heading >= 0 && heading <= 360
            ? heading
            : null;
        const cleanSpeed =
          typeof speed === "number" && Number.isFinite(speed) && speed >= 0 ? speed : null;

        setAccuracyMeters(cleanAccuracy);

        const fix: BufferedFix = {
          technician_id: technicianId,
          lat: latitude,
          lng: longitude,
          accuracy_m: cleanAccuracy,
          heading: cleanHeading,
          speed_mps: cleanSpeed,
          captured_at: new Date(pos.timestamp || Date.now()).toISOString(),
        };

        void flushFix(fix);
      },
      (geoErr) => {
        if (geoErr.code === geoErr.PERMISSION_DENIED) {
          setStatus("denied");
          setErrorMessage("Location permission is off. Enable Location access in your phone or browser settings.");
        } else if (geoErr.code === geoErr.POSITION_UNAVAILABLE) {
          setStatus("unavailable");
          setErrorMessage("GPS signal is unavailable. Check that Location Services are enabled on your device.");
        } else {
          setStatus("unavailable");
          setErrorMessage("Timed out waiting for GPS signal. Check that Location Services are enabled on your device.");
        }
      },
      {
        enableHighAccuracy: true,
        maximumAge: 10_000,
        timeout: 15_000,
      },
    );

    return () => {
      navigator.geolocation.clearWatch(watchId);
      if (permissionStatus) {
        permissionStatus.onchange = null;
      }
    };
  }, [enabled, technicianId, isOnline, retrySeq, flushFix]);

  // Auto-flush latest buffered offline fix once connectivity returns
  useEffect(() => {
    if (isOnline && enabled && technicianId && pendingOfflineFixRef.current) {
      void flushFix(pendingOfflineFixRef.current, true);
    }
  }, [isOnline, enabled, technicianId, flushFix]);

  const retry = useCallback(() => {
    setRetrySeq((n) => n + 1);
  }, []);

  return {
    trackedTechnicianId: enabled ? technicianId : null,
    status,
    accuracyMeters,
    lastSentAt,
    errorMessage,
    retry,
  };
}
