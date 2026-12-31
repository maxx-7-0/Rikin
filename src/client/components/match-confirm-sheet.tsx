import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { createPortal } from "preact/compat";
import {
  AlertTriangle,
  ArrowRight,
  Box,
  CheckCircle2,
  FileText,
  FileUp,
  Loader2,
  PackageCheck,
  PackagePlus,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  RotateCcw,
  Trash2,
  Warehouse,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import { PARTS_QUEUE_REFRESH_EVENT } from "./parts-queue-view";
import { requestNotificationsRefresh } from "./notification-bell";
import { AttachmentPreviewModal } from "./attachment-preview-modal";
import { QrLabelModal, type QrLabelTarget } from "./qr-label-modal";
import type {
  DocumentAttachmentRef,
  IncomingMatchedLine,
  IncomingMatchResponse,
  IncomingProposedAllocation,
  Material,
  ParsedInvoiceResponse,
  PartUnit,
  StockLocation,
} from "../types";

const ACCEPTED_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

function fileToBase64(file: File): Promise<string> {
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

export type MatchConfirmEntryMode = "invoice_upload" | "manual" | "scanned_unit";

interface DraftIncomingLine {
  line_id: string;
  mpn: string;
  description: string;
  quantity: string;
  unit_cost: string;
  list_price: string;
  unit: string;
  material_id: string;
  part_unit_id?: string | null;
  scanned_unit_code?: string | null;
  // Populated after match-incoming
  matched?: IncomingMatchedLine | null;
  // User-selected allocation override (null = use auto-matched allocations)
  allocations: IncomingProposedAllocation[];
  // Per-line RMA rejection state (Safeguard #4: rejecting one line keeps sheet open for remaining lines)
  rejectedRma?: {
    unitCodes: string[];
    reason: string;
  } | null;
}

interface ConfirmSummaryResult {
  units: Array<PartUnit & { box_identifier?: string | null; promoted_from_in_transit?: boolean }>;
  boxes: Array<{ id: string; identifier: string; job_id: string }>;
  ticketGuards: Array<{
    jobId: string;
    jobIdentifier: string;
    totalParts: number;
    completedParts: number;
    transitionedToPartsReceived: boolean;
  }>;
  rejectedLines: Array<{ mpn: string; description: string; unitCodes: string[]; reason: string }>;
}

function tierBadgeInfo(tier: 1 | 2 | 3 | 4): { label: string; cls: string } {
  switch (tier) {
    case 1:
      return { label: "Tier 1 · Exact Match", cls: "is-tier-1" };
    case 2:
      return { label: "Tier 2 · MPN + Vendor", cls: "is-tier-2" };
    case 3:
      return { label: "Tier 3 · Open Queue MPN", cls: "is-tier-3" };
    default:
      return { label: "Tier 4 · Shelf Stock", cls: "is-tier-4" };
  }
}

function urgencyTagClass(urgency: string): string {
  const u = (urgency || "normal").toLowerCase();
  if (u === "urgent") return "mcs-urgency is-urgent";
  if (u === "high") return "mcs-urgency is-high";
  return "mcs-urgency is-normal";
}

function buildReassignedAllocations(
  line: DraftIncomingLine,
  selectedRequestId: string | null,
): IncomingProposedAllocation[] {
  const qty = Math.max(0.01, parseFloat(line.quantity) || 1);
  if (!selectedRequestId) {
    return [
      {
        destination: "main_warehouse",
        part_request_id: null,
        job_id: null,
        job_identifier: null,
        customer_name: null,
        quantity: qty,
        match_tier: 4,
        match_reason: "Manually routed to Main Warehouse shelf stock",
      },
    ];
  }
  const cand = line.matched?.candidates.find((c) => c.part_request_id === selectedRequestId);
  if (!cand) return line.allocations;

  const take = Math.min(qty, Math.max(0.01, cand.remaining_qty));
  const surplus = Math.max(0, Math.round((qty - take) * 1000) / 1000);
  const out: IncomingProposedAllocation[] = [
    {
      destination: "job_box",
      part_request_id: cand.part_request_id,
      job_id: cand.job_id,
      job_identifier: cand.job_identifier,
      customer_name: cand.customer_name,
      quantity: Math.round(take * 1000) / 1000,
      match_tier: cand.match_tier,
      match_reason: `Assigned to ${cand.job_identifier}`,
    },
  ];
  if (surplus > 0) {
    out.push({
      destination: "main_warehouse",
      part_request_id: null,
      job_id: null,
      job_identifier: null,
      customer_name: null,
      quantity: surplus,
      match_tier: 4,
      match_reason: "Over-shipment surplus routed to Main Warehouse shelf stock",
    });
  }
  return out;
}

export function MatchConfirmSheet({
  mode,
  materials,
  locations,
  prefillMaterial,
  scannedUnit,
  onClose,
  onCompleted,
}: {
  mode: MatchConfirmEntryMode;
  materials: Array<Pick<Material, "id" | "name" | "part_number" | "supplier" | "unit" | "unit_cost" | "list_price" | "pricing_mode">>;
  locations: StockLocation[];
  prefillMaterial?: Pick<Material, "id" | "name" | "part_number" | "supplier" | "unit" | "unit_cost" | "list_price" | "pricing_mode"> | null;
  scannedUnit?: PartUnit | null;
  onClose: () => void;
  onCompleted: () => Promise<void> | void;
}) {
  const { hasPermission, setError } = useApp();
  const canViewCosts = hasPermission("action.view_part_cost");
  const canManageRmas = hasPermission("action.inventory.manage_rmas") || hasPermission("action.inventory.receive_mint");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const defaultWarehouseId =
    locations.find((l) => l.type === "warehouse")?.id || locations[0]?.id || "";

  const [step, setStep] = useState<"entry" | "review" | "done">(
    mode === "scanned_unit" ? "review" : "entry",
  );
  const [dragOver, setDragOver] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [matching, setMatching] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [parseNotice, setParseNotice] = useState<string | null>(null);

  // Invoice header provenance
  const [distributorName, setDistributorName] = useState(
    scannedUnit?.distributor_name || prefillMaterial?.supplier || "",
  );
  const [distributorInvoice, setDistributorInvoice] = useState(
    scannedUnit?.distributor_invoice_number || "",
  );
  const [poReference, setPoReference] = useState("");
  const [warehouseId, setWarehouseId] = useState(defaultWarehouseId);
  const [attachment, setAttachment] = useState<DocumentAttachmentRef | null>(null);
  const [previewAttachment, setPreviewAttachment] = useState(false);

  // Duplicate invoice explicit override
  const [allowDuplicateOverride, setAllowDuplicateOverride] = useState(false);
  const [duplicateAlertBanner, setDuplicateAlertBanner] = useState<string | null>(null);

  // Lines
  const [lines, setLines] = useState<DraftIncomingLine[]>(() => {
    if (scannedUnit) {
      return [
        {
          line_id: `scan-${scannedUnit.id}`,
          mpn: scannedUnit.part_number || "",
          description: scannedUnit.material_name || scannedUnit.part_number || "",
          quantity: String(scannedUnit.quantity || 1),
          unit_cost: canViewCosts && scannedUnit.unit_cost != null ? String(scannedUnit.unit_cost) : "",
          list_price: scannedUnit.list_price != null && scannedUnit.list_price > 0 ? String(scannedUnit.list_price) : "",
          unit: scannedUnit.material_unit || "ea",
          material_id: scannedUnit.material_id || "",
          part_unit_id: scannedUnit.id,
          scanned_unit_code: scannedUnit.unit_code,
          matched: null,
          allocations: [],
          rejectedRma: null,
        },
      ];
    }
    return [
      {
        line_id: `line-1-${Date.now()}`,
        mpn: prefillMaterial?.part_number || "",
        description: prefillMaterial?.name || "",
        quantity: "1",
        unit_cost:
          canViewCosts && prefillMaterial?.unit_cost != null ? String(prefillMaterial.unit_cost) : "",
        list_price:
          prefillMaterial?.list_price != null && prefillMaterial.list_price > 0
            ? String(prefillMaterial.list_price)
            : "",
        unit: prefillMaterial?.unit || "ea",
        material_id: prefillMaterial?.id || "",
        matched: null,
        allocations: [],
        rejectedRma: null,
      },
    ];
  });

  // Per-line inline RMA reject form state
  const [rmaOpenLineId, setRmaOpenLineId] = useState<string | null>(null);
  const [rmaReason, setRmaReason] = useState("Damaged / Wrong Part on Arrival");
  const [rmaNumber, setRmaNumber] = useState("");
  const [rmaBusyLineId, setRmaBusyLineId] = useState<string | null>(null);

  // Completion summary & QR printing
  const [summary, setSummary] = useState<ConfirmSummaryResult | null>(null);
  const [qrTarget, setQrTarget] = useState<QrLabelTarget | null>(null);

  useBackLayer({
    open: !qrTarget && !previewAttachment,
    id: "match-confirm-sheet",
    onClose,
    disabled: confirming || parsing,
  });

  // Ensure default warehouse resolves if locations arrived asynchronously
  useEffect(() => {
    if (!warehouseId && defaultWarehouseId) {
      setWarehouseId(defaultWarehouseId);
    }
  }, [warehouseId, defaultWarehouseId]);

  const runMatchIncoming = useCallback(
    async (
      targetLines: DraftIncomingLine[],
      overrideDist?: string,
      overrideInv?: string,
      overridePo?: string,
    ) => {
      const activeLines = targetLines.filter((l) => !l.rejectedRma && (l.mpn.trim() || l.part_unit_id || l.scanned_unit_code));
      if (activeLines.length === 0) {
        setSheetError("Enter at least one part MPN and quantity to match.");
        return;
      }
      setMatching(true);
      setSheetError(null);
      setDuplicateAlertBanner(null);
      setAllowDuplicateOverride(false);
      try {
        const dist = (overrideDist !== undefined ? overrideDist : distributorName).trim();
        const inv = (overrideInv !== undefined ? overrideInv : distributorInvoice).trim();
        const po = (overridePo !== undefined ? overridePo : poReference).trim();

        const res = await api<IncomingMatchResponse>("POST", "/api/inventory/match-incoming", {
          distributor_name: dist || undefined,
          distributor_invoice_number: inv || undefined,
          po_reference: po || undefined,
          lines: activeLines.map((l) => {
            const payload: Record<string, unknown> = {
              line_id: l.line_id,
              mpn: l.mpn.trim() || undefined,
              description: l.description.trim() || undefined,
              quantity: Math.max(0.01, parseFloat(l.quantity) || 1),
              part_unit_id: l.part_unit_id || undefined,
              scanned_unit_code: l.scanned_unit_code || undefined,
            };
            // Safeguard #1: Omit unit_cost completely when user lacks wholesale permission
            if (canViewCosts && l.unit_cost.trim() !== "") {
              const parsed = parseFloat(l.unit_cost);
              if (Number.isFinite(parsed) && parsed >= 0) payload.unit_cost = parsed;
            }
            if (l.list_price.trim() !== "") {
              const parsedMsrp = parseFloat(l.list_price);
              if (Number.isFinite(parsedMsrp) && parsedMsrp > 0) payload.list_price = parsedMsrp;
            }
            return payload;
          }),
        });

        const byId = new Map((res.lines || []).map((ml) => [ml.line_id, ml]));
        const merged = targetLines.map((l) => {
          const ml = byId.get(l.line_id);
          if (!ml) return l;
          return {
            ...l,
            mpn: ml.mpn || l.mpn,
            description: ml.description || l.description || ml.catalog_material?.name || ml.mpn,
            quantity: String(ml.quantity ?? l.quantity),
            material_id: ml.catalog_material?.id || l.material_id,
            unit: ml.catalog_material?.unit || l.unit || "ea",
            unit_cost:
              canViewCosts && l.unit_cost === "" && ml.unit_cost != null
                ? String(ml.unit_cost)
                : l.unit_cost,
            list_price:
              l.list_price === "" && ml.list_price != null && ml.list_price > 0
                ? String(ml.list_price)
                : l.list_price,
            matched: ml,
            allocations: ml.allocations || [],
          };
        });
        setLines(merged);
        if (res.has_any_duplicate_warning) {
          const firstDup = res.lines.find((ml) => ml.duplicate_warning);
          setDuplicateAlertBanner(
            firstDup?.duplicate_details?.message ||
              "One or more lines match an already-received supplier invoice. Review before overriding.",
          );
        }
        setStep("review");
      } catch (err) {
        const msg = (err as Error).message || "Could not match incoming lines";
        setSheetError(msg);
      } finally {
        setMatching(false);
      }
    },
    [distributorName, distributorInvoice, poReference, canViewCosts],
  );

  // Auto-run matching on mount when opened via scanned In Transit unit
  useEffect(() => {
    if (mode === "scanned_unit" && scannedUnit) {
      void runMatchIncoming(
        lines,
        scannedUnit.distributor_name || "",
        scannedUnit.distributor_invoice_number || "",
        "",
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleInvoiceFile = async (file: File | undefined) => {
    if (!file || parsing) return;
    const mime = file.type.toLowerCase();
    if (!ACCEPTED_MIME_TYPES.has(mime)) {
      setSheetError("Upload a PDF invoice or PNG/JPEG/WebP image.");
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setSheetError("File must be under 15 MB.");
      return;
    }
    setParsing(true);
    setSheetError(null);
    setParseNotice(null);
    try {
      const dataBase64 = await fileToBase64(file);
      const res = await api<ParsedInvoiceResponse>("POST", "/api/ai/parse-invoice", {
        file_name: file.name,
        mime_type: mime,
        data_base64: dataBase64,
      });
      if (res.attachment) {
        setAttachment(res.attachment);
      }
      if (res.ai_status === "parsed" && res.extracted) {
        const dist = res.extracted.distributor_name || "";
        const inv = res.extracted.distributor_invoice_number || "";
        const po = res.extracted.po_reference || "";
        setDistributorName(dist);
        setDistributorInvoice(inv);
        setPoReference(po);

        const extractedLines: DraftIncomingLine[] = (res.extracted.line_items || []).map((item, idx) => {
          const catalogMatch = res.line_matches?.[idx];
          const extractedMsrp =
            item.list_price != null && item.list_price > 0
              ? item.list_price
              : catalogMatch?.matched_list_price != null && catalogMatch.matched_list_price > 0
                ? catalogMatch.matched_list_price
                : null;
          return {
            line_id: `inv-${idx + 1}-${Date.now()}`,
            mpn: item.mpn || "",
            description: item.description || catalogMatch?.matched_name || item.mpn || "",
            quantity: String(item.quantity || 1),
            unit_cost: canViewCosts && item.unit_cost != null ? String(item.unit_cost) : "",
            list_price: extractedMsrp != null ? String(extractedMsrp) : "",
            unit: catalogMatch?.matched_unit || "ea",
            material_id: catalogMatch?.material_id || "",
            matched: null,
            allocations: [],
            rejectedRma: null,
          };
        });

        if (extractedLines.length > 0) {
          setLines(extractedLines);
          setParseNotice(
            `Parsed ${extractedLines.length} line${extractedLines.length === 1 ? "" : "s"} from ${file.name}. Auto-matching against open Parts Queue requests…`,
          );
          await runMatchIncoming(extractedLines, dist, inv, po);
        } else {
          setParseNotice(
            "Invoice file saved, but no line items were detected automatically. Enter lines below and click Match & Review.",
          );
        }
      } else {
        setParseNotice(
          (res as { ai_notice?: string }).ai_notice ||
            "Invoice file attached. AI extraction is unavailable — enter the MPN line items below to auto-match.",
        );
      }
    } catch (err) {
      setSheetError((err as Error).message || "Could not upload or parse supplier invoice.");
    } finally {
      setParsing(false);
    }
  };

  const addDraftLine = () => {
    setLines((prev) => [
      ...prev,
      {
        line_id: `line-${prev.length + 1}-${Date.now()}`,
        mpn: "",
        description: "",
        quantity: "1",
        unit_cost: "",
        list_price: "",
        unit: "ea",
        material_id: "",
        matched: null,
        allocations: [],
        rejectedRma: null,
      },
    ]);
  };

  const removeDraftLine = (lineId: string) => {
    setLines((prev) => (prev.length > 1 ? prev.filter((l) => l.line_id !== lineId) : prev));
  };

  const updateDraftLine = (lineId: string, patch: Partial<DraftIncomingLine>) => {
    setLines((prev) => prev.map((l) => (l.line_id === lineId ? { ...l, ...patch } : l)));
  };

  const handleSelectMaterialOnEntry = (lineId: string, matId: string) => {
    const mat = materials.find((m) => m.id === matId);
    if (!mat) {
      updateDraftLine(lineId, { material_id: "" });
      return;
    }
    updateDraftLine(lineId, {
      material_id: mat.id,
      mpn: mat.part_number || "",
      description: mat.name || "",
      unit: mat.unit || "ea",
      unit_cost: canViewCosts && mat.unit_cost != null ? String(mat.unit_cost) : "",
      list_price: mat.list_price != null && mat.list_price > 0 ? String(mat.list_price) : "",
    });
    if (!distributorName && mat.supplier) {
      setDistributorName(mat.supplier);
    }
  };

  // Safeguard #4: Per-line Reject to Distributor RMA keeps the sheet open for all remaining good lines
  const handleRejectLineToRma = async (line: DraftIncomingLine) => {
    if (rmaBusyLineId) return;
    setRmaBusyLineId(line.line_id);
    setSheetError(null);
    try {
      const primaryAlloc = line.allocations.find((a) => a.destination === "job_box" && a.part_request_id);
      const payload: Record<string, unknown> = {
        part_unit_id: line.part_unit_id || undefined,
        part_request_id: primaryAlloc?.part_request_id || line.matched?.candidates?.[0]?.part_request_id || undefined,
        job_id: primaryAlloc?.job_id || line.matched?.candidates?.[0]?.job_id || undefined,
        material_id: line.material_id || undefined,
        mpn: line.mpn.trim() || undefined,
        description: line.description.trim() || undefined,
        distributor_name: distributorName.trim() || undefined,
        distributor_invoice_number: distributorInvoice.trim() || undefined,
        attachment_id: attachment?.id || undefined,
        quantity: Math.max(1, Math.round(parseFloat(line.quantity) || 1)),
        rma_reason: rmaReason.trim() || "Damaged / Wrong Part on Arrival",
        rma_number: rmaNumber.trim() || undefined,
      };
      // Safeguard #1: Omit unit_cost completely when user lacks wholesale permission
      if (canViewCosts && line.unit_cost.trim() !== "") {
        const parsed = parseFloat(line.unit_cost);
        if (Number.isFinite(parsed) && parsed >= 0) payload.unit_cost = parsed;
      }

      const res = await api<{ ok: boolean; rma_units?: PartUnit[] }>("POST", "/api/inventory/reject-rma", payload);
      const unitCodes = (res.rma_units || []).map((u) => u.unit_code);
      updateDraftLine(line.line_id, {
        rejectedRma: {
          unitCodes,
          reason: rmaReason.trim() || "Damaged / Wrong Part on Arrival",
        },
      });
      setRmaOpenLineId(null);
      setRmaNumber("");
      window.dispatchEvent(new Event(PARTS_QUEUE_REFRESH_EVENT));
      void onCompleted();
    } catch (err) {
      setSheetError((err as Error).message || "Could not reject line to Distributor RMA.");
    } finally {
      setRmaBusyLineId(null);
    }
  };

  const confirmableLines = useMemo(() => lines.filter((l) => !l.rejectedRma), [lines]);
  const rejectedLines = useMemo(() => lines.filter((l) => Boolean(l.rejectedRma)), [lines]);
  const hasAnyDuplicate = useMemo(
    () =>
      Boolean(duplicateAlertBanner) ||
      confirmableLines.some((l) => Boolean(l.matched?.duplicate_warning)),
    [duplicateAlertBanner, confirmableLines],
  );

  const handleConfirmAll = async () => {
    if (confirming) return;
    if (confirmableLines.length === 0) {
      // All lines were rejected to RMA — finish cleanly
      setSummary({
        units: [],
        boxes: [],
        ticketGuards: [],
        rejectedLines: rejectedLines.map((l) => ({
          mpn: l.mpn,
          description: l.description,
          unitCodes: l.rejectedRma?.unitCodes || [],
          reason: l.rejectedRma?.reason || "",
        })),
      });
      setStep("done");
      return;
    }
    if (hasAnyDuplicate && !allowDuplicateOverride) {
      setSheetError("Confirm the duplicate invoice override checkbox before proceeding.");
      return;
    }

    setConfirming(true);
    setSheetError(null);
    try {
      const res = await api<{
        ok: boolean;
        units: Array<PartUnit & { box_identifier?: string | null; promoted_from_in_transit?: boolean }>;
        boxes: Array<{ id: string; identifier: string; job_id: string }>;
        ticket_guards: Array<{
          jobId: string;
          jobIdentifier: string;
          totalParts: number;
          completedParts: number;
          transitionedToPartsReceived: boolean;
        }>;
      }>("POST", "/api/inventory/confirm-incoming", {
        distributor_name: distributorName.trim() || undefined,
        distributor_invoice_number: distributorInvoice.trim() || undefined,
        attachment_id: attachment?.id || undefined,
        location_id: warehouseId || undefined,
        allow_duplicate_override: allowDuplicateOverride || undefined,
        lines: confirmableLines.map((l) => {
          const qty = Math.max(0.01, parseFloat(l.quantity) || 1);
          const allocs =
            l.allocations.length > 0
              ? l.allocations.map((a) => ({
                  destination: a.destination,
                  part_request_id: a.part_request_id,
                  quantity: a.quantity,
                }))
              : [{ destination: "main_warehouse" as const, part_request_id: null, quantity: qty }];

          const linePayload: Record<string, unknown> = {
            mpn: l.mpn.trim(),
            description: l.description.trim() || l.mpn.trim(),
            quantity: qty,
            unit: l.unit || "ea",
            material_id: l.material_id || undefined,
            part_unit_id: l.part_unit_id || undefined,
            allocations: allocs,
          };
          // Safeguard #1: Strictly omit unit_cost when user lacks wholesale permission
          if (canViewCosts && l.unit_cost.trim() !== "") {
            const parsed = parseFloat(l.unit_cost);
            if (Number.isFinite(parsed) && parsed >= 0) linePayload.unit_cost = parsed;
          }
          if (l.list_price.trim() !== "") {
            const parsedMsrp = parseFloat(l.list_price);
            if (Number.isFinite(parsedMsrp) && parsedMsrp > 0) linePayload.list_price = parsedMsrp;
          }
          return linePayload;
        }),
      });

      setSummary({
        units: res.units || [],
        boxes: res.boxes || [],
        ticketGuards: res.ticket_guards || [],
        rejectedLines: rejectedLines.map((l) => ({
          mpn: l.mpn,
          description: l.description,
          unitCodes: l.rejectedRma?.unitCodes || [],
          reason: l.rejectedRma?.reason || "",
        })),
      });
      setStep("done");
      window.dispatchEvent(new Event(PARTS_QUEUE_REFRESH_EVENT));
      requestNotificationsRefresh(false);
      await onCompleted();
    } catch (err) {
      const msg = (err as Error).message || "Could not confirm incoming parts.";
      if (msg.toLowerCase().includes("duplicate") || msg.toLowerCase().includes("already received")) {
        setDuplicateAlertBanner(msg);
      }
      setSheetError(msg);
      setError(msg);
    } finally {
      setConfirming(false);
    }
  };

  const titleText =
    step === "done"
      ? "Receiving Complete"
      : step === "review"
        ? "Match & Confirm Incoming Parts"
        : mode === "invoice_upload"
          ? "Upload Supplier Invoice & Auto-Match"
          : "Receive Serialized Part Units";

  const content = (
    <div
      class="mcs-overlay"
      style={{ zIndex: "var(--z-modal-elevated)" }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !confirming && !parsing) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={titleText}
        class="mcs-dialog"
      >
        {/* Header */}
        <div class="mcs-header">
          <div class="mcs-header-copy">
            <h2 class="mcs-title">{titleText}</h2>
            <p class="mcs-subtitle">
              {step === "done"
                ? "All units are committed to job Parts Boxes and Main Warehouse stock. Print QR stickers inline below."
                : step === "review"
                  ? "Verify auto-matched job allocations, resolve any multi-job collisions, or reject damaged lines to Distributor RMA."
                  : "Upload a supplier PDF/image or enter MPN line items to auto-match against open Parts Queue demand."}
            </p>
          </div>
          <button
            type="button"
            disabled={confirming || parsing}
            onClick={onClose}
            aria-label="Close receiving sheet"
            class="mcs-close-btn"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div class="mcs-body">
          {sheetError && (
            <div
              role="alert"
              class="mcs-alert is-danger"
            >
              <AlertTriangle size={15} class="mcs-alert-icon" />
              <span class="mcs-alert-text">{sheetError}</span>
            </div>
          )}

          {parseNotice && step !== "done" && (
            <div class="mcs-notice">
              <FileText size={15} class="mcs-notice-icon" />
              <span class="mcs-alert-text">{parseNotice}</span>
              {attachment && (
                <button
                  type="button"
                  onClick={() => setPreviewAttachment(true)}
                  class="mcs-link-btn"
                >
                  Preview PDF
                </button>
              )}
            </div>
          )}

          {/* STEP 1: ENTRY (Upload Invoice OR Manual Lines) */}
          {step === "entry" && (
            <>
              {mode === "invoice_upload" && (
                <div
                  class={`mcs-dropzone${dragOver ? " is-dragover" : ""}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    const f = e.dataTransfer?.files?.[0];
                    if (f) void handleInvoiceFile(f);
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="application/pdf,image/png,image/jpeg,image/webp"
                    class="mcs-hidden-input"
                    onChange={(e) => {
                      const f = (e.target as HTMLInputElement).files?.[0];
                      if (f) void handleInvoiceFile(f);
                    }}
                  />
                  {parsing ? (
                    <div class="mcs-dropzone-state">
                      <Loader2 size={24} class="spin mcs-accent-icon" />
                      <div class="mcs-dropzone-title">Parsing supplier invoice and matching open jobs…</div>
                    </div>
                  ) : (
                    <div class="mcs-dropzone-state">
                      <FileUp size={24} class="mcs-muted-icon" />
                      <div class="mcs-dropzone-title">
                        Drop a supplier invoice PDF or photo here
                      </div>
                      <p class="mcs-dropzone-sub">
                        Automatically extracts distributor, invoice #, MPNs, and quantities, then runs 4-tier job matching.
                      </p>
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        class="mcs-btn mcs-btn-secondary"
                      >
                        <FileUp size={14} /> Choose PDF or Image
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Provenance Header Fields */}
              <div class="mcs-provenance-grid is-cols-3">
                <div>
                  <label class="mcs-field-label">
                    Distributor / Vendor
                  </label>
                  <input
                    type="text"
                    value={distributorName}
                    placeholder="e.g. V&V Pleasant Hills"
                    onInput={(e) => setDistributorName((e.target as HTMLInputElement).value)}
                    class="mcs-input"
                  />
                </div>
                <div>
                  <label class="mcs-field-label">
                    Supplier Invoice / PO #
                  </label>
                  <input
                    type="text"
                    value={distributorInvoice}
                    placeholder="e.g. INV-88412"
                    onInput={(e) => setDistributorInvoice((e.target as HTMLInputElement).value)}
                    class="mcs-input mcs-input-mono"
                  />
                </div>
                <div>
                  <label class="mcs-field-label">
                    Surplus Warehouse Location
                  </label>
                  <select
                    value={warehouseId}
                    onChange={(e) => setWarehouseId((e.target as HTMLSelectElement).value)}
                    class="mcs-input"
                  >
                    {locations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Manual / Editable Incoming Lines */}
              <div class="mcs-stack-sm">
                <div class="mcs-section-head">
                  <span class="mcs-section-title">
                    Incoming Line Items ({lines.length})
                  </span>
                  <button
                    type="button"
                    onClick={addDraftLine}
                    class="mcs-btn mcs-btn-subtle"
                  >
                    <Plus size={13} /> Add Line
                  </button>
                </div>

                {lines.map((line, idx) => (
                  <div
                    key={line.line_id}
                    class={`mcs-entry-line-grid${canViewCosts ? " has-costs" : ""}`}
                  >
                    <div class="mcs-col-catalog">
                      <label class="mcs-field-label-sm">
                        Catalog Part (optional)
                      </label>
                      <select
                        value={line.material_id}
                        onChange={(e) =>
                          handleSelectMaterialOnEntry(line.line_id, (e.target as HTMLSelectElement).value)
                        }
                        class="mcs-input mcs-input-sm"
                      >
                        <option value="">— Match / Create by MPN —</option>
                        {materials.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.part_number ? `${m.part_number} · ` : ""}
                            {m.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div class="mcs-col-mpn">
                      <label class="mcs-field-label-sm">
                        OEM Part # (MPN) *
                      </label>
                      <input
                        type="text"
                        value={line.mpn}
                        placeholder="e.g. 0063-1200"
                        onInput={(e) =>
                          updateDraftLine(line.line_id, { mpn: (e.target as HTMLInputElement).value })
                        }
                        class="mcs-input mcs-input-sm mcs-input-mono"
                      />
                    </div>
                    <div class="mcs-col-desc">
                      <label class="mcs-field-label-sm">
                        Description
                      </label>
                      <input
                        type="text"
                        value={line.description}
                        placeholder={`Part #${idx + 1}`}
                        onInput={(e) =>
                          updateDraftLine(line.line_id, { description: (e.target as HTMLInputElement).value })
                        }
                        class="mcs-input mcs-input-sm"
                      />
                    </div>
                    <div class="mcs-col-qty">
                      <label class="mcs-field-label-sm">
                        Qty
                      </label>
                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={line.quantity}
                        onInput={(e) =>
                          updateDraftLine(line.line_id, { quantity: (e.target as HTMLInputElement).value })
                        }
                        class="mcs-input mcs-input-sm tabular-nums"
                      />
                    </div>
                    <div class="mcs-col-msrp">
                      <label class="mcs-field-label-sm">
                        MSRP ($)
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={line.list_price}
                        placeholder="List"
                        onInput={(e) =>
                          updateDraftLine(line.line_id, { list_price: (e.target as HTMLInputElement).value })
                        }
                        class="mcs-input mcs-input-sm tabular-nums"
                      />
                    </div>
                    {canViewCosts && (
                      <div class="mcs-col-cost">
                        <label class="mcs-field-label-sm">
                          Wholesale
                        </label>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={line.unit_cost}
                          placeholder="0.00"
                          onInput={(e) =>
                            updateDraftLine(line.line_id, { unit_cost: (e.target as HTMLInputElement).value })
                          }
                          class="mcs-input mcs-input-sm tabular-nums"
                        />
                      </div>
                    )}
                    <div class="mcs-col-remove">
                      {lines.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeDraftLine(line.line_id)}
                          aria-label="Remove line"
                          class="mcs-trash-btn"
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {/* STEP 2: UNIFIED MATCH & CONFIRM REVIEW */}
          {step === "review" && (
            <>
              {matching ? (
                <div class="mcs-loading-state">
                  <Loader2 size={26} class="spin mcs-accent-icon" />
                  <p class="mcs-dropzone-title">Running 4-tier auto-match against open Parts Queue…</p>
                </div>
              ) : (
                <>
                  {/* Compact Provenance Summary Bar */}
                  <div class="mcs-provenance-grid is-cols-4 is-panel">
                    <div>
                      <label class="mcs-field-label-sm">
                        Distributor
                      </label>
                      <input
                        type="text"
                        value={distributorName}
                        onInput={(e) => setDistributorName((e.target as HTMLInputElement).value)}
                        class="mcs-input mcs-input-sm"
                      />
                    </div>
                    <div>
                      <label class="mcs-field-label-sm">
                        Supplier Invoice #
                      </label>
                      <input
                        type="text"
                        value={distributorInvoice}
                        onInput={(e) => setDistributorInvoice((e.target as HTMLInputElement).value)}
                        class="mcs-input mcs-input-sm mcs-input-mono"
                      />
                    </div>
                    <div>
                      <label class="mcs-field-label-sm">
                        Surplus Warehouse
                      </label>
                      <select
                        value={warehouseId}
                        onChange={(e) => setWarehouseId((e.target as HTMLSelectElement).value)}
                        class="mcs-input mcs-input-sm"
                      >
                        {locations.map((loc) => (
                          <option key={loc.id} value={loc.id}>
                            {loc.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div class="mcs-provenance-actions">
                      <button
                        type="button"
                        onClick={() => void runMatchIncoming(lines)}
                        class="mcs-btn mcs-btn-secondary mcs-btn-compact"
                      >
                        <RefreshCw size={12} /> Re-Match
                      </button>
                      {attachment && (
                        <button
                          type="button"
                          onClick={() => setPreviewAttachment(true)}
                          class="mcs-btn mcs-btn-secondary mcs-btn-compact"
                        >
                          <FileText size={12} /> PDF
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Explicit Duplicate Invoice Guard Banner */}
                  {hasAnyDuplicate && (
                    <div
                      role="alert"
                      class="mcs-dup-banner"
                    >
                      <div class="mcs-dup-banner-row">
                        <AlertTriangle size={16} class="mcs-dup-icon" />
                        <div class="mcs-dup-content">
                          <div class="mcs-dup-title">Duplicate Invoice Guard Triggered</div>
                          <p class="mcs-dup-body">
                            {duplicateAlertBanner ||
                              "At least one line matches an invoice that already has physically received units on file."}
                          </p>
                          <label class="mcs-dup-check">
                            <input
                              type="checkbox"
                              checked={allowDuplicateOverride}
                              onChange={(e) =>
                                setAllowDuplicateOverride((e.target as HTMLInputElement).checked)
                              }
                            />
                            <span>Override duplicate guard — confirm these are separate physical units</span>
                          </label>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Per-Line Matched Cards */}
                  <div class="mcs-stack-md">
                    {lines.map((line) => {
                      const ml = line.matched;
                      const tier = ml?.match_tier ?? 4;
                      const badge = tierBadgeInfo(tier);
                      const isRejected = Boolean(line.rejectedRma);
                      const isRmaOpen = rmaOpenLineId === line.line_id;
                      const selectedPrimaryReqId =
                        line.allocations.find((a) => a.destination === "job_box")?.part_request_id || null;

                      return (
                        <div
                          key={line.line_id}
                          class={`mcs-line-card${
                            isRejected
                              ? " is-rejected"
                              : ml?.has_collision
                                ? " is-collision"
                                : ""
                          }`}
                        >
                          {/* Top Row: MPN + Description + Tier + Qty/Cost */}
                          <div class="mcs-line-top">
                            <div class="mcs-line-info">
                              <div class="mcs-line-badges">
                                <span class="mcs-mpn-code tabular-nums">
                                  {line.mpn || "No MPN"}
                                </span>
                                {line.scanned_unit_code && (
                                  <span class="mcs-tag is-info tabular-nums">
                                    Scanned {line.scanned_unit_code}
                                  </span>
                                )}
                                <span class={`mcs-tier-badge ${badge.cls}`}>
                                  {badge.label}
                                </span>
                                {ml?.duplicate_warning && !isRejected && (
                                  <span class="mcs-tag is-danger">
                                    Duplicate Invoice
                                  </span>
                                )}
                                {isRejected && (
                                  <span class="mcs-tag is-danger-strong">
                                    Rejected to RMA{" "}
                                    {line.rejectedRma?.unitCodes.length
                                      ? `(${line.rejectedRma.unitCodes.join(", ")})`
                                      : ""}
                                  </span>
                                )}
                              </div>
                              <div class="mcs-line-desc">
                                {line.description || ml?.catalog_material?.name || "New catalog part"}
                              </div>
                            </div>

                            {!isRejected && (
                              <div class="mcs-line-controls">
                                <div class="mcs-inline-field">
                                  <span class="mcs-inline-field-label">Qty</span>
                                  <input
                                    type="number"
                                    min="1"
                                    step="1"
                                    value={line.quantity}
                                    onInput={(e) => {
                                      const val = (e.target as HTMLInputElement).value;
                                      const updatedLine = { ...line, quantity: val };
                                      const nextAllocs = buildReassignedAllocations(
                                        updatedLine,
                                        selectedPrimaryReqId,
                                      );
                                      updateDraftLine(line.line_id, { quantity: val, allocations: nextAllocs });
                                    }}
                                    class="mcs-input mcs-input-xs mcs-w-qty text-right tabular-nums"
                                  />
                                </div>
                                <div class="mcs-inline-field">
                                  <span class="mcs-inline-field-label">MSRP $</span>
                                  <input
                                    type="number"
                                    min="0"
                                    step="0.01"
                                    value={line.list_price}
                                    placeholder="—"
                                    onInput={(e) =>
                                      updateDraftLine(line.line_id, {
                                        list_price: (e.target as HTMLInputElement).value,
                                      })
                                    }
                                    class="mcs-input mcs-input-xs mcs-w-price text-right tabular-nums"
                                  />
                                </div>
                                {!(parseFloat(line.list_price) > 0) &&
                                  ml?.catalog_material?.pricing_mode !== "custom_price" &&
                                  ml?.catalog_material?.pricing_mode !== "custom_markup" && (
                                    <span class="mcs-tag is-warn">
                                      No MSRP
                                    </span>
                                  )}
                                {canViewCosts && (
                                  <div class="mcs-inline-field">
                                    <span class="mcs-inline-field-label">Wholesale $</span>
                                    <input
                                      type="number"
                                      min="0"
                                      step="0.01"
                                      value={line.unit_cost}
                                      placeholder="0.00"
                                      onInput={(e) =>
                                        updateDraftLine(line.line_id, {
                                          unit_cost: (e.target as HTMLInputElement).value,
                                        })
                                      }
                                      class="mcs-input mcs-input-xs mcs-w-price text-right tabular-nums"
                                    />
                                  </div>
                                )}
                              </div>
                            )}
                          </div>

                          {/* Rejected RMA Confirmation Note */}
                          {isRejected ? (
                            <p class="mcs-rejected-note">
                              Logged to Distributor RMAs ({line.rejectedRma?.reason}). Waiting Parts Queue demand stays open for reorder; remaining good lines below can still be confirmed.
                            </p>
                          ) : (
                            <>
                              {/* Proposed Allocation Splits */}
                              <div class="mcs-alloc-list">
                                {line.allocations.map((alloc, aIdx) => (
                                  <div
                                    key={`${line.line_id}-alloc-${aIdx}`}
                                    class="mcs-alloc-row"
                                  >
                                    <span class="mcs-alloc-qty tabular-nums">
                                      {alloc.quantity}×
                                    </span>
                                    <ArrowRight size={12} class="mcs-alloc-arrow" />
                                    {alloc.destination === "job_box" ? (
                                      <span class="mcs-alloc-dest is-job">
                                        <Box size={13} />
                                        <span class="mono-num tabular-nums">{alloc.job_identifier || "Job"}</span>
                                        {alloc.customer_name ? ` (${alloc.customer_name})` : ""} · BO-xxxx Parts Box
                                      </span>
                                    ) : (
                                      <span class="mcs-alloc-dest is-warehouse">
                                        <Warehouse size={13} />
                                        Main Warehouse Shelf Stock
                                      </span>
                                    )}
                                    <span class="mcs-alloc-reason">· {alloc.match_reason}</span>
                                  </div>
                                ))}
                              </div>

                              {/* Collision / Reassignment Selector */}
                              {ml && ml.candidates.length > 0 && (
                                <div class="mcs-collision-box">
                                  <div class="mcs-collision-head">
                                    <span class="mcs-collision-title">
                                      {ml.has_collision ? (
                                        <span class="mcs-collision-warn">
                                          <AlertTriangle size={13} />
                                          Multi-Job Collision ({ml.candidates.length} waiting jobs, total need{" "}
                                          <span class="tabular-nums">{ml.total_open_demand}</span>) — Ranked Urgency → FIFO
                                        </span>
                                      ) : (
                                        "Destination Assignment (1-click override)"
                                      )}
                                    </span>
                                  </div>
                                  <div class="mcs-candidate-list">
                                    {ml.candidates.map((cand) => {
                                      const active = selectedPrimaryReqId === cand.part_request_id;
                                      return (
                                        <button
                                          key={cand.part_request_id}
                                          type="button"
                                          onClick={() =>
                                            updateDraftLine(line.line_id, {
                                              allocations: buildReassignedAllocations(line, cand.part_request_id),
                                            })
                                          }
                                          class={`mcs-candidate-btn${active ? " is-active" : ""}`}
                                        >
                                          <span class="mcs-candidate-job tabular-nums">{cand.job_identifier}</span>
                                          <span>· {cand.customer_name || "Customer"}</span>
                                          <span class="tabular-nums">
                                            (need {cand.remaining_qty}
                                            {cand.received_qty > 0 ? ` of ${cand.quantity}` : ""})
                                          </span>
                                          <span class={active ? "mcs-urgency is-active" : urgencyTagClass(cand.urgency)}>
                                            · {cand.urgency}
                                          </span>
                                        </button>
                                      );
                                    })}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateDraftLine(line.line_id, {
                                          allocations: buildReassignedAllocations(line, null),
                                        })
                                      }
                                      class={`mcs-candidate-btn${!selectedPrimaryReqId ? " is-active" : ""}`}
                                    >
                                      <Warehouse size={12} /> Main Warehouse Stock
                                    </button>
                                  </div>
                                </div>
                              )}

                              {/* Per-Line Reject to Distributor RMA Action */}
                              {canManageRmas && (
                                <div class="mcs-rma-wrap">
                                  {!isRmaOpen ? (
                                    <div class="mcs-rma-trigger-row">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setRmaOpenLineId(line.line_id);
                                          setRmaReason("Damaged / Wrong Part on Arrival");
                                          setRmaNumber("");
                                        }}
                                        class="mcs-btn-danger-ghost"
                                      >
                                        <RotateCcw size={12} /> Reject to Distributor RMA
                                      </button>
                                    </div>
                                  ) : (
                                    <div class="mcs-rma-panel">
                                      <div class="mcs-rma-reason-field">
                                        <label class="mcs-rma-label">
                                          RMA Rejection Reason
                                        </label>
                                        <input
                                          type="text"
                                          value={rmaReason}
                                          onInput={(e) => setRmaReason((e.target as HTMLInputElement).value)}
                                          class="mcs-input mcs-input-sm mcs-input-danger"
                                        />
                                      </div>
                                      <div class="mcs-rma-num-field">
                                        <label class="mcs-rma-label">
                                          RMA # (optional)
                                        </label>
                                        <input
                                          type="text"
                                          value={rmaNumber}
                                          placeholder="RMA-..."
                                          onInput={(e) => setRmaNumber((e.target as HTMLInputElement).value)}
                                          class="mcs-input mcs-input-sm mcs-input-mono mcs-input-danger"
                                        />
                                      </div>
                                      <div class="mcs-rma-actions">
                                        <button
                                          type="button"
                                          disabled={rmaBusyLineId === line.line_id}
                                          onClick={() => void handleRejectLineToRma(line)}
                                          class="mcs-btn mcs-btn-danger mcs-btn-compact"
                                        >
                                          {rmaBusyLineId === line.line_id ? (
                                            <Loader2 size={12} class="spin" />
                                          ) : (
                                            <RotateCcw size={12} />
                                          )}
                                          Log RMA
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setRmaOpenLineId(null)}
                                          class="mcs-btn mcs-btn-secondary mcs-btn-compact"
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}

          {/* STEP 3: COMPLETION SUMMARY + INLINE PRINT QR STICKERS */}
          {step === "done" && summary && (
            <div class="mcs-stack-lg">
              <div class="mcs-done-banner">
                <CheckCircle2 size={20} class="mcs-done-icon" />
                <div class="mcs-done-content">
                  <div class="mcs-done-title">
                    {summary.units.length > 0
                      ? `Committed ${summary.units.length} serialized unit${summary.units.length === 1 ? "" : "s"}`
                      : "Supplier line items processed"}
                  </div>
                  {summary.boxes.length > 0 && (
                    <div>
                      Packed into Parts Box{summary.boxes.length === 1 ? "" : "es"}:{" "}
                      <span class="mcs-mono-bold tabular-nums">
                        {summary.boxes.map((b) => b.identifier).join(", ")}
                      </span>
                    </div>
                  )}
                  {summary.ticketGuards
                    .filter((g) => g.transitionedToPartsReceived)
                    .map((g) => (
                      <div key={g.jobId}>
                        Ticket <span class="mcs-mono-bold">{g.jobIdentifier}</span> automatically advanced to{" "}
                        <strong>Parts Received</strong> ({g.completedParts}/{g.totalParts} parts arrived).
                      </div>
                    ))}
                </div>
              </div>

              {summary.units.length > 0 && (
                <div class="mcs-stack-xs">
                  <div class="mcs-section-head">
                    <h3 class="mcs-section-title">
                      Received &amp; Packed Units — Print QR Stickers
                    </h3>
                    {summary.units.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          setQrTarget({
                            kind: "unit_batch",
                            units: summary.units,
                            title: `Received Batch (${summary.units.length} Units)`,
                          })
                        }
                        class="mcs-btn mcs-btn-secondary"
                      >
                        <Printer size={13} /> Print All QR Stickers ({summary.units.length})
                      </button>
                    )}
                  </div>
                  <div class="mcs-unit-list">
                    {summary.units.map((u) => (
                      <div key={u.id} class="mcs-unit-row">
                        <div class="mcs-unit-info">
                          <div class="mcs-unit-meta">
                            <span class="mcs-unit-code tabular-nums">
                              {u.unit_code}
                            </span>
                            <span class="mcs-unit-mpn">{u.part_number}</span>
                            {u.box_identifier ? (
                              <span class="mcs-unit-box">
                                · Box {u.box_identifier}
                              </span>
                            ) : (
                              <span class="mcs-unit-shelf">· Main Warehouse Shelf</span>
                            )}
                            {u.promoted_from_in_transit && (
                              <span class="mcs-unit-promoted">· Promoted from In Transit</span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setQrTarget({ kind: "unit", unit: u })}
                          class="mcs-btn mcs-btn-secondary mcs-btn-compact"
                        >
                          <QrCode size={13} /> Print QR Sticker
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {summary.rejectedLines.length > 0 && (
                <div class="mcs-rejected-summary">
                  <div class="mcs-rejected-summary-title">Rejected to Distributor RMAs ({summary.rejectedLines.length})</div>
                  {summary.rejectedLines.map((rl, i) => (
                    <div key={i}>
                      <span class="mcs-mono-bold">{rl.mpn}</span>{" "}
                      {rl.unitCodes.length > 0 ? `(${rl.unitCodes.join(", ")})` : ""} — {rl.reason}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div class="mcs-footer">
          {step === "entry" && (
            <>
              <button
                type="button"
                onClick={onClose}
                class="mcs-btn mcs-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={matching || parsing}
                onClick={() => void runMatchIncoming(lines)}
                class="mcs-btn mcs-btn-primary"
              >
                {matching ? <Loader2 size={14} class="spin" /> : <PackagePlus size={14} />}
                Match &amp; Review ({lines.length})
              </button>
            </>
          )}

          {step === "review" && (
            <>
              <div class="mcs-footer-left">
                {mode !== "scanned_unit" && (
                  <button
                    type="button"
                    disabled={confirming}
                    onClick={() => setStep("entry")}
                    class="mcs-btn mcs-btn-secondary"
                  >
                    Back to Lines
                  </button>
                )}
                <button
                  type="button"
                  disabled={confirming}
                  onClick={onClose}
                  class="mcs-btn mcs-btn-secondary"
                >
                  Cancel
                </button>
              </div>
              <button
                type="button"
                disabled={matching || confirming || (hasAnyDuplicate && !allowDuplicateOverride)}
                onClick={() => void handleConfirmAll()}
                class="mcs-btn mcs-btn-success"
              >
                {confirming ? <Loader2 size={14} class="spin" /> : <PackageCheck size={14} />}
                {confirmableLines.length > 0
                  ? `Confirm & Receive ${confirmableLines.length} Line${confirmableLines.length === 1 ? "" : "s"}`
                  : "Finish RMA Summary"}
              </button>
            </>
          )}

          {step === "done" && (
            <div class="mcs-footer-right">
              <button
                type="button"
                onClick={onClose}
                class="mcs-btn mcs-btn-primary"
              >
                Done
              </button>
            </div>
          )}
        </div>
      </div>

      {previewAttachment && attachment && (
        <AttachmentPreviewModal
          attachmentId={attachment.id}
          filename={attachment.filename}
          mimeType={attachment.mime_type}
          onClose={() => setPreviewAttachment(false)}
        />
      )}
      {qrTarget && <QrLabelModal target={qrTarget} onClose={() => setQrTarget(null)} />}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : null;
}
