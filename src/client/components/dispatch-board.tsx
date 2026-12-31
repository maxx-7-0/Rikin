import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FileUp,
  Filter,
  ListOrdered,
  Loader2,
  Lock,
  MapPin,
  Maximize2,
  MessageSquare,
  MessageSquareWarning,
  Minimize2,
  Navigation,
  Package,
  Phone,
  Plus,
  Route,
  Smartphone,
  Sparkles,
  Users,
  Wrench,
  X,
} from "lucide-preact";
import { api } from "../api";
import { calendarDate } from "../calendar";
import { useApp } from "../context";
import { useStaffRealtime } from "../hooks/use-realtime";
import { TECHNICIANS_REFRESH_EVENT } from "../hooks/use-realtime-sync";
import { useBackLayer } from "../hooks/use-back-layer";
import type {
  CommsUnreadSummary,
  Job,
  JobStatus,
  TagMatchMode,
  Technician,
  TechnicianLocationPoint,
} from "../types";
import { DispatchMap, type RouteOverlay } from "./dispatch-map";
import { StatusBadge, getDispatchStatusColor } from "./status-badge";
import { CreateJob } from "./create-job";
import { RapidIntakeDrawer } from "./rapid-intake-drawer";
import { TagFilterBar } from "./tag-filter-bar";
import { EntityTagBadges, EntityTagsPicker } from "./entity-tags-picker";
import { JobCommsPanel } from "./job-comms-panel";
import { JobOperationalAlerts } from "./job-operational-alerts";
import { formatJobNavigationAddress } from "../lib/field-hud-format";
import { CustomerFeedbackDrawer, type LowRatingFeedbackItem } from "./customer-feedback-drawer";
import { buildNativeNavigationUrl, notifyGmpQuotaExceeded } from "../maps/google-loader";

const START_HOUR = 7;
const END_HOUR = 19;
const TOTAL_HOURS = END_HOUR - START_HOUR;
const HOURS = Array.from({ length: TOTAL_HOURS }, (_, i) => START_HOUR + i);

function timeToMinutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || "09:00");
  if (!m) return 9 * 60;
  return Number(m[1]) * 60 + Number(m[2]);
}

