import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("RikinTerminal native Tap to Pay bridge gating, event normalization, logout cleanup, and zero hardcoded secrets", async () => {
  const {
    getTapToPayStageCopy,
    isNativeTapToPaySupported,
    parseRikinTerminalEvent,
    resetNativeTerminalSafely,
    RIKIN_TERMINAL_EVENT_NAME,
  } = await import("../src/client/lib/rikin-terminal-bridge.ts");

  // 1. Desktop / iOS / unsupported device gating (window.RikinTerminal undefined or unsupported)
  assert.equal(isNativeTapToPaySupported(undefined), false, "Must be false when window is undefined");
  assert.equal(isNativeTapToPaySupported({}), false, "Must be false on desktop browsers when window.RikinTerminal is undefined");
  assert.equal(
    isNativeTapToPaySupported({ RikinTerminal: {} }),
    false,
    "Must be false when isSupported is missing",
  );
  assert.equal(
    isNativeTapToPaySupported({ RikinTerminal: { isSupported: () => ({ supported: false, reason: "no_nfc" }) } }),
    false,
    "Must be false when isSupported().supported is false",
  );
  assert.equal(
    isNativeTapToPaySupported({
      RikinTerminal: {
        isSupported: () => {
          throw new Error("bridge crash");
        },
      },
    }),
    false,
    "Must safely return false if isSupported throws",
  );
  assert.equal(
    isNativeTapToPaySupported({ RikinTerminal: { isSupported: () => ({ supported: true }) } }),
    true,
    "Must return true ONLY when window.RikinTerminal.isSupported().supported === true",
  );

  // 2. Live status event parsing for all 5 required stages
  assert.equal(RIKIN_TERMINAL_EVENT_NAME, "rikin-terminal-event");
  for (const stage of ["initializing", "discovering", "connecting", "waiting_for_tap", "processing"]) {
    const parsedFromDetail = parseRikinTerminalEvent({
      detail: { status: stage, message: `Native ${stage} message` },
    });
    assert.deepEqual(parsedFromDetail, { stage, message: `Native ${stage} message` });

    const parsedFromStage = parseRikinTerminalEvent({ detail: { stage } });
    assert.deepEqual(parsedFromStage, { stage });

    const copy = getTapToPayStageCopy(stage);
    assert.ok(copy.title.length > 0 && copy.subtitle.length > 0);
  }
  assert.equal(parseRikinTerminalEvent({ detail: { status: "unknown_stage" } }), null);
  assert.equal(parseRikinTerminalEvent(null), null);

  // 3. Logout resetNativeTerminalSafely calls resetTerminal() and never throws
  let resetCalled = 0;
  await resetNativeTerminalSafely({
    RikinTerminal: {
      resetTerminal: async () => {
        resetCalled += 1;
      },
    },
  });
  assert.equal(resetCalled, 1, "resetNativeTerminalSafely must invoke window.RikinTerminal.resetTerminal()");

  // Safe when resetTerminal throws or is missing
  await resetNativeTerminalSafely({});
  await resetNativeTerminalSafely({
    RikinTerminal: {
      resetTerminal: async () => {
        throw new Error("native reset failed");
      },
    },
  });

  // 4. Static invariants on CollectPaymentModal & app.tsx
  const modalSrc = readFileSync(join(process.cwd(), "src/client/components/collect-payment-modal.tsx"), "utf8");
  const appSrc = readFileSync(join(process.cwd(), "src/client/app.tsx"), "utf8");
  const bridgeSrc = readFileSync(join(process.cwd(), "src/client/lib/rikin-terminal-bridge.ts"), "utf8");

  // Modal renders Tap to Pay tab strictly gated behind tapToPaySupported (from isNativeTapToPaySupported)
  assert.ok(modalSrc.includes("{tapToPaySupported && ("), "Tap to Pay tab must only render when tapToPaySupported is true");
  assert.ok(modalSrc.includes('data-testid="pay-tab-tap-to-pay"'), "Tap to Pay tab button must exist when supported");
  assert.ok(
    modalSrc.includes("window.addEventListener(RIKIN_TERMINAL_EVENT_NAME, onTerminalEvent)"),
    "Modal must listen to window rikin-terminal-event while mounted",
  );
  assert.ok(
    modalSrc.includes('fetch("/api/terminal/payment-intent"') && modalSrc.includes('credentials: "include"'),
    "Tap to Charge must POST to /api/terminal/payment-intent with credentials: 'include'",
  );
  assert.ok(
    modalSrc.includes("window.RikinTerminal.initTerminal(window.location.origin, authToken || \"\")"),
    "Tap to Charge must warm-init with window.location.origin and authToken || ''",
  );
  assert.ok(
    modalSrc.includes("window.RikinTerminal.startTapToPay(") &&
      modalSrc.includes("String(data.payment_id || \"\"),") &&
      modalSrc.includes("data.client_secret,") &&
      modalSrc.includes("data.location_id,") &&
      modalSrc.includes("false,"),
    "Tap to Charge must call window.RikinTerminal.startTapToPay(String(data.payment_id || ''), data.client_secret, data.location_id, false)",
  );
  assert.ok(
    modalSrc.includes("Settings → Payments") && modalSrc.includes("if (!data.location_id)"),
    "Missing location_id must show clear error directing Admin to Settings -> Payments",
  );
  assert.ok(
    modalSrc.includes("window.RikinTerminal?.cancelTapToPay?.()"),
    "Cancel button must call window.RikinTerminal?.cancelTapToPay()",
  );
  assert.ok(
    modalSrc.includes("bridgeErr?.canceled"),
    "Canceled error must reset silently without showing an error banner",
  );
  assert.ok(
    appSrc.includes("await resetNativeTerminalSafely();"),
    "Auth logout handler must call resetNativeTerminalSafely() -> window.RikinTerminal?.resetTerminal()",
  );

  // Zero hardcoded Stripe keys, Account IDs, or Location IDs in any of the touched client files
  const secretPattern = /\b(sk_live_|sk_test_|pk_live_|pk_test_|rk_live_|rk_test_|acct_[A-Za-z0-9]{8,}|tml_[A-Za-z0-9]{8,})\b/;
  for (const [label, src] of [
    ["rikin-terminal-bridge.ts", bridgeSrc],
    ["collect-payment-modal.tsx", modalSrc],
    ["app.tsx", appSrc],
  ]) {
    assert.equal(
      secretPattern.test(src),
      false,
      `${label} must NOT contain any hardcoded Stripe keys, Account IDs, or Location IDs`,
    );
  }
});
