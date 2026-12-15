import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  ArrowLeft,
  Box,
  Camera,
  CheckCircle2,
  CheckSquare,
  Clock,
  Edit3,
  FileSpreadsheet,
  FileText,
  Lock,
  MapPin,
  MonitorPlay,
  Navigation,
  Package,
  PenTool,
  Phone,
  Play,
  Plus,
  Printer,
  QrCode,
  Send,
  ShieldAlert,
  Square,
  Truck,
  Users,
  Wrench,
  AlertTriangle,
} from "lucide-preact";
import { api } from "../api";
import { calendarDate } from "../calendar";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { useTechLocationTracker } from "../hooks/use-tech-location-tracker";
import { applyOutboxToQuotes } from "../offline";
import type {
  Asset,
  Job,
  JobStatus,
  Material,
  PartsBox,
  PricebookItem,
  QuoteRecord,
  StockLocation,
} from "../types";
import { StatusBadge } from "./status-badge";
import { VoiceNoteInput } from "./voice-note-input";
import { PhotoCapturePanel } from "./photo-capture";
import { BarcodeScannerModal } from "./barcode-scanner-modal";
import { PWAInstallButton } from "./pwa-install-button";
import { SignaturePad } from "./signature-pad";
import { ServiceReportModal } from "./service-report-modal";
import { PartsBoxesPanel, PartsBoxActionModal } from "./parts-boxes-panel";
import { QuoteBuilderModal, QuotePresentationModal } from "./quotes-view";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import { JobCommsPanel } from "./job-comms-panel";
import { JobOperationalAlerts } from "./job-operational-alerts";
import { buildNativeNavigationUrl } from "../maps/google-loader";

const STORAGE_TECH_KEY = "openfieldservice:field-tech-id";

function parseIsoMs(value?: string | null): number | null {
  if (!value) return null;
  const norm = value.includes("T") ? value : value.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ts = Date.parse(withTz);
  return Number.isNaN(ts) ? null : ts;
}

