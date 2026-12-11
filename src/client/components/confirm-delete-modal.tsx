import { useEffect, useState } from "preact/hooks";
import { AlertTriangle, Trash2, X } from "lucide-preact";

export interface ConfirmDeleteModalProps {
  title: string;
  itemName: string;
  description?: string;
  confirmLabel?: string;
  countdownSeconds?: number;
  busy?: boolean;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
}

export function ConfirmDeleteModal({
  title,
  itemName,
  description,
  confirmLabel = "Remove",
  countdownSeconds = 3,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDeleteModalProps) {
  const [secondsLeft, setSecondsLeft] = useState(countdownSeconds);

  useEffect(() => {
    setSecondsLeft(countdownSeconds);
    if (countdownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [title, itemName, countdownSeconds]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onCancel]);

  const progressPct =
    countdownSeconds > 0
      ? Math.min(100, Math.max(0, ((countdownSeconds - secondsLeft) / countdownSeconds) * 100))
      : 100;

  return (
    <div class="modal-overlay" onClick={() => !busy && onCancel()}>
      <div
        class="modal modal-sm confirm-delete-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-delete-title"
        aria-describedby="confirm-delete-desc"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="modal-header">
          <div class="confirm-delete-heading">
            <span class="confirm-delete-icon" aria-hidden="true">
              <AlertTriangle size={18} />
            </span>
            <h2 id="confirm-delete-title">{title}</h2>
          </div>
          <button
            type="button"
            class="btn-icon"
            disabled={busy}
            aria-label="Cancel removal"
            onClick={onCancel}
          >
            <X size={16} />
          </button>
        </div>

        <div class="confirm-delete-body" id="confirm-delete-desc">
          <p>
            Are you sure you want to permanently remove <strong>{itemName}</strong>?
          </p>
          {description && <p class="text-muted confirm-delete-sub">{description}</p>}

          <div class="confirm-timer-box" aria-live="polite">
            <div class="confirm-timer-row">
              <span>
                {secondsLeft > 0
                  ? `Safety delay active — confirm unlocks in ${secondsLeft}s`
                  : "Confirmation unlocked — ready to remove."}
              </span>
              <strong class="mono-num tabular-nums">{secondsLeft}s</strong>
            </div>
            <div class="confirm-timer-track" aria-hidden="true">
              <div class="confirm-timer-fill" style={{ width: `${progressPct}%` }} />
            </div>
          </div>
        </div>

        <div class="modal-footer">
          <button type="button" class="btn" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-danger confirm-delete-btn"
            disabled={busy || secondsLeft > 0}
            onClick={() => void onConfirm()}
          >
            <Trash2 size={14} />
            {busy
              ? "Removing..."
              : secondsLeft > 0
                ? `${confirmLabel} (${secondsLeft}s)`
                : `Confirm ${confirmLabel}`}
          </button>
        </div>
      </div>
    </div>
  );
}
