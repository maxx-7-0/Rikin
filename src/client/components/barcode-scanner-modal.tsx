import { useEffect, useId, useRef, useState } from "preact/hooks";
import { Box, Camera, CheckCircle2, Clock, ImagePlus, Package, QrCode, Search, Tag, Wrench, X } from "lucide-preact";
import { api, OfflineError } from "../api";
import { applyOutboxToBoxes, getOfflineResponse } from "../offline";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import type { Asset, Material, PartsBox, PartUnit, StockLocation } from "../types";
import {
  formatCameraErrorMessage,
  isCameraApiAvailable,
  pickPreferredCamera,
  type CameraDeviceOption,
} from "../utils/camera";
import { PartsBoxActionModal } from "./parts-boxes-panel";
import { formatUnitStatusLabel, PartUnitDetailModal, RmaWorkflowModal, unitStatusClass } from "./part-unit-modals";
import { QrLabelModal } from "./qr-label-modal";

interface ScanResult {
  code: string;
  assets: Asset[];
  materials: Material[];
  parts_boxes?: PartsBox[];
  part_units?: PartUnit[];
}

export function BarcodeScannerModal({
  onClose,
  onSelectAsset,
  onSelectMaterial,
  onSelectBox,
  onSelectUnit,
  onInspectUnit,
  onReceiveInTransitUnit,
  onBoxUpdated,
}: {
  onClose: () => void;
  onSelectAsset?: (asset: Asset) => void;
  onSelectMaterial?: (material: Material) => void;
  onSelectBox?: (box: PartsBox) => void;
  onSelectUnit?: (unit: PartUnit) => Promise<void> | void;
  onInspectUnit?: (unit: PartUnit) => void;
  onReceiveInTransitUnit?: (unit: PartUnit) => void;
  onBoxUpdated?: () => Promise<void> | void;
}) {
  const { materials: appMaterials, outboxMutations } = useApp();
  const readerDomId = `qr-reader-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [manualCode, setManualCode] = useState("");
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraBusy, setCameraBusy] = useState(false);
  const [cameras, setCameras] = useState<CameraDeviceOption[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>("");
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [activeBoxModal, setActiveBoxModal] = useState<PartsBox | null>(null);
  const [detailUnit, setDetailUnit] = useState<PartUnit | null>(null);
  const [rmaUnit, setRmaUnit] = useState<PartUnit | null>(null);
  const [labelUnit, setLabelUnit] = useState<PartUnit | null>(null);
  const [locations, setLocations] = useState<StockLocation[]>([]);
  const scannerRef = useRef<{ stop: () => Promise<void>; clear: () => void } | null>(null);
  const scanFileInputRef = useRef<HTMLInputElement | null>(null);

  const stopCamera = async () => {
    const inst = scannerRef.current;
    scannerRef.current = null;
    if (inst) {
      try {
        await inst.stop();
      } catch {
        // Ignore stop error if not running
      }
      try {
        inst.clear();
      } catch {
        // Ignore clear error
      }
    }
    setCameraActive(false);
  };

  useBackLayer({
    open: !activeBoxModal && !labelUnit && !rmaUnit && !detailUnit,
    id: "barcode-scanner-modal",
    stopMedia: () => {
      void stopCamera();
    },
    onClose,
  });

  useEffect(() => {
    return () => {
      void stopCamera();
    };
  }, []);

  const lookupCode = async (rawCode: string) => {
    const trimmed = rawCode.trim();
    if (!trimmed) return;
    setManualCode(trimmed);
    setSearching(true);
    setCameraError(null);
    const q = trimmed.toLowerCase();
    try {
      const data = await api<ScanResult>("GET", `/api/lookup/scan?code=${encodeURIComponent(trimmed)}`);
      const exactInTransit =
        onReceiveInTransitUnit &&
        (data.part_units || []).find(
          (u) => u.status === "in_transit" && u.unit_code.toLowerCase() === q,
        );
      if (exactInTransit && onReceiveInTransitUnit) {
        void stopCamera();
        onReceiveInTransitUnit(exactInTransit);
        onClose();
        return;
      }
      setResult({
        ...data,
        parts_boxes: data.parts_boxes ? applyOutboxToBoxes(data.parts_boxes, outboxMutations) : [],
      });
    } catch (err) {
      if (err instanceof OfflineError || !navigator.onLine) {
        const [boxRes, unitRes] = await Promise.all([
          getOfflineResponse("/api/parts-boxes").then((r) => (r ? r.json() : null)).catch(() => null),
          getOfflineResponse("/api/part-units").then((r) => (r ? r.json() : null)).catch(() => null),
        ]);
        const cachedBoxes: PartsBox[] = applyOutboxToBoxes((boxRes?.boxes || []) as PartsBox[], outboxMutations);
        const cachedUnits: PartUnit[] = (unitRes?.units || []) as PartUnit[];
        const matchedBoxes = cachedBoxes.filter(
          (b) =>
            b.identifier.toLowerCase().includes(q) ||
            (b.title || "").toLowerCase().includes(q) ||
            b.items.some((it) => (it.unit_code || "").toLowerCase().includes(q)),
        );
        const matchedUnits = cachedUnits.filter(
          (u) =>
            u.unit_code.toLowerCase().includes(q) ||
            (u.part_number || "").toLowerCase().includes(q) ||
            (u.material_name || "").toLowerCase().includes(q) ||
            (u.distributor_invoice_number || "").toLowerCase().includes(q),
        );
        const matchedMaterials = appMaterials.filter(
          (m) =>
            (m.part_number || "").toLowerCase().includes(q) ||
            (m.sku || "").toLowerCase().includes(q) ||
            (m.part_code || "").toLowerCase().includes(q) ||
            m.name.toLowerCase().includes(q),
        );
        setResult({
          code: trimmed,
          assets: [],
          materials: matchedMaterials,
          parts_boxes: matchedBoxes,
          part_units: matchedUnits,
        });
      } else {
        setCameraError((err as Error).message || "Lookup failed");
      }
    } finally {
      setSearching(false);
    }
  };

  const openBoxWorkflow = async (box: PartsBox) => {
    void stopCamera();
    if (onSelectBox) {
      onSelectBox(box);
      onClose();
      return;
    }
    try {
      const locRes = await api<{ locations: StockLocation[] }>("GET", "/api/inventory/locations");
      setLocations(locRes.locations || []);
    } catch {
      setLocations([]);
    }
    setActiveBoxModal(box);
  };

  const startCamera = async (overrideDeviceId?: string) => {
    const check = isCameraApiAvailable();
    if (!check.ok) {
      setCameraActive(false);
      setCameraError(
        `${check.reason} You can still scan an image file or enter a P-xxxx, BO-xxxx, MPN, or serial # below.`,
      );
      return;
    }

    setCameraError(null);
    setCameraBusy(true);
    await stopCamera();
    setCameraActive(true);

    try {
      const { Html5Qrcode } = await import("html5-qrcode");
      let discovered: CameraDeviceOption[] = [];
      try {
        const listed = await Html5Qrcode.getCameras();
        discovered = (listed || []).map((cam, idx) => ({
          id: cam.id,
          label: cam.label?.trim() || `Camera ${idx + 1}`,
        }));
        if (discovered.length > 0) {
          setCameras(discovered);
        }
      } catch {
        // getCameras may require an active permission grant first; proceed with constraint fallback
      }

      const preferred =
        overrideDeviceId ||
        selectedCameraId ||
        pickPreferredCamera(discovered, "environment")?.id ||
        "";
      if (preferred) {
        setSelectedCameraId(preferred);
      }

      const candidateConfigs: Array<string | MediaTrackConstraints> = [];
      if (preferred) candidateConfigs.push(preferred);
      candidateConfigs.push({ facingMode: "environment" });
      candidateConfigs.push({ facingMode: "user" });

      const scanner = new Html5Qrcode(readerDomId);
      scannerRef.current = scanner;
      const scanConfig = { fps: 10, qrbox: { width: 240, height: 150 } };
      const onScanSuccess = (decodedText: string) => {
        void stopCamera();
        void lookupCode(decodedText);
      };

      let started = false;
      let lastErr: unknown = null;
      for (const camConfig of candidateConfigs) {
        try {
          await scanner.start(camConfig, scanConfig, onScanSuccess, () => {
            // Ignore per-frame non-match scans
          });
          started = true;
          break;
        } catch (err) {
          lastErr = err;
          const errName =
            err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name || "") : "";
          if (errName === "NotAllowedError" || errName === "PermissionDeniedError" || errName === "SecurityError") {
            throw err;
          }
        }
      }

      if (!started) {
        throw lastErr || new Error("No working camera configuration found");
      }

      if (discovered.length === 0) {
        try {
          const postList = await Html5Qrcode.getCameras();
          const mapped = (postList || []).map((cam, idx) => ({
            id: cam.id,
            label: cam.label?.trim() || `Camera ${idx + 1}`,
          }));
          if (mapped.length > 0) {
            setCameras(mapped);
            if (!preferred) setSelectedCameraId(mapped[0].id);
          }
        } catch {
          // Ignore post-start device enumeration failures
        }
      }
    } catch (err) {
      await stopCamera();
      setCameraError(
        `${formatCameraErrorMessage(err)} You can scan an image file or enter a P-xxxx, BO-xxxx, MPN, or serial # below.`,
      );
    } finally {
      setCameraBusy(false);
    }
  };

  const handleScanImageFile = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    setCameraError(null);
    setCameraBusy(true);
    await stopCamera();
    try {
      const { Html5Qrcode } = await import("html5-qrcode");
      const scanner = new Html5Qrcode(readerDomId);
      const decodedText = await scanner.scanFile(file, false);
      try {
        scanner.clear();
      } catch {
        // Ignore clear errors
      }
      await lookupCode(decodedText);
    } catch (err) {
      setCameraError(
        err instanceof Error && err.message
          ? `Could not decode a barcode or QR code from that image (${err.message}).`
          : "No readable barcode or QR code was found in the selected image.",
      );
    } finally {
      setCameraBusy(false);
    }
  };

  const handleManualSubmit = (e: Event) => {
    e.preventDefault();
    void lookupCode(manualCode);
  };

  if (activeBoxModal) {
    return (
      <PartsBoxActionModal
        box={activeBoxModal}
        locations={locations}
        onClose={() => setActiveBoxModal(null)}
        onCompleted={async () => {
          if (onBoxUpdated) await onBoxUpdated();
          if (manualCode) await lookupCode(manualCode);
        }}
      />
    );
  }

  if (labelUnit) {
    return <QrLabelModal target={{ kind: "unit", unit: labelUnit }} onClose={() => setLabelUnit(null)} />;
  }

  if (rmaUnit) {
    return (
      <RmaWorkflowModal
        unit={rmaUnit}
        onClose={() => setRmaUnit(null)}
        onUpdated={async () => {
          if (onBoxUpdated) await onBoxUpdated();
          if (manualCode) await lookupCode(manualCode);
        }}
      />
    );
  }

  if (detailUnit) {
    return (
      <PartUnitDetailModal
        unitId={detailUnit.id}
        initialUnit={detailUnit}
        onClose={() => setDetailUnit(null)}
        onPrintLabel={(u) => setLabelUnit(u)}
        onOpenRma={(u) => {
          setDetailUnit(null);
          setRmaUnit(u);
        }}
      />
    );
  }

  const boxes = result?.parts_boxes || [];
  const partUnits = result?.part_units || [];

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal scanner-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>
            <QrCode size={18} style={{ verticalAlign: "-3px", marginRight: "6px" }} />
            Scan Part Unit (P), Box (BO), or Equipment QR
          </h2>
          <button
            type="button"
            class="btn-icon"
            aria-label="Close scanner"
            onClick={() => {
              void stopCamera();
              onClose();
            }}
          >
            <X size={18} />
          </button>
        </div>

        <div class="scanner-body">
          <div class="scanner-camera-box">
            <div id={readerDomId} class="scanner-viewport" />
            <input
              ref={scanFileInputRef}
              type="file"
              accept="image/*"
              class="sr-only"
              onChange={(e) => void handleScanImageFile(e)}
            />
            <div class="scanner-camera-actions">
              {!cameraActive ? (
                <button
                  type="button"
                  class="btn btn-primary scanner-start-btn"
                  disabled={cameraBusy}
                  onClick={() => void startCamera()}
                >
                  <Camera size={16} /> {cameraBusy ? "Starting Camera..." : "Start Camera Scanner"}
                </button>
              ) : (
                <>
                  {cameras.length > 1 && (
                    <select
                      class="scanner-camera-select"
                      aria-label="Select scanner camera"
                      value={selectedCameraId}
                      onChange={(e) => {
                        const nextId = (e.target as HTMLSelectElement).value;
                        setSelectedCameraId(nextId);
                        void startCamera(nextId);
                      }}
                    >
                      {cameras.map((cam) => (
                        <option key={cam.id} value={cam.id}>
                          {cam.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <button type="button" class="btn btn-sm" onClick={() => void stopCamera()}>
                    Stop Camera
                  </button>
                </>
              )}
              <button
                type="button"
                class="btn btn-sm"
                disabled={cameraBusy}
                onClick={() => scanFileInputRef.current?.click()}
                title="Scan a barcode or QR label from an image file"
              >
                <ImagePlus size={15} /> Scan Image
              </button>
            </div>
          </div>

          {cameraError && <p class="text-muted scanner-error">{cameraError}</p>}

          <form class="scanner-manual-form" onSubmit={handleManualSubmit}>
            <input
              type="text"
              value={manualCode}
              onInput={(e) => setManualCode((e.target as HTMLInputElement).value)}
              placeholder="Enter P-0001, BO-0001, MPN (ADH73150210), Dist. Inv #, or Serial #..."
              autoFocus
            />
            <button type="submit" class="btn btn-primary" disabled={!manualCode.trim() || searching}>
              <Search size={15} /> {searching ? "Looking up..." : "Lookup"}
            </button>
          </form>

          {result && (
            <div class="scanner-results">
              {partUnits.length === 0 && result.assets.length === 0 && result.materials.length === 0 && boxes.length === 0 ? (
                <div class="empty-state">No part unit, box, catalog MPN, or equipment matched "{result.code}".</div>
              ) : (
                <>
                  {partUnits.length > 0 && (
                    <div class="scanner-result-group">
                      <div class="scanner-group-title">
                        <Tag size={14} /> Tracked Part Units ({partUnits.length})
                      </div>
                      {partUnits.map((u) => {
                        const usable = ["in_stock", "with_tech", "awaiting_return"].includes(u.status);
                        return (
                          <div key={u.id} class="scanner-result-row">
                            <div>
                              <strong class="mono-num">{u.unit_code}</strong>
                              {u.part_number ? <span class="mono-num"> · {u.part_number}</span> : null}
                              <span> · {u.material_name}</span>
                              <div class="text-muted tabular-nums" style={{ fontSize: "12px" }}>
                                {[
                                  u.distributor_name || "",
                                  u.distributor_invoice_number ? `Inv #${u.distributor_invoice_number}` : "",
                                  u.box_identifier ? `Box ${u.box_identifier}` : u.location_name || "",
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                              <div class={unitStatusClass(u.status)} style={{ fontSize: "11.5px" }}>
                                {formatUnitStatusLabel(u.status)}
                                {u.job_identifier ? ` · ${u.job_identifier}` : ""}
                              </div>
                            </div>
                            <div class="action-btns">
                              {u.status === "in_transit" && onReceiveInTransitUnit && (
                                <button
                                  type="button"
                                  class="btn btn-primary btn-sm"
                                  onClick={() => {
                                    void stopCamera();
                                    onReceiveInTransitUnit(u);
                                    onClose();
                                  }}
                                >
                                  <CheckCircle2 size={12} /> Match &amp; Confirm
                                </button>
                              )}
                              {onSelectUnit && usable && (
                                <button
                                  type="button"
                                  class="btn btn-primary btn-sm"
                                  onClick={async () => {
                                    void stopCamera();
                                    await onSelectUnit(u);
                                    onClose();
                                  }}
                                >
                                  Use Unit
                                </button>
                              )}
                              <button
                                type="button"
                                class="btn btn-sm"
                                onClick={() => {
                                  void stopCamera();
                                  if (onInspectUnit) {
                                    onInspectUnit(u);
                                    onClose();
                                  } else {
                                    setDetailUnit(u);
                                  }
                                }}
                              >
                                <Clock size={12} /> History / RMA
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {boxes.length > 0 && (
                    <div class="scanner-result-group">
                      <div class="scanner-group-title">
                        <Box size={14} /> Parts Boxes ({boxes.length})
                      </div>
                      {boxes.map((box) => {
                        const unconfirmed = box.items.reduce(
                          (acc, it) =>
                            acc + Math.max(0, Number(it.qty_packed) - Number(it.qty_used) - Number(it.qty_returned)),
                          0,
                        );
                        return (
                          <div key={box.id} class="scanner-result-row">
                            <div>
                              <strong class="mono-num">{box.identifier}</strong> · {box.title || "Parts Box"}
                              <div class="text-muted tabular-nums">
                                {[
                                  box.job_identifier ? `Job ${box.job_identifier}` : "Unassigned",
                                  box.technician_name || "",
                                  `${box.items.length} line item${box.items.length === 1 ? "" : "s"}`,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                              {unconfirmed > 0 && (
                                <div class="text-danger text-bold mono-num" style={{ fontSize: "11.5px" }}>
                                  {unconfirmed} unconfirmed / awaiting return
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              class="btn btn-primary btn-sm"
                              onClick={() => void openBoxWorkflow(box)}
                            >
                              Checkoff / Return
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {result.assets.length > 0 && (
                    <div class="scanner-result-group">
                      <div class="scanner-group-title">
                        <Wrench size={14} /> Serialized Equipment ({result.assets.length})
                      </div>
                      {result.assets.map((asset) => (
                        <div key={asset.id} class="scanner-result-row">
                          <div>
                            <strong>{asset.name}</strong>
                            <div class="text-muted">
                              S/N: <span class="tabular-nums">{asset.serial_number}</span> · {asset.customer_name} ({asset.site_name})
                            </div>
                          </div>
                          {onSelectAsset && (
                            <button
                              type="button"
                              class="btn btn-primary btn-sm"
                              onClick={() => {
                                void stopCamera();
                                onSelectAsset(asset);
                                onClose();
                              }}
                            >
                              Open
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {result.materials.length > 0 && (
                    <div class="scanner-result-group">
                      <div class="scanner-group-title">
                        <Package size={14} /> Catalog MPNs ({result.materials.length})
                      </div>
                      {result.materials.map((mat) => (
                        <div key={mat.id} class="scanner-result-row">
                          <div>
                            <strong>
                              {mat.part_number ? <span class="mono-num">{mat.part_number} · </span> : null}
                              {mat.name}
                            </strong>
                            <div class="text-muted tabular-nums">
                              {[
                                mat.supplier || "",
                                mat.unit_cost != null ? `$${Number(mat.unit_cost).toFixed(2)}/${mat.unit}` : "",
                                `${mat.in_stock} in stock`,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </div>
                          </div>
                          {onSelectMaterial && (
                            <button
                              type="button"
                              class="btn btn-primary btn-sm"
                              onClick={() => {
                                void stopCamera();
                                onSelectMaterial(mat);
                                onClose();
                              }}
                            >
                              Use Catalog
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
