import { useEffect, useId, useRef, useState } from "preact/hooks";
import { Camera, Package, QrCode, Search, Wrench, X } from "lucide-preact";
import { api } from "../api";
import type { Asset, Material } from "../types";

interface ScanResult {
  code: string;
  assets: Asset[];
  materials: Material[];
}

export function BarcodeScannerModal({
  onClose,
  onSelectAsset,
  onSelectMaterial,
}: {
  onClose: () => void;
  onSelectAsset?: (asset: Asset) => void;
  onSelectMaterial?: (material: Material) => void;
}) {
  const readerDomId = `qr-reader-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [manualCode, setManualCode] = useState("");
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<ScanResult | null>(null);
  const scannerRef = useRef<{ stop: () => Promise<void>; clear: () => void } | null>(null);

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
    try {
      const data = await api<ScanResult>("GET", `/api/lookup/scan?code=${encodeURIComponent(trimmed)}`);
      setResult(data);
    } catch (err) {
      setCameraError((err as Error).message || "Lookup failed");
    } finally {
      setSearching(false);
    }
  };

  const startCamera = async () => {
    setCameraError(null);
    setCameraActive(true);
    try {
      const { Html5Qrcode } = await import("html5-qrcode");
      const scanner = new Html5Qrcode(readerDomId);
      scannerRef.current = scanner;
      await scanner.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: { width: 240, height: 150 } },
        (decodedText) => {
          void stopCamera();
          void lookupCode(decodedText);
        },
        () => {
          // Ignore per-frame non-match scans
        },
      );
    } catch (err) {
      setCameraActive(false);
      setCameraError(
        err instanceof Error && err.message
          ? `Camera unavailable (${err.message}). Enter a serial number or SKU manually below.`
          : "Camera unavailable in this browser. Enter a serial number or SKU manually below.",
      );
    }
  };

  const handleManualSubmit = (e: Event) => {
    e.preventDefault();
    void lookupCode(manualCode);
  };

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal scanner-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>
            <QrCode size={18} style={{ verticalAlign: "-3px", marginRight: "6px" }} />
            Scan Equipment or Part SKU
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
            {!cameraActive ? (
              <button type="button" class="btn btn-primary scanner-start-btn" onClick={() => void startCamera()}>
                <Camera size={16} /> Start Camera Scanner
              </button>
            ) : (
              <button type="button" class="btn btn-sm" onClick={() => void stopCamera()}>
                Stop Camera
              </button>
            )}
          </div>

          {cameraError && <p class="text-muted scanner-error">{cameraError}</p>}

          <form class="scanner-manual-form" onSubmit={handleManualSubmit}>
            <input
              type="text"
              value={manualCode}
              onInput={(e) => setManualCode((e.target as HTMLInputElement).value)}
              placeholder="Or enter serial number / SKU (e.g. FLT-1001)..."
              autoFocus
            />
            <button type="submit" class="btn btn-primary" disabled={!manualCode.trim() || searching}>
              <Search size={15} /> {searching ? "Looking up..." : "Lookup"}
            </button>
          </form>

          {result && (
            <div class="scanner-results">
              {result.assets.length === 0 && result.materials.length === 0 ? (
                <div class="empty-state">No equipment serial or material SKU matched "{result.code}".</div>
              ) : (
                <>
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
                        <Package size={14} /> Inventory Parts / SKUs ({result.materials.length})
                      </div>
                      {result.materials.map((mat) => (
                        <div key={mat.id} class="scanner-result-row">
                          <div>
                            <strong>{mat.name}</strong>
                            <div class="text-muted tabular-nums">
                              {mat.sku ? `SKU: ${mat.sku} · ` : ""}${mat.unit_cost.toFixed(2)}/{mat.unit} · {mat.in_stock} in stock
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
                              Use Part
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
