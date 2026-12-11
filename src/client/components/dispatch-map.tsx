import { useEffect, useRef, useState } from "preact/hooks";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { Job } from "../types";
import { getDispatchStatusColor } from "./status-badge";
import {
  canUseGoogleMapsJs,
  decodeEncodedPolyline,
  GMP_ATTRIBUTION_ID,
  GMP_QUOTA_EVENT,
  loadMapsAndMarkerLibraries,
  MAP_CONFIG_EVENT,
  refreshMapConfig,
} from "../maps/google-loader";

export interface RouteOverlay {
  technicianId: string;
  color: string;
  encodedPolyline?: string | null;
  points: Array<{ lat: number; lng: number }>;
}

const DEFAULT_CENTER = { lat: 30.2672, lng: -97.7431 };

function buildPinElement(job: Job, selected: boolean): HTMLDivElement {
  const color = getDispatchStatusColor(job.status, job.technician_id);
  const el = document.createElement("div");
  el.className = `dispatch-map-pin${selected ? " is-selected" : ""}`;
  el.style.setProperty("--pin-color", color);
  const badge = document.createElement("span");
  badge.className = "dispatch-map-pin-label";
  badge.textContent = job.route_order ? `#${job.route_order}` : job.identifier.replace(/^JOB-/, "");
  el.appendChild(badge);
  return el;
}

