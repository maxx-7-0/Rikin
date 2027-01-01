import { useEffect, useRef, useState } from "preact/hooks";
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  FileUp,
  Lock,
  MapPin,
  Phone,
  Search,
  Sparkles,
  UserCheck,
  UserPlus,
  Wrench,
  X,
  Zap,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { calendarDate } from "../calendar";
import { getShortcutLabels, loadDisplayPreferences } from "../preferences";
import type {
  DocumentAttachmentRef,
  Job,
  JobTemplate,
  ParsedDispatchResponse,
  Priority,
} from "../types";
import { AttachmentPreviewModal } from "./attachment-preview-modal";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import { useBackLayer } from "../hooks/use-back-layer";

interface IntakeAsset {
  id: string;
  name: string;
  serial_number: string;
  manufacturer: string;
  model: string;
  site_name: string | null;
  site_address: string | null;
}

interface IntakeRecentJob {
  id: string;
  identifier: string;
  status: string;
  scheduled_date: string;
  price: number;
  notes: string;
}

interface IntakeMatch {
  id: string;
  name: string;
  phone: string;
  email: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  lat?: number | null;
  lng?: number | null;
  assets: IntakeAsset[];
  recent_jobs: IntakeRecentJob[];
}

const ACCEPTED_DOC_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read selected file."));
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf("base64,");
      if (idx === -1) {
        reject(new Error("Unsupported file encoding."));
        return;
      }
      resolve(result.slice(idx + 7));
    };
    reader.readAsDataURL(file);
  });
}

function matchConfiguredOption(raw: unknown, options: readonly string[]): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  const matched = options.find((opt) => opt.trim().toLowerCase() === lower);
  return matched ?? trimmed;
}

