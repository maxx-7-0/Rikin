import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  AlertTriangle,
  ArrowRightLeft,
  BellRing,
  Box,
  CalendarClock,
  CheckCircle2,
  ClipboardList,
  Clock,
  Edit3,
  ExternalLink,
  FileSpreadsheet,
  FileUp,
  Loader2,
  Package,
  Plus,
  Printer,
  RefreshCw,
  ShoppingCart,
  Truck,
  Warehouse,
} from "lucide-preact";
import { ApiError, api, getAuthToken } from "../api";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import type {
  PartUnit,
  PartsOrder,
  PartsOrderLiveStockUnit,
  PartsQueueWatchdogs,
  StockLocation,
  TicketStatus,
} from "../types";
import { PortalModal } from "./portal-modal";
import { QrLabelModal } from "./qr-label-modal";
import { StatusBadge } from "./status-badge";
import { PurchaseOrdersPanel, type PoPrefillPayload } from "./purchase-orders-panel";

export const PARTS_QUEUE_REFRESH_EVENT = "rikin:parts-queue-refresh";

const STATUS_FILTERS: Array<{ value: string; label: string }> = [
  { value: "", label: "All Requests" },
  { value: "requested", label: "Requested" },
  { value: "ordered", label: "Ordered" },
  { value: "partially_received", label: "Part. Received" },
  { value: "received", label: "Received" },
];

type WatchdogFilter = "" | "overdue_in_transit" | "ready_unscheduled";

function formatOrderStatusLabel(order: PartsOrder): string {
  switch (order.status) {
    case "requested":
      return "Requested";
    case "ordered":
      return "Ordered";
    case "partially_received":
      return `Part. Received (${order.received_qty ?? 0}/${order.quantity})`;
    case "fulfilled_from_stock":
      return "From Stock";
    case "received":
      return "Received";
    case "cancelled":
      return "Cancelled";
    default:
      return order.status;
  }
}

function formatLiveStockLabel(order: PartsOrder): string | null {
  const ls = order.live_stock;
  if (!ls || ls.total_available_qty <= 0) return null;
  if (ls.main_warehouse_qty > 0 && ls.vans_qty > 0) {
    return `${ls.main_warehouse_qty} On Hand in Main Warehouse · ${ls.vans_qty} in Vans`;
  }
  if (ls.main_warehouse_qty > 0) {
    return `${ls.main_warehouse_qty} On Hand in Main Warehouse`;
  }
  return `${ls.vans_qty} On Hand in Vans`;
}

interface StockMatrixItem {
  id: string;
  name: string;
  sku: string;
  part_number: string;
  supplier: string;
  unit: string;
  in_stock: number;
  retail_price?: number;
  unit_cost?: number;
  by_location: Record<string, number>;
}

interface ParsedInvoiceLine {
  part_number?: string;
  description?: string;
  quantity?: number;
  unit_cost?: number;
}

interface ParsedInvoiceResponse {
  ok?: boolean;
  attachment_id?: string | null;
  parsed?: {
    vendor_name?: string;
    distributor_name?: string;
    invoice_number?: string;
    total?: number;
    items?: ParsedInvoiceLine[];
    lines?: ParsedInvoiceLine[];
  };
  error?: string;
}