export function DispatchMap({
  jobs,
  selectedJobId,
  routeOverlays,
  onSelectJob,
}: {
  jobs: Job[];
  selectedJobId: string | null;
  routeOverlays: RouteOverlay[];
  onSelectJob: (job: Job) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [engine, setEngine] = useState<"google" | "osm">(() => (canUseGoogleMapsJs() ? "google" : "osm"));
  const onSelectRef = useRef(onSelectJob);
  onSelectRef.current = onSelectJob;

  // Imperative refs for Google Maps
  const gMapRef = useRef<google.maps.Map | null>(null);
  const gMarkerLibRef = useRef<google.maps.MarkerLibrary | null>(null);
  const gMarkersRef = useRef<google.maps.marker.AdvancedMarkerElement[]>([]);
  const gPolylinesRef = useRef<google.maps.Polyline[]>([]);

  // Imperative refs for Leaflet
  const lMapRef = useRef<L.Map | null>(null);
  const lLayerRef = useRef<L.LayerGroup | null>(null);

  const geocodedJobs = jobs.filter((j) => j.lat != null && j.lng != null);
  const coordsKey = geocodedJobs
    .map((j) => `${j.id}:${j.lat}:${j.lng}:${j.status}:${j.technician_id || ""}:${j.route_order || 0}`)
    .join("|");
  const routesKey = routeOverlays
    .map((r) => `${r.technicianId}:${r.encodedPolyline || ""}:${r.points.length}`)
    .join("|");

  // Sync with Settings map provider & listen for runtime quota fallback
  useEffect(() => {
    void refreshMapConfig().then(() => {
      setEngine(canUseGoogleMapsJs() ? "google" : "osm");
    });
    const onQuota = () => setEngine("osm");
    const onConfig = () => setEngine(canUseGoogleMapsJs() ? "google" : "osm");
    window.addEventListener(GMP_QUOTA_EVENT, onQuota);
    window.addEventListener(MAP_CONFIG_EVENT, onConfig);
    return () => {
      window.removeEventListener(GMP_QUOTA_EVENT, onQuota);
      window.removeEventListener(MAP_CONFIG_EVENT, onConfig);
    };
  }, []);

  // Initialize map instance for active engine
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let cancelled = false;

    // Cleanup prior instances
    gMarkersRef.current.forEach((m) => {
      m.map = null;
    });
    gMarkersRef.current = [];
    gPolylinesRef.current.forEach((p) => p.setMap(null));
    gPolylinesRef.current = [];
    gMapRef.current = null;

    if (lMapRef.current) {
      lMapRef.current.remove();
      lMapRef.current = null;
      lLayerRef.current = null;
    }
    el.innerHTML = "";

    if (engine === "google") {
      void (async () => {
        const libs = await loadMapsAndMarkerLibraries();
        if (cancelled) return;
        if (!libs) {
          setEngine("osm");
          return;
        }
        gMarkerLibRef.current = libs.markerLib;
        const mapOptions: google.maps.MapOptions = {
          center: DEFAULT_CENTER,
          zoom: 11,
          mapId: "DEMO_MAP_ID",
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: true,
          internalUsageAttributionIds: [GMP_ATTRIBUTION_ID],
        };
        gMapRef.current = new libs.mapsLib.Map(el, mapOptions);
        // Trigger initial marker/polyline sync after async map init
        syncGoogleMap();
      })();
    } else {
      const map = L.map(el, { zoomControl: true }).setView([DEFAULT_CENTER.lat, DEFAULT_CENTER.lng], 11);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap contributors",
      }).addTo(map);
      lMapRef.current = map;
      lLayerRef.current = L.layerGroup().addTo(map);
      syncLeafletMap();
    }

    return () => {
      cancelled = true;
      gMarkersRef.current.forEach((m) => {
        m.map = null;
      });
      gMarkersRef.current = [];
      gPolylinesRef.current.forEach((p) => p.setMap(null));
      gPolylinesRef.current = [];
      gMapRef.current = null;
      if (lMapRef.current) {
        lMapRef.current.remove();
        lMapRef.current = null;
        lLayerRef.current = null;
      }
    };
  }, [engine]);

  const syncGoogleMap = () => {
    const map = gMapRef.current;
    const markerLib = gMarkerLibRef.current;
    if (!map || !markerLib) return;

    gMarkersRef.current.forEach((m) => {
      m.map = null;
    });
    gMarkersRef.current = [];
    gPolylinesRef.current.forEach((p) => p.setMap(null));
    gPolylinesRef.current = [];

    const bounds = new google.maps.LatLngBounds();
    let pointCount = 0;

    for (const overlay of routeOverlays) {
      const path = overlay.encodedPolyline ? decodeEncodedPolyline(overlay.encodedPolyline) : overlay.points;
      if (path.length >= 2) {
        const line = new google.maps.Polyline({
          path,
          geodesic: true,
          strokeColor: overlay.color || "#2563eb",
          strokeOpacity: 0.85,
          strokeWeight: 4,
          map,
        });
        gPolylinesRef.current.push(line);
      }
    }

    for (const job of geocodedJobs) {
      const pos = { lat: job.lat!, lng: job.lng! };
      bounds.extend(pos);
      pointCount++;
      const pin = buildPinElement(job, job.id === selectedJobId);
      const marker = new markerLib.AdvancedMarkerElement({
        map,
        position: pos,
        title: `${job.identifier} · ${job.customer_name || ""}`,
        content: pin,
        gmpClickable: true,
      });
      marker.addListener("gmp-click", () => onSelectRef.current(job));
      gMarkersRef.current.push(marker);
    }

    if (pointCount === 1) {
      const only = geocodedJobs[0];
      map.setCenter({ lat: only.lat!, lng: only.lng! });
      map.setZoom(14);
    } else if (pointCount > 1) {
      map.fitBounds(bounds, 48);
    }
  };

  const syncLeafletMap = () => {
    const map = lMapRef.current;
    const layer = lLayerRef.current;
    if (!map || !layer) return;

    layer.clearLayers();
    const latLngs: L.LatLngExpression[] = [];

    for (const overlay of routeOverlays) {
      const path = overlay.encodedPolyline ? decodeEncodedPolyline(overlay.encodedPolyline) : overlay.points;
      if (path.length >= 2) {
        L.polyline(
          path.map((p) => [p.lat, p.lng] as L.LatLngExpression),
          { color: overlay.color || "#2563eb", weight: 4, opacity: 0.85 },
        ).addTo(layer);
      }
    }

    for (const job of geocodedJobs) {
      const pos: L.LatLngExpression = [job.lat!, job.lng!];
      latLngs.push(pos);
      const color = getDispatchStatusColor(job.status, job.technician_id);
      const isSelected = job.id === selectedJobId;
      const text = job.route_order ? `#${job.route_order}` : job.identifier.replace(/^JOB-/, "");
      const icon = L.divIcon({
        className: "dispatch-leaflet-icon",
        html: `<div class="dispatch-map-pin${isSelected ? " is-selected" : ""}" style="--pin-color:${color}"><span class="dispatch-map-pin-label">${text.replace(/[<>&"]/g, "")}</span></div>`,
        iconSize: [34, 34],
        iconAnchor: [17, 34],
      });
      const marker = L.marker(pos, { icon }).addTo(layer);
      marker.on("click", () => onSelectRef.current(job));
    }

    if (latLngs.length === 1) {
      map.setView(latLngs[0], 14);
    } else if (latLngs.length > 1) {
      map.fitBounds(L.latLngBounds(latLngs), { padding: [44, 44], maxZoom: 15 });
    }
  };

  // Sync markers and routes when primitive keys or selection change
  useEffect(() => {
    if (engine === "google") {
      syncGoogleMap();
    } else {
      syncLeafletMap();
    }
  }, [engine, coordsKey, routesKey, selectedJobId]);

  const unpinnedCount = jobs.length - geocodedJobs.length;

  return (
    <div class="dispatch-map-wrap">
      <div ref={containerRef} class="dispatch-map-canvas" />
      <div class="dispatch-map-overlay-bar">
        <span class="dispatch-engine-tag">
          {engine === "google" ? "Google Maps" : "OpenStreetMap"}
        </span>
        {unpinnedCount > 0 && (
          <span class="dispatch-unpinned-tag tabular-nums">
            {unpinnedCount} address{unpinnedCount === 1 ? "" : "es"} missing coordinates
          </span>
        )}
      </div>
    </div>
  );
}