function formatDurationMinutes(totalMins: number): string {
  const safe = Math.max(0, Math.round(totalMins));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatClockTime(iso?: string | null): string {
  const ms = parseIsoMs(iso);
  if (ms == null) return "—";
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function FieldHud({ jobId }: { jobId: string | null }) {
  const {
    navigate,
    authStatus,
    jobs,
    scheduleJobs,
    selectedJob,
    selectJob,
    technicianLookup,
    customerLookup,
    materials,
    outboxMutations,
    updateJob,
    addJobNote,
    addChecklistItem,
    toggleChecklistItem,
    addJobMaterial,
    addJobPhoto,
    deleteJobPhoto,
    saveJobSignature,
    clearJobSignature,
    usePartUnitOffline,
    createInvoiceFromJob,
    refreshAll,
    workspace,
    hasPermission,
    canEditCoreField,
    setError,
  } = useApp();
  const { isOffline, readOnly, canEditOffline } = useConnectivity();
  const editDisabled = readOnly && !canEditOffline;
  const canEditCompletionNotes = canEditCoreField("job", "completion_notes");

  const canViewCosts = hasPermission("action.financials.view_costs");
  const isTechRole = authStatus.rbacEnabled && authStatus.user?.role === "technician";
  const lockedTechId = isTechRole ? authStatus.user?.technicianId || null : null;

  const [selectedTechId, setSelectedTechId] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_TECH_KEY) || "";
    } catch {
      return "";
    }
  });
  const effectiveTechId = lockedTechId || selectedTechId;
  const trackTechId = authStatus.rbacEnabled
    ? authStatus.authenticated
      ? authStatus.user?.technicianId || null
      : null
    : effectiveTechId || null;
  const gpsTracker = useTechLocationTracker({
    enabled: Boolean(trackTechId),
    technicianId: trackTechId,
    isOnline: !isOffline,
  });

  const [date, setDate] = useState(() => calendarDate(new Date()));
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showScanner, setShowScanner] = useState(false);
  const [showPartPicker, setShowPartPicker] = useState(false);
  const [partMaterialId, setPartMaterialId] = useState("");
  const [partQty, setPartQty] = useState("1");
  const [newCheckLabel, setNewCheckLabel] = useState("");
  const [completionSummary, setCompletionSummary] = useState("");
  const [showCompleteSheet, setShowCompleteSheet] = useState(false);
  const [pendingSignatureDraft, setPendingSignatureDraft] = useState<{ signer_name: string; signature_data: string } | null>(null);
  const [showRequestPartSheet, setShowRequestPartSheet] = useState(false);
  const [reqPartMatId, setReqPartMatId] = useState("");
  const [reqPartName, setReqPartName] = useState("");
  const [reqPartNumber, setReqPartNumber] = useState("");
  const [reqPartQty, setReqPartQty] = useState("1");
  const [reqPartNotes, setReqPartNotes] = useState("");
  const [submittingPartReq, setSubmittingPartReq] = useState(false);
  const [loadingPacket, setLoadingPacket] = useState(false);
  const [showServiceReport, setShowServiceReport] = useState(false);
  const [scannedBox, setScannedBox] = useState<PartsBox | null>(null);
  const [boxLocations, setBoxLocations] = useState<StockLocation[]>([]);

  // Field Quoting state (works online + offline)
  const [rawQuotes, setRawQuotes] = useState<QuoteRecord[]>([]);
  const [pricebook, setPricebook] = useState<PricebookItem[]>([]);
  const [showQuoteBuilder, setShowQuoteBuilder] = useState(false);
  const [editingQuote, setEditingQuote] = useState<QuoteRecord | null>(null);
  const [presentingQuote, setPresentingQuote] = useState<QuoteRecord | null>(null);
  const [quoteNotice, setQuoteNotice] = useState<string | null>(null);
  const [fieldCustomDraft, setFieldCustomDraft] = useState<Record<string, unknown>>({});
  const [fieldCustomDirty, setFieldCustomDirty] = useState(false);
  const [savingFieldCustom, setSavingFieldCustom] = useState(false);

  const photoSectionRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!jobId) return;
    if (selectedJob?.id === jobId) return;
    setLoadingPacket(true);
    selectJob(jobId)
      .catch((err) => setError((err as Error).message))
      .finally(() => setLoadingPacket(false));
  }, [jobId, selectedJob?.id, selectJob, setError]);

  const loadFieldQuotes = useCallback(async () => {
    try {
      const [qRes, pbRes] = await Promise.all([
        api<{ quotes: QuoteRecord[] }>("GET", "/api/quotes").catch(() => ({ quotes: [] })),
        api<{ items: PricebookItem[] }>("GET", "/api/pricebook").catch(() => ({ items: [] })),
      ]);
      setRawQuotes(qRes.quotes || []);
      setPricebook(pbRes.items || []);
    } catch {
      // Ignore offline fetch fallbacks
    }
  }, []);

  useEffect(() => {
    if (jobId) void loadFieldQuotes();
  }, [jobId, loadFieldQuotes]);

  const handleTechChange = (val: string) => {
    if (lockedTechId) return;
    setSelectedTechId(val);
    try {
      localStorage.setItem(STORAGE_TECH_KEY, val);
    } catch {
      // Ignore storage failures
    }
  };

  const dayJobs = useMemo(() => {
    const map = new Map<string, Job>();
    for (const j of [...scheduleJobs, ...jobs]) {
      if (j.scheduled_date === date) map.set(j.id, j);
    }
    return Array.from(map.values())
      .filter((j) =>
        !effectiveTechId
          ? true
          : j.technician_id === effectiveTechId ||
            (j.helper_technician_ids || []).includes(effectiveTechId),
      )
      .sort((a, b) => {
        const orderDiff = (a.route_order || 999) - (b.route_order || 999);
        if (orderDiff !== 0) return orderDiff;
        return (a.scheduled_time || "").localeCompare(b.scheduled_time || "");
      });
  }, [scheduleJobs, jobs, date, effectiveTechId]);

  const activeJob: Job | null = jobId
    ? selectedJob?.id === jobId
      ? selectedJob
      : dayJobs.find((j) => j.id === jobId) || jobs.find((j) => j.id === jobId) || null
    : null;

  useEffect(() => {
    setFieldCustomDraft(activeJob?.custom_fields || {});
    setFieldCustomDirty(false);
  }, [activeJob?.id, activeJob?.updated_at]);

  const jobQuotes = useMemo(() => {
    if (!activeJob) return [];
    const merged = applyOutboxToQuotes(rawQuotes, outboxMutations, { customers: customerLookup });
    return merged.filter(
      (q) =>
        q.job_id === activeJob.id ||
        q.converted_job_id === activeJob.id ||
        (!q.job_id && q.customer_id === activeJob.customer_id),
    );
  }, [activeJob, rawQuotes, outboxMutations, customerLookup]);

  const handleStatusTap = async (nextStatus: JobStatus) => {
    if (!activeJob || editDisabled) return;
    const nowIso = new Date().toISOString();
    const patch: Partial<Job> = { status: nextStatus };
    if (nextStatus === "en_route" && !activeJob.en_route_at) {
      patch.en_route_at = nowIso;
    } else if (nextStatus === "in_progress" && !activeJob.started_at) {
      patch.started_at = nowIso;
    } else if (nextStatus === "completed") {
      if (!activeJob.completed_at) patch.completed_at = nowIso;
      if (canEditCompletionNotes && completionSummary.trim()) {
        patch.completion_notes = completionSummary.trim();
      }
    }
    try {
      if (nextStatus === "completed" && pendingSignatureDraft && !activeJob.signature) {
        await saveJobSignature(activeJob.id, {
          signer_name: pendingSignatureDraft.signer_name,
          signature_data: pendingSignatureDraft.signature_data,
          signed_at: nowIso,
        });
      }
      await updateJob(activeJob.id, patch);
      if (nextStatus === "completed") {
        setShowCompleteSheet(false);
        setCompletionSummary("");
        setPendingSignatureDraft(null);
      }
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleAddPart = async (e: Event) => {
    e.preventDefault();
    if (!activeJob || !partMaterialId) return;
    try {
      await addJobMaterial(activeJob.id, partMaterialId, parseFloat(partQty) || 1);
      setPartMaterialId("");
      setPartQty("1");
      setShowPartPicker(false);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleRequestPart = async (e: Event) => {
    e.preventDefault();
    if (!activeJob || !reqPartName.trim() || submittingPartReq) return;
    setSubmittingPartReq(true);
    try {
      await api("POST", "/api/parts-orders", {
        job_id: activeJob.id,
        material_id: reqPartMatId || null,
        part_name: reqPartName.trim(),
        part_number: reqPartNumber.trim() || undefined,
        quantity: parseFloat(reqPartQty) || 1,
        notes: reqPartNotes.trim() || undefined,
      });
      setReqPartMatId("");
      setReqPartName("");
      setReqPartNumber("");
      setReqPartQty("1");
      setReqPartNotes("");
      setShowRequestPartSheet(false);
      await selectJob(activeJob.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmittingPartReq(false);
    }
  };

  const handleAddCheck = async (e: Event) => {
    e.preventDefault();
    if (!activeJob || !newCheckLabel.trim()) return;
    try {
      await addChecklistItem(activeJob.id, newCheckLabel.trim());
      setNewCheckLabel("");
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleScannerAsset = (asset: Asset) => {
    navigate(`/assets/${asset.id}`);
  };

  const handleScannerMaterial = async (material: Material) => {
    if (activeJob && !editDisabled) {
      try {
        await addJobMaterial(activeJob.id, material.id, 1);
      } catch (err) {
        setError((err as Error).message);
      }
    } else {
      navigate("/materials");
    }
  };

  const handleScannerBox = async (box: PartsBox) => {
    try {
      const locRes = await api<{ locations: StockLocation[] }>("GET", "/api/inventory/locations");
      setBoxLocations(locRes.locations || []);
    } catch {
      setBoxLocations([]);
    }
    setScannedBox(box);
  };

  const handleApproveFieldQuote = async (quoteId: string, optionId: string) => {
    try {
      await api("POST", `/api/quotes/${quoteId}/approve`, { option_id: optionId });
      setPresentingQuote(null);
      setQuoteNotice("Customer option approved.");
      await loadFieldQuotes();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleSendFieldQuote = async (q: QuoteRecord) => {
    try {
      const res = await api<{ portal_url: string }>("POST", `/api/quotes/${q.id}/send`);
      const fullUrl = `${window.location.origin}${res.portal_url}`;
      await navigator.clipboard?.writeText(fullUrl).catch(() => undefined);
      setQuoteNotice(`Sent ${q.identifier} & copied portal link.`);
      await loadFieldQuotes();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleConvertQuoteToInvoice = async (q: QuoteRecord) => {
    if (!q.approved_option_id) return;
    try {
      const res = await api<{ invoice_id?: string; identifier: string }>(
        "POST",
        `/api/quotes/${q.id}/convert`,
        { target: "invoice", option_id: q.approved_option_id },
      );
      await refreshAll();
      await loadFieldQuotes();
      if (res.invoice_id) navigate(`/invoices/${res.invoice_id}`);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const timeMetrics = useMemo(() => {
    if (!activeJob) return { driveMins: 0, wrenchMins: 0, driveLive: false, wrenchLive: false };
    const enRouteMs = parseIsoMs(activeJob.en_route_at);
    const startMs = parseIsoMs(activeJob.started_at);
    const doneMs = parseIsoMs(activeJob.completed_at);

    let driveMins = 0;
    let driveLive = false;
    if (enRouteMs != null) {
      const endDrive = startMs ?? (activeJob.status === "en_route" ? nowMs : null);
      if (endDrive != null && endDrive >= enRouteMs) {
        driveMins = Math.round((endDrive - enRouteMs) / 60000);
        driveLive = startMs == null && activeJob.status === "en_route";
      }
    } else if (activeJob.drive_minutes) {
      driveMins = activeJob.drive_minutes;
    }

    let wrenchMins = 0;
    let wrenchLive = false;
    if (startMs != null) {
      const endWrench = doneMs ?? (activeJob.status === "in_progress" ? nowMs : null);
      if (endWrench != null && endWrench >= startMs) {
        wrenchMins = Math.round((endWrench - startMs) / 60000);
        wrenchLive = doneMs == null && activeJob.status === "in_progress";
      }
    }

    return { driveMins, wrenchMins, driveLive, wrenchLive };
  }, [activeJob, nowMs]);

  const navUrl = activeJob ? buildNativeNavigationUrl(activeJob.lat, activeJob.lng, activeJob.address) : null;
  const lockedTechName =
    lockedTechId
      ? technicianLookup.find((t) => t.id === lockedTechId)?.name || authStatus.user?.name || "My Route"
      : null;

  return (
    <div class="field-hud-page">
      <div class="field-hud-topbar">
        <div class="field-hud-topbar-left">
          {jobId ? (
            <button type="button" class="btn btn-sm" onClick={() => navigate("/field")}>
              <ArrowLeft size={16} /> My Route
            </button>
          ) : (
            <h1>{lockedTechName ? `${lockedTechName} · Field HUD` : "Field Mode"}</h1>
          )}
        </div>
        <div class="field-hud-topbar-right">
          {trackTechId && (
            <button
              type="button"
              class={`btn btn-sm field-gps-btn is-${gpsTracker.status}`}
              onClick={() => {
                if (gpsTracker.status === "denied" || gpsTracker.status === "unavailable") {
                  gpsTracker.retry();
                } else {
                  gpsTracker.setPaused(!gpsTracker.paused);
                }
              }}
              title={
                gpsTracker.errorMessage ||
                (gpsTracker.status === "active"
                  ? `Sharing live GPS${gpsTracker.accuracyMeters != null ? ` (±${gpsTracker.accuracyMeters}m)` : ""}. Click to pause.`
                  : gpsTracker.status === "paused"
                    ? "Live GPS sharing paused. Click to resume."
                    : "Live GPS location status")
              }
            >
              <Navigation size={14} />
              <span>
                {gpsTracker.status === "active"
                  ? "GPS Live"
                  : gpsTracker.status === "requesting"
                    ? "Locating..."
                    : gpsTracker.status === "paused"
                      ? "GPS Paused"
                      : gpsTracker.status === "offline"
                        ? "GPS Queued"
                        : gpsTracker.status === "denied"
                          ? "GPS Blocked"
                          : "GPS Retry"}
              </span>
            </button>
          )}
          <PWAInstallButton compact />
          <button
            type="button"
            class="btn btn-sm field-scan-btn"
            onClick={() => setShowScanner(true)}
            title="Scan P-xxxx unit, BO-xxxx box, or equipment QR"
          >
            <QrCode size={16} />
            <span>Scan</span>
          </button>
        </div>
      </div>

      {trackTechId && (gpsTracker.status === "denied" || gpsTracker.status === "unavailable") && gpsTracker.errorMessage && (
        <div class="field-gps-banner" role="status">
          <AlertTriangle size={15} />
          <span>{gpsTracker.errorMessage}</span>
          <button type="button" class="btn btn-sm" onClick={gpsTracker.retry}>
            Retry GPS
          </button>
        </div>
      )}

      {/* ROUTE PACKET LIST VIEW (/field) */}
      {!jobId && (
        <div class="field-route-shell">
          <div class="field-filter-bar">
            {lockedTechId ? (
              <div class="field-locked-tech">
                <Wrench size={14} />
                <span>{lockedTechName}</span>
              </div>
            ) : (
              <select
                aria-label="Filter by technician"
                value={selectedTechId}
                onChange={(e) => handleTechChange((e.target as HTMLSelectElement).value)}
              >
                <option value="">All Technicians</option>
                {technicianLookup.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            )}
            <input
              type="date"
              value={date}
              onChange={(e) => setDate((e.target as HTMLInputElement).value)}
            />
          </div>

          {dayJobs.length === 0 ? (
            <div class="empty-state field-empty">
              <p>No jobs scheduled for {date}{effectiveTechId ? " for this technician" : ""}.</p>
              {!isTechRole && (
                <button type="button" class="btn btn-primary" onClick={() => navigate("/dispatch")}>
                  Open Dispatch Board
                </button>
              )}
            </div>
          ) : (
            <div class="field-job-cards">
              {dayJobs.map((job, index) => {
                const cardNav = buildNativeNavigationUrl(job.lat, job.lng, job.address);
                return (
                  <div key={job.id} class="field-route-card">
                    <button
                      type="button"
                      class="field-route-card-main"
                      onClick={() => navigate(`/field/${job.id}`)}
                    >
                      <div class="field-route-card-top">
                        <span class="field-stop-num tabular-nums">Stop {job.route_order || index + 1}</span>
                        <span class="field-route-time tabular-nums">{job.scheduled_time} · {job.duration}m</span>
                        <StatusBadge status={job.status} unassigned={!job.technician_id} />
                      </div>
                      <div class="field-route-customer">{job.customer_name || job.identifier}</div>
                      <div class="field-route-addr">
                        <MapPin size={14} /> {job.address || "No address on file"}
                      </div>
                      <div class="field-route-foot">
                        <span>
                          {job.service_type_name || "Standard Service"}
                          {effectiveTechId && job.technician_id !== effectiveTechId && (job.helper_technician_ids || []).includes(effectiveTechId) && (
                            <span class="op-inline-cue"> · Assisting</span>
                          )}
                          {(job.helper_technicians || []).length > 0 && (
                            <span class="text-muted"> · +{job.helper_technicians!.length} helper</span>
                          )}
                          {job.sla_warning?.level === "overdue" && (
                            <span class="op-inline-cue is-overdue"> · Overdue SLA</span>
                          )}
                          {job.repeat_repair_job && (
                            <span class="op-inline-cue is-repeat"> · 30d Repeat</span>
                          )}
                        </span>
                        {job.drive_minutes ? (
                          <span class="tabular-nums">{job.drive_minutes}m est. drive</span>
                        ) : null}
                      </div>
                    </button>
                    <div class="field-route-card-actions">
                      {cardNav && (
                        <a
                          href={cardNav}
                          target="_blank"
                          rel="noopener noreferrer"
                          class="btn btn-sm field-touch-btn"
                        >
                          <Navigation size={15} /> Navigate
                        </a>
                      )}
                      <button
                        type="button"
                        class="btn btn-primary btn-sm field-touch-btn"
                        onClick={() => navigate(`/field/${job.id}`)}
                      >
                        Open Packet
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Assigned Truck / Box Inventory (BO-xxxx) */}
          <section class="field-section-card" style={{ marginTop: 16 }}>
            <div class="field-section-head">
              <h3><Box size={16} /> Assigned Parts Boxes (BO-xxxx)</h3>
              <button type="button" class="btn btn-sm" onClick={() => setShowScanner(true)}>
                <QrCode size={14} /> Scan Box / P-Unit
              </button>
            </div>
            <PartsBoxesPanel technicianId={effectiveTechId || undefined} compact />
          </section>
        </div>
      )}

      {/* SINGLE-THUMB ACTIVE JOB HUD (/field/:id) */}
      {jobId && (
        loadingPacket && !activeJob ? (
          <div class="empty-state">Loading field job packet...</div>
        ) : !activeJob ? (
          <div class="empty-state">
            <p>Job packet not available offline yet. Open it once while online to cache it.</p>
            <button type="button" class="btn" onClick={() => navigate("/field")}>Back to Route</button>
          </div>
        ) : (
          <div class="field-active-layout">
            <div class="field-active-primary">
              <div class="field-job-hero">
                <div class="field-job-hero-top">
                  <span class="identifier-lg">{activeJob.identifier}</span>
                  <StatusBadge status={activeJob.status} unassigned={!activeJob.technician_id} />
                </div>
                <h2 class="field-hero-customer">{activeJob.customer_name || "Customer"}</h2>
                <div class="field-hero-meta">
                  <div>
                    <MapPin size={15} /> {activeJob.address || "No service address"}
                  </div>
                  <div class="tabular-nums">
                    <Clock size={15} /> {activeJob.scheduled_date} at {activeJob.scheduled_time} ({activeJob.duration}m)
                  </div>
                  {activeJob.customer_phone && (
                    <div>
                      <a href={`tel:${activeJob.customer_phone}`} class="field-phone-link">
                        <Phone size={15} /> {activeJob.customer_phone}
                      </a>
                    </div>
                  )}
                  {(activeJob.helper_technicians || []).length > 0 && (
                    <div>
                      <Users size={15} /> Crew: {activeJob.technician_name || "Unassigned"} +{" "}
                      {activeJob.helper_technicians!.map((h) => h.name).join(", ")}
                    </div>
                  )}
                </div>

                {(activeJob.site_access_instructions || activeJob.site_safety_notes) && (
                  <div class="field-site-alerts">
                    {activeJob.site_access_instructions && (
                      <div class="field-site-alert">
                        <strong>Access:</strong> {activeJob.site_access_instructions}
                      </div>
                    )}
                    {activeJob.site_safety_notes && (
                      <div class="field-site-alert is-safety">
                        <ShieldAlert size={15} />
                        <span><strong>Safety:</strong> {activeJob.site_safety_notes}</span>
                      </div>
                    )}
                  </div>
                )}

                <JobOperationalAlerts job={activeJob} compact />

                {activeJob.asset_id && (
                  <button
                    type="button"
                    class="field-asset-chip"
                    onClick={() => navigate(`/assets/${activeJob.asset_id}`)}
                  >
                    <Wrench size={14} />
                    <span>
                      {activeJob.asset_name || "Linked Equipment"}
                      {activeJob.asset_serial_number ? ` · S/N ${activeJob.asset_serial_number}` : ""}
                    </span>
                  </button>
                )}

                <div style={{ marginTop: "8px" }}>
                  <EntityTagsPicker
                    entityType="job"
                    entityId={activeJob.id}
                    tags={activeJob.tags}
                    label={null}
                    compact
                  />
                </div>
              </div>

              <div class="field-time-strip">
                <div class="field-time-cell">
                  <span class="field-time-label">
                    Drive Time {timeMetrics.driveLive && <span class="live-dot" />}
                  </span>
                  <strong class="field-time-val tabular-nums">{formatDurationMinutes(timeMetrics.driveMins)}</strong>
                  <small class="tabular-nums">Left {formatClockTime(activeJob.en_route_at)}</small>
                </div>
                <div class="field-time-cell">
                  <span class="field-time-label">
                    Wrench Time {timeMetrics.wrenchLive && <span class="live-dot" />}
                  </span>
                  <strong class="field-time-val tabular-nums">{formatDurationMinutes(timeMetrics.wrenchMins)}</strong>
                  <small class="tabular-nums">Started {formatClockTime(activeJob.started_at)}</small>
                </div>
                <div class="field-time-cell">
                  <span class="field-time-label">Completed</span>
                  <strong class="field-time-val tabular-nums">{formatClockTime(activeJob.completed_at)}</strong>
                  <small>{activeJob.service_type_name || "Service"}</small>
                </div>
              </div>

              <div class="field-thumb-grid">
                {navUrl ? (
                  <a
                    href={navUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="field-hud-btn tone-nav"
                  >
                    <Navigation size={20} />
                    <span>Navigate</span>
                  </a>
                ) : (
                  <button type="button" class="field-hud-btn tone-nav" disabled>
                    <Navigation size={20} />
                    <span>No Address</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={editDisabled}
                  class={`field-hud-btn tone-enroute${activeJob.status === "en_route" ? " is-active" : ""}`}
                  onClick={() => void handleStatusTap("en_route")}
                >
                  <Truck size={20} />
                  <span>On My Way</span>
                </button>

                <button
                  type="button"
                  disabled={editDisabled}
                  class={`field-hud-btn tone-start${activeJob.status === "in_progress" ? " is-active" : ""}`}
                  onClick={() => void handleStatusTap("in_progress")}
                >
                  <Play size={20} />
                  <span>Start Job</span>
                </button>

                <button
                  type="button"
                  class="field-hud-btn tone-neutral"
                  onClick={() => photoSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                >
                  <Camera size={20} />
                  <span>Add Photo</span>
                </button>

                <button
                  type="button"
                  disabled={editDisabled}
                  class="field-hud-btn tone-neutral"
                  onClick={() => setShowPartPicker((v) => !v)}
                >
                  <Package size={20} />
                  <span>Add Part</span>
                </button>

                <button
                  type="button"
                  disabled={editDisabled}
                  class={`field-hud-btn tone-complete${activeJob.status === "completed" ? " is-active" : ""}`}
                  onClick={() => {
                    setCompletionSummary(activeJob.completion_notes || "");
                    setShowCompleteSheet((v) => !v);
                  }}
                >
                  <CheckCircle2 size={20} />
                  <span>Complete</span>
                </button>
              </div>

              <div class="field-secondary-actions">
                <button
                  type="button"
                  disabled={readOnly}
                  class={`btn btn-sm${activeJob.status === "parts_pending" ? " btn-danger" : ""}`}
                  onClick={() => setShowRequestPartSheet((v) => !v)}
                >
                  <AlertTriangle size={14} /> Request Part
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => setShowServiceReport(true)}
                >
                  <Printer size={14} /> Service Report (PDF)
                </button>
                <button
                  type="button"
                  disabled={editDisabled}
                  class="btn btn-sm"
                  onClick={() => {
                    setEditingQuote(null);
                    setShowQuoteBuilder(true);
                  }}
                >
                  <FileSpreadsheet size={14} /> New Quote
                </button>
                <button
                  type="button"
                  disabled={readOnly}
                  class="btn btn-sm btn-primary"
                  onClick={() => void createInvoiceFromJob(activeJob.id)}
                >
                  <FileText size={14} /> Create Invoice
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => navigate(`/jobs/${activeJob.id}`)}
                >
                  Ticket Details
                </button>
              </div>

              <div class="field-custom-fields-wrap">
                <DynamicCustomFields
                  entityType="job"
                  values={fieldCustomDraft}
                  onChange={(next) => {
                    setFieldCustomDraft(next);
                    setFieldCustomDirty(true);
                  }}
                  coreValues={{
                    customer_name: activeJob.customer_name || "",
                    scheduled_date: activeJob.scheduled_date,
                    scheduled_time: activeJob.scheduled_time,
                    service_type: activeJob.service_type_name || "",
                    priority: activeJob.priority,
                    address: activeJob.address,
                    duration: activeJob.duration,
                    price: activeJob.price,
                    notes: activeJob.notes,
                    completion_notes: activeJob.completion_notes,
                  }}
                  assignedTags={activeJob.tags || []}
                  readOnly={editDisabled}
                  title="Job Custom Fields"
                />
                {fieldCustomDirty && !editDisabled && (
                  <div style={{ marginTop: "8px", display: "flex", gap: "8px" }}>
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      disabled={savingFieldCustom}
                      onClick={async () => {
                        setSavingFieldCustom(true);
                        try {
                          await updateJob(activeJob.id, { custom_fields: fieldCustomDraft });
                          setFieldCustomDirty(false);
                        } catch (err) {
                          setError((err as Error).message);
                        } finally {
                          setSavingFieldCustom(false);
                        }
                      }}
                    >
                      {savingFieldCustom ? "Saving..." : "Save Custom Fields"}
                    </button>
                  </div>
                )}
              </div>

              {showRequestPartSheet && (
                <form class="field-sheet" onSubmit={(e) => void handleRequestPart(e)}>
                  <h3>Request Out-of-Stock Part</h3>
                  <p class="text-muted" style={{ fontSize: "12px", margin: "0 0 8px" }}>
                    Sets {activeJob.identifier} to <strong>Parts Pending</strong> and adds this part to the office Parts Order Queue.
                  </p>
                  <select
                    value={reqPartMatId}
                    onChange={(e) => {
                      const mid = (e.target as HTMLSelectElement).value;
                      const mat = materials.find((m) => m.id === mid);
                      setReqPartMatId(mid);
                      if (mat) {
                        setReqPartName(mat.name);
                        setReqPartNumber(mat.part_number || mat.sku || "");
                      }
                    }}
                  >
                    <option value="">Select catalog part or enter custom below...</option>
                    {materials.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} {m.part_number || m.sku ? `(${m.part_number || m.sku})` : ""}
                      </option>
                    ))}
                  </select>
                  <div class="field-part-row">
                    <input
                      type="text"
                      required
                      placeholder="Part name *"
                      value={reqPartName}
                      onInput={(e) => setReqPartName((e.target as HTMLInputElement).value)}
                    />
                    <input
                      type="number"
                      min="0.1"
                      step="0.1"
                      value={reqPartQty}
                      onInput={(e) => setReqPartQty((e.target as HTMLInputElement).value)}
                      style={{ width: "74px" }}
                    />
                  </div>
                  <input
                    type="text"
                    placeholder="OEM Part Number (optional)"
                    value={reqPartNumber}
                    onInput={(e) => setReqPartNumber((e.target as HTMLInputElement).value)}
                  />
                  <input
                    type="text"
                    placeholder="Notes for office purchasing..."
                    value={reqPartNotes}
                    onInput={(e) => setReqPartNotes((e.target as HTMLInputElement).value)}
                  />
                  <div class="field-sheet-actions">
                    <button type="button" class="btn" onClick={() => setShowRequestPartSheet(false)}>Cancel</button>
                    <button type="submit" class="btn btn-primary" disabled={submittingPartReq || !reqPartName.trim()}>
                      {submittingPartReq ? "Sending..." : "Queue Part Order"}
                    </button>
                  </div>
                </form>
              )}

              {showCompleteSheet && (
                <div class="field-sheet">
                  <h3>Complete {activeJob.identifier}</h3>
                  <label class="field-label-with-lock" style={{ fontSize: "12.5px", fontWeight: 600 }}>
                    <span>Completion Summary</span>
                    {!canEditCompletionNotes && (
                      <span class="field-lock-hint"><Lock size={11} /> Read-only</span>
                    )}
                  </label>
                  <textarea
                    rows={3}
                    class={!canEditCompletionNotes ? "is-field-locked" : undefined}
                    disabled={!canEditCompletionNotes}
                    value={completionSummary}
                    onInput={(e) => setCompletionSummary((e.target as HTMLTextAreaElement).value)}
                    placeholder="Completion summary for customer / office..."
                  />
                  <div class="field-sheet-signature">
                    <div class="signature-section-subhead">
                      <PenTool size={14} /> Customer Sign-Off (optional)
                    </div>
                    <SignaturePad
                      compact
                      signature={activeJob.signature}
                      defaultSignerName={activeJob.customer_name || ""}
                      disabled={editDisabled}
                      canClear={!readOnly}
                      onSave={(payload) => saveJobSignature(activeJob.id, payload)}
                      onClear={() => clearJobSignature(activeJob.id)}
                      onDraftChange={setPendingSignatureDraft}
                    />
                  </div>
                  <div class="field-sheet-actions">
                    <button type="button" class="btn" onClick={() => setShowCompleteSheet(false)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      class="btn btn-primary"
                      onClick={() => void handleStatusTap("completed")}
                    >
                      <CheckCircle2 size={16} /> Confirm Complete
                    </button>
                  </div>
                </div>
              )}

              {showPartPicker && (
                <form class="field-sheet" onSubmit={handleAddPart}>
                  <div class="field-sheet-head">
                    <h3>Log Part Used</h3>
                    <button type="button" class="btn btn-sm" onClick={() => setShowScanner(true)}>
                      <QrCode size={14} /> Scan QR
                    </button>
                  </div>
                  <div class="field-part-row">
                    <select
                      value={partMaterialId}
                      onChange={(e) => setPartMaterialId((e.target as HTMLSelectElement).value)}
                      required
                    >
                      <option value="">Select part...</option>
                      {materials.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.part_number ? `[${m.part_number}] ` : ""}{m.name}
                          {canViewCosts && m.unit_cost != null ? ` — $${m.unit_cost}/${m.unit}` : ""}
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      min="0.1"
                      step="0.1"
                      value={partQty}
                      onInput={(e) => setPartQty((e.target as HTMLInputElement).value)}
                      style={{ width: "80px" }}
                    />
                  </div>
                  <div class="field-sheet-actions">
                    <button type="button" class="btn" onClick={() => setShowPartPicker(false)}>
                      Cancel
                    </button>
                    <button type="submit" class="btn btn-primary" disabled={!partMaterialId}>
                      Add Part
                    </button>
                  </div>
                </form>
              )}
            </div>

            <div class="field-active-secondary">
              {/* On-Site Good-Better-Best Estimates & Invoicing */}
              <section class="field-section-card">
                <div class="field-section-head">
                  <h3><FileSpreadsheet size={16} /> Estimates &amp; Options ({jobQuotes.length})</h3>
                  <button
                    type="button"
                    class="btn btn-sm btn-primary"
                    disabled={editDisabled}
                    onClick={() => {
                      setEditingQuote(null);
                      setShowQuoteBuilder(true);
                    }}
                  >
                    <Plus size={14} /> Build Estimate
                  </button>
                </div>
                {quoteNotice && (
                  <p class="text-success" style={{ fontSize: 12.5, margin: "0 0 8px" }}>{quoteNotice}</p>
                )}
                {jobQuotes.length === 0 ? (
                  <p class="text-muted">No estimates built for this visit yet. Tap Build Estimate to present Good-Better-Best options on site (works offline).</p>
                ) : (
                  <div class="field-parts-list">
                    {jobQuotes.map((q) => {
                      const isPending = q.id.startsWith("offline-");
                      const approved = q.options.find((o) => o.id === q.approved_option_id);
                      const priceRange =
                        q.options.length > 0
                          ? `$${Math.min(...q.options.map((o) => o.total)).toFixed(0)}–$${Math.max(...q.options.map((o) => o.total)).toFixed(0)}`
                          : "—";
                      return (
                        <div key={q.id} class="field-quote-row">
                          <div class="field-quote-info">
                            <div>
                              <span class="identifier">{q.identifier}</span>{" "}
                              <strong>{q.title}</strong>
                            </div>
                            <div class="text-muted tabular-nums" style={{ fontSize: 12 }}>
                              {isPending ? "Queued offline" : q.status.toUpperCase()} · {q.options.length} option{q.options.length === 1 ? "" : "s"} ({priceRange})
                              {approved ? ` · Approved ${approved.name} ($${approved.total.toFixed(2)})` : ""}
                            </div>
                          </div>
                          <div class="action-btns" style={{ flexWrap: "wrap" }}>
                            {!isPending && q.status !== "converted" && (
                              <button
                                type="button"
                                class="btn btn-sm"
                                onClick={() => {
                                  setEditingQuote(q);
                                  setShowQuoteBuilder(true);
                                }}
                              >
                                <Edit3 size={13} /> Edit
                              </button>
                            )}
                            <button type="button" class="btn btn-sm" onClick={() => setPresentingQuote(q)}>
                              <MonitorPlay size={13} /> Present
                            </button>
                            {!isPending && !readOnly && (
                              <button type="button" class="btn btn-sm" onClick={() => void handleSendFieldQuote(q)}>
                                <Send size={13} /> Send
                              </button>
                            )}
                            {approved && !q.converted_invoice_id && !readOnly && !isPending && (
                              <button
                                type="button"
                                class="btn btn-sm btn-primary"
                                onClick={() => void handleConvertQuoteToInvoice(q)}
                              >
                                <FileText size={13} /> Invoice
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section class="field-section-card">
                <h3>
                  <CheckSquare size={16} /> Checklist ({(activeJob.checklist || []).filter((c) => c.checked).length}/
                  {(activeJob.checklist || []).length})
                </h3>
                <div class="field-checklist">
                  {(activeJob.checklist || []).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      class={`field-check-row${item.checked ? " is-done" : ""}`}
                      disabled={editDisabled || item.id.startsWith("offline-")}
                      onClick={() => void toggleChecklistItem(item.id)}
                    >
                      {item.checked ? <CheckSquare size={20} color="var(--success)" /> : <Square size={20} />}
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
                <form class="field-inline-form" onSubmit={handleAddCheck}>
                  <input
                    type="text"
                    disabled={editDisabled}
                    value={newCheckLabel}
                    onInput={(e) => setNewCheckLabel((e.target as HTMLInputElement).value)}
                    placeholder="Add checklist step..."
                  />
                  <button type="submit" class="btn btn-sm" disabled={editDisabled || !newCheckLabel.trim()}>
                    <Plus size={15} />
                  </button>
                </form>
              </section>

              <section class="field-section-card">
                <PartsBoxesPanel jobId={activeJob.id} compact onChanged={() => selectJob(activeJob.id)} />
              </section>

              <section class="field-section-card">
                <div class="field-section-head">
                  <h3><Package size={16} /> Parts Logged ({(activeJob.job_materials || []).length})</h3>
                  <button type="button" class="btn btn-sm" onClick={() => setShowPartPicker(true)}>
                    <Plus size={14} /> Add
                  </button>
                </div>
                {(activeJob.job_materials || []).length === 0 ? (
                  <p class="text-muted">No parts logged on this visit yet.</p>
                ) : (
                  <div class="field-parts-list">
                    {(activeJob.job_materials || []).map((jm) => (
                      <div key={jm.id} class="field-part-item">
                        <div>
                          {jm.unit_code && <span class="mono-num text-bold">{jm.unit_code} · </span>}
                          <strong>{jm.material_part_number || jm.material_name || "Material"}</strong>
                          {jm.material_part_number && jm.material_name && (
                            <span class="text-muted"> · {jm.material_name}</span>
                          )}
                        </div>
                        <span class="tabular-nums">
                          {jm.quantity} {jm.material_unit}
                          {canViewCosts && jm.unit_cost != null ? ` · $${(jm.quantity * Number(jm.unit_cost)).toFixed(2)}` : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section class="field-section-card" ref={photoSectionRef}>
                <h3><Camera size={16} /> Job Photos ({(activeJob.photos || []).length})</h3>
                <PhotoCapturePanel
                  compact
                  photos={activeJob.photos || []}
                  onUpload={(payload) => addJobPhoto(activeJob.id, { ...payload, asset_id: activeJob.asset_id })}
                  onDelete={(photoId) => deleteJobPhoto(photoId)}
                />
              </section>

              <section class="field-section-card">
                <h3>Team Chat &amp; Customer Updates</h3>
                <JobCommsPanel
                  compact
                  jobId={activeJob.id}
                  jobIdentifier={activeJob.identifier}
                  customerName={activeJob.customer_name}
                  initialAudience="internal"
                />
              </section>

              <section class="field-section-card">
                <h3>Technician Notes</h3>
                <VoiceNoteInput
                  compact
                  onSubmitNote={(content) => addJobNote(activeJob.id, content)}
                />
                {(activeJob.job_notes || []).length > 0 && (
                  <div class="notes-list" style={{ marginTop: "12px" }}>
                    {(activeJob.job_notes || []).map((note) => (
                      <div key={note.id} class="note-item">
                        <div class="note-content">{note.content}</div>
                        <div class="note-meta">
                          <span>{new Date(note.created_at).toLocaleString()}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section class="field-section-card">
                <h3><PenTool size={16} /> Customer Sign-Off</h3>
                <SignaturePad
                  compact
                  signature={activeJob.signature}
                  defaultSignerName={activeJob.customer_name || ""}
                  disabled={editDisabled}
                  canClear={!readOnly}
                  onSave={(payload) => saveJobSignature(activeJob.id, payload)}
                  onClear={() => clearJobSignature(activeJob.id)}
                />
              </section>
            </div>
          </div>
        )
      )}

      {showScanner && (
        <BarcodeScannerModal
          onClose={() => setShowScanner(false)}
          onSelectAsset={handleScannerAsset}
          onSelectMaterial={(mat) => void handleScannerMaterial(mat)}
          onSelectUnit={
            activeJob
              ? async (unit) => {
                  try {
                    const queued = await usePartUnitOffline(unit.id, {
                      job_id: activeJob.id,
                      asset_id: activeJob.asset_id,
                      material_id: unit.material_id,
                      unit_code: unit.unit_code,
                    });
                    if (queued) {
                      setQuoteNotice(`${unit.unit_code} marked Used (queued offline).`);
                    }
                  } catch (err) {
                    setError((err as Error).message);
                  }
                }
              : undefined
          }
          onSelectBox={(box) => void handleScannerBox(box)}
          onBoxUpdated={activeJob ? () => selectJob(activeJob.id) : undefined}
        />
      )}
      {scannedBox && (
        <PartsBoxActionModal
          box={scannedBox}
          locations={boxLocations}
          onClose={() => setScannedBox(null)}
          onCompleted={activeJob ? () => selectJob(activeJob.id) : async () => {}}
        />
      )}
      {showServiceReport && activeJob && (
        <ServiceReportModal
          job={activeJob}
          branding={workspace}
          onClose={() => setShowServiceReport(false)}
        />
      )}
      {showQuoteBuilder && activeJob && (
        <QuoteBuilderModal
          editingQuote={editingQuote}
          initialCustomerId={activeJob.customer_id}
          initialJobId={activeJob.id}
          initialAssetId={activeJob.asset_id}
          pricebook={pricebook}
          onClose={() => {
            setShowQuoteBuilder(false);
            setEditingQuote(null);
          }}
          onSaved={async (res) => {
            setQuoteNotice(
              res.offlineQueued
                ? "Estimate saved offline — will sync automatically."
                : `${editingQuote ? "Updated" : "Saved"} ${res.quote?.identifier || "estimate"}.`,
            );
            await loadFieldQuotes();
          }}
        />
      )}
      {presentingQuote && (
        <QuotePresentationModal
          quote={presentingQuote}
          onApprove={handleApproveFieldQuote}
          onClose={() => setPresentingQuote(null)}
        />
      )}
    </div>
  );
}
