import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { isOfflineReadUnavailable } from "../offline";
import { OfflineUnavailable } from "./offline-unavailable";
import { useBackLayer } from "../hooks/use-back-layer";
import { BarcodeScannerModal } from "./barcode-scanner-modal";
import { PartsBoxActionModal, PartsBoxesPanel } from "./parts-boxes-panel";
import { QrLabelModal, type QrLabelTarget } from "./qr-label-modal";
import {
  formatUnitStatusLabel,
  PartUnitDetailModal,
  RmaWorkflowModal,
  unitStatusClass,
} from "./part-unit-modals";
import { MatchConfirmSheet } from "./match-confirm-sheet";
import { EntityTagBadges, EntityTagsPicker } from "./entity-tags-picker";
import { DynamicCustomFields } from "./dynamic-custom-fields";
import { TagFilterBar } from "./tag-filter-bar";
import { api } from "../api";
import type {
  EntityTagBadge,
  Material,
  MaterialPricingMode,
  PartsBox,
  PartUnit,
  StockLocation,
  TagMatchMode,
} from "../types";
import {
  AlertTriangle,
  ArrowRightLeft,
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Clock,
  Edit3,
  FileUp,
  Lock,
  PackagePlus,
  Plus,
  QrCode,
  RotateCcw,
  Search,
  Trash2,
  Truck,
  Warehouse,
  X,
} from "lucide-preact";

interface StockMatrixItem {
  id: string;
  part_code: string;
  name: string;
  sku: string;
  part_number: string;
  supplier: string;
  unit: string;
  unit_cost?: number;
  list_price?: number | null;
  retail_price?: number;
  markup_pct?: number | null;
  pricing_mode?: MaterialPricingMode;
  needs_pricing?: boolean;
  in_stock: number;
  reorder_point: number;
  by_location: Record<string, number>;
  low_stock: boolean;
  with_tech_qty: number;
  awaiting_return_qty: number;
  total_units: number;
  in_stock_units: number;
  in_transit_units?: number;
  rma_open_units: number;
  used_units: number;
  custom_fields?: Record<string, unknown>;
  tags?: EntityTagBadge[];
}

const USD_FMT = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function formatUsd(val: number): string {
  return USD_FMT.format(Number.isFinite(val) ? val : 0);
}

type UnitFilterTab = "in_transit" | "on_hand" | "with_tech" | "used" | "rma" | "all";

function formatShortDate(raw?: string): string {
  if (!raw) return "—";
  const d = new Date(raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "2-digit" });
}

