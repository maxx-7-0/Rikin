export interface StripePaymentElement {
  mount(domElement: HTMLElement | string): void;
  unmount(): void;
  destroy(): void;
  on(event: "ready" | "change" | "loaderror", handler: (e?: unknown) => void): void;
}

export interface StripeElementsInstance {
  create(type: "payment", options?: Record<string, unknown>): StripePaymentElement;
}

export interface StripeConfirmResult {
  error?: { message?: string; type?: string; code?: string };
  paymentIntent?: { id: string; status: string };
}

export interface StripeJsInstance {
  elements(options: { clientSecret: string; appearance?: Record<string, unknown> }): StripeElementsInstance;
  confirmPayment(options: {
    elements: StripeElementsInstance;
    confirmParams?: { return_url?: string };
    redirect?: "always" | "if_required";
  }): Promise<StripeConfirmResult>;
}

declare global {
  interface Window {
    Stripe?: (publishableKey: string, options?: { stripeAccount?: string }) => StripeJsInstance;
  }
}

let stripeScriptPromise: Promise<void> | null = null;

function ensureStripeScriptLoaded(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Stripe.js is only available in the browser."));
  }
  if (typeof window.Stripe === "function") {
    return Promise.resolve();
  }
  if (stripeScriptPromise) return stripeScriptPromise;

  stripeScriptPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[src="https://js.stripe.com/v3/"]');
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error("Failed to load Stripe.js.")), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = "https://js.stripe.com/v3/";
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      stripeScriptPromise = null;
      reject(new Error("Unable to load Stripe.js. Check your internet connection."));
    };
    document.head.appendChild(script);
  });

  return stripeScriptPromise;
}

const instanceCache = new Map<string, StripeJsInstance>();

export async function loadStripeJs(
  publishableKey: string,
  stripeAccount?: string | null,
): Promise<StripeJsInstance> {
  const key = publishableKey.trim();
  if (!key) throw new Error("Missing Stripe Publishable Key.");
  const acct = (stripeAccount || "").trim();
  const cacheKey = acct ? `${key}|${acct}` : key;
  const cached = instanceCache.get(cacheKey);
  if (cached) return cached;

  await ensureStripeScriptLoaded();
  if (typeof window.Stripe !== "function") {
    throw new Error("Stripe.js loaded but window.Stripe is unavailable.");
  }
  const instance = acct ? window.Stripe(key, { stripeAccount: acct }) : window.Stripe(key);
  instanceCache.set(cacheKey, instance);
  return instance;
}
