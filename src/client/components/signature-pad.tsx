import { createPortal } from "preact/compat";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { Check, CloudOff, Eraser, Maximize2, PenTool, RotateCcw, Trash2, X } from "lucide-preact";
import { useBackLayer } from "../hooks/use-back-layer";
import type { JobSignature } from "../types";

interface Point {
  x: number;
  y: number;
}

type Stroke = Point[];

interface SignaturePadProps {
  signature?: JobSignature | null;
  defaultSignerName?: string;
  disabled?: boolean;
  compact?: boolean;
  canClear?: boolean;
  onSave: (payload: { signer_name: string; signature_data: string; signed_at?: string }) => Promise<void>;
  onClear?: () => Promise<void>;
  onDraftChange?: (draft: { signer_name: string; signature_data: string } | null) => void;
}

function cloneStrokes(strokes: Stroke[]): Stroke[] {
  return strokes.map((stroke) => stroke.map((pt) => ({ x: pt.x, y: pt.y })));
}

/**
 * Uniformly remaps stroke coordinates from one CSS pixel space to another
 * while preserving exact aspect ratio so handwriting is never stretched or clipped
 * across window resizes, portrait <-> landscape rotations, or inline -> full-screen transitions.
 */
function remapStrokes(
  strokes: Stroke[],
  fromW: number,
  fromH: number,
  toW: number,
  toH: number
): Stroke[] {
  if (!strokes.length || fromW <= 0 || fromH <= 0 || toW <= 0 || toH <= 0) {
    return cloneStrokes(strokes);
  }
  if (Math.abs(fromW - toW) < 1 && Math.abs(fromH - toH) < 1) {
    return cloneStrokes(strokes);
  }
  const scale = Math.min(toW / fromW, toH / fromH);
  const ox = (toW - fromW * scale) / 2;
  const oy = (toH - fromH * scale) / 2;
  return strokes.map((stroke) =>
    stroke.map((pt) => ({
      x: pt.x * scale + ox,
      y: pt.y * scale + oy,
    }))
  );
}

function renderStrokes(
  canvas: HTMLCanvasElement,
  strokes: Stroke[],
  cssWidth: number,
  cssHeight: number,
  lineWidth: number
): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  canvas.width = Math.max(1, Math.round(cssWidth * dpr));
  canvas.height = Math.max(1, Math.round(cssHeight * dpr));

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#0f172a";
  ctx.lineWidth = lineWidth;

  for (const stroke of strokes) {
    if (!stroke.length) continue;
    ctx.beginPath();
    if (stroke.length === 1) {
      const pt = stroke[0];
      ctx.moveTo(pt.x, pt.y);
      ctx.lineTo(pt.x + 0.01, pt.y + 0.01);
      ctx.stroke();
      continue;
    }
    ctx.moveTo(stroke[0].x, stroke[0].y);
    for (let i = 1; i < stroke.length; i++) {
      const prev = stroke[i - 1];
      const curr = stroke[i];
      const midX = (prev.x + curr.x) / 2;
      const midY = (prev.y + curr.y) / 2;
      ctx.quadraticCurveTo(prev.x, prev.y, midX, midY);
      ctx.lineTo(curr.x, curr.y);
    }
    ctx.stroke();
  }
}