export function PartsQueueView() {
  const { jobs, materials, navigate, setError, refresh, hasPermission } = useApp();
  const { isOffline } = useConnectivity();
  const canViewPartCost = hasPermission("action.view_part_cost");

  const [activeTab, setActiveTab] = useState<"requests" | "purchase-orders">("requests");
  const [orders, setOrders] = useState<PartsOrder[]>([]);
  const [watchdogs, setWatchdogs] = useState<PartsQueueWatchdogs>({
    overdue_in_transit_count: 0,
    ready_unscheduled_count: 0,
    ready_unscheduled_job_ids: [],
  });
  const [locations, setLocations] = useState<StockLocation[]>([]);
  const [stockMatrix, setStockMatrix] = useState<StockMatrixItem[]>([]);
  const [ticketStatuses, setTicketStatuses] = useState<TicketStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState("");
  const [watchdogFilter, setWatchdogFilter] = useState<WatchdogFilter>("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [poPrefill, setPoPrefill] = useState<PoPrefillPayload | null>(null);
  const [qrModalTarget, setQrModalTarget] = useState<
    { kind: "unit"; unit: PartUnit } | { kind: "unit_batch"; units: PartUnit[]; title?: string } | null
  >(null);

  // New Part Request portal modal
  const [showNew, setShowNew] = useState(false);
  const [newBusy, setNewBusy] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);
  const [newForm, setNewForm] = useState({
    job_id: "",
    material_id: "",
    part_name: "",
    part_number: "",
    quantity: "1",
    urgency: "normal",
    supplier: "",
    notes: "",
    set_waiting_parts: true,
  });

  // Pull from Stock portal modal
  const [pullOrder, setPullOrder] = useState<PartsOrder | null>(null);
  const [pullSearch, setPullSearch] = useState("");
  const [pullMaterialId, setPullMaterialId] = useState("");
  const [pullFromLocationId, setPullFromLocationId] = useState("");
  const [pullMode, setPullMode] = useState<"reserve_for_ticket" | "transfer_to_van">("reserve_for_ticket");
  const [pullTargetVanId, setPullTargetVanId] = useState("");
  const [pullQty, setPullQty] = useState("1");
  const [pullUpdateTicketStatus, setPullUpdateTicketStatus] = useState("");
  const [pullAvailableUnits, setPullAvailableUnits] = useState<PartsOrderLiveStockUnit[]>([]);
  const [pullUnitsLoading, setPullUnitsLoading] = useState(false);
  const [pullManualPickerOpen, setPullManualPickerOpen] = useState(false);
  const [pullSelectedUnitIds, setPullSelectedUnitIds] = useState<string[]>([]);
  const [pullConflictStale, setPullConflictStale] = useState(false);
  const [pullResult, setPullResult] = useState<{
    box: { id: string; identifier: string; title?: string } | null;
    packedUnits: PartUnit[];
    qty: number;
    partName: string;
    jobIdentifier: string;
    mode: "reserve_for_ticket" | "transfer_to_van";
  } | null>(null);
  const [pullBusy, setPullBusy] = useState(false);
  const [pullError, setPullError] = useState<string | null>(null);

  // Mark Ordered portal modal
  const [orderedTarget, setOrderedTarget] = useState<PartsOrder | null>(null);
  const [orderedMode, setOrderedMode] = useState<"upload" | "manual" | "skip">("manual");
  const [orderedMaterialId, setOrderedMaterialId] = useState("");
  const [orderedMpn, setOrderedMpn] = useState("");
  const [orderedSupersededMpn, setOrderedSupersededMpn] = useState("");
  const [orderedEta, setOrderedEta] = useState("");
  const [orderedTracking, setOrderedTracking] = useState("");
  const [orderedVendor, setOrderedVendor] = useState("");
  const [orderedInvoiceNo, setOrderedInvoiceNo] = useState("");
  const [orderedUnitCost, setOrderedUnitCost] = useState("");
  const [orderedAttachmentId, setOrderedAttachmentId] = useState<string | null>(null);
  const [orderedNotes, setOrderedNotes] = useState("");
  const [orderedParsing, setOrderedParsing] = useState(false);
  const [orderedParseNotice, setOrderedParseNotice] = useState<string | null>(null);
  const [orderedBusy, setOrderedBusy] = useState(false);
  const [orderedError, setOrderedError] = useState<string | null>(null);

  // Mark Received portal modal
  const [receiveTarget, setReceiveTarget] = useState<PartsOrder | null>(null);
  const [receiveEditingInvoice, setReceiveEditingInvoice] = useState(false);
  const [receiveVendor, setReceiveVendor] = useState("");
  const [receiveInvoiceNo, setReceiveInvoiceNo] = useState("");
  const [receiveUnitCost, setReceiveUnitCost] = useState("");
  const [receiveAttachmentId, setReceiveAttachmentId] = useState<string | null>(null);
  const [receiveParsing, setReceiveParsing] = useState(false);
  const [receiveParseNotice, setReceiveParseNotice] = useState<string | null>(null);
  const [receiveSkuMode, setReceiveSkuMode] = useState<"link" | "create">("link");
  const [receiveSkuSearch, setReceiveSkuSearch] = useState("");
  const [receiveMaterialId, setReceiveMaterialId] = useState("");
  const [receiveNewSku, setReceiveNewSku] = useState({
    name: "",
    part_number: "",
    sku: "",
    retail_price: "",
    unit_cost: "",
    unit: "ea",
  });
  const [receiveQty, setReceiveQty] = useState("1");
  const [receiveDestination, setReceiveDestination] = useState<
    "reserve_for_ticket" | "direct_to_van" | "main_warehouse"
  >("reserve_for_ticket");
  const [receiveVanId, setReceiveVanId] = useState("");
  const [receiveTicketStatusId, setReceiveTicketStatusId] = useState("");
  const [receiveBusy, setReceiveBusy] = useState(false);
  const [receiveError, setReceiveError] = useState<string | null>(null);

  const loadOrders = useCallback(
    async (status = statusFilter, watchdog: WatchdogFilter = watchdogFilter) => {
      setLoading(true);
      try {
        const qs = watchdog
          ? `?watchdog=${encodeURIComponent(watchdog)}`
          : status
            ? `?status=${encodeURIComponent(status)}`
            : "";
        const [ordersRes, stockRes, statusRes] = await Promise.all([
          api<{ orders: PartsOrder[]; watchdogs?: PartsQueueWatchdogs }>("GET", `/api/parts-orders${qs}`),
          api<{ locations: StockLocation[]; items: StockMatrixItem[] }>("GET", "/api/inventory/stock").catch(() => ({
            locations: [] as StockLocation[],
            items: [] as StockMatrixItem[],
          })),
          api<{ statuses: TicketStatus[] }>("GET", "/api/ticket-statuses").catch(() => ({
            statuses: [] as TicketStatus[],
          })),
        ]);
        setOrders(ordersRes.orders || []);
        if (ordersRes.watchdogs) {
          setWatchdogs(ordersRes.watchdogs);
        }
        setLocations(stockRes.locations || []);
        setStockMatrix(stockRes.items || []);
        setTicketStatuses(statusRes.statuses || []);
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [statusFilter, watchdogFilter, setError],
  );

  useEffect(() => {
    void loadOrders(statusFilter, watchdogFilter);
  }, [statusFilter, watchdogFilter, loadOrders]);

  useEffect(() => {
    const onRefresh = () => {
      void loadOrders(statusFilter, watchdogFilter);
    };
    window.addEventListener(PARTS_QUEUE_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(PARTS_QUEUE_REFRESH_EVENT, onRefresh);
  }, [loadOrders, statusFilter, watchdogFilter]);

  const vans = useMemo(() => locations.filter((l) => l.type === "van"), [locations]);
  const warehouse = useMemo(() => locations.find((l) => l.type === "warehouse") || locations[0] || null, [locations]);

  const handleUpdateOrder = async (
    order: PartsOrder,
    patch: { status?: PartsOrder["status"]; supplier?: string; notes?: string; acknowledge_dispatch?: boolean },
  ) => {
    setBusyId(order.id);
    setBanner(null);
    try {
      await api("PUT", `/api/parts-orders/${order.id}`, patch);
      await loadOrders(statusFilter);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateOrder = async (e: Event) => {
    e.preventDefault();
    if (newBusy) return;
    if (!newForm.job_id || !newForm.part_name.trim()) {
      setNewError("Select a job and enter the part name.");
      return;
    }
    setNewBusy(true);
    setNewError(null);
    try {
      await api("POST", `/api/tickets/${newForm.job_id}/part-requests`, {
        material_id: newForm.material_id || null,
        part_name: newForm.part_name.trim(),
        part_number: newForm.part_number.trim() || undefined,
        quantity: parseFloat(newForm.quantity) || 1,
        urgency: newForm.urgency,
        supplier: newForm.supplier.trim() || undefined,
        notes: newForm.notes.trim() || undefined,
        set_waiting_parts: newForm.set_waiting_parts,
      });
      setNewForm({
        job_id: "",
        material_id: "",
        part_name: "",
        part_number: "",
        quantity: "1",
        urgency: "normal",
        supplier: "",
        notes: "",
        set_waiting_parts: true,
      });
      setShowNew(false);
      setBanner("Part request added to queue.");
      await Promise.all([loadOrders(statusFilter), refresh()]);
    } catch (err) {
      const msg = (err as Error).message || "Could not create part request";
      setNewError(msg);
      setError(msg);
    } finally {
      setNewBusy(false);
    }
  };

  // ── Pull from Stock modal handlers ──
  const loadLiveUnboxedUnits = useCallback(async (materialId: string) => {
    if (!materialId) {
      setPullAvailableUnits([]);
      return;
    }
    setPullUnitsLoading(true);
    try {
      const res = await api<{ units: PartUnit[] }>(
        "GET",
        `/api/part-units?material_id=${encodeURIComponent(materialId)}&status=on_hand`,
      );
      const unboxed: PartsOrderLiveStockUnit[] = (res.units || [])
        .filter((u) => u.status === "in_stock" && !u.box_identifier)
        .sort((a, b) => String(a.received_at || a.created_at || "").localeCompare(String(b.received_at || b.created_at || "")))
        .map((u) => ({
          id: u.id,
          unit_code: u.unit_code,
          material_id: u.material_id,
          location_id: u.location_id,
          location_name: u.location_name || "",
          quantity: Number(u.quantity || 1),
          received_at: u.received_at || u.created_at || "",
        }));
      setPullAvailableUnits(unboxed);
      setPullSelectedUnitIds((prev) => prev.filter((id) => unboxed.some((u) => u.id === id)));
    } catch {
      setPullAvailableUnits([]);
    } finally {
      setPullUnitsLoading(false);
    }
  }, []);

  const openPullModal = (order: PartsOrder) => {
    setPullOrder(order);
    setPullError(null);
    setPullConflictStale(false);
    setPullResult(null);
    setPullManualPickerOpen(false);
    setPullSelectedUnitIds([]);
    setPullSearch(order.part_number || order.part_name || "");
    const matched =
      stockMatrix.find((it) => it.id === order.material_id) ||
      stockMatrix.find(
        (it) =>
          (order.part_number && it.part_number.toLowerCase() === order.part_number.toLowerCase()) ||
          it.name.toLowerCase() === order.part_name.toLowerCase(),
      );
    const resolvedMatId =
      matched?.id ||
      order.material_id ||
      order.live_stock?.available_units?.[0]?.material_id ||
      "";
    setPullMaterialId(resolvedMatId);
    const liveUnits = order.live_stock?.available_units || [];
    setPullAvailableUnits(liveUnits);
    const firstWarehouseUnitLoc = liveUnits.find(
      (u) => u.location_id && locations.find((l) => l.id === u.location_id)?.type === "warehouse",
    )?.location_id;
    const firstAnyUnitLoc = liveUnits[0]?.location_id;
    const bestLoc =
      firstWarehouseUnitLoc ||
      firstAnyUnitLoc ||
      (matched && locations.length > 0
        ? locations.find((l) => Number(matched.by_location?.[l.id] || 0) >= order.quantity)?.id ||
          locations.find((l) => Number(matched.by_location?.[l.id] || 0) > 0)?.id ||
          warehouse?.id ||
          ""
        : warehouse?.id || "");
    setPullFromLocationId(bestLoc);
    const assignedVan =
      vans.find((v) => v.technician_id && order.technician_id && v.technician_id === order.technician_id)?.id ||
      vans[0]?.id ||
      "";
    setPullTargetVanId(assignedVan);
    setPullMode("reserve_for_ticket");
    setPullQty(String(order.quantity || 1));
    setPullUpdateTicketStatus("");
    if (resolvedMatId) {
      void loadLiveUnboxedUnits(resolvedMatId);
    }
  };

  const pullStockCandidates = useMemo(() => {
    const q = pullSearch.trim().toLowerCase();
    return stockMatrix.filter((it) => {
      if (it.in_stock <= 0 && it.id !== pullMaterialId) return false;
      if (!q) return true;
      return (
        it.name.toLowerCase().includes(q) ||
        it.part_number.toLowerCase().includes(q) ||
        it.sku.toLowerCase().includes(q)
      );
    });
  }, [stockMatrix, pullSearch, pullMaterialId]);

  const selectedPullItem = useMemo(
    () => stockMatrix.find((it) => it.id === pullMaterialId) || null,
    [stockMatrix, pullMaterialId],
  );

  const unitsAtSelectedLocation = useMemo(() => {
    if (!pullFromLocationId) return pullAvailableUnits;
    const exact = pullAvailableUnits.filter((u) => u.location_id === pullFromLocationId);
    return exact;
  }, [pullAvailableUnits, pullFromLocationId]);

  const pullQtyCeil = Math.max(1, Math.ceil(parseFloat(pullQty) || 1));

  const autoFifoUnits = useMemo(
    () => unitsAtSelectedLocation.slice(0, pullQtyCeil),
    [unitsAtSelectedLocation, pullQtyCeil],
  );

  const handleConfirmPull = async (e: Event) => {
    e.preventDefault();
    if (!pullOrder || pullBusy) return;
    if (!pullMaterialId) {
      setPullError("Select an in-stock catalog item to pull from.");
      return;
    }
    if (!pullFromLocationId) {
      setPullError("Select a source warehouse or van location.");
      return;
    }
    if (pullMode === "transfer_to_van" && !pullTargetVanId) {
      setPullError("Select a destination technician van.");
      return;
    }
    const qtyNum = parseFloat(pullQty) || 0;
    if (qtyNum <= 0) {
      setPullError("Quantity must be greater than 0.");
      return;
    }
    if (pullManualPickerOpen && unitsAtSelectedLocation.length > 0 && pullSelectedUnitIds.length === 0) {
      setPullError("Select at least one P-xxxx unit or switch back to FIFO auto-pick.");
      return;
    }
    setPullBusy(true);
    setPullError(null);
    setPullConflictStale(false);
    try {
      const explicitIds =
        pullManualPickerOpen && pullSelectedUnitIds.length > 0
          ? pullSelectedUnitIds
          : autoFifoUnits.length > 0
            ? autoFifoUnits.map((u) => u.id)
            : undefined;
      const res = await api<{
        ok: boolean;
        box?: { id: string; identifier: string; title?: string } | null;
        packed_units?: PartUnit[];
      }>("POST", `/api/parts-orders/${pullOrder.id}/pull-from-stock`, {
        material_id: pullMaterialId,
        source_location_id: pullFromLocationId,
        mode: pullMode,
        target_location_id: pullMode === "transfer_to_van" ? pullTargetVanId : undefined,
        quantity: explicitIds && pullManualPickerOpen ? explicitIds.length : qtyNum,
        unit_ids: explicitIds,
        update_ticket_status_id: pullUpdateTicketStatus || undefined,
      });

      const normalizedPacked: PartUnit[] = (res.packed_units || []).map((u) => ({
        ...u,
        material_name: u.material_name || selectedPullItem?.name || pullOrder.part_name,
        part_number: u.part_number || selectedPullItem?.part_number || pullOrder.part_number || "",
        box_identifier: u.box_identifier || res.box?.identifier || "",
        job_identifier: u.job_identifier || pullOrder.job_identifier || "",
        customer_name: u.customer_name || pullOrder.customer_name || "",
      }));

      setPullResult({
        box: res.box || null,
        packedUnits: normalizedPacked,
        qty: explicitIds && pullManualPickerOpen ? explicitIds.length : qtyNum,
        partName: pullOrder.part_name,
        jobIdentifier: pullOrder.job_identifier || "ticket",
        mode: pullMode,
      });
      setBanner(
        pullMode === "transfer_to_van"
          ? `Transferred ${qtyNum}× ${pullOrder.part_name} to technician van${res.box?.identifier ? ` (${res.box.identifier})` : ""}.`
          : `Reserved ${qtyNum}× ${pullOrder.part_name} from stock for ${pullOrder.job_identifier || "ticket"}${res.box?.identifier ? ` in ${res.box.identifier}` : ""}.`,
      );
      await Promise.all([loadOrders(statusFilter, watchdogFilter), refresh()]);
    } catch (err) {
      const msg = (err as Error).message || "Could not pull part from stock";
      const isConflict =
        (err instanceof ApiError && (err.status === 409 || err.code === "UNIT_UNAVAILABLE")) ||
        /no longer available|already packed|already fulfilled|conflict/i.test(msg);
      if (isConflict) {
        setPullConflictStale(true);
      }
      setPullError(msg);
      setError(msg);
    } finally {
      setPullBusy(false);
    }
  };

  // ── Shared Supplier Invoice Upload & AI Parse helper ──
  const parseSupplierInvoiceFile = async (
    file: File,
    targetPartNumber: string,
    onResult: (info: {
      vendor?: string;
      invoiceNumber?: string;
      unitCost?: string;
      attachmentId?: string | null;
      notice: string;
    }) => void,
    onFail: (msg: string) => void,
  ) => {
    if (isOffline || !navigator.onLine) {
      onFail("You're offline. Invoice AI extraction requires a connection — enter invoice details manually or skip for now.");
      return;
    }
    try {
      const form = new FormData();
      form.append("file", file);
      const headers: Record<string, string> = { "X-Requested-With": "Rikin" };
      const token = getAuthToken();
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const res = await fetch("/api/ai/parse-invoice", {
        method: "POST",
        headers,
        body: form,
        credentials: "include",
      });
      const data = (await res.json().catch(() => ({}))) as ParsedInvoiceResponse;
      if (!res.ok) {
        onFail(
          data.error ||
            "AI invoice parsing is unavailable right now — review and enter vendor/invoice # manually below.",
        );
        return;
      }
      const parsed = data.parsed || {};
      const lines = parsed.items || parsed.lines || [];
      const matchedLine =
        lines.find(
          (l) =>
            targetPartNumber &&
            l.part_number &&
            l.part_number.toLowerCase() === targetPartNumber.toLowerCase(),
        ) || lines[0];
      onResult({
        vendor: parsed.vendor_name || parsed.distributor_name || "",
        invoiceNumber: parsed.invoice_number || "",
        unitCost:
          canViewPartCost && matchedLine?.unit_cost != null && Number.isFinite(Number(matchedLine.unit_cost))
            ? String(Number(matchedLine.unit_cost))
            : "",
        attachmentId: data.attachment_id ?? null,
        notice: "Invoice parsed — review and confirm the extracted fields before saving.",
      });
    } catch {
      onFail("Could not reach AI invoice parser — please enter the invoice details manually.");
    }
  };

  // ── Mark Ordered modal handlers ──
  const openOrderedModal = (order: PartsOrder) => {
    setOrderedTarget(order);
    setOrderedMode("manual");
    setOrderedMaterialId(order.material_id || "");
    setOrderedMpn(order.part_number || "");
    setOrderedSupersededMpn(order.superseded_part_number || "");
    setOrderedEta(order.eta_date || "");
    setOrderedTracking(order.tracking_number || "");
    setOrderedVendor(order.vendor_name || order.supplier || "");
    setOrderedInvoiceNo(order.po_invoice_number || "");
    setOrderedUnitCost(canViewPartCost && order.unit_cost != null ? String(order.unit_cost) : "");
    setOrderedAttachmentId(order.invoice_attachment_id || null);
    setOrderedNotes(order.notes || "");
    setOrderedParseNotice(null);
    setOrderedError(null);
  };

  const handleConfirmOrdered = async (e: Event) => {
    e.preventDefault();
    if (!orderedTarget || orderedBusy) return;
    if (orderedMode !== "skip" && !orderedVendor.trim()) {
      setOrderedError("Enter a supplier / vendor name or choose Skip for now.");
      return;
    }
    setOrderedBusy(true);
    setOrderedError(null);
    try {
      const payload: Record<string, unknown> = {
        material_id: orderedMaterialId || undefined,
        mpn: orderedMpn.trim() || undefined,
        superseded_part_number: orderedSupersededMpn.trim() || undefined,
        expected_eta: orderedEta.trim() || undefined,
        tracking_number: orderedTracking.trim() || undefined,
        vendor_name: orderedVendor.trim() || undefined,
        supplier: orderedVendor.trim() || undefined,
        notes: orderedNotes.trim() || undefined,
        skip_invoice: orderedMode === "skip",
      };
      if (orderedMode !== "skip") {
        payload.po_invoice_number = orderedInvoiceNo.trim() || undefined;
        payload.attachment_id = orderedAttachmentId || undefined;
        payload.invoice_attachment_id = orderedAttachmentId || undefined;
        // Safeguard 1: strictly omit unit_cost when user lacks wholesale cost permission
        if (canViewPartCost && orderedUnitCost.trim() !== "") {
          const parsedCost = parseFloat(orderedUnitCost);
          if (Number.isFinite(parsedCost) && parsedCost >= 0) {
            payload.unit_cost = parsedCost;
          }
        }
      }
      const res = await api<{
        ok?: boolean;
        in_transit_units?: Array<{ unit_code?: string }>;
      }>("POST", `/api/parts-orders/${orderedTarget.id}/mark-ordered`, payload);
      const transitCount = res.in_transit_units?.length || 0;
      setOrderedTarget(null);
      setBanner(
        orderedMode === "skip"
          ? `Marked ${orderedTarget.part_name} as Ordered (Invoice Pending)${transitCount > 0 ? ` · ${transitCount} In Transit unit${transitCount === 1 ? "" : "s"} created` : ""}.`
          : `Marked ${orderedTarget.part_name} as Ordered${transitCount > 0 ? ` · ${transitCount} In Transit unit${transitCount === 1 ? "" : "s"} created` : ""}.`,
      );
      await loadOrders(statusFilter, watchdogFilter);
    } catch (err) {
      const msg = (err as Error).message || "Could not mark part ordered";
      setOrderedError(msg);
      setError(msg);
    } finally {
      setOrderedBusy(false);
    }
  };

  // ── Mark Received modal handlers ──
  const openReceiveModal = (order: PartsOrder) => {
    const hasInvoice = Boolean((order.po_invoice_number || "").trim() && !order.invoice_pending);
    setReceiveTarget(order);
    setReceiveEditingInvoice(!hasInvoice);
    setReceiveVendor(order.vendor_name || order.supplier || "");
    setReceiveInvoiceNo(order.po_invoice_number || "");
    setReceiveUnitCost(canViewPartCost && order.unit_cost != null ? String(order.unit_cost) : "");
    setReceiveAttachmentId(order.invoice_attachment_id || null);
    setReceiveParseNotice(null);
    setReceiveSkuMode("link");
    setReceiveSkuSearch(order.part_number || order.part_name || "");
    setReceiveMaterialId(order.material_id || "");
    setReceiveNewSku({
      name: order.part_name || "",
      part_number: order.part_number || "",
      sku: order.part_number || "",
      retail_price: order.retail_price != null ? String(order.retail_price) : "",
      unit_cost: canViewPartCost && order.unit_cost != null ? String(order.unit_cost) : "",
      unit: "ea",
    });
    setReceiveQty(String(order.quantity || 1));
    setReceiveDestination("reserve_for_ticket");
    const assignedVan =
      vans.find((v) => v.technician_id && order.technician_id && v.technician_id === order.technician_id)?.id ||
      vans[0]?.id ||
      "";
    setReceiveVanId(assignedVan);
    const openStatus = ticketStatuses.find((s) => s.is_active && s.system_effect === "open")?.id || "";
    setReceiveTicketStatusId(openStatus);
    setReceiveError(null);
  };

  const receiveSkuCandidates = useMemo(() => {
    const q = receiveSkuSearch.trim().toLowerCase();
    if (!q) return materials.slice(0, 25);
    return materials
      .filter(
        (m) =>
          m.name.toLowerCase().includes(q) ||
          (m.part_number || "").toLowerCase().includes(q) ||
          (m.sku || "").toLowerCase().includes(q),
      )
      .slice(0, 25);
  }, [materials, receiveSkuSearch]);

  const handleConfirmReceive = async (e: Event) => {
    e.preventDefault();
    if (!receiveTarget || receiveBusy) return;
    const recQty = parseFloat(receiveQty) || 0;
    if (recQty <= 0 || recQty > receiveTarget.quantity) {
      setReceiveError(`Received quantity must be between 0.1 and ${receiveTarget.quantity}.`);
      return;
    }
    if (receiveDestination === "direct_to_van" && !receiveVanId) {
      setReceiveError("Select a destination technician van.");
      return;
    }
    if (!receiveTarget.material_id && receiveSkuMode === "create" && !receiveNewSku.name.trim()) {
      setReceiveError("Enter a catalog name for the new item.");
      return;
    }

    setReceiveBusy(true);
    setReceiveError(null);
    try {
      const payload: Record<string, unknown> = {
        received_qty: recQty,
        destination_type: receiveDestination,
        destination_location_id:
          receiveDestination === "direct_to_van" ? receiveVanId : warehouse?.id || undefined,
        vendor_name: receiveVendor.trim() || undefined,
        po_invoice_number: receiveInvoiceNo.trim() || undefined,
        invoice_attachment_id: receiveAttachmentId || undefined,
        update_ticket_status_id: receiveTicketStatusId || undefined,
      };
      if (canViewPartCost && receiveUnitCost.trim() !== "") {
        payload.unit_cost = parseFloat(receiveUnitCost);
      }
      if (!receiveTarget.material_id) {
        if (receiveSkuMode === "link" && receiveMaterialId) {
          payload.material_id = receiveMaterialId;
        } else if (receiveSkuMode === "create") {
          payload.create_catalog_item = {
            name: receiveNewSku.name.trim(),
            part_number: receiveNewSku.part_number.trim() || undefined,
            sku: receiveNewSku.sku.trim() || undefined,
            unit: receiveNewSku.unit.trim() || "ea",
            retail_price: receiveNewSku.retail_price.trim() !== "" ? parseFloat(receiveNewSku.retail_price) : 0,
            ...(canViewPartCost && receiveNewSku.unit_cost.trim() !== ""
              ? { unit_cost: parseFloat(receiveNewSku.unit_cost) }
              : {}),
          };
        }
      }
      const res = await api<{
        ok: boolean;
        backorder_created?: { quantity: number } | null;
        minted_units?: Array<{ unit_code: string }>;
        bigcapital_bill?: { status?: string; error?: string } | null;
      }>("POST", `/api/parts-orders/${receiveTarget.id}/mark-received`, payload);

      const parts: string[] = [`Received ${recQty}× ${receiveTarget.part_name}.`];
      if (res.backorder_created) {
        parts.push(`Backorder created for remaining ${res.backorder_created.quantity}.`);
      }
      if (res.minted_units && res.minted_units.length > 0) {
        parts.push(`Minted ${res.minted_units.map((u) => u.unit_code).join(", ")}.`);
      }
      setReceiveTarget(null);
      setBanner(parts.join(" "));
      await Promise.all([loadOrders(statusFilter), refresh()]);
    } catch (err) {
      const msg = (err as Error).message || "Could not receive part";
      setReceiveError(msg);
      setError(msg);
    } finally {
      setReceiveBusy(false);
    }
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleBundleIntoPo = () => {
    const picked = orders.filter((o) => selectedIds.includes(o.id) && o.status === "requested");
    if (picked.length === 0) return;
    const firstVendor = picked.find((p) => (p.vendor_name || p.supplier || "").trim())?.supplier?.trim() || "";
    const warehouseId = warehouse?.id || "";
    setPoPrefill({
      vendor_name: firstVendor,
      destination_location_id: warehouseId,
      notes: `Bundled from Parts Queue (${picked.map((p) => p.job_identifier || "JOB").join(", ")})`,
      items: picked.map((p) => {
        const mat = p.material_id ? materials.find((m) => m.id === p.material_id) : undefined;
        return {
          material_id: p.material_id || "",
          parts_order_id: p.id,
          part_name: p.part_name,
          part_number: p.part_number || mat?.part_number || mat?.sku || "",
          qty_ordered: String(p.quantity || 1),
          unit_cost: canViewPartCost && mat?.unit_cost != null ? Number(mat.unit_cost).toFixed(2) : "0",
          job_identifier: p.job_identifier,
        };
      }),
    });
    setSelectedIds([]);
    setActiveTab("purchase-orders");
  };

  const pendingDispatchAlerts = orders.filter(
    (o) => (o.status === "received" || o.status === "fulfilled_from_stock") && o.dispatch_notified === 1,
  );
  const openCount = orders.filter(
    (o) => o.status === "requested" || o.status === "ordered" || o.status === "partially_received",
  ).length;
  const selectableSelectedCount = orders.filter((o) => selectedIds.includes(o.id) && o.status === "requested").length;

  return (
    <div class="page">
      <div class="page-header no-print">
        <div>
          <h1>Parts Queue &amp; Purchasing</h1>
          <p class="text-muted">
            Pull parts from existing stock, order with supplier invoices, receive partial backorders, and route directly to tickets, vans, or warehouse.
          </p>
        </div>
        <div class="page-header-right">
          <button type="button" class="btn" onClick={() => navigate("/materials")}>
            <Package size={15} /> Multi-Location Stock
          </button>
          {activeTab === "requests" && (
            <button
              type="button"
              class="btn btn-primary"
              onClick={() => {
                setNewError(null);
                setShowNew(true);
              }}
            >
              <Plus size={15} /> Request Part
            </button>
          )}
        </div>
      </div>

      <nav class="settings-tabs no-print" aria-label="Parts and purchasing sections">
        <button
          type="button"
          class={`settings-tab-btn${activeTab === "requests" ? " active" : ""}`}
          aria-current={activeTab === "requests" ? "page" : undefined}
          onClick={() => setActiveTab("requests")}
        >
          <ClipboardList size={15} />
          <span>Part Requests</span>
        </button>
        <button
          type="button"
          class={`settings-tab-btn${activeTab === "purchase-orders" ? " active" : ""}`}
          aria-current={activeTab === "purchase-orders" ? "page" : undefined}
          onClick={() => setActiveTab("purchase-orders")}
        >
          <FileSpreadsheet size={15} />
          <span>Vendor Purchase Orders</span>
        </button>
      </nav>

      {pendingDispatchAlerts.length > 0 && (
        <div class="dispatch-alert-box no-print" role="status">
          <div class="dispatch-alert-head">
            <BellRing size={17} />
            <strong>
              {pendingDispatchAlerts.length} received {pendingDispatchAlerts.length === 1 ? "part is" : "parts are"} ready for return-visit scheduling
            </strong>
          </div>
          <div class="dispatch-alert-list">
            {pendingDispatchAlerts.map((o) => (
              <div key={o.id} class="dispatch-alert-row">
                <div>
                  <span class="identifier">{o.job_identifier}</span>{" "}
                  <strong>{o.customer_name || "Customer"}</strong> — {o.quantity}× {o.part_name}
                  {o.destination_location_name ? ` (${o.destination_location_name})` : ""}
                </div>
                <div class="action-btns">
                  <button type="button" class="btn btn-sm btn-primary" onClick={() => navigate("/dispatch")}>
                    Schedule Return Visit
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={busyId === o.id}
                    onClick={() => void handleUpdateOrder(o, { acknowledge_dispatch: true })}
                  >
                    Dismiss Alert
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeTab === "purchase-orders" ? (
        <PurchaseOrdersPanel
          locations={locations}
          materials={materials}
          prefill={poPrefill}
          onClearPrefill={() => setPoPrefill(null)}
          onAfterStockChange={async () => {
            await Promise.all([loadOrders(statusFilter), refresh()]);
          }}
        />
      ) : (
        <>
          {banner && (
            <div class="settings-saved-banner" role="status">
              <CheckCircle2 size={16} />
              <span>{banner}</span>
            </div>
          )}

          <div class="suite-toolbar flex-wrap gap-2">
            <div class="suite-filter-tabs flex-wrap" role="tablist">
              {STATUS_FILTERS.map((f) => (
                <button
                  key={f.value || "all"}
                  type="button"
                  role="tab"
                  aria-selected={watchdogFilter === "" && statusFilter === f.value}
                  class={`suite-tab${watchdogFilter === "" && statusFilter === f.value ? " active" : ""}`}
                  onClick={() => {
                    setWatchdogFilter("");
                    setStatusFilter(f.value);
                  }}
                >
                  {f.label}
                </button>
              ))}
              <button
                type="button"
                role="tab"
                aria-selected={watchdogFilter === "overdue_in_transit"}
                class={`suite-tab inline-flex items-center gap-1.5 tabular-nums${
                  watchdogFilter === "overdue_in_transit"
                    ? " active"
                    : watchdogs.overdue_in_transit_count > 0
                      ? " border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-200"
                      : ""
                }`}
                onClick={() => {
                  setWatchdogFilter((prev) => (prev === "overdue_in_transit" ? "" : "overdue_in_transit"));
                }}
              >
                <Clock size={13} />
                <span>Overdue In Transit ({watchdogs.overdue_in_transit_count})</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={watchdogFilter === "ready_unscheduled"}
                class={`suite-tab inline-flex items-center gap-1.5 tabular-nums${
                  watchdogFilter === "ready_unscheduled"
                    ? " active"
                    : watchdogs.ready_unscheduled_count > 0
                      ? " border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-200"
                      : ""
                }`}
                onClick={() => {
                  setWatchdogFilter((prev) => (prev === "ready_unscheduled" ? "" : "ready_unscheduled"));
                }}
              >
                <CalendarClock size={13} />
                <span>Ready, Unscheduled ({watchdogs.ready_unscheduled_count})</span>
              </button>
            </div>
            <div class="action-btns">
              {selectableSelectedCount > 0 && (
                <button type="button" class="btn btn-sm btn-primary" onClick={handleBundleIntoPo}>
                  <FileSpreadsheet size={14} /> Create PO ({selectableSelectedCount})
                </button>
              )}
              <div class="text-muted tabular-nums">
                {openCount} active {openCount === 1 ? "order" : "orders"}
              </div>
            </div>
          </div>

          {loading ? (
            <div class="loading-text">Loading parts order queue...</div>
          ) : orders.length === 0 ? (
            <div class="empty-state">
              <p>No parts orders match this filter.</p>
              <button type="button" class="btn btn-primary" onClick={() => setShowNew(true)}>
                <Plus size={15} /> Log Part Request
              </button>
            </div>
          ) : (
            <>
              <div class="table-scroll desktop-only-table">
                <table class="table">
                  <thead>
                    <tr>
                      <th style={{ width: 34 }}>PO</th>
                      <th>Part &amp; Equipment</th>
                      <th>Waiting Job</th>
                      <th>Destination</th>
                      <th>Vendor, Invoice &amp; ETA</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orders.map((order) => {
                      const vendorLabel = order.vendor_name || order.supplier || "";
                      const liveStockLabel = order.status === "requested" ? formatLiveStockLabel(order) : null;
                      return (
                        <tr key={order.id} class="table-row">
                          <td>
                            {order.status === "requested" ? (
                              <input
                                type="checkbox"
                                aria-label={`Select ${order.part_name} for purchase order`}
                                checked={selectedIds.includes(order.id)}
                                onChange={() => toggleSelected(order.id)}
                              />
                            ) : null}
                          </td>
                          <td>
                            <div class="text-bold">
                              {order.quantity}× {order.part_name}
                              {order.urgency === "urgent" || order.urgency === "high" ? (
                                <span class="text-danger" style={{ fontSize: "11px", marginLeft: "6px", textTransform: "uppercase" }}>
                                  {order.urgency}
                                </span>
                              ) : null}
                              {order.backorder_parent_id && (
                                <span class="badge-chip" style={{ marginLeft: "6px" }}>Backorder</span>
                              )}
                            </div>
                            <div class="text-muted tabular-nums" style={{ fontSize: "12px" }}>
                              {order.part_number ? `OEM ${order.part_number}` : "No OEM #"}
                              {order.superseded_part_number ? ` · Alt ${order.superseded_part_number}` : ""}
                              {order.equipment_model ? ` · Model ${order.equipment_model}` : ""}
                              {order.equipment_serial ? ` · S/N ${order.equipment_serial}` : ""}
                              {order.notes ? ` · ${order.notes}` : ""}
                            </div>
                            {liveStockLabel && (
                              <div class="mt-1 inline-flex items-center gap-1 rounded border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 tabular-nums">
                                <Warehouse size={11} />
                                <span>{liveStockLabel}</span>
                              </div>
                            )}
                          </td>
                          <td>
                            <button
                              type="button"
                              class="link-btn"
                              onClick={() => navigate(`/jobs/${order.job_id}`)}
                            >
                              <span class="identifier">{order.job_identifier || "JOB"}</span>
                              <ExternalLink size={12} />
                            </button>
                            <div class="text-muted" style={{ fontSize: "12px" }}>
                              {order.customer_name || "—"}
                            </div>
                            <div class="flex flex-wrap items-center gap-1 mt-1">
                              {order.job_status && (
                                <StatusBadge status={order.job_status as "parts_pending"} />
                              )}
                              {order.ready_unscheduled && (
                                <span class="inline-flex items-center gap-1 rounded border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/40 px-1.5 py-0.5 text-[10.5px] font-semibold text-emerald-800 dark:text-emerald-200">
                                  <CalendarClock size={10} /> Ready, Unscheduled
                                </span>
                              )}
                            </div>
                          </td>
                          <td>
                            <div>{order.destination_location_name || "Main Warehouse"}</div>
                            {order.technician_name && (
                              <div class="text-muted" style={{ fontSize: "12px" }}>Req by {order.technician_name}</div>
                            )}
                          </td>
                          <td>
                            <div>{vendorLabel || "—"}</div>
                            <div class="text-muted mono-num" style={{ fontSize: "12px" }}>
                              {order.po_invoice_number ? `Inv #${order.po_invoice_number}` : null}
                              {order.invoice_pending === 1 && (
                                <span class="unit-status-warn" style={{ marginLeft: order.po_invoice_number ? "6px" : "0" }}>
                                  Invoice Pending
                                </span>
                              )}
                              {canViewPartCost && order.unit_cost != null && Number(order.unit_cost) > 0 && (
                                <span>{order.po_invoice_number ? " · " : ""}${Number(order.unit_cost).toFixed(2)}/ea</span>
                              )}
                            </div>
                            {(order.eta_date || order.tracking_number) && (
                              <div
                                class={`text-[11.5px] tabular-nums mt-0.5 ${
                                  order.overdue_in_transit
                                    ? "text-red-600 dark:text-red-400 font-semibold"
                                    : "text-muted"
                                }`}
                              >
                                {order.eta_date
                                  ? `${order.overdue_in_transit ? "Overdue ETA " : "ETA "}${order.eta_date}`
                                  : ""}
                                {order.eta_date && order.tracking_number ? " · " : ""}
                                {order.tracking_number ? `Trk ${order.tracking_number}` : ""}
                              </div>
                            )}
                          </td>
                          <td>
                            <span class={`parts-status-tag tone-${order.status}`}>
                              {formatOrderStatusLabel(order)}
                            </span>
                          </td>
                          <td>
                            <div class="action-btns" style={{ flexWrap: "wrap" }}>
                              {order.status === "requested" && (
                                <button
                                  type="button"
                                  class={`btn btn-sm${liveStockLabel ? " border-emerald-500 text-emerald-700 dark:text-emerald-300" : ""}`}
                                  disabled={busyId === order.id}
                                  onClick={() => openPullModal(order)}
                                >
                                  <Warehouse size={13} /> Pull from Stock
                                </button>
                              )}
                              {order.status === "requested" && (
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  disabled={busyId === order.id}
                                  onClick={() => openOrderedModal(order)}
                                >
                                  <ShoppingCart size={13} /> Mark Ordered
                                </button>
                              )}
                              {(order.status === "requested" ||
                                order.status === "ordered" ||
                                order.status === "partially_received") && (
                                <button
                                  type="button"
                                  class="btn btn-sm btn-primary"
                                  disabled={busyId === order.id}
                                  onClick={() => openReceiveModal(order)}
                                >
                                  <Truck size={13} /> Mark Received
                                </button>
                              )}
                              {order.status !== "received" &&
                                order.status !== "fulfilled_from_stock" &&
                                order.status !== "cancelled" && (
                                  <button
                                    type="button"
                                    class="btn btn-sm"
                                    disabled={busyId === order.id}
                                    onClick={() => void handleUpdateOrder(order, { status: "cancelled" })}
                                  >
                                    Cancel
                                  </button>
                                )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div class="mobile-card-list">
                {orders.map((order) => {
                  const liveStockLabel = order.status === "requested" ? formatLiveStockLabel(order) : null;
                  return (
                    <div key={order.id} class="mobile-record-card">
                      <div class="mobile-record-top">
                        <span class="identifier">{order.job_identifier || "JOB"}</span>
                        <span class={`parts-status-tag tone-${order.status}`}>
                          {formatOrderStatusLabel(order)}
                        </span>
                      </div>
                      <div class="mobile-record-title">
                        {order.quantity}× {order.part_name}
                      </div>
                      <div class="mobile-record-meta">
                        {order.customer_name || "Customer"} · {order.destination_location_name || "Main Warehouse"}
                        {order.part_number ? ` · OEM ${order.part_number}` : ""}
                        {order.superseded_part_number ? ` · Alt ${order.superseded_part_number}` : ""}
                        {order.eta_date ? ` · ETA ${order.eta_date}` : ""}
                        {order.invoice_pending === 1 ? " · Invoice Pending" : ""}
                      </div>
                      {liveStockLabel && (
                        <div class="mt-1.5 inline-flex items-center gap-1 rounded border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 tabular-nums">
                          <Warehouse size={11} />
                          <span>{liveStockLabel}</span>
                        </div>
                      )}
                      {order.overdue_in_transit && (
                        <div class="mt-1 text-[11px] font-semibold text-red-600 dark:text-red-400">
                          Overdue In Transit (ETA {order.eta_date})
                        </div>
                      )}
                      {order.ready_unscheduled && (
                        <div class="mt-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                          Parts Ready — Needs Return Visit Scheduling
                        </div>
                      )}
                      <div class="mobile-record-actions" style={{ flexWrap: "wrap" }}>
                        {order.status === "requested" && (
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={busyId === order.id}
                            onClick={() => openPullModal(order)}
                          >
                            <Warehouse size={13} /> Pull Stock
                          </button>
                        )}
                        {order.status === "requested" && (
                          <button
                            type="button"
                            class="btn btn-sm"
                            disabled={busyId === order.id}
                            onClick={() => openOrderedModal(order)}
                          >
                            Mark Ordered
                          </button>
                        )}
                        {(order.status === "requested" ||
                          order.status === "ordered" ||
                          order.status === "partially_received") && (
                          <button
                            type="button"
                            class="btn btn-sm btn-primary"
                            disabled={busyId === order.id}
                            onClick={() => openReceiveModal(order)}
                          >
                            <Truck size={13} /> Received
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}

      {/* New Part Request Portal Modal */}
      <PortalModal
        open={showNew}
        title="Request Out-of-Stock Part"
        subtitle="Adds a part request to the queue without deducting van or warehouse stock."
        onClose={() => setShowNew(false)}
        busy={newBusy}
        error={newError}
        testId="parts-queue-new-modal"
      >
        <form onSubmit={(e) => void handleCreateOrder(e)}>
          <div class="form-grid">
            <div class="form-group full-width">
              <label>Ticket / Job *</label>
              <select
                required
                value={newForm.job_id}
                onChange={(e) => setNewForm({ ...newForm, job_id: (e.target as HTMLSelectElement).value })}
              >
                <option value="">Select job...</option>
                {jobs
                  .filter((j) => j.status !== "cancelled")
                  .map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.identifier} — {j.customer_name || "Customer"} ({j.scheduled_date})
                    </option>
                  ))}
              </select>
            </div>

            <div class="form-group full-width">
              <label>Link Catalog Material (Optional)</label>
              <select
                value={newForm.material_id}
                onChange={(e) => {
                  const mid = (e.target as HTMLSelectElement).value;
                  const mat = materials.find((m) => m.id === mid);
                  setNewForm({
                    ...newForm,
                    material_id: mid,
                    part_name: mat ? mat.name : newForm.part_name,
                    part_number: mat ? mat.part_number || mat.sku || "" : newForm.part_number,
                  });
                }}
              >
                <option value="">Custom / non-stock part</option>
                {materials.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} {m.part_number || m.sku ? `(${m.part_number || m.sku})` : ""} — {m.in_stock} in stock
                  </option>
                ))}
              </select>
            </div>

            <div class="form-group">
              <label>Part Name *</label>
              <input
                type="text"
                required
                placeholder="e.g. Carrier Condenser Fan Motor"
                value={newForm.part_name}
                onInput={(e) => setNewForm({ ...newForm, part_name: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group">
              <label>OEM Part Number</label>
              <input
                type="text"
                placeholder="e.g. HC39GE237"
                value={newForm.part_number}
                onInput={(e) => setNewForm({ ...newForm, part_number: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group">
              <label>Quantity</label>
              <input
                type="number"
                min="0.1"
                step="0.1"
                value={newForm.quantity}
                onInput={(e) => setNewForm({ ...newForm, quantity: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group">
              <label>Urgency</label>
              <select
                value={newForm.urgency}
                onChange={(e) => setNewForm({ ...newForm, urgency: (e.target as HTMLSelectElement).value })}
              >
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
            </div>
            <div class="form-group full-width">
              <label>Supplier</label>
              <input
                type="text"
                placeholder="e.g. Johnstone Supply"
                value={newForm.supplier}
                onInput={(e) => setNewForm({ ...newForm, supplier: (e.target as HTMLInputElement).value })}
              />
            </div>
            <div class="form-group full-width">
              <label>Notes</label>
              <textarea
                rows={2}
                placeholder="Voltage, serial #, urgency..."
                value={newForm.notes}
                onInput={(e) => setNewForm({ ...newForm, notes: (e.target as HTMLTextAreaElement).value })}
              />
            </div>
          </div>

          <label class="checkbox-label" style={{ marginTop: "8px" }}>
            <input
              type="checkbox"
              checked={newForm.set_waiting_parts}
              onChange={(e) => setNewForm({ ...newForm, set_waiting_parts: (e.target as HTMLInputElement).checked })}
            />
            <span>Also set ticket status to <strong>Parts Ordered</strong></span>
          </label>

          <div class="modal-footer" style={{ padding: "14px 0 0", marginTop: "12px" }}>
            <button type="button" class="btn" disabled={newBusy} onClick={() => setShowNew(false)}>
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={newBusy}>
              {newBusy ? "Submitting..." : "Submit Request"}
            </button>
          </div>
        </form>
      </PortalModal>

      {/* Pull from Stock Portal Modal */}
      <PortalModal
        open={Boolean(pullOrder)}
        title={pullResult ? "Pulled from Stock & Packed" : "Pull from Stock"}
        subtitle={
          pullOrder ? `${pullOrder.quantity}× ${pullOrder.part_name} for ${pullOrder.job_identifier || "ticket"}` : undefined
        }
        onClose={() => {
          setPullOrder(null);
          setPullResult(null);
          setPullConflictStale(false);
        }}
        busy={pullBusy}
        error={pullResult ? null : pullError}
        testId="parts-queue-pull-modal"
      >
        {pullOrder && pullResult ? (
          <div class="space-y-4">
            <div class="rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 p-3 text-sm text-emerald-900 dark:text-emerald-100">
              <div class="flex items-center gap-2 font-semibold">
                <CheckCircle2 size={16} />
                <span>
                  {pullResult.mode === "transfer_to_van"
                    ? `Transferred ${pullResult.qty}× ${pullResult.partName} to technician van`
                    : `Reserved ${pullResult.qty}× ${pullResult.partName} for ${pullResult.jobIdentifier}`}
                </span>
              </div>
              {pullResult.box && (
                <div class="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                  <span>
                    Packed into Parts Box <strong class="font-mono">{pullResult.box.identifier}</strong>
                  </span>
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => {
                      const boxCode = pullResult.box?.identifier || "";
                      setPullOrder(null);
                      setPullResult(null);
                      navigate(`/materials?tab=boxes&box=${encodeURIComponent(boxCode)}`);
                    }}
                  >
                    <Box size={12} /> Open {pullResult.box.identifier}
                  </button>
                </div>
              )}
            </div>

            {pullResult.packedUnits.length > 0 && (
              <div class="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3">
                <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <strong class="text-xs uppercase tracking-wider text-slate-600 dark:text-slate-300">
                    Packed Serialized Unit{pullResult.packedUnits.length === 1 ? "" : "s"} ({pullResult.packedUnits.length})
                  </strong>
                  {pullResult.packedUnits.length > 1 && (
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      onClick={() =>
                        setQrModalTarget({
                          kind: "unit_batch",
                          units: pullResult.packedUnits,
                          title: `Pulled Units for ${pullResult.jobIdentifier}`,
                        })
                      }
                    >
                      <Printer size={13} /> Print All QR Stickers ({pullResult.packedUnits.length})
                    </button>
                  )}
                </div>
                <div class="divide-y divide-slate-200 dark:divide-slate-800">
                  {pullResult.packedUnits.map((u) => (
                    <div key={u.id} class="py-2 flex flex-wrap items-center justify-between gap-2">
                      <div class="min-w-0">
                        <span class="font-mono font-semibold text-sm">{u.unit_code}</span>
                        {u.part_number ? <span class="text-xs text-muted font-mono"> · {u.part_number}</span> : null}
                        {u.box_identifier ? <span class="text-xs text-muted font-mono"> · {u.box_identifier}</span> : null}
                      </div>
                      <button
                        type="button"
                        class="btn btn-sm btn-primary"
                        onClick={() => setQrModalTarget({ kind: "unit", unit: u })}
                      >
                        <Printer size={12} /> Print QR Sticker
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div class="modal-footer flex-wrap gap-2" style={{ padding: "10px 0 0" }}>
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => {
                  setPullOrder(null);
                  setPullResult(null);
                }}
              >
                Done
              </button>
            </div>
          </div>
        ) : pullOrder ? (
          <form onSubmit={(e) => void handleConfirmPull(e)}>
            {pullConflictStale && (
              <div class="mb-3 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/50 p-3 text-xs text-amber-900 dark:text-amber-100 flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <AlertTriangle size={15} />
                  <span>
                    One or more selected P-xxxx units were just packed or claimed by another user. Refresh available units to pick the next FIFO stock.
                  </span>
                </div>
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  disabled={pullUnitsLoading}
                  onClick={() => {
                    setPullError(null);
                    setPullConflictStale(false);
                    setPullSelectedUnitIds([]);
                    void loadLiveUnboxedUnits(pullMaterialId);
                    void loadOrders(statusFilter, watchdogFilter);
                  }}
                >
                  <RefreshCw size={12} class={pullUnitsLoading ? "spin" : ""} /> Refresh Available Units
                </button>
              </div>
            )}

            <div class="form-grid">
              <div class="form-group full-width">
                <label>Search Warehouse &amp; Van Stock</label>
                <input
                  type="text"
                  placeholder="Filter by part name, MPN, or SKU..."
                  value={pullSearch}
                  onInput={(e) => setPullSearch((e.target as HTMLInputElement).value)}
                />
              </div>

              <div class="form-group full-width">
                <label>Select In-Stock Catalog Part *</label>
                <select
                  required
                  value={pullMaterialId}
                  onChange={(e) => {
                    const mid = (e.target as HTMLSelectElement).value;
                    setPullMaterialId(mid);
                    setPullSelectedUnitIds([]);
                    setPullConflictStale(false);
                    const item = stockMatrix.find((it) => it.id === mid);
                    if (item) {
                      const availLoc = locations.find((l) => Number(item.by_location?.[l.id] || 0) > 0);
                      if (availLoc) setPullFromLocationId(availLoc.id);
                    }
                    void loadLiveUnboxedUnits(mid);
                  }}
                >
                  <option value="">Choose stocked item...</option>
                  {pullStockCandidates.map((it) => (
                    <option key={it.id} value={it.id}>
                      {it.part_number ? `[${it.part_number}] ` : ""}
                      {it.name} — {it.in_stock} {it.unit} total on hand
                    </option>
                  ))}
                </select>
              </div>

              <div class="form-group">
                <label>Pull From Location *</label>
                <select
                  required
                  value={pullFromLocationId}
                  onChange={(e) => {
                    setPullFromLocationId((e.target as HTMLSelectElement).value);
                    setPullSelectedUnitIds([]);
                  }}
                >
                  <option value="">Select location...</option>
                  {locations.map((loc) => {
                    const unboxedHere = pullAvailableUnits.filter((u) => u.location_id === loc.id).length;
                    const qtyHere =
                      unboxedHere > 0
                        ? unboxedHere
                        : selectedPullItem
                          ? Number(selectedPullItem.by_location?.[loc.id] || 0)
                          : 0;
                    return (
                      <option key={loc.id} value={loc.id}>
                        {loc.name} ({qtyHere} avail)
                      </option>
                    );
                  })}
                </select>
              </div>

              <div class="form-group">
                <label>Quantity *</label>
                <input
                  type="number"
                  min="0.1"
                  step="0.1"
                  required
                  value={pullQty}
                  onInput={(e) => setPullQty((e.target as HTMLInputElement).value)}
                />
              </div>

              {/* Serialized P-xxxx FIFO Auto-Pick + Optional Manual Picker */}
              <div class="form-group full-width">
                <div class="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 p-3">
                  <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                    <div class="text-xs font-semibold text-slate-700 dark:text-slate-200">
                      Serialized Unit Selection (FIFO Auto-Pick)
                    </div>
                    <div class="flex items-center gap-1.5">
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={pullUnitsLoading || !pullMaterialId}
                        onClick={() => void loadLiveUnboxedUnits(pullMaterialId)}
                        title="Refresh available unboxed P-xxxx units"
                      >
                        <RefreshCw size={12} class={pullUnitsLoading ? "spin" : ""} /> Refresh
                      </button>
                      {unitsAtSelectedLocation.length > 0 && (
                        <button
                          type="button"
                          class={`btn btn-sm${pullManualPickerOpen ? " btn-primary" : ""}`}
                          onClick={() => {
                            setPullManualPickerOpen((prev) => {
                              const next = !prev;
                              if (next && pullSelectedUnitIds.length === 0) {
                                setPullSelectedUnitIds(autoFifoUnits.map((u) => u.id));
                              }
                              return next;
                            });
                          }}
                        >
                          {pullManualPickerOpen ? "Use FIFO Auto-Pick" : `Pick Specific Unit (${unitsAtSelectedLocation.length})`}
                        </button>
                      )}
                    </div>
                  </div>

                  {pullUnitsLoading ? (
                    <div class="text-xs text-muted flex items-center gap-1.5">
                      <Loader2 size={12} class="spin" /> Loading available unboxed P-xxxx units...
                    </div>
                  ) : unitsAtSelectedLocation.length === 0 ? (
                    <div class="text-xs text-muted">
                      No unboxed serialized <span class="font-mono">P-xxxx</span> units at this location (bulk catalog quantity will be deducted if available).
                    </div>
                  ) : !pullManualPickerOpen ? (
                    <div class="text-xs text-slate-700 dark:text-slate-200">
                      Auto-selected oldest FIFO unit{autoFifoUnits.length === 1 ? "" : "s"}:{" "}
                      <span class="font-mono font-semibold">
                        {autoFifoUnits.map((u) => u.unit_code).join(", ")}
                      </span>
                      {autoFifoUnits[0]?.location_name ? (
                        <span class="text-muted"> ({autoFifoUnits[0].location_name})</span>
                      ) : null}
                    </div>
                  ) : (
                    <div class="mt-2 max-h-40 overflow-y-auto space-y-1.5">
                      {unitsAtSelectedLocation.map((u) => {
                        const checked = pullSelectedUnitIds.includes(u.id);
                        return (
                          <label
                            key={u.id}
                            class="flex items-center justify-between gap-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs cursor-pointer"
                          >
                            <div class="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => {
                                  setPullSelectedUnitIds((prev) =>
                                    prev.includes(u.id) ? prev.filter((id) => id !== u.id) : [...prev, u.id],
                                  );
                                }}
                              />
                              <span class="font-mono font-semibold">{u.unit_code}</span>
                              <span class="text-muted truncate">
                                {u.location_name || "Main Warehouse"}
                                {u.quantity !== 1 ? ` · Qty ${u.quantity}` : ""}
                              </span>
                            </div>
                            <span class="text-[11px] text-muted tabular-nums shrink-0">
                              {u.received_at ? u.received_at.slice(0, 10) : "FIFO"}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div class="form-group full-width">
                <label>Fulfillment Action</label>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    class={`btn btn-sm${pullMode === "reserve_for_ticket" ? " btn-primary" : ""}`}
                    onClick={() => setPullMode("reserve_for_ticket")}
                  >
                    <CheckCircle2 size={14} /> Reserve in BO-xxxx Box
                  </button>
                  <button
                    type="button"
                    class={`btn btn-sm${pullMode === "transfer_to_van" ? " btn-primary" : ""}`}
                    onClick={() => setPullMode("transfer_to_van")}
                  >
                    <ArrowRightLeft size={14} /> Transfer to Tech Van
                  </button>
                </div>
              </div>

              {pullMode === "transfer_to_van" && (
                <div class="form-group full-width">
                  <label>Destination Tech Van *</label>
                  <select
                    required
                    value={pullTargetVanId}
                    onChange={(e) => setPullTargetVanId((e.target as HTMLSelectElement).value)}
                  >
                    <option value="">Select van...</option>
                    {vans.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name} {v.technician_name ? `(${v.technician_name})` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div class="form-group full-width">
                <label>Update Ticket Status (Optional)</label>
                <select
                  value={pullUpdateTicketStatus}
                  onChange={(e) => setPullUpdateTicketStatus((e.target as HTMLSelectElement).value)}
                >
                  <option value="">Auto-update when all requested parts arrive</option>
                  {ticketStatuses
                    .filter((s) => s.is_active)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                </select>
              </div>
            </div>

            <div class="modal-footer flex-wrap gap-2" style={{ padding: "14px 0 0", marginTop: "12px" }}>
              <button type="button" class="btn" disabled={pullBusy} onClick={() => setPullOrder(null)}>
                Cancel
              </button>
              <button type="submit" class="btn btn-primary" disabled={pullBusy}>
                {pullBusy ? "Packing Stock..." : "Confirm Pull from Stock"}
              </button>
            </div>
          </form>
        ) : null}
      </PortalModal>

      {/* Mark Ordered Portal Modal */}
      <PortalModal
        open={Boolean(orderedTarget)}
        title="Mark Part Ordered"
        subtitle={orderedTarget ? `${orderedTarget.quantity}× ${orderedTarget.part_name}` : undefined}
        onClose={() => setOrderedTarget(null)}
        busy={orderedBusy || orderedParsing}
        error={orderedError}
        testId="parts-queue-ordered-modal"
      >
        {orderedTarget && (
          <form onSubmit={(e) => void handleConfirmOrdered(e)}>
            <div class="form-group" style={{ marginBottom: "12px" }}>
              <label>Invoice Capture Mode</label>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  class={`btn btn-sm${orderedMode === "upload" ? " btn-primary" : ""}`}
                  onClick={() => setOrderedMode("upload")}
                >
                  <FileUp size={13} /> Upload Supplier Invoice
                </button>
                <button
                  type="button"
                  class={`btn btn-sm${orderedMode === "manual" ? " btn-primary" : ""}`}
                  onClick={() => setOrderedMode("manual")}
                >
                  Manual Invoice Entry
                </button>
                <button
                  type="button"
                  class={`btn btn-sm${orderedMode === "skip" ? " btn-primary" : ""}`}
                  onClick={() => setOrderedMode("skip")}
                >
                  Skip for now
                </button>
              </div>
            </div>

            {orderedMode === "upload" && (
              <div class="field-sheet" style={{ marginBottom: "12px" }}>
                <label style={{ fontSize: "12.5px", fontWeight: 600 }}>
                  Upload PDF or Image of Supplier Invoice
                </label>
                <input
                  type="file"
                  accept="image/*,application/pdf"
                  disabled={orderedParsing}
                  onChange={(e) => {
                    const file = (e.target as HTMLInputElement).files?.[0];
                    if (!file) return;
                    setOrderedParsing(true);
                    setOrderedError(null);
                    setOrderedParseNotice(null);
                    void parseSupplierInvoiceFile(
                      file,
                      orderedTarget.part_number,
                      (info) => {
                        if (info.vendor) setOrderedVendor(info.vendor);
                        if (info.invoiceNumber) setOrderedInvoiceNo(info.invoiceNumber);
                        if (info.unitCost && canViewPartCost) setOrderedUnitCost(info.unitCost);
                        if (info.attachmentId) setOrderedAttachmentId(info.attachmentId);
                        setOrderedParseNotice(info.notice);
                        setOrderedParsing(false);
                      },
                      (errMsg) => {
                        setOrderedError(errMsg);
                        setOrderedParsing(false);
                      },
                    );
                  }}
                />
                {orderedParsing && (
                  <div class="text-muted" style={{ fontSize: "12px", display: "flex", alignItems: "center", gap: "6px" }}>
                    <Loader2 size={13} class="spin" /> Parsing supplier invoice...
                  </div>
                )}
                {orderedParseNotice && (
                  <div class="text-success" style={{ fontSize: "12px" }}>{orderedParseNotice}</div>
                )}
              </div>
            )}

            <div class="form-grid">
              <div class="form-group">
                <label>OEM Part Number (MPN)</label>
                <input
                  type="text"
                  placeholder="e.g. ADH73150210"
                  value={orderedMpn}
                  onInput={(e) => setOrderedMpn((e.target as HTMLInputElement).value)}
                />
              </div>

              <div class="form-group">
                <label>Superseded / Alternate MPN (Optional)</label>
                <input
                  type="text"
                  placeholder="e.g. 5304521234"
                  value={orderedSupersededMpn}
                  onInput={(e) => setOrderedSupersededMpn((e.target as HTMLInputElement).value)}
                />
              </div>

              <div class="form-group full-width">
                <label>Link Catalog SKU (Optional)</label>
                <select
                  value={orderedMaterialId}
                  onChange={(e) => {
                    const mid = (e.target as HTMLSelectElement).value;
                    setOrderedMaterialId(mid);
                    const mat = materials.find((m) => m.id === mid);
                    if (mat && !orderedMpn.trim() && (mat.part_number || mat.sku)) {
                      setOrderedMpn(mat.part_number || mat.sku || "");
                    }
                  }}
                >
                  <option value="">Auto-link or create from MPN</option>
                  {materials.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.part_number ? `[${m.part_number}] ` : ""}
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>

              {orderedMode !== "skip" ? (
                <>
                  <div class="form-group">
                    <label>Supplier / Vendor *</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. Johnstone Supply"
                      value={orderedVendor}
                      onInput={(e) => setOrderedVendor((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="form-group">
                    <label>PO / Supplier Invoice #</label>
                    <input
                      type="text"
                      placeholder="e.g. INV-88412"
                      value={orderedInvoiceNo}
                      onInput={(e) => setOrderedInvoiceNo((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  {canViewPartCost && (
                    <div class="form-group">
                      <label>Unit Cost ($)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="0.00"
                        value={orderedUnitCost}
                        onInput={(e) => setOrderedUnitCost((e.target as HTMLInputElement).value)}
                      />
                    </div>
                  )}
                </>
              ) : (
                <div class="form-group full-width">
                  <div class="parts-pending-note">
                    <AlertTriangle size={14} /> Flagged as <strong>Invoice Pending</strong> — you will be prompted to attach or enter the invoice on receipt.
                  </div>
                </div>
              )}

              <div class="form-group">
                <label>Expected ETA</label>
                <input
                  type="date"
                  value={orderedEta}
                  onInput={(e) => setOrderedEta((e.target as HTMLInputElement).value)}
                />
              </div>

              <div class="form-group">
                <label>Tracking #</label>
                <input
                  type="text"
                  placeholder="e.g. 1Z999AA10123456784"
                  value={orderedTracking}
                  onInput={(e) => setOrderedTracking((e.target as HTMLInputElement).value)}
                />
              </div>

              <div class="form-group full-width">
                <label>Notes</label>
                <input
                  type="text"
                  placeholder="Special delivery instructions or vendor notes..."
                  value={orderedNotes}
                  onInput={(e) => setOrderedNotes((e.target as HTMLInputElement).value)}
                />
              </div>
            </div>

            <div class="modal-footer" style={{ padding: "14px 0 0", marginTop: "12px" }}>
              <button type="button" class="btn" disabled={orderedBusy} onClick={() => setOrderedTarget(null)}>
                Cancel
              </button>
              <button type="submit" class="btn btn-primary" disabled={orderedBusy || orderedParsing}>
                {orderedBusy ? "Saving..." : "Confirm Ordered"}
              </button>
            </div>
          </form>
        )}
      </PortalModal>

      {/* Mark Received Portal Modal */}
      <PortalModal
        open={Boolean(receiveTarget)}
        title="Receive Part & Route Stock"
        subtitle={
          receiveTarget
            ? `${receiveTarget.quantity}× ${receiveTarget.part_name} (${receiveTarget.job_identifier || "Ticket"})`
            : undefined
        }
        onClose={() => setReceiveTarget(null)}
        busy={receiveBusy || receiveParsing}
        error={receiveError}
        size="lg"
        testId="parts-queue-receive-modal"
      >
        {receiveTarget && (
          <form onSubmit={(e) => void handleConfirmReceive(e)}>
            {/* 1. Supplier Invoice Section */}
            <div class="field-sheet" style={{ marginBottom: "12px" }}>
              <div class="field-sheet-head">
                <h3 style={{ margin: 0, fontSize: "13.5px" }}>Supplier Invoice</h3>
                {!receiveEditingInvoice && (
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => setReceiveEditingInvoice(true)}
                  >
                    <Edit3 size={12} /> Edit Invoice
                  </button>
                )}
              </div>

              {!receiveEditingInvoice ? (
                <div class="text-muted" style={{ fontSize: "12.5px" }}>
                  <strong>{receiveVendor || "Vendor"}</strong> · Inv #{receiveInvoiceNo || "—"}
                  {canViewPartCost && receiveUnitCost ? ` · $${Number(receiveUnitCost).toFixed(2)}/ea` : ""}
                </div>
              ) : (
                <>
                  <div style={{ marginBottom: "8px" }}>
                    <label style={{ fontSize: "12px", display: "block", marginBottom: "4px" }}>
                      Upload Supplier Invoice PDF/Image (Optional AI Auto-Fill)
                    </label>
                    <input
                      type="file"
                      accept="image/*,application/pdf"
                      disabled={receiveParsing}
                      onChange={(e) => {
                        const file = (e.target as HTMLInputElement).files?.[0];
                        if (!file) return;
                        setReceiveParsing(true);
                        setReceiveError(null);
                        setReceiveParseNotice(null);
                        void parseSupplierInvoiceFile(
                          file,
                          receiveTarget.part_number,
                          (info) => {
                            if (info.vendor) setReceiveVendor(info.vendor);
                            if (info.invoiceNumber) setReceiveInvoiceNo(info.invoiceNumber);
                            if (info.unitCost && canViewPartCost) setReceiveUnitCost(info.unitCost);
                            if (info.attachmentId) setReceiveAttachmentId(info.attachmentId);
                            setReceiveParseNotice(info.notice);
                            setReceiveParsing(false);
                          },
                          (errMsg) => {
                            setReceiveError(errMsg);
                            setReceiveParsing(false);
                          },
                        );
                      }}
                    />
                    {receiveParsing && (
                      <div class="text-muted" style={{ fontSize: "12px", marginTop: "4px" }}>
                        <Loader2 size={12} class="spin" /> Extracting invoice details...
                      </div>
                    )}
                    {receiveParseNotice && (
                      <div class="text-success" style={{ fontSize: "12px", marginTop: "4px" }}>
                        {receiveParseNotice}
                      </div>
                    )}
                  </div>

                  <div class="form-grid">
                    <div class="form-group">
                      <label>Vendor Name</label>
                      <input
                        type="text"
                        placeholder="e.g. Johnstone Supply"
                        value={receiveVendor}
                        onInput={(e) => setReceiveVendor((e.target as HTMLInputElement).value)}
                      />
                    </div>
                    <div class="form-group">
                      <label>Supplier Invoice #</label>
                      <input
                        type="text"
                        placeholder="Required for Bigcapital Bill sync"
                        value={receiveInvoiceNo}
                        onInput={(e) => setReceiveInvoiceNo((e.target as HTMLInputElement).value)}
                      />
                    </div>
                    {canViewPartCost && (
                      <div class="form-group">
                        <label>Unit Cost ($)</label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={receiveUnitCost}
                          onInput={(e) => setReceiveUnitCost((e.target as HTMLInputElement).value)}
                        />
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* 2. Catalog SKU Match or Creation (if unlinked) */}
            {!receiveTarget.material_id && (
              <div class="field-sheet" style={{ marginBottom: "12px" }}>
                <div class="field-sheet-head">
                  <h3 style={{ margin: 0, fontSize: "13.5px" }}>Catalog SKU Match</h3>
                  <div style={{ display: "flex", gap: "6px" }}>
                    <button
                      type="button"
                      class={`btn btn-sm${receiveSkuMode === "link" ? " btn-primary" : ""}`}
                      onClick={() => setReceiveSkuMode("link")}
                    >
                      Link Existing SKU
                    </button>
                    <button
                      type="button"
                      class={`btn btn-sm${receiveSkuMode === "create" ? " btn-primary" : ""}`}
                      onClick={() => setReceiveSkuMode("create")}
                    >
                      Create New Catalog Item
                    </button>
                  </div>
                </div>

                {receiveSkuMode === "link" ? (
                  <div class="form-grid">
                    <div class="form-group full-width">
                      <input
                        type="text"
                        placeholder="Search existing catalog SKU, MPN, or name..."
                        value={receiveSkuSearch}
                        onInput={(e) => setReceiveSkuSearch((e.target as HTMLInputElement).value)}
                      />
                    </div>
                    <div class="form-group full-width">
                      <select
                        value={receiveMaterialId}
                        onChange={(e) => setReceiveMaterialId((e.target as HTMLSelectElement).value)}
                      >
                        <option value="">Leave unlinked (or pick matching SKU)...</option>
                        {receiveSkuCandidates.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.part_number ? `[${m.part_number}] ` : ""}
                            {m.name} {m.sku ? `(${m.sku})` : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                ) : (
                  <div class="form-grid">
                    <div class="form-group">
                      <label>Catalog Name *</label>
                      <input
                        type="text"
                        required
                        value={receiveNewSku.name}
                        onInput={(e) => setReceiveNewSku({ ...receiveNewSku, name: (e.target as HTMLInputElement).value })}
                      />
                    </div>
                    <div class="form-group">
                      <label>OEM Part # / MPN</label>
                      <input
                        type="text"
                        value={receiveNewSku.part_number}
                        onInput={(e) => setReceiveNewSku({ ...receiveNewSku, part_number: (e.target as HTMLInputElement).value })}
                      />
                    </div>
                    <div class="form-group">
                      <label>Retail Price ($)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={receiveNewSku.retail_price}
                        onInput={(e) => setReceiveNewSku({ ...receiveNewSku, retail_price: (e.target as HTMLInputElement).value })}
                      />
                    </div>
                    {canViewPartCost && (
                      <div class="form-group">
                        <label>Unit Cost ($)</label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={receiveNewSku.unit_cost}
                          onInput={(e) => setReceiveNewSku({ ...receiveNewSku, unit_cost: (e.target as HTMLInputElement).value })}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 3. Quantity & Destination Routing */}
            <div class="form-grid">
              <div class="form-group">
                <label>Received Quantity (Ordered: {receiveTarget.quantity}) *</label>
                <input
                  type="number"
                  min="0.1"
                  max={receiveTarget.quantity}
                  step="0.1"
                  required
                  value={receiveQty}
                  onInput={(e) => setReceiveQty((e.target as HTMLInputElement).value)}
                />
                {(parseFloat(receiveQty) || 0) > 0 && (parseFloat(receiveQty) || 0) < receiveTarget.quantity && (
                  <small class="text-danger">
                    Partial receipt: a backorder row for{" "}
                    <strong>{(receiveTarget.quantity - (parseFloat(receiveQty) || 0)).toFixed(2).replace(/\.00$/, "")}</strong>{" "}
                    will stay Ordered.
                  </small>
                )}
              </div>

              <div class="form-group">
                <label>Update Ticket Status</label>
                <select
                  value={receiveTicketStatusId}
                  onChange={(e) => setReceiveTicketStatusId((e.target as HTMLSelectElement).value)}
                >
                  <option value="">Keep current ticket status</option>
                  {ticketStatuses
                    .filter((s) => s.is_active)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                </select>
              </div>

              <div class="form-group full-width">
                <label>Destination *</label>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    class={`btn btn-sm${receiveDestination === "reserve_for_ticket" ? " btn-primary" : ""}`}
                    onClick={() => setReceiveDestination("reserve_for_ticket")}
                  >
                    Reserve for Ticket
                  </button>
                  <button
                    type="button"
                    class={`btn btn-sm${receiveDestination === "direct_to_van" ? " btn-primary" : ""}`}
                    onClick={() => setReceiveDestination("direct_to_van")}
                  >
                    <Truck size={13} /> Direct to Tech Van
                  </button>
                  <button
                    type="button"
                    class={`btn btn-sm${receiveDestination === "main_warehouse" ? " btn-primary" : ""}`}
                    onClick={() => setReceiveDestination("main_warehouse")}
                  >
                    <Warehouse size={13} /> Check Into Main Warehouse
                  </button>
                </div>
              </div>

              {receiveDestination === "direct_to_van" && (
                <div class="form-group full-width">
                  <label>Select Tech Van *</label>
                  <select
                    required
                    value={receiveVanId}
                    onChange={(e) => setReceiveVanId((e.target as HTMLSelectElement).value)}
                  >
                    <option value="">Select van...</option>
                    {vans.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name} {v.technician_name ? `(${v.technician_name})` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div class="modal-footer" style={{ padding: "14px 0 0", marginTop: "12px" }}>
              <button type="button" class="btn" disabled={receiveBusy} onClick={() => setReceiveTarget(null)}>
                Cancel
              </button>
              <button type="submit" class="btn btn-primary" disabled={receiveBusy || receiveParsing}>
                {receiveBusy ? "Receiving..." : "Confirm Received"}
              </button>
            </div>
          </form>
        )}
      </PortalModal>

      {qrModalTarget && (
        <QrLabelModal target={qrModalTarget} onClose={() => setQrModalTarget(null)} />
      )}
    </div>
  );
}
