import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  __getBackNavigationDebugState,
  __resetBackNavigationForTests,
  acquireScrollLock,
  handleLayerPopState,
  handleRikinBack,
  installBackNavigationBridge,
  isAccountingExcludedPath,
  prepareHistoryForNavigation,
  pushBackHandler,
  registerHistoryLayer,
} from "../src/lib/backNavigation.ts";

function installMockBrowserEnv(initialPath = "/field") {
  const historyStack = [{ state: null, url: initialPath }];
  let cursor = 0;
  const calls = [];

  const createClassList = () => {
    const set = new Set();
    return {
      add: (...items) => items.forEach((i) => set.add(i)),
      remove: (...items) => items.forEach((i) => set.delete(i)),
      contains: (item) => set.has(item),
    };
  };

  const mockWindow = {
    location: {
      pathname: initialPath,
      href: `https://rikin.local${initialPath}`,
      search: "",
      hash: "",
    },
    history: {
      get state() {
        return historyStack[cursor]?.state ?? null;
      },
      pushState(state, _unused, url) {
        const nextUrl = String(url || mockWindow.location.pathname);
        historyStack.splice(cursor + 1);
        historyStack.push({ state, url: nextUrl });
        cursor = historyStack.length - 1;
        mockWindow.location.pathname = new URL(nextUrl, "https://rikin.local").pathname;
        mockWindow.location.href = `https://rikin.local${mockWindow.location.pathname}`;
        calls.push({ method: "pushState", state, url: nextUrl });
      },
      replaceState(state, _unused, url) {
        const nextUrl = String(url || mockWindow.location.pathname);
        historyStack[cursor] = { state, url: nextUrl };
        mockWindow.location.pathname = new URL(nextUrl, "https://rikin.local").pathname;
        mockWindow.location.href = `https://rikin.local${mockWindow.location.pathname}`;
        calls.push({ method: "replaceState", state, url: nextUrl });
      },
      back() {
        calls.push({ method: "back" });
        if (cursor > 0) cursor -= 1;
        const entry = historyStack[cursor];
        mockWindow.location.pathname = new URL(entry.url, "https://rikin.local").pathname;
        mockWindow.location.href = `https://rikin.local${mockWindow.location.pathname}`;
      },
      go(delta = 0) {
        calls.push({ method: "go", delta });
        cursor = Math.max(0, Math.min(historyStack.length - 1, cursor + delta));
        const entry = historyStack[cursor];
        mockWindow.location.pathname = new URL(entry.url, "https://rikin.local").pathname;
        mockWindow.location.href = `https://rikin.local${mockWindow.location.pathname}`;
      },
    },
  };

  const mockDocument = {
    documentElement: {
      style: { overscrollBehavior: "" },
      classList: createClassList(),
    },
    body: {
      style: { overflow: "", overscrollBehavior: "" },
      classList: createClassList(),
    },
  };

  globalThis.window = mockWindow;
  globalThis.document = mockDocument;
  __resetBackNavigationForTests();
  installBackNavigationBridge();

  return {
    mockWindow,
    mockDocument,
    calls,
    getStackDepth: () => cursor,
    getStack: () => historyStack.slice(),
    simulateBrowserBack() {
      if (cursor > 0) cursor -= 1;
      const entry = historyStack[cursor];
      mockWindow.location.pathname = new URL(entry.url, "https://rikin.local").pathname;
      mockWindow.location.href = `https://rikin.local${mockWindow.location.pathname}`;
      return handleLayerPopState();
    },
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

test("pushBackHandler executes LIFO and window.__rikinHandleBack returns false at root", () => {
  const env = installMockBrowserEnv("/jobs");
  assert.equal(typeof env.mockWindow.__rikinHandleBack, "function");
  assert.equal(env.mockWindow.__rikinHandleBack(), false);

  const order = [];
  const offRoute = pushBackHandler(() => {
    order.push("route");
    return true;
  });
  const offDrawer = pushBackHandler(() => {
    order.push("drawer");
    return true;
  });
  const offSkip = pushBackHandler(() => {
    order.push("pass-through");
    return false;
  });

  assert.equal(env.mockWindow.__rikinHandleBack(), true);
  assert.deepEqual(order, ["pass-through", "drawer"]);

  offDrawer();
  offDrawer(); // Idempotent unregister
  offSkip();

  assert.equal(handleRikinBack(), true);
  assert.deepEqual(order, ["pass-through", "drawer", "route"]);

  offRoute();
  assert.equal(env.mockWindow.__rikinHandleBack(), false);
  __resetBackNavigationForTests();
});

test("registerHistoryLayer + popstate closes topmost modal & calls stopMedia synchronously", async () => {
  const env = installMockBrowserEnv("/field/job-1");
  let closedA = false;
  let closedB = false;
  let mediaStopped = false;

  const cleanupA = registerHistoryLayer({
    id: "modal-a",
    onClose: () => {
      closedA = true;
    },
  });
  const cleanupB = registerHistoryLayer({
    id: "camera-modal",
    stopMedia: () => {
      mediaStopped = true;
    },
    onClose: () => {
      closedB = true;
    },
  });

  assert.equal(env.getStackDepth(), 2);
  assert.equal(env.mockDocument.body.classList.contains("rikin-scroll-locked"), true);

  // Hardware/browser Back pops camera-modal first without closing modal-a
  const pop1 = env.simulateBrowserBack();
  assert.equal(pop1.consumedByLayer, true);
  assert.equal(pop1.ignoreRouteChange, true);
  assert.equal(mediaStopped, true);
  assert.equal(closedB, true);
  assert.equal(closedA, false);
  cleanupB();
  await flushMicrotasks();

  // Body remains scroll-locked while modal-a is still open
  assert.equal(env.mockDocument.body.classList.contains("rikin-scroll-locked"), true);

  // Closing modal-a via Back bridge unwinds modal-a cleanly
  assert.equal(env.mockWindow.__rikinHandleBack(), true);
  assert.equal(closedA, true);
  cleanupA();
  await flushMicrotasks();

  assert.equal(env.mockDocument.body.classList.contains("rikin-scroll-locked"), false);
  assert.equal(env.getStackDepth(), 0);
  __resetBackNavigationForTests();
});

test("modal -> modal synchronous transition reuses history entry without popping newly opened modal", async () => {
  const env = installMockBrowserEnv("/field/job-2");
  let statusPickerOpen = true;
  let confirmCompleteOpen = false;

  const cleanupPicker = registerHistoryLayer({
    id: "status-picker",
    onClose: () => {
      statusPickerOpen = false;
    },
  });
  assert.equal(env.getStackDepth(), 1);

  // Case 1: unmount old modal, then mount new modal synchronously
  cleanupPicker();
  confirmCompleteOpen = true;
  const cleanupConfirm = registerHistoryLayer({
    id: "confirm-complete",
    onClose: () => {
      confirmCompleteOpen = false;
    },
  });
  await flushMicrotasks();

  assert.equal(confirmCompleteOpen, true);
  assert.equal(env.getStackDepth(), 1, "reused depth 1 via replaceState without firing history.back()");
  assert.equal(env.calls.some((c) => c.method === "back"), false);
  assert.equal(env.calls.some((c) => c.method === "replaceState"), true);

  // Case 2: mount new modal BEFORE unmounting old modal in same render commit
  let modalCOpen = true;
  const cleanupC = registerHistoryLayer({
    id: "invoice-prompt",
    onClose: () => {
      modalCOpen = false;
    },
  });
  cleanupConfirm();
  await flushMicrotasks();

  assert.equal(modalCOpen, true);
  assert.equal(env.calls.filter((c) => c.method === "back").length, 0, "must not pop newly mounted modal");
  assert.equal(__getBackNavigationDebugState().activeLayerCount, 1);

  cleanupC();
  await flushMicrotasks();
  assert.equal(env.getStackDepth(), 0, "unwinds back to original depth cleanly when final modal closes");
  __resetBackNavigationForTests();
});

test("modal -> route navigation replaces tagged layer entry and cancels async history.back()", async () => {
  const env = installMockBrowserEnv("/parts-queue");
  const cleanupModal = registerHistoryLayer({
    id: "request-part",
    onClose: () => {},
  });
  assert.equal(env.getStackDepth(), 1);

  // Modal triggers navigate("/jobs/abc") and closes
  const navPlan = prepareHistoryForNavigation("push", "/jobs/abc");
  assert.equal(navPlan?.method, "replaceState");
  env.mockWindow.history.replaceState(navPlan.state, "", "/jobs/abc");
  cleanupModal();
  await flushMicrotasks();

  assert.equal(env.mockWindow.location.pathname, "/jobs/abc");
  assert.equal(env.calls.some((c) => c.method === "back" || c.method === "go"), false);
  assert.equal(env.getStackDepth(), 1);
  __resetBackNavigationForTests();
});

test("excludes /accounting, /accounting/*, and proxied /assets/* from history rewrites", () => {
  const env = installMockBrowserEnv("/accounting/bills");
  assert.equal(isAccountingExcludedPath("/accounting"), true);
  assert.equal(isAccountingExcludedPath("/accounting/reports/pnl"), true);
  assert.equal(isAccountingExcludedPath("/assets/bigcapital-chunk.js"), true);
  assert.equal(isAccountingExcludedPath("/favicons/favicon.ico"), true);
  assert.equal(isAccountingExcludedPath("/field"), false);

  assert.equal(prepareHistoryForNavigation("push", "/accounting/invoices"), null);
  const pop = handleLayerPopState();
  assert.equal(pop.consumedByLayer, false);
  assert.equal(pop.ignoreRouteChange, true);

  const cleanup = registerHistoryLayer({ id: "should-not-push", onClose: () => {} });
  assert.equal(env.calls.length, 0);
  cleanup();
  __resetBackNavigationForTests();
});

test("acquireScrollLock is ref-counted and restores original styles only on final release", () => {
  const env = installMockBrowserEnv("/jobs");
  const rel1 = acquireScrollLock();
  const rel2 = acquireScrollLock();

  assert.equal(env.mockDocument.body.style.overflow, "hidden");
  assert.equal(env.mockDocument.body.classList.contains("rikin-scroll-locked"), true);

  rel1();
  assert.equal(env.mockDocument.body.classList.contains("rikin-scroll-locked"), true);
  assert.equal(env.mockDocument.body.style.overflow, "hidden");

  rel2();
  rel2(); // Idempotent release
  assert.equal(env.mockDocument.body.classList.contains("rikin-scroll-locked"), false);
  assert.equal(env.mockDocument.body.style.overflow, "");
  __resetBackNavigationForTests();
});

test("mobile ergonomics, SW v4 bump, viewport-fit=cover, and Clear saved data guard are wired", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const serverSrc = fs.readFileSync(path.join(root, "src/server/index.ts"), "utf8");
  const indexHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const stylesCss = fs.readFileSync(path.join(root, "src/client/styles.css"), "utf8");
  const offlineBannerSrc = fs.readFileSync(path.join(root, "src/client/components/offline-banner.tsx"), "utf8");
  const settingsViewSrc = fs.readFileSync(path.join(root, "src/client/components/settings/my-preferences-section.tsx"), "utf8");

  assert.ok(/version:\s*"v4"/.test(serverSrc), "Expected SW offline cache version v4 in src/server/index.ts");
  assert.ok(indexHtml.includes("viewport-fit=cover"), "Expected viewport-fit=cover in index.html");
  assert.equal(stylesCss.includes("100vh"), false, "Expected no rigid 100vh in styles.css (use 100dvh)");
  assert.ok(stylesCss.includes("env(safe-area-inset-top)"), "Expected safe-area-inset-top in styles.css");
  assert.ok(stylesCss.includes("env(safe-area-inset-bottom)"), "Expected safe-area-inset-bottom in styles.css");
  assert.equal(
    offlineBannerSrc.includes("Clear saved data"),
    false,
    "Clear saved data must be moved out of OfflineBanner",
  );
  assert.ok(
    settingsViewSrc.includes("Clear saved data") && settingsViewSrc.includes("settings-clear-saved-data-modal"),
    "Expected Clear saved data + outbox confirmation modal in SettingsView",
  );
});
