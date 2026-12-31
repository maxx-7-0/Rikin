import { useEffect, useRef, useState } from "preact/hooks";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { Job, Technician, TechnicianLocationPoint } from "../types";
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

function parseUtcMs(ts?: string | null): number {
  if (!ts) return 0;
  const norm = ts.includes("T") ? ts : ts.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ms = Date.parse(withTz);
  return Number.isNaN(ms) ? 0 : ms;
}

function getTechInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "T";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function getTechFreshnessState(updatedAt?: string | null): { className: string; ageLabel: string } {
  const ms = parseUtcMs(updatedAt);
  if (!ms) return { className: "is-stale", ageLabel: "unknown" };
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec < 120) {
    return {
      className: "is-fresh",
      ageLabel: diffSec < 10 ? "just now" : `${diffSec}s ago`,
    };
  }
  const mins = Math.round(diffSec / 60);
  if (mins <= 15) {
    return { className: "is-recent", ageLabel: `${mins}m ago` };
  }
  const hrs = Math.round(mins / 60);
  return {
    className: "is-stale",
    ageLabel: mins < 60 ? `${mins}m ago` : `${hrs}h ago`,
  };
}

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

function buildTechPinElement(tech: Technician, selected: boolean): HTMLDivElement {
  const color = tech.color || "#2563eb";
  const freshness = getTechFreshnessState(tech.location_updated_at);
  const el = document.createElement("div");
  el.className = `dispatch-tech-pin ${freshness.className}${selected ? " is-selected" : ""}`;
  el.style.setProperty("--tech-pin-color", color);

  if (tech.last_heading != null && Number.isFinite(tech.last_heading)) {
    const arrow = document.createElement("span");
    arrow.className = "dispatch-tech-pin-heading";
    arrow.style.transform = `translate(-50%, -50%) rotate(${Math.round(tech.last_heading)}deg)`;
    el.appendChild(arrow);
  }

  const label = document.createElement("span");
  label.className = "dispatch-tech-pin-initials";
  label.textContent = getTechInitials(tech.name);
  el.appendChild(label);

  const dot = document.createElement("span");
  dot.className = "dispatch-tech-pin-status";
  el.appendChild(dot);

  return el;
}

