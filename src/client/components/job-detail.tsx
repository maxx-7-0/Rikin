import { useState } from "preact/hooks";
import { useApp } from "../context";
import { JobEquipment } from "./asset-picker";
import { StatusBadge, PriorityBadge } from "./status-badge";
import { VoiceNoteInput } from "./voice-note-input";
import { PhotoCapturePanel } from "./photo-capture";
import { BarcodeScannerModal } from "./barcode-scanner-modal";
import { SignaturePad } from "./signature-pad";
import { EditJobModal } from "./edit-job-modal";
import { EditCustomerModal } from "./edit-customer-modal";
import { buildNativeNavigationUrl } from "../maps/google-loader";
import { formatJobNavigationAddress } from "../lib/field-hud-format";
import { api } from "../api";
import {
  AlertTriangle,
  ArrowLeft,
  Camera,
  CheckCircle2,
  CheckSquare,
  Clock,
  Copy,
  DollarSign,
  Edit3,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  History,
  Link2,
  Lock,
  MapPin,
  MonitorPlay,
  Navigation,
  Package,
  PenTool,
  Plus,
  Printer,
  QrCode,
  Search,
  ShieldCheck,
  Smartphone,
  Square,
  Star,
  Trash2,
  User,
  Users,
  Wrench,
  X,
} from "lucide-preact";
import { useCallback, useEffect, useMemo } from "preact/hooks";
import { ServiceReportModal } from "./service-report-modal";
import { ServiceReportCard } from "./service-report-card";
import { PartsBoxesPanel, PartsBoxActionModal } from "./parts-boxes-panel";
import { TicketPaymentSection, type TicketBillingSummary } from "./ticket-payment-section";
import { PortalClaimPanel } from "./portal-claim-panel";
import { BillingProgressStrip } from "./billing-progress-strip";
import { QuoteBuilderModal, QuotePresentationModal } from "./quotes-view";
import { AttachmentPreviewModal } from "./attachment-preview-modal";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import { JobCommsPanel } from "./job-comms-panel";
import { JobNotificationHistory } from "./job-notification-history";
import { JobOperationalAlerts } from "./job-operational-alerts";
import { PortalModal } from "./portal-modal";
import { computeWrenchTimeMetrics, formatWrenchDuration } from "../utils/wrench-timer";
import { applyOutboxToQuotes } from "../offline";
import type {
  BillingPayer,
  Job,
  JobBillingMode,
  JobStatus,
  PartBillingMode,
  PartsBox,
  PricebookItem,
  QuoteRecord,
  StockLocation,
} from "../types";
import { useConnectivity } from "../hooks/use-connectivity";
import { useBackHandler } from "../hooks/use-back-layer";

const ALL_STATUSES: JobStatus[] = [
  "scheduled",
  "confirmed",
  "en_route",
  "in_progress",
  "parts_pending",
  "completed",
  "cancelled",
];

