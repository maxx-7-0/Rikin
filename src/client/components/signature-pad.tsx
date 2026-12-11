import { useEffect, useRef, useState } from "preact/hooks";
import { Check, CloudOff, Eraser, PenTool, RotateCcw, Trash2 } from "lucide-preact";
import type { JobSignature } from "../types";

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
  const [signerName, setSignerName] = useState(signature?.signer_name || defaultSignerName);
  const [hasStrokes, setHasStrokes] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (signature) {
      setEditing(false);
      setSignerName(signature.signer_name || defaultSignerName);
      setHasStrokes(false);
      setConfirmClear(false);
      onDraftChange?.(null);
    } else {
      setEditing(true);
      setSignerName((prev) => prev || defaultSignerName);
    }
  }, [signature?.id, signature?.signed_at, signature?.signature_data, defaultSignerName]);

  const initCanvas = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cssWidth = Math.max(240, Math.round(rect.width || 420));
    const cssHeight = compact ? 132 : 164;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    canvas.width = cssWidth * dpr;
    canvas.height = cssHeight * dpr;
    canvas.style.height = `${cssHeight}px`;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = 2.4;
    ctx.clearRect(0, 0, cssWidth, cssHeight);
  };

  useEffect(() => {
    if (!editing) return;
    const raf = window.requestAnimationFrame(() => initCanvas());
    return () => window.cancelAnimationFrame(raf);
  }, [editing, compact]);

  const emitDraft = (nextName: string, drawn: boolean) => {
    if (!onDraftChange) return;
    if (!drawn || !nextName.trim() || !canvasRef.current) {
      onDraftChange(null);
      return;
    }
    onDraftChange({
      signer_name: nextName.trim(),
      signature_data: canvasRef.current.toDataURL("image/png"),
    });
  };

  const getLocalCoords = (e: PointerEvent): { x: number; y: number } => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  };

  const handlePointerDown = (e: PointerEvent) => {
    if (disabled) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    e.preventDefault();
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const pt = getLocalCoords(e);
    drawingRef.current = true;
    lastPointRef.current = pt;

    ctx.beginPath();
    ctx.moveTo(pt.x, pt.y);
    ctx.lineTo(pt.x + 0.01, pt.y + 0.01);
    ctx.stroke();

    if (!hasStrokes) {
      setHasStrokes(true);
    }
    setLocalError(null);
  };

  const handlePointerMove = (e: PointerEvent) => {
    if (!drawingRef.current || disabled) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    const prev = lastPointRef.current;
    if (!canvas || !ctx || !prev) return;
    e.preventDefault();
    const pt = getLocalCoords(e);
    const midX = (prev.x + pt.x) / 2;
    const midY = (prev.y + pt.y) / 2;
    ctx.beginPath();
    ctx.moveTo(prev.x, prev.y);
    ctx.quadraticCurveTo(prev.x, prev.y, midX, midY);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
    lastPointRef.current = pt;
  };

  const handlePointerEnd = (e: PointerEvent) => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    lastPointRef.current = null;
    try {
      canvasRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore
    }
    emitDraft(signerName, true);
  };

  const handleClearCanvas = () => {
    initCanvas();
    setHasStrokes(false);
    setLocalError(null);
    onDraftChange?.(null);
  };

  const handleSave = async () => {
    if (disabled || saving) return;
    const cleanName = signerName.trim();
    if (!cleanName) {
      setLocalError("Enter signer's name before saving.");
      return;
    }
    if (!hasStrokes || !canvasRef.current) {
      setLocalError("Have the customer sign on the pad above.");
      return;
    }
    setSaving(true);
    setLocalError(null);
    try {
      const signatureData = canvasRef.current.toDataURL("image/png");
      await onSave({
        signer_name: cleanName,
        signature_data: signatureData,
        signed_at: new Date().toISOString(),
      });
      setHasStrokes(false);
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
      setConfirmClear(false);
      setEditing(true);
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  if (signature && !editing) {
    return (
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
                setEditing(true);
                setHasStrokes(false);
                setConfirmClear(false);
              }}
            >
              <RotateCcw size={13} /> Re-sign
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
    );
  }

  return (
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
              emitDraft(next, hasStrokes);
            }}
          />
        </label>
      </div>

      <div class="signature-canvas-wrap">
        <div class="signature-canvas-hint">
          <PenTool size={12} /> Sign inside box (finger, stylus, or mouse)
        </div>
        <canvas
          ref={canvasRef}
          class="signature-canvas"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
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
        {signature && (
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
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
          onClick={() => void handleSave()}
        >
          <Check size={14} /> {saving ? "Saving..." : "Save Signature"}
        </button>
      </div>
    </div>
  );
}
