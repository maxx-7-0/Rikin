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
      return {
        label: "Tier 1 · Exact Match",
        cls: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800",
      };
    case 2:
      return {
        label: "Tier 2 · MPN + Vendor",
        cls: "bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800",
      };
    case 3:
      return {
        label: "Tier 3 · Open Queue MPN",
        cls: "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800",
      };
    default:
      return {
        label: "Tier 4 · Shelf Stock",
        cls: "bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700",
      };
  }
}

function urgencyTagClass(urgency: string): string {
  const u = (urgency || "normal").toLowerCase();
  if (u === "urgent") return "text-red-700 dark:text-red-400 font-semibold";
  if (u === "high") return "text-amber-700 dark:text-amber-400 font-semibold";
  return "text-slate-500 dark:text-slate-400";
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
      class="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-3 sm:p-5"
      style={{ zIndex: 1100 }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !confirming && !parsing) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={titleText}
        class="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
      >
        {/* Header */}
        <div class="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
          <div class="min-w-0">
            <h2 class="text-base font-bold tracking-tight text-slate-900 dark:text-white">{titleText}</h2>
            <p class="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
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
            class="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div class="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {sheetError && (
            <div
              role="alert"
              class="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-200"
            >
              <AlertTriangle size={15} class="mt-0.5 shrink-0" />
              <span class="flex-1">{sheetError}</span>
            </div>
          )}

          {parseNotice && step !== "done" && (
            <div class="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-800/60 dark:text-slate-200">
              <FileText size={15} class="mt-0.5 shrink-0 text-slate-500" />
              <span class="flex-1">{parseNotice}</span>
              {attachment && (
                <button
                  type="button"
                  onClick={() => setPreviewAttachment(true)}
                  class="shrink-0 font-medium text-sky-700 hover:underline dark:text-sky-400"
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
                  class={`rounded-xl border-2 border-dashed p-5 text-center transition-colors ${
                    dragOver
                      ? "border-sky-500 bg-sky-50/70 dark:bg-sky-950/30"
                      : "border-slate-300 bg-slate-50/70 dark:border-slate-700 dark:bg-slate-800/40"
                  }`}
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
                    class="hidden"
                    onChange={(e) => {
                      const f = (e.target as HTMLInputElement).files?.[0];
                      if (f) void handleInvoiceFile(f);
                    }}
                  />
                  {parsing ? (
                    <div class="flex flex-col items-center gap-2 py-2">
                      <Loader2 size={24} class="animate-spin text-sky-600" />
                      <div class="text-sm font-medium">Parsing supplier invoice and matching open jobs…</div>
                    </div>
                  ) : (
                    <div class="flex flex-col items-center gap-2">
                      <FileUp size={24} class="text-slate-500 dark:text-slate-400" />
                      <div class="text-sm font-semibold text-slate-800 dark:text-slate-100">
                        Drop a supplier invoice PDF or photo here
                      </div>
                      <p class="text-xs text-slate-500 dark:text-slate-400">
                        Automatically extracts distributor, invoice #, MPNs, and quantities, then runs 4-tier job matching.
                      </p>
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        class="mt-1 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                      >
                        <FileUp size={14} /> Choose PDF or Image
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Provenance Header Fields */}
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label class="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
                    Distributor / Vendor
                  </label>
                  <input
                    type="text"
                    value={distributorName}
                    placeholder="e.g. V&V Pleasant Hills"
                    onInput={(e) => setDistributorName((e.target as HTMLInputElement).value)}
                    class="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label class="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
                    Supplier Invoice / PO #
                  </label>
                  <input
                    type="text"
                    value={distributorInvoice}
                    placeholder="e.g. INV-88412"
                    onInput={(e) => setDistributorInvoice((e.target as HTMLInputElement).value)}
                    class="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label class="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">
                    Surplus Warehouse Location
                  </label>
                  <select
                    value={warehouseId}
                    onChange={(e) => setWarehouseId((e.target as HTMLSelectElement).value)}
                    class="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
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
              <div class="space-y-2.5">
                <div class="flex items-center justify-between">
                  <span class="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Incoming Line Items ({lines.length})
                  </span>
                  <button
                    type="button"
                    onClick={addDraftLine}
                    class="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <Plus size={13} /> Add Line
                  </button>
                </div>

                {lines.map((line, idx) => (
                  <div
                    key={line.line_id}
                    class="grid grid-cols-1 gap-2 rounded-lg border border-slate-200 bg-slate-50/50 p-3 dark:border-slate-800 dark:bg-slate-950/40 sm:grid-cols-12"
                  >
                    <div class="sm:col-span-3">
                      <label class="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        Catalog Part (optional)
                      </label>
                      <select
                        value={line.material_id}
                        onChange={(e) =>
                          handleSelectMaterialOnEntry(line.line_id, (e.target as HTMLSelectElement).value)
                        }
                        class="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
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
                    <div class="sm:col-span-3">
                      <label class="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        OEM Part # (MPN) *
                      </label>
                      <input
                        type="text"
                        value={line.mpn}
                        placeholder="e.g. 0063-1200"
                        onInput={(e) =>
                          updateDraftLine(line.line_id, { mpn: (e.target as HTMLInputElement).value })
                        }
                        class="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div class={canViewCosts ? "sm:col-span-2" : "sm:col-span-3"}>
                      <label class="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        Description
                      </label>
                      <input
                        type="text"
                        value={line.description}
                        placeholder={`Part #${idx + 1}`}
                        onInput={(e) =>
                          updateDraftLine(line.line_id, { description: (e.target as HTMLInputElement).value })
                        }
                        class="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div class="sm:col-span-1">
                      <label class="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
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
                        class="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div class={canViewCosts ? "sm:col-span-1" : "sm:col-span-2"}>
                      <label class="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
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
                        class="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    {canViewCosts && (
                      <div class="sm:col-span-1">
                        <label class="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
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
                          class="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs tabular-nums text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                        />
                      </div>
                    )}
                    <div class="flex items-end justify-end sm:col-span-1">
                      {lines.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeDraftLine(line.line_id)}
                          aria-label="Remove line"
                          class="rounded-md p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40"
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
                <div class="flex flex-col items-center justify-center gap-2 py-12 text-slate-600 dark:text-slate-300">
                  <Loader2 size={26} class="animate-spin text-sky-600" />
                  <p class="text-sm font-medium">Running 4-tier auto-match against open Parts Queue…</p>
                </div>
              ) : (
                <>
                  {/* Compact Provenance Summary Bar */}
                  <div class="grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/40 sm:grid-cols-4">
                    <div>
                      <label class="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        Distributor
                      </label>
                      <input
                        type="text"
                        value={distributorName}
                        onInput={(e) => setDistributorName((e.target as HTMLInputElement).value)}
                        class="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        Supplier Invoice #
                      </label>
                      <input
                        type="text"
                        value={distributorInvoice}
                        onInput={(e) => setDistributorInvoice((e.target as HTMLInputElement).value)}
                        class="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        Surplus Warehouse
                      </label>
                      <select
                        value={warehouseId}
                        onChange={(e) => setWarehouseId((e.target as HTMLSelectElement).value)}
                        class="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      >
                        {locations.map((loc) => (
                          <option key={loc.id} value={loc.id}>
                            {loc.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div class="flex items-end justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => void runMatchIncoming(lines)}
                        class="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        <RefreshCw size={12} /> Re-Match
                      </button>
                      {attachment && (
                        <button
                          type="button"
                          onClick={() => setPreviewAttachment(true)}
                          class="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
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
                      class="rounded-lg border border-red-300 bg-red-50 p-3.5 text-xs text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-100"
                    >
                      <div class="flex items-start gap-2">
                        <AlertTriangle size={16} class="mt-0.5 shrink-0 text-red-600 dark:text-red-400" />
                        <div class="flex-1 space-y-2">
                          <div class="font-semibold">Duplicate Invoice Guard Triggered</div>
                          <p class="leading-relaxed">
                            {duplicateAlertBanner ||
                              "At least one line matches an invoice that already has physically received units on file."}
                          </p>
                          <label class="inline-flex items-center gap-2 font-medium cursor-pointer">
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
                  <div class="space-y-3">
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
                          class={`rounded-xl border p-3.5 transition-colors ${
                            isRejected
                              ? "border-red-200 bg-red-50/40 dark:border-red-900/60 dark:bg-red-950/20"
                              : ml?.has_collision
                                ? "border-amber-300 bg-amber-50/30 dark:border-amber-800/80 dark:bg-amber-950/15"
                                : "border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
                          }`}
                        >
                          {/* Top Row: MPN + Description + Tier + Qty/Cost */}
                          <div class="flex flex-wrap items-start justify-between gap-3">
                            <div class="min-w-0 flex-1">
                              <div class="flex flex-wrap items-center gap-2">
                                <span class="font-mono text-sm font-bold text-slate-900 tabular-nums dark:text-white">
                                  {line.mpn || "No MPN"}
                                </span>
                                {line.scanned_unit_code && (
                                  <span class="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-sky-700 dark:border-sky-800 dark:bg-sky-950/50 dark:text-sky-300 tabular-nums">
                                    Scanned {line.scanned_unit_code}
                                  </span>
                                )}
                                <span class={`rounded border px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}>
                                  {badge.label}
                                </span>
                                {ml?.duplicate_warning && !isRejected && (
                                  <span class="rounded border border-red-200 bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300">
                                    Duplicate Invoice
                                  </span>
                                )}
                                {isRejected && (
                                  <span class="rounded border border-red-300 bg-red-100 px-2 py-0.5 text-[11px] font-semibold text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200">
                                    Rejected to RMA{" "}
                                    {line.rejectedRma?.unitCodes.length
                                      ? `(${line.rejectedRma.unitCodes.join(", ")})`
                                      : ""}
                                  </span>
                                )}
                              </div>
                              <div class="mt-0.5 text-xs text-slate-600 dark:text-slate-300">
                                {line.description || ml?.catalog_material?.name || "New catalog part"}
                              </div>
                            </div>

                            {!isRejected && (
                              <div class="flex flex-wrap items-center gap-2 shrink-0">
                                <div class="flex items-center gap-1.5 text-xs">
                                  <span class="text-slate-500 dark:text-slate-400">Qty</span>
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
                                    class="w-16 rounded-md border border-slate-300 bg-white px-2 py-1 text-right text-xs font-semibold tabular-nums dark:border-slate-700 dark:bg-slate-950"
                                  />
                                </div>
                                <div class="flex items-center gap-1.5 text-xs">
                                  <span class="text-slate-500 dark:text-slate-400">MSRP $</span>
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
                                    class="w-20 rounded-md border border-slate-300 bg-white px-2 py-1 text-right text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                                  />
                                </div>
                                {!(parseFloat(line.list_price) > 0) &&
                                  ml?.catalog_material?.pricing_mode !== "custom_price" &&
                                  ml?.catalog_material?.pricing_mode !== "custom_markup" && (
                                    <span class="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                                      No MSRP
                                    </span>
                                  )}
                                {canViewCosts && (
                                  <div class="flex items-center gap-1.5 text-xs">
                                    <span class="text-slate-500 dark:text-slate-400">Wholesale $</span>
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
                                      class="w-20 rounded-md border border-slate-300 bg-white px-2 py-1 text-right text-xs tabular-nums dark:border-slate-700 dark:bg-slate-950"
                                    />
                                  </div>
                                )}
                              </div>
                            )}
                          </div>

                          {/* Rejected RMA Confirmation Note */}
                          {isRejected ? (
                            <p class="mt-2 text-xs text-red-700 dark:text-red-300">
                              Logged to Distributor RMAs ({line.rejectedRma?.reason}). Waiting Parts Queue demand stays open for reorder; remaining good lines below can still be confirmed.
                            </p>
                          ) : (
                            <>
                              {/* Proposed Allocation Splits */}
                              <div class="mt-3 space-y-1.5">
                                {line.allocations.map((alloc, aIdx) => (
                                  <div
                                    key={`${line.line_id}-alloc-${aIdx}`}
                                    class="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs dark:border-slate-800 dark:bg-slate-950/60"
                                  >
                                    <span class="font-mono font-bold tabular-nums text-slate-900 dark:text-white">
                                      {alloc.quantity}×
                                    </span>
                                    <ArrowRight size={12} class="text-slate-400" />
                                    {alloc.destination === "job_box" ? (
                                      <span class="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-400">
                                        <Box size={13} />
                                        <span class="font-mono tabular-nums">{alloc.job_identifier || "Job"}</span>
                                        {alloc.customer_name ? ` (${alloc.customer_name})` : ""} · BO-xxxx Parts Box
                                      </span>
                                    ) : (
                                      <span class="inline-flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
                                        <Warehouse size={13} />
                                        Main Warehouse Shelf Stock
                                      </span>
                                    )}
                                    <span class="text-slate-500 dark:text-slate-400">· {alloc.match_reason}</span>
                                  </div>
                                ))}
                              </div>

                              {/* Collision / Reassignment Selector */}
                              {ml && ml.candidates.length > 0 && (
                                <div class="mt-3 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 dark:border-slate-800 dark:bg-slate-950/40">
                                  <div class="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                                    <span class="font-semibold text-slate-700 dark:text-slate-200">
                                      {ml.has_collision ? (
                                        <span class="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
                                          <AlertTriangle size={13} />
                                          Multi-Job Collision ({ml.candidates.length} waiting jobs, total need{" "}
                                          <span class="tabular-nums">{ml.total_open_demand}</span>) — Ranked Urgency → FIFO
                                        </span>
                                      ) : (
                                        "Destination Assignment (1-click override)"
                                      )}
                                    </span>
                                  </div>
                                  <div class="flex flex-wrap gap-1.5">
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
                                          class={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                                            active
                                              ? "border-slate-900 bg-slate-900 text-white dark:border-white dark:bg-white dark:text-slate-900"
                                              : "border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                                          }`}
                                        >
                                          <span class="font-mono font-semibold tabular-nums">{cand.job_identifier}</span>
                                          <span>· {cand.customer_name || "Customer"}</span>
                                          <span class="tabular-nums">
                                            (need {cand.remaining_qty}
                                            {cand.received_qty > 0 ? ` of ${cand.quantity}` : ""})
                                          </span>
                                          <span class={active ? "opacity-85" : urgencyTagClass(cand.urgency)}>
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
                                      class={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                                        !selectedPrimaryReqId
                                          ? "border-slate-900 bg-slate-900 text-white dark:border-white dark:bg-white dark:text-slate-900"
                                          : "border-slate-200 bg-white text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                                      }`}
                                    >
                                      <Warehouse size={12} /> Main Warehouse Stock
                                    </button>
                                  </div>
                                </div>
                              )}

                              {/* Per-Line Reject to Distributor RMA Action */}
                              {canManageRmas && (
                                <div class="mt-2.5 flex flex-col gap-2">
                                  {!isRmaOpen ? (
                                    <div class="flex justify-end">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setRmaOpenLineId(line.line_id);
                                          setRmaReason("Damaged / Wrong Part on Arrival");
                                          setRmaNumber("");
                                        }}
                                        class="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                                      >
                                        <RotateCcw size={12} /> Reject to Distributor RMA
                                      </button>
                                    </div>
                                  ) : (
                                    <div class="flex flex-wrap items-end gap-2 rounded-lg border border-red-200 bg-red-50/70 p-2.5 dark:border-red-900/60 dark:bg-red-950/30">
                                      <div class="min-w-[180px] flex-1">
                                        <label class="mb-1 block text-[11px] font-semibold text-red-800 dark:text-red-200">
                                          RMA Rejection Reason
                                        </label>
                                        <input
                                          type="text"
                                          value={rmaReason}
                                          onInput={(e) => setRmaReason((e.target as HTMLInputElement).value)}
                                          class="w-full rounded-md border border-red-300 bg-white px-2.5 py-1 text-xs text-slate-900 dark:border-red-800 dark:bg-slate-900 dark:text-slate-100"
                                        />
                                      </div>
                                      <div class="w-36">
                                        <label class="mb-1 block text-[11px] font-semibold text-red-800 dark:text-red-200">
                                          RMA # (optional)
                                        </label>
                                        <input
                                          type="text"
                                          value={rmaNumber}
                                          placeholder="RMA-..."
                                          onInput={(e) => setRmaNumber((e.target as HTMLInputElement).value)}
                                          class="w-full rounded-md border border-red-300 bg-white px-2.5 py-1 font-mono text-xs text-slate-900 dark:border-red-800 dark:bg-slate-900 dark:text-slate-100"
                                        />
                                      </div>
                                      <div class="flex items-center gap-1.5">
                                        <button
                                          type="button"
                                          disabled={rmaBusyLineId === line.line_id}
                                          onClick={() => void handleRejectLineToRma(line)}
                                          class="inline-flex items-center gap-1 rounded-md bg-red-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                                        >
                                          {rmaBusyLineId === line.line_id ? (
                                            <Loader2 size={12} class="animate-spin" />
                                          ) : (
                                            <RotateCcw size={12} />
                                          )}
                                          Log RMA
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setRmaOpenLineId(null)}
                                          class="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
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
            <div class="space-y-4">
              <div class="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-100">
                <CheckCircle2 size={20} class="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <div class="space-y-1 text-xs">
                  <div class="text-sm font-bold">
                    {summary.units.length > 0
                      ? `Committed ${summary.units.length} serialized unit${summary.units.length === 1 ? "" : "s"}`
                      : "Supplier line items processed"}
                  </div>
                  {summary.boxes.length > 0 && (
                    <div>
                      Packed into Parts Box{summary.boxes.length === 1 ? "" : "es"}:{" "}
                      <span class="font-mono font-semibold tabular-nums">
                        {summary.boxes.map((b) => b.identifier).join(", ")}
                      </span>
                    </div>
                  )}
                  {summary.ticketGuards
                    .filter((g) => g.transitionedToPartsReceived)
                    .map((g) => (
                      <div key={g.jobId}>
                        Ticket <span class="font-mono font-semibold">{g.jobIdentifier}</span> automatically advanced to{" "}
                        <strong>Parts Received</strong> ({g.completedParts}/{g.totalParts} parts arrived).
                      </div>
                    ))}
                </div>
              </div>

              {summary.units.length > 0 && (
                <div class="space-y-2">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <h3 class="text-xs font-semibold text-slate-700 dark:text-slate-200">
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
                        class="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                      >
                        <Printer size={13} /> Print All QR Stickers ({summary.units.length})
                      </button>
                    )}
                  </div>
                  <div class="divide-y divide-slate-200 rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                    {summary.units.map((u) => (
                      <div key={u.id} class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                        <div class="min-w-0 flex-1">
                          <div class="flex flex-wrap items-center gap-2">
                            <span class="font-mono font-bold text-slate-900 tabular-nums dark:text-white">
                              {u.unit_code}
                            </span>
                            <span class="font-mono text-slate-600 dark:text-slate-300">{u.part_number}</span>
                            {u.box_identifier ? (
                              <span class="font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                                · Box {u.box_identifier}
                              </span>
                            ) : (
                              <span class="text-slate-500 dark:text-slate-400">· Main Warehouse Shelf</span>
                            )}
                            {u.promoted_from_in_transit && (
                              <span class="text-sky-700 dark:text-sky-400">· Promoted from In Transit</span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setQrTarget({ kind: "unit", unit: u })}
                          class="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700 shrink-0"
                        >
                          <QrCode size={13} /> Print QR Sticker
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {summary.rejectedLines.length > 0 && (
                <div class="rounded-lg border border-red-200 bg-red-50/50 p-3 text-xs text-red-900 dark:border-red-900/60 dark:bg-red-950/20 dark:text-red-200">
                  <div class="font-semibold mb-1">Rejected to Distributor RMAs ({summary.rejectedLines.length})</div>
                  {summary.rejectedLines.map((rl, i) => (
                    <div key={i}>
                      <span class="font-mono font-semibold">{rl.mpn}</span>{" "}
                      {rl.unitCodes.length > 0 ? `(${rl.unitCodes.join(", ")})` : ""} — {rl.reason}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div class="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 px-5 py-3 dark:border-slate-800">
          {step === "entry" && (
            <>
              <button
                type="button"
                onClick={onClose}
                class="rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={matching || parsing}
                onClick={() => void runMatchIncoming(lines)}
                class="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-100"
              >
                {matching ? <Loader2 size={14} class="animate-spin" /> : <PackagePlus size={14} />}
                Match &amp; Review ({lines.length})
              </button>
            </>
          )}

          {step === "review" && (
            <>
              <div class="flex items-center gap-2">
                {mode !== "scanned_unit" && (
                  <button
                    type="button"
                    disabled={confirming}
                    onClick={() => setStep("entry")}
                    class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    Back to Lines
                  </button>
                )}
                <button
                  type="button"
                  disabled={confirming}
                  onClick={onClose}
                  class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Cancel
                </button>
              </div>
              <button
                type="button"
                disabled={matching || confirming || (hasAnyDuplicate && !allowDuplicateOverride)}
                onClick={() => void handleConfirmAll()}
                class="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {confirming ? <Loader2 size={14} class="animate-spin" /> : <PackageCheck size={14} />}
                {confirmableLines.length > 0
                  ? `Confirm & Receive ${confirmableLines.length} Line${confirmableLines.length === 1 ? "" : "s"}`
                  : "Finish RMA Summary"}
              </button>
            </>
          )}

          {step === "done" && (
            <div class="ml-auto">
              <button
                type="button"
                onClick={onClose}
                class="rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-100"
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
