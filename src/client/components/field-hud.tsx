import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  AlertTriangle,
  ArrowLeft,
  Box,
  Calendar,
  Camera,
  CheckCircle2,
  CheckSquare,
  Clock,
  CloudOff,
  CreditCard,
  Edit3,
  FileSpreadsheet,
  FileText,
  Lock,
  MapPin,
  MessageSquare,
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
  SlidersHorizontal,
  Square,
  StopCircle,
  Truck,
  Users,
  Wrench,
  XCircle,
} from "lucide-preact";
import { api, OfflineError } from "../api";
import { calendarDate } from "../calendar";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { useBackHandler } from "../hooks/use-back-layer";
import { useSharedTechLocation, useTechLocationTracker } from "../hooks/use-tech-location-tracker";
import { applyOutboxToQuotes, enqueueOfflineMutation, isOfflineOutboxSupported } from "../offline";
import { isFieldScopedSession } from "../../shared/permissions";
import { TicketPaymentSection, type TicketBillingSummary } from "./ticket-payment-section";
import { BillingProgressStrip } from "./billing-progress-strip";
import { InvoiceEditorPanel } from "./invoice-editor-panel";
import type {
  Asset,
  Invoice,
  Job,
  JobStatus,
  Material,
  PartsBox,
  PricebookItem,
  QuoteRecord,
  StockLocation,
  TicketStatus,
} from "../types";
import { StatusBadge } from "./status-badge";
import { PortalModal } from "./portal-modal";
import { VoiceNoteInput } from "./voice-note-input";
import { PhotoCapturePanel } from "./photo-capture";
import { BarcodeScannerModal } from "./barcode-scanner-modal";
import { PWAInstallButton } from "./pwa-install-button";
import { SignaturePad } from "./signature-pad";
import { ServiceReportModal } from "./service-report-modal";
import { ServiceReportCard } from "./service-report-card";
import { PartsBoxesPanel, PartsBoxActionModal } from "./parts-boxes-panel";
import { QuoteBuilderModal, QuotePresentationModal } from "./quotes-view";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import { JobCommsPanel } from "./job-comms-panel";
import { JobOperationalAlerts } from "./job-operational-alerts";
import { buildNativeNavigationUrl } from "../maps/google-loader";
import {
  formatJobNavigationAddress,
  formatScheduledTimeDisplay,
  getHudCardFieldChips,
} from "../lib/field-hud-format";
import {
  computeWrenchTimeMetrics,
  formatWrenchDuration,
} from "../utils/wrench-timer";

const STORAGE_TECH_KEY = "rikin:field-tech-id";
export const OPEN_NEEDS_REVIEW_EVENT = "rikin:open-needs-review";

function createClientMutationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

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

