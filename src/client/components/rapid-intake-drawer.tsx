import { useEffect, useRef, useState } from "preact/hooks";
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  FileUp,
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
import type {
  DocumentAttachmentRef,
  Job,
  ParsedDispatchResponse,
  Priority,
} from "../types";
import { AttachmentPreviewModal } from "./attachment-preview-modal";
import { EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";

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
  const [assetId, setAssetId] = useState("");

  // Unit / Equipment quick-register fields (autofilled or manual)
  const [showUnitFields, setShowUnitFields] = useState(false);
  const [unitName, setUnitName] = useState("");
  const [unitManufacturer, setUnitManufacturer] = useState("");
  const [unitModel, setUnitModel] = useState("");
  const [unitSerial, setUnitSerial] = useState("");
  const [unitSiteName, setUnitSiteName] = useState("");
  const [unitAccess, setUnitAccess] = useState("");
  const [unitWarrantyEnd, setUnitWarrantyEnd] = useState("");

  // Dispatch fields
  const [serviceTypeId, setServiceTypeId] = useState("");
  const [technicianId, setTechnicianId] = useState("");
  const [scheduledDate, setScheduledDate] = useState(() => calendarDate(new Date()));
  const [scheduledTime, setScheduledTime] = useState("09:00");
  const [duration, setDuration] = useState("60");
  const [price, setPrice] = useState("0");
  const [priority, setPriority] = useState<Priority>("normal");
  const [notes, setNotes] = useState("");
  const [jobCustomFields, setJobCustomFields] = useState<Record<string, unknown>>({});
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [aiSuggestedCount, setAiSuggestedCount] = useState(0);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);
  const didInitialFileRef = useRef(false);

  useEffect(() => {
    searchInputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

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
    setCustomerName(m.name);
    setPhone(m.phone || "");
    setEmail(m.email || "");
    setAddress([m.address, m.city, m.state, m.zip].filter(Boolean).join(", "));
    setCity(m.city || "");
    setState(m.state || "");
    setZip(m.zip || "");
    setAssetId(m.assets[0]?.id || "");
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

      if (res.ai_status !== "parsed" || !res.extracted) {
        setExtractNotice(
          res.ai_status === "disabled"
            ? `Saved ${file.name} as a dispatch attachment. AI parsing is disabled — complete the ticket fields manually below.`
            : res.ai_status === "unconfigured"
              ? `Saved ${file.name} as a dispatch attachment. Configure an AI provider in Settings to enable auto-fill, or fill the form manually below.`
              : `Saved ${file.name} as a dispatch attachment. Auto-fill failed (${res.error || "parse error"}) — complete fields manually below.`,
        );
        return;
      }

      const ext = res.extracted;
      const matched = res.matched_customer as IntakeMatch | null;
      if (matched) {
        applyMatch(matched);
        if (ext.unit.serial_number) {
          const matchingAsset = matched.assets?.find(
            (a) => a.serial_number.toLowerCase() === ext.unit.serial_number.toLowerCase(),
          );
          if (matchingAsset) setAssetId(matchingAsset.id);
        }
      } else {
        setSelectedMatch(null);
        setAssetId("");
        if (ext.customer.name) setCustomerName(ext.customer.name);
        if (ext.customer.phone) setPhone(ext.customer.phone);
        if (ext.customer.email) setEmail(ext.customer.email);
        const fullAddr = [ext.customer.address, ext.customer.city, ext.customer.state, ext.customer.zip]
          .filter(Boolean)
          .join(", ");
        if (fullAddr) setAddress(fullAddr);
        if (ext.customer.city) setCity(ext.customer.city);
        if (ext.customer.state) setState(ext.customer.state);
        if (ext.customer.zip) setZip(ext.customer.zip);
      }

      const hasUnitInfo = Boolean(
        ext.unit.name || ext.unit.manufacturer || ext.unit.model || ext.unit.serial_number || ext.unit.site_name,
      );
      if (hasUnitInfo) {
        setShowUnitFields(true);
        if (ext.unit.name) setUnitName(ext.unit.name);
        if (ext.unit.manufacturer) setUnitManufacturer(ext.unit.manufacturer);
        if (ext.unit.model) setUnitModel(ext.unit.model);
        if (ext.unit.serial_number) setUnitSerial(ext.unit.serial_number);
        if (ext.unit.site_name) setUnitSiteName(ext.unit.site_name);
        if (ext.unit.access_instructions) setUnitAccess(ext.unit.access_instructions);
        if (ext.unit.warranty_end) setUnitWarrantyEnd(ext.unit.warranty_end);
      }

      if (ext.dispatch.complaint_or_notes) setNotes(ext.dispatch.complaint_or_notes);
      if (ext.dispatch.priority) setPriority(ext.dispatch.priority);
      if (ext.dispatch.preferred_date) setScheduledDate(ext.dispatch.preferred_date);
      if (ext.dispatch.preferred_time) setScheduledTime(ext.dispatch.preferred_time);

      if (res.matched_service_type_id) {
        const st = serviceTypes.find((s) => s.id === res.matched_service_type_id);
        setServiceTypeId(res.matched_service_type_id);
        if (st) {
          setDuration(String(st.default_duration));
          setPrice(String(st.default_price));
        }
      }

      let suggestedTotal = 0;
      if (res.suggested_custom_fields && Object.keys(res.suggested_custom_fields).length > 0) {
        setJobCustomFields((prev) => ({ ...prev, ...res.suggested_custom_fields }));
        suggestedTotal += Object.keys(res.suggested_custom_fields).length;
      }
      if (res.suggested_tags && res.suggested_tags.length > 0 && hasPermission("action.tags.assign")) {
        const nextTagIds = res.suggested_tags.map((t) => t.id);
        setSelectedTagIds((prev) => Array.from(new Set([...prev, ...nextTagIds])));
        suggestedTotal += res.suggested_tags.length;
      }
      setAiSuggestedCount(suggestedTotal);

      setExtractedSource(`${file.name} (${res.provider_mode})`);
    } catch (err) {
      setExtractError((err as Error).message);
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
    let siteId = sitesRes.sites[0]?.id || "";
    if (!siteId) {
      const createdSite = await api<{ id: string }>("POST", `/api/customers/${customerId}/sites`, {
        name: unitSiteName.trim() || "Primary Service Site",
        address: address.trim(),
        access_instructions: unitAccess.trim(),
      });
      siteId = createdSite.id;
    }

    const fallbackName = [unitManufacturer.trim(), unitModel.trim()].filter(Boolean).join(" ") || "Equipment Unit";
    const fallbackSerial = `SN-${Date.now().toString().slice(-6)}`;
    const createdAsset = await api<{ id: string }>("POST", `/api/customers/${customerId}/assets`, {
      site_id: siteId,
      name: unitName.trim() || fallbackName,
      serial_number: unitSerial.trim() || fallbackSerial,
      manufacturer: unitManufacturer.trim(),
      model: unitModel.trim(),
      warranty_end: unitWarrantyEnd.trim(),
      notes: unitAccess.trim(),
    });
    return createdAsset.id;
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (submitting) return;
    if (!selectedMatch && !customerName.trim()) {
      setError("Enter a customer name or select an existing customer.");
      return;
    }
    setSubmitting(true);
    try {
      let customerId = selectedMatch?.id || "";
      if (!customerId) {
        const created = await addCustomer({
          name: customerName.trim(),
          phone: phone.trim(),
          email: email.trim(),
          address: address.trim(),
          city: city.trim(),
          state: state.trim(),
          zip: zip.trim(),
          notes: "",
        });
        customerId = created.id;
      }

      let resolvedAssetId: string | null = assetId || null;
      if (!resolvedAssetId && showUnitFields) {
        resolvedAssetId = await registerAutofilledUnit(customerId);
      }

      const job = await addJob({
        customer_id: customerId,
        asset_id: resolvedAssetId,
        service_type_id: serviceTypeId || null,
        technician_id: technicianId || null,
        scheduled_date: scheduledDate,
        scheduled_time: scheduledTime,
        duration: parseInt(duration, 10) || 60,
        price: parseFloat(price) || 0,
        priority,
        address: address.trim(),
        notes: notes.trim(),
        attachment_id: attachment?.id || null,
        custom_fields: jobCustomFields,
        tag_ids: selectedTagIds,
      });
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
              <span class="text-muted">Shortcut <kbd>N</kbd> · Caller lookup or PDF/screenshot autofill</span>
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
              <label>Customer Name *</label>
              <input
                type="text"
                required
                disabled={Boolean(selectedMatch)}
                value={customerName}
                onInput={(e) => setCustomerName((e.target as HTMLInputElement).value)}
                placeholder="Full name or company"
              />
            </div>
            <div class="form-group">
              <label>Phone</label>
              <input
                type="tel"
                disabled={Boolean(selectedMatch)}
                value={phone}
                onInput={(e) => setPhone((e.target as HTMLInputElement).value)}
                placeholder="(555) 234-5678"
              />
            </div>
            <div class="form-group">
              <label>Email</label>
              <input
                type="email"
                disabled={Boolean(selectedMatch)}
                value={email}
                onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
                placeholder="dispatch@customer.com"
              />
            </div>
            <div class="form-group">
              <label>Service Address</label>
              <input
                type="text"
                value={address}
                onInput={(e) => setAddress((e.target as HTMLInputElement).value)}
                placeholder="Street, City, State"
              />
            </div>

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
                  <label>Site / Area</label>
                  <input
                    type="text"
                    value={unitSiteName}
                    onInput={(e) => setUnitSiteName((e.target as HTMLInputElement).value)}
                    placeholder="Building B / Roof"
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
            {!getCoreFieldMeta("job", "service_type").is_hidden && (
              <div class="form-group">
                <label>{getCoreFieldMeta("job", "service_type").label}</label>
                <select
                  value={serviceTypeId}
                  onChange={(e) => {
                    const id = (e.target as HTMLSelectElement).value;
                    const st = serviceTypes.find((s) => s.id === id);
                    setServiceTypeId(id);
                    if (st) {
                      setDuration(String(st.default_duration));
                      setPrice(String(st.default_price));
                    }
                  }}
                >
                  <option value="">{getCoreFieldMeta("job", "service_type").placeholder || "Select service..."}</option>
                  {serviceTypes.map((st) => (
                    <option key={st.id} value={st.id}>{st.name} (${st.default_price})</option>
                  ))}
                </select>
              </div>
            )}
            {!getCoreFieldMeta("job", "priority").is_hidden && (
              <div class="form-group">
                <label>{getCoreFieldMeta("job", "priority").label}</label>
                <select value={priority} onChange={(e) => setPriority((e.target as HTMLSelectElement).value as Priority)}>
                  <option value="low">Low</option>
                  <option value="normal">Normal</option>
                  <option value="high">High</option>
                  <option value="urgent">Urgent / Emergency</option>
                </select>
              </div>
            )}
            <div class="form-group">
              <label>{getCoreFieldMeta("job", "scheduled_date").label}</label>
              <input
                type="date"
                required
                value={scheduledDate}
                onChange={(e) => setScheduledDate((e.target as HTMLInputElement).value)}
              />
            </div>
            {!getCoreFieldMeta("job", "scheduled_time").is_hidden && (
              <div class="form-group">
                <label>{getCoreFieldMeta("job", "scheduled_time").label}</label>
                <input
                  type="time"
                  required={getCoreFieldMeta("job", "scheduled_time").is_required}
                  value={scheduledTime}
                  onChange={(e) => setScheduledTime((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
            <div class="form-group">
              <label>Assign Technician</label>
              <select value={technicianId} onChange={(e) => setTechnicianId((e.target as HTMLSelectElement).value)}>
                <option value="">Leave Unassigned (Dispatch Queue)</option>
                {technicianLookup.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </div>
            {!getCoreFieldMeta("job", "price").is_hidden && (
              <div class="form-group">
                <label>{getCoreFieldMeta("job", "price").label}</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={price}
                  onInput={(e) => setPrice((e.target as HTMLInputElement).value)}
                />
              </div>
            )}
            {!getCoreFieldMeta("job", "notes").is_hidden && (
              <div class="form-group full-width">
                <label>{getCoreFieldMeta("job", "notes").label}</label>
                <textarea
                  rows={2}
                  placeholder={getCoreFieldMeta("job", "notes").placeholder || "No cooling, breaker tripped, gate code..."}
                  value={notes}
                  onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)}
                />
              </div>
            )}
          </div>

          {aiSuggestedCount > 0 && (
            <div class="intake-ai-notice" role="status" style={{ marginTop: "8px" }}>
              <Sparkles size={14} />
              <span>AI suggested {aiSuggestedCount} custom field/tag value{aiSuggestedCount === 1 ? "" : "s"} below — review before booking.</span>
            </div>
          )}

          <div style={{ marginTop: "10px" }}>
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
            }}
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