export function DispatchMap({
  jobs,
  selectedJobId,
  routeOverlays,
  onSelectJob,
  technicians = [],
  canViewLiveLocation = false,
  selectedTechId = null,
  techTrailPoints = [],
  onSelectTechnician,
  onMapBackgroundClick,
}: {
  jobs: Job[];
  selectedJobId: string | null;
  routeOverlays: RouteOverlay[];
  onSelectJob: (job: Job) => void;
  technicians?: Technician[];
  canViewLiveLocation?: boolean;
  selectedTechId?: string | null;
  techTrailPoints?: TechnicianLocationPoint[];
  onSelectTechnician?: (tech: Technician) => void;
  onMapBackgroundClick?: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [engine, setEngine] = useState<"google" | "osm">(() => (canUseGoogleMapsJs() ? "google" : "osm"));
  const onSelectRef = useRef(onSelectJob);
  onSelectRef.current = onSelectJob;
  const onSelectTechRef = useRef(onSelectTechnician);
  onSelectTechRef.current = onSelectTechnician;
  const onMapBackgroundClickRef = useRef(onMapBackgroundClick);
  onMapBackgroundClickRef.current = onMapBackgroundClick;
  // Guardrail #1: belt-and-suspenders guard so marker clicks never immediately trigger map background dismiss
  const lastMarkerClickAtRef = useRef(0);

  // Imperative refs for Google Maps
  const gMapRef = useRef<google.maps.Map | null>(null);
  const gMarkerLibRef = useRef<google.maps.MarkerLibrary | null>(null);
  const gMarkersRef = useRef<google.maps.marker.AdvancedMarkerElement[]>([]);
  const gPolylinesRef = useRef<google.maps.Polyline[]>([]);

  // Imperative refs for Leaflet
  const lMapRef = useRef<L.Map | null>(null);
  const lLayerRef = useRef<L.LayerGroup | null>(null);

  // Avoid snapping user zoom/pan back when only live GPS telemetry updates
  const fittedViewportKeyRef = useRef<string>("");

  const geocodedJobs = jobs.filter((j) => j.lat != null && j.lng != null);
  const liveTechs = canViewLiveLocation
    ? technicians.filter((t) => t.last_lat != null && t.last_lng != null)
    : [];

  const coordsKey = geocodedJobs
    .map((j) => `${j.id}:${j.lat}:${j.lng}:${j.status}:${j.technician_id || ""}:${j.route_order || 0}`)
    .join("|");
  const routesKey = routeOverlays
    .map((r) => `${r.technicianId}:${r.encodedPolyline || ""}:${r.points.length}`)
    .join("|");
  const liveTechsKey = liveTechs
    .map((t) => `${t.id}:${t.last_lat}:${t.last_lng}:${t.last_heading ?? ""}:${t.location_updated_at || ""}`)
    .join("|");
  const trailKey = canViewLiveLocation
    ? `${selectedTechId || ""}:${techTrailPoints.length}:${techTrailPoints[techTrailPoints.length - 1]?.captured_at || ""}`
    : "";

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
    fittedViewportKeyRef.current = "";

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
        const gMap = new libs.mapsLib.Map(el, mapOptions);
        gMap.addListener("click", () => {
          if (Date.now() - lastMarkerClickAtRef.current < 150) return;
          onMapBackgroundClickRef.current?.();
        });
        gMapRef.current = gMap;
        syncGoogleMap();
      })();
    } else {
      const map = L.map(el, { zoomControl: true }).setView([DEFAULT_CENTER.lat, DEFAULT_CENTER.lng], 11);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap contributors",
      }).addTo(map);
      map.on("click", () => {
        if (Date.now() - lastMarkerClickAtRef.current < 150) return;
        onMapBackgroundClickRef.current?.();
      });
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

  // Repaint Leaflet tiles cleanly whenever the map container expands, collapses, or resizes
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let rafId = 0;
    const observer = new ResizeObserver(() => {
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        if (lMapRef.current) {
          lMapRef.current.invalidateSize({ animate: false });
        }
      });
    });
    observer.observe(el);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer.disconnect();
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

    if (canViewLiveLocation && selectedTechId && techTrailPoints.length >= 2) {
      const trailTech = technicians.find((t) => t.id === selectedTechId);
      const trailColor = trailTech?.color || "#0f766e";
      const trailLine = new google.maps.Polyline({
        path: techTrailPoints.map((pt) => ({ lat: pt.lat, lng: pt.lng })),
        geodesic: true,
        strokeColor: trailColor,
        strokeOpacity: 0,
        strokeWeight: 3,
        icons: [
          {
            icon: {
              path: "M 0,-1 0,1",
              strokeOpacity: 0.85,
              strokeColor: trailColor,
              scale: 3,
            },
            offset: "0",
            repeat: "12px",
          },
        ],
        map,
      });
      gPolylinesRef.current.push(trailLine);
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
        zIndex: job.id === selectedJobId ? 20 : 10,
      });
      marker.addListener("gmp-click", (e: { domEvent?: Event }) => {
        lastMarkerClickAtRef.current = Date.now();
        e?.domEvent?.stopPropagation?.();
        onSelectRef.current(job);
      });
      gMarkersRef.current.push(marker);
    }

    for (const tech of liveTechs) {
      const pos = { lat: tech.last_lat!, lng: tech.last_lng! };
      if (pointCount === 0) bounds.extend(pos);
      const freshness = getTechFreshnessState(tech.location_updated_at);
      const accSuffix = tech.last_accuracy_m != null ? ` (±${Math.round(tech.last_accuracy_m)}m)` : "";
      const marker = new markerLib.AdvancedMarkerElement({
        map,
        position: pos,
        title: `${tech.name} · Live GPS (${freshness.ageLabel})${accSuffix}`,
        content: buildTechPinElement(tech, tech.id === selectedTechId),
        gmpClickable: true,
        zIndex: tech.id === selectedTechId ? 40 : 30,
      });
      marker.addListener("gmp-click", (e: { domEvent?: Event }) => {
        lastMarkerClickAtRef.current = Date.now();
        e?.domEvent?.stopPropagation?.();
        onSelectTechRef.current?.(tech);
      });
      gMarkersRef.current.push(marker);
    }

    const viewportKey = `google|${coordsKey}|${routesKey}|${pointCount === 0 ? liveTechsKey : ""}`;
    if (fittedViewportKeyRef.current !== viewportKey) {
      fittedViewportKeyRef.current = viewportKey;
      if (pointCount === 1) {
        const only = geocodedJobs[0];
        map.setCenter({ lat: only.lat!, lng: only.lng! });
        map.setZoom(14);
      } else if (pointCount > 1) {
        map.fitBounds(bounds, 48);
      } else if (liveTechs.length === 1) {
        map.setCenter({ lat: liveTechs[0].last_lat!, lng: liveTechs[0].last_lng! });
        map.setZoom(13);
      } else if (liveTechs.length > 1) {
        map.fitBounds(bounds, 48);
      }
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

    if (canViewLiveLocation && selectedTechId && techTrailPoints.length >= 2) {
      const trailTech = technicians.find((t) => t.id === selectedTechId);
      const trailColor = trailTech?.color || "#0f766e";
      L.polyline(
        techTrailPoints.map((pt) => [pt.lat, pt.lng] as L.LatLngExpression),
        { color: trailColor, weight: 3, opacity: 0.85, dashArray: "6 8" },
      ).addTo(layer);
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
      marker.on("click", (e: L.LeafletMouseEvent) => {
        lastMarkerClickAtRef.current = Date.now();
        L.DomEvent.stopPropagation(e);
        onSelectRef.current(job);
      });
    }

    const techLatLngs: L.LatLngExpression[] = [];
    for (const tech of liveTechs) {
      const pos: L.LatLngExpression = [tech.last_lat!, tech.last_lng!];
      techLatLngs.push(pos);
      const freshness = getTechFreshnessState(tech.location_updated_at);
      const isSelected = tech.id === selectedTechId;
      const safeColor = (tech.color || "#2563eb").replace(/[^#a-zA-Z0-9(),.% -]/g, "");
      const initials = getTechInitials(tech.name).replace(/[<>&"]/g, "");
      const headingHtml =
        tech.last_heading != null && Number.isFinite(tech.last_heading)
          ? `<span class="dispatch-tech-pin-heading" style="transform:translate(-50%,-50%) rotate(${Math.round(tech.last_heading)}deg)"></span>`
          : "";
      const accSuffix = tech.last_accuracy_m != null ? ` (±${Math.round(tech.last_accuracy_m)}m)` : "";
      const icon = L.divIcon({
        className: "dispatch-leaflet-icon",
        html: `<div class="dispatch-tech-pin ${freshness.className}${isSelected ? " is-selected" : ""}" style="--tech-pin-color:${safeColor}">${headingHtml}<span class="dispatch-tech-pin-initials">${initials}</span><span class="dispatch-tech-pin-status"></span></div>`,
        iconSize: [34, 34],
        iconAnchor: [17, 17],
      });
      const marker = L.marker(pos, { icon, zIndexOffset: isSelected ? 600 : 400 }).addTo(layer);
      marker.bindTooltip(`${tech.name} · Live GPS (${freshness.ageLabel})${accSuffix}`, { direction: "top" });
      marker.on("click", (e: L.LeafletMouseEvent) => {
        lastMarkerClickAtRef.current = Date.now();
        L.DomEvent.stopPropagation(e);
        onSelectTechRef.current?.(tech);
      });
    }

    const viewportKey = `osm|${coordsKey}|${routesKey}|${latLngs.length === 0 ? liveTechsKey : ""}`;
    if (fittedViewportKeyRef.current !== viewportKey) {
      fittedViewportKeyRef.current = viewportKey;
      if (latLngs.length === 1) {
        map.setView(latLngs[0], 14);
      } else if (latLngs.length > 1) {
        map.fitBounds(L.latLngBounds(latLngs), { padding: [44, 44], maxZoom: 15 });
      } else if (techLatLngs.length === 1) {
        map.setView(techLatLngs[0], 13);
      } else if (techLatLngs.length > 1) {
        map.fitBounds(L.latLngBounds(techLatLngs), { padding: [44, 44], maxZoom: 14 });
      }
    }
  };

  // Sync markers and routes when primitive keys or selection change
  useEffect(() => {
    if (engine === "google") {
      syncGoogleMap();
    } else {
      syncLeafletMap();
    }
  }, [engine, coordsKey, routesKey, selectedJobId, liveTechsKey, trailKey, canViewLiveLocation]);

  const unpinnedCount = jobs.length - geocodedJobs.length;

  return (
    <div class="dispatch-map-wrap">
      <div ref={containerRef} class="dispatch-map-canvas" />
      <div class="dispatch-map-overlay-bar">
        <span class="dispatch-engine-tag">
          {engine === "google" ? "Google Maps" : "OpenStreetMap"}
        </span>
        {canViewLiveLocation && (
          <span class="dispatch-engine-tag tabular-nums">
            {liveTechs.length} live GPS
          </span>
        )}
        {unpinnedCount > 0 && (
          <span class="dispatch-unpinned-tag tabular-nums">
            {unpinnedCount} address{unpinnedCount === 1 ? "" : "es"} missing coordinates
          </span>
        )}
      </div>
    </div>
  );
}