function minutesToHHMM(mins: number): string {
  const clamped = Math.max(START_HOUR * 60, Math.min((END_HOUR - 0.5) * 60, Math.round(mins / 15) * 15));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function estimateDriveFallback(a: Job, b: Job): number | null {
  if (b.drive_minutes && b.drive_minutes > 0) return b.drive_minutes;
  if (a.lat == null || a.lng == null || b.lat == null || b.lng == null) return null;
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  const km = 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return Math.max(3, Math.round(((km * 1.28) / 38) * 60 + 3));
}

function shiftDate(dateStr: string, deltaDays: number): string {
  const d = new Date(`${dateStr}T12:00:00`);
  d.setDate(d.getDate() + deltaDays);
  return calendarDate(d);
}

function formatGpsFreshness(updatedAt?: string | null, nowMs = Date.now()): string | null {
  if (!updatedAt) return null;
  const norm = updatedAt.includes("T") ? updatedAt : updatedAt.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ts = Date.parse(withTz);
  if (Number.isNaN(ts)) return null;
  const diffSec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (diffSec > 24 * 3600) return null;
  if (diffSec < 60) return diffSec < 10 ? "Live just now" : `Live ${diffSec}s ago`;
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `${mins <= 5 ? "Live" : "GPS"} ${mins}m ago`;
  return `GPS ${Math.round(mins / 60)}h ago`;
}

const STATUS_OPTIONS: Array<{ value: JobStatus; label: string; color: string }> = [
  { value: "scheduled", label: "Scheduled", color: "#2563eb" },
  { value: "confirmed", label: "Confirmed", color: "#0284c7" },
  { value: "en_route", label: "En Route", color: "#7c3aed" },
  { value: "in_progress", label: "In Progress", color: "#d97706" },
  { value: "parts_pending", label: "Parts Pending", color: "#dc2626" },
  { value: "completed", label: "Completed", color: "#16a34a" },
  { value: "cancelled", label: "Cancelled", color: "#64748b" },
];

const SLA_FILTER_OPTIONS: Array<{ value: "sla_overdue" | "sla_attention"; label: string; color: string }> = [
  { value: "sla_overdue", label: "SLA Overdue", color: "#dc2626" },
  { value: "sla_attention", label: "SLA Attention", color: "#d97706" },
];

type MapDateMode = "day" | "date_range" | "all_time";

function formatShortDate(dateStr: string): string {
  if (!dateStr) return "";
  const d = new Date(`${dateStr}T12:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function DispatchBoard() {
  const { navigate, updateJob, hasPermission, setError } = useApp();
  const [date, setDate] = useState(() => calendarDate(new Date()));
  const [jobs, setJobs] = useState<Job[]>([]);
  const [technicians, setTechnicians] = useState<Technician[]>([]);
  const [mapDateMode, setMapDateMode] = useState<MapDateMode>("day");
  const [mapDateFrom, setMapDateFrom] = useState<string>(() => calendarDate(new Date()));
  const [mapDateTo, setMapDateTo] = useState<string>(() => calendarDate(new Date()));
  const [scopedMapJobs, setScopedMapJobs] = useState<Job[]>([]);
  const [loadingScopedMap, setLoadingScopedMap] = useState(false);
  const [includeUnassigned, setIncludeUnassigned] = useState(false);
  const [selectedAssigneeTechIds, setSelectedAssigneeTechIds] = useState<string[]>([]);
  const mapScopeStateRef = useRef<{ mode: MapDateMode; from: string; to: string }>({
    mode: "day",
    from: calendarDate(new Date()),
    to: calendarDate(new Date()),
  });
  mapScopeStateRef.current = { mode: mapDateMode, from: mapDateFrom, to: mapDateTo };
  const [selectedStatuses, setSelectedStatuses] = useState<string[]>([]);
  const [openFilterMenu, setOpenFilterMenu] = useState<"date" | "status" | "tech" | null>(null);
  const [mapExpanded, setMapExpanded] = useState<boolean>(() => {
    try {
      return window.sessionStorage.getItem("rikin_dispatch_map_expanded") === "1";
    } catch {
      return false;
    }
  });
  const filterBarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      window.sessionStorage.setItem("rikin_dispatch_map_expanded", mapExpanded ? "1" : "0");
    } catch {
      // Ignore storage quota / private mode errors
    }
  }, [mapExpanded]);
  const [tagFilterIds, setTagFilterIds] = useState<string[]>([]);
  const [tagMatchMode, setTagMatchMode] = useState<TagMatchMode>("any");
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [optimizingTechId, setOptimizingTechId] = useState<string | null>(null);
  const [geocodingMissing, setGeocodingMissing] = useState(false);
  const [routeNotice, setRouteNotice] = useState<string | null>(null);
  const [routeOverlays, setRouteOverlays] = useState<RouteOverlay[]>([]);
  const [draggingJobId, setDraggingJobId] = useState<string | null>(null);
  const [dropTargetTechId, setDropTargetTechId] = useState<string | null>(null);
  const [dropPreview, setDropPreview] = useState<{ techId: string; time: string; leftPct: number } | null>(null);
  const [showCreateJob, setShowCreateJob] = useState(false);
  const [importDispatchFile, setImportDispatchFile] = useState<File | null>(null);
  const dispatchFileInputRef = useRef<HTMLInputElement>(null);
  const [unreadByJob, setUnreadByJob] = useState<Record<string, { internal: number; customer: number; total: number }>>({});
  const [commsDrawerJob, setCommsDrawerJob] = useState<Job | null>(null);
  const [sequencingTech, setSequencingTech] = useState<Technician | null>(null);
  const [seqJobIds, setSeqJobIds] = useState<string[]>([]);
  const [seqStartTime, setSeqStartTime] = useState("08:00");
  const [seqRecalcTimes, setSeqRecalcTimes] = useState(true);
  const [savingSequence, setSavingSequence] = useState(false);

  useBackLayer({
    open: Boolean(commsDrawerJob),
    id: "dispatch-comms-drawer",
    onClose: () => setCommsDrawerJob(null),
  });

  useBackLayer({
    open: Boolean(sequencingTech),
    id: "dispatch-sequence-modal",
    onClose: () => setSequencingTech(null),
    disabled: savingSequence,
  });
  const [canViewLiveLocationServer, setCanViewLiveLocationServer] = useState(false);
  const [selectedTechId, setSelectedTechId] = useState<string | null>(null);
  const selectedTechIdRef = useRef<string | null>(null);
  selectedTechIdRef.current = selectedTechId;
  const [techTrailPoints, setTechTrailPoints] = useState<TechnicianLocationPoint[]>([]);
  const [loadingTechTrail, setLoadingTechTrail] = useState(false);
  const [nowTickMs, setNowTickMs] = useState(() => Date.now());

  const canAssignDispatch = hasPermission("action.jobs.assign_dispatch");
  const canViewLiveLocation = canViewLiveLocationServer && hasPermission("action.dispatch.view_live_location");
  const canManageDispatchNotes = hasPermission("action.jobs.dispatch_notes");

  // Guardrail #2: bind dispatch notes draft to captured jobId + dirty baseline so blur/switch never overwrites another job
  const [dispatchNotesDraft, setDispatchNotesDraft] = useState<{ jobId: string; value: string; baseline: string }>({
    jobId: "",
    value: "",
    baseline: "",
  });
  const dispatchDraftRef = useRef(dispatchNotesDraft);
  dispatchDraftRef.current = dispatchNotesDraft;
  const inFlightDispatchSaveRef = useRef<Map<string, string>>(new Map());
  const savedNoticeTimerRef = useRef<number | null>(null);
  const [savingDispatchNotesFor, setSavingDispatchNotesFor] = useState<string | null>(null);
  const [savedDispatchNotesFor, setSavedDispatchNotesFor] = useState<string | null>(null);
  const [dispatchNotesError, setDispatchNotesError] = useState<string | null>(null);
  const [issuePreviewExpanded, setIssuePreviewExpanded] = useState(false);
  const [copiedPhoneJobId, setCopiedPhoneJobId] = useState<string | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowTickMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const [showFeedbackDrawer, setShowFeedbackDrawer] = useState(false);
  const [feedbackItems, setFeedbackItems] = useState<LowRatingFeedbackItem[]>([]);
  const [feedbackOpenCount, setFeedbackOpenCount] = useState(0);
  const [feedbackResolvedCount, setFeedbackResolvedCount] = useState(0);
  const [loadingFeedback, setLoadingFeedback] = useState(false);

  const loadCustomerFeedback = useCallback(async () => {
    if (!navigator.onLine) return;
    setLoadingFeedback(true);
    try {
      const res = await api<{
        items: LowRatingFeedbackItem[];
        open_count: number;
        resolved_count: number;
      }>("GET", "/api/reviews/feedback");
      setFeedbackItems(res.items || []);
      setFeedbackOpenCount(Number(res.open_count || 0));
      setFeedbackResolvedCount(Number(res.resolved_count || 0));
    } catch {
      // Ignore offline/unavailable
    } finally {
      setLoadingFeedback(false);
    }
  }, []);

  const handleResolveFeedback = useCallback(
    async (feedbackId: number, resolved: boolean) => {
      try {
        await api("POST", `/api/reviews/feedback/${feedbackId}/resolve`, { resolved });
        await loadCustomerFeedback();
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [loadCustomerFeedback, setError],
  );

  const refreshCommsUnread = useCallback(() => {
    if (!navigator.onLine) return;
    void api<CommsUnreadSummary>("GET", "/api/comms/summary")
      .then((res) => setUnreadByJob(res.by_job || {}))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    refreshCommsUnread();
    void loadCustomerFeedback();
  }, [refreshCommsUnread, loadCustomerFeedback]);

  useStaffRealtime(true, (ev) => {
    if (ev.type === "message:created" || ev.type === "message:read") {
      refreshCommsUnread();
    } else if (ev.type === "technician:location" && hasPermission("action.dispatch.view_live_location")) {
      const loc = ev.location;
      setTechnicians((prev) =>
        prev.map((t) =>
          t.id === loc.technician_id
            ? {
                ...t,
                last_lat: loc.lat,
                last_lng: loc.lng,
                last_accuracy_m: loc.accuracy_m,
                last_heading: loc.heading,
                last_speed_mps: loc.speed_mps,
                location_updated_at: loc.updated_at,
              }
            : t,
        ),
      );
      if (selectedTechIdRef.current === loc.technician_id) {
        setTechTrailPoints((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.captured_at === loc.updated_at && last.lat === loc.lat && last.lng === loc.lng) {
            return prev;
          }
          return [
            ...prev,
            {
              id: `ws-${Date.now()}`,
              technician_id: loc.technician_id,
              lat: loc.lat,
              lng: loc.lng,
              accuracy_m: loc.accuracy_m,
              heading: loc.heading,
              speed_mps: loc.speed_mps,
              captured_at: loc.updated_at,
            },
          ];
        });
      }
    }
  });

  // Deduplicate lazy geocoding so existing addresses are geocoded at most once per session
  const lazyGeocodedIdsRef = useRef<Set<string>>(new Set());

  const loadScopedMapJobs = useCallback(
    async (
      mode: MapDateMode,
      fromDate: string,
      toDate: string,
      tags: string[] = tagFilterIds,
      match: TagMatchMode = tagMatchMode,
    ) => {
      if (mode === "day") return;
      setLoadingScopedMap(true);
      try {
        const params = new URLSearchParams({ scope: mode });
        if (mode === "date_range") {
          if (fromDate) params.set("date_from", fromDate);
          if (toDate) params.set("date_to", toDate);
        }
        if (tags.length > 0) {
          params.set("tag_ids", tags.join(","));
          params.set("tag_match", match);
        }
        const data = await api<{
          jobs: Job[];
          technicians: Technician[];
          can_view_live_location?: boolean;
        }>("GET", `/api/dispatch?${params}`);
        setScopedMapJobs(data.jobs || []);
        if (data.technicians?.length) {
          setTechnicians(data.technicians);
        }
        if (typeof data.can_view_live_location === "boolean") {
          setCanViewLiveLocationServer(data.can_view_live_location);
        }
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setLoadingScopedMap(false);
      }
    },
    [setError, tagFilterIds, tagMatchMode],
  );

  const loadDispatch = useCallback(async (targetDate: string, tags: string[] = tagFilterIds, match: TagMatchMode = tagMatchMode) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ date: targetDate });
      if (tags.length > 0) {
        params.set("tag_ids", tags.join(","));
        params.set("tag_match", match);
      }
      const data = await api<{
        date: string;
        jobs: Job[];
        technicians: Technician[];
        can_view_live_location?: boolean;
      }>("GET", `/api/dispatch?${params}`);
      setJobs(data.jobs || []);
      setTechnicians(data.technicians || []);
      setCanViewLiveLocationServer(Boolean(data.can_view_live_location));
      const scopeSnap = mapScopeStateRef.current;
      if (scopeSnap.mode !== "day") {
        await loadScopedMapJobs(scopeSnap.mode, scopeSnap.from, scopeSnap.to, tags, match);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [loadScopedMapJobs, setError, tagFilterIds, tagMatchMode]);

  const loadTechTrail = useCallback(
    async (tech: Technician, forceRefresh = false) => {
      if (!canViewLiveLocation) return;
      if (!forceRefresh && selectedTechId === tech.id) {
        setSelectedTechId(null);
        setTechTrailPoints([]);
        return;
      }
      setSelectedTechId(tech.id);
      setLoadingTechTrail(true);
      try {
        const res = await api<{ technician: Technician; breadcrumbs: TechnicianLocationPoint[] }>(
          "GET",
          `/api/technicians/${tech.id}/locations?hours=24`,
        );
        setTechTrailPoints(res.breadcrumbs || []);
        if (res.technician) {
          setTechnicians((prev) => prev.map((t) => (t.id === tech.id ? { ...t, ...res.technician } : t)));
        }
      } catch (err) {
        setError((err as Error).message);
        setTechTrailPoints([]);
      } finally {
        setLoadingTechTrail(false);
      }
    },
    [canViewLiveLocation, selectedTechId, setError],
  );

  useEffect(() => {
    if (!canViewLiveLocation && selectedTechId) {
      setSelectedTechId(null);
      setTechTrailPoints([]);
    }
  }, [canViewLiveLocation, selectedTechId]);

  useEffect(() => {
    setRouteOverlays([]);
    setRouteNotice(null);
    setSelectedJobId(null);
    void loadDispatch(date, tagFilterIds, tagMatchMode);
  }, [date, tagFilterIds, tagMatchMode, loadDispatch]);

  useEffect(() => {
    const onTechniciansUpdated = () => {
      void loadDispatch(date, tagFilterIds, tagMatchMode);
    };
    window.addEventListener(TECHNICIANS_REFRESH_EVENT, onTechniciansUpdated);
    return () => window.removeEventListener(TECHNICIANS_REFRESH_EVENT, onTechniciansUpdated);
  }, [date, tagFilterIds, tagMatchMode, loadDispatch]);

  useEffect(() => {
    if (mapDateMode === "day") {
      setMapDateFrom(date);
      setMapDateTo(date);
      return;
    }
    void loadScopedMapJobs(mapDateMode, mapDateFrom, mapDateTo, tagFilterIds, tagMatchMode);
  }, [mapDateMode, mapDateFrom, mapDateTo, date, tagFilterIds, tagMatchMode, loadScopedMapJobs]);

  useEffect(() => {
    if (!openFilterMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (filterBarRef.current && !filterBarRef.current.contains(e.target as Node)) {
        setOpenFilterMenu(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [openFilterMenu]);

  // Lazily geocode up to 5 ungeocoded jobs with text addresses in the active map scope
  const activeMapSourceJobs = mapDateMode === "day" ? jobs : scopedMapJobs;

  useEffect(() => {
    if (loading || loadingScopedMap || !navigator.onLine) return;
    const candidates = activeMapSourceJobs
      .filter((j) => (j.lat == null || j.lng == null) && j.address?.trim() && !lazyGeocodedIdsRef.current.has(j.id))
      .slice(0, 5);
    if (candidates.length === 0) return;

    candidates.forEach((j) => lazyGeocodedIdsRef.current.add(j.id));
    let cancelled = false;
    void (async () => {
      let updatedAny = false;
      for (const job of candidates) {
        if (cancelled) break;
        try {
          const res = await api<{ found: boolean; lat: number | null; lng: number | null; place_id: string; quotaExceeded?: boolean }>(
            "POST",
            "/api/geo/geocode",
            { address: job.address, entityType: "job", entityId: job.id },
          );
          if (res.quotaExceeded) notifyGmpQuotaExceeded();
          if (res.found && res.lat != null && res.lng != null) {
            updatedAny = true;
          }
        } catch {
          // Ignore transient failure
        }
      }
      if (updatedAny && !cancelled) {
        await loadDispatch(date);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeMapSourceJobs, loading, loadingScopedMap, date, loadDispatch]);

  const applyStatusFilter = useCallback(
    (list: Job[]) => {
      if (selectedStatuses.length === 0) return list;
      const set = new Set(selectedStatuses);
      return list.filter((j) => {
        if (set.has(j.status)) return true;
        if (set.has("sla_overdue") && j.sla_warning?.level === "overdue") return true;
        if (set.has("sla_attention") && (j.sla_warning?.level === "overdue" || j.sla_warning?.level === "due_soon")) {
          return true;
        }
        return false;
      });
    },
    [selectedStatuses],
  );

  const toggleStatusOption = (val: string) => {
    setSelectedStatuses((prev) => (prev.includes(val) ? prev.filter((item) => item !== val) : [...prev, val]));
  };

  const filteredJobs = useMemo(() => applyStatusFilter(jobs), [jobs, applyStatusFilter]);

  const hasAssigneeMapFilter = includeUnassigned || selectedAssigneeTechIds.length > 0;
  const hasAnyMapFilter = mapDateMode !== "day" || selectedStatuses.length > 0 || hasAssigneeMapFilter;

  const mapFilteredJobs = useMemo(() => {
    const base = applyStatusFilter(activeMapSourceJobs);
    if (!hasAssigneeMapFilter) return base;
    const techIdSet = new Set(selectedAssigneeTechIds);
    return base.filter((j) => {
      if (includeUnassigned && !j.technician_id) return true;
      if (j.technician_id && techIdSet.has(j.technician_id)) return true;
      if (j.helper_technicians?.some((h) => techIdSet.has(h.id))) return true;
      return false;
    });
  }, [activeMapSourceJobs, applyStatusFilter, hasAssigneeMapFilter, includeUnassigned, selectedAssigneeTechIds]);

  const mapPinnedCount = useMemo(
    () => mapFilteredJobs.filter((j) => j.lat != null && j.lng != null).length,
    [mapFilteredJobs],
  );

  const toggleAssigneeTech = (techId: string) => {
    setSelectedAssigneeTechIds((prev) =>
      prev.includes(techId) ? prev.filter((id) => id !== techId) : [...prev, techId],
    );
  };

  const clearAssigneeMapFilters = () => {
    setIncludeUnassigned(false);
    setSelectedAssigneeTechIds([]);
  };

  const resetAllMapFilters = () => {
    setMapDateMode("day");
    setMapDateFrom(date);
    setMapDateTo(date);
    setSelectedStatuses([]);
    clearAssigneeMapFilters();
    setOpenFilterMenu(null);
  };

  const dateFilterButtonLabel = useMemo(() => {
    if (mapDateMode === "all_time") return "All Time";
    if (mapDateMode === "date_range") {
      if (mapDateFrom && mapDateTo) {
        return mapDateFrom === mapDateTo
          ? formatShortDate(mapDateFrom)
          : `${formatShortDate(mapDateFrom)} – ${formatShortDate(mapDateTo)}`;
      }
      if (mapDateFrom) return `From ${formatShortDate(mapDateFrom)}`;
      if (mapDateTo) return `Through ${formatShortDate(mapDateTo)}`;
    }
    return "Date Range";
  }, [mapDateMode, mapDateFrom, mapDateTo]);

  const statusFilterButtonLabel = useMemo(() => {
    if (selectedStatuses.length === 0) return `All Statuses (${activeMapSourceJobs.length})`;
    if (selectedStatuses.length === 1) {
      const only = selectedStatuses[0];
      const found =
        STATUS_OPTIONS.find((s) => s.value === only) ||
        SLA_FILTER_OPTIONS.find((s) => s.value === only);
      return found ? found.label : "1 Status";
    }
    return `Statuses (${selectedStatuses.length})`;
  }, [selectedStatuses, activeMapSourceJobs.length]);

  const techFilterButtonLabel = useMemo(() => {
    const selectedCount = (includeUnassigned ? 1 : 0) + selectedAssigneeTechIds.length;
    if (selectedCount === 0) return "All Techs";
    if (selectedCount === 1) {
      if (includeUnassigned) return "Unassigned";
      const onlyTech = technicians.find((t) => t.id === selectedAssigneeTechIds[0]);
      return onlyTech?.name || "1 Tech";
    }
    return `Techs (${selectedCount})`;
  }, [includeUnassigned, selectedAssigneeTechIds, technicians]);

  const unassignedJobs = useMemo(
    () => filteredJobs.filter((j) => !j.technician_id),
    [filteredJobs],
  );

  const jobsByTech = useMemo(() => {
    const map = new Map<string, Job[]>();
    for (const tech of technicians) map.set(tech.id, []);
    for (const job of filteredJobs) {
      if (job.technician_id) {
        const list = map.get(job.technician_id) || [];
        list.push(job);
        map.set(job.technician_id, list);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => timeToMinutes(a.scheduled_time) - timeToMinutes(b.scheduled_time));
    }
    return map;
  }, [filteredJobs, technicians]);

  const { jobConflictMap, conflicts } = useMemo(() => {
    const jobConflictMap = new Map<string, { kind: "overlap" | "travel"; message: string }>();
    const conflicts: Array<{
      key: string;
      kind: "overlap" | "travel";
      techName: string;
      prevJob: Job;
      currJob: Job;
      message: string;
      suggestedTime: string;
    }> = [];

    for (const tech of technicians) {
      const list = (jobsByTech.get(tech.id) || []).filter((j) => j.status !== "cancelled");
      for (let i = 1; i < list.length; i++) {
        const prev = list[i - 1];
        const curr = list[i];
        const prevStart = timeToMinutes(prev.scheduled_time);
        const prevDur = Math.max(30, prev.duration || 60);
        const prevEnd = prevStart + prevDur;
        const currStart = timeToMinutes(curr.scheduled_time);
        const currDur = Math.max(30, curr.duration || 60);
        const drive = estimateDriveFallback(prev, curr) ?? 0;

        let kind: "overlap" | "travel" | null = null;
        let msg = "";
        if (prevEnd > currStart) {
          kind = "overlap";
          msg = `${prevEnd - currStart}m overlap (${prev.identifier} ends ${minutesToHHMM(prevEnd)}, ${curr.identifier} starts ${curr.scheduled_time})`;
        } else if (drive > 0 && currStart - prevEnd < drive) {
          kind = "travel";
          msg = `Tight travel buffer: ${currStart - prevEnd}m gap vs ~${drive}m drive (${prev.identifier} -> ${curr.identifier})`;
        }

        if (kind) {
          jobConflictMap.set(curr.id, { kind, message: msg });
          if (!jobConflictMap.has(prev.id)) {
            jobConflictMap.set(prev.id, { kind, message: msg });
          }

          // Find earliest clean 15-min slot on this tech's lane after prevEnd + drive
          const others = list
            .filter((j) => j.id !== curr.id)
            .map((j) => ({
              start: timeToMinutes(j.scheduled_time),
              end: timeToMinutes(j.scheduled_time) + Math.max(30, j.duration || 60),
            }));
          let candidate = Math.ceil((prevEnd + drive) / 15) * 15;
          const maxMin = (END_HOUR - 0.5) * 60;
          while (candidate <= maxMin) {
            const collides = others.some((o) => candidate < o.end && candidate + currDur > o.start);
            if (!collides) break;
            candidate += 15;
          }

          conflicts.push({
            key: `${prev.id}-${curr.id}`,
            kind,
            techName: tech.name,
            prevJob: prev,
            currJob: curr,
            message: msg,
            suggestedTime: minutesToHHMM(Math.min(maxMin, candidate)),
          });
        }
      }
    }

    return { jobConflictMap, conflicts };
  }, [jobsByTech, technicians]);

  const selectedJob = useMemo(
    () => jobs.find((j) => j.id === selectedJobId) || scopedMapJobs.find((j) => j.id === selectedJobId) || null,
    [jobs, scopedMapJobs, selectedJobId],
  );

  const saveDispatchNotesForJob = useCallback(
    async (targetJobId: string, nextValue: string, expectedBaseline: string) => {
      if (!canManageDispatchNotes || !targetJobId) return;
      if (nextValue === expectedBaseline) return;
      if (inFlightDispatchSaveRef.current.get(targetJobId) === nextValue) return;

      inFlightDispatchSaveRef.current.set(targetJobId, nextValue);
      setSavingDispatchNotesFor(targetJobId);
      setDispatchNotesError(null);
      try {
        await api("PATCH", `/api/jobs/${encodeURIComponent(targetJobId)}`, {
          dispatch_notes: nextValue,
        });
        setJobs((prev) =>
          prev.map((j) => (j.id === targetJobId ? { ...j, dispatch_notes: nextValue } : j)),
        );
        setScopedMapJobs((prev) =>
          prev.map((j) => (j.id === targetJobId ? { ...j, dispatch_notes: nextValue } : j)),
        );
        if (dispatchDraftRef.current.jobId === targetJobId) {
          const updatedDraft = {
            ...dispatchDraftRef.current,
            baseline: nextValue,
          };
          dispatchDraftRef.current = updatedDraft;
          setDispatchNotesDraft(updatedDraft);
        }
        setSavedDispatchNotesFor(targetJobId);
        if (savedNoticeTimerRef.current) window.clearTimeout(savedNoticeTimerRef.current);
        savedNoticeTimerRef.current = window.setTimeout(() => {
          setSavedDispatchNotesFor((cur) => (cur === targetJobId ? null : cur));
        }, 2200);
      } catch (err) {
        setDispatchNotesError((err as Error).message || "Failed to save Internal Dispatch Notes.");
      } finally {
        if (inFlightDispatchSaveRef.current.get(targetJobId) === nextValue) {
          inFlightDispatchSaveRef.current.delete(targetJobId);
        }
        setSavingDispatchNotesFor((cur) => (cur === targetJobId ? null : cur));
      }
    },
    [canManageDispatchNotes],
  );

  // Sync draft when selectedJobId changes — flush previous job's dirty draft strictly to previous jobId first
  useEffect(() => {
    const prev = dispatchDraftRef.current;
    if (prev.jobId && prev.jobId !== (selectedJob?.id || "") && prev.value !== prev.baseline) {
      void saveDispatchNotesForJob(prev.jobId, prev.value, prev.baseline);
    }

    setIssuePreviewExpanded(false);
    setDispatchNotesError(null);
    setCopiedPhoneJobId(null);

    if (!selectedJob) {
      const empty = { jobId: "", value: "", baseline: "" };
      dispatchDraftRef.current = empty;
      setDispatchNotesDraft(empty);
      return;
    }

    const serverNote = selectedJob.dispatch_notes || "";
    const next = { jobId: selectedJob.id, value: serverNote, baseline: serverNote };
    dispatchDraftRef.current = next;
    setDispatchNotesDraft(next);
  }, [selectedJob?.id, saveDispatchNotesForJob]);

  const flushDispatchNotesDraft = useCallback(() => {
    const snap = dispatchDraftRef.current;
    if (snap.jobId && snap.value !== snap.baseline) {
      void saveDispatchNotesForJob(snap.jobId, snap.value, snap.baseline);
    }
  }, [saveDispatchNotesForJob]);

  const closeMapPopovers = useCallback(() => {
    flushDispatchNotesDraft();
    setSelectedJobId(null);
    setSelectedTechId(null);
    setTechTrailPoints([]);
  }, [flushDispatchNotesDraft]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (openFilterMenu) {
        e.preventDefault();
        setOpenFilterMenu(null);
        return;
      }
      if (commsDrawerJob || sequencingTech || showCreateJob || importDispatchFile || showFeedbackDrawer) {
        return;
      }
      if (selectedJobId || selectedTechId) {
        e.preventDefault();
        closeMapPopovers();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    openFilterMenu,
    commsDrawerJob,
    sequencingTech,
    showCreateJob,
    importDispatchFile,
    showFeedbackDrawer,
    selectedJobId,
    selectedTechId,
    closeMapPopovers,
  ]);

  useEffect(() => {
    return () => {
      if (savedNoticeTimerRef.current) window.clearTimeout(savedNoticeTimerRef.current);
    };
  }, []);

  const handleCopyCustomerPhone = async (jobId: string, phone: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(phone);
      }
      setCopiedPhoneJobId(jobId);
      window.setTimeout(() => {
        setCopiedPhoneJobId((cur) => (cur === jobId ? null : cur));
      }, 1800);
    } catch {
      // non-fatal clipboard fallback
    }
  };

  const handleGeocodeAllMissing = async () => {
    const missing = activeMapSourceJobs.filter((j) => (j.lat == null || j.lng == null) && j.address?.trim());
    if (missing.length === 0) return;
    setGeocodingMissing(true);
    try {
      for (const job of missing.slice(0, 15)) {
        const res = await api<{ quotaExceeded?: boolean }>("POST", "/api/geo/geocode", {
          address: job.address,
          entityType: "job",
          entityId: job.id,
          force: true,
        });
        if (res.quotaExceeded) notifyGmpQuotaExceeded();
      }
      await loadDispatch(date);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setGeocodingMissing(false);
    }
  };

  const handleOptimizeRoute = async (tech: Technician) => {
    setOptimizingTechId(tech.id);
    setRouteNotice(null);
    try {
      const res = await api<{
        ok: boolean;
        provider: string;
        quotaExceeded?: boolean;
        total_drive_minutes: number;
        saved_drive_minutes: number;
        encoded_polyline?: string | null;
        ordered_job_ids: string[];
      }>("POST", "/api/dispatch/optimize", {
        date,
        technician_id: tech.id,
      });
      if (res.quotaExceeded) notifyGmpQuotaExceeded();

      const fresh = await api<{ date: string; jobs: Job[]; technicians: Technician[] }>(
        "GET",
        `/api/dispatch?date=${date}`,
      );
      setJobs(fresh.jobs || []);
      setTechnicians(fresh.technicians || []);

      const orderedPoints = res.ordered_job_ids
        .map((id) => fresh.jobs.find((j) => j.id === id))
        .filter((j): j is Job => Boolean(j && j.lat != null && j.lng != null))
        .map((j) => ({ lat: j.lat!, lng: j.lng! }));

      setRouteOverlays((prev) => [
        ...prev.filter((r) => r.technicianId !== tech.id),
        {
          technicianId: tech.id,
          color: tech.color || "#2563eb",
          encodedPolyline: res.encoded_polyline || null,
          points: orderedPoints,
        },
      ]);

      const engineLabel =
        res.provider === "google"
          ? "Google Routes"
          : res.provider === "osrm"
            ? "OpenStreetMap Routing"
            : "Local Distance Matrix";
      setRouteNotice(
        `${tech.name}: optimized via ${engineLabel} (${res.total_drive_minutes}m total drive${
          res.saved_drive_minutes > 0 ? `, saved ${res.saved_drive_minutes}m` : ""
        }).`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setOptimizingTechId(null);
    }
  };

  const handleDropOnTimeline = async (
    e: DragEvent,
    targetTechId: string | null,
    trackEl: HTMLElement | null,
  ) => {
    e.preventDefault();
    const jobId = e.dataTransfer?.getData("text/plain") || draggingJobId;
    setDraggingJobId(null);
    setDropTargetTechId(null);
    setDropPreview(null);
    if (!jobId) return;

    const patch: Partial<Job> = { technician_id: targetTechId };
    if (trackEl && targetTechId) {
      const rect = trackEl.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const dropMinutes = START_HOUR * 60 + ratio * TOTAL_HOURS * 60;
      patch.scheduled_time = minutesToHHMM(dropMinutes);
    }

    // Optimistic local update
    const tech = technicians.find((t) => t.id === targetTechId);
    setJobs((prev) =>
      prev.map((j) =>
        j.id === jobId
          ? {
              ...j,
              ...patch,
              technician_name: tech?.name ?? null,
              technician_color: tech?.color ?? null,
            }
          : j,
      ),
    );
    try {
      await updateJob(jobId, patch);
      await loadDispatch(date);
    } catch (err) {
      setError((err as Error).message);
      await loadDispatch(date);
    }
  };

  const handleQuickPatch = async (jobId: string, patch: Partial<Job>) => {
    try {
      await updateJob(jobId, patch);
      await loadDispatch(date);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const openStopSequencer = (tech: Technician, techJobs: Job[]) => {
    const activeStops = techJobs
      .filter((j) => j.status !== "cancelled")
      .slice()
      .sort(
        (a, b) =>
          (a.route_order || 999) - (b.route_order || 999) ||
          timeToMinutes(a.scheduled_time) - timeToMinutes(b.scheduled_time),
      );
    if (activeStops.length === 0) return;
    const earliest = activeStops.reduce(
      (min, s) => (timeToMinutes(s.scheduled_time) < timeToMinutes(min) ? s.scheduled_time : min),
      activeStops[0].scheduled_time || "08:00",
    );
    setSeqJobIds(activeStops.map((s) => s.id));
    setSeqStartTime(/^\d{2}:\d{2}$/.test(earliest) ? earliest : "08:00");
    setSeqRecalcTimes(true);
    setSequencingTech(tech);
  };

  const moveSeqStop = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= seqJobIds.length) return;
    setSeqJobIds((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(nextIdx, 0, item);
      return copy;
    });
  };

  const handleSaveStopSequence = async () => {
    if (!sequencingTech || seqJobIds.length === 0 || savingSequence) return;
    setSavingSequence(true);
    try {
      const res = await api<{ ok: boolean; ordered_job_ids: string[] }>("POST", "/api/dispatch/sequence", {
        date,
        technician_id: sequencingTech.id,
        ordered_job_ids: seqJobIds,
        start_time: seqStartTime,
        recalculate_times: seqRecalcTimes,
      });
      setRouteNotice(
        `${sequencingTech.name}: sequenced ${res.ordered_job_ids.length} stops${
          seqRecalcTimes ? ` starting at ${seqStartTime}` : ""
        }.`,
      );
      setSequencingTech(null);
      await loadDispatch(date);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingSequence(false);
    }
  };

  const unpinnedCount = activeMapSourceJobs.filter((j) => (j.lat == null || j.lng == null) && j.address?.trim()).length;

  return (
    <div class={`dispatch-page${mapExpanded ? " is-map-expanded" : ""}`}>
      <div class="dispatch-header">
        <div class="dispatch-header-left">
          <h1>Dispatch Board</h1>
          <div class="dispatch-date-controls">
            <button
              type="button"
              class="btn btn-sm"
              aria-label="Previous day"
              onClick={() => setDate((d) => shiftDate(d, -1))}
            >
              <ChevronLeft size={15} />
            </button>
            <input
              type="date"
              class="dispatch-date-input"
              value={date}
              onChange={(e) => setDate((e.target as HTMLInputElement).value)}
            />
            <button
              type="button"
              class="btn btn-sm"
              aria-label="Next day"
              onClick={() => setDate((d) => shiftDate(d, 1))}
            >
              <ChevronRight size={15} />
            </button>
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => setDate(calendarDate(new Date()))}
            >
              Today
            </button>
          </div>
        </div>

        <div class="dispatch-header-actions">
          {unpinnedCount > 0 && (
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => void handleGeocodeAllMissing()}
              disabled={geocodingMissing}
            >
              {geocodingMissing ? <Loader2 size={14} class="spin" /> : <MapPin size={14} />}
              <span>Geocode ({unpinnedCount})</span>
            </button>
          )}

          <input
            ref={dispatchFileInputRef}
            type="file"
            accept="application/pdf,image/png,image/jpeg,image/webp"
            style={{ display: "none" }}
            onChange={(e) => {
              const inp = e.target as HTMLInputElement;
              const f = inp.files?.[0];
              if (f) setImportDispatchFile(f);
              inp.value = "";
            }}
          />
          <button
            type="button"
            class={`btn btn-sm feedback-header-btn${feedbackOpenCount > 0 ? " has-alerts" : ""}`}
            onClick={() => {
              setShowFeedbackDrawer(true);
              void loadCustomerFeedback();
            }}
          >
            <MessageSquareWarning size={14} /> Customer Feedback
            {feedbackOpenCount > 0 && (
              <span class="feedback-count-badge tabular-nums">{feedbackOpenCount}</span>
            )}
          </button>

          <button
            type="button"
            class="btn btn-sm"
            onClick={() => dispatchFileInputRef.current?.click()}
          >
            <FileUp size={14} /> Import Dispatch File
          </button>

          <button type="button" class="btn btn-primary btn-sm" onClick={() => setShowCreateJob(true)}>
            <Plus size={14} /> New Job
          </button>
        </div>
      </div>

      <div data-tour="dispatch-tag-filter">
        <TagFilterBar
          entityType="job"
          selectedTagIds={tagFilterIds}
          onChangeSelectedTagIds={setTagFilterIds}
          matchMode={tagMatchMode}
          onChangeMatchMode={setTagMatchMode}
          compact
        />
      </div>

      {/* Compact color-key legend */}
      <div class="dispatch-legend">
        {[
          { key: "unassigned", label: "Unassigned", color: "#64748b" },
          { key: "scheduled", label: "Scheduled", color: "#2563eb" },
          { key: "en_route", label: "En Route", color: "#7c3aed" },
          { key: "in_progress", label: "In Progress", color: "#d97706" },
          { key: "parts_pending", label: "Parts Pending", color: "#dc2626" },
          { key: "completed", label: "Completed", color: "#16a34a" },
        ].map((item) => (
          <span key={item.key} class="dispatch-legend-item">
            <span class="dispatch-legend-dot" style={{ background: item.color }} />
            {item.label}
          </span>
        ))}
        {routeNotice && (
          <span class="dispatch-route-notice">
            <Sparkles size={13} /> {routeNotice}
          </span>
        )}
        {canViewLiveLocation && selectedTechId && (
          <span class="dispatch-route-notice">
            <Navigation size={13} />{" "}
            {technicians.find((t) => t.id === selectedTechId)?.name || "Technician"} · 24h GPS trail (
            {techTrailPoints.length} pts)
            <button
              type="button"
              class="btn-link"
              style={{ marginLeft: "6px" }}
              onClick={() => {
                setSelectedTechId(null);
                setTechTrailPoints([]);
              }}
            >
              Clear
            </button>
          </span>
        )}
      </div>

      {conflicts.length > 0 && (
        <div class="dispatch-conflict-banner" role="alert">
          <div class="dispatch-conflict-head">
            <AlertTriangle size={15} />
            <strong>
              {conflicts.length} Schedule {conflicts.length === 1 ? "Conflict" : "Conflicts"} Detected
            </strong>
          </div>
          <div class="dispatch-conflict-list">
            {conflicts.map((c) => (
              <div key={c.key} class="dispatch-conflict-item">
                <span>
                  <strong>{c.techName}</strong> · <span class="mono-num">{c.message}</span>
                </span>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => void handleQuickPatch(c.currJob.id, { scheduled_time: c.suggestedTime })}
                >
                  Shift {c.currJob.identifier} → {c.suggestedTime}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Split-screen workspace: Gantt Timeline + Live Interactive Map */}
      <div class={`dispatch-split${mapExpanded ? " is-map-expanded" : ""}`}>
        {/* LEFT (or BELOW when map expanded): Drag-and-Drop Technician Timeline */}
        <div class="dispatch-timeline-pane" data-tour="dispatch-board-lanes">
          {/* Unassigned Queue Lane */}
          <div
            class={`dispatch-unassigned-lane${dropTargetTechId === "__unassigned__" ? " is-drop-target" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDropTargetTechId("__unassigned__");
            }}
            onDragLeave={() => setDropTargetTechId(null)}
            onDrop={(e) => void handleDropOnTimeline(e, null, null)}
          >
            <div class="dispatch-unassigned-header">
              <strong>Unassigned Queue</strong>
              <span class="text-muted tabular-nums">{unassignedJobs.length} job{unassignedJobs.length === 1 ? "" : "s"}</span>
            </div>
            {unassignedJobs.length === 0 ? (
              <div class="dispatch-unassigned-empty">All jobs for this day are assigned. Drag a job here to unassign.</div>
            ) : (
              <div class="dispatch-unassigned-list">
                {unassignedJobs.map((job) => (
                  <div
                    key={job.id}
                    draggable
                    onDragStart={(e) => {
                      setDraggingJobId(job.id);
                      e.dataTransfer?.setData("text/plain", job.id);
                    }}
                    onDragEnd={() => {
                      setDraggingJobId(null);
                      setDropTargetTechId(null);
                      setDropPreview(null);
                    }}
                    onClick={() => setSelectedJobId(job.id)}
                    class={`dispatch-unassigned-card${selectedJobId === job.id ? " is-selected" : ""}`}
                    style={{ borderLeftColor: getDispatchStatusColor(job.status, null) }}
                  >
                    <div class="dispatch-card-top">
                      <strong>{job.identifier}</strong>
                      <span class="tabular-nums">
                        {job.scheduled_time}
                        {(unreadByJob[job.id]?.total ?? 0) > 0 && (
                          <span class="comms-unread-inline" style={{ marginLeft: 6 }}>
                            · {unreadByJob[job.id].total} msg
                          </span>
                        )}
                      </span>
                    </div>
                    <div class="dispatch-card-customer">{job.customer_name}</div>
                    <div class="dispatch-card-meta">
                      {job.service_type_name || "Service"} · {job.duration}m
                      {job.sla_warning?.level === "overdue" && (
                        <span class="op-inline-cue is-overdue"> · Overdue SLA</span>
                      )}
                      {job.repeat_repair_job && (
                        <span class="op-inline-cue is-repeat"> · 30d Repeat</span>
                      )}
                    </div>
                    {job.tags && job.tags.length > 0 && (
                      <div style={{ marginTop: "4px" }}>
                        <EntityTagBadges tags={job.tags} maxVisible={2} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Gantt Header Hours */}
          <div class="dispatch-gantt-scroll">
            <div class="dispatch-gantt-head">
              <div class="dispatch-tech-col-head">Technician</div>
              <div class="dispatch-hours-grid">
                {HOURS.map((h) => (
                  <div key={h} class="dispatch-hour-cell tabular-nums">
                    {h === 12 ? "12p" : h > 12 ? `${h - 12}p` : `${h}a`}
                  </div>
                ))}
              </div>
            </div>

            {loading ? (
              <div class="empty-state">Loading dispatch board...</div>
            ) : technicians.length === 0 ? (
              <div class="empty-state">No active technicians found. Add a technician to begin dispatching.</div>
            ) : (
              technicians.map((tech) => {
                const techJobs = jobsByTech.get(tech.id) || [];
                const totalMins = techJobs.reduce((acc, j) => acc + (j.duration || 60), 0);
                const isDropTarget = dropTargetTechId === tech.id;
                const gpsAgeLabel = canViewLiveLocation
                  ? formatGpsFreshness(tech.location_updated_at, nowTickMs)
                  : null;
                const hasLiveCoords = canViewLiveLocation && tech.last_lat != null && tech.last_lng != null;
                const isTrailActive = selectedTechId === tech.id;

                return (
                  <div key={tech.id} class={`dispatch-gantt-row${isDropTarget ? " is-drop-target" : ""}`}>
                    <div class="dispatch-tech-rail">
                      <div class="dispatch-tech-identity">
                        <span class="tech-dot" style={{ background: tech.color }} />
                        <div>
                          <div class="dispatch-tech-name">{tech.name}</div>
                          <div class="dispatch-tech-meta tabular-nums">
                            {techJobs.length} stop{techJobs.length === 1 ? "" : "s"} · {(totalMins / 60).toFixed(1)}h
                            {gpsAgeLabel ? ` · ${gpsAgeLabel}` : ""}
                          </div>
                        </div>
                      </div>
                      <div class="dispatch-tech-actions">
                        {hasLiveCoords && (
                          <button
                            type="button"
                            class={`btn btn-sm dispatch-optimize-btn${isTrailActive ? " is-active" : ""}`}
                            onClick={() => {
                              setSelectedJobId(null);
                              void loadTechTrail(tech);
                            }}
                            title="View live position and 24-hour GPS route trail"
                          >
                            <Navigation size={13} />
                            <span>{isTrailActive ? "Hide Trail" : "24h Trail"}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          class="btn btn-sm dispatch-optimize-btn"
                          disabled={techJobs.filter((j) => j.status !== "cancelled").length === 0 || !canAssignDispatch}
                          onClick={() => openStopSequencer(tech, techJobs)}
                          title="Manually sequence stop order (#1, #2, #3...) and arrival times"
                        >
                          <ListOrdered size={13} />
                          <span>Sequence</span>
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm dispatch-optimize-btn"
                          disabled={techJobs.length < 2 || optimizingTechId === tech.id}
                          onClick={() => void handleOptimizeRoute(tech)}
                          title="Reorder stops to minimize drive time and add travel buffers"
                        >
                          {optimizingTechId === tech.id ? (
                            <Loader2 size={13} class="spin" />
                          ) : (
                            <Route size={13} />
                          )}
                          <span>{optimizingTechId === tech.id ? "Optimizing..." : "Optimize"}</span>
                        </button>
                      </div>
                    </div>

                    <div
                      class="dispatch-track"
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDropTargetTechId(tech.id);
                        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                        const snappedTime = minutesToHHMM(START_HOUR * 60 + ratio * TOTAL_HOURS * 60);
                        const snappedMins = timeToMinutes(snappedTime);
                        const snappedPct = Math.max(
                          0,
                          Math.min(98, ((snappedMins - START_HOUR * 60) / (TOTAL_HOURS * 60)) * 100),
                        );
                        setDropPreview({ techId: tech.id, time: snappedTime, leftPct: snappedPct });
                      }}
                      onDragLeave={() => {
                        setDropTargetTechId(null);
                        setDropPreview(null);
                      }}
                      onDrop={(e) => void handleDropOnTimeline(e, tech.id, e.currentTarget as HTMLElement)}
                    >
                      <div class="dispatch-track-grid">
                        {HOURS.map((h) => (
                          <div key={h} class="dispatch-track-col" />
                        ))}
                      </div>

                      {dropPreview?.techId === tech.id && (
                        <div class="dispatch-drop-guide" style={{ left: `${dropPreview.leftPct}%` }}>
                          <span class="dispatch-drop-time mono-num">{dropPreview.time}</span>
                        </div>
                      )}

                      {techJobs.map((job, idx) => {
                        const startMin = timeToMinutes(job.scheduled_time);
                        const dur = Math.max(30, job.duration || 60);
                        const leftPct = Math.max(
                          0,
                          Math.min(96, ((startMin - START_HOUR * 60) / (TOTAL_HOURS * 60)) * 100),
                        );
                        const widthPct = Math.max(
                          6,
                          Math.min(100 - leftPct, (dur / (TOTAL_HOURS * 60)) * 100),
                        );
                        const statusColor = getDispatchStatusColor(job.status, job.technician_id);
                        const prevJob = idx > 0 ? techJobs[idx - 1] : null;
                        const driveMins = prevJob ? estimateDriveFallback(prevJob, job) : null;
                        const driveWidthPct =
                          driveMins != null ? Math.min(leftPct, (driveMins / (TOTAL_HOURS * 60)) * 100) : 0;
                        const conflict = jobConflictMap.get(job.id);
                        const conflictCls =
                          conflict?.kind === "overlap"
                            ? " is-conflict-overlap"
                            : conflict?.kind === "travel"
                              ? " is-conflict-travel"
                              : "";

                        return (
                          <div key={job.id}>
                            {driveMins != null && driveMins > 0 && driveWidthPct > 0.5 && (
                              <div
                                class="dispatch-drive-buffer tabular-nums"
                                style={{
                                  left: `${Math.max(0, leftPct - driveWidthPct)}%`,
                                  width: `${Math.max(3.5, driveWidthPct)}%`,
                                }}
                                title={`Estimated ${driveMins} min drive from ${prevJob?.identifier}`}
                              >
                                {driveMins}m
                              </div>
                            )}
                            <div
                              draggable
                              onDragStart={(e) => {
                                setDraggingJobId(job.id);
                                e.dataTransfer?.setData("text/plain", job.id);
                              }}
                              onDragEnd={() => {
                                setDraggingJobId(null);
                                setDropTargetTechId(null);
                                setDropPreview(null);
                              }}
                              onClick={() => setSelectedJobId(job.id)}
                              class={`dispatch-block${selectedJobId === job.id ? " is-selected" : ""}${conflictCls}`}
                              style={{
                                left: `${leftPct}%`,
                                width: `${widthPct}%`,
                                background: statusColor,
                              }}
                              title={
                                `${conflict ? `${job.identifier} · ${conflict.message}` : `${job.identifier} · ${job.customer_name} (${job.scheduled_time}, ${dur}m)`}${
                                  (job.helper_technicians || []).length > 0
                                    ? ` · Helpers: ${job.helper_technicians!.map((h) => h.name).join(", ")}`
                                    : ""
                                }`
                              }
                            >
                              <div class="dispatch-block-title">
                                {conflict && (
                                  <AlertTriangle size={11} style={{ verticalAlign: "-1px", marginRight: "4px" }} />
                                )}
                                {job.route_order ? `#${job.route_order} ` : ""}
                                {job.customer_name || job.identifier}
                              </div>
                              <div class="dispatch-block-sub tabular-nums">
                                {job.scheduled_time} · {job.service_type_name || job.identifier}
                                {(job.helper_technicians || []).length > 0
                                  ? ` · +${job.helper_technicians!.length} helper`
                                  : ""}
                                {job.sla_warning?.level === "overdue" ? " · SLA!" : ""}
                                {job.repeat_repair_job ? " · Repeat" : ""}
                                {(unreadByJob[job.id]?.total ?? 0) > 0 ? ` · ${unreadByJob[job.id].total} new` : ""}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* RIGHT: Live Interactive Map + Filter Bar + Quick-Action Popover */}
        <div class="dispatch-map-pane">
          <div class="dispatch-map-filter-bar" ref={filterBarRef} role="region" aria-label="Dispatch filters">
            <div class="dispatch-map-filter-controls">
              {/* 1. Date Range & All Time dropdown */}
              <div class="dispatch-filter-dropdown">
                <button
                  type="button"
                  class={`btn btn-sm dispatch-filter-trigger${mapDateMode !== "day" ? " is-active" : ""}`}
                  aria-haspopup="dialog"
                  aria-expanded={openFilterMenu === "date"}
                  onClick={() => setOpenFilterMenu((prev) => (prev === "date" ? null : "date"))}
                  title={
                    mapDateMode === "day"
                      ? `Showing board date (${date}). Click to select a date range or All Time.`
                      : "Change date range or All Time filter"
                  }
                >
                  {loadingScopedMap && mapDateMode !== "day" ? (
                    <Loader2 size={13} class="spin" />
                  ) : (
                    <Calendar size={13} />
                  )}
                  <span class="dispatch-filter-trigger-label">{dateFilterButtonLabel}</span>
                  <ChevronDown size={13} class="dispatch-filter-caret" />
                </button>

                {openFilterMenu === "date" && (
                  <div class="dispatch-filter-menu dispatch-filter-menu-date" role="dialog" aria-label="Date range filter">
                    <div class="dispatch-filter-menu-head">
                      <span>Date Scope</span>
                      {mapDateMode !== "day" && (
                        <button
                          type="button"
                          class="btn-link dispatch-map-clear-btn"
                          onClick={() => {
                            setMapDateMode("day");
                            setMapDateFrom(date);
                            setMapDateTo(date);
                          }}
                        >
                          Board Day
                        </button>
                      )}
                    </div>

                    <label class={`dispatch-filter-option${mapDateMode === "all_time" ? " is-checked" : ""}`}>
                      <input
                        type="checkbox"
                        checked={mapDateMode === "all_time"}
                        onChange={(e) => {
                          const checked = (e.target as HTMLInputElement).checked;
                          if (checked) {
                            setMapDateMode("all_time");
                          } else {
                            const hasCustomRange =
                              Boolean(mapDateFrom || mapDateTo) &&
                              (mapDateFrom !== date || mapDateTo !== date);
                            setMapDateMode(hasCustomRange ? "date_range" : "day");
                          }
                        }}
                      />
                      <span class="dispatch-filter-option-name">All Time</span>
                    </label>

                    <div class="dispatch-filter-divider" />
                    <div class="dispatch-filter-section-label">Date Range</div>
                    <div class="dispatch-filter-date-grid">
                      <label class="dispatch-filter-date-field">
                        <span>From</span>
                        <input
                          type="date"
                          value={mapDateFrom}
                          onChange={(e) => {
                            const val = (e.target as HTMLInputElement).value;
                            setMapDateFrom(val);
                            if (val || mapDateTo) {
                              setMapDateMode("date_range");
                            } else {
                              setMapDateMode("day");
                            }
                          }}
                        />
                      </label>
                      <label class="dispatch-filter-date-field">
                        <span>To</span>
                        <input
                          type="date"
                          value={mapDateTo}
                          onChange={(e) => {
                            const val = (e.target as HTMLInputElement).value;
                            setMapDateTo(val);
                            if (mapDateFrom || val) {
                              setMapDateMode("date_range");
                            } else {
                              setMapDateMode("day");
                            }
                          }}
                        />
                      </label>
                    </div>

                    <div class="dispatch-filter-presets">
                      <button
                        type="button"
                        class="dispatch-filter-preset-btn"
                        onClick={() => {
                          setMapDateFrom(date);
                          setMapDateTo(date);
                          setMapDateMode("day");
                        }}
                      >
                        Board Day
                      </button>
                      <button
                        type="button"
                        class="dispatch-filter-preset-btn"
                        onClick={() => {
                          setMapDateFrom(shiftDate(date, -6));
                          setMapDateTo(date);
                          setMapDateMode("date_range");
                        }}
                      >
                        Last 7d
                      </button>
                      <button
                        type="button"
                        class="dispatch-filter-preset-btn"
                        onClick={() => {
                          setMapDateFrom(date);
                          setMapDateTo(shiftDate(date, 6));
                          setMapDateMode("date_range");
                        }}
                      >
                        Next 7d
                      </button>
                      <button
                        type="button"
                        class="dispatch-filter-preset-btn"
                        onClick={() => {
                          setMapDateFrom(date);
                          setMapDateTo(shiftDate(date, 29));
                          setMapDateMode("date_range");
                        }}
                      >
                        Next 30d
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* 2. Statuses multi-select checkbox dropdown */}
              <div class="dispatch-filter-dropdown">
                <button
                  type="button"
                  class={`btn btn-sm dispatch-filter-trigger${selectedStatuses.length > 0 ? " is-active" : ""}`}
                  aria-haspopup="dialog"
                  aria-expanded={openFilterMenu === "status"}
                  onClick={() => setOpenFilterMenu((prev) => (prev === "status" ? null : "status"))}
                  title="Filter tickets by one or more statuses"
                >
                  <Filter size={13} />
                  <span class="dispatch-filter-trigger-label">{statusFilterButtonLabel}</span>
                  <ChevronDown size={13} class="dispatch-filter-caret" />
                </button>

                {openFilterMenu === "status" && (
                  <div class="dispatch-filter-menu" role="dialog" aria-label="Status filters">
                    <div class="dispatch-filter-menu-head">
                      <span>Statuses</span>
                      {selectedStatuses.length > 0 && (
                        <button
                          type="button"
                          class="btn-link dispatch-map-clear-btn"
                          onClick={() => setSelectedStatuses([])}
                        >
                          Clear
                        </button>
                      )}
                    </div>

                    {STATUS_OPTIONS.map((opt) => {
                      const checked = selectedStatuses.includes(opt.value);
                      const count = activeMapSourceJobs.filter((j) => j.status === opt.value).length;
                      return (
                        <label key={opt.value} class={`dispatch-filter-option${checked ? " is-checked" : ""}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleStatusOption(opt.value)}
                          />
                          <span class="dispatch-map-check-dot" style={{ background: opt.color }} />
                          <span class="dispatch-filter-option-name">{opt.label}</span>
                          <span class="dispatch-filter-option-count tabular-nums">{count}</span>
                        </label>
                      );
                    })}

                    <div class="dispatch-filter-divider" />
                    <div class="dispatch-filter-section-label">SLA Alerts</div>
                    {SLA_FILTER_OPTIONS.map((opt) => {
                      const checked = selectedStatuses.includes(opt.value);
                      const count = activeMapSourceJobs.filter((j) =>
                        opt.value === "sla_overdue"
                          ? j.sla_warning?.level === "overdue"
                          : j.sla_warning?.level === "overdue" || j.sla_warning?.level === "due_soon",
                      ).length;
                      return (
                        <label key={opt.value} class={`dispatch-filter-option${checked ? " is-checked" : ""}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleStatusOption(opt.value)}
                          />
                          <span class="dispatch-map-check-dot" style={{ background: opt.color }} />
                          <span class="dispatch-filter-option-name">{opt.label}</span>
                          <span class="dispatch-filter-option-count tabular-nums">{count}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 3. Techs & Unassigned multi-select checkbox dropdown */}
              <div class="dispatch-filter-dropdown">
                <button
                  type="button"
                  class={`btn btn-sm dispatch-filter-trigger${hasAssigneeMapFilter ? " is-active" : ""}`}
                  aria-haspopup="dialog"
                  aria-expanded={openFilterMenu === "tech"}
                  onClick={() => setOpenFilterMenu((prev) => (prev === "tech" ? null : "tech"))}
                  title="Filter map pins by Unassigned and/or one or more technicians"
                >
                  <Users size={13} />
                  <span class="dispatch-filter-trigger-label">{techFilterButtonLabel}</span>
                  <ChevronDown size={13} class="dispatch-filter-caret" />
                </button>

                {openFilterMenu === "tech" && (
                  <div class="dispatch-filter-menu is-align-right" role="dialog" aria-label="Technician filters">
                    <div class="dispatch-filter-menu-head">
                      <span>Technicians</span>
                      <div class="dispatch-filter-menu-actions">
                        {technicians.length > 0 && (
                          <button
                            type="button"
                            class="btn-link dispatch-map-clear-btn"
                            onClick={() => {
                              setIncludeUnassigned(true);
                              setSelectedAssigneeTechIds(technicians.map((t) => t.id));
                            }}
                          >
                            All
                          </button>
                        )}
                        {hasAssigneeMapFilter && (
                          <button
                            type="button"
                            class="btn-link dispatch-map-clear-btn"
                            onClick={clearAssigneeMapFilters}
                          >
                            Clear
                          </button>
                        )}
                      </div>
                    </div>

                    <label class={`dispatch-filter-option${includeUnassigned ? " is-checked" : ""}`}>
                      <input
                        type="checkbox"
                        checked={includeUnassigned}
                        onChange={(e) => setIncludeUnassigned((e.target as HTMLInputElement).checked)}
                      />
                      <span class="dispatch-map-check-dot" style={{ background: "#64748b" }} />
                      <span class="dispatch-filter-option-name">Unassigned</span>
                      <span class="dispatch-filter-option-count tabular-nums">
                        {activeMapSourceJobs.filter((j) => !j.technician_id).length}
                      </span>
                    </label>

                    <div class="dispatch-filter-divider" />

                    {technicians.length === 0 ? (
                      <div class="dispatch-filter-empty">No active technicians</div>
                    ) : (
                      technicians.map((tech) => {
                        const checked = selectedAssigneeTechIds.includes(tech.id);
                        const techCount = activeMapSourceJobs.filter(
                          (j) =>
                            j.technician_id === tech.id ||
                            j.helper_technicians?.some((h) => h.id === tech.id),
                        ).length;
                        return (
                          <label key={tech.id} class={`dispatch-filter-option${checked ? " is-checked" : ""}`}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleAssigneeTech(tech.id)}
                            />
                            <span class="dispatch-map-check-dot" style={{ background: tech.color || "#2563eb" }} />
                            <span class="dispatch-filter-option-name">{tech.name}</span>
                            <span class="dispatch-filter-option-count tabular-nums">{techCount}</span>
                          </label>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </div>

            <div class="dispatch-map-filter-meta">
              <span class="dispatch-map-pin-summary tabular-nums">
                {mapPinnedCount} pin{mapPinnedCount === 1 ? "" : "s"}
                {mapFilteredJobs.length !== mapPinnedCount
                  ? ` / ${mapFilteredJobs.length} job${mapFilteredJobs.length === 1 ? "" : "s"}`
                  : ""}
              </span>
              {hasAnyMapFilter && (
                <button
                  type="button"
                  class="btn-link dispatch-map-clear-btn"
                  onClick={resetAllMapFilters}
                >
                  Reset
                </button>
              )}
              <button
                type="button"
                class={`btn btn-sm dispatch-map-expand-btn${mapExpanded ? " is-active" : ""}`}
                aria-pressed={mapExpanded}
                aria-label={mapExpanded ? "Return to split view" : "Expand map across workspace"}
                title={
                  mapExpanded
                    ? "Return to side-by-side split view"
                    : "Expand map across workspace (moves dispatch timeline below)"
                }
                onClick={() => setMapExpanded((prev) => !prev)}
              >
                {mapExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                <span>{mapExpanded ? "Split View" : "Expand Map"}</span>
              </button>
            </div>
          </div>

          <div class="dispatch-map-stage">
            <DispatchMap
              jobs={mapFilteredJobs}
              selectedJobId={selectedJobId}
              routeOverlays={mapDateMode === "day" ? routeOverlays : []}
              onSelectJob={(job) => {
                if (job.id !== selectedJobId) flushDispatchNotesDraft();
                setSelectedTechId(null);
                setTechTrailPoints([]);
                setCommsDrawerJob(null);
                setSelectedJobId(job.id);
              }}
              technicians={technicians}
              canViewLiveLocation={canViewLiveLocation}
              selectedTechId={selectedTechId}
              techTrailPoints={techTrailPoints}
              onSelectTechnician={(tech) => {
                flushDispatchNotesDraft();
                setSelectedJobId(null);
                setCommsDrawerJob(null);
                void loadTechTrail(tech);
              }}
              onMapBackgroundClick={closeMapPopovers}
            />

            {canViewLiveLocation && selectedTechId && !selectedJob && (() => {
            const activeTech = technicians.find((t) => t.id === selectedTechId);
            if (!activeTech) return null;
            const freshness = formatGpsFreshness(activeTech.location_updated_at, nowTickMs);
            return (
              <div class="dispatch-popover dispatch-tech-trail-popover" role="dialog" aria-label={`Live GPS trail for ${activeTech.name}`}>
                <div class="dispatch-popover-head">
                  <div>
                    <div class="dispatch-popover-id">
                      <span class="tech-dot" style={{ background: activeTech.color }} />
                      <strong>{activeTech.name}</strong>
                    </div>
                    <div class="dispatch-tech-meta tabular-nums" style={{ marginTop: "3px" }}>
                      {freshness || "No recent fix"}
                      {activeTech.last_accuracy_m != null ? ` · ±${Math.round(activeTech.last_accuracy_m)}m` : ""}
                      {activeTech.last_speed_mps != null && activeTech.last_speed_mps > 0.5
                        ? ` · ${Math.round(activeTech.last_speed_mps * 2.23694)} mph`
                        : ""}
                      {` · ${techTrailPoints.length} breadcrumb${techTrailPoints.length === 1 ? "" : "s"} (24h)`}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={loadingTechTrail}
                      onClick={() => void loadTechTrail(activeTech, true)}
                    >
                      {loadingTechTrail ? "Loading..." : "Refresh"}
                    </button>
                    <button
                      type="button"
                      class="btn-icon"
                      aria-label="Close trail"
                      onClick={closeMapPopovers}
                    >
                      <X size={16} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })()}

          {selectedJob && (
            <div class="dispatch-popover" role="dialog" aria-label={`Quick actions for ${selectedJob.identifier}`}>
              <div class="dispatch-popover-head">
                <div>
                  <div class="dispatch-popover-id">
                    <strong>{selectedJob.identifier}</strong>
                    <StatusBadge status={selectedJob.status} unassigned={!selectedJob.technician_id} />
                  </div>
                  <div class="dispatch-popover-customer">{selectedJob.customer_name}</div>
                </div>
                <button
                  type="button"
                  class="btn-icon"
                  aria-label="Close popover"
                  onClick={closeMapPopovers}
                >
                  <X size={16} />
                </button>
              </div>

              <div class="dispatch-popover-meta">
                <div>
                  <MapPin size={13} /> {selectedJob.address || "No address on file"}
                </div>
                <div class="tabular-nums">
                  <Clock size={13} /> {selectedJob.scheduled_date} · {selectedJob.scheduled_time} ({selectedJob.duration} min)
                  {selectedJob.drive_minutes ? ` · ${selectedJob.drive_minutes}m drive` : ""}
                </div>
              </div>

              {(() => {
                const applianceParts = [
                  selectedJob.asset_manufacturer,
                  selectedJob.asset_name,
                  selectedJob.asset_model ? `Model ${selectedJob.asset_model}` : "",
                ].filter((s) => Boolean(s && String(s).trim()));
                const warrantyNum =
                  selectedJob.warranty_claim_number
                    ? String(selectedJob.warranty_claim_number).trim()
                    : "";
                const phone = (selectedJob.customer_phone || "").trim();
                const readiness = selectedJob.parts_readiness || null;
                if (applianceParts.length === 0 && !warrantyNum && !phone && !readiness) return null;
                const pillToneClass = readiness
                  ? readiness.state === "box_packed" || readiness.state === "received"
                    ? "is-ready"
                    : readiness.state === "with_tech"
                      ? "is-with-tech"
                      : readiness.state === "ordered"
                        ? "is-ordered"
                        : "is-requested"
                  : "";
                return (
                  <div class="dispatch-popover-summary">
                    {(applianceParts.length > 0 || warrantyNum) && (
                      <div class="dispatch-popover-summary-row">
                        <span class="dispatch-popover-appliance">
                          <Wrench size={12} />
                          <span>
                            {applianceParts.length > 0 ? applianceParts.join(" · ") : "Equipment"}
                            {warrantyNum ? ` · Warranty #${warrantyNum}` : ""}
                          </span>
                        </span>
                      </div>
                    )}
                    {(phone || readiness) && (
                      <div class="dispatch-popover-summary-row">
                        {phone ? (
                          <div class="dispatch-popover-phone-actions">
                            <a href={`tel:${phone}`} class="dispatch-phone-link">
                              <Phone size={12} /> {phone}
                            </a>
                            <button
                              type="button"
                              class="btn btn-sm"
                              style={{ padding: "2px 7px", fontSize: "11px" }}
                              onClick={() => void handleCopyCustomerPhone(selectedJob.id, phone)}
                              title="Copy customer phone number"
                            >
                              {copiedPhoneJobId === selectedJob.id ? (
                                <>
                                  <Check size={11} /> Copied
                                </>
                              ) : (
                                <>
                                  <Copy size={11} /> Copy
                                </>
                              )}
                            </button>
                          </div>
                        ) : <span />}
                        {readiness && (
                          <span class={`dispatch-parts-pill ${pillToneClass}`}>
                            <Package size={11} /> {readiness.label}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}

              {(() => {
                const trimmedIssue = (selectedJob.notes || "").trim();
                if (!trimmedIssue) return null;
                const canExpandIssue = trimmedIssue.length > 120 || trimmedIssue.split("\n").length > 3;
                return (
                  <div class="dispatch-popover-issue">
                    <span class="dispatch-popover-issue-label">Customer Issue &amp; Job Notes</span>
                    <p class={`dispatch-popover-issue-text${!issuePreviewExpanded && canExpandIssue ? " is-clamped" : ""}`}>
                      {trimmedIssue}
                    </p>
                    {canExpandIssue && (
                      <button
                        type="button"
                        class="field-issue-toggle-btn"
                        onClick={() => setIssuePreviewExpanded((prev) => !prev)}
                      >
                        {issuePreviewExpanded ? "Show less" : "Expand"}
                      </button>
                    )}
                  </div>
                );
              })()}

              {canManageDispatchNotes && (() => {
                const draftMatchesJob = dispatchNotesDraft.jobId === selectedJob.id;
                const currentDraftVal = draftMatchesJob ? dispatchNotesDraft.value : (selectedJob.dispatch_notes || "");
                const currentBaseline = draftMatchesJob ? dispatchNotesDraft.baseline : (selectedJob.dispatch_notes || "");
                const isDirty = currentDraftVal !== currentBaseline;
                const isSaving = savingDispatchNotesFor === selectedJob.id;
                const isSaved = savedDispatchNotesFor === selectedJob.id && !isDirty && !isSaving;
                return (
                  <div class="dispatch-popover-internal-notes">
                    <div class="dispatch-popover-internal-head">
                      <span class="dispatch-popover-issue-label" style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                        <Lock size={11} /> Internal Dispatch Notes
                      </span>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        {isSaved && (
                          <span style={{ fontSize: "11px", fontWeight: 600, color: "#059669" }}>Saved</span>
                        )}
                        <button
                          type="button"
                          class="btn btn-sm"
                          style={{ padding: "2px 8px", fontSize: "11px" }}
                          disabled={!isDirty || isSaving}
                          onClick={() => {
                            const snap = dispatchDraftRef.current;
                            if (snap.jobId === selectedJob.id) {
                              void saveDispatchNotesForJob(snap.jobId, snap.value, snap.baseline);
                            }
                          }}
                        >
                          {isSaving ? "Saving…" : "Save"}
                        </button>
                      </div>
                    </div>
                    <textarea
                      rows={2}
                      placeholder="Internal scheduling note (office only — hidden from customer & tech HUD)..."
                      value={currentDraftVal}
                      onInput={(e) => {
                        const val = (e.target as HTMLTextAreaElement).value;
                        const nextDraft = {
                          jobId: selectedJob.id,
                          value: val,
                          baseline: draftMatchesJob ? dispatchNotesDraft.baseline : (selectedJob.dispatch_notes || ""),
                        };
                        dispatchDraftRef.current = nextDraft;
                        setDispatchNotesDraft(nextDraft);
                      }}
                      onBlur={() => {
                        const snap = dispatchDraftRef.current;
                        if (snap.jobId && snap.value !== snap.baseline) {
                          void saveDispatchNotesForJob(snap.jobId, snap.value, snap.baseline);
                        }
                      }}
                    />
                    {dispatchNotesError && (
                      <div style={{ fontSize: "11px", color: "var(--danger, #dc2626)" }}>{dispatchNotesError}</div>
                    )}
                  </div>
                );
              })()}

              <div style={{ marginBottom: "8px" }}>
                <EntityTagsPicker
                  entityType="job"
                  entityId={selectedJob.id}
                  tags={selectedJob.tags}
                  onTagsUpdated={() => void loadDispatch(date, tagFilterIds, tagMatchMode)}
                  label={null}
                  compact
                />
              </div>

              <JobOperationalAlerts job={selectedJob} compact />

              <div class="dispatch-popover-controls">
                <label class="dispatch-popover-field" data-tour="dispatch-assign-tech">
                  <span>Technician</span>
                  <select
                    value={selectedJob.technician_id || ""}
                    onChange={(e) =>
                      void handleQuickPatch(selectedJob.id, {
                        technician_id: (e.target as HTMLSelectElement).value || null,
                      })
                    }
                  >
                    <option value="">Unassigned</option>
                    {technicians.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label class="dispatch-popover-field">
                  <span>Status</span>
                  <select
                    value={selectedJob.status}
                    onChange={(e) =>
                      void handleQuickPatch(selectedJob.id, {
                        status: (e.target as HTMLSelectElement).value as JobStatus,
                      })
                    }
                  >
                    {STATUS_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label class="dispatch-popover-field">
                  <span>Scheduled Date</span>
                  <input
                    type="date"
                    value={selectedJob.scheduled_date || date}
                    onChange={(e) =>
                      void handleQuickPatch(selectedJob.id, {
                        scheduled_date: (e.target as HTMLInputElement).value,
                      })
                    }
                  />
                </label>

                <label class="dispatch-popover-field">
                  <span>Arrival Time</span>
                  <input
                    type="time"
                    value={selectedJob.scheduled_time || "09:00"}
                    onChange={(e) =>
                      void handleQuickPatch(selectedJob.id, {
                        scheduled_time: (e.target as HTMLInputElement).value,
                      })
                    }
                  />
                </label>

                <label class="dispatch-popover-field">
                  <span>Duration (min)</span>
                  <input
                    type="number"
                    min={15}
                    max={480}
                    step={15}
                    value={selectedJob.duration}
                    onChange={(e) =>
                      void handleQuickPatch(selectedJob.id, {
                        duration: Number((e.target as HTMLInputElement).value) || 60,
                      })
                    }
                  />
                </label>
              </div>

              <div style={{ marginBottom: "10px" }}>
                <div class="text-muted" style={{ fontSize: "11.5px", fontWeight: 600, marginBottom: "4px", display: "flex", alignItems: "center", gap: "4px" }}>
                  <Users size={12} /> Assisting Helpers
                </div>
                <div class="helper-tech-chips">
                  {technicians
                    .filter((t) => t.id !== selectedJob.technician_id)
                    .map((t) => {
                      const currentHelpers = selectedJob.helper_technician_ids || [];
                      const isHelper = currentHelpers.includes(t.id);
                      return (
                        <label
                          key={t.id}
                          class={`helper-tech-chip${isHelper ? " is-checked" : ""}${!canAssignDispatch ? " is-disabled" : ""}`}
                        >
                          <input
                            type="checkbox"
                            disabled={!canAssignDispatch}
                            checked={isHelper}
                            onChange={() => {
                              const nextHelpers = isHelper
                                ? currentHelpers.filter((id) => id !== t.id)
                                : [...currentHelpers, t.id];
                              void handleQuickPatch(selectedJob.id, { helper_technician_ids: nextHelpers });
                            }}
                          />
                          <span class="tech-dot" style={{ background: t.color || "var(--accent)" }} />
                          <span>{t.name}</span>
                        </label>
                      );
                    })}
                </div>
              </div>

              <div class="dispatch-popover-footer">
                {(() => {
                  const navUrl = buildNativeNavigationUrl(
                    selectedJob.lat,
                    selectedJob.lng,
                    formatJobNavigationAddress(selectedJob),
                  );
                  return navUrl ? (
                    <a
                      href={navUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      class="btn btn-sm"
                    >
                      <Navigation size={13} /> Navigate
                    </a>
                  ) : null;
                })()}
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    flushDispatchNotesDraft();
                    setCommsDrawerJob(selectedJob);
                    setSelectedJobId(null);
                    setSelectedTechId(null);
                    setTechTrailPoints([]);
                  }}
                >
                  <MessageSquare size={13} /> Messages
                  {(unreadByJob[selectedJob.id]?.total ?? 0) > 0 ? ` (${unreadByJob[selectedJob.id].total})` : ""}
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => navigate(`/field/${selectedJob.id}`)}
                >
                  <Smartphone size={13} /> Field HUD
                </button>
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  onClick={() => navigate(`/jobs/${selectedJob.id}`)}
                >
                  <ExternalLink size={13} /> Edit Ticket
                </button>
              </div>
            </div>
          )}
          </div>
        </div>
      </div>

      {commsDrawerJob && (
        <div class="modal-overlay" onClick={() => setCommsDrawerJob(null)}>
          <div
            class="modal comms-modal"
            role="dialog"
            aria-label={`Messages for ${commsDrawerJob.identifier}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div class="modal-header">
              <div>
                <h2 style={{ margin: 0 }}>
                  {commsDrawerJob.identifier} · {commsDrawerJob.customer_name}
                </h2>
                <div class="text-muted tabular-nums" style={{ fontSize: 12.5 }}>
                  {commsDrawerJob.scheduled_date} {commsDrawerJob.scheduled_time}
                  {commsDrawerJob.technician_name ? ` · ${commsDrawerJob.technician_name}` : ""}
                </div>
              </div>
              <button type="button" class="btn-icon" aria-label="Close messages" onClick={() => setCommsDrawerJob(null)}>
                <X size={18} />
              </button>
            </div>
            <div class="modal-body">
              <JobCommsPanel
                jobId={commsDrawerJob.id}
                jobIdentifier={commsDrawerJob.identifier}
                customerName={commsDrawerJob.customer_name}
                initialAudience="internal"
                onUnreadChange={refreshCommsUnread}
              />
            </div>
          </div>
        </div>
      )}

      {showCreateJob && (
        <CreateJob
          initialDate={date}
          onClose={() => setShowCreateJob(false)}
          onCreated={() => void loadDispatch(date)}
        />
      )}

      {importDispatchFile && (
        <RapidIntakeDrawer
          initialFile={importDispatchFile}
          onClose={() => setImportDispatchFile(null)}
          onCreated={(createdJob) => {
            if (createdJob.scheduled_date && createdJob.scheduled_date !== date) {
              setDate(createdJob.scheduled_date);
            } else {
              void loadDispatch(date);
            }
          }}
        />
      )}

      {sequencingTech && (
        <div class="modal-overlay" onClick={() => !savingSequence && setSequencingTech(null)}>
          <div class="modal" style={{ maxWidth: "560px" }} onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <div>
                <h2 style={{ margin: 0 }}>Sequence Stops · {sequencingTech.name}</h2>
                <div class="text-muted tabular-nums" style={{ fontSize: "12.5px" }}>
                  {date} · {seqJobIds.length} active stop{seqJobIds.length === 1 ? "" : "s"}
                </div>
              </div>
              <button
                type="button"
                class="btn-icon"
                disabled={savingSequence}
                aria-label="Close sequencer"
                onClick={() => setSequencingTech(null)}
              >
                <X size={18} />
              </button>
            </div>
            <div class="modal-body" style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <div class="dispatch-sequencer-settings">
                <label class="dispatch-popover-field">
                  <span>Day Start Time</span>
                  <input
                    type="time"
                    value={seqStartTime}
                    onChange={(e) => setSeqStartTime((e.target as HTMLInputElement).value)}
                  />
                </label>
                <label class="checkbox-label" style={{ paddingTop: "18px" }}>
                  <input
                    type="checkbox"
                    checked={seqRecalcTimes}
                    onChange={(e) => setSeqRecalcTimes((e.target as HTMLInputElement).checked)}
                  />
                  <span>Recalculate arrival times with drive buffers</span>
                </label>
              </div>

              <div class="dispatch-sequencer-list">
                {seqJobIds.map((id, idx) => {
                  const stop = jobs.find((j) => j.id === id);
                  if (!stop) return null;
                  return (
                    <div key={id} class="dispatch-sequencer-row">
                      <span class="dispatch-sequencer-num tabular-nums">#{idx + 1}</span>
                      <div class="dispatch-sequencer-info">
                        <div>
                          <span class="identifier">{stop.identifier}</span>{" "}
                          <strong>{stop.customer_name || "Customer"}</strong>
                        </div>
                        <div class="text-muted tabular-nums" style={{ fontSize: "12px" }}>
                          {stop.scheduled_time} · {stop.duration}m
                          {stop.address ? ` · ${stop.address}` : ""}
                        </div>
                      </div>
                      <div class="action-btns">
                        <button
                          type="button"
                          class="btn-icon"
                          disabled={idx === 0 || savingSequence}
                          title="Move Earlier"
                          aria-label={`Move ${stop.identifier} earlier`}
                          onClick={() => moveSeqStop(idx, -1)}
                        >
                          <ArrowUp size={14} />
                        </button>
                        <button
                          type="button"
                          class="btn-icon"
                          disabled={idx === seqJobIds.length - 1 || savingSequence}
                          title="Move Later"
                          aria-label={`Move ${stop.identifier} later`}
                          onClick={() => moveSeqStop(idx, 1)}
                        >
                          <ArrowDown size={14} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            <div class="modal-footer">
              <button
                type="button"
                class="btn"
                disabled={savingSequence}
                onClick={() => setSequencingTech(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                class="btn btn-primary"
                disabled={savingSequence}
                onClick={() => void handleSaveStopSequence()}
              >
                <ListOrdered size={14} /> {savingSequence ? "Saving Sequence..." : "Save Sequence"}
              </button>
            </div>
          </div>
        </div>
      )}

      <CustomerFeedbackDrawer
        open={showFeedbackDrawer}
        items={feedbackItems}
        openCount={feedbackOpenCount}
        resolvedCount={feedbackResolvedCount}
        loading={loadingFeedback}
        onClose={() => setShowFeedbackDrawer(false)}
        onResolve={handleResolveFeedback}
        onOpenJob={(jobId) => navigate(`/jobs/${jobId}`)}
      />
    </div>
  );
}
