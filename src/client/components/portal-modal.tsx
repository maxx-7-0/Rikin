import type { ComponentChildren } from "preact";
import { createPortal } from "preact/compat";
import { AlertTriangle, X } from "lucide-preact";
import { useBackLayer } from "../hooks/use-back-layer";

export interface PortalModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  busy?: boolean;
  error?: string | null;
  size?: "sm" | "md" | "lg";
  children: ComponentChildren;
  footer?: ComponentChildren;
  testId?: string;
}

/**
 * Top-level portal modal mounted into `document.body` so it always stacks above
 * sticky headers, Field HUD bars, and mobile bottom navigation.
 */
export function PortalModal({
  open,
  title,
  subtitle,
  onClose,
  busy = false,
  error = null,
  size = "md",
  children,
  footer,
  testId,
}: PortalModalProps) {
  useBackLayer({
    open,
    id: testId || "portal-modal",
    disabled: busy,
    onClose,
  });

  if (!open || typeof document === "undefined") return null;

  const maxWidth = size === "sm" ? "440px" : size === "lg" ? "760px" : "580px";

  const content = (
    <div
      class="modal-overlay portal-modal-overlay"
      role="presentation"
      data-testid={testId ? `${testId}-backdrop` : undefined}
      style={{ zIndex: "var(--z-modal-portal)" }}
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        class={`modal portal-modal portal-modal-${size}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid={testId}
        style={{ maxWidth, width: "100%" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="modal-header">
          <div>
            <h2>{title}</h2>
            {subtitle && (
              <p class="text-muted" style={{ fontSize: "12.5px", margin: "2px 0 0" }}>
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            class="btn-icon"
            aria-label="Close modal"
            disabled={busy}
            onClick={() => {
              if (!busy) onClose();
            }}
          >
            <X size={18} />
          </button>
        </div>

        <div class="modal-body">
          {error && (
            <div class="portal-modal-error" role="alert">
              <AlertTriangle size={15} />
              <span>{error}</span>
            </div>
          )}
          {children}
        </div>

        {footer && <div class="modal-footer">{footer}</div>}
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