export function SignaturePad({
  signature,
  defaultSignerName = "",
  disabled = false,
  compact = false,
  canClear = true,
  onSave,
  onClear,
  onDraftChange,
}: SignaturePadProps) {
  const [editing, setEditing] = useState(!signature);
  const [fullScreen, setFullScreen] = useState(false);
  const [signerName, setSignerName] = useState(signature?.signer_name || defaultSignerName);
  const [hasStrokes, setHasStrokes] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const inlineCanvasRef = useRef<HTMLCanvasElement>(null);
  const fsCanvasRef = useRef<HTMLCanvasElement>(null);
  const fsStageRef = useRef<HTMLDivElement>(null);

  const strokesRef = useRef<Stroke[]>([]);
  const activeSpaceRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const preFsSnapshotRef = useRef<{ strokes: Stroke[]; space: { w: number; h: number }; name: string } | null>(null);

  const drawingRef = useRef(false);
  const currentStrokeRef = useRef<Stroke | null>(null);
  const lastPointRef = useRef<Point | null>(null);

  useEffect(() => {
    if (signature) {
      setEditing(false);
      setFullScreen(false);
      setSignerName(signature.signer_name || defaultSignerName);
      strokesRef.current = [];
      activeSpaceRef.current = { w: 0, h: 0 };
      setHasStrokes(false);
      setConfirmClear(false);
      onDraftChange?.(null);
    } else {
      setEditing(true);
      setSignerName((prev) => prev || defaultSignerName);
    }
  }, [signature?.id, signature?.signed_at, signature?.signature_data, defaultSignerName]);

  const syncInlineCanvas = useCallback(() => {
    const canvas = inlineCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cssWidth = Math.max(220, Math.round(rect.width || 420));
    const cssHeight = compact ? 132 : 164;
    canvas.style.height = `${cssHeight}px`;

    if (strokesRef.current.length && activeSpaceRef.current.w > 0 && activeSpaceRef.current.h > 0) {
      strokesRef.current = remapStrokes(
        strokesRef.current,
        activeSpaceRef.current.w,
        activeSpaceRef.current.h,
        cssWidth,
        cssHeight
      );
    }
    activeSpaceRef.current = { w: cssWidth, h: cssHeight };
    renderStrokes(canvas, strokesRef.current, cssWidth, cssHeight, 2.4);
  }, [compact]);

  const syncFullScreenCanvas = useCallback(() => {
    const canvas = fsCanvasRef.current;
    const stage = fsStageRef.current;
    if (!canvas || !stage) return;
    const rect = stage.getBoundingClientRect();
    const cssWidth = Math.max(240, Math.floor(rect.width));
    const cssHeight = Math.max(180, Math.floor(rect.height));

    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;

    if (strokesRef.current.length && activeSpaceRef.current.w > 0 && activeSpaceRef.current.h > 0) {
      strokesRef.current = remapStrokes(
        strokesRef.current,
        activeSpaceRef.current.w,
        activeSpaceRef.current.h,
        cssWidth,
        cssHeight
      );
    }
    activeSpaceRef.current = { w: cssWidth, h: cssHeight };
    renderStrokes(canvas, strokesRef.current, cssWidth, cssHeight, 2.8);
  }, []);

  useEffect(() => {
    if (!editing || fullScreen) return;
    const raf = window.requestAnimationFrame(() => syncInlineCanvas());
    const onResize = () => syncInlineCanvas();
    window.addEventListener("resize", onResize);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
    };
  }, [editing, fullScreen, syncInlineCanvas]);

  useEffect(() => {
    if (!fullScreen) return;
    const raf = window.requestAnimationFrame(() => syncFullScreenCanvas());

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && fsStageRef.current) {
      ro = new ResizeObserver(() => {
        syncFullScreenCanvas();
      });
      ro.observe(fsStageRef.current);
    }

    const onViewportChange = () => {
      window.requestAnimationFrame(() => syncFullScreenCanvas());
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("orientationchange", onViewportChange);

    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("orientationchange", onViewportChange);
    };
  }, [fullScreen, syncFullScreenCanvas]);

  const handleCancelFullScreen = useCallback(() => {
    if (saving) return;
    const snap = preFsSnapshotRef.current;
    if (snap) {
      strokesRef.current = cloneStrokes(snap.strokes);
      activeSpaceRef.current = { ...snap.space };
      setSignerName(snap.name);
      setHasStrokes(snap.strokes.length > 0);
      preFsSnapshotRef.current = null;
    }
    setLocalError(null);
    setFullScreen(false);
  }, [saving]);

  useBackLayer({
    open: fullScreen,
    id: "signature-pad-fullscreen",
    onClose: handleCancelFullScreen,
    disabled: saving,
    lockScroll: true,
    closeOnEscape: true,
  });

  const emitDraft = (nextName: string, drawn: boolean, targetCanvas?: HTMLCanvasElement | null) => {
    if (!onDraftChange) return;
    const canvas = targetCanvas || (fullScreen ? fsCanvasRef.current : inlineCanvasRef.current);
    if (!drawn || !nextName.trim() || !canvas) {
      onDraftChange(null);
      return;
    }
    onDraftChange({
      signer_name: nextName.trim(),
      signature_data: canvas.toDataURL("image/png"),
    });
  };

  const getLocalCoords = (canvas: HTMLCanvasElement, e: PointerEvent): Point => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  };

  const makePointerHandlers = (isFs: boolean) => {
    const getCanvas = () => (isFs ? fsCanvasRef.current : inlineCanvasRef.current);
    const lineWidth = isFs ? 2.8 : 2.4;

    const onPointerDown = (e: PointerEvent) => {
      if (disabled || saving) return;
      const canvas = getCanvas();
      if (!canvas) return;
      e.preventDefault();
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unsupported
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const pt = getLocalCoords(canvas, e);
      const stroke: Stroke = [pt];
      strokesRef.current.push(stroke);
      currentStrokeRef.current = stroke;
      drawingRef.current = true;
      lastPointRef.current = pt;

      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#0f172a";
      ctx.lineWidth = lineWidth;
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.lineTo(pt.x + 0.01, pt.y + 0.01);
      ctx.stroke();

      if (!hasStrokes) {
        setHasStrokes(true);
      }
      setLocalError(null);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!drawingRef.current || disabled || saving) return;
      const canvas = getCanvas();
      const ctx = canvas?.getContext("2d");
      const prev = lastPointRef.current;
      if (!canvas || !ctx || !prev) return;
      e.preventDefault();

      const pt = getLocalCoords(canvas, e);
      const midX = (prev.x + pt.x) / 2;
      const midY = (prev.y + pt.y) / 2;

      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#0f172a";
      ctx.lineWidth = lineWidth;
      ctx.beginPath();
      ctx.moveTo(prev.x, prev.y);
      ctx.quadraticCurveTo(prev.x, prev.y, midX, midY);
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();

      currentStrokeRef.current?.push(pt);
      lastPointRef.current = pt;
    };

    const onPointerEnd = (e: PointerEvent) => {
      if (!drawingRef.current) return;
      drawingRef.current = false;
      lastPointRef.current = null;
      currentStrokeRef.current = null;
      const canvas = getCanvas();
      try {
        canvas?.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
      emitDraft(signerName, strokesRef.current.length > 0, canvas);
    };

    return { onPointerDown, onPointerMove, onPointerEnd };
  };

  const inlineHandlers = makePointerHandlers(false);
  const fsHandlers = makePointerHandlers(true);

  const handleOpenFullScreen = () => {
    if (disabled || saving) return;
    preFsSnapshotRef.current = {
      strokes: cloneStrokes(strokesRef.current),
      space: { ...activeSpaceRef.current },
      name: signerName,
    };
    setEditing(true);
    setLocalError(null);
    setFullScreen(true);
  };

  const handleClearCanvas = () => {
    strokesRef.current = [];
    setHasStrokes(false);
    setLocalError(null);
    onDraftChange?.(null);
    if (fullScreen) {
      syncFullScreenCanvas();
    } else {
      syncInlineCanvas();
    }
  };

  const handleSave = async (fromFullScreen = false) => {
    if (disabled || saving) return;
    const cleanName = signerName.trim();
    if (!cleanName) {
      setLocalError("Enter signer's name before saving.");
      return;
    }
    const canvas = fromFullScreen ? fsCanvasRef.current : inlineCanvasRef.current;
    if (!hasStrokes || !strokesRef.current.length || !canvas) {
      setLocalError("Have the customer sign on the pad above.");
      return;
    }
    setSaving(true);
    setLocalError(null);
    try {
      const signatureData = canvas.toDataURL("image/png");
      await onSave({
        signer_name: cleanName,
        signature_data: signatureData,
        signed_at: new Date().toISOString(),
      });
      strokesRef.current = [];
      preFsSnapshotRef.current = null;
      setHasStrokes(false);
      setFullScreen(false);
      setEditing(false);
      onDraftChange?.(null);
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleClearSaved = async () => {
    if (!onClear || saving) return;
    setSaving(true);
    setLocalError(null);
    try {
      await onClear();
      strokesRef.current = [];
      setHasStrokes(false);
      setConfirmClear(false);
      setEditing(true);
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const fullScreenOverlay =
    fullScreen && typeof document !== "undefined"
      ? createPortal(
          <div
            class="sig-fullscreen-overlay"
            role="dialog"
            aria-modal="true"
            aria-label="Full-screen customer signature pad"
          >
            <header class="sig-fullscreen-bar">
              <button
                type="button"
                class="btn btn-sm sig-fs-btn"
                disabled={saving}
                onClick={handleCancelFullScreen}
              >
                <X size={16} /> Cancel
              </button>

              <label class="sig-fs-name-field">
                <span class="sr-only">Signer Name</span>
                <input
                  type="text"
                  disabled={disabled || saving}
                  placeholder="Customer full name..."
                  value={signerName}
                  onInput={(e) => {
                    const next = (e.target as HTMLInputElement).value;
                    setSignerName(next);
                    setLocalError(null);
                  }}
                />
              </label>

              <button
                type="button"
                class="btn btn-sm sig-fs-btn"
                disabled={disabled || saving || !hasStrokes}
                onClick={handleClearCanvas}
              >
                <Eraser size={15} /> Clear
              </button>
            </header>

            <div class="sig-fullscreen-stage" ref={fsStageRef}>
              <canvas
                ref={fsCanvasRef}
                class="sig-fullscreen-canvas"
                onPointerDown={fsHandlers.onPointerDown}
                onPointerMove={fsHandlers.onPointerMove}
                onPointerUp={fsHandlers.onPointerEnd}
                onPointerCancel={fsHandlers.onPointerEnd}
              />
              <div class="sig-fullscreen-baseline" aria-hidden="true">
                <span class="sig-fullscreen-baseline-label">Sign above the line</span>
              </div>
            </div>

            <footer class="sig-fullscreen-footer">
              <div class="sig-fullscreen-status">
                {localError ? (
                  <span class="signature-error">{localError}</span>
                ) : (
                  <span class="sig-fullscreen-hint">
                    {!signerName.trim()
                      ? "Enter signer name to save"
                      : hasStrokes
                        ? "Tap Done to save signature to ticket"
                        : "Use finger, stylus, or mouse to sign"}
                  </span>
                )}
              </div>
              <button
                type="button"
                class="btn btn-primary sig-fs-done-btn"
                disabled={disabled || saving || !hasStrokes || !signerName.trim()}
                onClick={() => void handleSave(true)}
              >
                <Check size={16} /> {saving ? "Saving..." : "Done"}
              </button>
            </footer>
          </div>,
          document.body
        )
      : null;

  if (signature && !editing) {
    return (
      <>
        <div class="signature-preview-card">
          <div class="signature-preview-img-wrap">
            <img
              src={signature.signature_data}
              alt={`Customer signature from ${signature.signer_name}`}
              class="signature-preview-img"
            />
          </div>
          <div class="signature-preview-meta">
            <div class="signature-preview-signer">
              <strong>Signed by {signature.signer_name}</strong>
              {signature.pending && (
                <span class="badge badge-warning">
                  <CloudOff size={11} /> Pending Sync
                </span>
              )}
            </div>
            <span class="text-muted">
              {signature.signed_at ? new Date(signature.signed_at).toLocaleString() : "Captured"}
            </span>
          </div>
          {localError && <div class="signature-error">{localError}</div>}
          {!disabled && (
            <div class="signature-actions">
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => {
                  strokesRef.current = [];
                  setEditing(true);
                  setHasStrokes(false);
                  setConfirmClear(false);
                }}
              >
                <RotateCcw size={13} /> Re-sign
              </button>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => {
                  strokesRef.current = [];
                  setHasStrokes(false);
                  setConfirmClear(false);
                  handleOpenFullScreen();
                }}
              >
                <Maximize2 size={13} /> Full Screen
              </button>
              {canClear && onClear && !signature.pending && (
                confirmClear ? (
                  <span class="inline-confirm-group">
                    <button
                      type="button"
                      class="btn btn-sm btn-danger"
                      disabled={saving}
                      onClick={() => void handleClearSaved()}
                    >
                      {saving ? "Clearing..." : "Confirm"}
                    </button>
                    <button type="button" class="btn btn-sm" onClick={() => setConfirmClear(false)}>
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => setConfirmClear(true)}
                  >
                    <Trash2 size={13} /> Clear
                  </button>
                )
              )}
            </div>
          )}
        </div>
        {fullScreenOverlay}
      </>
    );
  }

  return (
    <>
      <div class="signature-pad-panel">
        <div class="signature-name-row">
          <label class="signature-field-label">
            <span>Signer Name</span>
            <input
              type="text"
              disabled={disabled}
              placeholder="Customer full name..."
              value={signerName}
              onInput={(e) => {
                const next = (e.target as HTMLInputElement).value;
                setSignerName(next);
                emitDraft(next, hasStrokes, inlineCanvasRef.current);
              }}
            />
          </label>
        </div>

        <div class="signature-canvas-wrap">
          <div class="signature-canvas-topbar">
            <div class="signature-canvas-hint">
              <PenTool size={12} /> Sign inside box (finger, stylus, or mouse)
            </div>
            {!disabled && (
              <button
                type="button"
                class="sig-expand-btn"
                onClick={handleOpenFullScreen}
                title="Open full-screen signature pad"
              >
                <Maximize2 size={13} /> Full Screen
              </button>
            )}
          </div>
          <canvas
            ref={inlineCanvasRef}
            class="signature-canvas"
            onPointerDown={inlineHandlers.onPointerDown}
            onPointerMove={inlineHandlers.onPointerMove}
            onPointerUp={inlineHandlers.onPointerEnd}
            onPointerCancel={inlineHandlers.onPointerEnd}
          />
          <div class="signature-baseline" aria-hidden="true" />
        </div>

        {localError && <div class="signature-error">{localError}</div>}

        <div class="signature-actions">
          <button
            type="button"
            class="btn btn-sm"
            disabled={disabled || !hasStrokes}
            onClick={handleClearCanvas}
          >
            <Eraser size={13} /> Clear Pad
          </button>
          {!disabled && (
            <button
              type="button"
              class="btn btn-sm"
              onClick={handleOpenFullScreen}
            >
              <Maximize2 size={13} /> Full Screen
            </button>
          )}
          {signature && (
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => {
                strokesRef.current = [];
                setHasStrokes(false);
                setEditing(false);
                onDraftChange?.(null);
              }}
            >
              Cancel
            </button>
          )}
          <button
            type="button"
            class="btn btn-sm btn-primary"
            disabled={disabled || saving || !hasStrokes || !signerName.trim()}
            onClick={() => void handleSave(false)}
          >
            <Check size={14} /> {saving ? "Saving..." : "Save Signature"}
          </button>
        </div>
      </div>
      {fullScreenOverlay}
    </>
  );
}