export function MaterialList() {
  const {
    materials,
    technicianLookup,
    addMaterial,
    updateMaterial,
    deleteMaterial,
    canAdminDelete,
    hasPermission,
    openAuthModal,
    setError,
    liveDataLoaded,
    navigate,
    refresh,
    refreshTechnicians,
    getCoreFieldMeta,
    getAllowedTags,
    getCustomFields,
  } = useApp();
  const { readOnly } = useConnectivity();
  const canViewCosts = hasPermission("action.view_part_cost");
  const canReceiveMint = hasPermission("action.inventory.receive_mint");
  const canAiImport = hasPermission("tab.ai_import") && canReceiveMint;
  const canViewBoxes = hasPermission("tab.boxes");
  const canViewRmas = hasPermission("tab.rmas");
  const canManageRmas = hasPermission("action.inventory.manage_rmas");
  const canManageVans = hasPermission("action.fleet.manage_vans");
  const canManageWarehouses = hasPermission("action.fleet.manage_warehouses");
  const canAddAnyLocation = canManageVans || canManageWarehouses;

  const initialSearchParams =
    typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
  const initialQueryLocationId = initialSearchParams?.get("location") || null;
  const initialQueryTab = initialSearchParams?.get("tab") || null;
  const initialQueryBox = initialSearchParams?.get("box") || null;

  const [activeView, setActiveView] = useState<"stock" | "boxes" | "rmas">(
    initialQueryTab === "boxes" && canViewBoxes
      ? "boxes"
      : initialQueryTab === "rmas" && canViewRmas
        ? "rmas"
        : initialQueryLocationId && hasPermission("tab.inventory")
          ? "stock"
          : hasPermission("tab.inventory")
            ? "stock"
            : canViewBoxes
              ? "boxes"
              : "rmas",
  );
  const [focusedBoxCode, setFocusedBoxCode] = useState<string | null>(initialQueryBox);
  const [locations, setLocations] = useState<StockLocation[]>([]);
  const [stockItems, setStockItems] = useState<StockMatrixItem[]>([]);
  const [assignedLocId, setAssignedLocId] = useState<string | null>(null);
  const [selectedLocId, setSelectedLocId] = useState<string>(initialQueryLocationId || "all");
  const [searchQuery, setSearchQuery] = useState("");
  const [inventoryTagFilter, setInventoryTagFilter] = useState<string[]>([]);
  const [inventoryTagMatch, setInventoryTagMatch] = useState<TagMatchMode>("any");
  const [matchedUnits, setMatchedUnits] = useState<PartUnit[]>([]);

  // Expandable MPN -> individual P-xxxx units ledger state
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [unitsByMaterial, setUnitsByMaterial] = useState<Record<string, PartUnit[]>>({});
  const [loadingMaterialUnits, setLoadingMaterialUnits] = useState<Record<string, boolean>>({});
  const [unitFilterByMaterial, setUnitFilterByMaterial] = useState<Record<string, UnitFilterTab>>({});

  // Distributor RMA view state
  const [rmaUnits, setRmaUnits] = useState<PartUnit[]>([]);
  const [loadingRmas, setLoadingRmas] = useState(false);

  // Modals
  const [showCreate, setShowCreate] = useState(false);
  const [showScanner, setShowScanner] = useState(false);
  const [showNewLoc, setShowNewLoc] = useState(false);
  const [matchConfirmState, setMatchConfirmState] = useState<{
    mode: "invoice_upload" | "manual" | "scanned_unit";
    presetMaterial?: Material | null;
    scannedUnit?: PartUnit | null;
  } | null>(null);
  const [transferModal, setTransferModal] = useState<{ item: StockMatrixItem } | null>(null);
  const [qrTarget, setQrTarget] = useState<QrLabelTarget | null>(null);
  const [scannedBox, setScannedBox] = useState<PartsBox | null>(null);
  const [detailUnit, setDetailUnit] = useState<PartUnit | null>(null);
  const [rmaModalState, setRmaModalState] = useState<{
    unit: PartUnit;
    action?: "request" | "mark_shipped" | "mark_credited" | "cancel";
  } | null>(null);

  // Sync deep-link query params (?tab=boxes&box=BO-xxxx or ?tab=rmas) on mount, hydration, and navigation
  useEffect(() => {
    const syncFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      const tab = params.get("tab");
      const box = params.get("box");
      if (tab === "boxes" && canViewBoxes) {
        setActiveView("boxes");
        setFocusedBoxCode(box || null);
      } else if (tab === "rmas" && canViewRmas) {
        setActiveView("rmas");
      }
    };
    syncFromUrl();
    window.addEventListener("popstate", syncFromUrl);
    window.addEventListener("rikin:route-change", syncFromUrl);
    return () => {
      window.removeEventListener("popstate", syncFromUrl);
      window.removeEventListener("rikin:route-change", syncFromUrl);
    };
  }, [canViewBoxes, canViewRmas]);

  useBackLayer({
    open: showNewLoc,
    id: "inventory-new-location-modal",
    onClose: () => setShowNewLoc(false),
  });

  useBackLayer({
    open: Boolean(transferModal),
    id: "inventory-transfer-modal",
    onClose: () => setTransferModal(null),
  });

  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({
    part_code: "",
    name: "",
    sku: "",
    part_number: "",
    supplier: "",
    unit: "",
    unit_cost: 0,
    list_price: "",
    retail_price: 0,
    markup_pct: "",
    pricing_mode: "msrp" as MaterialPricingMode,
    in_stock: 0,
    reorder_point: 5,
    custom_fields: {} as Record<string, unknown>,
  });
  const [newForm, setNewForm] = useState({
    name: "",
    sku: "",
    part_number: "",
    supplier: "",
    distributor_invoice_number: "",
    unit: "ea",
    unit_cost: 0,
    list_price: "",
    retail_price: 0,
    markup_pct: "",
    pricing_mode: "msrp" as MaterialPricingMode,
    in_stock: 0,
    reorder_point: 5,
    custom_fields: {} as Record<string, unknown>,
    tag_ids: [] as string[],
  });

  const [locForm, setLocForm] = useState({
    name: "",
    type: "van" as "warehouse" | "van",
    technician_id: "",
    warehouse_id: "",
    address: "",
    notes: "",
  });

  const [transferForm, setTransferForm] = useState({
    from_location_id: "",
    to_location_id: "",
    qty: "1",
  });
  const [transferring, setTransferring] = useState(false);
  const transferInFlightRef = useRef(false);

  const loadStockMatrix = async () => {
    try {
      const res = await api<{
        locations: StockLocation[];
        items: StockMatrixItem[];
        assigned_location_id: string | null;
      }>("GET", "/api/inventory/stock");
      const nextLocations = res.locations || [];
      setLocations(nextLocations);
      setStockItems(res.items || []);
      setAssignedLocId(res.assigned_location_id || null);

      const urlLocId =
        typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("location") : null;
      if (urlLocId && nextLocations.some((l) => l.id === urlLocId)) {
        setSelectedLocId(urlLocId);
        if (hasPermission("tab.inventory")) setActiveView("stock");
      } else if (res.assigned_location_id && selectedLocId === "all") {
        setSelectedLocId(res.assigned_location_id);
      } else if (selectedLocId !== "all" && !nextLocations.some((l) => l.id === selectedLocId)) {
        setSelectedLocId("all");
      }
    } catch {
      // Fallback gracefully if offline
    }
  };

  const loadUnitsForMaterial = async (materialId: string) => {
    setLoadingMaterialUnits((prev) => ({ ...prev, [materialId]: true }));
    try {
      const res = await api<{ units: PartUnit[] }>(
        "GET",
        `/api/part-units?material_id=${encodeURIComponent(materialId)}`,
      );
      setUnitsByMaterial((prev) => ({ ...prev, [materialId]: res.units || [] }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingMaterialUnits((prev) => ({ ...prev, [materialId]: false }));
    }
  };

  const loadRmaUnits = async () => {
    setLoadingRmas(true);
    try {
      const res = await api<{ units: PartUnit[] }>("GET", "/api/part-units?rma_only=1");
      setRmaUnits(res.units || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingRmas(false);
    }
  };

  const refreshExpandedUnits = async (specificMaterialId?: string) => {
    const ids = specificMaterialId
      ? [specificMaterialId]
      : Object.keys(expandedIds).filter((id) => expandedIds[id]);
    await Promise.all(ids.map((id) => loadUnitsForMaterial(id)));
  };

  useEffect(() => {
    if (!readOnly) void loadStockMatrix();
  }, [materials.length, readOnly]);

  useEffect(() => {
    if (!readOnly && activeView === "rmas") {
      void loadRmaUnits();
    }
  }, [activeView, readOnly]);

  // Live P-xxxx / Distributor Invoice search across individual part units
  useEffect(() => {
    const q = searchQuery.trim();
    if (readOnly || q.length < 2) {
      setMatchedUnits([]);
      return;
    }
    const timer = setTimeout(() => {
      void api<{ units: PartUnit[] }>("GET", `/api/part-units?search=${encodeURIComponent(q)}`)
        .then((res) => setMatchedUnits((res.units || []).slice(0, 10)))
        .catch(() => setMatchedUnits([]));
    }, 180);
    return () => clearTimeout(timer);
  }, [searchQuery, readOnly]);

  const toggleExpandMaterial = (materialId: string) => {
    const willExpand = !expandedIds[materialId];
    setExpandedIds((prev) => ({ ...prev, [materialId]: willExpand }));
    if (willExpand && !unitsByMaterial[materialId]) {
      void loadUnitsForMaterial(materialId);
    }
  };

  const startEdit = (m: {
    id: string;
    part_code?: string;
    name: string;
    sku?: string;
    part_number?: string;
    supplier?: string;
    unit: string;
    unit_cost?: number;
    list_price?: number | null;
    retail_price?: number;
    markup_pct?: number | null;
    pricing_mode?: MaterialPricingMode;
    in_stock: number;
    reorder_point?: number;
    custom_fields?: Record<string, unknown>;
  }) => {
    setEditForm({
      part_code: m.part_code || "",
      name: m.name,
      sku: m.sku || "",
      part_number: m.part_number || "",
      supplier: m.supplier || "",
      unit: m.unit,
      unit_cost: Number(m.unit_cost ?? 0),
      list_price: m.list_price != null && m.list_price > 0 ? String(m.list_price) : "",
      retail_price: Number(m.retail_price ?? 0),
      markup_pct: m.markup_pct != null ? String(m.markup_pct) : "",
      pricing_mode: m.pricing_mode || "msrp",
      in_stock: m.in_stock,
      reorder_point: m.reorder_point ?? 5,
      custom_fields: { ...(m.custom_fields || {}) },
    });
    setEditingId(m.id);
  };

  const saveEdit = async (id: string) => {
    const parsedList = editForm.list_price.trim() === "" ? null : parseFloat(editForm.list_price);
    const safeList = parsedList !== null && Number.isFinite(parsedList) && parsedList > 0 ? parsedList : null;
    const effectiveMode: MaterialPricingMode =
      !canViewCosts && editForm.pricing_mode === "custom_markup" ? "custom_price" : editForm.pricing_mode;

    const payload: Record<string, unknown> = {
      custom_fields: editForm.custom_fields,
      in_stock: editForm.in_stock,
      list_price: safeList,
      pricing_mode: effectiveMode,
      retail_price:
        effectiveMode === "msrp" && safeList !== null ? safeList : editForm.retail_price,
    };
    if (mpnMeta.can_edit) payload.part_number = editForm.part_number;
    if (nameMeta.can_edit) payload.name = editForm.name;
    if (supplierMeta.can_edit) payload.supplier = editForm.supplier;
    if (skuMeta.can_edit) payload.sku = editForm.sku;
    if (canViewCosts && costMeta.can_edit) {
      payload.unit_cost = editForm.unit_cost;
      payload.markup_pct =
        effectiveMode === "custom_markup" && editForm.markup_pct.trim() !== ""
          ? parseFloat(editForm.markup_pct)
          : null;
    }
    if (unitMeta.can_edit) payload.unit = editForm.unit;
    if (reorderMeta.can_edit) payload.reorder_point = editForm.reorder_point;
    await updateMaterial(id, payload as Partial<Material>);
    setEditingId(null);
    await loadStockMatrix();
  };

  const handleCreate = async () => {
    if (!newForm.name.trim() && !newForm.part_number.trim()) {
      setError("Manufacturer Part Number or Part Name is required");
      return;
    }
    try {
      const parsedList = newForm.list_price.trim() === "" ? null : parseFloat(newForm.list_price);
      const safeList = parsedList !== null && Number.isFinite(parsedList) && parsedList > 0 ? parsedList : null;
      const effectiveMode: MaterialPricingMode =
        !canViewCosts && newForm.pricing_mode === "custom_markup" ? "custom_price" : newForm.pricing_mode;

      const payload: Record<string, unknown> = {
        distributor_invoice_number: newForm.distributor_invoice_number.trim() || undefined,
        in_stock: newForm.in_stock,
        list_price: safeList,
        pricing_mode: effectiveMode,
        retail_price:
          effectiveMode === "msrp" && safeList !== null ? safeList : newForm.retail_price,
        custom_fields: newForm.custom_fields,
        tag_ids: newForm.tag_ids,
      };
      if (nameMeta.can_edit) payload.name = newForm.name.trim() || newForm.part_number.trim();
      if (mpnMeta.can_edit) payload.part_number = newForm.part_number.trim();
      if (skuMeta.can_edit) payload.sku = newForm.sku.trim();
      if (supplierMeta.can_edit) payload.supplier = newForm.supplier.trim();
      if (unitMeta.can_edit) payload.unit = newForm.unit || "ea";
      if (canViewCosts && costMeta.can_edit) {
        payload.unit_cost = newForm.unit_cost;
        if (effectiveMode === "custom_markup" && newForm.markup_pct.trim() !== "") {
          payload.markup_pct = parseFloat(newForm.markup_pct);
        }
      }
      if (reorderMeta.can_edit) payload.reorder_point = newForm.reorder_point;

      const res = await api<{ ok: boolean; material: Material; minted_units?: PartUnit[] }>(
        "POST",
        "/api/materials",
        payload,
      );
      setNewForm({
        name: "",
        sku: "",
        part_number: "",
        supplier: "",
        distributor_invoice_number: "",
        unit: "ea",
        unit_cost: 0,
        list_price: "",
        retail_price: 0,
        markup_pct: "",
        pricing_mode: "msrp",
        in_stock: 0,
        reorder_point: 5,
        custom_fields: {},
        tag_ids: [],
      });
      setShowCreate(false);
      await Promise.all([loadStockMatrix(), refresh()]);
      if (res.minted_units && res.minted_units.length > 0 && res.material?.id) {
        setExpandedIds((prev) => ({ ...prev, [res.material.id]: true }));
        setUnitsByMaterial((prev) => ({ ...prev, [res.material.id]: res.minted_units! }));
      }
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleCreateLocation = async (e: Event) => {
    e.preventDefault();
    if (!locForm.name.trim()) return;
    try {
      await api("POST", "/api/inventory/locations", {
        name: locForm.name.trim(),
        type: locForm.type,
        technician_id: locForm.type === "van" ? locForm.technician_id || null : null,
        warehouse_id: locForm.type === "van" ? locForm.warehouse_id || null : null,
        address: locForm.type === "warehouse" ? locForm.address.trim() : undefined,
        notes: locForm.notes.trim() || undefined,
      });
      setLocForm({ name: "", type: "van", technician_id: "", warehouse_id: "", address: "", notes: "" });
      setShowNewLoc(false);
      await Promise.all([loadStockMatrix(), refreshTechnicians()]);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleLocationQtyUpdate = async (materialId: string, locationId: string, quantity: number) => {
    try {
      await api("PUT", "/api/inventory/stock", {
        material_id: materialId,
        location_id: locationId,
        quantity: Math.max(0, quantity),
      });
      await Promise.all([loadStockMatrix(), refresh()]);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleTransfer = async (e: Event) => {
    e.preventDefault();
    if (transferInFlightRef.current) return;
    if (!transferModal || !transferForm.from_location_id || !transferForm.to_location_id) return;
    if (transferForm.from_location_id === transferForm.to_location_id) {
      setError("Choose two different stock locations to transfer between.");
      return;
    }
    transferInFlightRef.current = true;
    setTransferring(true);
    try {
      await api("PUT", "/api/inventory/stock", {
        material_id: transferModal.item.id,
        location_id: transferForm.from_location_id,
        quantity: 0,
        transfer_to_location_id: transferForm.to_location_id,
        transfer_qty: parseFloat(transferForm.qty) || 1,
      });
      setTransferModal(null);
      await Promise.all([loadStockMatrix(), refresh()]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      transferInFlightRef.current = false;
      setTransferring(false);
    }
  };

  if (isOfflineReadUnavailable(liveDataLoaded, readOnly)) {
    return (
      <div class="page">
        <div class="page-header">
          <h1>Inventory &amp; Serialized Parts</h1>
        </div>
        <OfflineUnavailable
          title="Inventory"
          description="Inventory records stay off-device. Open Schedule to view saved visits and job packets."
        />
      </div>
    );
  }

  const allItems: StockMatrixItem[] =
    stockItems.length > 0
      ? stockItems
      : materials.map((m) => ({
          id: m.id,
          part_code: m.part_code || "",
          name: m.name,
          sku: m.sku || "",
          part_number: m.part_number || "",
          supplier: m.supplier || "",
          unit: m.unit,
          unit_cost: m.unit_cost,
          list_price: m.list_price ?? null,
          retail_price: m.retail_price,
          markup_pct: m.markup_pct,
          pricing_mode: m.pricing_mode || "msrp",
          needs_pricing: m.needs_pricing,
          in_stock: m.in_stock,
          reorder_point: m.reorder_point ?? 5,
          by_location: {},
          low_stock: m.in_stock <= (m.reorder_point ?? 5),
          with_tech_qty: m.with_tech_qty ?? 0,
          awaiting_return_qty: m.awaiting_return_qty ?? 0,
          total_units: m.total_units ?? 0,
          in_stock_units: m.in_stock_units ?? 0,
          rma_open_units: m.rma_open_units ?? 0,
          used_units: m.used_units ?? 0,
          custom_fields: m.custom_fields || {},
          tags: m.tags || [],
        }));

  const mpnMeta = getCoreFieldMeta("inventory", "part_number");
  const nameMeta = getCoreFieldMeta("inventory", "name");
  const supplierMeta = getCoreFieldMeta("inventory", "supplier");
  const skuMeta = getCoreFieldMeta("inventory", "sku");
  const costMeta = getCoreFieldMeta("inventory", "unit_cost");
  const unitMeta = getCoreFieldMeta("inventory", "unit");
  const reorderMeta = getCoreFieldMeta("inventory", "reorder_point");
  const allowedInventoryTags = getAllowedTags("inventory");
  const inventoryCustomFieldDefs = getCustomFields("inventory");

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const matchedMaterialIdsFromUnits = new Set(matchedUnits.map((u) => u.material_id));
  const queryFiltered = normalizedQuery
    ? allItems.filter(
        (m) =>
          m.part_number.toLowerCase().includes(normalizedQuery) ||
          m.name.toLowerCase().includes(normalizedQuery) ||
          m.supplier.toLowerCase().includes(normalizedQuery) ||
          m.sku.toLowerCase().includes(normalizedQuery) ||
          matchedMaterialIdsFromUnits.has(m.id),
      )
    : allItems;
  const displayItems =
    inventoryTagFilter.length > 0
      ? queryFiltered.filter((m) => {
          const itemTagIds = new Set((m.tags || []).map((t) => t.id));
          return inventoryTagMatch === "all"
            ? inventoryTagFilter.every((id) => itemTagIds.has(id))
            : inventoryTagFilter.some((id) => itemTagIds.has(id));
        })
      : queryFiltered;

  const visibleLocations = assignedLocId
    ? locations.filter((l) => l.id === assignedLocId)
    : selectedLocId === "all"
      ? locations
      : locations.filter((l) => l.id === selectedLocId);

  const lowStockCount = allItems.filter((i) => i.low_stock).length;
  const totalWithTechUnconfirmed = allItems.reduce((acc, i) => acc + Number(i.with_tech_qty || 0), 0);
  const totalOpenRmas = allItems.reduce((acc, i) => acc + Number(i.rma_open_units || 0), 0);

  const filterUnitsForTab = (units: PartUnit[], tab: UnitFilterTab): PartUnit[] => {
    switch (tab) {
      case "in_transit":
        return units.filter((u) => u.status === "in_transit");
      case "on_hand":
        return units.filter((u) => u.status === "in_stock");
      case "with_tech":
        return units.filter((u) => u.status === "with_tech" || u.status === "awaiting_return");
      case "used":
        return units.filter((u) => u.status === "used");
      case "rma":
        return units.filter((u) => u.status.startsWith("rma_"));
      default:
        return units;
    }
  };

  const openRmaPendingCredit = rmaUnits
    .filter((u) => u.status === "rma_pending" || u.status === "rma_returned")
    .reduce((sum, u) => sum + Number(u.unit_cost || 0) * Number(u.quantity || 1), 0);
  const totalRmaCredited = rmaUnits
    .filter((u) => u.status === "rma_credited")
    .reduce((sum, u) => sum + Number(u.rma_credit_amount || 0), 0);

  const colSpanTotal = (canViewCosts ? 8 : 7) + Math.min(4, visibleLocations.length);

  return (
    <div class="page">
      <div class="page-header inv-page-header">
        <div class="inv-header-copy">
          <h1>Inventory &amp; Serialized Parts</h1>
          <p class="text-muted">
            Cataloged by actual Manufacturer Part Number (MPN) with expandable <span class="mono-num">P-xxxx</span> physical units, distributor invoice provenance, job Parts Boxes (<span class="mono-num">BO-xxxx</span>), and vendor RMAs.
          </p>
        </div>
        <div class="page-header-right inv-header-actions">
          <button type="button" class="btn" onClick={() => navigate("/parts-queue")}>
            <ClipboardList size={15} /> POs &amp; Parts Queue
          </button>
          <button type="button" class="btn" disabled={readOnly} onClick={() => setShowScanner(true)}>
            <QrCode size={15} /> Scan Unit / Box
          </button>
          {!assignedLocId && activeView === "stock" && canAddAnyLocation && (
            <button
              type="button"
              class="btn"
              disabled={readOnly}
              onClick={() => {
                setLocForm((prev) => ({
                  ...prev,
                  type: canManageVans ? "van" : "warehouse",
                }));
                setShowNewLoc(true);
              }}
            >
              <Truck size={15} />{" "}
              {canManageVans && canManageWarehouses
                ? "Add Van / Warehouse"
                : canManageVans
                  ? "Add Van"
                  : "Add Warehouse"}
            </button>
          )}
          {canAiImport && (
            <button
              type="button"
              data-tour="ai-invoice-importer-btn"
              class="btn"
              disabled={readOnly}
              onClick={() => setMatchConfirmState({ mode: "invoice_upload" })}
            >
              <FileUp size={15} /> Upload Invoice PDF / Image
            </button>
          )}
          {canReceiveMint && (
            <button
              type="button"
              class="btn btn-primary"
              disabled={readOnly}
              onClick={() => setMatchConfirmState({ mode: "manual", presetMaterial: null })}
            >
              <PackagePlus size={15} /> Receive Units
            </button>
          )}
        </div>
      </div>

      {/* Top View Switcher: Stock Matrix | Parts Boxes | Distributor RMAs */}
      <div class="suite-toolbar" style={{ marginBottom: "12px" }}>
        <div class="suite-filter-tabs" role="tablist">
          {hasPermission("tab.inventory") && (
            <button
              type="button"
              role="tab"
              aria-selected={activeView === "stock"}
              class={`suite-tab${activeView === "stock" ? " active" : ""}`}
              onClick={() => setActiveView("stock")}
            >
              <Warehouse size={13} /> MPN Catalog &amp; Units ({allItems.length})
            </button>
          )}
          {canViewBoxes && (
            <button
              type="button"
              role="tab"
              aria-selected={activeView === "boxes"}
              class={`suite-tab${activeView === "boxes" ? " active" : ""}`}
              onClick={() => setActiveView("boxes")}
            >
              <Box size={13} /> Parts Boxes
              {totalWithTechUnconfirmed > 0 && (
                <span class="text-danger text-bold mono-num" style={{ marginLeft: "4px" }}>
                  · {totalWithTechUnconfirmed} unconfirmed
                </span>
              )}
            </button>
          )}
          {canViewRmas && (
            <button
              type="button"
              role="tab"
              aria-selected={activeView === "rmas"}
              class={`suite-tab${activeView === "rmas" ? " active" : ""}`}
              onClick={() => setActiveView("rmas")}
            >
              <RotateCcw size={13} /> Distributor RMAs
              {totalOpenRmas > 0 && (
                <span class="unit-status-warn mono-num" style={{ marginLeft: "4px" }}>
                  · {totalOpenRmas} open
                </span>
              )}
            </button>
          )}
        </div>
        {totalWithTechUnconfirmed > 0 && (
          <div class="text-danger text-bold mono-num" style={{ fontSize: "12.5px" }}>
            <AlertTriangle size={13} style={{ verticalAlign: "-2px", marginRight: "4px" }} />
            {totalWithTechUnconfirmed} unit{totalWithTechUnconfirmed === 1 ? "" : "s"} with tech (unconfirmed)
          </div>
        )}
      </div>

      {activeView === "boxes" ? (
        <PartsBoxesPanel
          initialBoxCode={focusedBoxCode}
          onChanged={async () => {
            await Promise.all([loadStockMatrix(), refresh(), refreshExpandedUnits()]);
          }}
        />
      ) : activeView === "rmas" ? (
        <div class="rma-view-wrap">
          <div class="rma-summary-strip">
            <div class="rma-summary-metric">
              <span class="text-muted">Open Vendor RMAs</span>
              <strong class="mono-num">
                {rmaUnits.filter((u) => u.status === "rma_pending" || u.status === "rma_returned").length}
              </strong>
            </div>
            {canViewCosts && (
              <>
                <div class="rma-summary-metric">
                  <span class="text-muted">Pending Credit Value</span>
                  <strong class="mono-num unit-status-warn">${openRmaPendingCredit.toFixed(2)}</strong>
                </div>
                <div class="rma-summary-metric">
                  <span class="text-muted">Credits Received</span>
                  <strong class="mono-num unit-status-stock">${totalRmaCredited.toFixed(2)}</strong>
                </div>
              </>
            )}
          </div>

          {loadingRmas ? (
            <div class="empty-state">Loading distributor RMAs…</div>
          ) : rmaUnits.length === 0 ? (
            <div class="empty-state">
              <p>No distributor RMA returns tracked yet.</p>
              <p class="text-muted" style={{ fontSize: "13px" }}>
                Expand any MPN row in Inventory Stock and click <strong>RMA</strong> on an individual <span class="mono-num">P-xxxx</span> unit to track vendor returns and credit memos.
              </p>
            </div>
          ) : (
            <div class="table-scroll">
              <table class="table">
                <thead>
                  <tr>
                    <th>Unit ID</th>
                    <th>MPN &amp; Part</th>
                    <th>Distributor &amp; Orig. Inv #</th>
                    <th>RMA # &amp; Reason</th>
                    <th>Status</th>
                    {canViewCosts && <th class="text-right">Cost / Credit</th>}
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rmaUnits.map((u) => (
                    <tr key={u.id} class="table-row">
                      <td class="mono-num text-bold">{u.unit_code}</td>
                      <td>
                        <div class="mono-num text-bold">{u.part_number || "—"}</div>
                        <div class="text-muted" style={{ fontSize: "12px" }}>{u.material_name}</div>
                      </td>
                      <td>
                        <div>{u.rma_distributor || u.distributor_name || "—"}</div>
                        <div class="mono-num text-muted" style={{ fontSize: "12px" }}>
                          {u.distributor_invoice_number ? `Inv #${u.distributor_invoice_number}` : "No inv #"}
                          {u.purchase_order_identifier ? ` · ${u.purchase_order_identifier}` : ""}
                        </div>
                      </td>
                      <td>
                        <div class="mono-num">{u.rma_number || "Pending RMA #"}</div>
                        <div class="text-muted" style={{ fontSize: "12px" }}>{u.rma_reason || "—"}</div>
                      </td>
                      <td>
                        <span class={unitStatusClass(u.status)}>{formatUnitStatusLabel(u.status)}</span>
                        {u.rma_credit_memo && (
                          <div class="mono-num text-muted" style={{ fontSize: "11.5px" }}>
                            Memo {u.rma_credit_memo}
                          </div>
                        )}
                      </td>
                      {canViewCosts && (
                        <td class="text-right mono-num">
                          <div>{u.unit_cost != null ? `$${Number(u.unit_cost).toFixed(2)}` : "—"}</div>
                          {u.status === "rma_credited" && (
                            <div class="unit-status-stock" style={{ fontSize: "11.5px" }}>
                              +${Number(u.rma_credit_amount || 0).toFixed(2)} credit
                            </div>
                          )}
                        </td>
                      )}
                      <td>
                        <div class="action-btns">
                          {u.status === "rma_pending" && (
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() => setRmaModalState({ unit: u, action: "mark_shipped" })}
                            >
                              Mark Shipped
                            </button>
                          )}
                          {(u.status === "rma_pending" || u.status === "rma_returned") && (
                            <button
                              type="button"
                              class="btn btn-sm btn-primary"
                              onClick={() => setRmaModalState({ unit: u, action: "mark_credited" })}
                            >
                              Record Credit
                            </button>
                          )}
                          <button
                            type="button"
                            class="btn-icon"
                            title="Unit History"
                            onClick={() => setDetailUnit(u)}
                          >
                            <Clock size={14} />
                          </button>
                          <button
                            type="button"
                            class="btn-icon"
                            title="Print QR Sticker"
                            onClick={() => setQrTarget({ kind: "unit", unit: u })}
                          >
                            <QrCode size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Search + Location Filter Toolbar */}
          <div class="suite-toolbar" style={{ gap: "10px", flexWrap: "wrap" }}>
            <div class="search-input-wrap" style={{ flex: "1 1 280px", maxWidth: "420px" }}>
              <Search size={14} class="search-icon" />
              <input
                type="text"
                class="search-input"
                placeholder="Search MPN (ADH73150210), P-xxxx unit, distributor, or invoice #…"
                value={searchQuery}
                onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  class="btn-icon"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery("")}
                >
                  <X size={13} />
                </button>
              )}
            </div>

            {locations.length > 0 && (
              <div class="suite-filter-tabs" role="tablist">
                {!assignedLocId && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedLocId === "all"}
                    class={`suite-tab${selectedLocId === "all" ? " active" : ""}`}
                    onClick={() => setSelectedLocId("all")}
                  >
                    All Locations ({locations.length})
                  </button>
                )}
                {locations
                  .filter((l) => !assignedLocId || l.id === assignedLocId)
                  .map((loc) => (
                    <button
                      key={loc.id}
                      type="button"
                      role="tab"
                      aria-selected={selectedLocId === loc.id}
                      class={`suite-tab${selectedLocId === loc.id ? " active" : ""}`}
                      onClick={() => setSelectedLocId(loc.id)}
                    >
                      {loc.type === "warehouse" ? <Warehouse size={13} /> : <Truck size={13} />} {loc.name}
                    </button>
                  ))}
              </div>
            )}

            <div style={{ display: "flex", alignItems: "center", gap: "8px", marginLeft: "auto" }}>
              {lowStockCount > 0 && (
                <span class="text-danger mono-num" style={{ fontSize: "12px" }}>
                  <AlertTriangle size={12} style={{ verticalAlign: "-1px", marginRight: "3px" }} />
                  {lowStockCount} low stock
                </span>
              )}
              <button
                type="button"
                class="btn btn-sm"
                disabled={readOnly}
                onClick={() => setShowCreate(true)}
              >
                <Plus size={13} /> New Catalog MPN
              </button>
            </div>
          </div>

          <TagFilterBar
            entityType="inventory"
            selectedTagIds={inventoryTagFilter}
            onChangeSelectedTagIds={setInventoryTagFilter}
            matchMode={inventoryTagMatch}
            onChangeMatchMode={setInventoryTagMatch}
            compact
          />

          {/* Direct Unit Matches Strip when searching by P-xxxx or Distributor Invoice # */}
          {normalizedQuery.length >= 2 && matchedUnits.length > 0 && (
            <div class="unit-search-matches">
              <div class="unit-search-matches-head">
                <strong>Matching Individual Units ({matchedUnits.length})</strong>
                <span class="text-muted" style={{ fontSize: "12px" }}>
                  Click any <span class="mono-num">P-xxxx</span> unit for full provenance &amp; invoice history
                </span>
              </div>
              <div class="unit-search-matches-list">
                {matchedUnits.map((u) => (
                  <div key={u.id} class="unit-search-match-row">
                    <div>
                      <button
                        type="button"
                        class="link-btn mono-num text-bold"
                        onClick={() => setDetailUnit(u)}
                      >
                        {u.unit_code}
                      </button>
                      <span class="mono-num" style={{ marginLeft: "8px" }}>{u.part_number || u.material_name}</span>
                      <span class="text-muted" style={{ fontSize: "12px", marginLeft: "8px" }}>
                        {[
                          u.distributor_name || "",
                          u.distributor_invoice_number ? `Inv #${u.distributor_invoice_number}` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <span class={unitStatusClass(u.status)} style={{ fontSize: "12px" }}>
                        {formatUnitStatusLabel(u.status)}
                      </span>
                      <button
                        type="button"
                        class="btn-icon"
                        title="Print QR Sticker"
                        onClick={() => setQrTarget({ kind: "unit", unit: u })}
                      >
                        <QrCode size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div class="table-scroll desktop-only-table">
            {displayItems.length === 0 && !showCreate ? (
              <div class="empty-state">
                <p>{normalizedQuery ? `No parts matching "${searchQuery}"` : "No catalog parts yet"}</p>
                <button
                  class="btn btn-primary"
                  onClick={() => setMatchConfirmState({ mode: "manual", presetMaterial: null })}
                >
                  Receive your first parts
                </button>
              </div>
            ) : (
              <table class="table">
                <thead>
                  <tr>
                    <th style={{ width: "36px" }}></th>
                    <th>{mpnMeta.label} &amp; {nameMeta.label}</th>
                    <th>{supplierMeta.label} / {skuMeta.label}</th>
                    <th>Customer Price</th>
                    <th>List Price (MSRP)</th>
                    {canViewCosts && <th>Wholesale Cost</th>}
                    {visibleLocations.slice(0, 4).map((loc) => (
                      <th key={loc.id} class="text-right">{loc.name}</th>
                    ))}
                    <th class="text-right">On Hand &amp; Custody</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {showCreate && (
                    <>
                      <tr class="table-row">
                        <td></td>
                        <td>
                          <div style={{ display: "flex", gap: "4px", flexDirection: "column" }}>
                            <input
                              type="text"
                              value={newForm.part_number}
                              disabled={!mpnMeta.can_edit}
                              title={!mpnMeta.can_edit ? "Read-only for your role" : undefined}
                              onInput={(e) => setNewForm({ ...newForm, part_number: (e.target as HTMLInputElement).value })}
                              class={`inline-input mono-num${!mpnMeta.can_edit ? " is-field-locked" : ""}`}
                              placeholder={mpnMeta.placeholder || "OEM MPN (e.g. ADH73150210) *"}
                            />
                            <input
                              type="text"
                              value={newForm.name}
                              disabled={!nameMeta.can_edit}
                              title={!nameMeta.can_edit ? "Read-only for your role" : undefined}
                              onInput={(e) => setNewForm({ ...newForm, name: (e.target as HTMLInputElement).value })}
                              class={`inline-input${!nameMeta.can_edit ? " is-field-locked" : ""}`}
                              placeholder={nameMeta.placeholder || "Part description *"}
                            />
                          </div>
                        </td>
                        <td>
                          <div style={{ display: "flex", gap: "4px", flexDirection: "column" }}>
                            <input
                              type="text"
                              value={newForm.supplier}
                              disabled={!supplierMeta.can_edit}
                              title={!supplierMeta.can_edit ? "Read-only for your role" : undefined}
                              onInput={(e) => setNewForm({ ...newForm, supplier: (e.target as HTMLInputElement).value })}
                              class={`inline-input${!supplierMeta.can_edit ? " is-field-locked" : ""}`}
                              placeholder={supplierMeta.placeholder || "Source Distributor"}
                            />
                            <input
                              type="text"
                              value={newForm.distributor_invoice_number}
                              onInput={(e) =>
                                setNewForm({
                                  ...newForm,
                                  distributor_invoice_number: (e.target as HTMLInputElement).value,
                                })
                              }
                              class="inline-input mono-num"
                              placeholder="Dist. Invoice # (if adding stock)"
                              style={{ fontSize: "12px" }}
                            />
                          </div>
                        </td>
                        <td>
                          <div style={{ display: "flex", gap: "4px", flexDirection: "column" }}>
                            <select
                              class="inline-input"
                              style={{ width: 112, fontSize: "11.5px" }}
                              value={newForm.pricing_mode}
                              onChange={(e) => {
                                const nextMode = (e.target as HTMLSelectElement).value as MaterialPricingMode;
                                const lp = parseFloat(newForm.list_price);
                                const pct = parseFloat(newForm.markup_pct);
                                let nextRetail = newForm.retail_price;
                                if (nextMode === "msrp" && Number.isFinite(lp) && lp > 0) {
                                  nextRetail = lp;
                                } else if (nextMode === "custom_markup" && Number.isFinite(pct) && newForm.unit_cost > 0) {
                                  nextRetail = Math.round(newForm.unit_cost * (1 + pct / 100) * 100) / 100;
                                }
                                setNewForm({ ...newForm, pricing_mode: nextMode, retail_price: nextRetail });
                              }}
                            >
                              <option value="msrp">MSRP</option>
                              <option value="custom_price">Custom Price</option>
                              {canViewCosts && <option value="custom_markup">Custom Markup %</option>}
                            </select>
                            {newForm.pricing_mode === "custom_markup" && canViewCosts ? (
                              <input
                                type="number"
                                step="0.1"
                                value={newForm.markup_pct}
                                disabled={!costMeta.can_edit}
                                onInput={(e) => {
                                  const raw = (e.target as HTMLInputElement).value;
                                  const pct = parseFloat(raw);
                                  setNewForm({
                                    ...newForm,
                                    markup_pct: raw,
                                    retail_price:
                                      !Number.isNaN(pct) && raw.trim() !== ""
                                        ? Math.round(newForm.unit_cost * (1 + pct / 100) * 100) / 100
                                        : newForm.retail_price,
                                  });
                                }}
                                class="inline-input tabular-nums"
                                placeholder="Markup %"
                                style={{ width: 112, fontSize: "11.5px" }}
                              />
                            ) : (
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={newForm.retail_price}
                                disabled={newForm.pricing_mode === "msrp" && parseFloat(newForm.list_price) > 0}
                                onInput={(e) =>
                                  setNewForm({
                                    ...newForm,
                                    retail_price: parseFloat((e.target as HTMLInputElement).value) || 0,
                                    pricing_mode: "custom_price",
                                  })
                                }
                                class="inline-input tabular-nums"
                                placeholder="Customer $"
                                style={{ width: 112 }}
                              />
                            )}
                          </div>
                        </td>
                        <td>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={newForm.list_price}
                            onInput={(e) => {
                              const raw = (e.target as HTMLInputElement).value;
                              const lp = parseFloat(raw);
                              setNewForm({
                                ...newForm,
                                list_price: raw,
                                retail_price:
                                  newForm.pricing_mode === "msrp" && Number.isFinite(lp) && lp > 0
                                    ? lp
                                    : newForm.retail_price,
                              });
                            }}
                            class="inline-input tabular-nums"
                            placeholder="MSRP $"
                            style={{ width: 88 }}
                          />
                        </td>
                        {canViewCosts && (
                          <td>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              value={newForm.unit_cost}
                              disabled={!costMeta.can_edit}
                              title={!costMeta.can_edit ? "Read-only for your role" : "Wholesale Cost"}
                              onInput={(e) => {
                                const nextCost = parseFloat((e.target as HTMLInputElement).value) || 0;
                                const pct = parseFloat(newForm.markup_pct);
                                setNewForm({
                                  ...newForm,
                                  unit_cost: nextCost,
                                  retail_price:
                                    newForm.pricing_mode === "custom_markup" &&
                                    !Number.isNaN(pct) &&
                                    newForm.markup_pct.trim() !== ""
                                      ? Math.round(nextCost * (1 + pct / 100) * 100) / 100
                                      : newForm.retail_price,
                                });
                              }}
                              class={`inline-input tabular-nums${!costMeta.can_edit ? " is-field-locked" : ""}`}
                              placeholder="Wholesale $"
                              style={{ width: 88 }}
                            />
                          </td>
                        )}
                        {visibleLocations.slice(0, 4).map((loc) => (
                          <td key={loc.id} class="text-right text-muted">—</td>
                        ))}
                        <td class="text-right">
                          <input
                            type="number"
                            min="0"
                            value={newForm.in_stock}
                            onInput={(e) =>
                              setNewForm({ ...newForm, in_stock: parseFloat((e.target as HTMLInputElement).value) || 0 })
                            }
                            class="inline-input"
                            style={{ width: 70 }}
                            title="Initial qty received (mints P-xxxx units)"
                          />
                        </td>
                        <td>
                          <div class="action-btns">
                            <button class="btn btn-sm btn-primary" onClick={() => void handleCreate()}>Add</button>
                            <button class="btn btn-sm" onClick={() => setShowCreate(false)}>Cancel</button>
                          </div>
                        </td>
                      </tr>
                      {(allowedInventoryTags.length > 0 || inventoryCustomFieldDefs.length > 0) && (
                        <tr class="mpn-expand-row">
                          <td colSpan={colSpanTotal}>
                            <div class="inventory-expanded-meta">
                              <EntityTagsPicker
                                entityType="inventory"
                                selectedTagIds={newForm.tag_ids}
                                onChangeTagIds={(nextIds) => setNewForm((prev) => ({ ...prev, tag_ids: nextIds }))}
                                compact
                              />
                              <DynamicCustomFields
                                entityType="inventory"
                                values={newForm.custom_fields}
                                onChange={(next) => setNewForm((prev) => ({ ...prev, custom_fields: next }))}
                                coreValues={newForm as unknown as Record<string, unknown>}
                                assignedTags={allowedInventoryTags.filter((t) => newForm.tag_ids.includes(t.id))}
                                title={null}
                              />
                            </div>
                          </td>
                        </tr>
                      )}
                    </>
                  )}
                  {displayItems.map((m) => {
                    const isExpanded = Boolean(expandedIds[m.id]);
                    const unitList = unitsByMaterial[m.id] || [];
                    const activeUnitTab = unitFilterByMaterial[m.id] || "on_hand";
                    const filteredUnits = filterUnitsForTab(unitList, activeUnitTab);

                    return (
                      <Fragment key={m.id}>
                        <tr class={`table-row${isExpanded ? " is-expanded-parent" : ""}`}>
                          {editingId === m.id ? (
                            <>
                              <td></td>
                              <td>
                                <div style={{ display: "flex", gap: "4px", flexDirection: "column" }}>
                                  <input
                                    type="text"
                                    value={editForm.part_number}
                                    disabled={!mpnMeta.can_edit}
                                    title={!mpnMeta.can_edit ? "Read-only for your role" : undefined}
                                    onInput={(e) => setEditForm({ ...editForm, part_number: (e.target as HTMLInputElement).value })}
                                    class={`inline-input mono-num${!mpnMeta.can_edit ? " is-field-locked" : ""}`}
                                    placeholder="Manufacturer Part # (MPN)"
                                  />
                                  <input
                                    type="text"
                                    value={editForm.name}
                                    disabled={!nameMeta.can_edit}
                                    title={!nameMeta.can_edit ? "Read-only for your role" : undefined}
                                    onInput={(e) => setEditForm({ ...editForm, name: (e.target as HTMLInputElement).value })}
                                    class={`inline-input${!nameMeta.can_edit ? " is-field-locked" : ""}`}
                                    placeholder="Part name"
                                  />
                                </div>
                              </td>
                              <td>
                                <div style={{ display: "flex", gap: "4px", flexDirection: "column" }}>
                                  <input
                                    type="text"
                                    value={editForm.supplier}
                                    disabled={!supplierMeta.can_edit}
                                    title={!supplierMeta.can_edit ? "Read-only for your role" : undefined}
                                    onInput={(e) => setEditForm({ ...editForm, supplier: (e.target as HTMLInputElement).value })}
                                    class={`inline-input${!supplierMeta.can_edit ? " is-field-locked" : ""}`}
                                    placeholder="Default Distributor"
                                  />
                                  <input
                                    type="text"
                                    value={editForm.sku}
                                    disabled={!skuMeta.can_edit}
                                    title={!skuMeta.can_edit ? "Read-only for your role" : undefined}
                                    onInput={(e) => setEditForm({ ...editForm, sku: (e.target as HTMLInputElement).value })}
                                    class={`inline-input mono-num${!skuMeta.can_edit ? " is-field-locked" : ""}`}
                                    placeholder="SKU"
                                  />
                                </div>
                              </td>
                              <td>
                                <div style={{ display: "flex", gap: "4px", flexDirection: "column" }}>
                                  <select
                                    class="inline-input"
                                    style={{ width: 112, fontSize: "11.5px" }}
                                    value={editForm.pricing_mode}
                                    onChange={(e) => {
                                      const nextMode = (e.target as HTMLSelectElement).value as MaterialPricingMode;
                                      const lp = parseFloat(editForm.list_price);
                                      const pct = parseFloat(editForm.markup_pct);
                                      let nextRetail = editForm.retail_price;
                                      if (nextMode === "msrp" && Number.isFinite(lp) && lp > 0) {
                                        nextRetail = lp;
                                      } else if (
                                        nextMode === "custom_markup" &&
                                        Number.isFinite(pct) &&
                                        editForm.unit_cost > 0
                                      ) {
                                        nextRetail = Math.round(editForm.unit_cost * (1 + pct / 100) * 100) / 100;
                                      }
                                      setEditForm({ ...editForm, pricing_mode: nextMode, retail_price: nextRetail });
                                    }}
                                  >
                                    <option value="msrp">MSRP</option>
                                    <option value="custom_price">Custom Price</option>
                                    {canViewCosts && <option value="custom_markup">Custom Markup %</option>}
                                  </select>
                                  {editForm.pricing_mode === "custom_markup" && canViewCosts ? (
                                    <input
                                      type="number"
                                      step="0.1"
                                      value={editForm.markup_pct}
                                      disabled={!costMeta.can_edit}
                                      onInput={(e) => {
                                        const raw = (e.target as HTMLInputElement).value;
                                        const pct = parseFloat(raw);
                                        setEditForm({
                                          ...editForm,
                                          markup_pct: raw,
                                          retail_price:
                                            !Number.isNaN(pct) && raw.trim() !== ""
                                              ? Math.round(editForm.unit_cost * (1 + pct / 100) * 100) / 100
                                              : editForm.retail_price,
                                        });
                                      }}
                                      class="inline-input tabular-nums"
                                      placeholder="Markup %"
                                      style={{ width: 112, fontSize: "11.5px" }}
                                    />
                                  ) : (
                                    <input
                                      type="number"
                                      step="0.01"
                                      min="0"
                                      value={editForm.retail_price}
                                      disabled={editForm.pricing_mode === "msrp" && parseFloat(editForm.list_price) > 0}
                                      onInput={(e) =>
                                        setEditForm({
                                          ...editForm,
                                          retail_price: parseFloat((e.target as HTMLInputElement).value) || 0,
                                          pricing_mode: "custom_price",
                                        })
                                      }
                                      class="inline-input tabular-nums"
                                      style={{ width: 112 }}
                                    />
                                  )}
                                </div>
                              </td>
                              <td>
                                <input
                                  type="number"
                                  step="0.01"
                                  min="0"
                                  value={editForm.list_price}
                                  placeholder="MSRP $"
                                  onInput={(e) => {
                                    const raw = (e.target as HTMLInputElement).value;
                                    const lp = parseFloat(raw);
                                    setEditForm({
                                      ...editForm,
                                      list_price: raw,
                                      retail_price:
                                        editForm.pricing_mode === "msrp" && Number.isFinite(lp) && lp > 0
                                          ? lp
                                          : editForm.retail_price,
                                    });
                                  }}
                                  class="inline-input tabular-nums"
                                  style={{ width: 88 }}
                                />
                              </td>
                              {canViewCosts && (
                                <td>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={editForm.unit_cost}
                                    disabled={!costMeta.can_edit}
                                    title={!costMeta.can_edit ? "Read-only for your role" : "Wholesale Cost"}
                                    onInput={(e) => {
                                      const nextCost = parseFloat((e.target as HTMLInputElement).value) || 0;
                                      const pct = parseFloat(editForm.markup_pct);
                                      setEditForm({
                                        ...editForm,
                                        unit_cost: nextCost,
                                        retail_price:
                                          editForm.pricing_mode === "custom_markup" &&
                                          !Number.isNaN(pct) &&
                                          editForm.markup_pct.trim() !== ""
                                            ? Math.round(nextCost * (1 + pct / 100) * 100) / 100
                                            : editForm.retail_price,
                                      });
                                    }}
                                    class={`inline-input tabular-nums${!costMeta.can_edit ? " is-field-locked" : ""}`}
                                    style={{ width: 88 }}
                                  />
                                </td>
                              )}
                              {visibleLocations.slice(0, 4).map((loc) => (
                                <td key={loc.id} class="text-right text-muted">—</td>
                              ))}
                              <td class="text-right">
                                <input
                                  type="number"
                                  value={editForm.reorder_point}
                                  disabled={!reorderMeta.can_edit}
                                  title={!reorderMeta.can_edit ? "Read-only for your role" : "Reorder point"}
                                  onInput={(e) =>
                                    setEditForm({ ...editForm, reorder_point: parseFloat((e.target as HTMLInputElement).value) || 0 })
                                  }
                                  class={`inline-input${!reorderMeta.can_edit ? " is-field-locked" : ""}`}
                                  style={{ width: 64 }}
                                />
                              </td>
                              <td>
                                <div class="action-btns">
                                  <button class="btn btn-sm btn-primary" onClick={() => void saveEdit(m.id)}>Save</button>
                                  <button class="btn btn-sm" onClick={() => setEditingId(null)}>Cancel</button>
                                </div>
                              </td>
                            </>
                          ) : (
                            <>
                              <td>
                                <button
                                  type="button"
                                  class="btn-icon mpn-chevron-btn"
                                  aria-expanded={isExpanded}
                                  aria-label={`Expand individual P-xxxx units for ${m.part_number || m.name}`}
                                  title="Expand individual P-xxxx units & distributor invoices"
                                  onClick={() => toggleExpandMaterial(m.id)}
                                >
                                  {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                                </button>
                              </td>
                              <td>
                                <div
                                  class="mpn-title-clickable"
                                  onClick={() => toggleExpandMaterial(m.id)}
                                >
                                  {m.part_number ? (
                                    <>
                                      <div class="table-cell-with-tags">
                                        <span class="mpn-code mono-num">{m.part_number}</span>
                                        <EntityTagBadges tags={m.tags} maxVisible={2} />
                                      </div>
                                      <div class="mpn-desc">{m.name}</div>
                                    </>
                                  ) : (
                                    <div class="table-cell-with-tags text-bold">
                                      <span>{m.name}</span>
                                      <EntityTagBadges tags={m.tags} maxVisible={2} />
                                    </div>
                                  )}
                                  <div class="text-muted" style={{ fontSize: "11.5px", marginTop: "2px" }}>
                                    {m.total_units > 0
                                      ? `${m.total_units} tracked P-unit${m.total_units === 1 ? "" : "s"} · ${m.unit}`
                                      : `${m.unit} · Click to inspect units`}
                                  </div>
                                </div>
                              </td>
                              <td class="text-muted">
                                <div>{m.supplier || "—"}</div>
                                {m.sku && <div class="mono-num" style={{ fontSize: "11.5px" }}>SKU {m.sku}</div>}
                              </td>
                              <td class="tabular-nums">
                                <div class="text-bold">{formatUsd(Number(m.retail_price ?? 0))}</div>
                                {m.needs_pricing ? (
                                  <div class="inv-no-msrp-tag">
                                    No MSRP
                                  </div>
                                ) : m.pricing_mode === "custom_markup" ? (
                                  <div class="text-muted" style={{ fontSize: "11px" }}>
                                    {canViewCosts && m.markup_pct != null
                                      ? `+${Number(m.markup_pct).toFixed(0)}%`
                                      : "Custom"}
                                  </div>
                                ) : m.pricing_mode === "custom_price" ? (
                                  <div class="text-muted" style={{ fontSize: "11px" }}>
                                    Custom
                                  </div>
                                ) : (
                                  <div class="text-muted" style={{ fontSize: "11px" }}>
                                    MSRP
                                  </div>
                                )}
                              </td>
                              <td class="tabular-nums text-muted">
                                {m.list_price != null && m.list_price > 0 ? formatUsd(Number(m.list_price)) : "—"}
                              </td>
                              {canViewCosts && (
                                <td class="tabular-nums">
                                  <div>{m.unit_cost != null ? formatUsd(Number(m.unit_cost)) : "—"}</div>
                                </td>
                              )}
                              {visibleLocations.slice(0, 4).map((loc) => {
                                const qty = m.by_location[loc.id] ?? 0;
                                return (
                                  <td key={loc.id} class="text-right tabular-nums">
                                    <input
                                      type="number"
                                      min="0"
                                      class="inline-input stock-qty-input"
                                      value={qty}
                                      aria-label={`${m.name} stock at ${loc.name}`}
                                      onBlur={(e) => {
                                        const next = parseFloat((e.target as HTMLInputElement).value);
                                        if (!Number.isNaN(next) && next !== qty) {
                                          void handleLocationQtyUpdate(m.id, loc.id, next);
                                        }
                                      }}
                                    />
                                  </td>
                                );
                              })}
                              <td class="text-right tabular-nums">
                                <span class={m.low_stock ? "text-danger text-bold" : "text-bold"}>
                                  {m.in_stock}
                                </span>{" "}
                                <span class="text-muted" style={{ fontSize: "11.5px" }}>{m.unit}</span>
                                {m.low_stock && <div class="stock-low-tag">Below reorder ({m.reorder_point})</div>}
                                {m.with_tech_qty > 0 && (
                                  <div class="text-danger text-bold mono-num" style={{ fontSize: "11px", marginTop: "2px" }}>
                                    {m.with_tech_qty} with tech (unconfirmed)
                                  </div>
                                )}
                                {m.awaiting_return_qty > 0 && (
                                  <div class="text-danger mono-num" style={{ fontSize: "11px" }}>
                                    {m.awaiting_return_qty} awaiting re-shelf
                                  </div>
                                )}
                                {m.in_transit_units != null && m.in_transit_units > 0 && (
                                  <div class="unit-status-warn mono-num" style={{ fontSize: "11px" }}>
                                    {m.in_transit_units} in transit
                                  </div>
                                )}
                                {m.rma_open_units > 0 && (
                                  <div class="unit-status-warn mono-num" style={{ fontSize: "11px" }}>
                                    {m.rma_open_units} open RMA
                                  </div>
                                )}
                              </td>
                              <td>
                                <div class="action-btns">
                                  <button
                                    type="button"
                                    class="btn-icon"
                                    title="Receive Units & Match Incoming"
                                    disabled={readOnly}
                                    onClick={() =>
                                      setMatchConfirmState({ mode: "manual", presetMaterial: m as unknown as Material })
                                    }
                                  >
                                    <PackagePlus size={14} />
                                  </button>
                                  {locations.length >= 2 && !assignedLocId && (
                                    <button
                                      type="button"
                                      class="btn-icon"
                                      title="Transfer between Warehouse & Vans"
                                      onClick={() => {
                                        setTransferForm({
                                          from_location_id: locations[0]?.id || "",
                                          to_location_id: locations[1]?.id || "",
                                          qty: "1",
                                        });
                                        setTransferModal({ item: m });
                                      }}
                                    >
                                      <ArrowRightLeft size={14} />
                                    </button>
                                  )}
                                  <button type="button" class="btn-icon" title="Edit catalog MPN" onClick={() => startEdit(m)}>
                                    <Edit3 size={14} />
                                  </button>
                                  {!canAdminDelete ? (
                                    <button type="button" class="btn-icon" title="Admin PIN required" onClick={openAuthModal}>
                                      <Lock size={14} />
                                    </button>
                                  ) : confirmDeleteId === m.id ? (
                                    <div class="inline-confirm-group">
                                      <button
                                        type="button"
                                        class="btn btn-sm btn-danger"
                                        onClick={() => {
                                          void deleteMaterial(m.id)
                                            .then(() => setConfirmDeleteId(null))
                                            .catch((err) => setError((err as Error).message));
                                        }}
                                      >
                                        Confirm
                                      </button>
                                      <button type="button" class="btn btn-sm" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
                                    </div>
                                  ) : (
                                    <button type="button" class="btn-icon danger" aria-label={`Delete ${m.name}`} onClick={() => setConfirmDeleteId(m.id)}>
                                      <Trash2 size={14} />
                                    </button>
                                  )}
                                </div>
                              </td>
                            </>
                          )}
                        </tr>

                        {/* Inline Custom Fields & Tags Editor when editing an MPN */}
                        {editingId === m.id && (allowedInventoryTags.length > 0 || inventoryCustomFieldDefs.length > 0) && (
                          <tr class="mpn-expand-row">
                            <td colSpan={colSpanTotal}>
                              <div class="inventory-expanded-meta">
                                <EntityTagsPicker
                                  entityType="inventory"
                                  entityId={m.id}
                                  tags={m.tags}
                                  onTagsUpdated={(nextTags) =>
                                    setStockItems((prev) =>
                                      prev.map((item) => (item.id === m.id ? { ...item, tags: nextTags } : item)),
                                    )
                                  }
                                  compact
                                />
                                <DynamicCustomFields
                                  entityType="inventory"
                                  values={editForm.custom_fields}
                                  onChange={(next) => setEditForm((prev) => ({ ...prev, custom_fields: next }))}
                                  coreValues={editForm as unknown as Record<string, unknown>}
                                  assignedTags={m.tags || []}
                                  title={null}
                                />
                              </div>
                            </td>
                          </tr>
                        )}

                        {/* Expanded Indented P-xxxx Unit Ledger */}
                        {isExpanded && (
                          <tr class="mpn-expand-row">
                            <td colSpan={colSpanTotal}>
                              <div class="unit-ledger-wrap">
                                {(allowedInventoryTags.length > 0 ||
                                  inventoryCustomFieldDefs.length > 0 ||
                                  Object.keys(m.custom_fields || {}).length > 0) && (
                                  <div class="inventory-expanded-meta">
                                    <EntityTagsPicker
                                      entityType="inventory"
                                      entityId={m.id}
                                      tags={m.tags}
                                      onTagsUpdated={(nextTags) =>
                                        setStockItems((prev) =>
                                          prev.map((item) => (item.id === m.id ? { ...item, tags: nextTags } : item)),
                                        )
                                      }
                                      label={null}
                                      compact
                                    />
                                    <DynamicCustomFields
                                      entityType="inventory"
                                      values={m.custom_fields || {}}
                                      coreValues={m as unknown as Record<string, unknown>}
                                      assignedTags={m.tags || []}
                                      readOnly
                                      title={null}
                                    />
                                  </div>
                                )}
                                <div class="unit-ledger-toolbar inv-toolbar-wrap">
                                  <div class="unit-ledger-tabs inv-unit-tabs-wrap">
                                    {(
                                      [
                                        ["in_transit", `In Transit (${unitList.filter((u) => u.status === "in_transit").length})`],
                                        ["on_hand", `On Hand (${unitList.filter((u) => u.status === "in_stock").length})`],
                                        [
                                          "with_tech",
                                          `With Tech (${unitList.filter((u) => u.status === "with_tech" || u.status === "awaiting_return").length})`,
                                        ],
                                        ["used", `Used (${unitList.filter((u) => u.status === "used").length})`],
                                        ["rma", `RMAs (${unitList.filter((u) => u.status.startsWith("rma_")).length})`],
                                        ["all", `All (${unitList.length})`],
                                      ] as Array<[UnitFilterTab, string]>
                                    ).map(([tabKey, tabLabel]) => (
                                      <button
                                        key={tabKey}
                                        type="button"
                                        class={`unit-ledger-tab${activeUnitTab === tabKey ? " active" : ""}`}
                                        onClick={() =>
                                          setUnitFilterByMaterial((prev) => ({ ...prev, [m.id]: tabKey }))
                                        }
                                      >
                                        {tabLabel}
                                      </button>
                                    ))}
                                  </div>

                                  <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                                    {filteredUnits.length > 0 && (
                                      <button
                                        type="button"
                                        class="btn btn-sm"
                                        onClick={() =>
                                          setQrTarget({
                                            kind: "unit_batch",
                                            units: filteredUnits,
                                            title: `${m.part_number || m.name} · ${filteredUnits.length} Unit Labels`,
                                          })
                                        }
                                      >
                                        <QrCode size={13} /> Print Labels ({filteredUnits.length})
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      class="btn btn-sm btn-primary"
                                      disabled={readOnly}
                                      onClick={() =>
                                        setMatchConfirmState({ mode: "manual", presetMaterial: m as unknown as Material })
                                      }
                                    >
                                      <PackagePlus size={13} /> + Receive Units
                                    </button>
                                  </div>
                                </div>

                                {loadingMaterialUnits[m.id] ? (
                                  <div class="text-muted" style={{ padding: "12px 4px", fontSize: "12.5px" }}>
                                    Loading serialized units…
                                  </div>
                                ) : filteredUnits.length === 0 ? (
                                  <div class="text-muted" style={{ padding: "12px 4px", fontSize: "12.5px" }}>
                                    No <span class="mono-num">P-xxxx</span> units in this status bucket.
                                  </div>
                                ) : (
                                  <table class="unit-ledger-table">
                                    <thead>
                                      <tr>
                                        <th>Unit ID</th>
                                        <th>Source Distributor &amp; Invoice #</th>
                                        <th>Status &amp; Custody</th>
                                        <th>Location / Waiting Job</th>
                                        <th class="text-right">{canViewCosts ? "Cost & Date / ETA" : "Date / ETA"}</th>
                                        <th class="text-right">Actions</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {filteredUnits.map((u) => (
                                        <tr key={u.id}>
                                          <td class="mono-num text-bold">
                                            <button
                                              type="button"
                                              class="link-btn mono-num text-bold"
                                              onClick={() => setDetailUnit(u)}
                                            >
                                              {u.unit_code}
                                            </button>
                                            {u.quantity !== 1 && (
                                              <span class="text-muted" style={{ fontSize: "11px", marginLeft: "4px" }}>
                                                ({u.quantity} {m.unit})
                                              </span>
                                            )}
                                          </td>
                                          <td>
                                            <div>{u.distributor_name || "—"}</div>
                                            <div class="mono-num text-muted" style={{ fontSize: "11.5px" }}>
                                              {[
                                                u.distributor_invoice_number
                                                  ? `Inv #${u.distributor_invoice_number}`
                                                  : "No invoice #",
                                                u.purchase_order_identifier || "",
                                                u.tracking_number ? `Trk ${u.tracking_number}` : "",
                                              ]
                                                .filter(Boolean)
                                                .join(" · ")}
                                            </div>
                                          </td>
                                          <td>
                                            <span class={unitStatusClass(u.status)}>
                                              {formatUnitStatusLabel(u.status)}
                                            </span>
                                            {u.status === "in_transit" && u.expected_eta && (
                                              <div class="mono-num inv-eta-warn">
                                                ETA {u.expected_eta}
                                              </div>
                                            )}
                                            {u.rma_number && (
                                              <div class="mono-num text-muted" style={{ fontSize: "11px" }}>
                                                RMA {u.rma_number}
                                              </div>
                                            )}
                                          </td>
                                          <td class="text-muted" style={{ fontSize: "12px" }}>
                                            {u.box_identifier ? (
                                              <span class="mono-num">Box {u.box_identifier}</span>
                                            ) : u.job_identifier ? (
                                              <button
                                                type="button"
                                                class="link-btn mono-num"
                                                onClick={() => u.job_id && navigate(`/jobs/${u.job_id}`)}
                                              >
                                                {u.job_identifier}
                                                {u.customer_name ? ` · ${u.customer_name}` : ""}
                                              </button>
                                            ) : (
                                              u.location_name || "Main Warehouse"
                                            )}
                                          </td>
                                          <td class="text-right mono-num" style={{ fontSize: "12px" }}>
                                            {canViewCosts && (
                                              <div>
                                                {u.unit_cost != null ? `$${Number(u.unit_cost).toFixed(2)}` : "—"}
                                              </div>
                                            )}
                                            <div class="text-muted">
                                              {u.status === "in_transit"
                                                ? u.expected_eta
                                                  ? `ETA ${u.expected_eta}`
                                                  : "In Transit"
                                                : formatShortDate(u.received_at)}
                                            </div>
                                          </td>
                                          <td class="text-right">
                                            <div class="action-btns" style={{ justifyContent: "flex-end" }}>
                                              {u.status === "in_transit" && canReceiveMint && (
                                                <button
                                                  type="button"
                                                  class="btn btn-sm btn-primary"
                                                  disabled={readOnly}
                                                  onClick={() =>
                                                    setMatchConfirmState({ mode: "scanned_unit", scannedUnit: u })
                                                  }
                                                >
                                                  <CheckCircle2 size={12} /> Match &amp; Confirm
                                                </button>
                                              )}
                                              <button
                                                type="button"
                                                class="btn-icon"
                                                title="Print P-xxxx QR Label"
                                                onClick={() => setQrTarget({ kind: "unit", unit: u })}
                                              >
                                                <QrCode size={13} />
                                              </button>
                                              <button
                                                type="button"
                                                class="btn-icon"
                                                title="Provenance History"
                                                onClick={() => setDetailUnit(u)}
                                              >
                                                <Clock size={13} />
                                              </button>
                                              {canManageRmas &&
                                                ["in_stock", "awaiting_return", "used", "rma_pending", "rma_returned"].includes(
                                                  u.status,
                                                ) && (
                                                  <button
                                                    type="button"
                                                    class="btn btn-sm"
                                                    onClick={() => setRmaModalState({ unit: u })}
                                                  >
                                                    <RotateCcw size={12} /> RMA
                                                  </button>
                                                )}
                                            </div>
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {/* Mobile Cards for Inventory */}
          {displayItems.length > 0 && (
            <div class="mobile-card-list">
              {displayItems.map((m) => (
                <div key={m.id} class="mobile-record-card">
                  <div class="mobile-card-top">
                    <div>
                      <strong class="mono-num">{m.part_number || m.name}</strong>
                      {m.part_number && <div style={{ fontSize: 13 }}>{m.name}</div>}
                      {m.tags && m.tags.length > 0 && (
                        <div style={{ marginTop: "3px" }}>
                          <EntityTagBadges tags={m.tags} maxVisible={3} />
                        </div>
                      )}
                      <div class="text-muted" style={{ fontSize: 12 }}>
                        {[m.supplier || "", m.total_units ? `${m.total_units} P-units` : ""].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    <div class="text-right">
                      <strong class={m.low_stock ? "text-danger mono-num" : "mono-num"}>{m.in_stock} {m.unit}</strong>
                      <div class="mono-num" style={{ fontSize: 12 }}>
                        Customer {formatUsd(Number(m.retail_price ?? 0))}
                        {m.needs_pricing ? (
                          <span class="inv-inline-gap inv-no-msrp-tag">
                            · No MSRP
                          </span>
                        ) : m.pricing_mode === "custom_price" ? (
                          <span class="text-muted inv-inline-gap inv-inline-meta">· Custom</span>
                        ) : m.pricing_mode === "custom_markup" ? (
                          <span class="text-muted inv-inline-gap inv-inline-meta">
                            · {canViewCosts && m.markup_pct != null ? `+${Number(m.markup_pct).toFixed(0)}%` : "Custom"}
                          </span>
                        ) : (
                          <span class="text-muted inv-inline-gap inv-inline-meta">· MSRP</span>
                        )}
                      </div>
                      {m.list_price != null && m.list_price > 0 && (
                        <div class="text-muted mono-num" style={{ fontSize: 11.5 }}>
                          MSRP {formatUsd(Number(m.list_price))}
                        </div>
                      )}
                      {canViewCosts && m.unit_cost != null && (
                        <div class="text-muted mono-num" style={{ fontSize: 11.5 }}>
                          Wholesale {formatUsd(Number(m.unit_cost))}
                        </div>
                      )}
                      {m.with_tech_qty > 0 && (
                        <div class="text-danger text-bold mono-num" style={{ fontSize: 11 }}>
                          {m.with_tech_qty} with tech
                        </div>
                      )}
                    </div>
                  </div>
                  <div class="mobile-card-actions">
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      disabled={readOnly}
                      onClick={() =>
                        setMatchConfirmState({ mode: "manual", presetMaterial: m as unknown as Material })
                      }
                    >
                      <PackagePlus size={13} /> Receive Units
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => toggleExpandMaterial(m.id)}
                    >
                      {expandedIds[m.id] ? "Hide Units" : `Units (${m.total_units})`}
                    </button>
                    <button type="button" class="btn btn-sm" onClick={() => startEdit(m)}>
                      <Edit3 size={13} /> Edit
                    </button>
                  </div>
                  {expandedIds[m.id] && (
                    <div style={{ marginTop: "10px", borderTop: "1px solid var(--border)", paddingTop: "8px" }}>
                      {(unitsByMaterial[m.id] || []).length === 0 ? (
                        <div class="text-muted" style={{ fontSize: "12px" }}>No tracked units yet.</div>
                      ) : (
                        (unitsByMaterial[m.id] || []).map((u) => (
                          <div
                            key={u.id}
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "8px",
                              flexWrap: "wrap",
                              padding: "6px 0",
                              borderBottom: "1px solid var(--border)",
                            }}
                          >
                            <div class="inv-min-w-0">
                              <button
                                type="button"
                                class="link-btn mono-num text-bold"
                                onClick={() => setDetailUnit(u)}
                              >
                                {u.unit_code}
                              </button>
                              <div class="text-muted" style={{ fontSize: "11.5px" }}>
                                {u.distributor_name || "—"}
                                {u.distributor_invoice_number ? ` · Inv #${u.distributor_invoice_number}` : ""}
                                {u.status === "in_transit" && u.expected_eta ? ` · ETA ${u.expected_eta}` : ""}
                                {u.job_identifier ? ` · ${u.job_identifier}` : ""}
                              </div>
                              <div class={unitStatusClass(u.status)} style={{ fontSize: "11.5px" }}>
                                {formatUnitStatusLabel(u.status)}
                              </div>
                            </div>
                            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                              {u.status === "in_transit" && canReceiveMint && (
                                <button
                                  type="button"
                                  class="btn btn-sm btn-primary"
                                  onClick={() => setMatchConfirmState({ mode: "scanned_unit", scannedUnit: u })}
                                >
                                  <CheckCircle2 size={12} /> Match
                                </button>
                              )}
                              <button
                                type="button"
                                class="btn-icon"
                                onClick={() => setQrTarget({ kind: "unit", unit: u })}
                              >
                                <QrCode size={14} />
                              </button>
                              {u.status !== "in_transit" && (
                                <button
                                  type="button"
                                  class="btn btn-sm"
                                  onClick={() => setRmaModalState({ unit: u })}
                                >
                                  RMA
                                </button>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {/* Unified Match & Confirm Receiving Sheet */}
      {matchConfirmState && (
        <MatchConfirmSheet
          mode={matchConfirmState.mode}
          materials={allItems}
          locations={locations}
          prefillMaterial={matchConfirmState.presetMaterial || null}
          scannedUnit={matchConfirmState.scannedUnit || null}
          onClose={() => setMatchConfirmState(null)}
          onCompleted={async () => {
            await Promise.all([loadStockMatrix(), refresh(), refreshExpandedUnits()]);
          }}
        />
      )}

      {/* Individual Unit Detail & Provenance Modal */}
      {detailUnit && (
        <PartUnitDetailModal
          unitId={detailUnit.id}
          initialUnit={detailUnit}
          onClose={() => setDetailUnit(null)}
          onPrintLabel={(u) => setQrTarget({ kind: "unit", unit: u })}
          onOpenRma={(u) => {
            setDetailUnit(null);
            setRmaModalState({ unit: u });
          }}
          onNavigateJob={(jobId) => navigate(`/jobs/${jobId}`)}
        />
      )}

      {/* Distributor RMA Modal */}
      {rmaModalState && (
        <RmaWorkflowModal
          unit={rmaModalState.unit}
          defaultAction={rmaModalState.action}
          onClose={() => setRmaModalState(null)}
          onUpdated={async (updated) => {
            await Promise.all([
              loadStockMatrix(),
              refresh(),
              refreshExpandedUnits(updated.material_id),
              activeView === "rmas" ? loadRmaUnits() : Promise.resolve(),
            ]);
          }}
        />
      )}

      {/* Add Location Modal */}
      {showNewLoc && canAddAnyLocation && (
        <div class="modal-overlay" onClick={() => setShowNewLoc(false)}>
          <div class="modal" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>
                {canManageVans && canManageWarehouses
                  ? "Add Warehouse or Service Van"
                  : canManageVans
                    ? "Add Service Van"
                    : "Add Warehouse"}
              </h2>
              <button type="button" class="btn-icon" onClick={() => setShowNewLoc(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <form class="modal-body" onSubmit={(e) => void handleCreateLocation(e)}>
              <div class="form-grid">
                <div class="form-group full-width">
                  <label>Location Name *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Van 3 — North Route or East Warehouse"
                    value={locForm.name}
                    onInput={(e) => setLocForm({ ...locForm, name: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div class="form-group">
                  <label>Type</label>
                  <select
                    value={locForm.type}
                    onChange={(e) =>
                      setLocForm({ ...locForm, type: (e.target as HTMLSelectElement).value as "warehouse" | "van" })
                    }
                  >
                    {canManageVans && <option value="van">Technician Service Van</option>}
                    {canManageWarehouses && <option value="warehouse">Warehouse / Shop</option>}
                  </select>
                </div>
                {locForm.type === "van" ? (
                  <>
                    <div class="form-group">
                      <label>Assigned Technician</label>
                      <select
                        value={locForm.technician_id}
                        onChange={(e) => setLocForm({ ...locForm, technician_id: (e.target as HTMLSelectElement).value })}
                      >
                        <option value="">Unassigned van</option>
                        {technicianLookup.map((t) => (
                          <option key={t.id} value={t.id}>{t.name}</option>
                        ))}
                      </select>
                    </div>
                    <div class="form-group full-width">
                      <label>Home Warehouse</label>
                      <select
                        value={locForm.warehouse_id}
                        onChange={(e) => setLocForm({ ...locForm, warehouse_id: (e.target as HTMLSelectElement).value })}
                      >
                        <option value="">No home warehouse</option>
                        {locations
                          .filter((l) => l.type === "warehouse")
                          .map((w) => (
                            <option key={w.id} value={w.id}>{w.name}</option>
                          ))}
                      </select>
                    </div>
                  </>
                ) : (
                  <div class="form-group full-width">
                    <label>Address / Location</label>
                    <input
                      type="text"
                      placeholder="e.g., 420 Industrial Pkwy, Austin, TX 78701"
                      value={locForm.address}
                      onInput={(e) => setLocForm({ ...locForm, address: (e.target as HTMLInputElement).value })}
                    />
                  </div>
                )}
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" onClick={() => setShowNewLoc(false)}>Cancel</button>
                <button type="submit" class="btn btn-primary">Add Location</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Stock Transfer Modal */}
      {transferModal && (
        <div class="modal-overlay" onClick={() => { if (!transferring) setTransferModal(null); }}>
          <div class="modal" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Transfer Stock — {transferModal.item.part_number || transferModal.item.name}</h2>
              <button
                type="button"
                class="btn-icon"
                disabled={transferring}
                onClick={() => { if (!transferring) setTransferModal(null); }}
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
            <form class="modal-body" onSubmit={(e) => void handleTransfer(e)}>
              <div class="form-grid">
                <div class="form-group">
                  <label>From Location</label>
                  <select
                    disabled={transferring}
                    value={transferForm.from_location_id}
                    onChange={(e) =>
                      setTransferForm({ ...transferForm, from_location_id: (e.target as HTMLSelectElement).value })
                    }
                  >
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name} ({transferModal.item.by_location[l.id] ?? 0} avail)
                      </option>
                    ))}
                  </select>
                </div>
                <div class="form-group">
                  <label>To Location</label>
                  <select
                    disabled={transferring}
                    value={transferForm.to_location_id}
                    onChange={(e) =>
                      setTransferForm({ ...transferForm, to_location_id: (e.target as HTMLSelectElement).value })
                    }
                  >
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name} ({transferModal.item.by_location[l.id] ?? 0} on hand)
                      </option>
                    ))}
                  </select>
                </div>
                <div class="form-group full-width">
                  <label>Quantity to Transfer</label>
                  <input
                    type="number"
                    min="0.1"
                    step="0.1"
                    required
                    disabled={transferring}
                    value={transferForm.qty}
                    onInput={(e) => setTransferForm({ ...transferForm, qty: (e.target as HTMLInputElement).value })}
                  />
                </div>
              </div>
              <div class="modal-footer">
                <button
                  type="button"
                  class="btn"
                  disabled={transferring}
                  onClick={() => { if (!transferring) setTransferModal(null); }}
                >
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={transferring}>
                  <ArrowRightLeft size={14} /> {transferring ? "Transferring..." : "Transfer Stock"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showScanner && (
        <BarcodeScannerModal
          onClose={() => setShowScanner(false)}
          onSelectAsset={(asset) => navigate(`/assets/${asset.id}`)}
          onSelectMaterial={(mat) => {
            setActiveView("stock");
            setExpandedIds((prev) => ({ ...prev, [mat.id]: true }));
            void loadUnitsForMaterial(mat.id);
          }}
          onSelectBox={(box) => setScannedBox(box)}
          onInspectUnit={(unit) => setDetailUnit(unit)}
          onReceiveInTransitUnit={(unit) =>
            setMatchConfirmState({ mode: "scanned_unit", scannedUnit: unit })
          }
        />
      )}

      {scannedBox && (
        <PartsBoxActionModal
          box={scannedBox}
          locations={locations}
          onClose={() => setScannedBox(null)}
          onCompleted={async () => {
            await Promise.all([loadStockMatrix(), refresh(), refreshExpandedUnits()]);
          }}
        />
      )}

      {qrTarget && <QrLabelModal target={qrTarget} onClose={() => setQrTarget(null)} />}
    </div>
  );
}