function fmtTimestamp(iso?: string | null): string {
  if (!iso) return "—";
  const norm = iso.includes("T") ? iso : iso.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(norm) ? norm : `${norm}Z`;
  const ms = Date.parse(withTz);
  if (Number.isNaN(ms)) return "—";
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function JobDetail() {
  const {
    selectedJob: job,
    navigate,
    hasPermission,
    updateJob,
    deleteJob,
    addJobNote,
    deleteJobNote,
    technicianLookup,
    isAgent,
    addChecklistItem,
    toggleChecklistItem,
    deleteChecklistItem,
    addJobMaterial,
    deleteJobMaterial,
    addJobPhoto,
    deleteJobPhoto,
    saveJobSignature,
    clearJobSignature,
    materials,
    workspace,
    createInvoiceFromJob,
    selectJob,
    usePartUnitOffline,
    outboxMutations,
    customerLookup,
    refreshAll,
    setError,
    authStatus,
    getCoreFieldMeta,
  } = useApp();
  const { readOnly, canEditOffline, isOffline } = useConnectivity();
  const editDisabled = readOnly && !canEditOffline;

  useBackHandler(true, () => {
    navigate("/jobs");
    return true;
  });
  const [checklistText, setChecklistText] = useState("");
  const [showAddMaterial, setShowAddMaterial] = useState(false);
  const [materialId, setMaterialId] = useState("");
  const [materialQty, setMaterialQty] = useState("1");
  const [showScanner, setShowScanner] = useState(false);
  const [portalPath, setPortalPath] = useState<string | null>(null);
  const [copiedPortal, setCopiedPortal] = useState(false);
  const [showRequestPart, setShowRequestPart] = useState(false);
  const [reqPartName, setReqPartName] = useState("");
  const [reqPartNum, setReqPartNum] = useState("");
  const [reqPartQty, setReqPartQty] = useState("1");
  const [showEditJob, setShowEditJob] = useState(false);
  const [showEditCustomer, setShowEditCustomer] = useState(false);
  const [showServiceReport, setShowServiceReport] = useState(false);
  const [scannedBox, setScannedBox] = useState<PartsBox | null>(null);
  const [boxLocations, setBoxLocations] = useState<StockLocation[]>([]);
  const [rawJobQuotes, setRawJobQuotes] = useState<QuoteRecord[]>([]);
  const [pricebook, setPricebook] = useState<PricebookItem[]>([]);
  const [showQuoteBuilder, setShowQuoteBuilder] = useState(false);
  const [editingQuote, setEditingQuote] = useState<QuoteRecord | null>(null);
  const [presentingQuote, setPresentingQuote] = useState<QuoteRecord | null>(null);
  const [previewDispatchFile, setPreviewDispatchFile] = useState(false);
  const [customFieldsDraft, setCustomFieldsDraft] = useState<Record<string, unknown>>({});
  const [customFieldsDirty, setCustomFieldsDirty] = useState(false);
  const [savingCustomFields, setSavingCustomFields] = useState(false);
  const [historyTab, setHistoryTab] = useState<"all" | "fields" | "dispatch" | "team">("all");
  const [historySearch, setHistorySearch] = useState("");
  const [editingHelpers, setEditingHelpers] = useState(false);
  const [helperDraft, setHelperDraft] = useState<string[]>([]);
  const [savingHelpers, setSavingHelpers] = useState(false);
  const [billingSummary, setBillingSummary] = useState<TicketBillingSummary>({
    invoices: [],
    draft_invoices: [],
    balance_due_cents: 0,
    payment_status: "unpaid",
  });
  const [convertingQuoteId, setConvertingQuoteId] = useState<string | null>(null);
  const [showWrenchEdit, setShowWrenchEdit] = useState(false);
  const [wrenchEditHours, setWrenchEditHours] = useState("0");
  const [wrenchEditMins, setWrenchEditMins] = useState("0");
  const [wrenchEditNote, setWrenchEditNote] = useState("");
  const [wrenchEditBusy, setWrenchEditBusy] = useState(false);
  const [wrenchEditError, setWrenchEditError] = useState<string | null>(null);
  const [billingPayers, setBillingPayers] = useState<BillingPayer[]>([]);
  const [savingBillingConfig, setSavingBillingConfig] = useState(false);
  const [togglingMaterialId, setTogglingMaterialId] = useState<string | null>(null);
  const [togglingLaborMode, setTogglingLaborMode] = useState(false);
  const [billingRefreshSignal, setBillingRefreshSignal] = useState(0);
  const [dispatchNotesDraft, setDispatchNotesDraft] = useState("");
  const [dispatchNotesBaseline, setDispatchNotesBaseline] = useState("");
  const [savingDispatchNotes, setSavingDispatchNotes] = useState(false);
  const [savedDispatchNotes, setSavedDispatchNotes] = useState(false);
  const [warrantyClaimDraft, setWarrantyClaimDraft] = useState("");
  const [approvalNumberDraft, setApprovalNumberDraft] = useState("");
  const [savingWarrantyFields, setSavingWarrantyFields] = useState(false);
  const [savedWarrantyFields, setSavedWarrantyFields] = useState(false);

  const handleBillingSummaryLoaded = useCallback((summary: TicketBillingSummary) => {
    setBillingSummary(summary);
  }, []);

  const jobIdVal = job?.id || null;
  const canAssignDispatch = hasPermission("action.jobs.assign_dispatch");
  const canManageDispatchNotes = hasPermission("action.jobs.dispatch_notes");

  useEffect(() => {
    const val = job?.dispatch_notes || "";
    setDispatchNotesDraft(val);
    setDispatchNotesBaseline(val);
    setSavedDispatchNotes(false);
  }, [job?.id, job?.dispatch_notes]);

  const handleSaveDispatchNotes = async () => {
    if (!job || !canManageDispatchNotes || savingDispatchNotes) return;
    if (dispatchNotesDraft === dispatchNotesBaseline) return;
    setSavingDispatchNotes(true);
    try {
      await api("PATCH", `/api/jobs/${encodeURIComponent(job.id)}`, {
        dispatch_notes: dispatchNotesDraft,
      });
      setDispatchNotesBaseline(dispatchNotesDraft);
      setSavedDispatchNotes(true);
      window.setTimeout(() => setSavedDispatchNotes(false), 2000);
    } catch {
      // keep draft intact so user can retry
    } finally {
      setSavingDispatchNotes(false);
    }
  };
  const isAdminOrDispatcher =
    !authStatus.rbacEnabled ||
    Boolean(authStatus.user?.isSystemAdmin) ||
    authStatus.user?.role === "admin" ||
    authStatus.user?.role === "dispatcher" ||
    canAssignDispatch;
  const warrantyBillingEnabled = Boolean(workspace.warranty_billing_enabled);
  const warrantyMeta = getCoreFieldMeta("job", "warranty_claim_number");
  const approvalMeta = getCoreFieldMeta("job", "approval_number");
  const warrantyClaimBaseline = job?.warranty_claim_number || "";
  const approvalNumberBaseline = job?.approval_number || "";
  const warrantyFieldsDirty =
    (warrantyMeta.can_edit && !warrantyMeta.is_hidden && warrantyClaimDraft !== warrantyClaimBaseline) ||
    (approvalMeta.can_edit && !approvalMeta.is_hidden && approvalNumberDraft !== approvalNumberBaseline);

  useEffect(() => {
    setWarrantyClaimDraft(job?.warranty_claim_number || "");
    setApprovalNumberDraft(job?.approval_number || "");
    setSavedWarrantyFields(false);
  }, [job?.id, job?.warranty_claim_number, job?.approval_number]);

  const handleSaveWarrantyFields = async () => {
    if (!job || editDisabled || savingWarrantyFields || !warrantyFieldsDirty) return;
    setSavingWarrantyFields(true);
    try {
      const patch: Partial<Job> = {};
      if (warrantyMeta.can_edit && !warrantyMeta.is_hidden) {
        patch.warranty_claim_number = warrantyClaimDraft.trim();
      }
      if (approvalMeta.can_edit && !approvalMeta.is_hidden) {
        patch.approval_number = approvalNumberDraft.trim();
      }
      await updateJob(job.id, patch);
      setSavedWarrantyFields(true);
      window.setTimeout(() => setSavedWarrantyFields(false), 2000);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingWarrantyFields(false);
    }
  };
  const canEditWrenchTime =
    !authStatus.rbacEnabled ||
    Boolean(authStatus.user?.isSystemAdmin) ||
    authStatus.user?.role === "admin" ||
    authStatus.user?.role === "dispatcher";
  const wrenchMetrics = useMemo(() => computeWrenchTimeMetrics(job, Date.now()), [job]);

  const openWrenchEditModal = () => {
    const total = Math.max(0, Math.round(wrenchMetrics.wrenchMins));
    setWrenchEditHours(String(Math.floor(total / 60)));
    setWrenchEditMins(String(total % 60));
    setWrenchEditNote("");
    setWrenchEditError(null);
    setShowWrenchEdit(true);
  };

  const handleSaveWrenchDuration = async (e: Event) => {
    e.preventDefault();
    if (!job || wrenchEditBusy) return;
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
      await api("PUT", `/api/tickets/${encodeURIComponent(job.id)}/timer/duration`, {
        duration_minutes: totalMinutes,
        note: wrenchEditNote.trim() || undefined,
      });
      await selectJob(job.id);
      setShowWrenchEdit(false);
    } catch (err) {
      setWrenchEditError((err as Error).message || "Unable to update Wrench Time.");
    } finally {
      setWrenchEditBusy(false);
    }
  };

  useEffect(() => {
    setCustomFieldsDraft(job?.custom_fields || {});
    setCustomFieldsDirty(false);
    setEditingHelpers(false);
    setHelperDraft(job?.helper_technician_ids || []);
  }, [job?.id, job?.updated_at]);

  const loadJobQuotes = async () => {
    if (!jobIdVal) return;
    try {
      const [qRes, pbRes] = await Promise.all([
        api<{ quotes: QuoteRecord[] }>("GET", `/api/quotes?job_id=${encodeURIComponent(jobIdVal)}`).catch(() => ({ quotes: [] })),
        api<{ items: PricebookItem[] }>("GET", "/api/pricebook").catch(() => ({ items: [] })),
      ]);
      setRawJobQuotes(qRes.quotes || []);
      setPricebook(pbRes.items || []);
    } catch {
      // Ignore offline fallback
    }
  };

  const [reviewState, setReviewState] = useState<{
    enabled: boolean;
    request: { id: number; status: string; rating?: number | null; sent_at?: string | null } | null;
  } | null>(null);
  const [sendingReview, setSendingReview] = useState(false);

  const loadReviewStatus = async () => {
    if (!jobIdVal) return;
    try {
      const rRes = await api<{
        enabled: boolean;
        request: { id: number; status: string; rating?: number | null; sent_at?: string | null } | null;
      }>("GET", `/api/jobs/${encodeURIComponent(jobIdVal)}/review-status`);
      setReviewState(rRes);
    } catch {
      // Offline or unconfigured
    }
  };

  useEffect(() => {
    if (jobIdVal) {
      void loadJobQuotes();
      void loadReviewStatus();
    }
  }, [jobIdVal]);

  useEffect(() => {
    if (!warrantyBillingEnabled || !isAdminOrDispatcher) {
      setBillingPayers([]);
      return;
    }
    let active = true;
    void api<{ payers: BillingPayer[] }>("GET", "/api/settings/billing/payers?include_inactive=false")
      .then((res) => {
        if (active) setBillingPayers(res.payers || []);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [warrantyBillingEnabled, isAdminOrDispatcher]);

  if (!job) return null;

  const jobBillingMode: JobBillingMode = job.billing_mode || "cod";
  const isNonCodTicket = warrantyBillingEnabled && jobBillingMode !== "cod";
  const defaultCoveredPartMode: PartBillingMode =
    jobBillingMode === "oem_warranty"
      ? "distributor_rma"
      : jobBillingMode === "recall"
        ? "no_charge"
        : jobBillingMode === "home_warranty"
          ? "payer_billable"
          : "customer_billable";

  const payerLabel = job.payer_name || (jobBillingMode === "oem_warranty" ? "OEM" : jobBillingMode === "recall" ? "Recall" : "Warranty");
  const copayAmount = Number(job.customer_copay_amount || 0);
  const copaySettled =
    copayAmount > 0 &&
    billingSummary.invoices.some(
      (inv) => inv.status === "paid" || Number(inv.amount_paid_cents || 0) >= Math.round(copayAmount * 100),
    );

  const handleQuickBillingConfigChange = async (nextMode: JobBillingMode, nextPayerId: string | null) => {
    if (savingBillingConfig || readOnly) return;
    setSavingBillingConfig(true);
    try {
      await api("PATCH", `/api/jobs/${encodeURIComponent(job.id)}/billing/config`, {
        billing_mode: nextMode,
        payer_id: nextMode === "cod" ? null : nextPayerId,
      });
      await selectJob(job.id);
      setBillingRefreshSignal((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingBillingConfig(false);
    }
  };

  const handleToggleMaterialBillingMode = async (materialLogId: string, currentMode?: PartBillingMode) => {
    if (togglingMaterialId || readOnly || !isNonCodTicket) return;
    const effectiveCurrent = currentMode || defaultCoveredPartMode;
    const nextMode: PartBillingMode =
      effectiveCurrent === "customer_billable" ? defaultCoveredPartMode : "customer_billable";
    setTogglingMaterialId(materialLogId);
    try {
      await api(
        "PATCH",
        `/api/jobs/${encodeURIComponent(job.id)}/materials/${encodeURIComponent(materialLogId)}/billing-mode`,
        { part_billing_mode: nextMode },
      );
      await selectJob(job.id);
      setBillingRefreshSignal((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setTogglingMaterialId(null);
    }
  };

  const handleToggleLaborBillingMode = async () => {
    if (togglingLaborMode || readOnly || !isNonCodTicket) return;
    const nextMode = job.labor_billing_mode === "customer_billable" ? "covered" : "customer_billable";
    setTogglingLaborMode(true);
    try {
      await api("PATCH", `/api/jobs/${encodeURIComponent(job.id)}/labor-billing-mode`, {
        billing_mode: nextMode,
      });
      await selectJob(job.id);
      setBillingRefreshSignal((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setTogglingLaborMode(false);
    }
  };

  const jobQuotes = applyOutboxToQuotes(rawJobQuotes, outboxMutations, { customers: customerLookup }).filter(
    (q) => q.job_id === job.id || q.converted_job_id === job.id,
  );
  const effectivePortalPath = portalPath || (job.status === "en_route" ? job.portal_url || null : null);

  const handleSelectScannedBox = async (box: PartsBox) => {
    try {
      const locRes = await api<{ locations: StockLocation[] }>("GET", "/api/inventory/locations");
      setBoxLocations(locRes.locations || []);
    } catch {
      setBoxLocations([]);
    }
    setScannedBox(box);
  };

  const handleGeneratePortalLink = async () => {
    try {
      const res = await api<{ portal_url: string }>("POST", "/api/portal/tokens", {
        customer_id: job.customer_id,
        job_id: job.id,
      });
      setPortalPath(res.portal_url);
      setCopiedPortal(false);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleRequestPart = async () => {
    if (!reqPartName.trim()) return;
    try {
      await api("POST", "/api/parts-orders", {
        job_id: job.id,
        part_name: reqPartName.trim(),
        part_number: reqPartNum.trim() || undefined,
        quantity: parseFloat(reqPartQty) || 1,
      });
      setReqPartName("");
      setReqPartNum("");
      setReqPartQty("1");
      setShowRequestPart(false);
      await selectJob(job.id);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleSendReviewRequest = async () => {
    if (sendingReview || reviewState?.request) return;
    setSendingReview(true);
    try {
      const res = await api<{
        ok: boolean;
        request: { id: number; status: string; rating?: number | null; sent_at?: string | null } | null;
      }>("POST", `/api/jobs/${encodeURIComponent(job.id)}/review-request`, {});
      setReviewState((prev) => ({
        enabled: prev?.enabled ?? true,
        request: res.request,
      }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSendingReview(false);
    }
  };

  const handleStatusChange = async (status: JobStatus) => {
    const nowIso = new Date().toISOString();
    const patch: Partial<typeof job> = { status };
    if (status === "en_route" && !job.en_route_at) patch.en_route_at = nowIso;
    if (status === "in_progress" && !job.started_at) patch.started_at = nowIso;
    if (status === "completed") {
      if (!job.completed_at) patch.completed_at = nowIso;
    } else if (job.completed_at) {
      patch.completed_at = null;
    }
    await updateJob(job.id, patch);
    await selectJob(job.id);
    await loadReviewStatus();
  };

  const handleAddChecklist = async () => {
    if (!checklistText.trim()) return;
    await addChecklistItem(job.id, checklistText.trim());
    setChecklistText("");
  };

  const handleAddMaterial = async () => {
    if (!materialId) return;
    await addJobMaterial(job.id, materialId, parseFloat(materialQty) || 1);
    setMaterialId("");
    setMaterialQty("1");
    setShowAddMaterial(false);
  };

  const navUrl = buildNativeNavigationUrl(job.lat, job.lng, formatJobNavigationAddress(job));

  return (
    <div class="page">
      <div class="page-header">
        <button class="btn btn-back" onClick={() => navigate("/jobs")}>
          <ArrowLeft size={16} /> Back
        </button>
        <div class="page-header-right">
          {navUrl && (
            <a href={navUrl} target="_blank" rel="noopener noreferrer" class="btn">
              <Navigation size={14} /> Navigate
            </a>
          )}
          <button class="btn" onClick={() => setShowServiceReport(true)}>
            <Printer size={14} /> Service Report (PDF)
          </button>
          <button class="btn" disabled={readOnly} onClick={() => setShowEditJob(true)}>
            <Edit3 size={14} /> Edit Ticket &amp; Schedule
          </button>
          <button class="btn" disabled={readOnly} onClick={() => void handleGeneratePortalLink()}>
            <Link2 size={14} /> Customer Portal
          </button>
          {reviewState?.enabled && (
            reviewState.request ? (
              <button
                type="button"
                class="btn review-sent-btn"
                disabled
                title={
                  reviewState.request.status === "rated" && reviewState.request.rating
                    ? `Rated ${reviewState.request.rating}/5`
                    : `Review request status: ${reviewState.request.status}`
                }
              >
                <CheckCircle2 size={14} /> Review Sent
              </button>
            ) : (
              <button
                type="button"
                class="btn"
                disabled={readOnly || sendingReview}
                onClick={() => void handleSendReviewRequest()}
              >
                <Star size={14} /> {sendingReview ? "Sending..." : "Send Review Request"}
              </button>
            )
          )}
          <button class="btn" onClick={() => navigate(`/field/${job.id}`)}>
            <Smartphone size={14} /> Field HUD
          </button>
          <button class="btn btn-primary" disabled={readOnly} onClick={() => createInvoiceFromJob(job.id)}>
            <FileText size={14} /> Create Invoice
          </button>
          <button class="btn btn-danger" disabled={readOnly} onClick={() => deleteJob(job.id)}>
            <Trash2 size={14} /> Delete
          </button>
        </div>
      </div>

      {effectivePortalPath && (
        <div class="portal-share-bar" role="status">
          <Link2 size={15} />
          <span>
            {job.status === "en_route"
              ? "On-My-Way Customer Tracking Active:"
              : "Customer Portal Link:"}
          </span>
          <code>{window.location.origin}{effectivePortalPath}</code>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              navigator.clipboard?.writeText(`${window.location.origin}${effectivePortalPath}`).catch(() => {});
              setCopiedPortal(true);
            }}
          >
            <Copy size={13} /> {copiedPortal ? "Copied" : "Copy"}
          </button>
          <button type="button" class="btn btn-sm btn-primary" onClick={() => navigate(effectivePortalPath)}>
            <ExternalLink size={13} /> Preview Portal
          </button>
        </div>
      )}

      {job.attachment_id && (
        <div class="job-attachment-bar">
          <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
            <FileText size={15} />
            <span>
              Source Dispatch Sheet: <strong>{job.attachment_filename || "dispatch-file"}</strong>
            </span>
          </div>
          <button type="button" class="btn btn-sm" onClick={() => setPreviewDispatchFile(true)}>
            View Attached Dispatch File
          </button>
        </div>
      )}

      <div class="detail-layout">
        <div class="detail-main">
          <div class="detail-title-row">
            <span class="identifier-lg">{job.identifier}</span>
            <StatusBadge status={job.status} unassigned={!job.technician_id} />
            <PriorityBadge priority={job.priority} />
          </div>

          <div data-tour="job-equipment-tags" style={{ marginBottom: "12px" }}>
            <EntityTagsPicker
              entityType="job"
              entityId={job.id}
              tags={job.tags}
              label={null}
              compact
            />
          </div>

          <JobOperationalAlerts job={job} />

          {/* High-Contrast Role-Scoped Collection Banner (Visible to ALL roles on non-COD tickets) */}
          {isNonCodTicket && (
            <div
              role="status"
              data-testid="warranty-collection-banner"
              class={`mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-3 text-sm font-semibold ${
                jobBillingMode === "home_warranty"
                  ? copaySettled
                    ? "border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200"
                    : "border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100"
                  : jobBillingMode === "oem_warranty"
                    ? "border-blue-300 bg-blue-50 text-blue-950 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-100"
                    : "border-slate-300 bg-slate-100 text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              }`}
            >
              <div class="flex items-center gap-2.5">
                <ShieldCheck size={17} class="shrink-0" />
                <span class="tabular-nums">
                  {jobBillingMode === "home_warranty"
                    ? copaySettled
                      ? `HOME WARRANTY (${payerLabel}): Copay Paid`
                      : copayAmount > 0
                        ? `HOME WARRANTY (${payerLabel}): Collect $${copayAmount.toFixed(2)} Copay`
                        : `HOME WARRANTY (${payerLabel}): Collect Customer Copay`
                    : jobBillingMode === "oem_warranty"
                      ? `OEM WARRANTY (${payerLabel}): $0.00 Collect from Customer`
                      : "RECALL / NO-CHARGE: $0.00 Collect from Customer"}
                </span>
              </div>
              {!warrantyMeta.is_hidden && job.warranty_claim_number && (
                <span class="rounded-md border border-current/20 bg-white/70 px-2 py-0.5 font-mono text-xs dark:bg-slate-900/60">
                  {warrantyMeta.label}: {job.warranty_claim_number}
                </span>
              )}
            </div>
          )}

          <div class="detail-meta-grid">
            <div class="detail-meta-item">
              <User size={14} />
              <span class="detail-meta-label">Customer</span>
              <span>{job.customer_name || "—"}</span>
              {job.customer_phone && <span class="text-muted">{job.customer_phone}</span>}
            </div>
            <div class="detail-meta-item">
              <MapPin size={14} />
              <span class="detail-meta-label">Address</span>
              <span>{job.address || "—"}</span>
            </div>
            <div class="detail-meta-item">
              <Clock size={14} />
              <span class="detail-meta-label">Scheduled</span>
              <span>
                {job.scheduled_date} at {job.scheduled_time}
                {job.route_order ? ` · Stop #${job.route_order}` : ""}
              </span>
              <span class="text-muted">{job.duration} min</span>
            </div>
            <div class="detail-meta-item">
              <DollarSign size={14} />
              <span class="detail-meta-label">Price</span>
              <span>${job.price.toFixed(2)}</span>
            </div>
            {job.service_type_name && (
              <div class="detail-meta-item">
                <Wrench size={14} />
                <span class="detail-meta-label">Service</span>
                <span class="service-pill" style={{ borderColor: job.service_type_color || "var(--text-muted)" }}>
                  <span class="service-dot" style={{ background: job.service_type_color || "var(--text-muted)" }} />
                  {job.service_type_name}
                </span>
              </div>
            )}
            <div class="detail-meta-item">
              <User size={14} />
              <span class="detail-meta-label">Technician</span>
              {job.technician_name ? (
                <span class="tech-pill" style={{ borderColor: job.technician_color || "var(--text-muted)" }}>
                  <span class="tech-dot" style={{ background: job.technician_color || "var(--text-muted)" }} />
                  {job.technician_name}
                </span>
              ) : (
                <span class="text-muted">Unassigned</span>
              )}
              {(job.helper_technicians || []).length > 0 && (
                <span class="text-muted" style={{ fontSize: "12px" }}>
                  Assisting: {job.helper_technicians!.map((h) => h.name).join(", ")}
                </span>
              )}
            </div>
            {warrantyBillingEnabled &&
              ((!warrantyMeta.is_hidden && job.warranty_claim_number) ||
                (!approvalMeta.is_hidden && job.approval_number)) && (
                <div class="detail-meta-item">
                  <ShieldCheck size={14} />
                  <span class="detail-meta-label">
                    {!warrantyMeta.is_hidden ? warrantyMeta.label : approvalMeta.label}
                  </span>
                  {!warrantyMeta.is_hidden && job.warranty_claim_number && (
                    <span class="mono-num">{job.warranty_claim_number}</span>
                  )}
                  {!approvalMeta.is_hidden && job.approval_number && (
                    <span
                      class={!warrantyMeta.is_hidden && job.warranty_claim_number ? "text-muted mono-num" : "mono-num"}
                      style={{ fontSize: !warrantyMeta.is_hidden && job.warranty_claim_number ? "12px" : undefined }}
                    >
                      {!warrantyMeta.is_hidden && job.warranty_claim_number
                        ? `${approvalMeta.label}: ${job.approval_number}`
                        : job.approval_number}
                    </span>
                  )}
                </div>
              )}
          </div>

          <section class="customer-context" aria-labelledby="customer-context-heading">
            <div class="customer-context-heading">
              <h3 id="customer-context-heading">Customer history</h3>
              <div class="action-btns">
                <button type="button" class="btn btn-sm" disabled={readOnly} onClick={() => setShowEditCustomer(true)}>
                  <Edit3 size={13} /> Edit Customer
                </button>
                <button type="button" class="btn btn-sm" disabled={readOnly} onClick={() => navigate(`/customers/${job.customer_id}`)}>
                  Open customer
                </button>
              </div>
            </div>
            <div class="customer-context-grid">
              <div class="customer-context-item">
                <strong>{job.customer_job_count ?? 1}</strong>
                <span>Lifetime jobs</span>
              </div>
              <div class="customer-context-item">
                {job.customer_last_service_id ? (
                  <button class="customer-context-link" onClick={() => navigate(`/jobs/${job.customer_last_service_id}`)}>
                    {job.customer_last_service_identifier} · {job.customer_last_service_date}
                  </button>
                ) : (
                  <strong>None yet</strong>
                )}
                <span>Last completed service</span>
              </div>
              <div class="customer-context-item">
                <strong>${(job.customer_lifetime_revenue ?? 0).toFixed(2)}</strong>
                <span>Paid invoice revenue</span>
              </div>
            </div>
          </section>

          {job.notes && (
            <div class="detail-section">
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                <h3>Customer Issue &amp; Job Notes</h3>
                <span class="text-muted" style={{ fontSize: "11.5px" }}>
                  Visible to Dispatch &amp; Field Techs; includes portal/complaint notes
                </span>
              </div>
              <p class="detail-notes">{job.notes}</p>
            </div>
          )}

          {canManageDispatchNotes && (
            <div class="detail-section" data-testid="job-detail-dispatch-notes">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap", marginBottom: "6px" }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                  <Lock size={13} class="text-muted" />
                  <h3 style={{ margin: 0 }}>Internal Dispatch Notes</h3>
                </div>
                <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                  {savedDispatchNotes && (
                    <span style={{ fontSize: "12px", fontWeight: 600, color: "#059669" }}>Saved</span>
                  )}
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={savingDispatchNotes || dispatchNotesDraft === dispatchNotesBaseline}
                    onClick={() => void handleSaveDispatchNotes()}
                  >
                    {savingDispatchNotes ? "Saving…" : "Save"}
                  </button>
                </div>
              </div>
              <textarea
                rows={2}
                style={{ width: "100%" }}
                placeholder="Office scheduling notes, routing context, or internal handoff..."
                value={dispatchNotesDraft}
                onInput={(e) => setDispatchNotesDraft((e.target as HTMLTextAreaElement).value)}
                onBlur={() => void handleSaveDispatchNotes()}
              />
              <small class="text-muted" style={{ fontSize: "11.5px", display: "block", marginTop: "4px" }}>
                Office scheduling only; hidden from customers, Service Reports, and Tech HUD
              </small>
            </div>
          )}

          {job.completion_notes && (
            <div class="detail-section">
              <h3>Completion Summary</h3>
              <p class="detail-notes">{job.completion_notes}</p>
            </div>
          )}

          <div class="detail-section">
            {(() => {
              const dispatchSourceMeta = getCoreFieldMeta("job", "dispatch_source");
              if (dispatchSourceMeta.is_hidden) return null;
              const currentSource = String(
                customFieldsDraft.dispatch_source ?? customFieldsDraft.cf_dispatch_source ?? "",
              ).trim();
              const locked = editDisabled || !dispatchSourceMeta.can_edit;
              return (
                <div class={`form-group${locked ? " is-field-locked" : ""}`} style={{ marginBottom: "12px", maxWidth: "360px" }}>
                  <label htmlFor="detail-dispatch-source" class="field-label-with-lock">
                    <span>
                      {dispatchSourceMeta.label}
                      {dispatchSourceMeta.is_required ? " *" : ""}
                    </span>
                    {locked && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                  </label>
                  <select
                    id="detail-dispatch-source"
                    disabled={locked}
                    value={currentSource}
                    onChange={(e) => {
                      const val = (e.target as HTMLSelectElement).value;
                      setCustomFieldsDraft((prev) => ({ ...prev, dispatch_source: val }));
                      setCustomFieldsDirty(true);
                    }}
                  >
                    <option value="">{dispatchSourceMeta.placeholder || "Select dispatch source..."}</option>
                    {currentSource && !dispatchSourceMeta.options.includes(currentSource) && (
                      <option value={currentSource}>{currentSource}</option>
                    )}
                    {dispatchSourceMeta.options.map((opt) => (
                      <option key={opt} value={opt}>{opt}</option>
                    ))}
                  </select>
                </div>
              );
            })()}
            {warrantyBillingEnabled && (!warrantyMeta.is_hidden || !approvalMeta.is_hidden) && (
              <div style={{ marginBottom: "14px" }}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "12px", maxWidth: "620px" }}>
                  {!warrantyMeta.is_hidden && (() => {
                    const locked = editDisabled || !warrantyMeta.can_edit;
                    return (
                      <div class={`form-group${locked ? " is-field-locked" : ""}`} style={{ marginBottom: 0 }}>
                        <label htmlFor="detail-warranty-claim-number" class="field-label-with-lock">
                          <span>
                            {warrantyMeta.label}
                            {warrantyMeta.is_required ? " *" : ""}
                          </span>
                          {locked && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                        </label>
                        <input
                          id="detail-warranty-claim-number"
                          type="text"
                          class="mono-num"
                          disabled={locked}
                          placeholder={warrantyMeta.placeholder || "Claim / Dispatch #"}
                          value={warrantyClaimDraft}
                          onInput={(e) => setWarrantyClaimDraft((e.target as HTMLInputElement).value)}
                          onBlur={() => {
                            if (!locked && warrantyClaimDraft !== warrantyClaimBaseline) {
                              void handleSaveWarrantyFields();
                            }
                          }}
                        />
                      </div>
                    );
                  })()}
                  {!approvalMeta.is_hidden && (() => {
                    const locked = editDisabled || !approvalMeta.can_edit;
                    return (
                      <div class={`form-group${locked ? " is-field-locked" : ""}`} style={{ marginBottom: 0 }}>
                        <label htmlFor="detail-approval-number" class="field-label-with-lock">
                          <span>
                            {approvalMeta.label}
                            {approvalMeta.is_required ? " *" : (
                              <> <span class="text-muted" style={{ fontWeight: 400 }}>(optional)</span></>
                            )}
                          </span>
                          {locked && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                        </label>
                        <input
                          id="detail-approval-number"
                          type="text"
                          class="mono-num"
                          disabled={locked}
                          placeholder={approvalMeta.placeholder || "Authorization #"}
                          value={approvalNumberDraft}
                          onInput={(e) => setApprovalNumberDraft((e.target as HTMLInputElement).value)}
                          onBlur={() => {
                            if (!locked && approvalNumberDraft !== approvalNumberBaseline) {
                              void handleSaveWarrantyFields();
                            }
                          }}
                        />
                      </div>
                    );
                  })()}
                </div>
                {(warrantyFieldsDirty || savedWarrantyFields) && !editDisabled && (
                  <div style={{ marginTop: "6px", display: "flex", alignItems: "center", gap: "8px" }}>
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
              values={customFieldsDraft}
              onChange={(next) => {
                setCustomFieldsDraft(next);
                setCustomFieldsDirty(true);
              }}
              coreValues={{
                customer_name: job.customer_name || "",
                scheduled_date: job.scheduled_date,
                scheduled_time: job.scheduled_time,
                service_type: job.service_type_name || "",
                priority: job.priority,
                address: job.address,
                duration: job.duration,
                price: job.price,
                notes: job.notes,
                completion_notes: job.completion_notes,
                dispatch_source: String(
                  customFieldsDraft.dispatch_source ?? customFieldsDraft.cf_dispatch_source ?? "",
                ).trim(),
                warranty_claim_number: warrantyClaimDraft.trim(),
                approval_number: approvalNumberDraft.trim(),
              }}
              hasNativeWarrantyNumber={warrantyBillingEnabled && !warrantyMeta.is_hidden}
              hasNativeApprovalNumber={warrantyBillingEnabled && !approvalMeta.is_hidden}
              assignedTags={job.tags || []}
              readOnly={editDisabled}
              title="Custom Fields"
            />
            {customFieldsDirty && !editDisabled && (
              <div style={{ marginTop: "8px", display: "flex", gap: "8px" }}>
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  disabled={savingCustomFields}
                  onClick={async () => {
                    setSavingCustomFields(true);
                    try {
                      await updateJob(job.id, { custom_fields: customFieldsDraft });
                      setCustomFieldsDirty(false);
                    } catch (err) {
                      setError((err as Error).message);
                    } finally {
                      setSavingCustomFields(false);
                    }
                  }}
                >
                  {savingCustomFields ? "Saving..." : "Save Custom Fields"}
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={savingCustomFields}
                  onClick={() => {
                    setCustomFieldsDraft(job.custom_fields || {});
                    setCustomFieldsDirty(false);
                  }}
                >
                  Reset
                </button>
              </div>
            )}
          </div>

          <JobEquipment key={job.id} job={job} />

          {/* Checklist */}
          <div class="detail-section">
            <h3><CheckSquare size={16} style={{ verticalAlign: "text-bottom" }} /> Checklist</h3>
            <div class="checklist-list">
              {(job.checklist || []).map((item) => (
                <div key={item.id} class="checklist-item">
                  <button
                    class="checklist-toggle"
                    disabled={editDisabled || item.id.startsWith("offline-")}
                    onClick={() => toggleChecklistItem(item.id)}
                  >
                    {item.checked ? <CheckSquare size={16} color="var(--success)" /> : <Square size={16} />}
                  </button>
                  <span class={item.checked ? "checklist-done" : ""}>{item.label}</span>
                  {isAgent && (
                    <button class="btn-icon danger" disabled={readOnly || item.id.startsWith("offline-")} onClick={() => deleteChecklistItem(item.id)}>
                      <X size={12} />
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div class="note-input-row">
              <input
                type="text"
                disabled={editDisabled}
                value={checklistText}
                onInput={(e) => setChecklistText((e.target as HTMLInputElement).value)}
                placeholder="Add checklist item..."
                onKeyDown={(e) => e.key === "Enter" && handleAddChecklist()}
              />
              <button class="btn btn-sm" disabled={editDisabled} onClick={handleAddChecklist}>
                <Plus size={14} />
              </button>
            </div>
          </div>

          {/* Materials & Parts Boxes */}
          <div class="detail-section">
            <h3><Package size={16} style={{ verticalAlign: "text-bottom" }} /> Materials Used &amp; Assigned Parts Boxes</h3>
            <PartsBoxesPanel jobId={job.id} compact onChanged={() => selectJob(job.id)} />
            {isNonCodTicket && (
              <div class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-800/40">
                <div class="flex flex-wrap items-center gap-2">
                  <Wrench size={13} class="text-slate-500" />
                  <span class="font-medium text-slate-900 dark:text-slate-100">
                    {job.service_type_name || "Service Labor"}
                  </span>
                  <span class="tabular-nums text-slate-600 dark:text-slate-300">
                    ${Number(job.price || 0).toFixed(2)}
                  </span>
                  <span
                    class={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-semibold ${
                      job.labor_billing_mode === "customer_billable"
                        ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
                        : "border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-200"
                    }`}
                  >
                    {job.labor_billing_mode === "customer_billable"
                      ? "Bill to Customer"
                      : jobBillingMode === "recall"
                        ? "No-Charge"
                        : "Warranty"}
                  </span>
                </div>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={readOnly || togglingLaborMode}
                  onClick={() => void handleToggleLaborBillingMode()}
                >
                  {togglingLaborMode
                    ? "Updating..."
                    : job.labor_billing_mode === "customer_billable"
                      ? "Mark Covered"
                      : "Bill to Customer"}
                </button>
              </div>
            )}
            {(job.job_materials || []).length > 0 && (
              <div class="table-scroll" style={{ marginBottom: 12 }}>
                <table class="table">
                  <thead>
                    <tr>
                      <th>Material</th>
                      <th>Qty</th>
                      <th>Retail</th>
                      {hasPermission("action.view_part_cost") && <th>Unit Cost</th>}
                      <th>Line Total</th>
                      {isNonCodTicket && <th>Billing</th>}
                      {isAgent && <th></th>}
                    </tr>
                  </thead>
                  <tbody>
                    {(job.job_materials || []).map((jm) => {
                      const retailPrice = jm.retail_price_snapshot ?? 0;
                      const mode: PartBillingMode = jm.part_billing_mode || defaultCoveredPartMode;
                      const badgeLabel =
                        mode === "customer_billable"
                          ? "Bill to Customer"
                          : mode === "distributor_rma"
                            ? "Distributor RMA"
                            : mode === "no_charge"
                              ? "No-Charge"
                              : "Warranty";
                      const badgeCls =
                        mode === "customer_billable"
                          ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
                          : mode === "distributor_rma"
                            ? "border-indigo-200 bg-indigo-50 text-indigo-800 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-200"
                            : mode === "no_charge"
                              ? "border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                              : "border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-200";
                      return (
                        <tr key={jm.id} class="table-row">
                          <td>
                            {jm.unit_code && <span class="mono-num text-bold">{jm.unit_code} · </span>}
                            {jm.material_part_number && <span class="mono-num">{jm.material_part_number} · </span>}
                            {jm.material_name || "—"}
                            {jm.stock_discrepancy === 1 && (
                              <span class="text-danger" style={{ fontSize: "11px", marginLeft: "6px" }}>
                                (Stock Discrepancy)
                              </span>
                            )}
                          </td>
                          <td>{jm.quantity} {jm.material_unit}</td>
                          <td class="tabular-nums">${Number(retailPrice).toFixed(2)}</td>
                          {hasPermission("action.view_part_cost") && (
                            <td class="tabular-nums">
                              {(jm.unit_cost_snapshot ?? jm.unit_cost) != null
                                ? `$${Number(jm.unit_cost_snapshot ?? jm.unit_cost).toFixed(2)}`
                                : "—"}
                            </td>
                          )}
                          <td class="text-bold tabular-nums">
                            ${(jm.quantity * Number(retailPrice)).toFixed(2)}
                          </td>
                          {isNonCodTicket && (
                            <td>
                              <div class="flex flex-wrap items-center gap-1.5">
                                <span
                                  class={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-semibold ${badgeCls}`}
                                >
                                  {badgeLabel}
                                </span>
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  disabled={readOnly || togglingMaterialId === jm.id || jm.id.startsWith("offline-")}
                                  onClick={() => void handleToggleMaterialBillingMode(jm.id, mode)}
                                  title={
                                    mode === "customer_billable"
                                      ? "Return this line to default warranty/covered billing"
                                      : "Route this add-on line to a Customer invoice"
                                  }
                                >
                                  {togglingMaterialId === jm.id
                                    ? "..."
                                    : mode === "customer_billable"
                                      ? "Covered"
                                      : "Bill to Customer"}
                                </button>
                              </div>
                            </td>
                          )}
                          {isAgent && (
                            <td><button class="btn-icon danger" disabled={readOnly || jm.id.startsWith("offline-")} onClick={() => deleteJobMaterial(jm.id)}><Trash2 size={12} /></button></td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {showAddMaterial ? (
              <div class="note-input-row">
                <select disabled={editDisabled} value={materialId} onChange={(e) => setMaterialId((e.target as HTMLSelectElement).value)} style={{ flex: 2 }}>
                  <option value="">Select material...</option>
                  {materials.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} {m.sku ? `(${m.sku}) ` : ""}
                      {m.retail_price != null ? `— $${Number(m.retail_price).toFixed(2)}/${m.unit}` : ""}
                      {hasPermission("action.view_part_cost") && m.unit_cost != null ? ` (cost $${Number(m.unit_cost).toFixed(2)})` : ""}
                    </option>
                  ))}
                </select>
                <input type="number" disabled={editDisabled} value={materialQty} onInput={(e) => setMaterialQty((e.target as HTMLInputElement).value)} style={{ width: 70 }} min="0.1" step="0.1" />
                <button class="btn btn-sm" disabled={editDisabled} onClick={handleAddMaterial}>Add</button>
                <button class="btn btn-sm" onClick={() => setShowAddMaterial(false)}>Cancel</button>
              </div>
            ) : (
              <div class="action-btns">
                <button class="btn btn-sm" disabled={editDisabled} onClick={() => setShowAddMaterial(true)}>
                  <Plus size={14} /> Add Material
                </button>
                <button class="btn btn-sm" data-tour="job-scan-part" disabled={editDisabled} onClick={() => setShowScanner(true)}>
                  <QrCode size={14} /> Scan Part SKU
                </button>
                <button class="btn btn-sm" disabled={readOnly} onClick={() => setShowRequestPart((v) => !v)}>
                  <AlertTriangle size={14} /> Request Part
                </button>
              </div>
            )}
            {showRequestPart && (
              <div class="note-input-row" style={{ marginTop: "10px", flexWrap: "wrap" }}>
                <input
                  type="text"
                  placeholder="Out-of-stock part name..."
                  value={reqPartName}
                  onInput={(e) => setReqPartName((e.target as HTMLInputElement).value)}
                  style={{ flex: 2, minWidth: "150px" }}
                />
                <input
                  type="text"
                  placeholder="OEM #"
                  value={reqPartNum}
                  onInput={(e) => setReqPartNum((e.target as HTMLInputElement).value)}
                  style={{ width: "110px" }}
                />
                <input
                  type="number"
                  min="0.1"
                  step="0.1"
                  value={reqPartQty}
                  onInput={(e) => setReqPartQty((e.target as HTMLInputElement).value)}
                  style={{ width: "68px" }}
                />
                <button type="button" class="btn btn-sm btn-primary" onClick={() => void handleRequestPart()}>
                  Queue &amp; Set Parts Pending
                </button>
                <button type="button" class="btn btn-sm" onClick={() => setShowRequestPart(false)}>
                  Cancel
                </button>
              </div>
            )}
          </div>

          {/* 4-Step Billing Pipeline Progress + In-App Ticket Payment Collection */}
          <div class="detail-section">
            <BillingProgressStrip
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
              key={`${job.id}-${billingRefreshSignal}`}
              ticketId={job.id}
              jobIdentifier={job.identifier}
              jobPrice={job.price}
              customerName={job.customer_name || ""}
              customerEmail={job.customer_email || ""}
              onSummaryLoaded={handleBillingSummaryLoaded}
              onPaymentsChanged={() => void refreshAll()}
            />
            {isNonCodTicket && isAdminOrDispatcher && (
              <PortalClaimPanel
                job={job}
                readOnly={readOnly}
                refreshSignal={billingRefreshSignal}
                onUpdated={async () => {
                  setBillingRefreshSignal((n) => n + 1);
                  await refreshAll();
                }}
              />
            )}
          </div>

          {/* Gated Service Report PDF Controls */}
          <div class="detail-section">
            <ServiceReportCard
              ticketId={job.id}
              jobIdentifier={job.identifier}
              customerEmail={job.customer_email || ""}
              disabled={readOnly}
              onPreview={() => setShowServiceReport(true)}
              onUpdated={() => void refreshAll()}
            />
          </div>

          <div class="detail-section">
            <div class="customer-context-heading" style={{ marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>
                <FileSpreadsheet size={16} style={{ verticalAlign: "text-bottom" }} /> Estimates &amp; Proposals ({jobQuotes.length})
              </h3>
              <div class="action-btns">
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  disabled={editDisabled}
                  onClick={() => {
                    setEditingQuote(null);
                    setShowQuoteBuilder(true);
                  }}
                >
                  <Plus size={14} /> New Quote
                </button>
                <button type="button" class="btn btn-sm" onClick={() => navigate("/quotes")}>
                  All Quotes
                </button>
              </div>
            </div>
            {jobQuotes.length === 0 ? (
              <p class="text-muted">No quotes attached to this job yet.</p>
            ) : (
              <div class="notes-list">
                {jobQuotes.map((q) => {
                  const approved = q.options.find((o) => o.id === q.approved_option_id);
                  const isPending = q.id.startsWith("offline-");
                  const displayStatus = q.converted_invoice_id
                    ? "CONVERTED"
                    : q.approved_option_id
                      ? "APPROVED"
                      : q.status.toUpperCase();
                  return (
                    <div key={q.id} class="note-item" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      <div>
                        <span class="identifier">{q.identifier}</span> <strong>{q.title}</strong>
                        <div class="text-muted" style={{ fontSize: 12.5 }}>
                          {isPending ? "Queued offline" : displayStatus} · {q.options.length} option{q.options.length === 1 ? "" : "s"}
                          {approved ? ` · Approved ${approved.name} ($${approved.total.toFixed(2)})` : ""}
                        </div>
                      </div>
                      <div class="action-btns">
                        {!isPending && !q.converted_invoice_id && (
                          <button type="button" class="btn btn-sm" onClick={() => { setEditingQuote(q); setShowQuoteBuilder(true); }}>
                            <Edit3 size={13} /> Edit
                          </button>
                        )}
                        <button type="button" class="btn btn-sm" onClick={() => setPresentingQuote(q)}>
                          <MonitorPlay size={13} /> Present
                        </button>
                        {approved && !q.converted_invoice_id && !isPending && !readOnly && (
                          <button
                            type="button"
                            class="btn btn-sm btn-primary"
                            disabled={convertingQuoteId === q.id}
                            onClick={async () => {
                              setConvertingQuoteId(q.id);
                              try {
                                const res = await api<{ invoice_id?: string }>(
                                  "POST",
                                  `/api/quotes/${encodeURIComponent(q.id)}/convert`,
                                  { target: "invoice", option_id: q.approved_option_id },
                                );
                                await refreshAll();
                                await loadJobQuotes();
                                if (res.invoice_id) navigate(`/invoices/${res.invoice_id}`);
                              } catch (err) {
                                setError((err as Error).message);
                              } finally {
                                setConvertingQuoteId(null);
                              }
                            }}
                          >
                            <FileText size={13} /> {convertingQuoteId === q.id ? "Creating..." : "Create Invoice"}
                          </button>
                        )}
                        {q.converted_invoice_id && (
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => navigate(`/invoices/${q.converted_invoice_id}`)}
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
          </div>

          {/* Compressed Field Photos */}
          <div class="detail-section">
            <h3><Camera size={16} style={{ verticalAlign: "text-bottom" }} /> Photos ({(job.photos || []).length})</h3>
            <PhotoCapturePanel
              photos={job.photos || []}
              onUpload={(payload) => addJobPhoto(job.id, { ...payload, asset_id: job.asset_id })}
              onDelete={(photoId) => deleteJobPhoto(photoId)}
            />
          </div>

          {/* Customer Sign-Off & Signature */}
          <div class="detail-section">
            <h3><PenTool size={16} style={{ verticalAlign: "text-bottom" }} /> Customer Sign-Off &amp; Signature</h3>
            <SignaturePad
              signature={job.signature}
              defaultSignerName={job.customer_name || ""}
              disabled={editDisabled}
              canClear={!readOnly}
              onSave={(payload) => saveJobSignature(job.id, payload)}
              onClear={() => clearJobSignature(job.id)}
            />
          </div>

          {/* Email & SMS Notification History + Resend Receipt / Link */}
          <div class="detail-section">
            <JobNotificationHistory
              jobId={job.id}
              jobStatus={job.status}
              readOnly={readOnly}
            />
          </div>

          {/* Internal Staff Messages & Customer Thread / Alerts */}
          <div class="detail-section">
            <h3>Staff Messages &amp; Customer Alerts</h3>
            <JobCommsPanel
              jobId={job.id}
              jobIdentifier={job.identifier}
              customerName={job.customer_name}
              initialAudience="internal"
            />
          </div>

          {/* Activity / Voice Notes & Quick Chips */}
          <div class="detail-section">
            <h3>Activity & Voice Notes</h3>
            <VoiceNoteInput onSubmitNote={(content) => addJobNote(job.id, content)} />
            <div class="notes-list" style={{ marginTop: "12px" }}>
              {(job.job_notes || []).map((note) => (
                <div key={note.id} class="note-item">
                  <div class="note-content">{note.content}</div>
                  <div class="note-meta">
                    <span>{new Date(note.created_at).toLocaleString()}</span>
                    {isAgent && (
                      <button class="btn-icon danger" disabled={readOnly || note.id.startsWith("offline-")} onClick={() => deleteJobNote(note.id)}>
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Ticket Edit History Log */}
          <div class="detail-section">
            <div class="customer-context-heading" style={{ marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>
                <History size={16} style={{ verticalAlign: "text-bottom" }} /> Ticket Edit History ({(job.edit_history || []).length})
              </h3>
            </div>
            {(job.edit_history || []).length === 0 ? (
              <p class="text-muted">No edits logged on this ticket yet. Future schedule, assignment, status, and detail changes will appear here.</p>
            ) : (
              <>
                <div class="ticket-history-controls">
                  <div class="ticket-history-tabs" role="tablist">
                    {(
                      [
                        ["all", "All"],
                        ["fields", "Fields & Custom"],
                        ["dispatch", "Schedule & Dispatch"],
                        ["team", "Team & Tags"],
                      ] as const
                    ).map(([tabKey, label]) => (
                      <button
                        key={tabKey}
                        type="button"
                        role="tab"
                        aria-selected={historyTab === tabKey}
                        class={`filter-btn${historyTab === tabKey ? " active" : ""}`}
                        onClick={() => setHistoryTab(tabKey)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div class="search-input-wrap" style={{ flex: "1 1 200px", maxWidth: "280px" }}>
                    <Search size={13} class="search-icon" />
                    <input
                      type="text"
                      class="search-input"
                      placeholder="Filter field, actor, or value..."
                      value={historySearch}
                      onInput={(e) => setHistorySearch((e.target as HTMLInputElement).value)}
                    />
                  </div>
                </div>
                {(() => {
                  const FIELD_KEYS = new Set([
                    "notes",
                    "completion_notes",
                    "priority",
                    "price",
                    "service_type_id",
                    "address",
                    "duration",
                    "customer_id",
                    "asset_id",
                  ]);
                  const DISPATCH_KEYS = new Set([
                    "scheduled_date",
                    "scheduled_time",
                    "route_order",
                    "status",
                    "drive_minutes",
                  ]);
                  const TEAM_KEYS = new Set(["technician_id", "helper_technician_ids", "tags"]);
                  const q = historySearch.trim().toLowerCase();

                  const filteredHistory = (job.edit_history || []).filter((entry) => {
                    const chgs = entry.changes || [];
                    if (historyTab === "fields") {
                      const matches =
                        entry.action === "created" ||
                        entry.action === "bulk_priority" ||
                        chgs.some((c) => FIELD_KEYS.has(c.field) || c.field.startsWith("custom:"));
                      if (!matches) return false;
                    } else if (historyTab === "dispatch") {
                      const matches =
                        entry.action === "route_sequenced" ||
                        entry.action === "rescheduled" ||
                        entry.action === "bulk_status" ||
                        chgs.some((c) => DISPATCH_KEYS.has(c.field));
                      if (!matches) return false;
                    } else if (historyTab === "team") {
                      const matches =
                        entry.action === "tag_added" ||
                        entry.action === "tag_removed" ||
                        entry.action === "bulk_reassigned" ||
                        chgs.some((c) => TEAM_KEYS.has(c.field));
                      if (!matches) return false;
                    }
                    if (!q) return true;
                    const hay = [
                      entry.summary,
                      entry.actor_name,
                      entry.actor_role,
                      ...chgs.flatMap((c) => [c.label, c.before, c.after]),
                    ]
                      .join(" ")
                      .toLowerCase();
                    return hay.includes(q);
                  });

                  if (filteredHistory.length === 0) {
                    return <p class="text-muted">No history entries match this filter.</p>;
                  }

                  return (
                    <div class="ticket-history-list">
                      {filteredHistory.map((entry) => (
                        <div key={entry.id} class="ticket-history-item">
                          <div class="ticket-history-head">
                            <strong class="ticket-history-summary">{entry.summary}</strong>
                            <span class="ticket-history-meta tabular-nums">
                              {new Date(entry.created_at.includes("T") ? entry.created_at : `${entry.created_at.replace(" ", "T")}Z`).toLocaleString()} · {entry.actor_name} ({entry.actor_role})
                            </span>
                          </div>
                          {entry.changes && entry.changes.length > 0 && (
                            <div class="ticket-history-diffs">
                              {entry.changes.map((chg, idx) => (
                                <div key={`${entry.id}-${chg.field}-${idx}`} class="ticket-history-diff">
                                  <span class="ticket-history-field">{chg.label}</span>
                                  <span class="ticket-history-before">{chg.before}</span>
                                  <span class="ticket-history-arrow">→</span>
                                  <span class="ticket-history-after">{chg.after}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  );
                })()}
              </>
            )}
          </div>
        </div>

        <div class="detail-sidebar">
          <div class="detail-sidebar-section">
            <h4>Status</h4>
            <div class="status-buttons" data-tour="job-status-select">
              {ALL_STATUSES.map((s) => (
                <button
                  key={s}
                  disabled={editDisabled}
                  class={`status-btn ${job.status === s ? "active" : ""}`}
                  onClick={() => handleStatusChange(s)}
                >
                  {s.replaceAll("_", " ")}
                </button>
              ))}
            </div>
          </div>

          {warrantyBillingEnabled && isAdminOrDispatcher && (
            <div class="detail-sidebar-section">
              <h4 style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <ShieldCheck size={14} /> Billing &amp; Payer
              </h4>
              <div class="form-group" style={{ marginBottom: "10px" }}>
                <label htmlFor="sidebar-billing-mode" style={{ fontSize: "12px" }}>
                  Billing Mode
                </label>
                <select
                  id="sidebar-billing-mode"
                  disabled={readOnly || savingBillingConfig}
                  value={jobBillingMode}
                  onChange={(e) => {
                    const nextMode = (e.target as HTMLSelectElement).value as JobBillingMode;
                    void handleQuickBillingConfigChange(
                      nextMode,
                      nextMode === "cod" ? null : job.payer_id || null,
                    );
                  }}
                >
                  <option value="cod">COD (Customer Direct)</option>
                  <option value="home_warranty">Home Warranty</option>
                  <option value="oem_warranty">OEM Warranty</option>
                  <option value="recall">Recall / No-Charge</option>
                </select>
              </div>
              {jobBillingMode !== "cod" && (
                <div class="form-group" style={{ marginBottom: 0 }}>
                  <label htmlFor="sidebar-payer-profile" style={{ fontSize: "12px" }}>
                    Payer Profile
                  </label>
                  <select
                    id="sidebar-payer-profile"
                    disabled={readOnly || savingBillingConfig}
                    value={job.payer_id || ""}
                    onChange={(e) => {
                      const nextPayerId = (e.target as HTMLSelectElement).value || null;
                      void handleQuickBillingConfigChange(jobBillingMode, nextPayerId);
                    }}
                  >
                    <option value="">Select payer...</option>
                    {job.payer_id && !billingPayers.some((p) => p.id === job.payer_id) && (
                      <option value={job.payer_id}>{job.payer_name || "Current payer"}</option>
                    )}
                    {billingPayers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          )}

          <div class="detail-sidebar-section">
            <h4 class="field-label-with-lock">
              <span>Lead Technician</span>
              {!canAssignDispatch && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
            </h4>
            <select
              class={!canAssignDispatch ? "is-field-locked" : undefined}
              disabled={editDisabled || !canAssignDispatch}
              value={job.technician_id || ""}
              onChange={(e) => {
                const val = (e.target as HTMLSelectElement).value;
                updateJob(job.id, { technician_id: val || null });
              }}
            >
              <option value="">Unassigned</option>
              {technicianLookup.map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>

            <div style={{ marginTop: "12px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" }}>
                <span class="text-muted" style={{ fontSize: "12px", fontWeight: 600 }}>
                  <Users size={12} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                  Assisting Crew
                </span>
                {!editDisabled && canAssignDispatch && !editingHelpers && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => {
                      setHelperDraft((job.helper_technician_ids || []).filter((id) => id !== job.technician_id));
                      setEditingHelpers(true);
                    }}
                  >
                    Edit Crew
                  </button>
                )}
              </div>

              {editingHelpers ? (
                <div>
                  <div class="helper-tech-chips">
                    {technicianLookup
                      .filter((t) => t.id !== job.technician_id)
                      .map((t) => {
                        const checked = helperDraft.includes(t.id);
                        return (
                          <label key={t.id} class={`helper-tech-chip${checked ? " is-checked" : ""}`}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setHelperDraft((prev) =>
                                  prev.includes(t.id) ? prev.filter((x) => x !== t.id) : [...prev, t.id],
                                )
                              }
                            />
                            <span class="tech-dot" style={{ background: t.color || "var(--accent)" }} />
                            <span>{t.name}</span>
                          </label>
                        );
                      })}
                  </div>
                  <div class="action-btns" style={{ marginTop: "8px" }}>
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      disabled={savingHelpers}
                      onClick={async () => {
                        setSavingHelpers(true);
                        try {
                          await updateJob(job.id, { helper_technician_ids: helperDraft });
                          await selectJob(job.id);
                          setEditingHelpers(false);
                        } catch (err) {
                          setError((err as Error).message);
                        } finally {
                          setSavingHelpers(false);
                        }
                      }}
                    >
                      {savingHelpers ? "Saving..." : "Save Crew"}
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={savingHelpers}
                      onClick={() => setEditingHelpers(false)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (job.helper_technicians || []).length === 0 ? (
                <p class="text-muted" style={{ fontSize: "12px", margin: 0 }}>No assisting technicians</p>
              ) : (
                <div class="helper-tech-list">
                  {job.helper_technicians!.map((h) => (
                    <span key={h.id} class="tech-pill" style={{ borderColor: h.color || "var(--text-muted)" }}>
                      <span class="tech-dot" style={{ background: h.color || "var(--text-muted)" }} />
                      {h.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div class="detail-sidebar-section">
            <h4>Automatic Time Log</h4>
            <dl class="time-log-list tabular-nums">
              <div><dt>En Route</dt><dd>{fmtTimestamp(job.en_route_at)}</dd></div>
              <div><dt>Started</dt><dd>{fmtTimestamp(job.started_at)}</dd></div>
              <div><dt>Completed</dt><dd>{fmtTimestamp(job.completed_at)}</dd></div>
              <div>
                <dt>
                  Wrench Time {wrenchMetrics.wrenchLive && <span class="live-dot" />}
                </dt>
                <dd style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span>{formatWrenchDuration(wrenchMetrics.wrenchMins)}</span>
                  {canEditWrenchTime && !isOffline && (
                    <button
                      type="button"
                      class="wrench-edit-btn"
                      onClick={openWrenchEditModal}
                      title="Edit saved Wrench Time duration"
                    >
                      <Edit3 size={11} /> Edit
                    </button>
                  )}
                </dd>
              </div>
              {job.drive_minutes ? <div><dt>Est. Drive</dt><dd>{job.drive_minutes} min</dd></div> : null}
            </dl>
          </div>

          {job.is_recurring === 1 && (
            <div class="detail-sidebar-section">
              <h4>Recurring</h4>
              <p class="text-muted">{job.recurrence_interval || "Not set"}</p>
            </div>
          )}
        </div>
      </div>

      {showScanner && (
        <BarcodeScannerModal
          onClose={() => setShowScanner(false)}
          onSelectAsset={(asset) => navigate(`/assets/${asset.id}`)}
          onSelectMaterial={(mat) => void addJobMaterial(job.id, mat.id, 1)}
          onSelectUnit={async (unit) => {
            try {
              await usePartUnitOffline(unit.id, {
                job_id: job.id,
                asset_id: job.asset_id,
                material_id: unit.material_id,
                unit_code: unit.unit_code,
              });
            } catch (err) {
              setError((err as Error).message);
            }
          }}
          onSelectBox={(box) => void handleSelectScannedBox(box)}
          onBoxUpdated={() => selectJob(job.id)}
        />
      )}
      {scannedBox && (
        <PartsBoxActionModal
          box={scannedBox}
          locations={boxLocations}
          onClose={() => setScannedBox(null)}
          onCompleted={() => selectJob(job.id)}
        />
      )}
      {showServiceReport && (
        <ServiceReportModal
          job={job}
          branding={workspace}
          onClose={() => setShowServiceReport(false)}
        />
      )}
      {showEditJob && (
        <EditJobModal
          job={job}
          onClose={() => setShowEditJob(false)}
          onSaved={() => {
            void selectJob(job.id);
            setBillingRefreshSignal((n) => n + 1);
          }}
        />
      )}
      {showEditCustomer && (
        <EditCustomerModal
          customerId={job.customer_id}
          onClose={() => setShowEditCustomer(false)}
        />
      )}
      {showQuoteBuilder && (
        <QuoteBuilderModal
          editingQuote={editingQuote}
          initialCustomerId={job.customer_id}
          initialJobId={job.id}
          initialAssetId={job.asset_id}
          pricebook={pricebook}
          onClose={() => {
            setShowQuoteBuilder(false);
            setEditingQuote(null);
          }}
          onSaved={async () => {
            await loadJobQuotes();
          }}
        />
      )}
      {presentingQuote && (
        <QuotePresentationModal
          quote={presentingQuote}
          onApprove={async (quoteId, optionId) => {
            await api("POST", `/api/quotes/${quoteId}/approve`, { option_id: optionId });
            setPresentingQuote(null);
            await loadJobQuotes();
          }}
          onClose={() => setPresentingQuote(null)}
        />
      )}
      {previewDispatchFile && job.attachment_id && (
        <AttachmentPreviewModal
          attachmentId={job.attachment_id}
          filename={job.attachment_filename}
          mimeType={job.attachment_mime_type}
          onClose={() => setPreviewDispatchFile(false)}
        />
      )}
      <PortalModal
        open={showWrenchEdit}
        title="Edit Wrench Time"
        subtitle={`${job.identifier} · ${job.customer_name || "Customer"}`}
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
              <label for="job-wrench-hours">Hours</label>
              <input
                id="job-wrench-hours"
                type="number"
                min="0"
                max="240"
                value={wrenchEditHours}
                onInput={(e) => setWrenchEditHours((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="form-group">
              <label for="job-wrench-mins">Minutes</label>
              <input
                id="job-wrench-mins"
                type="number"
                min="0"
                max="59"
                value={wrenchEditMins}
                onInput={(e) => setWrenchEditMins((e.target as HTMLInputElement).value)}
              />
            </div>
          </div>
          <div class="form-group">
            <label for="job-wrench-note">Reason / Note (optional)</label>
            <input
              id="job-wrench-note"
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