export function RapidIntakeDrawer({
  initialFile,
  onCreated,
  onClose,
}: {
  initialFile?: File | null;
  onCreated?: (job: Job) => void;
  onClose: () => void;
}) {
  const {
    serviceTypes,
    technicianLookup,
    addCustomer,
    addJob,
    navigate,
    setError,
    getCoreFieldMeta,
    getAllowedTags,
    hasPermission,
    refreshCustomization,
  } = useApp();
  const [lookupQuery, setLookupQuery] = useState("");
  const [matches, setMatches] = useState<IntakeMatch[]>([]);
  const [searching, setSearching] = useState(false);
  const [selectedMatch, setSelectedMatch] = useState<IntakeMatch | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Document / screenshot autofill state
  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState("");
  const [extractNotice, setExtractNotice] = useState("");
  const [extractedSource, setExtractedSource] = useState("");
  const [attachment, setAttachment] = useState<DocumentAttachmentRef | null>(null);
  const [previewAttachmentOpen, setPreviewAttachmentOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  // Customer fields
  const [customerName, setCustomerName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [address, setAddress] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [zip, setZip] = useState("");
  const [emailOptIn, setEmailOptIn] = useState(true);
  const [smsOptIn, setSmsOptIn] = useState(true);
  const [assetId, setAssetId] = useState("");

  // Unit / Equipment quick-register fields (autofilled or manual)
  const [showUnitFields, setShowUnitFields] = useState(false);
  const [unitName, setUnitName] = useState("");
  const [unitManufacturer, setUnitManufacturer] = useState("");
  const [unitModel, setUnitModel] = useState("");
  const [unitSerial, setUnitSerial] = useState("");
  const [unitInstallDate, setUnitInstallDate] = useState("");
  const [unitSiteName, setUnitSiteName] = useState("");
  const [unitAccess, setUnitAccess] = useState("");
  const [unitWarrantyEnd, setUnitWarrantyEnd] = useState("");
  const [extractedDispatchRef, setExtractedDispatchRef] = useState("");

  // Dispatch fields
  const [serviceTypeId, setServiceTypeId] = useState("");
  const [technicianId, setTechnicianId] = useState("");
  const [scheduledDate, setScheduledDate] = useState(() => calendarDate(new Date()));
  const [scheduledTime, setScheduledTime] = useState("09:00");
  const [duration, setDuration] = useState("60");
  const [price, setPrice] = useState("0");
  const [priority, setPriority] = useState<Priority>("normal");
  const [notes, setNotes] = useState("");
  const [dispatchNotes, setDispatchNotes] = useState("");
  const [warrantyClaimNumber, setWarrantyClaimNumber] = useState("");
  const [approvalNumber, setApprovalNumber] = useState("");
  const [templates, setTemplates] = useState<JobTemplate[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [jobCustomFields, setJobCustomFields] = useState<Record<string, unknown>>({});
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [aiSuggestedCount, setAiSuggestedCount] = useState(0);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);
  const didInitialFileRef = useRef(false);

  useBackLayer({
    open: !previewAttachmentOpen,
    id: "rapid-intake-drawer",
    disabled: submitting,
    closeOnEscape: false,
    onClose,
  });

  useEffect(() => {
    searchInputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !previewAttachmentOpen && !submitting) onClose();
    };
    window.addEventListener("keydown", onKey);
    let active = true;
    void api<{ templates: JobTemplate[] }>("GET", "/api/job-templates?active=1")
      .then((res) => {
        if (active) setTemplates(res.templates || []);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose, previewAttachmentOpen, submitting]);

  const cNameMeta = getCoreFieldMeta("customer", "name");
  const cPhoneMeta = getCoreFieldMeta("customer", "phone");
  const cEmailMeta = getCoreFieldMeta("customer", "email");
  const cAddressMeta = getCoreFieldMeta("customer", "address");

  const jServiceMeta = getCoreFieldMeta("job", "service_type");
  const jPriorityMeta = getCoreFieldMeta("job", "priority");
  const jDateMeta = getCoreFieldMeta("job", "scheduled_date");
  const jTimeMeta = getCoreFieldMeta("job", "scheduled_time");
  const jDurationMeta = getCoreFieldMeta("job", "duration");
  const jPriceMeta = getCoreFieldMeta("job", "price");
  const jNotesMeta = getCoreFieldMeta("job", "notes");
  const jAddressMeta = getCoreFieldMeta("job", "address");
  const jDispatchSourceMeta = getCoreFieldMeta("job", "dispatch_source");
  const jWarrantyMeta = getCoreFieldMeta("job", "warranty_claim_number");
  const jApprovalMeta = getCoreFieldMeta("job", "approval_number");
  const canAssignDispatch = hasPermission("action.jobs.assign_dispatch");
  const canManageDispatchNotes = hasPermission("action.jobs.dispatch_notes");
  const rawDispatchSource = String(
    jobCustomFields.dispatch_source ?? jobCustomFields.cf_dispatch_source ?? "",
  ).trim();
  const dispatchSourceValue = matchConfiguredOption(rawDispatchSource, jDispatchSourceMeta.options);
  const hasMatchedDispatchSourceOption =
    !dispatchSourceValue ||
    jDispatchSourceMeta.options.some(
      (opt) => opt.trim().toLowerCase() === dispatchSourceValue.toLowerCase(),
    );

  const applyTemplate = (id: string) => {
    setTemplateId(id);
    const tpl = templates.find((t) => t.id === id);
    if (!tpl) return;
    if (tpl.service_type_id && jServiceMeta.can_edit) setServiceTypeId(tpl.service_type_id);
    if (tpl.default_priority && jPriorityMeta.can_edit) setPriority(tpl.default_priority);
    if (tpl.default_duration && jDurationMeta.can_edit) setDuration(String(tpl.default_duration));
    if (typeof tpl.default_price === "number" && jPriceMeta.can_edit) setPrice(String(tpl.default_price));
    if (tpl.default_notes && !notes.trim() && jNotesMeta.can_edit) setNotes(tpl.default_notes);
    if (tpl.custom_fields && Object.keys(tpl.custom_fields).length > 0) {
      const tplFields: Record<string, unknown> = { ...tpl.custom_fields };
      const tplDispatchSource = matchConfiguredOption(
        tplFields.dispatch_source ?? tplFields.cf_dispatch_source,
        jDispatchSourceMeta.options,
      );
      if (tplDispatchSource && jDispatchSourceMeta.can_edit && !jDispatchSourceMeta.is_hidden) {
        tplFields.dispatch_source = tplDispatchSource;
      } else {
        delete tplFields.dispatch_source;
        delete tplFields.cf_dispatch_source;
      }
      const tplWarranty = String(tplFields.warranty_claim_number ?? "").trim();
      if (tplWarranty && jWarrantyMeta.can_edit && !jWarrantyMeta.is_hidden) {
        setWarrantyClaimNumber(tplWarranty);
      }
      const tplApproval = String(tplFields.approval_number ?? "").trim();
      if (tplApproval && jApprovalMeta.can_edit && !jApprovalMeta.is_hidden) {
        setApprovalNumber(tplApproval);
      }
      setJobCustomFields((prev) => ({ ...prev, ...tplFields }));
    }
    if (tpl.tag_ids && tpl.tag_ids.length > 0 && hasPermission("action.tags.assign")) {
      setSelectedTagIds((prev) => Array.from(new Set([...prev, ...tpl.tag_ids])));
    }
  };

  useEffect(() => {
    if (initialFile && !didInitialFileRef.current) {
      didInitialFileRef.current = true;
      void handleDocumentUpload(initialFile);
    }
  }, [initialFile]);

  // Debounced duplicate phone/address/name lookup
  useEffect(() => {
    const q = lookupQuery.trim();
    if (q.length < 2) {
      setMatches([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await api<{ matches: IntakeMatch[] }>("GET", `/api/intake/lookup?q=${encodeURIComponent(q)}`);
        setMatches(res.matches || []);
      } catch {
        setMatches([]);
      } finally {
        setSearching(false);
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [lookupQuery]);

  const applyMatch = (m: IntakeMatch) => {
    setSelectedMatch(m);
    setCustomerName(m?.name ?? "");
    setPhone(m?.phone ?? "");
    setEmail(m?.email ?? "");
    setAddress([m?.address, m?.city, m?.state, m?.zip].filter(Boolean).join(", "));
    setCity(m?.city ?? "");
    setState(m?.state ?? "");
    setZip(m?.zip ?? "");
    setAssetId(m?.assets?.[0]?.id ?? "");
  };

  const clearMatch = () => {
    setSelectedMatch(null);
    setAssetId("");
  };

  const handleDocumentUpload = async (file: File | undefined) => {
    if (!file || extracting) return;
    const mime = file.type.toLowerCase();
    if (!ACCEPTED_DOC_TYPES.has(mime)) {
      setExtractError("Upload a PDF work order or a PNG/JPEG/WebP screenshot.");
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setExtractError("File must be under 15 MB.");
      return;
    }

    setExtractError("");
    setExtractNotice("");
    setExtractedSource("");
    setExtracting(true);
    try {
      const dataBase64 = await readFileAsBase64(file);
      const res = await api<ParsedDispatchResponse>("POST", "/api/ai/parse-dispatch", {
        file_name: file.name,
        mime_type: mime,
        data_base64: dataBase64,
      });

      if (res.attachment) {
        setAttachment(res.attachment);
      }

      const ext = res?.extracted ?? res?.legacy_extracted ?? null;
      const structured = res?.structured ?? null;

      if (res?.ai_status !== "parsed" || (!ext && !structured)) {
        setExtractNotice(
          res?.ai_status === "disabled"
            ? `Saved ${file.name} as a dispatch attachment. AI parsing is disabled — complete the ticket fields manually below.`
            : res?.ai_status === "unconfigured"
              ? `Saved ${file.name} as a dispatch attachment. Configure an AI provider in Settings to enable auto-fill, or fill the form manually below.`
              : `Saved ${file.name} as a dispatch attachment. Auto-fill failed (${res?.error || "parse error"}) — complete fields manually below.`,
        );
        return;
      }

      // Safely read every nested object & property with optional chaining + string fallbacks
      const cust = ext?.customer;
      const unit = ext?.unit ?? ext?.equipment;
      const equip = ext?.equipment;
      const disp = ext?.dispatch;

      const custName = (cust?.name ?? structured?.customer_name ?? "").trim();
      const custPhone = (cust?.phone ?? structured?.phone ?? "").trim();
      const custEmail = (cust?.email ?? structured?.email ?? "").trim();
      const custStreet = (cust?.address ?? "").trim();
      const custCity = (cust?.city ?? "").trim();
      const custState = (cust?.state ?? "").trim();
      const custZip = (cust?.zip ?? "").trim();
      const fullAddr =
        [custStreet, custCity, custState, custZip].filter(Boolean).join(", ") ||
        (structured?.service_address ?? "").trim();

      const extractedBrand = (unit?.manufacturer ?? equip?.brand ?? structured?.brand ?? "").trim();
      const extractedProduct = (unit?.product ?? equip?.product ?? structured?.product ?? structured?.equipment_type ?? "").trim();
      const extractedUnitName =
        (unit?.name ?? equip?.name ?? "").trim() ||
        [extractedBrand, extractedProduct].filter(Boolean).join(" ").trim();
      const extractedModel = (unit?.model ?? equip?.model ?? structured?.model_number ?? "").trim();
      const extractedSerial = (unit?.serial_number ?? equip?.serial_number ?? structured?.serial_number ?? "").trim();
      const extractedInstallDate = (unit?.install_date ?? equip?.install_date ?? structured?.install_date ?? "").trim();
      const extractedSiteName = (unit?.site_name ?? equip?.site_name ?? "").trim();
      const extractedAccess = (unit?.access_instructions ?? equip?.access_instructions ?? "").trim();
      const extractedWarrantyEnd = (unit?.warranty_end ?? equip?.warranty_end ?? "").trim();

      const extractedWarrantyNum = (
        disp?.warranty_claim_number ??
        disp?.warranty_number ??
        structured?.warranty_claim_number ??
        structured?.dispatch_warranty_number ??
        structured?.external_reference_id ??
        ""
      ).trim();
      setExtractedDispatchRef(extractedWarrantyNum);
      if (extractedWarrantyNum && jWarrantyMeta.can_edit && !jWarrantyMeta.is_hidden) {
        setWarrantyClaimNumber(extractedWarrantyNum);
      }

      const extractedApprovalNum = (
        disp?.approval_number ??
        structured?.approval_number ??
        ""
      ).trim();
      if (extractedApprovalNum && jApprovalMeta.can_edit && !jApprovalMeta.is_hidden) {
        setApprovalNumber(extractedApprovalNum);
      }

      const hasUnitInfo = Boolean(
        extractedUnitName ||
          extractedBrand ||
          extractedModel ||
          extractedSerial ||
          extractedInstallDate ||
          extractedSiteName,
      );

      const matched = (res?.matched_customer as IntakeMatch | null) ?? null;
      if (matched) {
        applyMatch(matched);
        if (hasUnitInfo) {
          const savedAssets = Array.isArray(matched.assets) ? matched.assets : [];
          const serialLower = extractedSerial.toLowerCase();
          const brandLower = extractedBrand.toLowerCase();
          const modelLower = extractedModel.toLowerCase();

          const matchingAsset =
            (serialLower
              ? savedAssets.find((a) => (a?.serial_number ?? "").trim().toLowerCase() === serialLower)
              : undefined) ||
            (brandLower && modelLower
              ? savedAssets.find(
                  (a) =>
                    (a?.manufacturer ?? "").trim().toLowerCase() === brandLower &&
                    (a?.model ?? "").trim().toLowerCase() === modelLower,
                )
              : undefined);

          if (matchingAsset?.id) {
            setAssetId(matchingAsset.id);
          } else {
            // Repeat customer calling about a different appliance: default to registering the new extracted unit
            setAssetId("");
            setShowUnitFields(true);
          }
        }
      } else {
        setSelectedMatch(null);
        setAssetId("");
        if (custName) setCustomerName(custName);
        if (custPhone) setPhone(custPhone);
        if (custEmail) setEmail(custEmail);
        if (fullAddr) setAddress(fullAddr);
        if (custCity) setCity(custCity);
        if (custState) setState(custState);
        if (custZip) setZip(custZip);
      }

      if (hasUnitInfo) {
        setShowUnitFields(true);
        setUnitName(extractedUnitName);
        setUnitManufacturer(extractedBrand);
        setUnitModel(extractedModel);
        setUnitSerial(extractedSerial);
        setUnitInstallDate(extractedInstallDate);
        setUnitSiteName(extractedSiteName);
        setUnitAccess(extractedAccess);
        setUnitWarrantyEnd(extractedWarrantyEnd);
      }

      const extractedNotes = (disp?.complaint_or_notes ?? disp?.issue_description ?? structured?.problem_description ?? "").trim();
      if (extractedNotes) setNotes(extractedNotes);
      if (disp?.priority === "high" || disp?.priority === "normal" || disp?.priority === "low" || disp?.priority === "urgent") {
        setPriority(disp.priority);
      }
      const extractedDate = (disp?.preferred_date ?? structured?.scheduled_date ?? "").trim();
      if (extractedDate) setScheduledDate(extractedDate);
      const extractedTime = (disp?.preferred_time ?? "").trim();
      if (extractedTime) setScheduledTime(extractedTime);

      if (res?.matched_service_type_id) {
        const st = serviceTypes.find((s) => s.id === res.matched_service_type_id);
        if (jServiceMeta.can_edit) setServiceTypeId(res.matched_service_type_id);
        if (st) {
          if (jDurationMeta.can_edit) setDuration(String(st.default_duration));
          if (jPriceMeta.can_edit) setPrice(String(st.default_price));
        }
      }

      let suggestedTotal = 0;
      const nextSuggestedCustom: Record<string, unknown> = {
        ...(res?.suggested_custom_fields || {}),
      };
      const extractedDispatchSourceRaw =
        nextSuggestedCustom.dispatch_source ??
        nextSuggestedCustom.cf_dispatch_source ??
        disp?.dispatch_source ??
        structured?.dispatch_source ??
        structured?.work_order_source ??
        "";
      const normalizedExtractedSource = matchConfiguredOption(
        extractedDispatchSourceRaw,
        jDispatchSourceMeta.options,
      );
      if (normalizedExtractedSource && jDispatchSourceMeta.can_edit && !jDispatchSourceMeta.is_hidden) {
        nextSuggestedCustom.dispatch_source = normalizedExtractedSource;
      } else {
        delete nextSuggestedCustom.dispatch_source;
        delete nextSuggestedCustom.cf_dispatch_source;
      }
      if (Object.keys(nextSuggestedCustom).length > 0) {
        // Refresh customization definitions in case Dispatch Source or Product auto-appended a new dropdown option
        void refreshCustomization();
        setJobCustomFields((prev) => ({ ...prev, ...nextSuggestedCustom }));
        suggestedTotal += Object.keys(nextSuggestedCustom).length;
      }
      if (Array.isArray(res?.suggested_tags) && res.suggested_tags.length > 0 && hasPermission("action.tags.assign")) {
        const nextTagIds = res.suggested_tags.map((t) => t.id).filter(Boolean);
        setSelectedTagIds((prev) => Array.from(new Set([...prev, ...nextTagIds])));
        suggestedTotal += nextTagIds.length;
      }
      setAiSuggestedCount(suggestedTotal);

      setExtractedSource(`${file.name} (${res?.provider_mode || "ai"})`);
    } catch (err) {
      setExtractError((err as Error)?.message || "Failed to parse uploaded document.");
    } finally {
      setExtracting(false);
    }
  };

  const registerAutofilledUnit = async (customerId: string): Promise<string | null> => {
    const hasUnitInput = Boolean(unitName.trim() || unitSerial.trim() || unitModel.trim() || unitManufacturer.trim());
    if (!hasUnitInput) return null;

    // Pick existing site or create one
    const sitesRes = await api<{ sites: Array<{ id: string; name: string }> }>(
      "GET",
      `/api/customers/${customerId}/sites`,
    );
    let siteId = sitesRes.sites?.[0]?.id || "";
    if (!siteId) {
      const createdSite = await api<{ id: string }>("POST", `/api/customers/${customerId}/sites`, {
        name: unitSiteName.trim() || "Primary Service Site",
        address: address.trim(),
        access_instructions: unitAccess.trim(),
      });
      siteId = createdSite.id;
    }

    const fallbackName = [unitManufacturer.trim(), unitModel.trim()].filter(Boolean).join(" ") || "Equipment Unit";
    const fallbackSerial = extractedDispatchRef
      ? `PENDING-${extractedDispatchRef}`
      : `SN-${Date.now().toString().slice(-6)}`;
    const createdAsset = await api<{ id: string }>("POST", `/api/customers/${customerId}/assets`, {
      site_id: siteId,
      name: unitName.trim() || fallbackName,
      serial_number: unitSerial.trim() || fallbackSerial,
      manufacturer: unitManufacturer.trim(),
      model: unitModel.trim(),
      installation_date: unitInstallDate.trim(),
      warranty_end: unitWarrantyEnd.trim(),
      notes: unitAccess.trim(),
    });
    return createdAsset.id;
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (submitting) return;
    if (!selectedMatch && cNameMeta.can_edit && !customerName.trim()) {
      setError("Enter a customer name or select an existing customer.");
      return;
    }
    setSubmitting(true);
    try {
      let customerId = selectedMatch?.id || "";
      if (!customerId) {
        const customerPayload: Record<string, unknown> = {
          name: cNameMeta.can_edit ? customerName.trim() : customerName.trim() || "Caller",
          email_opt_in: emailOptIn ? 1 : 0,
          sms_opt_in: smsOptIn ? 1 : 0,
        };
        if (cPhoneMeta.can_edit) customerPayload.phone = phone.trim();
        if (cEmailMeta.can_edit) customerPayload.email = email.trim();
        if (cAddressMeta.can_edit) {
          customerPayload.address = address.trim();
          customerPayload.city = city.trim();
          customerPayload.state = state.trim();
          customerPayload.zip = zip.trim();
        }
        const created = await addCustomer(customerPayload);
        customerId = created.id;
      }

      let resolvedAssetId: string | null = assetId || null;
      if (!resolvedAssetId && showUnitFields) {
        resolvedAssetId = await registerAutofilledUnit(customerId);
      }

      const submitCustomFields: Record<string, unknown> = { ...jobCustomFields };
      if (jDispatchSourceMeta.can_edit && !jDispatchSourceMeta.is_hidden) {
        if (dispatchSourceValue) {
          submitCustomFields.dispatch_source = dispatchSourceValue;
        } else {
          delete submitCustomFields.dispatch_source;
        }
      } else {
        delete submitCustomFields.dispatch_source;
        delete submitCustomFields.cf_dispatch_source;
      }

      const jobPayload: Record<string, unknown> = {
        customer_id: customerId,
        asset_id: resolvedAssetId,
        template_id: templateId || null,
        attachment_id: attachment?.id || null,
        custom_fields: submitCustomFields,
        tag_ids: selectedTagIds,
      };
      if (jDurationMeta.can_edit) {
        jobPayload.duration = parseInt(duration, 10) || 60;
      }
      if (jServiceMeta.can_edit) jobPayload.service_type_id = serviceTypeId || null;
      if (canAssignDispatch) jobPayload.technician_id = technicianId || null;
      if (jDateMeta.can_edit) jobPayload.scheduled_date = scheduledDate;
      if (jTimeMeta.can_edit) jobPayload.scheduled_time = scheduledTime;
      if (jPriceMeta.can_edit) jobPayload.price = parseFloat(price) || 0;
      if (jPriorityMeta.can_edit) jobPayload.priority = priority;
      if (jAddressMeta.can_edit) jobPayload.address = address.trim();
      if (jNotesMeta.can_edit) jobPayload.notes = notes.trim();
      if (jDispatchSourceMeta.can_edit && !jDispatchSourceMeta.is_hidden && dispatchSourceValue) {
        jobPayload.dispatch_source = dispatchSourceValue;
      }
      if (jWarrantyMeta.can_edit && !jWarrantyMeta.is_hidden && warrantyClaimNumber.trim()) {
        jobPayload.warranty_claim_number = warrantyClaimNumber.trim();
      }
      if (jApprovalMeta.can_edit && !jApprovalMeta.is_hidden && approvalNumber.trim()) {
        jobPayload.approval_number = approvalNumber.trim();
      }
      if (canManageDispatchNotes && dispatchNotes.trim()) {
        jobPayload.dispatch_notes = dispatchNotes.trim();
      }

      const job = await addJob(jobPayload as Parameters<typeof addJob>[0]);
      onClose();
      if (onCreated && job) {
        onCreated(job);
      } else if (job?.id) {
        navigate(`/jobs/${job.id}`);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div class="drawer-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label="Rapid Call Intake">
      <aside class="intake-drawer" onClick={(e) => e.stopPropagation()}>
        <div class="intake-drawer-head">
          <div class="intake-drawer-title">
            <Zap size={18} />
            <div>
              <h2>Rapid Call Intake</h2>
              <span class="text-muted">
                {loadDisplayPreferences().keyboardShortcutsEnabled ? (
                  <span class="kbd-desktop-only">
                    Shortcut <kbd>{getShortcutLabels().intakeKbd}</kbd> ·{" "}
                  </span>
                ) : null}
                Caller lookup or PDF/screenshot autofill
              </span>
            </div>
          </div>
          <button type="button" class="btn-icon" onClick={onClose} aria-label="Close rapid intake">
            <X size={18} />
          </button>
        </div>

        <form class="intake-drawer-body" onSubmit={(e) => void handleSubmit(e)}>
          {/* Automated PDF / Screenshot Dispatch Autofill */}
          <div class="intake-ai-box">
            <div class="intake-ai-head">
              <span><Sparkles size={14} /> Auto-Fill from PDF or Screenshot</span>
              {extractedSource && !extracting && (
                <span class="intake-ai-done">Autofilled from {extractedSource}</span>
              )}
            </div>
            <input
              ref={docInputRef}
              type="file"
              accept="application/pdf,image/png,image/jpeg,image/webp"
              style={{ display: "none" }}
              onChange={(e) => {
                const input = e.target as HTMLInputElement;
                void handleDocumentUpload(input.files?.[0]);
                input.value = "";
              }}
            />
            <button
              type="button"
              class={`intake-ai-dropzone ${dragOver ? "is-dragover" : ""}`}
              disabled={extracting}
              onClick={() => docInputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                void handleDocumentUpload(e.dataTransfer?.files?.[0]);
              }}
            >
              <FileUp size={16} />
              <span>
                {extracting
                  ? "Reading document & extracting customer, unit, and complaint..."
                  : "Drop or choose PDF work order, warranty sheet, or email screenshot"}
              </span>
            </button>
            {attachment && (
              <div class="ai-attachment-strip">
                <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
                  <FileText size={14} />
                  <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {attachment.filename}
                  </strong>
                </span>
                <div class="action-btns">
                  <button type="button" class="btn btn-sm" onClick={() => setPreviewAttachmentOpen(true)}>
                    Preview
                  </button>
                  <button type="button" class="btn btn-sm" onClick={() => setAttachment(null)}>
                    Detach
                  </button>
                </div>
              </div>
            )}
            {extractNotice && (
              <div class="intake-ai-notice" role="status">
                <AlertCircle size={14} />
                <span>{extractNotice}</span>
              </div>
            )}
            {extractError && (
              <div class="intake-ai-alert" role="alert">
                <AlertCircle size={14} />
                <span>{extractError}</span>
              </div>
            )}
          </div>

          {/* Instant Duplicate Phone / Address Lookup */}
          <div class="intake-lookup-box">
            <label htmlFor="rapid-intake-search">
              <Search size={14} /> Instant Caller Lookup (Phone, Street Address, or Name)
            </label>
            <input
              ref={searchInputRef}
              id="rapid-intake-search"
              type="text"
              placeholder="Start typing phone number or street address..."
              value={lookupQuery}
              onInput={(e) => {
                const v = (e.target as HTMLInputElement).value;
                setLookupQuery(v);
                if (!selectedMatch && /^\+?[\d\s\-()]{4,}$/.test(v.trim())) {
                  setPhone(v.trim());
                }
              }}
            />

            {searching && <div class="text-muted" style={{ fontSize: "12px" }}>Checking existing customers...</div>}

            {!selectedMatch && matches.length > 0 && (
              <div class="intake-matches">
                <div class="intake-matches-label">Repeat Customers Found — Click to Auto-Fill</div>
                {matches.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    class="intake-match-card"
                    onClick={() => applyMatch(m)}
                  >
                    <div class="intake-match-top">
                      <strong>{m.name}</strong>
                      {m.phone && (
                        <span class="tabular-nums text-muted">
                          <Phone size={12} /> {m.phone}
                        </span>
                      )}
                    </div>
                    <div class="intake-match-addr">
                      <MapPin size={12} /> {[m.address, m.city, m.state].filter(Boolean).join(", ") || "No address"}
                    </div>
                    <div class="intake-match-meta">
                      <span><Wrench size={11} /> {m.assets.length} asset{m.assets.length === 1 ? "" : "s"}</span>
                      <span>{m.recent_jobs.length} recent job{m.recent_jobs.length === 1 ? "" : "s"}</span>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {selectedMatch && (
              <div class="intake-selected-banner">
                <div>
                  <div class="intake-selected-head">
                    <UserCheck size={15} />
                    <strong>Repeat Customer: {selectedMatch.name}</strong>
                    <button type="button" class="btn btn-sm" onClick={clearMatch}>Switch / New</button>
                  </div>
                  {selectedMatch.recent_jobs.length > 0 && (
                    <div class="intake-recent-strip">
                      Last visit: <strong>{selectedMatch.recent_jobs[0].identifier}</strong> ({selectedMatch.recent_jobs[0].scheduled_date} · {selectedMatch.recent_jobs[0].status.replaceAll("_", " ")})
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Customer Fields */}
          <div class="intake-section-label">
            {selectedMatch ? <UserCheck size={14} /> : <UserPlus size={14} />}
            <span>{selectedMatch ? "Matched Customer & Equipment" : "New Customer Details"}</span>
          </div>

          <div class="form-grid">
            <div class="form-group">
              <label class="field-label-with-lock">
                <span>{cNameMeta.label} *</span>
                {!selectedMatch && !cNameMeta.can_edit && (
                  <span class="field-lock-hint"><Lock size={11} /> Read-only</span>
                )}
              </label>
              <input
                type="text"
                class={!selectedMatch && !cNameMeta.can_edit ? "is-field-locked" : undefined}
                required={!selectedMatch && cNameMeta.can_edit}
                disabled={Boolean(selectedMatch) || !cNameMeta.can_edit}
                value={customerName}
                onInput={(e) => setCustomerName((e.target as HTMLInputElement).value)}
                placeholder={cNameMeta.placeholder || "Full name or company"}
              />
            </div>
            {!cPhoneMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{cPhoneMeta.label}</span>
                  {!selectedMatch && !cPhoneMeta.can_edit && (
                    <span class="field-lock-hint"><Lock size={11} /> Read-only</span>
                  )}
                </label>
                <input
                  type="tel"
                  class={!selectedMatch && !cPhoneMeta.can_edit ? "is-field-locked" : undefined}
                  disabled={Boolean(selectedMatch) || !cPhoneMeta.can_edit}
                  value={phone}
                  onInput={(e) => setPhone((e.target as HTMLInputElement).value)}
                  placeholder={cPhoneMeta.placeholder || "(555) 234-5678"}
                />
              </div>
            )}
            {!cEmailMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{cEmailMeta.label}</span>
                  {!selectedMatch && !cEmailMeta.can_edit && (
                    <span class="field-lock-hint"><Lock size={11} /> Read-only</span>
                  )}
                </label>
                <input
                  type="email"
                  class={!selectedMatch && !cEmailMeta.can_edit ? "is-field-locked" : undefined}
                  disabled={Boolean(selectedMatch) || !cEmailMeta.can_edit}
                  value={email}
                  onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
                  placeholder={cEmailMeta.placeholder || "dispatch@customer.com"}
                />
              </div>
            )}
            {!(selectedMatch ? jAddressMeta.is_hidden : cAddressMeta.is_hidden && jAddressMeta.is_hidden) && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>
                    {jAddressMeta.label || "Service Address"}
                    {jAddressMeta.is_required ? " *" : ""}
                  </span>
                  {!(selectedMatch ? jAddressMeta.can_edit : (cAddressMeta.can_edit || jAddressMeta.can_edit)) && (
                    <span class="field-lock-hint"><Lock size={11} /> Read-only</span>
                  )}
                </label>
                <input
                  type="text"
                  class={!(selectedMatch ? jAddressMeta.can_edit : (cAddressMeta.can_edit || jAddressMeta.can_edit)) ? "is-field-locked" : undefined}
                  required={
                    jAddressMeta.is_required &&
                    !jAddressMeta.is_hidden &&
                    (selectedMatch ? jAddressMeta.can_edit : (cAddressMeta.can_edit || jAddressMeta.can_edit))
                  }
                  disabled={selectedMatch ? !jAddressMeta.can_edit : (!cAddressMeta.can_edit && !jAddressMeta.can_edit)}
                  value={address}
                  onInput={(e) => setAddress((e.target as HTMLInputElement).value)}
                  placeholder={jAddressMeta.placeholder || "Street, City, State"}
                />
              </div>
            )}

            {!selectedMatch && (
              <div class="form-group full-width">
                <label>Notification Preferences</label>
                <div class="customer-optin-row">
                  <label class="customer-optin-toggle">
                    <input
                      type="checkbox"
                      checked={emailOptIn}
                      onChange={(e) => setEmailOptIn((e.target as HTMLInputElement).checked)}
                    />
                    <span>Email Notifications</span>
                  </label>
                  <label class="customer-optin-toggle">
                    <input
                      type="checkbox"
                      checked={smsOptIn}
                      onChange={(e) => setSmsOptIn((e.target as HTMLInputElement).checked)}
                    />
                    <span>SMS Notifications</span>
                  </label>
                </div>
              </div>
            )}

            {selectedMatch && selectedMatch.assets.length > 0 && (
              <div class="form-group full-width">
                <label>Equipment / Asset on Site</label>
                <select value={assetId} onChange={(e) => setAssetId((e.target as HTMLSelectElement).value)}>
                  <option value="">Register a new unit or leave unlinked</option>
                  {selectedMatch.assets.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} {a.manufacturer || a.model ? `(${[a.manufacturer, a.model].filter(Boolean).join(" ")})` : ""} {a.serial_number ? `· S/N ${a.serial_number}` : ""}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {!assetId && (
              <div class="form-group full-width">
                <button
                  type="button"
                  class="btn btn-sm intake-unit-toggle"
                  onClick={() => setShowUnitFields((v) => !v)}
                >
                  <Wrench size={13} />
                  {showUnitFields ? "Hide Unit / Equipment Details" : "Add / Review Unit Details (Model & Serial)"}
                </button>
              </div>
            )}

            {!assetId && showUnitFields && (
              <>
                <div class="form-group">
                  <label>Unit Name / Tag</label>
                  <input
                    type="text"
                    value={unitName}
                    onInput={(e) => setUnitName((e.target as HTMLInputElement).value)}
                    placeholder="e.g. RTU-2 Package Unit"
                  />
                </div>
                <div class="form-group">
                  <label>Serial Number</label>
                  <input
                    type="text"
                    value={unitSerial}
                    onInput={(e) => setUnitSerial((e.target as HTMLInputElement).value)}
                    placeholder="S/N"
                  />
                </div>
                <div class="form-group">
                  <label>Manufacturer / Brand</label>
                  <input
                    type="text"
                    value={unitManufacturer}
                    onInput={(e) => setUnitManufacturer((e.target as HTMLInputElement).value)}
                    placeholder="Carrier, Trane, Lennox..."
                  />
                </div>
                <div class="form-group">
                  <label>Model Number</label>
                  <input
                    type="text"
                    value={unitModel}
                    onInput={(e) => setUnitModel((e.target as HTMLInputElement).value)}
                    placeholder="Model #"
                  />
                </div>
                <div class="form-group">
                  <label>Install Date</label>
                  <input
                    type="date"
                    value={unitInstallDate}
                    onChange={(e) => setUnitInstallDate((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group">
                  <label>Warranty End Date</label>
                  <input
                    type="date"
                    value={unitWarrantyEnd}
                    onChange={(e) => setUnitWarrantyEnd((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="form-group full-width">
                  <label>Site / Area</label>
                  <input
                    type="text"
                    value={unitSiteName}
                    onInput={(e) => setUnitSiteName((e.target as HTMLInputElement).value)}
                    placeholder="Building B / Laundry Room / Kitchen"
                  />
                </div>
                <div class="form-group full-width">
                  <label>Site Access Instructions</label>
                  <input
                    type="text"
                    value={unitAccess}
                    onInput={(e) => setUnitAccess((e.target as HTMLInputElement).value)}
                    placeholder="Gate code, roof hatch key, check-in contact..."
                  />
                </div>
              </>
            )}
          </div>

          {/* Dispatch & Job Fields */}
          <div class="intake-section-label">
            <CheckCircle2 size={14} />
            <span>Dispatch Schedule &amp; Scope</span>
          </div>

          <div class="form-grid">
            {templates.length > 0 && (
              <div class="form-group full-width template-picker-bar">
                <label htmlFor="rapid-job-template">Start from Template (Optional)</label>
                <select
                  id="rapid-job-template"
                  value={templateId}
                  onChange={(e) => applyTemplate((e.target as HTMLSelectElement).value)}
                >
                  <option value="">None (Manual entry)</option>
                  {templates.map((tpl) => (
                    <option key={tpl.id} value={tpl.id}>
                      {tpl.name} · {tpl.default_duration}m · ${tpl.default_price}
                      {tpl.checklist_items.length > 0 ? ` (${tpl.checklist_items.length} steps)` : ""}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {!jServiceMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{jServiceMeta.label}{jServiceMeta.is_required ? " *" : ""}</span>
                  {!jServiceMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <select
                  class={!jServiceMeta.can_edit ? "is-field-locked" : undefined}
                  disabled={!jServiceMeta.can_edit}
                  required={jServiceMeta.is_required && jServiceMeta.can_edit && !jServiceMeta.is_hidden}
                  value={serviceTypeId}
                  onChange={(e) => {
                    const id = (e.target as HTMLSelectElement).value;
                    const st = serviceTypes.find((s) => s.id === id);
                    setServiceTypeId(id);
                    if (st) {
                      if (jDurationMeta.can_edit) setDuration(String(st.default_duration));
                      if (jPriceMeta.can_edit) setPrice(String(st.default_price));
                    }
                  }}
                >
                  <option value="">{jServiceMeta.placeholder || "Select service..."}</option>
                  {serviceTypes.map((st) => (
                    <option key={st.id} value={st.id}>{st.name} (${st.default_price})</option>
                  ))}
                </select>
              </div>
            )}
            {!jPriorityMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{jPriorityMeta.label}{jPriorityMeta.is_required ? " *" : ""}</span>
                  {!jPriorityMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <select
                  class={!jPriorityMeta.can_edit ? "is-field-locked" : undefined}
                  disabled={!jPriorityMeta.can_edit}
                  required={jPriorityMeta.is_required && jPriorityMeta.can_edit && !jPriorityMeta.is_hidden}
                  value={priority}
                  onChange={(e) => setPriority((e.target as HTMLSelectElement).value as Priority)}
                >
                  <option value="low">Low</option>
                  <option value="normal">Normal</option>
                  <option value="high">High</option>
                  <option value="urgent">Urgent / Emergency</option>
                </select>
              </div>
            )}
            <div class="form-group">
              <label class="field-label-with-lock">
                <span>{jDateMeta.label} *</span>
                {!jDateMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
              </label>
              <input
                type="date"
                class={!jDateMeta.can_edit ? "is-field-locked" : undefined}
                required={jDateMeta.can_edit}
                disabled={!jDateMeta.can_edit}
                value={scheduledDate}
                onChange={(e) => setScheduledDate((e.target as HTMLInputElement).value)}
              />
            </div>
            {!jTimeMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{jTimeMeta.label}{jTimeMeta.is_required ? " *" : ""}</span>
                  {!jTimeMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="time"
                  class={!jTimeMeta.can_edit ? "is-field-locked" : undefined}
                  required={jTimeMeta.is_required && jTimeMeta.can_edit && !jTimeMeta.is_hidden}
                  disabled={!jTimeMeta.can_edit}
                  value={scheduledTime}
                  onChange={(e) => setScheduledTime((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
            <div class="form-group">
              <label class="field-label-with-lock">
                <span>Assign Technician</span>
                {!canAssignDispatch && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
              </label>
              <select
                class={!canAssignDispatch ? "is-field-locked" : undefined}
                disabled={!canAssignDispatch}
                value={technicianId}
                onChange={(e) => setTechnicianId((e.target as HTMLSelectElement).value)}
              >
                <option value="">Leave Unassigned (Dispatch Queue)</option>
                {technicianLookup.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </div>
            {!jDurationMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{jDurationMeta.label}{jDurationMeta.is_required ? " *" : ""}</span>
                  {!jDurationMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="number"
                  min="1"
                  step="1"
                  class={!jDurationMeta.can_edit ? "is-field-locked" : undefined}
                  disabled={!jDurationMeta.can_edit}
                  required={jDurationMeta.is_required && jDurationMeta.can_edit && !jDurationMeta.is_hidden}
                  placeholder={jDurationMeta.placeholder || "60"}
                  value={duration}
                  onInput={(e) => setDuration((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
            {!jPriceMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{jPriceMeta.label}{jPriceMeta.is_required ? " *" : ""}</span>
                  {!jPriceMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  class={!jPriceMeta.can_edit ? "is-field-locked" : undefined}
                  disabled={!jPriceMeta.can_edit}
                  required={jPriceMeta.is_required && jPriceMeta.can_edit && !jPriceMeta.is_hidden}
                  placeholder={jPriceMeta.placeholder || "0.00"}
                  value={price}
                  onInput={(e) => setPrice((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
            {!jDispatchSourceMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{jDispatchSourceMeta.label}{jDispatchSourceMeta.is_required ? " *" : ""}</span>
                  {!jDispatchSourceMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <select
                  class={!jDispatchSourceMeta.can_edit ? "is-field-locked" : undefined}
                  disabled={!jDispatchSourceMeta.can_edit}
                  required={jDispatchSourceMeta.is_required && jDispatchSourceMeta.can_edit && !jDispatchSourceMeta.is_hidden}
                  value={dispatchSourceValue}
                  onChange={(e) => {
                    const val = (e.target as HTMLSelectElement).value;
                    setJobCustomFields((prev) => ({
                      ...prev,
                      dispatch_source: val,
                    }));
                  }}
                >
                  <option value="">{jDispatchSourceMeta.placeholder || "Select dispatch source..."}</option>
                  {!hasMatchedDispatchSourceOption && (
                    <option value={dispatchSourceValue}>{dispatchSourceValue}</option>
                  )}
                  {jDispatchSourceMeta.options.map((opt) => (
                    <option key={opt} value={opt}>{opt}</option>
                  ))}
                </select>
              </div>
            )}
            {!jWarrantyMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{jWarrantyMeta.label}{jWarrantyMeta.is_required ? " *" : ""}</span>
                  {!jWarrantyMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="text"
                  class={!jWarrantyMeta.can_edit ? "is-field-locked" : undefined}
                  disabled={!jWarrantyMeta.can_edit}
                  required={jWarrantyMeta.is_required && jWarrantyMeta.can_edit && !jWarrantyMeta.is_hidden}
                  placeholder={jWarrantyMeta.placeholder || "Claim / Dispatch #"}
                  value={warrantyClaimNumber}
                  onInput={(e) => setWarrantyClaimNumber((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
            {!jApprovalMeta.is_hidden && (
              <div class="form-group">
                <label class="field-label-with-lock">
                  <span>{jApprovalMeta.label}{jApprovalMeta.is_required ? " *" : ""}</span>
                  {!jApprovalMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <input
                  type="text"
                  class={!jApprovalMeta.can_edit ? "is-field-locked" : undefined}
                  disabled={!jApprovalMeta.can_edit}
                  required={jApprovalMeta.is_required && jApprovalMeta.can_edit && !jApprovalMeta.is_hidden}
                  placeholder={jApprovalMeta.placeholder || "Authorization #"}
                  value={approvalNumber}
                  onInput={(e) => setApprovalNumber((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
            {!jNotesMeta.is_hidden && (
              <div class="form-group full-width">
                <label class="field-label-with-lock">
                  <span>{jNotesMeta.label}{jNotesMeta.is_required ? " *" : ""}</span>
                  {!jNotesMeta.can_edit && <span class="field-lock-hint"><Lock size={11} /> Read-only</span>}
                </label>
                <textarea
                  rows={2}
                  class={!jNotesMeta.can_edit ? "is-field-locked" : undefined}
                  disabled={!jNotesMeta.can_edit}
                  required={jNotesMeta.is_required && jNotesMeta.can_edit && !jNotesMeta.is_hidden}
                  placeholder={jNotesMeta.placeholder || "No cooling, breaker tripped, gate code..."}
                  value={notes}
                  onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)}
                />
                <small class="text-muted" style={{ fontSize: "11.5px" }}>
                  Visible to Dispatch &amp; Field Techs; includes portal/complaint notes
                </small>
              </div>
            )}
            {canManageDispatchNotes && (
              <div class="form-group full-width">
                <label class="field-label-with-lock">
                  <span>Internal Dispatch Notes</span>
                  <span class="field-lock-hint"><Lock size={11} /> Office only</span>
                </label>
                <textarea
                  rows={2}
                  placeholder="Office scheduling notes, routing context, or internal handoff..."
                  value={dispatchNotes}
                  onInput={(e) => setDispatchNotes((e.target as HTMLTextAreaElement).value)}
                />
                <small class="text-muted" style={{ fontSize: "11.5px" }}>
                  Office scheduling only; hidden from customers, Service Reports, and Tech HUD
                </small>
              </div>
            )}
          </div>

          {aiSuggestedCount > 0 && (
            <div class="intake-ai-notice" role="status" style={{ marginTop: "8px" }}>
              <Sparkles size={14} />
              <span>AI suggested {aiSuggestedCount} custom field/tag value{aiSuggestedCount === 1 ? "" : "s"} below — review before booking.</span>
            </div>
          )}

          <div data-tour="rapid-intake-tags" style={{ marginTop: "10px" }}>
            <EntityTagsPicker
              entityType="job"
              selectedTagIds={selectedTagIds}
              onChangeTagIds={setSelectedTagIds}
              label="Job Tags"
            />
          </div>

          <DynamicCustomFields
            entityType="job"
            values={jobCustomFields}
            onChange={setJobCustomFields}
            coreValues={{
              customer_name: customerName,
              scheduled_date: scheduledDate,
              scheduled_time: scheduledTime,
              service_type: serviceTypes.find((s) => s.id === serviceTypeId)?.name || "",
              priority,
              address,
              duration,
              price,
              notes,
              dispatch_source: dispatchSourceValue,
              warranty_claim_number: warrantyClaimNumber.trim(),
              approval_number: approvalNumber.trim(),
            }}
            hasNativeWarrantyNumber={!jWarrantyMeta.is_hidden}
            hasNativeApprovalNumber={!jApprovalMeta.is_hidden}
            assignedTags={getAllowedTags("job").filter((t) => selectedTagIds.includes(t.id))}
          />

          <div class="intake-drawer-footer">
            <button type="button" class="btn" onClick={onClose}>Cancel</button>
            <button type="submit" class="btn btn-primary" disabled={submitting}>
              <Zap size={15} /> {submitting ? "Creating..." : "Book Job Now"}
            </button>
          </div>
        </form>
      </aside>

      {previewAttachmentOpen && attachment && (
        <AttachmentPreviewModal
          attachmentId={attachment.id}
          filename={attachment.filename}
          mimeType={attachment.mime_type}
          onClose={() => setPreviewAttachmentOpen(false)}
        />
      )}
    </div>
  );
}
