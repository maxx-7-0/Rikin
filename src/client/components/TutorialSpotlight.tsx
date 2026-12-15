import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Compass,
  Sparkles,
  Trash2,
  X,
} from "lucide-preact";
import { useApp } from "../context";
import type { TutorialDemoRecords, TutorialTrackKey } from "../types";

interface SpotlightStep {
  id: string;
  selector: string;
  fallbackSelector?: string;
  title: string;
  description: string;
  hint?: string;
  route?: string;
  actionLabel?: string;
  onEnter?: () => void;
  onAction?: () => void;
}

interface TargetRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

const TRACK_LABELS: Record<TutorialTrackKey, string> = {
  technician: "Technician Walkthrough",
  dispatcher: "Dispatcher Walkthrough",
  admin: "Admin Walkthrough",
};

const PAD = 8;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function TutorialSpotlight({
  track,
  demoRecords,
  onOpenRapidIntake,
  onCloseRapidIntake,
  onOpenAdminPin,
  onComplete,
  onExit,
}: {
  track: TutorialTrackKey;
  demoRecords: TutorialDemoRecords;
  onOpenRapidIntake: () => void;
  onCloseRapidIntake: () => void;
  onOpenAdminPin: () => void;
  onComplete: (track: TutorialTrackKey, cleanupDemo: boolean) => Promise<void>;
  onExit: (cleanupDemo: boolean) => Promise<void>;
}) {
  const { navigate, getCoreFieldMeta } = useApp();
  const [stepIndex, setStepIndex] = useState(0);
  const [targetRect, setTargetRect] = useState<TargetRect | null>(null);
  const [busy, setBusy] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  // Dynamically read Pass 5 core_field_overrides display labels so tutorial instructions
  // always reflect Admin-renamed workspace fields.
  const customerNameLabel = getCoreFieldMeta("customer", "name").label;
  const notesLabel = getCoreFieldMeta("job", "notes").label;
  const statusLabel = getCoreFieldMeta("job", "status").label;
  const priorityLabel = getCoreFieldMeta("job", "priority").label;
  const partNumberLabel = getCoreFieldMeta("inventory", "part_number").label;

  const demoJobId = demoRecords.job_id;
  const demoJobIdent = demoRecords.job_identifier || "DEMO-JOB-01";
  const demoPartCode = demoRecords.part_unit_code || "DEMO-P-0001";

  const steps: SpotlightStep[] = useMemo(() => {
    if (track === "technician") {
      const jobPath = demoJobId ? `/jobs/${demoJobId}` : "/field";
      return [
        {
          id: "tech-open-job",
          selector: '[data-tour="job-equipment-tags"]',
          fallbackSelector: '[data-tour="nav-field"]',
          title: `View Assigned Demo Job (${demoJobIdent})`,
          description: `We opened your isolated demo work order (${demoJobIdent}) for ${customerNameLabel}: DEMO — Avery Brooks. Practice freely here — demo records never affect live analytics or real serial counters.`,
          hint: "You can also switch to Field HUD anytime for mobile-first status controls.",
          route: jobPath,
          actionLabel: demoJobId ? "Open Field HUD" : undefined,
          onAction: demoJobId ? () => navigate(`/field/${demoJobId}`) : undefined,
        },
        {
          id: "tech-inspect-equipment",
          selector: '[data-tour="job-equipment-tags"]',
          title: "Inspect Customer Equipment & Tags",
          description: `Review the assigned tags, ${customerNameLabel}, service address, linked DEMO Smart Refrigerator equipment details, and ${notesLabel} before starting work.`,
          hint: `Notice the ${priorityLabel} badge and tags attached to this work order.`,
          route: jobPath,
        },
        {
          id: "tech-scan-part",
          selector: '[data-tour="job-scan-part"]',
          fallbackSelector: '[data-tour="nav-scanner"]',
          title: `Scan ${demoPartCode} onto the Job`,
          description: `Click "Scan Part SKU" to scan or type your demo serialized unit ${demoPartCode} (${partNumberLabel}: DEMO-W10876600). Installing it logs parts usage without touching real warehouse counts.`,
          hint: `Tip: Type ${demoPartCode} in the scanner lookup if testing without a camera.`,
          route: jobPath,
        },
        {
          id: "tech-complete-job",
          selector: '[data-tour="job-status-select"]',
          title: `Mark ${demoJobIdent} Complete`,
          description: `Use the ${statusLabel} controls to progress the ticket from Confirmed → En Route → In Progress → Completed. When you finish, click "Finish & Clean Up" to remove all demo records.`,
          route: jobPath,
        },
      ];
    }

    if (track === "dispatcher") {
      return [
        {
          id: "disp-open-intake",
          selector: '[data-tour="rapid-intake-btn"]',
          title: "Open Rapid Intake (Alt + Shift + N)",
          description: `Click "Quick Intake" (or press Alt + Shift + N) to capture incoming phone calls or auto-fill tickets from PDF/screenshot dispatch sheets.`,
          hint: "Next step automatically opens the Rapid Intake drawer so you can inspect tags and fields.",
          onEnter: () => onCloseRapidIntake(),
          actionLabel: "Open Quick Intake",
          onAction: () => onOpenRapidIntake(),
        },
        {
          id: "disp-intake-tags",
          selector: '[data-tour="rapid-intake-tags"]',
          fallbackSelector: '[data-tour="rapid-intake-btn"]',
          title: "Create a Demo Ticket with Tags",
          description: `Select one or more Job Tags, fill in ${customerNameLabel} and ${notesLabel}, and click "Book Job Now". While Tutorial Mode is active, any ticket you create here is isolated inside your demo sandbox.`,
          hint: `Your seeded ${demoJobIdent} is already tagged and ready on today's Dispatch Board.`,
          onEnter: () => onOpenRapidIntake(),
        },
        {
          id: "disp-filter-tag",
          selector: '[data-tour="dispatch-tag-filter"]',
          title: "Filter the Dispatch Board by Tag",
          description: `Use the tag filter bar to narrow today's Dispatch Board (including ${demoJobIdent}) to specific job types, warranty calls, or urgency flags.`,
          route: "/dispatch",
          onEnter: () => onCloseRapidIntake(),
        },
        {
          id: "disp-assign-tech",
          selector: '[data-tour="dispatch-assign-tech"]',
          fallbackSelector: '[data-tour="dispatch-board-lanes"]',
          title: "Assign Ticket to a Technician",
          description: `Click ${demoJobIdent} (or drag a job card onto a technician lane) to assign a lead technician and update ${statusLabel} in real time.`,
          hint: "Click a job card on the board to open the quick-assign popover.",
          route: "/dispatch",
          onEnter: () => onCloseRapidIntake(),
        },
      ];
    }

    // Admin Track
    return [
      {
        id: "admin-open-settings",
        selector: '[data-tour="nav-settings"]',
        title: "Open Settings & Customization",
        description: "Workspace branding, AI providers, SMTP/SMS notifications, Browser Bridge profiles, and Tutorial Mode controls all live under Settings.",
        route: "/settings",
        onEnter: () => onCloseRapidIntake(),
      },
      {
        id: "admin-step-up-pin",
        selector: '[data-tour="admin-pin-unlock"]',
        fallbackSelector: '[data-tour="nav-settings"]',
        title: "Enter Admin Step-Up PIN (Sudo Mode)",
        description: "Sensitive workspace controls — including Tutorial Mode, Users & Roles, Fields & Tags, and credentials — are protected by your Admin Step-Up PIN.",
        hint: "Unlock once per session to edit protected settings, and lock anytime when stepping away.",
        route: "/settings",
        actionLabel: "Open PIN Prompt",
        onAction: () => onOpenAdminPin(),
      },
      {
        id: "admin-review-tabs",
        selector: '[data-tour="settings-customization-access"]',
        fallbackSelector: '[data-tour="nav-settings"]',
        title: "Review Fields & Tags and Users & Roles",
        description: "Use the Fields & Tags tab to rename core field labels, define custom fields, and manage color-coded tags. Use Users & Roles to control per-role permissions.",
        hint: `This walkthrough dynamically reads your live field labels (e.g. "${notesLabel}", "${statusLabel}").`,
        route: "/settings",
      },
      {
        id: "admin-preview-ai-importer",
        selector: '[data-tour="ai-invoice-importer-btn"]',
        fallbackSelector: '[data-tour="nav-materials"]',
        title: "Preview AI Invoice Importer",
        description: `On Materials & Vans, click "Upload Invoice PDF / Image" to parse distributor parts invoices with AI and batch-mint serialized P-xxxx units with full provenance.`,
        hint: "You can click Finish & Clean Up below to exit and wipe all demo sandbox data.",
        route: "/materials",
      },
    ];
  }, [
    track,
    demoJobId,
    demoJobIdent,
    demoPartCode,
    customerNameLabel,
    notesLabel,
    statusLabel,
    priorityLabel,
    partNumberLabel,
    navigate,
    onOpenRapidIntake,
    onCloseRapidIntake,
    onOpenAdminPin,
  ]);

  const activeStep = steps[clamp(stepIndex, 0, steps.length - 1)];

  // Reset step index if track changes
  useEffect(() => {
    setStepIndex(0);
  }, [track]);

  // Trigger route navigation / onEnter hooks when step changes
  useEffect(() => {
    if (!activeStep) return;
    if (activeStep.route && window.location.pathname !== activeStep.route) {
      navigate(activeStep.route);
    }
    if (activeStep.onEnter) {
      activeStep.onEnter();
    }
  }, [activeStep?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const measureTarget = useCallback(
    (scrollIntoViewIfNeeded = false) => {
      if (!activeStep) {
        setTargetRect(null);
        return;
      }
      const primary = document.querySelector(activeStep.selector) as HTMLElement | null;
      const fallback = activeStep.fallbackSelector
        ? (document.querySelector(activeStep.fallbackSelector) as HTMLElement | null)
        : null;
      const el = primary || fallback;
      if (!el) {
        setTargetRect(null);
        return;
      }

      if (scrollIntoViewIfNeeded) {
        try {
          el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
        } catch {
          // Ignore smooth-scroll fallback issues
        }
      }

      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setTargetRect(null);
        return;
      }
      setTargetRect({
        top: Math.max(0, rect.top - PAD),
        left: Math.max(0, rect.left - PAD),
        width: rect.width + PAD * 2,
        height: rect.height + PAD * 2,
      });
    },
    [activeStep],
  );

  // Measure on step change + delayed retries for async view renders + resize/scroll/DOM mutations
  useEffect(() => {
    measureTarget(true);
    const t1 = window.setTimeout(() => measureTarget(true), 120);
    const t2 = window.setTimeout(() => measureTarget(false), 380);
    const t3 = window.setTimeout(() => measureTarget(false), 800);

    let rafId = 0;
    const scheduleMeasure = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => measureTarget(false));
    };

    window.addEventListener("resize", scheduleMeasure);
    window.addEventListener("scroll", scheduleMeasure, true);
    const observer = new MutationObserver(scheduleMeasure);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener("resize", scheduleMeasure);
      window.removeEventListener("scroll", scheduleMeasure, true);
      observer.disconnect();
    };
  }, [measureTarget]);

  // Keyboard shortcuts: Escape to exit, ArrowRight/ArrowLeft to step when not inside an input
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      if (e.key === "Escape") {
        e.preventDefault();
        void handleExit(false);
        return;
      }
      if (inInput) return;
      if (e.key === "ArrowRight" && stepIndex < steps.length - 1) {
        e.preventDefault();
        setStepIndex((i) => Math.min(steps.length - 1, i + 1));
      } else if (e.key === "ArrowLeft" && stepIndex > 0) {
        e.preventDefault();
        setStepIndex((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [stepIndex, steps.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleExit = async (cleanupDemo: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      onCloseRapidIntake();
      await onExit(cleanupDemo);
    } finally {
      setBusy(false);
    }
  };

  const handleFinish = async (cleanupDemo: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      onCloseRapidIntake();
      await onComplete(track, cleanupDemo);
    } finally {
      setBusy(false);
    }
  };

  // Compute smart popover coordinates that stay comfortably inside the viewport
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const popWidth = Math.min(380, vw - 24);
  const popEstimatedHeight = 270;

  let popTop = Math.max(24, (vh - popEstimatedHeight) / 2);
  let popLeft = Math.max(12, (vw - popWidth) / 2);

  if (targetRect) {
    const spaceBelow = vh - (targetRect.top + targetRect.height);
    const spaceAbove = targetRect.top;
    const spaceRight = vw - (targetRect.left + targetRect.width);
    const spaceLeft = targetRect.left;

    if (spaceBelow >= popEstimatedHeight + 16) {
      popTop = targetRect.top + targetRect.height + 14;
      popLeft = clamp(targetRect.left, 12, vw - popWidth - 12);
    } else if (spaceAbove >= popEstimatedHeight + 16) {
      popTop = Math.max(12, targetRect.top - popEstimatedHeight - 14);
      popLeft = clamp(targetRect.left, 12, vw - popWidth - 12);
    } else if (spaceRight >= popWidth + 20) {
      popLeft = targetRect.left + targetRect.width + 14;
      popTop = clamp(targetRect.top, 12, vh - popEstimatedHeight - 12);
    } else if (spaceLeft >= popWidth + 20) {
      popLeft = Math.max(12, targetRect.left - popWidth - 14);
      popTop = clamp(targetRect.top, 12, vh - popEstimatedHeight - 12);
    } else {
      popTop = clamp(vh - popEstimatedHeight - 16, 12, vh - 120);
      popLeft = clamp(vw - popWidth - 16, 12, vw - popWidth - 12);
    }
  }

  const isLastStep = stepIndex === steps.length - 1;

  return (
    <div class="tutorial-spotlight-layer" role="dialog" aria-modal="false" aria-label={TRACK_LABELS[track]}>
      {/* 4-pane cutout scrim so the highlighted element stays crisp and interactive */}
      {targetRect ? (
        <>
          <div
            class="tutorial-scrim-pane"
            style={{ top: 0, left: 0, right: 0, height: `${Math.max(0, targetRect.top)}px` }}
          />
          <div
            class="tutorial-scrim-pane"
            style={{
              top: `${targetRect.top}px`,
              left: 0,
              width: `${Math.max(0, targetRect.left)}px`,
              height: `${targetRect.height}px`,
            }}
          />
          <div
            class="tutorial-scrim-pane"
            style={{
              top: `${targetRect.top}px`,
              left: `${targetRect.left + targetRect.width}px`,
              right: 0,
              height: `${targetRect.height}px`,
            }}
          />
          <div
            class="tutorial-scrim-pane"
            style={{
              top: `${targetRect.top + targetRect.height}px`,
              left: 0,
              right: 0,
              bottom: 0,
            }}
          />
          <div
            class="tutorial-highlight-ring"
            style={{
              top: `${targetRect.top}px`,
              left: `${targetRect.left}px`,
              width: `${targetRect.width}px`,
              height: `${targetRect.height}px`,
            }}
          />
        </>
      ) : (
        <div class="tutorial-scrim-pane" style={{ inset: 0 }} />
      )}

      {/* Floating Guide Popover */}
      <div
        ref={popoverRef}
        class="tutorial-popover"
        style={{
          top: `${Math.round(popTop)}px`,
          left: `${Math.round(popLeft)}px`,
          width: `${Math.round(popWidth)}px`,
        }}
      >
        <div class="tutorial-popover-header">
          <div class="tutorial-popover-meta">
            <Compass size={14} />
            <span>{TRACK_LABELS[track]}</span>
            <span class="meta-dot">·</span>
            <strong class="mono-num">
              Step {stepIndex + 1} of {steps.length}
            </strong>
          </div>
          <button
            type="button"
            class="btn-icon"
            aria-label="Exit Tutorial"
            title="Exit Tutorial"
            disabled={busy}
            onClick={() => void handleExit(false)}
          >
            <X size={15} />
          </button>
        </div>

        <div class="tutorial-progress-bar" aria-hidden="true">
          <div
            class="tutorial-progress-fill"
            style={{ width: `${Math.round(((stepIndex + 1) / steps.length) * 100)}%` }}
          />
        </div>

        <div class="tutorial-popover-body">
          <h3>{activeStep.title}</h3>
          <p>{activeStep.description}</p>
          {activeStep.hint && (
            <div class="tutorial-popover-hint">
              <Sparkles size={13} />
              <span>{activeStep.hint}</span>
            </div>
          )}
          {activeStep.actionLabel && activeStep.onAction && (
            <div style={{ marginTop: "8px" }}>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => activeStep.onAction?.()}
              >
                {activeStep.actionLabel}
              </button>
            </div>
          )}
        </div>

        <div class="tutorial-popover-footer">
          <div class="tutorial-popover-nav">
            <button
              type="button"
              class="btn btn-sm"
              disabled={busy || stepIndex === 0}
              onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
            >
              <ArrowLeft size={13} /> Back
            </button>
            {isLastStep ? (
              <button
                type="button"
                class="btn btn-primary btn-sm"
                disabled={busy}
                onClick={() => void handleFinish(true)}
              >
                <CheckCircle2 size={13} /> {busy ? "Finishing..." : "Finish & Clean Up"}
              </button>
            ) : (
              <button
                type="button"
                class="btn btn-primary btn-sm"
                disabled={busy}
                onClick={() => setStepIndex((i) => Math.min(steps.length - 1, i + 1))}
              >
                Next <ArrowRight size={13} />
              </button>
            )}
          </div>

          <div class="tutorial-popover-exits">
            <button
              type="button"
              class="tutorial-link-btn"
              disabled={busy}
              onClick={() => void handleExit(false)}
            >
              Exit Tutorial
            </button>
            <button
              type="button"
              class="tutorial-link-btn danger"
              disabled={busy}
              onClick={() => void handleExit(true)}
            >
              <Trash2 size={12} /> Exit &amp; Clean Up Demo Data
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
