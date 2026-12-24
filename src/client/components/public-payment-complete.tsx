import { useEffect, useState } from "preact/hooks";
import { CheckCircle2, Loader2, XCircle } from "lucide-preact";

interface PublicPaymentResult {
  paid: boolean;
  is_demo?: boolean;
  amount_cents?: number;
  company_name?: string;
  support_phone?: string;
  support_email?: string;
  currency_symbol?: string;
}

export function PublicPaymentCompleteView() {
  const params = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
  const rawStatus = (params.get("status") || "").toLowerCase();
  const ticketRef = params.get("ticket") || "";
  const sessionId = params.get("session_id") || "";

  const [loading, setLoading] = useState(Boolean(sessionId));
  const [info, setInfo] = useState<PublicPaymentResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : "";
    fetch(`/api/public/payment-complete${qs}`)
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as PublicPaymentResult & { error?: string };
        if (!active) return;
        if (!res.ok) {
          setError(data.error || "Unable to verify payment status.");
        } else {
          setInfo(data);
        }
      })
      .catch(() => {
        if (active) setError("Could not reach the server to verify payment.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [sessionId]);

  const isCancelled = rawStatus === "cancelled";
  const isPaid = Boolean(info?.paid || rawStatus === "success" || rawStatus === "demo");
  const sym = info?.currency_symbol || "$";
  const amountFormatted =
    info?.amount_cents && info.amount_cents > 0 ? `${sym}${(info.amount_cents / 100).toFixed(2)}` : null;

  return (
    <div class="payment-complete-page">
      <div class="payment-complete-card">
        {loading ? (
          <div class="payment-complete-body">
            <Loader2 size={36} class="spin" />
            <h1>Confirming Payment…</h1>
            <p class="text-muted">Please wait a moment while we verify your payment.</p>
          </div>
        ) : isCancelled ? (
          <div class="payment-complete-body">
            <XCircle size={44} class="payment-complete-icon is-cancelled" />
            <h1>Payment Cancelled</h1>
            <p class="text-muted">
              No charge was made{ticketRef ? ` for ${ticketRef}` : ""}. You may close this window or let your technician know.
            </p>
          </div>
        ) : error ? (
          <div class="payment-complete-body">
            <XCircle size={44} class="payment-complete-icon is-cancelled" />
            <h1>Verification Pending</h1>
            <p class="text-muted">{error}</p>
          </div>
        ) : isPaid ? (
          <div class="payment-complete-body">
            <CheckCircle2 size={48} class="payment-complete-icon is-success" />
            <h1>Payment Received</h1>
            {amountFormatted && (
              <div class="payment-complete-amount tabular-nums">{amountFormatted}</div>
            )}
            <p class="text-muted">
              Thank you for your payment{info?.company_name ? ` to ${info.company_name}` : ""}
              {ticketRef ? ` (${ticketRef})` : ""}. Your technician&apos;s screen has been updated and you can safely close this tab.
            </p>
            {info?.is_demo && (
              <p class="text-muted" style={{ fontSize: "12.5px" }}>
                Demo simulation completed — no real card was charged.
              </p>
            )}
          </div>
        ) : (
          <div class="payment-complete-body">
            <CheckCircle2 size={44} class="payment-complete-icon is-success" />
            <h1>Thank You</h1>
            <p class="text-muted">You may safely close this page.</p>
          </div>
        )}

        {(info?.support_phone || info?.support_email) && (
          <div class="payment-complete-footer">
            <span>Questions?</span>
            {info.support_phone && <span>{info.support_phone}</span>}
            {info.support_email && <span>{info.support_email}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
