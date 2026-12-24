import { Check } from "lucide-preact";

export interface BillingProgressStripProps {
  hasQuote: boolean;
  quoteApproved: boolean;
  hasDraft: boolean;
  hasIssued: boolean;
  isFullyPaid: boolean;
  compact?: boolean;
}

export function BillingProgressStrip({
  hasQuote,
  quoteApproved,
  hasDraft,
  hasIssued,
  isFullyPaid,
  compact = false,
}: BillingProgressStripProps) {
  const quoteDone = quoteApproved || hasDraft || hasIssued || isFullyPaid;
  const quoteActive = !quoteDone && hasQuote;

  const draftDone = hasIssued || isFullyPaid;
  const draftActive = !draftDone && hasDraft;

  const sentDone = isFullyPaid;
  const sentActive = !sentDone && hasIssued;

  const paidDone = isFullyPaid;

  const steps = [
    { key: "quote", label: "Quote", shortLabel: "Quote", done: quoteDone, active: quoteActive },
    { key: "draft", label: "Draft Invoice", shortLabel: "Draft", done: draftDone, active: draftActive },
    { key: "sent", label: "Sent / Due", shortLabel: "Sent", done: sentDone, active: sentActive },
    { key: "paid", label: "Paid", shortLabel: "Paid", done: paidDone, active: false },
  ];

  return (
    <nav
      class={`billing-progress-strip${compact ? " is-compact" : ""}`}
      aria-label="Billing pipeline progress"
    >
      {steps.map((step, idx) => {
        const stateClass = step.done
          ? "is-done"
          : step.active
            ? "is-active"
            : "is-upcoming";
        return (
          <div key={step.key} class={`billing-step ${stateClass}`}>
            <span class="billing-step-dot" aria-hidden="true">
              {step.done ? <Check size={10} strokeWidth={3} /> : idx + 1}
            </span>
            <span class="billing-step-label">
              {compact ? step.shortLabel : step.label}
            </span>
            {idx < steps.length - 1 && (
              <span
                class={`billing-step-line${step.done ? " is-done" : ""}`}
                aria-hidden="true"
              />
            )}
          </div>
        );
      })}
    </nav>
  );
}
