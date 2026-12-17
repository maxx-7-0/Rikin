import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import {
  compileOfflineRoutePattern,
  renderOfflineServiceWorker,
} from "../src/server/app-factory.ts";

test("Rikin serves standalone /service-worker.js and allowlisted offline routes via createApp({ offline })", () => {
  const swPath = path.resolve(import.meta.dirname, "../public/service-worker.js");
  assert.equal(fs.existsSync(swPath), false, "Hand-rolled public/service-worker.js should be removed");

  const serverSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/server/index.ts"),
    "utf8",
  );
  const expectedRoutes = [
    "/api/schedule",
    "/api/jobs",
    "/api/jobs/:id",
    "/api/materials",
    "/api/technicians/all",
    "/api/stats",
  ];
  for (const route of expectedRoutes) {
    assert.ok(serverSrc.includes(`"${route}"`), `Expected offline route allowlist to include ${route}`);
  }

  assert.equal(compileOfflineRoutePattern("/api/jobs/:id"), "^/api/jobs/[^/]+$");
  const swScript = renderOfflineServiceWorker({ routes: expectedRoutes });
  assert.ok(swScript.includes("X-Rikin-Offline"));
  assert.ok(swScript.includes("rikin-offline-data-v1"));
  assert.ok(swScript.includes('"/accounting/"'));
  assert.ok(swScript.includes("X-Rikin-Proxy"));
  assert.ok(swScript.includes("no-store"));
  assert.equal(swScript.toLowerCase().includes("claw" + "nify"), false);

  // Execute the SW fetch listener in a sandbox to confirm bypass & non-caching behavior
  const listeners = {};
  const cacheStore = new Map();
  const mockCaches = {
    async keys() {
      return Array.from(cacheStore.keys());
    },
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name);
      return {
        async put(req, res) {
          bucket.set(req.url, res);
        },
        async match(req) {
          const key = typeof req === "string" ? `https://ops.example.com${req}` : req.url;
          return bucket.get(key);
        },
        async keys() {
          return Array.from(bucket.keys());
        },
        async delete(key) {
          bucket.delete(key);
        },
      };
    },
    async delete(name) {
      cacheStore.delete(name);
    },
  };
  let mockNetworkRes = new Response("console.log('ok')", { status: 200 });
  const sandbox = {
    self: {
      location: { origin: "https://ops.example.com" },
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
    },
    caches: mockCaches,
    fetch: async () => mockNetworkRes,
    URL,
    Headers,
    Response,
  };
  vm.runInNewContext(swScript, sandbox);

  const dispatchFetch = (req) => {
    let responded = null;
    listeners.fetch({
      request: req,
      respondWith(p) {
        responded = p;
      },
    });
    return responded;
  };

  // Bypassed paths must NOT call event.respondWith
  assert.equal(dispatchFetch({ method: "POST", url: "https://ops.example.com/api/jobs" }), null);
  assert.equal(dispatchFetch({ method: "GET", url: "https://ops.example.com/api/events" }), null);
  assert.equal(dispatchFetch({ method: "GET", url: "https://ops.example.com/accounting", mode: "navigate" }), null);
  assert.equal(dispatchFetch({ method: "GET", url: "https://ops.example.com/accounting/assets/chunk.js" }), null);
  assert.equal(
    dispatchFetch({
      method: "GET",
      url: "https://ops.example.com/assets/bigcapital-chunk.js",
      referrer: "https://ops.example.com/accounting/invoices",
    }),
    null,
  );

  // Proxied Bigcapital /assets/* fallback carrying X-Rikin-Proxy / Cache-Control: no-store must NOT be cached
  mockNetworkRes = new Response("export default 1;", {
    status: 200,
    headers: { "Content-Type": "application/javascript", "X-Rikin-Proxy": "accounting", "Cache-Control": "no-store" },
  });
  const proxyAssetPromise = dispatchFetch({
    method: "GET",
    url: "https://ops.example.com/assets/bc-lazy.js",
    mode: "cors",
  });
  assert.ok(proxyAssetPromise);
  return proxyAssetPromise.then((res) => {
    assert.equal(res.status, 200);
    const shellBucket = cacheStore.get("rikin-offline-shell-v1");
    assert.equal(shellBucket?.has("https://ops.example.com/assets/bc-lazy.js") ?? false, false);
  });
});
