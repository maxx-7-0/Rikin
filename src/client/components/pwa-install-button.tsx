import { useState } from "preact/hooks";
import { Download, Share, X } from "lucide-preact";
import { usePWAInstall } from "../hooks/use-pwa-install";

export function PWAInstallButton({ compact = false }: { compact?: boolean }) {
  const { canInstall, isInstalled, isIOS, promptInstall } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) return null;
  if (!canInstall && !isIOS) return null;

  return (
    <>
      <button
        type="button"
        class={compact ? "btn btn-sm pwa-install-btn" : "nav-item pwa-install-nav"}
        onClick={() => {
          if (canInstall) {
            void promptInstall();
          } else {
            setShowIOSGuide(true);
          }
        }}
      >
        <Download size={15} />
        <span>Install Field App</span>
      </button>

      {showIOSGuide && (
        <div class="modal-overlay" onClick={() => setShowIOSGuide(false)}>
          <div class="modal pwa-ios-modal" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>Install on iPhone / iPad</h2>
              <button type="button" class="btn-icon" aria-label="Close" onClick={() => setShowIOSGuide(false)}>
                <X size={18} />
              </button>
            </div>
            <div class="pwa-ios-steps">
              <p>Install OpenFieldService to your Home Screen for full-screen offline field mode:</p>
              <ol>
                <li>
                  Tap the <Share size={14} style={{ verticalAlign: "-2px" }} /> <strong>Share</strong> button in Safari.
                </li>
                <li>
                  Scroll down and tap <strong>Add to Home Screen</strong>.
                </li>
                <li>
                  Tap <strong>Add</strong> in the top-right corner.
                </li>
              </ol>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-primary" onClick={() => setShowIOSGuide(false)}>
                Got it
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
