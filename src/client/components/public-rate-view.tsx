import { useEffect, useState } from "preact/hooks";
import { AlertCircle, CheckCircle2, ExternalLink, Send, Star } from "lucide-preact";

interface PublicRatePayload {
  token: string;
  status: string;
  already_rated: boolean;
  rating: number | null;
  private_feedback: string | null;
  google_link_shown: boolean;
  customer_first_name: string;
  job_identifier: string;
  gating_enabled: boolean;
  google_review_url: string | null;
  branding: {
    company_name: string;
    company_tagline: string;
    brand_accent_color: string;
    logo_light_url: string;
    logo_dark_url: string;
  };
}

interface SubmitRateResponse {
  ok: boolean;
  status: string;
  rating: number;
  gating_enabled: boolean;
  google_link_shown: boolean;
  redirect_url: string | null;
  google_review_url: string | null;
  error?: string;
}

function isSafeHttpsUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function PublicRateView({ token }: { token: string }) {
  const [data, setData] = useState<PublicRatePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [logoFailed, setLogoFailed] = useState(false);

  const [selectedRating, setSelectedRating] = useState<number>(0);
  const [hoveredRating, setHoveredRating] = useState<number>(0);
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [postSubmitGoogleUrl, setPostSubmitGoogleUrl] = useState<string | null>(null);
  const [liveGatingEnabled, setLiveGatingEnabled] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    fetch(`/api/public/rate/${encodeURIComponent(token)}`, {
      method: "GET",
      credentials: "omit",
    })
      .then(async (res) => {
        const json = (await res.json().catch(() => ({}))) as PublicRatePayload & { error?: string };
        if (!res.ok) {
          throw new Error(json.error || "Unable to load this feedback request.");
        }
        if (cancelled) return;
        setData(json);
        setLiveGatingEnabled(Boolean(json.gating_enabled));
        setPostSubmitGoogleUrl(json.google_review_url || null);
        if (json.already_rated && json.rating) {
          setSelectedRating(json.rating);
          setFeedback(json.private_feedback || "");
          setSubmitted(true);
        }
        if (json.branding?.company_name) {
          document.title = `Rate Your Service — ${json.branding.company_name}`;
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError((err as Error).message || "This feedback link is invalid or has expired.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const submitRating = async (
    ratingValue: number,
    privateText: string,
    opts?: { followGoogleUrl?: boolean },
  ) => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch(`/api/public/rate/${encodeURIComponent(token)}`, {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rating: ratingValue,
          private_feedback: privateText.trim() || undefined,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as SubmitRateResponse;
      if (!res.ok) {
        throw new Error(json.error || "Could not submit your feedback. Please try again.");
      }

      setLiveGatingEnabled(Boolean(json.gating_enabled));
      setPostSubmitGoogleUrl(json.google_review_url || null);

      if (ratingValue >= 4 && isSafeHttpsUrl(json.redirect_url)) {
        setRedirecting(true);
        window.location.href = json.redirect_url;
        return;
      }

      if (opts?.followGoogleUrl && !json.gating_enabled && isSafeHttpsUrl(json.google_review_url)) {
        setRedirecting(true);
        window.location.href = json.google_review_url;
        return;
      }

      setSubmitted(true);
    } catch (err) {
      setSubmitError((err as Error).message || "Could not submit your feedback.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleStarClick = (stars: number) => {
    if (submitting || redirecting || submitted) return;
    setSelectedRating(stars);
    setSubmitError(null);
    if (stars >= 4) {
      void submitRating(stars, "");
    }
  };

  const handlePrivateSubmit = (e: Event) => {
    e.preventDefault();
    if (!selectedRating || submitting) return;
    void submitRating(selectedRating, feedback);
  };

  const handlePostOnGoogleClick = () => {
    if (!selectedRating || submitting || liveGatingEnabled) return;
    void submitRating(selectedRating, feedback, { followGoogleUrl: true });
  };

  const companyName = data?.branding?.company_name || "Our Service Team";
  const accentColor =
    data?.branding?.brand_accent_color && /^#[0-9a-f]{3,8}$/i.test(data.branding.brand_accent_color)
      ? data.branding.brand_accent_color
      : "#2563eb";
  const activeStars = hoveredRating || selectedRating;
  const showLowRatingForm = !submitted && !redirecting && selectedRating >= 1 && selectedRating <= 3;
  const compliantGoogleUrl =
    !liveGatingEnabled && isSafeHttpsUrl(postSubmitGoogleUrl || data?.google_review_url)
      ? (postSubmitGoogleUrl || data?.google_review_url)!
      : null;

  return (
    <div
      class="public-rate-shell"
      style={{ "--rate-accent": accentColor } as Record<string, string>}
    >
      <main class="public-rate-card" aria-live="polite">
        {loading ? (
          <div class="public-rate-state">
            <div class="public-rate-spinner" aria-hidden="true" />
            <p class="public-rate-muted">Loading your feedback form...</p>
          </div>
        ) : loadError ? (
          <div class="public-rate-state">
            <AlertCircle size={32} class="public-rate-icon-err" />
            <h1 class="public-rate-title">Link Unavailable</h1>
            <p class="public-rate-muted">{loadError}</p>
          </div>
        ) : (
          <>
            <header class="public-rate-brand">
              {data?.branding?.logo_light_url && !logoFailed ? (
                <img
                  src={data.branding.logo_light_url}
                  alt={companyName}
                  referrerPolicy="no-referrer"
                  class="public-rate-logo"
                  onError={() => setLogoFailed(true)}
                />
              ) : (
                <div class="public-rate-wordmark">{companyName}</div>
              )}
              {data?.branding?.logo_light_url && !logoFailed && (
                <div class="public-rate-company-sub">{companyName}</div>
              )}
            </header>

            {redirecting ? (
              <div class="public-rate-state">
                <CheckCircle2 size={36} class="public-rate-icon-ok" />
                <h1 class="public-rate-title">Thank you for the {selectedRating}-star rating!</h1>
                <p class="public-rate-muted">
                  Taking you to Google to share your review...
                </p>
              </div>
            ) : submitted ? (
              <div class="public-rate-state">
                <CheckCircle2 size={36} class="public-rate-icon-ok" />
                <h1 class="public-rate-title">Thank you for your feedback</h1>
                <p class="public-rate-muted">
                  {selectedRating >= 1 && selectedRating <= 3
                    ? `We received your ${selectedRating}-star response and notified our service management team at ${companyName} so we can follow up.`
                    : `Your response for ${companyName} has been recorded.`}
                </p>
                {compliantGoogleUrl && (
                  <a
                    href={compliantGoogleUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="public-rate-btn public-rate-btn-equal"
                    style={{ marginTop: "8px", width: "100%" }}
                  >
                    <ExternalLink size={16} /> Post Review on Google
                  </a>
                )}
              </div>
            ) : (
              <>
                <div class="public-rate-intro">
                  <h1 class="public-rate-title">
                    {data?.customer_first_name
                      ? `Hi ${data.customer_first_name}, how was your service?`
                      : `How was your recent service with ${companyName}?`}
                  </h1>
                  <p class="public-rate-muted">
                    Tap a star below to share your honest experience.
                  </p>
                </div>

                <div
                  class="public-rate-stars"
                  role="radiogroup"
                  aria-label="Service rating from 1 to 5 stars"
                  onMouseLeave={() => setHoveredRating(0)}
                >
                  {[1, 2, 3, 4, 5].map((starVal) => {
                    const isFilled = starVal <= activeStars;
                    return (
                      <button
                        key={starVal}
                        type="button"
                        role="radio"
                        aria-checked={selectedRating === starVal}
                        aria-label={`Rate ${starVal} out of 5 stars`}
                        disabled={submitting}
                        class={`public-rate-star-btn${isFilled ? " is-filled" : ""}`}
                        onMouseEnter={() => setHoveredRating(starVal)}
                        onClick={() => handleStarClick(starVal)}
                      >
                        <Star
                          size={34}
                          fill={isFilled ? "currentColor" : "none"}
                          strokeWidth={1.8}
                        />
                        <span class="public-rate-star-num tabular-nums">{starVal}</span>
                      </button>
                    );
                  })}
                </div>

                {submitError && (
                  <div class="public-rate-error" role="alert">
                    <AlertCircle size={15} />
                    <span>{submitError}</span>
                  </div>
                )}

                {showLowRatingForm && (
                  <form class="public-rate-feedback-form" onSubmit={handlePrivateSubmit}>
                    <label for="public-rate-textarea" class="public-rate-label">
                      We&apos;d like to make this right. What went wrong during your visit?
                    </label>
                    <textarea
                      id="public-rate-textarea"
                      rows={4}
                      placeholder="Share details so our dispatch manager can follow up directly..."
                      value={feedback}
                      onInput={(e) => setFeedback((e.target as HTMLTextAreaElement).value)}
                      class="public-rate-textarea"
                    />

                    {compliantGoogleUrl ? (
                      <div class="public-rate-dual-actions">
                        <button
                          type="submit"
                          disabled={submitting}
                          class="public-rate-btn public-rate-btn-equal"
                        >
                          <Send size={15} /> {submitting ? "Submitting..." : "Submit Feedback"}
                        </button>
                        <button
                          type="button"
                          disabled={submitting}
                          class="public-rate-btn public-rate-btn-equal"
                          onClick={handlePostOnGoogleClick}
                        >
                          <ExternalLink size={15} /> Post Review on Google
                        </button>
                      </div>
                    ) : (
                      <div class="public-rate-single-action">
                        <button
                          type="submit"
                          disabled={submitting}
                          class="public-rate-btn public-rate-btn-primary"
                        >
                          <Send size={15} /> {submitting ? "Submitting..." : "Submit Feedback"}
                        </button>
                      </div>
                    )}
                  </form>
                )}
              </>
            )}
          </>
        )}
      </main>
    </div>
  );
}
