import { useEffect, useRef } from "preact/hooks";
import {
  pushBackHandler,
  registerHistoryLayer,
  type BackHandlerFn,
} from "../../lib/backNavigation";

export interface UseBackLayerOptions {
  open: boolean;
  id?: string;
  onClose: () => void;
  disabled?: boolean;
  pushHistory?: boolean;
  lockScroll?: boolean;
  stopMedia?: () => void;
  closeOnEscape?: boolean;
}

/**
 * Wires any UI overlay (modal, drawer, lightbox, scanner, camera viewfinder) into
 * the LIFO `window.__rikinHandleBack` bridge, browser history layer stack, ref-counted
 * body scroll lock, and optional Escape key handling.
 */
export function useBackLayer({
  open,
  id,
  onClose,
  disabled = false,
  pushHistory = true,
  lockScroll = true,
  stopMedia,
  closeOnEscape = true,
}: UseBackLayerOptions): void {
  const onCloseRef = useRef(onClose);
  const disabledRef = useRef(disabled);
  const stopMediaRef = useRef(stopMedia);
  onCloseRef.current = onClose;
  disabledRef.current = disabled;
  stopMediaRef.current = stopMedia;

  useEffect(() => {
    if (!open) return;

    const cleanupLayer = registerHistoryLayer({
      id,
      pushHistory,
      lockScroll,
      stopMedia: () => stopMediaRef.current?.(),
      onClose: () => {
        if (disabledRef.current) return;
        stopMediaRef.current?.();
        onCloseRef.current();
      },
      priorityHandler: () => {
        if (disabledRef.current) return true; // Layer is busy, still consume Back instead of navigating underneath
        stopMediaRef.current?.();
        onCloseRef.current();
        return true;
      },
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (!closeOnEscape) return;
      if (e.key === "Escape" && !disabledRef.current) {
        e.preventDefault();
        stopMediaRef.current?.();
        onCloseRef.current();
      }
    };

    if (closeOnEscape) {
      window.addEventListener("keydown", onKeyDown);
    }

    return () => {
      if (closeOnEscape) {
        window.removeEventListener("keydown", onKeyDown);
      }
      cleanupLayer();
    };
  }, [open, id, pushHistory, lockScroll, closeOnEscape]);
}

/**
 * Registers a non-modal Priority 2 / Priority 3 back handler (such as a nested detail view
 * returning to its parent route, or stopping active voice dictation).
 */
export function useBackHandler(active: boolean, handler: BackHandlerFn): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!active) return;
    return pushBackHandler(() => handlerRef.current());
  }, [active]);
}
