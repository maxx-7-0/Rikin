export type RikinTerminalStage =
  | "idle"
  | "initializing"
  | "discovering"
  | "connecting"
  | "waiting_for_tap"
  | "processing";

export interface RikinTerminalSupportInfo {
  supported?: boolean;
  reason?: string;
}

export interface RikinTerminalChargeResult {
  status?: string;
  payment_id?: string;
  payment_intent_id?: string;
  message?: string;
}

export interface RikinTerminalEventPayload {
  stage: RikinTerminalStage;
  message?: string;
}

export interface RikinTerminalBridge {
  isSupported?: () => RikinTerminalSupportInfo | null | undefined;
  initTerminal?: (baseUrl: string, authToken: string) => Promise<unknown> | unknown;
  startTapToPay?: (
    paymentId: string,
    clientSecret: string,
    locationId: string,
    simulated: boolean,
  ) => Promise<RikinTerminalChargeResult | null | undefined>;
  cancelTapToPay?: () => Promise<unknown> | unknown;
  resetTerminal?: () => Promise<unknown> | unknown;
}

declare global {
  interface Window {
    RikinTerminal?: RikinTerminalBridge;
  }
}

export const RIKIN_TERMINAL_EVENT_NAME = "rikin-terminal-event";

const KNOWN_STAGES = new Set<RikinTerminalStage>([
  "initializing",
  "discovering",
  "connecting",
  "waiting_for_tap",
  "processing",
]);

/**
 * Returns true ONLY when the native Rikin Field Android WebView bridge is injected
 * and explicitly reports `{ supported: true }`. Always returns false on desktop
 * browsers, iOS, SSR, or unsupported devices.
 */
export function isNativeTapToPaySupported(win: { RikinTerminal?: RikinTerminalBridge } | undefined = typeof window !== "undefined" ? window : undefined): boolean {
  try {
    return win?.RikinTerminal?.isSupported?.()?.supported === true;
  } catch {
    return false;
  }
}

/**
 * Normalizes a `rikin-terminal-event` CustomEvent (or plain event payload) into a
 * known reader lifecycle stage and optional native status message.
 */
export function parseRikinTerminalEvent(event: Event | unknown): RikinTerminalEventPayload | null {
  if (!event || typeof event !== "object") return null;
  const detail =
    "detail" in event && (event as CustomEvent).detail && typeof (event as CustomEvent).detail === "object"
      ? ((event as CustomEvent).detail as Record<string, unknown>)
      : (event as Record<string, unknown>);

  const rawStage = String(
    detail.stage ?? detail.status ?? detail.state ?? detail.type ?? detail.event ?? "",
  )
    .trim()
    .toLowerCase();

  if (!KNOWN_STAGES.has(rawStage as RikinTerminalStage)) {
    return null;
  }

  const rawMsg = typeof detail.message === "string" ? detail.message.trim() : "";
  return {
    stage: rawStage as RikinTerminalStage,
    ...(rawMsg ? { message: rawMsg } : {}),
  };
}

export function getTapToPayStageCopy(stage: RikinTerminalStage): {
  title: string;
  subtitle: string;
} {
  switch (stage) {
    case "initializing":
      return {
        title: "Initializing Tap to Pay…",
        subtitle: "Preparing secure Stripe Terminal connection.",
      };
    case "discovering":
      return {
        title: "Discovering NFC reader…",
        subtitle: "Checking device Tap to Pay hardware.",
      };
    case "connecting":
      return {
        title: "Connecting to reader…",
        subtitle: "Establishing encrypted session with Stripe Terminal.",
      };
    case "waiting_for_tap":
      return {
        title: "Ready for Tap",
        subtitle: "Ask customer to hold their contactless card, Apple Pay, or Google Pay near the back of this device.",
      };
    case "processing":
      return {
        title: "Processing payment…",
        subtitle: "Authorizing contactless payment with Stripe. Keep the app open.",
      };
    default:
      return {
        title: "Tap to Pay on Android",
        subtitle: "Accept contactless debit/credit cards, Apple Pay, and Google Pay right on this device.",
      };
  }
}

/**
 * Safely calls `window.RikinTerminal?.resetTerminal()` with a short timeout guard
 * so sign-out never hangs if the native bridge is slow or unavailable.
 */
export async function resetNativeTerminalSafely(
  win: { RikinTerminal?: RikinTerminalBridge } | undefined = typeof window !== "undefined" ? window : undefined,
  timeoutMs = 2500,
): Promise<void> {
  const bridge = win?.RikinTerminal;
  const fn = bridge?.resetTerminal;
  if (!bridge || typeof fn !== "function") return;
  try {
    await Promise.race([
      Promise.resolve(fn.call(bridge)),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  } catch {
    // Ignore native bridge reset errors so logout always succeeds
  }
}