interface VanStockMatrixItem {
  id: string;
  name: string;
  sku: string;
  part_number: string;
  unit: string;
  retail_price?: number;
  unit_cost?: number;
  in_stock: number;
  by_location: Record<string, number>;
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
    customization,
    hasPermission,
    canEditCoreField,
    getCoreFieldMeta,
    setError,
  } = useApp();
  const { isOffline, readOnly, canEditOffline } = useConnectivity();
  const editDisabled = readOnly && !canEditOffline;
  const canEditCompletionNotes = canEditCoreField("job", "completion_notes");
  const warrantyBillingEnabled = Boolean(workspace?.warranty_billing_enabled);
  const warrantyMeta = getCoreFieldMeta("job", "warranty_claim_number");
  const approvalMeta = getCoreFieldMeta("job", "approval_number");

  const canViewPartCost = hasPermission("action.view_part_cost");
  const canCreateInvoice = hasPermission("tab.jobs") || hasPermission("action.quotes.create_send");
  const isTechRole = authStatus.rbacEnabled && isFieldScopedSession(authStatus.user);
  const lockedTechId = isTechRole ? authStatus.user?.technicianId || null : null;

  const [selectedTechId, setSelectedTechId] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_TECH_KEY) || "";
    } catch {
      return "";
    }
  });
  const effectiveTechId = lockedTechId || selectedTechId;
  const sharedGps = useSharedTechLocation();
  const trackTechId = authStatus.rbacEnabled
    ? authStatus.authenticated
      ? authStatus.user?.technicianId || null
      : null
    : effectiveTechId || null;
  const useAppWideGps = Boolean(sharedGps?.trackedTechnicianId && sharedGps.trackedTechnicianId === trackTechId);
  const hudGpsMode = workspace?.field_gps_tracking_mode || "clocked_in_only";
  const hudHasEnRoute = Boolean(
    trackTechId &&
      jobs.some((j) => j.technician_id === trackTechId && j.status === "en_route"),
  );
  const hudGpsAllowed =
    hudGpsMode === "off"
      ? false
      : hudGpsMode === "en_route_only"
        ? hudHasEnRoute
        : true;
  const localGpsTracker = useTechLocationTracker({
    enabled: Boolean(!useAppWideGps && trackTechId && hudGpsAllowed),
    technicianId: !useAppWideGps ? trackTechId : null,
    isOnline: !isOffline,
  });
  const gpsTracker = useAppWideGps && sharedGps ? sharedGps : localGpsTracker;
  const [showGpsPermissionHint, setShowGpsPermissionHint] = useState(false);

  const [date, setDate] = useState(() => calendarDate(new Date()));
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [hudNotice, setHudNotice] = useState<string | null>(null);
  const [timerError, setTimerError] = useState<string | null>(null);
  const [showWrenchEdit, setShowWrenchEdit] = useState(false);
  const [wrenchEditHours, setWrenchEditHours] = useState("0");
  const [wrenchEditMins, setWrenchEditMins] = useState("0");
  const [wrenchEditNote, setWrenchEditNote] = useState("");
  const [wrenchEditBusy, setWrenchEditBusy] = useState(false);
  const [wrenchEditError, setWrenchEditError] = useState<string | null>(null);
  const [issueNotesExpanded, setIssueNotesExpanded] = useState(false);

  // Admin-configurable ticket statuses
  const [ticketStatuses, setTicketStatuses] = useState<TicketStatus[]>([]);
  const [showStatusPicker, setShowStatusPicker] = useState(false);
  const [selectedTransitionStatus, setSelectedTransitionStatus] = useState<TicketStatus | null>(null);
  const [statusModalNote, setStatusModalNote] = useState("");
  const [statusModalError, setStatusModalError] = useState<string | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState(() => calendarDate(new Date(Date.now() + 86400_000)));
  const [rescheduleTime, setRescheduleTime] = useState("09:00");
  const [showInvoicePromptAfterComplete, setShowInvoicePromptAfterComplete] = useState(false);

  // Complete modal state
  const [completionSummary, setCompletionSummary] = useState("");
  const [showCompleteModal, setShowCompleteModal] = useState(false);
  const [completeTargetStatus, setCompleteTargetStatus] = useState<TicketStatus | null>(null);
  const [pendingSignatureDraft, setPendingSignatureDraft] = useState<{
    signer_name: string;
    signature_data: string;
  } | null>(null);

  // Add Part modal (assigned van stock)
  const [showPartPicker, setShowPartPicker] = useState(false);
  const [vanLocations, setVanLocations] = useState<StockLocation[]>([]);
  const [vanStockItems, setVanStockItems] = useState<VanStockMatrixItem[]>([]);
  const [assignedVanId, setAssignedVanId] = useState<string | null>(null);
  const [partSearch, setPartSearch] = useState("");
  const [partMaterialId, setPartMaterialId] = useState("");
  const [partQty, setPartQty] = useState("1");
  const [partModalError, setPartModalError] = useState<string | null>(null);
  const [showAllCatalogParts, setShowAllCatalogParts] = useState(false);

  // Request Part modal
  const [showRequestPartModal, setShowRequestPartModal] = useState(false);
  const [reqPartSearch, setReqPartSearch] = useState("");
  const [reqPartMatId, setReqPartMatId] = useState("");
  const [reqPartName, setReqPartName] = useState("");
  const [reqPartNumber, setReqPartNumber] = useState("");
  const [reqPartModel, setReqPartModel] = useState("");
  const [reqPartSerial, setReqPartSerial] = useState("");
  const [reqPartQty, setReqPartQty] = useState("1");
  const [reqPartUrgency, setReqPartUrgency] = useState<"low" | "normal" | "high" | "urgent">("normal");
  const [reqPartNotes, setReqPartNotes] = useState("");
  const [reqSetWaitingParts, setReqSetWaitingParts] = useState(true);
  const [reqModalError, setReqModalError] = useState<string | null>(null);

  // Misc modals
  const [showScanner, setShowScanner] = useState(false);
  const [newCheckLabel, setNewCheckLabel] = useState("");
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
  const [fieldCustomDraft, setFieldCustomDraft] = useState<Record<string, unknown>>({});
  const [fieldCustomDirty, setFieldCustomDirty] = useState(false);
  const [savingFieldCustom, setSavingFieldCustom] = useState(false);
  const [warrantyClaimDraft, setWarrantyClaimDraft] = useState("");
  const [approvalNumberDraft, setApprovalNumberDraft] = useState("");
  const [savingWarrantyFields, setSavingWarrantyFields] = useState(false);
  const [savedWarrantyFields, setSavedWarrantyFields] = useState(false);

  // Unified billing pipeline state (in-place Draft editor + adaptive CTA)
  const [billingSummary, setBillingSummary] = useState<TicketBillingSummary>({
    invoices: [],
    draft_invoices: [],
    balance_due_cents: 0,
    payment_status: "unpaid",
  });
  const [paymentRefreshKey, setPaymentRefreshKey] = useState(0);
  const [draftModalInvoiceId, setDraftModalInvoiceId] = useState<string | null>(null);
  const [draftModalInvoice, setDraftModalInvoice] = useState<Invoice | null>(null);
  const [draftModalLoading, setDraftModalLoading] = useState(false);
  const [pendingCollectInvoiceId, setPendingCollectInvoiceId] = useState<string | null>(null);

  const handleBillingSummaryLoaded = useCallback((summary: TicketBillingSummary) => {
    setBillingSummary(summary);
  }, []);

  const handleConsumeOpenCollect = useCallback(() => {
    setPendingCollectInvoiceId(null);
  }, []);

  useEffect(() => {
    if (!draftModalInvoiceId) {
      setDraftModalInvoice(null);
      setDraftModalLoading(false);
      return;
    }
    let cancelled = false;
    setDraftModalLoading(true);
    void api<{ invoice: Invoice }>("GET", `/api/invoices/${encodeURIComponent(draftModalInvoiceId)}`)
      .then((res) => {
        if (!cancelled) setDraftModalInvoice(res.invoice || null);
      })
      .catch((err) => {
        if (!cancelled) {
          setError((err as Error).message || "Unable to load draft invoice.");
          setDraftModalInvoiceId(null);
        }
      })
      .finally(() => {
        if (!cancelled) setDraftModalLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [draftModalInvoiceId, setError]);

  useEffect(() => {
    setBillingSummary({
      invoices: [],
      draft_invoices: [],
      balance_due_cents: 0,
      payment_status: "unpaid",
    });
    setDraftModalInvoiceId(null);
    setDraftModalInvoice(null);
    setPendingCollectInvoiceId(null);
  }, [jobId]);

  const photoSectionRef = useRef<HTMLDivElement>(null);

  useBackHandler(Boolean(jobId), () => {
    navigate("/field");
    return true;
  });

  // Timer interval is managed below right after timeMetrics so it clears immediately when stopped or completed.

  // Load admin-configured ticket statuses & van stock
  const loadWorkflowLookups = useCallback(async () => {
    try {
      const [statusRes, stockRes] = await Promise.all([
        api<{ statuses: TicketStatus[] }>("GET", "/api/ticket-statuses").catch(() => ({ statuses: [] as TicketStatus[] })),
        api<{
          locations: StockLocation[];
          items: VanStockMatrixItem[];
          assigned_location_id: string | null;
        }>("GET", "/api/inventory/stock").catch(() => ({
          locations: [] as StockLocation[],
          items: [] as VanStockMatrixItem[],
          assigned_location_id: null,
        })),
      ]);
      if (statusRes.statuses.length > 0) setTicketStatuses(statusRes.statuses);
      setVanLocations(stockRes.locations || []);
      setVanStockItems(stockRes.items || []);
      setAssignedVanId(stockRes.assigned_location_id || null);
    } catch {
      // Offline fallback uses cached catalog
    }
  }, []);

  useEffect(() => {
    void loadWorkflowLookups();
  }, [loadWorkflowLookups]);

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
    setIssueNotesExpanded(false);
  }, [activeJob?.id, activeJob?.updated_at]);

  useEffect(() => {
    setWarrantyClaimDraft(activeJob?.warranty_claim_number || "");
    setApprovalNumberDraft(activeJob?.approval_number || "");
    setSavedWarrantyFields(false);
  }, [activeJob?.id, activeJob?.warranty_claim_number, activeJob?.approval_number]);

  const warrantyClaimBaseline = activeJob?.warranty_claim_number || "";
  const approvalNumberBaseline = activeJob?.approval_number || "";
  const canEditWarrantyField = !editDisabled && warrantyMeta.can_edit && !warrantyMeta.is_hidden;
  const canEditApprovalField = !editDisabled && approvalMeta.can_edit && !approvalMeta.is_hidden;
  const warrantyFieldsDirty =
    (canEditWarrantyField && warrantyClaimDraft !== warrantyClaimBaseline) ||
    (canEditApprovalField && approvalNumberDraft !== approvalNumberBaseline);

  const handleSaveWarrantyFields = async () => {
    if (!activeJob || editDisabled || savingWarrantyFields || !warrantyFieldsDirty) return;
    setSavingWarrantyFields(true);
    try {
      const patch: Partial<Job> = {};
      if (canEditWarrantyField && warrantyClaimDraft !== warrantyClaimBaseline) {
        patch.warranty_claim_number = warrantyClaimDraft.trim();
      }
      if (canEditApprovalField && approvalNumberDraft !== approvalNumberBaseline) {
        patch.approval_number = approvalNumberDraft.trim();
      }
      if (Object.keys(patch).length === 0) return;
      await updateJob(activeJob.id, patch);
      setSavedWarrantyFields(true);
      window.setTimeout(() => setSavedWarrantyFields(false), 2000);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingWarrantyFields(false);
    }
  };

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

  const pendingJobMutations = useMemo(() => {
    if (!activeJob) return [];
    return outboxMutations.filter((m) => m.entityKey === `job:${activeJob.id}`);
  }, [activeJob, outboxMutations]);

  const selectableStatuses = useMemo(
    () => ticketStatuses.filter((s) => s.is_active && (isTechRole ? s.tech_selectable : true)),
    [ticketStatuses, isTechRole],
  );

  // Resolve technician's assigned van for Add Part modal
  const activeTechVanId = useMemo(() => {
    if (assignedVanId) return assignedVanId;
    const techId = activeJob?.technician_id || effectiveTechId;
    if (techId) {
      const match = vanLocations.find((l) => l.type === "van" && l.technician_id === techId);
      if (match) return match.id;
    }
    return vanLocations.find((l) => l.type === "van")?.id || null;
  }, [assignedVanId, activeJob?.technician_id, effectiveTechId, vanLocations]);

  const activeTechVanName = useMemo(
    () => vanLocations.find((l) => l.id === activeTechVanId)?.name || "Assigned Van",
    [vanLocations, activeTechVanId],
  );

  const vanPickerItems = useMemo(() => {
    const q = partSearch.trim().toLowerCase();
    const source: VanStockMatrixItem[] =
      vanStockItems.length > 0
        ? vanStockItems
        : materials.map((m) => ({
            id: m.id,
            name: m.name,
            sku: m.sku || "",
            part_number: m.part_number || "",
            unit: m.unit,
            retail_price: m.retail_price,
            unit_cost: m.unit_cost,
            in_stock: m.in_stock,
            by_location: {},
          }));
    return source
      .filter((item) => {
        const vanQty = activeTechVanId ? Number(item.by_location?.[activeTechVanId] || 0) : item.in_stock;
        if (!showAllCatalogParts && activeTechVanId && vanStockItems.length > 0 && vanQty <= 0) {
          return false;
        }
        if (!q) return true;
        return (
          item.name.toLowerCase().includes(q) ||
          item.part_number.toLowerCase().includes(q) ||
          item.sku.toLowerCase().includes(q)
        );
      })
      .map((item) => ({
        ...item,
        van_qty: activeTechVanId ? Number(item.by_location?.[activeTechVanId] || 0) : item.in_stock,
      }));
  }, [vanStockItems, materials, activeTechVanId, showAllCatalogParts, partSearch]);

  // Submit a ticket status transition via POST /api/tickets/:id/status (online + offline-safe)
  const submitStatusTransition = async (
    targetStatus: TicketStatus,
    opts?: { note?: string; reschedule_date?: string; scheduled_time?: string; completion_notes?: string },
  ) => {
    if (!activeJob || editDisabled || busyAction) return;
    setBusyAction(`status:${targetStatus.id}`);
    setStatusModalError(null);
    setHudNotice(null);
    const mutationId = createClientMutationId();
    const occurredAt = new Date().toISOString();
    const payload = {
      status_id: targetStatus.id,
      status_key: targetStatus.key,
      expected_status_id: activeJob.status_id || undefined,
      note: opts?.note?.trim() || undefined,
      reschedule_date: opts?.reschedule_date || undefined,
      scheduled_time: opts?.scheduled_time || undefined,
      completion_notes: opts?.completion_notes || undefined,
      client_mutation_id: mutationId,
      occurred_at: occurredAt,
    };

    try {
      if (targetStatus.system_effect === "completed" && pendingSignatureDraft && !activeJob.signature) {
        await saveJobSignature(activeJob.id, {
          signer_name: pendingSignatureDraft.signer_name,
          signature_data: pendingSignatureDraft.signature_data,
          signed_at: occurredAt,
        });
      }

      const queueOffline = async () => {
        await enqueueOfflineMutation({
          method: "POST",
          url: `/api/tickets/${activeJob.id}/status`,
          body: payload,
          idempotencyKey: mutationId,
          entityKey: `job:${activeJob.id}`,
          label: `Set status to ${targetStatus.label}`,
        });
        setHudNotice(`Status "${targetStatus.label}" queued offline — will sync automatically.`);
      };

      if (!navigator.onLine && isOfflineOutboxSupported()) {
        await queueOffline();
      } else {
        try {
          const res = await api<{
            ok: boolean;
            sync_conflict?: boolean;
            prompts_invoice?: boolean;
          }>("POST", `/api/tickets/${activeJob.id}/status`, payload);
          await selectJob(activeJob.id);
          await refreshAll().catch(() => undefined);
          if (res.sync_conflict) {
            setHudNotice("Status recorded with a sync conflict — review in Needs Review.");
          } else {
            setHudNotice(`Status updated to ${targetStatus.label}.`);
            if (res.prompts_invoice && canCreateInvoice) {
              setShowInvoicePromptAfterComplete(true);
            }
          }
        } catch (err) {
          if (err instanceof OfflineError && err.kind === "write" && isOfflineOutboxSupported()) {
            await queueOffline();
          } else {
            throw err;
          }
        }
      }

      setShowCompleteModal(false);
      setShowStatusPicker(false);
      setSelectedTransitionStatus(null);
      setStatusModalNote("");
      setCompletionSummary("");
      setPendingSignatureDraft(null);
    } catch (err) {
      const msg = (err as Error).message || "Could not update ticket status";
      setStatusModalError(msg);
      setError(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handlePickStatusFromModal = (st: TicketStatus) => {
    setStatusModalError(null);
    setStatusModalNote("");
    if (st.system_effect === "completed") {
      setShowStatusPicker(false);
      setCompleteTargetStatus(st);
      setCompletionSummary(activeJob?.completion_notes || "");
      setShowCompleteModal(true);
      return;
    }
    if (st.system_effect === "rescheduled") {
      setShowStatusPicker(false);
      setRescheduleDate(activeJob?.scheduled_date || calendarDate(new Date(Date.now() + 86400_000)));
      setRescheduleTime(activeJob?.scheduled_time || "09:00");
      setSelectedTransitionStatus(st);
      return;
    }
    if (st.system_effect === "cancelled" || st.requires_note) {
      setShowStatusPicker(false);
      setSelectedTransitionStatus(st);
      return;
    }
    void submitStatusTransition(st);
  };

  // Legacy quick buttons (On My Way / Start Job) still work smoothly with loading lock
  const handleQuickStatus = async (nextStatus: JobStatus) => {
    if (!activeJob || editDisabled || busyAction) return;
    if (nextStatus === "in_progress") {
      const inProg = ticketStatuses.find((s) => s.is_active && s.system_effect === "in_progress");
      if (inProg) {
        await submitStatusTransition(inProg);
        return;
      }
    }
    setBusyAction(`quick:${nextStatus}`);
    const nowIso = new Date().toISOString();
    const patch: Partial<Job> = { status: nextStatus };
    if (nextStatus === "en_route" && !activeJob.en_route_at) patch.en_route_at = nowIso;
    if (nextStatus === "in_progress" && !activeJob.started_at) patch.started_at = nowIso;
    try {
      await updateJob(activeJob.id, patch);
      setHudNotice(nextStatus === "en_route" ? "Marked On My Way." : "Job started.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(null);
    }
  };

  // Timer metrics & active session (UTC-aware, Safeguard #1 no legacy double-counting)
  const timeMetrics = useMemo(
    () => computeWrenchTimeMetrics(activeJob, nowMs),
    [activeJob, nowMs],
  );
  const activeTimerLog = timeMetrics.activeTimerLog;

  // Run live tick interval ONLY while Drive Time or Wrench Time is actively running
  useEffect(() => {
    if (!timeMetrics.driveLive && !timeMetrics.wrenchLive) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, [timeMetrics.driveLive, timeMetrics.wrenchLive, activeJob?.id]);

  useEffect(() => {
    setTimerError(null);
  }, [activeJob?.id]);

  const canEditWrenchTime =
    !authStatus.rbacEnabled ||
    Boolean(authStatus.user?.isSystemAdmin) ||
    authStatus.user?.role === "admin" ||
    authStatus.user?.role === "dispatcher";

  const openWrenchEditModal = () => {
    const total = Math.max(0, Math.round(timeMetrics.wrenchMins));
    setWrenchEditHours(String(Math.floor(total / 60)));
    setWrenchEditMins(String(total % 60));
    setWrenchEditNote("");
    setWrenchEditError(null);
    setShowWrenchEdit(true);
  };

  const handleSaveWrenchDuration = async (e: Event) => {
    e.preventDefault();
    if (!activeJob || wrenchEditBusy) return;
    const hrs = Math.max(0, Number.parseInt(wrenchEditHours || "0", 10) || 0);
    const mins = Math.max(0, Number.parseInt(wrenchEditMins || "0", 10) || 0);
    const totalMinutes = hrs * 60 + mins;
    if (totalMinutes > 14400) {
      setWrenchEditError("Duration cannot exceed 240 hours.");
      return;
    }
    setWrenchEditBusy(true);
    setWrenchEditError(null);
    try {
      await api("PUT", `/api/tickets/${encodeURIComponent(activeJob.id)}/timer/duration`, {
        duration_minutes: totalMinutes,
        note: wrenchEditNote.trim() || undefined,
      });
      await selectJob(activeJob.id);
      setNowMs(Date.now());
      setShowWrenchEdit(false);
      setHudNotice(`Wrench Time updated to ${formatWrenchDuration(totalMinutes)}.`);
    } catch (err) {
      setWrenchEditError((err as Error).message || "Unable to update Wrench Time.");
    } finally {
      setWrenchEditBusy(false);
    }
  };

  const handleToggleTimer = async () => {
    if (!activeJob || editDisabled || busyAction) return;
    if (timeMetrics.isCompleted && !activeTimerLog) return;
    setBusyAction("timer");
    setTimerError(null);
    const action = activeTimerLog ? "stop" : "start";
    const mutationId = createClientMutationId();
    const occurredAt = new Date().toISOString();
    const payload = {
      action,
      technician_id: effectiveTechId || activeJob.technician_id || undefined,
      client_mutation_id: mutationId,
      occurred_at: occurredAt,
    };
    try {
      const queueOffline = async () => {
        await enqueueOfflineMutation({
          method: "POST",
          url: `/api/tickets/${activeJob.id}/timer`,
          body: payload,
          idempotencyKey: mutationId,
          entityKey: `job:${activeJob.id}`,
          label: action === "start" ? "Start job timer" : "Stop job timer",
        });
        setNowMs(Date.now());
        setHudNotice(`Timer ${action} queued offline.`);
      };
      if (!navigator.onLine && isOfflineOutboxSupported()) {
        await queueOffline();
      } else {
        try {
          await api("POST", `/api/tickets/${encodeURIComponent(activeJob.id)}/timer`, payload);
          await selectJob(activeJob.id);
          setNowMs(Date.now());
          setHudNotice(action === "start" ? "Wrench timer started." : "Wrench timer stopped and saved.");
        } catch (err) {
          if (err instanceof OfflineError && err.kind === "write" && isOfflineOutboxSupported()) {
            await queueOffline();
          } else {
            throw err;
          }
        }
      }
    } catch (err) {
      const msg = (err as Error).message || `Unable to ${action} Wrench Time timer.`;
      setTimerError(msg);
      setError(msg);
    } finally {
      setBusyAction(null);
    }
  };

  // Add Part from Assigned Van Stock (atomic SQLite transaction via POST /api/tickets/:id/parts)
  const handleAddPart = async (e: Event) => {
    e.preventDefault();
    if (!activeJob || busyAction) return;
    if (!partMaterialId) {
      setPartModalError("Select a part to add.");
      return;
    }
    const qtyNum = parseFloat(partQty) || 0;
    if (qtyNum <= 0) {
      setPartModalError("Quantity must be greater than 0.");
      return;
    }
    setBusyAction("add-part");
    setPartModalError(null);
    const mutationId = createClientMutationId();
    const payload = {
      material_id: partMaterialId,
      quantity: qtyNum,
      location_id: activeTechVanId || undefined,
      offline_origin: !navigator.onLine,
      client_mutation_id: mutationId,
      occurred_at: new Date().toISOString(),
    };

    try {
      const queueOffline = async () => {
        await enqueueOfflineMutation({
          method: "POST",
          url: `/api/tickets/${activeJob.id}/parts`,
          body: { ...payload, offline_origin: true },
          idempotencyKey: mutationId,
          entityKey: `job:${activeJob.id}`,
          label: `Add ${qtyNum}× part from van stock`,
        });
        setHudNotice("Part added offline — van stock will sync automatically.");
      };
      if (!navigator.onLine && isOfflineOutboxSupported()) {
        await queueOffline();
      } else {
        try {
          await api("POST", `/api/tickets/${activeJob.id}/parts`, payload);
          await Promise.all([selectJob(activeJob.id), loadWorkflowLookups()]);
          setHudNotice("Part logged and van stock updated.");
        } catch (err) {
          if (err instanceof OfflineError && err.kind === "write" && isOfflineOutboxSupported()) {
            await queueOffline();
          } else {
            throw err;
          }
        }
      }
      setPartMaterialId("");
      setPartQty("1");
      setPartSearch("");
      setShowPartPicker(false);
    } catch (err) {
      const msg = (err as Error).message || "Could not add part";
      setPartModalError(msg);
      setError(msg);
    } finally {
      setBusyAction(null);
    }
  };

  // Request Part (POST /api/tickets/:id/part-requests — does NOT decrement stock)
  const openRequestPartModal = () => {
    if (!activeJob) return;
    setReqPartSearch("");
    setReqPartMatId("");
    setReqPartName("");
    setReqPartNumber("");
    setReqPartModel(activeJob.model_number || activeJob.asset_model || "");
    setReqPartSerial(activeJob.serial_number || activeJob.asset_serial_number || "");
    setReqPartQty("1");
    setReqPartUrgency("normal");
    setReqPartNotes("");
    setReqSetWaitingParts(true);
    setReqModalError(null);
    setShowRequestPartModal(true);
  };

  const requestCatalogMatches = useMemo(() => {
    const q = reqPartSearch.trim().toLowerCase();
    if (!q) return materials.slice(0, 30);
    return materials
      .filter(
        (m) =>
          m.name.toLowerCase().includes(q) ||
          (m.part_number || "").toLowerCase().includes(q) ||
          (m.sku || "").toLowerCase().includes(q),
      )
      .slice(0, 30);
  }, [materials, reqPartSearch]);

  const handleRequestPart = async (e: Event) => {
    e.preventDefault();
    if (!activeJob || busyAction) return;
    if (!reqPartName.trim()) {
      setReqModalError("Enter a part name or select one from the catalog.");
      return;
    }
    const qtyNum = parseFloat(reqPartQty) || 0;
    if (qtyNum <= 0) {
      setReqModalError("Quantity must be greater than 0.");
      return;
    }
    setBusyAction("request-part");
    setReqModalError(null);
    const mutationId = createClientMutationId();
    const payload = {
      material_id: reqPartMatId || null,
      part_name: reqPartName.trim(),
      part_number: reqPartNumber.trim() || undefined,
      equipment_model: reqPartModel.trim() || undefined,
      equipment_serial: reqPartSerial.trim() || undefined,
      quantity: qtyNum,
      urgency: reqPartUrgency,
      notes: reqPartNotes.trim() || undefined,
      set_waiting_parts: reqSetWaitingParts,
      client_mutation_id: mutationId,
      occurred_at: new Date().toISOString(),
    };

    try {
      const queueOffline = async () => {
        await enqueueOfflineMutation({
          method: "POST",
          url: `/api/tickets/${activeJob.id}/part-requests`,
          body: payload,
          idempotencyKey: mutationId,
          entityKey: `job:${activeJob.id}`,
          label: `Request part: ${reqPartName.trim()}`,
        });
        setHudNotice("Part request queued offline — will sync to Parts Queue automatically.");
      };
      if (!navigator.onLine && isOfflineOutboxSupported()) {
        await queueOffline();
      } else {
        try {
          await api("POST", `/api/tickets/${activeJob.id}/part-requests`, payload);
          await selectJob(activeJob.id);
          setHudNotice(
            reqSetWaitingParts
              ? "Part requested and ticket status set to Parts Ordered."
              : "Part added to office Parts Queue.",
          );
        } catch (err) {
          if (err instanceof OfflineError && err.kind === "write" && isOfflineOutboxSupported()) {
            await queueOffline();
          } else {
            throw err;
          }
        }
      }
      setShowRequestPartModal(false);
    } catch (err) {
      const msg = (err as Error).message || "Could not submit part request";
      setReqModalError(msg);
      setError(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateInvoice = async () => {
    if (!activeJob || busyAction) return;
    setBusyAction("invoice");
    try {
      const created = await api<{ id?: string; invoice_id?: string; identifier: string }>(
        "POST",
        `/api/jobs/${encodeURIComponent(activeJob.id)}/invoice`,
      );
      setShowInvoicePromptAfterComplete(false);
      setPaymentRefreshKey((k) => k + 1);
      await refreshAll();
      const newInvId = created?.invoice_id || created?.id;
      if (newInvId) {
        setDraftModalInvoiceId(newInvId);
        setHudNotice(`Created draft ${created.identifier}. Review lines and issue when ready.`);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddCheck = async (e: Event) => {
    e.preventDefault();
    if (!activeJob || !newCheckLabel.trim() || busyAction) return;
    setBusyAction("check");
    try {
      await addChecklistItem(activeJob.id, newCheckLabel.trim());
      setNewCheckLabel("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleScannerAsset = (asset: Asset) => navigate(`/assets/${asset.id}`);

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
      setHudNotice("Customer option approved.");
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
      setHudNotice(`Sent ${q.identifier} & copied portal link.`);
      await loadFieldQuotes();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleConvertQuoteToInvoice = async (q: QuoteRecord) => {
    if (!q.approved_option_id || busyAction) return;
    setBusyAction(`quote-inv:${q.id}`);
    try {
      const res = await api<{ invoice_id?: string; identifier: string; already_converted?: boolean }>(
        "POST",
        `/api/quotes/${q.id}/convert`,
        { target: "invoice", option_id: q.approved_option_id },
      );
      setPaymentRefreshKey((k) => k + 1);
      await refreshAll();
      await loadFieldQuotes();
      if (res.invoice_id) {
        setDraftModalInvoiceId(res.invoice_id);
        setHudNotice(
          res.already_converted
            ? `Opened existing invoice ${res.identifier}.`
            : `Created draft ${res.identifier} from ${q.identifier}.`,
        );
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(null);
    }
  };

  // (timeMetrics is computed earlier using computeWrenchTimeMetrics so the live interval reacts immediately)

  const navUrl = activeJob
    ? buildNativeNavigationUrl(activeJob.lat, activeJob.lng, formatJobNavigationAddress(activeJob))
    : null;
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
          {trackTechId && (() => {
            const isGpsActive = gpsTracker.status === "active";
            const isGpsRequesting = gpsTracker.status === "requesting";
            const isGpsOff = !isGpsActive && !isGpsRequesting;
            const tooltipText = isGpsActive
              ? "GPS active — live location reporting"
              : isGpsRequesting
                ? "Acquiring GPS signal..."
                : gpsTracker.errorMessage || "GPS not tracking — enable Location permissions in your device settings";

            return isGpsOff ? (
              <button
                type="button"
                class="field-gps-indicator is-error is-interactive"
                aria-label="GPS not tracking — view location permission instructions"
                aria-expanded={showGpsPermissionHint}
                title={tooltipText}
                onClick={() => setShowGpsPermissionHint((prev) => !prev)}
              >
                <span class="field-gps-dot" aria-hidden="true" />
                <Navigation size={15} />
              </button>
            ) : (
              <span
                class={`field-gps-indicator ${isGpsActive ? "is-active" : "is-requesting"}`}
                role="status"
                aria-label={isGpsActive ? "GPS active" : "Acquiring GPS signal"}
                title={tooltipText}
              >
                <span class="field-gps-dot" aria-hidden="true" />
                <Navigation size={15} />
              </span>
            );
          })()}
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

      {trackTechId &&
        (gpsTracker.status === "denied" || gpsTracker.status === "unavailable" || gpsTracker.status === "offline") &&
        (showGpsPermissionHint || gpsTracker.status === "denied") && (
          <div class="field-gps-banner is-error" role="status">
            <AlertTriangle size={15} />
            <span>
              {gpsTracker.status === "offline"
                ? "Device is offline — GPS updates will resume automatically when connection returns."
                : "Location permission is turned off or unavailable. Enable Location access for Rikin in your phone or browser settings."}
            </span>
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
                const cardNav = buildNativeNavigationUrl(job.lat, job.lng, formatJobNavigationAddress(job));
                const scheduledDisplay = formatScheduledTimeDisplay(job.scheduled_time, job.notes);
                const hudChips = getHudCardFieldChips({
                  job,
                  coreOverrides: customization.coreOverrides,
                  customFields: customization.customFields,
                  currencySymbol: workspace.currency_symbol || "$",
                });
                return (
                  <div key={job.id} class="field-route-card">
                    <button
                      type="button"
                      class="field-route-card-main"
                      onClick={() => navigate(`/field/${job.id}`)}
                    >
                      <div class="field-route-card-top">
                        <span class="field-stop-num tabular-nums">Stop {job.route_order || index + 1}</span>
                        <StatusBadge
                          status={job.status}
                          unassigned={!job.technician_id}
                          customLabel={job.status_label}
                          customColor={job.status_color}
                        />
                      </div>
                      <div class="field-route-time-row tabular-nums">
                        <span class="field-route-time-badge">
                          <Clock size={14} />
                          <span>{scheduledDisplay || "Time TBD"}</span>
                        </span>
                        <span class="field-route-duration">{job.duration}m</span>
                      </div>
                      <div class="field-route-customer">{job.customer_name || job.identifier}</div>
                      <div class="field-route-addr">
                        <MapPin size={14} /> {formatJobNavigationAddress(job) || "No address on file"}
                      </div>
                      {hudChips.length > 0 && (
                        <div class="field-route-hud-fields">
                          {hudChips.map((chip) => (
                            <span
                              key={chip.key}
                              class={`field-route-hud-chip${chip.isLong ? " is-long" : ""}`}
                              title={`${chip.label}: ${chip.value}`}
                            >
                              <span class="field-route-hud-label">{chip.label}:</span>{" "}
                              <span class="field-route-hud-val">{chip.value}</span>
                            </span>
                          ))}
                        </div>
                      )}
                      <div class="field-route-foot">
                        <span>
                          {job.service_type_name || "Standard Service"}
                          {job.has_sync_conflict === 1 && (
                            <span class="op-inline-cue is-overdue"> · Sync Conflict</span>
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
              {activeJob.has_sync_conflict === 1 && (
                <div class="portal-modal-error" role="alert" style={{ marginBottom: "10px", justifyContent: "space-between" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <AlertTriangle size={16} />
                    <span>Offline status sync conflict detected. Review triggers are held until resolved.</span>
                  </div>
                  <button
                    type="button"
                    class="btn btn-sm btn-primary"
                    onClick={() => window.dispatchEvent(new Event(OPEN_NEEDS_REVIEW_EVENT))}
                  >
                    Resolve Conflict
                  </button>
                </div>
              )}

              {hudNotice && (
                <div class="settings-saved-banner" role="status" style={{ marginBottom: "10px" }}>
                  <CheckCircle2 size={15} />
                  <span>{hudNotice}</span>
                </div>
              )}

              <div class="field-job-hero">
                <div class="field-job-hero-top">
                  <span class="identifier-lg">{activeJob.identifier}</span>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    {pendingJobMutations.length > 0 && (
                      <span class="photo-pending-tag" title="Changes queued offline — will sync automatically">
                        <CloudOff size={11} /> {pendingJobMutations.length} pending
                      </span>
                    )}
                    <StatusBadge
                      status={activeJob.status}
                      unassigned={!activeJob.technician_id}
                      customLabel={activeJob.status_label}
                      customColor={activeJob.status_color}
                    />
                  </div>
                </div>
                <h2 class="field-hero-customer">{activeJob.customer_name || "Customer"}</h2>
                <div class="field-hero-meta">
                  <div>
                    <MapPin size={15} /> {activeJob.address || "No service address"}
                  </div>
                  <div class="field-hero-schedule-row tabular-nums">
                    <Clock size={16} />
                    <span class="field-hero-time">
                      {formatScheduledTimeDisplay(activeJob.scheduled_time, activeJob.notes) || "Time TBD"}
                    </span>
                    <span class="field-hero-schedule-sep" aria-hidden="true">·</span>
                    <span class="field-hero-date">{activeJob.scheduled_date}</span>
                    <span class="field-hero-duration">{activeJob.duration}m</span>
                  </div>
                  {activeJob.customer_phone && (
                    <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                      <a href={`tel:${activeJob.customer_phone}`} class="field-phone-link">
                        <Phone size={15} /> Call {activeJob.customer_phone}
                      </a>
                      <a href={`sms:${activeJob.customer_phone}`} class="field-phone-link">
                        <MessageSquare size={14} /> SMS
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
                      {activeJob.asset_model ? ` · ${activeJob.asset_model}` : ""}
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

              {(() => {
                const trimmedNotes = (activeJob.notes || "").trim();
                if (!trimmedNotes) return null;
                const canToggleExpand = trimmedNotes.length > 130 || trimmedNotes.split("\n").length > 3;
                return (
                  <div class="field-issue-notes-card" data-testid="field-hud-issue-notes">
                    <div class="field-issue-notes-head">
                      <span>Customer Issue &amp; Job Notes</span>
                    </div>
                    <p class={`field-issue-notes-text${!issueNotesExpanded && canToggleExpand ? " is-clamped" : ""}`}>
                      {trimmedNotes}
                    </p>
                    {canToggleExpand && (
                      <button
                        type="button"
                        class="field-issue-toggle-btn"
                        onClick={() => setIssueNotesExpanded((prev) => !prev)}
                      >
                        {issueNotesExpanded ? "Show less" : "Show more"}
                      </button>
                    )}
                  </div>
                );
              })()}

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
                  <div class="field-time-cell-actions">
                    {(!timeMetrics.isCompleted || activeTimerLog) && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        style={{ padding: "2px 8px", fontSize: "11px" }}
                        disabled={editDisabled || busyAction === "timer"}
                        onClick={() => void handleToggleTimer()}
                      >
                        {activeTimerLog ? <StopCircle size={12} /> : <Play size={12} />}
                        {busyAction === "timer"
                          ? activeTimerLog
                            ? " Stopping…"
                            : " Starting…"
                          : activeTimerLog
                            ? " Stop Timer"
                            : " Start Timer"}
                      </button>
                    )}
                    {canEditWrenchTime && !isOffline && (
                      <button
                        type="button"
                        class="wrench-edit-btn"
                        onClick={openWrenchEditModal}
                        title="Adjust saved Wrench Time duration"
                      >
                        <Edit3 size={11} /> Edit
                      </button>
                    )}
                  </div>
                </div>
                <div class="field-time-cell">
                  <span class="field-time-label">Completed</span>
                  <strong class="field-time-val tabular-nums">{formatClockTime(activeJob.completed_at)}</strong>
                  <small>{activeJob.service_type_name || "Service"}</small>
                </div>
              </div>
              {timerError && (
                <div class="inline-error-banner" role="alert" style={{ marginTop: 8, fontSize: 12 }}>
                  <AlertTriangle size={13} style={{ verticalAlign: "text-bottom", marginRight: 5 }} />
                  {timerError}
                </div>
              )}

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
                  disabled={editDisabled || busyAction !== null}
                  class={`field-hud-btn tone-enroute${activeJob.status === "en_route" ? " is-active" : ""}`}
                  onClick={() => void handleQuickStatus("en_route")}
                >
                  <Truck size={20} />
                  <span>On My Way</span>
                </button>

                <button
                  type="button"
                  disabled={editDisabled || busyAction !== null}
                  class={`field-hud-btn tone-start${activeJob.status === "in_progress" ? " is-active" : ""}`}
                  onClick={() => void handleQuickStatus("in_progress")}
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
                  disabled={editDisabled || busyAction !== null}
                  class="field-hud-btn tone-neutral"
                  onClick={() => {
                    setPartModalError(null);
                    setShowPartPicker(true);
                  }}
                >
                  <Package size={20} />
                  <span>Add Part</span>
                </button>

                <button
                  type="button"
                  disabled={editDisabled || busyAction !== null}
                  class={`field-hud-btn tone-complete${activeJob.status === "completed" ? " is-active" : ""}`}
                  onClick={() => {
                    setStatusModalError(null);
                    setShowStatusPicker(true);
                  }}
                >
                  <SlidersHorizontal size={20} />
                  <span>Status</span>
                </button>
              </div>

              <div class="field-secondary-actions">
                <button
                  type="button"
                  disabled={editDisabled || busyAction !== null}
                  class={`btn btn-sm${activeJob.status === "parts_pending" ? " btn-danger" : ""}`}
                  onClick={openRequestPartModal}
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
                {(() => {
                  const firstDraft = billingSummary.draft_invoices[0] || null;
                  const firstIssued = billingSummary.invoices[0] || null;
                  const approvedUnconverted =
                    jobQuotes.find(
                      (q) => q.approved_option_id && !q.converted_invoice_id && !q.id.startsWith("offline-"),
                    ) || null;
                  if (firstDraft) {
                    return (
                      <button
                        type="button"
                        disabled={readOnly}
                        class="btn btn-sm btn-primary"
                        onClick={() => setDraftModalInvoiceId(firstDraft.id)}
                      >
                        <Edit3 size={14} /> Review Draft {firstDraft.identifier}
                      </button>
                    );
                  }
                  if (billingSummary.balance_due_cents > 0) {
                    return (
                      <button
                        type="button"
                        class="btn btn-sm btn-primary"
                        onClick={() => setPendingCollectInvoiceId("__any__")}
                      >
                        <CreditCard size={14} /> Collect ${(billingSummary.balance_due_cents / 100).toFixed(2)}
                      </button>
                    );
                  }
                  if (firstIssued) {
                    return (
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => navigate(`/invoices/${firstIssued.id}`)}
                      >
                        <FileText size={14} /> View Paid Invoice
                      </button>
                    );
                  }
                  if (approvedUnconverted && canCreateInvoice) {
                    return (
                      <button
                        type="button"
                        disabled={readOnly || busyAction !== null}
                        class="btn btn-sm btn-primary"
                        onClick={() => void handleConvertQuoteToInvoice(approvedUnconverted)}
                      >
                        <FileText size={14} />{" "}
                        {busyAction === `quote-inv:${approvedUnconverted.id}` ? "Creating..." : "Create Draft Invoice"}
                      </button>
                    );
                  }
                  if (canCreateInvoice) {
                    return (
                      <button
                        type="button"
                        disabled={readOnly || busyAction !== null}
                        class="btn btn-sm btn-primary"
                        onClick={() => void handleCreateInvoice()}
                      >
                        <FileText size={14} /> {busyAction === "invoice" ? "Creating..." : "Create Invoice"}
                      </button>
                    );
                  }
                  return null;
                })()}
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => navigate(`/jobs/${activeJob.id}`)}
                >
                  Ticket Details
                </button>
              </div>

              <BillingProgressStrip
                compact
                hasQuote={jobQuotes.length > 0}
                quoteApproved={jobQuotes.some(
                  (q) => q.status === "approved" || q.status === "converted" || Boolean(q.approved_option_id),
                )}
                hasDraft={billingSummary.draft_invoices.length > 0}
                hasIssued={billingSummary.invoices.length > 0}
                isFullyPaid={
                  billingSummary.invoices.length > 0 &&
                  billingSummary.balance_due_cents <= 0 &&
                  billingSummary.draft_invoices.length === 0
                }
              />

              <TicketPaymentSection
                ticketId={activeJob.id}
                jobIdentifier={activeJob.identifier}
                jobPrice={activeJob.price}
                customerName={activeJob.customer_name || ""}
                customerEmail={activeJob.customer_email || ""}
                compact
                refreshTrigger={paymentRefreshKey}
                openCollectForInvoiceId={pendingCollectInvoiceId}
                onConsumeOpenCollect={handleConsumeOpenCollect}
                onSummaryLoaded={handleBillingSummaryLoaded}
                onReviewDraft={(invId) => setDraftModalInvoiceId(invId)}
                onPaymentsChanged={() => void refreshAll()}
              />

              <ServiceReportCard
                ticketId={activeJob.id}
                jobIdentifier={activeJob.identifier}
                customerEmail={activeJob.customer_email || ""}
                compact
                disabled={readOnly}
                onPreview={() => setShowServiceReport(true)}
                onUpdated={() => void refreshAll()}
              />

              <div class="field-custom-fields-wrap">
                {warrantyBillingEnabled && (!warrantyMeta.is_hidden || !approvalMeta.is_hidden) && (
                  <div class="dynamic-fields-section" style={{ marginBottom: "14px" }} data-testid="field-hud-warranty-fields">
                    <div class="dynamic-fields-heading">Warranty / Claim Info</div>
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                        gap: "10px",
                      }}
                    >
                      {!warrantyMeta.is_hidden && (() => {
                        const locked = !canEditWarrantyField;
                        return (
                          <div class={`form-group${locked ? " is-field-locked" : ""}`} style={{ marginBottom: 0 }}>
                            <label htmlFor="hud-warranty-claim-number" class="field-label-with-lock">
                              <span>
                                {warrantyMeta.label}
                                {warrantyMeta.is_required ? " *" : ""}
                              </span>
                              {locked && (
                                <span class="field-lock-hint" title="Read-only for your role">
                                  <Lock size={11} /> Read-only
                                </span>
                              )}
                            </label>
                            <input
                              id="hud-warranty-claim-number"
                              type="text"
                              class="mono-num"
                              disabled={locked}
                              placeholder={warrantyMeta.placeholder || "Claim / Dispatch #"}
                              value={warrantyClaimDraft}
                              onInput={(e) => {
                                if (!locked) setWarrantyClaimDraft((e.target as HTMLInputElement).value);
                              }}
                              onBlur={() => {
                                if (canEditWarrantyField && warrantyClaimDraft !== warrantyClaimBaseline) {
                                  void handleSaveWarrantyFields();
                                }
                              }}
                            />
                          </div>
                        );
                      })()}
                      {!approvalMeta.is_hidden && (() => {
                        const locked = !canEditApprovalField;
                        return (
                          <div class={`form-group${locked ? " is-field-locked" : ""}`} style={{ marginBottom: 0 }}>
                            <label htmlFor="hud-approval-number" class="field-label-with-lock">
                              <span>
                                {approvalMeta.label}
                                {approvalMeta.is_required ? " *" : (
                                  <> <span class="text-muted" style={{ fontWeight: 400 }}>(optional)</span></>
                                )}
                              </span>
                              {locked && (
                                <span class="field-lock-hint" title="Read-only for your role">
                                  <Lock size={11} /> Read-only
                                </span>
                              )}
                            </label>
                            <input
                              id="hud-approval-number"
                              type="text"
                              class="mono-num"
                              disabled={locked}
                              placeholder={approvalMeta.placeholder || "Authorization #"}
                              value={approvalNumberDraft}
                              onInput={(e) => {
                                if (!locked) setApprovalNumberDraft((e.target as HTMLInputElement).value);
                              }}
                              onBlur={() => {
                                if (canEditApprovalField && approvalNumberDraft !== approvalNumberBaseline) {
                                  void handleSaveWarrantyFields();
                                }
                              }}
                            />
                          </div>
                        );
                      })()}
                    </div>
                    {(warrantyFieldsDirty || savedWarrantyFields) && (canEditWarrantyField || canEditApprovalField) && (
                      <div style={{ marginTop: "8px", display: "flex", alignItems: "center", gap: "8px" }}>
                        {savedWarrantyFields && !warrantyFieldsDirty && (
                          <span style={{ fontSize: "12px", fontWeight: 600, color: "#059669" }}>Saved</span>
                        )}
                        {warrantyFieldsDirty && (
                          <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            disabled={savingWarrantyFields}
                            onClick={() => void handleSaveWarrantyFields()}
                          >
                            {savingWarrantyFields ? "Saving..." : "Save Warranty Fields"}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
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
                    warranty_claim_number: warrantyClaimDraft.trim(),
                    approval_number: approvalNumberDraft.trim(),
                  }}
                  hasNativeWarrantyNumber={warrantyBillingEnabled && !warrantyMeta.is_hidden}
                  hasNativeApprovalNumber={warrantyBillingEnabled && !approvalMeta.is_hidden}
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
            </div>

            <div class="field-active-secondary">
              {/* On-Site Good-Better-Best Estimates & Invoicing */}
              <section class="field-section-card">
                <div class="field-section-head">
                  <h3><FileSpreadsheet size={16} /> Estimates &amp; Options ({jobQuotes.length})</h3>
                  <div class="action-btns">
                    {(billingSummary.invoices.length > 0 || billingSummary.draft_invoices.length > 0) &&
                      canCreateInvoice &&
                      !readOnly && (
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={busyAction !== null}
                          onClick={() => void handleCreateInvoice()}
                        >
                          <Plus size={13} /> Separate Invoice
                        </button>
                      )}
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
                </div>
                {jobQuotes.length === 0 ? (
                  <p class="text-muted">No estimates built for this visit yet. Tap Build Estimate to present Good-Better-Best options on site (works offline).</p>
                ) : (
                  <div class="field-parts-list">
                    {jobQuotes.map((q) => {
                      const isPending = q.id.startsWith("offline-");
                      const approved = q.options.find((o) => o.id === q.approved_option_id);
                      const displayStatus = q.converted_invoice_id
                        ? "CONVERTED"
                        : q.approved_option_id
                          ? "APPROVED"
                          : q.status.toUpperCase();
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
                              {isPending ? "Queued offline" : displayStatus} · {q.options.length} option{q.options.length === 1 ? "" : "s"} ({priceRange})
                              {approved ? ` · Approved ${approved.name} ($${approved.total.toFixed(2)})` : ""}
                            </div>
                          </div>
                          <div class="action-btns" style={{ flexWrap: "wrap" }}>
                            {!isPending && !q.converted_invoice_id && (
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
                            {approved && !q.converted_invoice_id && !readOnly && !isPending && canCreateInvoice && (
                              <button
                                type="button"
                                class="btn btn-sm btn-primary"
                                disabled={busyAction === `quote-inv:${q.id}`}
                                onClick={() => void handleConvertQuoteToInvoice(q)}
                              >
                                <FileText size={13} /> Invoice
                              </button>
                            )}
                            {q.converted_invoice_id && (
                              <button
                                type="button"
                                class="btn btn-sm"
                                onClick={() => {
                                  const isDraft = billingSummary.draft_invoices.some(
                                    (d) => d.id === q.converted_invoice_id,
                                  );
                                  if (isDraft) {
                                    setDraftModalInvoiceId(q.converted_invoice_id!);
                                  } else {
                                    navigate(`/invoices/${q.converted_invoice_id}`);
                                  }
                                }}
                              >
                                <FileText size={13} /> Open Invoice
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
                  <button type="submit" class="btn btn-sm" disabled={editDisabled || !newCheckLabel.trim() || busyAction === "check"}>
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
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={editDisabled}
                    onClick={() => {
                      setPartModalError(null);
                      setShowPartPicker(true);
                    }}
                  >
                    <Plus size={14} /> Add
                  </button>
                </div>
                {(activeJob.job_materials || []).length === 0 ? (
                  <p class="text-muted">No parts logged on this visit yet.</p>
                ) : (
                  <div class="field-parts-list">
                    {(activeJob.job_materials || []).map((jm) => {
                      const retailPrice = jm.retail_price_snapshot ?? 0;
                      const isPending = jm.pending || jm.id.startsWith("offline-");
                      return (
                        <div key={jm.id} class="field-part-item">
                          <div>
                            {jm.unit_code && <span class="mono-num text-bold">{jm.unit_code} · </span>}
                            <strong>{jm.material_part_number || jm.material_name || "Material"}</strong>
                            {jm.material_part_number && jm.material_name && (
                              <span class="text-muted"> · {jm.material_name}</span>
                            )}
                            {isPending && (
                              <span class="photo-pending-tag" style={{ marginLeft: "6px" }}>
                                <CloudOff size={10} /> Pending
                              </span>
                            )}
                            {jm.stock_discrepancy === 1 && (
                              <span class="text-danger" style={{ fontSize: "11px", marginLeft: "6px" }}>
                                (Stock Discrepancy)
                              </span>
                            )}
                          </div>
                          <span class="tabular-nums">
                            {jm.quantity} {jm.material_unit}
                            {retailPrice > 0 ? ` · $${(jm.quantity * Number(retailPrice)).toFixed(2)}` : ""}
                            {canViewPartCost && (jm.unit_cost_snapshot ?? jm.unit_cost) != null
                              ? ` (cost $${Number(jm.unit_cost_snapshot ?? jm.unit_cost).toFixed(2)})`
                              : ""}
                          </span>
                        </div>
                      );
                    })}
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
                          {(note.pending || note.id.startsWith("offline-")) && (
                            <span class="photo-pending-tag">
                              <CloudOff size={10} /> Pending sync
                            </span>
                          )}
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

      {/* 1. Status Picker Portal Modal */}
      <PortalModal
        open={showStatusPicker && Boolean(activeJob)}
        title="Update Ticket Status"
        subtitle={activeJob ? `${activeJob.identifier} · ${activeJob.customer_name || "Customer"}` : undefined}
        onClose={() => setShowStatusPicker(false)}
        busy={busyAction !== null}
        error={statusModalError}
        size="sm"
        testId="field-status-picker-modal"
      >
        <div class="status-picker-list">
          {selectableStatuses.map((st) => {
            const isCurrent = activeJob?.status_id === st.id || (!activeJob?.status_id && activeJob?.status === st.key);
            return (
              <button
                key={st.id}
                type="button"
                class={`status-picker-option${isCurrent ? " is-current" : ""}`}
                disabled={busyAction !== null}
                onClick={() => handlePickStatusFromModal(st)}
              >
                <span class="status-dot" style={{ backgroundColor: st.color_hex }} />
                <div style={{ flex: 1, textAlign: "left" }}>
                  <div class="text-bold">{st.label}</div>
                  <div class="text-muted" style={{ fontSize: "11.5px" }}>
                    {st.system_effect.replace("_", " ")}
                    {st.requires_note ? " · note required" : ""}
                    {st.triggers_review ? " · sends review" : ""}
                  </div>
                </div>
                {isCurrent && <span class="badge-chip">Current</span>}
              </button>
            );
          })}
        </div>
      </PortalModal>

      {/* 2. Confirm Complete Portal Modal */}
      <PortalModal
        open={showCompleteModal && Boolean(activeJob)}
        title={`Confirm Complete · ${activeJob?.identifier || ""}`}
        subtitle={completeTargetStatus?.triggers_review ? "Triggers Google Review funnel once synced without conflicts." : undefined}
        onClose={() => setShowCompleteModal(false)}
        busy={busyAction !== null}
        error={statusModalError}
        testId="field-confirm-complete-modal"
      >
        {activeJob && (
          <div>
            <div class="field-complete-summary">
              <div>
                <strong>Wrench Time:</strong> {formatDurationMinutes(timeMetrics.wrenchMins)}
              </div>
              <div>
                <strong>Parts Used:</strong> {(activeJob.job_materials || []).length}
              </div>
              <div>
                <strong>Photos:</strong> {(activeJob.photos || []).length}
              </div>
            </div>

            <label class="field-label-with-lock" style={{ fontSize: "12.5px", fontWeight: 600, display: "flex", marginTop: "10px" }}>
              <span>Completion Summary{completeTargetStatus?.requires_note ? " *" : ""}</span>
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
              placeholder="Summary of repair performed for customer & office..."
              style={{ width: "100%", marginTop: "4px" }}
            />

            <div class="field-sheet-signature" style={{ marginTop: "12px" }}>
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

            <div class="modal-footer" style={{ padding: "14px 0 0", marginTop: "12px" }}>
              <button type="button" class="btn" disabled={busyAction !== null} onClick={() => setShowCompleteModal(false)}>
                Cancel
              </button>
              <button
                type="button"
                class="btn btn-primary"
                disabled={busyAction !== null}
                onClick={() => {
                  if (completeTargetStatus?.requires_note && !completionSummary.trim()) {
                    setStatusModalError("A completion note is required for this status.");
                    return;
                  }
                  const target =
                    completeTargetStatus ||
                    ticketStatuses.find((s) => s.system_effect === "completed") || {
                      id: "completed",
                      key: "completed",
                      label: "Complete",
                      color_hex: "#16a34a",
                      sort_order: 5,
                      is_active: 1,
                      system_effect: "completed" as const,
                      triggers_review: 1,
                      requires_note: 0,
                      prompts_invoice: 1,
                      tech_selectable: 1,
                    };
                  void submitStatusTransition(target, {
                    note: completionSummary.trim(),
                    completion_notes: completionSummary.trim(),
                  });
                }}
              >
                <CheckCircle2 size={16} /> {busyAction ? "Completing..." : "Confirm Complete"}
              </button>
            </div>
          </div>
        )}
      </PortalModal>

      {/* 3. Reschedule / Cancel / Requires-Note Status Portal Modal */}
      <PortalModal
        open={Boolean(selectedTransitionStatus) && Boolean(activeJob)}
        title={
          selectedTransitionStatus?.system_effect === "rescheduled"
            ? `Reschedule ${activeJob?.identifier || ""}`
            : selectedTransitionStatus?.system_effect === "cancelled"
              ? `Cancel ${activeJob?.identifier || ""}`
              : `Set Status: ${selectedTransitionStatus?.label || ""}`
        }
        onClose={() => setSelectedTransitionStatus(null)}
        busy={busyAction !== null}
        error={statusModalError}
        size="sm"
        testId="field-status-detail-modal"
      >
        {selectedTransitionStatus && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (selectedTransitionStatus.requires_note && !statusModalNote.trim()) {
                setStatusModalError("Please enter a reason/note before continuing.");
                return;
              }
              void submitStatusTransition(selectedTransitionStatus, {
                note: statusModalNote.trim(),
                reschedule_date:
                  selectedTransitionStatus.system_effect === "rescheduled" ? rescheduleDate : undefined,
                scheduled_time:
                  selectedTransitionStatus.system_effect === "rescheduled" ? rescheduleTime : undefined,
              });
            }}
          >
            {selectedTransitionStatus.system_effect === "rescheduled" && (
              <div class="form-grid" style={{ marginBottom: "10px" }}>
                <div class="form-group">
                  <label><Calendar size={13} /> New Date *</label>
                  <input
                    type="date"
                    required
                    value={rescheduleDate}
                    onInput={(e) => setRescheduleDate((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Time</label>
                  <input
                    type="time"
                    value={rescheduleTime}
                    onInput={(e) => setRescheduleTime((e.target as HTMLInputElement).value)}
                  />
                </div>
              </div>
            )}

            <div class="form-group">
              <label>
                {selectedTransitionStatus.system_effect === "cancelled"
                  ? "Cancellation Reason *"
                  : selectedTransitionStatus.system_effect === "rescheduled"
                    ? "Reschedule Reason *"
                    : "Status Note *"}
              </label>
              <textarea
                rows={3}
                required={Boolean(selectedTransitionStatus.requires_note)}
                value={statusModalNote}
                onInput={(e) => setStatusModalNote((e.target as HTMLTextAreaElement).value)}
                placeholder="Enter details for dispatch and customer history..."
              />
            </div>

            <div class="modal-footer" style={{ padding: "14px 0 0", marginTop: "12px" }}>
              <button
                type="button"
                class="btn"
                disabled={busyAction !== null}
                onClick={() => setSelectedTransitionStatus(null)}
              >
                Cancel
              </button>
              <button
                type="submit"
                class={`btn ${selectedTransitionStatus.system_effect === "cancelled" ? "btn-danger" : "btn-primary"}`}
                disabled={busyAction !== null}
              >
                {selectedTransitionStatus.system_effect === "cancelled" && <XCircle size={15} />}
                {busyAction ? "Saving..." : `Confirm ${selectedTransitionStatus.label}`}
              </button>
            </div>
          </form>
        )}
      </PortalModal>

      {/* 4. Invoice Prompt after Completion Portal Modal */}
      <PortalModal
        open={showInvoicePromptAfterComplete && Boolean(activeJob)}
        title="Job Completed — Create Invoice?"
        subtitle="Generate a customer invoice billed at retail part prices now?"
        onClose={() => setShowInvoicePromptAfterComplete(false)}
        busy={busyAction === "invoice"}
        size="sm"
        testId="field-invoice-prompt-modal"
      >
        <div class="modal-footer" style={{ padding: "8px 0 0" }}>
          <button
            type="button"
            class="btn"
            disabled={busyAction === "invoice"}
            onClick={() => setShowInvoicePromptAfterComplete(false)}
          >
            Later
          </button>
          <button
            type="button"
            class="btn btn-primary"
            disabled={busyAction === "invoice"}
            onClick={() => void handleCreateInvoice()}
          >
            <FileText size={15} /> {busyAction === "invoice" ? "Creating..." : "Create Invoice"}
          </button>
        </div>
      </PortalModal>

      {/* 5. Request Part Portal Modal */}
      <PortalModal
        open={showRequestPartModal && Boolean(activeJob)}
        title="Request Part"
        subtitle={activeJob ? `Queues part in office Parts Queue for ${activeJob.identifier} without deducting stock.` : undefined}
        onClose={() => setShowRequestPartModal(false)}
        busy={busyAction === "request-part"}
        error={reqModalError}
        testId="field-request-part-modal"
      >
        <form onSubmit={(e) => void handleRequestPart(e)}>
          <div class="form-grid">
            <div class="form-group">
              <label>Equipment Model #</label>
              <input
                type="text"
                placeholder="Model number"
                value={reqPartModel}
                onInput={(e) => setReqPartModel((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="form-group">
              <label>Equipment Serial #</label>
              <input
                type="text"
                placeholder="Serial number"
                value={reqPartSerial}
                onInput={(e) => setReqPartSerial((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="form-group full-width">
              <label>Search Catalog (Optional)</label>
              <input
                type="text"
                placeholder="Filter existing catalog or type custom part below..."
                value={reqPartSearch}
                onInput={(e) => setReqPartSearch((e.target as HTMLInputElement).value)}
              />
              <select
                style={{ marginTop: "6px" }}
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
                <option value="">Free-text / custom part...</option>
                {requestCatalogMatches.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.part_number ? `[${m.part_number}] ` : ""}
                    {m.name}
                  </option>
                ))}
              </select>
            </div>

            <div class="form-group">
              <label>Part Name *</label>
              <input
                type="text"
                required
                placeholder="e.g. Dual Run Capacitor 45/5"
                value={reqPartName}
                onInput={(e) => setReqPartName((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="form-group">
              <label>OEM Part Number</label>
              <input
                type="text"
                placeholder="Optional OEM / MPN"
                value={reqPartNumber}
                onInput={(e) => setReqPartNumber((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="form-group">
              <label>Quantity *</label>
              <input
                type="number"
                min="0.1"
                step="0.1"
                required
                value={reqPartQty}
                onInput={(e) => setReqPartQty((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="form-group">
              <label>Urgency</label>
              <select
                value={reqPartUrgency}
                onChange={(e) => setReqPartUrgency((e.target as HTMLSelectElement).value as "low" | "normal" | "high" | "urgent")}
              >
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
                <option value="urgent">Urgent (No heat/cool)</option>
              </select>
            </div>
            <div class="form-group full-width">
              <label>Notes for Office Purchasing</label>
              <textarea
                rows={2}
                placeholder="Voltage, dimensions, supplier hints..."
                value={reqPartNotes}
                onInput={(e) => setReqPartNotes((e.target as HTMLTextAreaElement).value)}
              />
            </div>
          </div>

          <label class="checkbox-label" style={{ marginTop: "8px" }}>
            <input
              type="checkbox"
              checked={reqSetWaitingParts}
              onChange={(e) => setReqSetWaitingParts((e.target as HTMLInputElement).checked)}
            />
            <span>Also set ticket status to <strong>Parts Ordered</strong></span>
          </label>

          <div class="modal-footer" style={{ padding: "14px 0 0", marginTop: "12px" }}>
            <button
              type="button"
              class="btn"
              disabled={busyAction === "request-part"}
              onClick={() => setShowRequestPartModal(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              class="btn btn-primary"
              disabled={busyAction === "request-part" || !reqPartName.trim()}
            >
              {busyAction === "request-part" ? "Submitting..." : "Submit Part Request"}
            </button>
          </div>
        </form>
      </PortalModal>

      {/* 6. Add Part from Van Stock Portal Modal */}
      <PortalModal
        open={showPartPicker && Boolean(activeJob)}
        title="Add Part Used"
        subtitle={`Deducts from ${activeTechVanName} atomically and snapshots retail price onto the ticket.`}
        onClose={() => setShowPartPicker(false)}
        busy={busyAction === "add-part"}
        error={partModalError}
        testId="field-add-part-modal"
      >
        <form onSubmit={(e) => void handleAddPart(e)}>
          <div style={{ display: "flex", gap: "8px", alignItems: "center", marginBottom: "10px", flexWrap: "wrap" }}>
            <input
              type="text"
              style={{ flex: 1 }}
              placeholder="Search van stock by name, MPN, or SKU..."
              value={partSearch}
              onInput={(e) => setPartSearch((e.target as HTMLInputElement).value)}
            />
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => {
                setShowPartPicker(false);
                setShowScanner(true);
              }}
            >
              <QrCode size={14} /> Scan QR
            </button>
          </div>

          <div class="form-grid">
            <div class="form-group full-width">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                <label style={{ margin: 0 }}>
                  {showAllCatalogParts ? "All Catalog Parts" : `${activeTechVanName} Stock`} *
                </label>
                <label class="checkbox-label" style={{ fontSize: "12px" }}>
                  <input
                    type="checkbox"
                    checked={showAllCatalogParts}
                    onChange={(e) => setShowAllCatalogParts((e.target as HTMLInputElement).checked)}
                  />
                  <span>Show all catalog</span>
                </label>
              </div>
              <select
                required
                value={partMaterialId}
                onChange={(e) => setPartMaterialId((e.target as HTMLSelectElement).value)}
              >
                <option value="">Select part...</option>
                {vanPickerItems.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.part_number ? `[${m.part_number}] ` : ""}
                    {m.name} ({m.van_qty} on hand)
                    {m.retail_price != null ? ` — $${Number(m.retail_price).toFixed(2)}/${m.unit}` : ""}
                    {canViewPartCost && m.unit_cost != null ? ` · cost $${Number(m.unit_cost).toFixed(2)}` : ""}
                  </option>
                ))}
              </select>
            </div>
            <div class="form-group">
              <label>Quantity *</label>
              <input
                type="number"
                min="0.1"
                step="0.1"
                required
                value={partQty}
                onInput={(e) => setPartQty((e.target as HTMLInputElement).value)}
              />
            </div>
          </div>

          <div class="modal-footer" style={{ padding: "14px 0 0", marginTop: "12px" }}>
            <button
              type="button"
              class="btn"
              disabled={busyAction === "add-part"}
              onClick={() => setShowPartPicker(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              class="btn btn-primary"
              disabled={busyAction === "add-part" || !partMaterialId}
            >
              {busyAction === "add-part" ? "Adding..." : "Add Part"}
            </button>
          </div>
        </form>
      </PortalModal>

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
                      setHudNotice(`${unit.unit_code} marked Used (queued offline).`);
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
            setHudNotice(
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

      {/* In-Place Draft Invoice Editor Modal */}
      <PortalModal
        open={Boolean(draftModalInvoiceId)}
        title={draftModalInvoice ? `Review ${draftModalInvoice.identifier}` : "Review Draft Invoice"}
        subtitle={activeJob ? `${activeJob.identifier} · ${activeJob.customer_name || "Customer"}` : undefined}
        onClose={() => setDraftModalInvoiceId(null)}
        size="lg"
        testId="field-draft-invoice-modal"
      >
        {draftModalLoading || !draftModalInvoice ? (
          <div class="loading-text" style={{ padding: "24px 0" }}>Loading draft invoice…</div>
        ) : (
          <InvoiceEditorPanel
            invoice={draftModalInvoice}
            currencySymbol={workspace.currency_symbol || "$"}
            compact
            onInvoiceUpdated={(updated) => {
              setDraftModalInvoice(updated);
              setPaymentRefreshKey((k) => k + 1);
              void refreshAll();
              void loadFieldQuotes();
              if (updated.status === "sent" || updated.status === "cancelled") {
                setDraftModalInvoiceId(null);
                setHudNotice(
                  updated.status === "sent"
                    ? `${updated.identifier} issued and ready for payment.`
                    : `${updated.identifier} cancelled.`,
                );
              }
            }}
            onInvoiceDeleted={() => {
              const deletedIdentifier = draftModalInvoice?.identifier || "Draft invoice";
              setDraftModalInvoiceId(null);
              setDraftModalInvoice(null);
              setPaymentRefreshKey((k) => k + 1);
              void refreshAll();
              void loadFieldQuotes();
              setHudNotice(`Deleted ${deletedIdentifier}.`);
            }}
            onIssueAndCollect={(issuedInv) => {
              setDraftModalInvoiceId(null);
              setPaymentRefreshKey((k) => k + 1);
              void refreshAll();
              void loadFieldQuotes();
              setHudNotice(`${issuedInv.identifier} issued — collect payment now.`);
              setPendingCollectInvoiceId(issuedInv.id);
            }}
          />
        )}
      </PortalModal>

      <PortalModal
        open={showWrenchEdit}
        title="Edit Wrench Time"
        subtitle={activeJob ? `${activeJob.identifier} · ${activeJob.customer_name || "Customer"}` : undefined}
        onClose={() => !wrenchEditBusy && setShowWrenchEdit(false)}
        size="sm"
      >
        <form class="form" onSubmit={(e) => void handleSaveWrenchDuration(e)}>
          <p class="text-muted" style={{ fontSize: 12.5, margin: "0 0 10px" }}>
            Set the total saved Wrench Time for this ticket. Any open timer will be stopped and prior timer durations will be normalized to this total.
          </p>
          {wrenchEditError && (
            <div class="inline-error-banner" role="alert" style={{ marginBottom: 10, fontSize: 12 }}>
              {wrenchEditError}
            </div>
          )}
          <div class="wrench-edit-grid">
            <div class="form-group">
              <label for="hud-wrench-hours">Hours</label>
              <input
                id="hud-wrench-hours"
                type="number"
                min="0"
                max="240"
                value={wrenchEditHours}
                onInput={(e) => setWrenchEditHours((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="form-group">
              <label for="hud-wrench-mins">Minutes</label>
              <input
                id="hud-wrench-mins"
                type="number"
                min="0"
                max="59"
                value={wrenchEditMins}
                onInput={(e) => setWrenchEditMins((e.target as HTMLInputElement).value)}
              />
            </div>
          </div>
          <div class="form-group">
            <label for="hud-wrench-note">Reason / Note (optional)</label>
            <input
              id="hud-wrench-note"
              type="text"
              placeholder="e.g. Tech forgot to stop timer after completion"
              value={wrenchEditNote}
              onInput={(e) => setWrenchEditNote((e.target as HTMLInputElement).value)}
            />
          </div>
          <div class="form-actions" style={{ justifyContent: "flex-end", marginTop: 12 }}>
            <button
              type="button"
              class="btn"
              disabled={wrenchEditBusy}
              onClick={() => setShowWrenchEdit(false)}
            >
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={wrenchEditBusy}>
              {wrenchEditBusy ? "Saving…" : "Save Duration"}
            </button>
          </div>
        </form>
      </PortalModal>
    </div>
  );
}
