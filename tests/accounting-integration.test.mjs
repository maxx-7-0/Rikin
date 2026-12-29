import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { getRequestListener } from "@hono/node-server";

function startMockBigcapitalServer() {
  return new Promise((resolve, reject) => {
    const state = {
      requests: [],
      failApi: false,
      failValidation: false,
      customersPosted: 0,
      invoicesPosted: 0,
      paymentsPosted: 0,
      billsPosted: 0,
    };

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        let parsedBody = null;
        if (rawBody) {
          try {
            parsedBody = JSON.parse(rawBody);
          } catch {
            parsedBody = rawBody;
          }
        }
        const url = req.url || "/";
        state.requests.push({
          method: req.method,
          url,
          headers: { ...req.headers },
          body: parsedBody,
        });

        if (url === "/api/organization/current") {
          if (state.failApi) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ message: "Bigcapital maintenance" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ organization: { name: "Universal Ledger" } }));
          return;
        }

        if (url === "/redirect-test") {
          res.writeHead(302, { Location: "/login?next=/dashboard" });
          res.end();
          return;
        }

        if (url.startsWith("/abs-redirect-test")) {
          const addr = server.address();
          res.writeHead(302, { Location: `http://127.0.0.1:${addr.port}/journals?tab=1` });
          res.end();
          return;
        }

        if (url === "/" || url === "/index.html") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "X-Frame-Options": "SAMEORIGIN",
            "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; script-src 'self'",
            "Set-Cookie": "bc_session=upstream123; Path=/; HttpOnly",
          });
          res.end(
            `<!doctype html><html><head><title>Bigcapital</title></head><body><script src="/assets/app.js"></script><img src="/static/logo.png" data-src="/static/lazy.png" /><form action="/search"></form><a href="/invoices">Invoices</a></body></html>`,
          );
          return;
        }

        if (url === "/assets/app.js") {
          res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
          res.end(`window.__init = () => fetch("/api/customers").then(() => "/static/icon.svg");`);
          return;
        }

        if (url === "/assets/styles.css") {
          res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
          res.end(`body{background:url("/static/bg.png")}/* /api/test */`);
          return;
        }

        if (url === "/favicons/icon.png") {
          res.writeHead(200, { "Content-Type": "image/png" });
          res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
          return;
        }

        if (url === "/manifest.json") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ name: "Bigcapital" }));
          return;
        }

        if (url === "/status-304") {
          res.writeHead(304, { ETag: '"bc-v1"' });
          res.end();
          return;
        }

        if (url === "/api/customers" && req.method === "POST") {
          if (state.failValidation) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                message: { code: "VALIDATION_ERROR", field: "email" },
                errors: [{ field: "email", detail: "must be valid" }],
              }),
            );
            return;
          }
          if (state.failApi) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Upstream unavailable" }));
            return;
          }
          state.customersPosted += 1;
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 100 + state.customersPosted }));
          return;
        }

        if (url === "/api/sale-invoices" && req.method === "POST") {
          if (state.failApi) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invoice write failed" }));
            return;
          }
          state.invoicesPosted += 1;
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 200 + state.invoicesPosted }));
          return;
        }

        if (url === "/api/payments-received" && req.method === "POST") {
          if (state.failApi) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Payment write failed" }));
            return;
          }
          state.paymentsPosted += 1;
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 300 + state.paymentsPosted }));
          return;
        }

        if (url === "/api/bills" && req.method === "POST") {
          if (state.failApi) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Bill write failed" }));
            return;
          }
          state.billsPosted += 1;
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 400 + state.billsPosted }));
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      });
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        state,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function waitForCondition(checkFn, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await checkFn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  return await checkFn();
}

test("Bigcapital Accounting Integration: gating, settings & masking, reverse proxy rewriting, RBAC permissions, idempotent sync & failure recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-accounting-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-accounting-encryption-key-256-bit";

  const mockBigcapital = await startMockBigcapitalServer();

  const { closeLocalDatabase, initDB, openLocalDatabase, get, query, run } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const {
    ensureAuthRbacSchema,
    createUserSession,
    unlockAdminSudoWindow,
    SESSION_COOKIE_NAME,
  } = await import("../src/server/lib/auth-store.ts");
  const { hashSecret } = await import("../src/server/lib/crypto.ts");
  const { retryFailedAccountingSyncs, formatBigcapitalErrorMessage } = await import(
    "../src/server/services/bigcapitalSync.ts"
  );
  const { rewriteProxyTextBody } = await import("../src/server/routes/accounting.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();

  const honoListener = getRequestListener(async (request) => {
    const cleanHeaders = new Headers(request.headers);
    cleanHeaders.delete("if-none-match");
    cleanHeaders.delete("if-modified-since");
    const cleanReq = new Request(request, { headers: cleanHeaders });
    const res = await app.fetch(cleanReq);
    if (res.status === 304) {
      return new Response(null, { status: 204, headers: res.headers });
    }
    return res;
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (
      url.pathname.startsWith("/assets/") ||
      url.pathname.startsWith("/favicons/") ||
      url.pathname === "/manifest.json"
    ) {
      req.url = `/accounting${url.pathname}${url.search}`;
    }
    void honoListener(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Warm up app & seed Admin session (unlocked with Admin PIN) + Dispatcher user (without can_access_accounting)
    await fetch(`${baseUrl}/api/auth/me`);
    const adminUser = await get("SELECT id FROM users WHERE lower(username) = 'admin' LIMIT 1");
    assert.ok(adminUser?.id);
    const adminSession = await createUserSession({ userId: adminUser.id, userAgent: "test", ipAddress: "127.0.0.1" });
    await unlockAdminSudoWindow(adminSession.sessionId);

    const dispatcherRole = await get("SELECT id FROM roles WHERE lower(name) = 'dispatcher' LIMIT 1");
    assert.ok(dispatcherRole?.id);
    const pwHash = await hashSecret("disp1234");
    const dispatcherUser = await get(
      `INSERT INTO users (username, display_name, role_id, password_hash, is_active, must_change_password)
       VALUES ('disp.acct', 'Dispatcher User', ?, ?, 1, 0) RETURNING id`,
      [dispatcherRole.id, pwHash],
    );
    const dispatcherSession = await createUserSession({
      userId: dispatcherUser.id,
      userAgent: "test",
      ipAddress: "127.0.0.1",
    });

    const adminHeaders = {
      Cookie: `${SESSION_COOKIE_NAME}=${adminSession.rawToken}`,
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
    };
    const dispHeaders = {
      Cookie: `${SESSION_COOKIE_NAME}=${dispatcherSession.rawToken}`,
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
    };

    // ── 1. Gating when disabled ────────────────────────────────────────
    const wsDisabledRes = await fetch(`${baseUrl}/api/settings/workspace`, { headers: adminHeaders });
    assert.equal(wsDisabledRes.status, 200);
    const wsDisabled = await wsDisabledRes.json();
    assert.equal(wsDisabled.accounting_enabled, false);

    const meDisabledRes = await fetch(`${baseUrl}/api/auth/me`, { headers: adminHeaders });
    const meDisabled = await meDisabledRes.json();
    assert.equal(meDisabled.accounting_enabled, false);
    assert.equal(meDisabled.user.effectivePermissions.can_access_accounting, true);

    const meDispRes = await fetch(`${baseUrl}/api/auth/me`, { headers: dispHeaders });
    const meDisp = await meDispRes.json();
    assert.equal(meDisp.user.effectivePermissions.can_access_accounting, false);

    const proxyOffRoot = await fetch(`${baseUrl}/accounting`, { headers: adminHeaders });
    assert.equal(proxyOffRoot.status, 404);
    const proxyOffSub = await fetch(`${baseUrl}/accounting/assets/app.js`, { headers: adminHeaders });
    assert.equal(proxyOffSub.status, 404);

    // Non-admin dispatcher cannot read/write accounting settings
    const nonAdminSettings = await fetch(`${baseUrl}/api/settings/accounting`, { headers: dispHeaders });
    assert.equal(nonAdminSettings.status, 403);

    // ── 2. URL validation, settings persistence, key masking & connection test ──
    const badProtoRes = await fetch(`${baseUrl}/api/settings/accounting`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        bigcapital_url: "ftp://bigcapital:3000",
        api_key: "bc_secret_1234",
        auto_sync_invoices: true,
        auto_sync_customers: true,
        auto_sync_bills: true,
      }),
    });
    assert.equal(badProtoRes.status, 400);

    const metadataHostRes = await fetch(`${baseUrl}/api/settings/accounting`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        bigcapital_url: "http://169.254.169.254/latest/meta-data",
        api_key: "bc_secret_1234",
        auto_sync_invoices: true,
        auto_sync_customers: true,
        auto_sync_bills: true,
      }),
    });
    assert.equal(metadataHostRes.status, 400);

    // Save valid settings
    const saveRes = await fetch(`${baseUrl}/api/settings/accounting`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        bigcapital_url: `${mockBigcapital.baseUrl}/`,
        api_key: "bc_live_key_9876",
        auto_sync_invoices: true,
        auto_sync_customers: true,
        auto_sync_bills: true,
      }),
    });
    assert.equal(saveRes.status, 200);
    const savedPayload = await saveRes.json();
    assert.equal(savedPayload.enabled, true);
    assert.equal(savedPayload.accounting_enabled, true);
    assert.equal(savedPayload.bigcapital_url, mockBigcapital.baseUrl);
    assert.equal(savedPayload.has_api_key, true);
    assert.equal(savedPayload.api_key_masked, "bc_••••••••9876");
    assert.equal(savedPayload.api_key, undefined);

    // Blank or unchanged mask preserves existing api_key
    const preserveBlankRes = await fetch(`${baseUrl}/api/settings/accounting`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        bigcapital_url: mockBigcapital.baseUrl,
        api_key: "",
        auto_sync_invoices: true,
        auto_sync_customers: true,
        auto_sync_bills: true,
      }),
    });
    assert.equal(preserveBlankRes.status, 200);
    const preserved1 = await preserveBlankRes.json();
    assert.equal(preserved1.api_key_masked, "bc_••••••••9876");

    const preserveMaskRes = await fetch(`${baseUrl}/api/settings/accounting`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        bigcapital_url: mockBigcapital.baseUrl,
        api_key: "bc_••••••••9876",
        auto_sync_invoices: true,
        auto_sync_customers: true,
        auto_sync_bills: true,
      }),
    });
    assert.equal(preserveMaskRes.status, 200);
    const storedRow = await get("SELECT api_key FROM accounting_settings WHERE id = 1");
    assert.equal(storedRow.api_key, "bc_live_key_9876");

    // Test connection endpoint
    const testOkRes = await fetch(`${baseUrl}/api/settings/accounting/test`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(testOkRes.status, 200);
    const testOk = await testOkRes.json();
    assert.equal(testOk.ok, true);
    assert.equal(testOk.organization, "Universal Ledger");

    // ── 3. Proxy auth gating, RBAC, header stripping & rewriting ───────
    const wsEnabledRes = await fetch(`${baseUrl}/api/settings/workspace`, { headers: adminHeaders });
    const wsEnabled = await wsEnabledRes.json();
    assert.equal(wsEnabled.accounting_enabled, true);

    // Unauthenticated request rejected 401
    const unauthProxyRes = await fetch(`${baseUrl}/accounting`);
    assert.equal(unauthProxyRes.status, 401);

    // Dispatcher without can_access_accounting rejected 403
    const dispForbiddenRes = await fetch(`${baseUrl}/accounting`, { headers: dispHeaders });
    assert.equal(dispForbiddenRes.status, 403);

    // Granting ONLY can_access_accounting (without action.view_part_cost) must STILL reject 403
    await run(
      "INSERT INTO role_permissions (role_id, permission_key, enabled) VALUES (?, 'can_access_accounting', 1) ON CONFLICT(role_id, permission_key) DO UPDATE SET enabled = 1",
      [dispatcherRole.id],
    );
    const dispWithoutCostPermRes = await fetch(`${baseUrl}/accounting`, { headers: dispHeaders });
    assert.equal(dispWithoutCostPermRes.status, 403);

    // Granting BOTH can_access_accounting AND action.view_part_cost (permission-key driven) allows /accounting access
    await run(
      "INSERT INTO role_permissions (role_id, permission_key, enabled) VALUES (?, 'action.view_part_cost', 1) ON CONFLICT(role_id, permission_key) DO UPDATE SET enabled = 1",
      [dispatcherRole.id],
    );
    const dispAllowedRes = await fetch(`${baseUrl}/accounting`, { headers: dispHeaders });
    assert.equal(dispAllowedRes.status, 200);
    assert.equal(dispAllowedRes.headers.get("x-rikin-proxy"), "accounting");
    assert.equal(dispAllowedRes.headers.get("cache-control"), "no-store");

    // Admin fetches proxied HTML
    const proxyHtmlRes = await fetch(`${baseUrl}/accounting`, { headers: adminHeaders });
    assert.equal(proxyHtmlRes.status, 200);
    assert.equal(proxyHtmlRes.headers.get("x-rikin-proxy"), "accounting");
    assert.equal(proxyHtmlRes.headers.get("cache-control"), "no-store");
    assert.equal(proxyHtmlRes.headers.get("x-frame-options"), null);
    const cspHeader = proxyHtmlRes.headers.get("content-security-policy") || "";
    assert.ok(!cspHeader.includes("frame-ancestors 'none'"));
    assert.ok(cspHeader.includes("frame-ancestors 'self'"));

    const htmlBody = await proxyHtmlRes.text();
    assert.ok(htmlBody.includes(`<base href="/accounting/" />`));
    assert.ok(htmlBody.includes(`src="/accounting/assets/app.js"`));
    assert.ok(htmlBody.includes(`src="/accounting/static/logo.png"`));
    assert.ok(htmlBody.includes(`data-src="/accounting/static/lazy.png"`));
    assert.ok(htmlBody.includes(`action="/accounting/search"`));
    assert.ok(htmlBody.includes(`href="/accounting/invoices"`));
    assert.ok(cspHeader.includes("'unsafe-inline'"));

    // Verify inline shim is injected inside <head> before Bigcapital's bundle script
    const headEndIdx = htmlBody.indexOf("</head>");
    const bundleScriptIdx = htmlBody.indexOf(`src="/accounting/assets/app.js"`);
    const shimMatch = htmlBody.match(/<head><base href="\/accounting\/" \/><script>([\s\S]*?)<\/script>/);
    assert.ok(shimMatch && shimMatch[1], "Expected inline shim script immediately after <base> inside <head>");
    assert.ok(headEndIdx > 0 && headEndIdx < bundleScriptIdx);

    // Execute the inline shim in a sandboxed browser-like context to verify history + fetch + XHR + DOM preloader behavior
    const historyCalls = [];
    const fetchCalls = [];
    const xhrOpenCalls = [];
    class MockElement {
      constructor(tag) {
        this.tagName = tag.toUpperCase();
        this.attrs = {};
      }
      setAttribute(name, value) {
        this.attrs[name.toLowerCase()] = value;
      }
      getAttribute(name) {
        return this.attrs[name.toLowerCase()] ?? null;
      }
    }
    class MockScriptElement extends MockElement {
      constructor() {
        super("script");
      }
      get src() {
        return this.attrs.src || "";
      }
      set src(v) {
        this.attrs.src = v;
      }
    }
    class MockLinkElement extends MockElement {
      constructor() {
        super("link");
      }
      get href() {
        return this.attrs.href || "";
      }
      set href(v) {
        this.attrs.href = v;
      }
    }
    const mockWindow = {
      location: {
        origin: "https://erp.example.com",
        pathname: "/accounting/invoices",
        search: "?tab=open",
        hash: "#top",
      },
      history: {
        state: { initial: true },
        replaceState(state, title, url) {
          historyCalls.push({ method: "replaceState", state, title, url });
        },
        pushState(state, title, url) {
          historyCalls.push({ method: "pushState", state, title, url });
        },
      },
      fetch(input, init) {
        fetchCalls.push({ input, init });
        return Promise.resolve({ ok: true });
      },
      XMLHttpRequest: function MockXHR() {},
      Element: MockElement,
      document: {
        createElement(tag) {
          const lower = String(tag).toLowerCase();
          if (lower === "script") return new MockScriptElement();
          if (lower === "link") return new MockLinkElement();
          return new MockElement(lower);
        },
      },
    };
    mockWindow.XMLHttpRequest.prototype.open = function (method, url, asyncFlag) {
      xhrOpenCalls.push({ method, url, asyncFlag });
    };
    vm.runInNewContext(shimMatch[1], {
      window: mockWindow,
      Element: MockElement,
      document: mockWindow.document,
      URL,
      Request,
    });

    assert.deepEqual(historyCalls[0], {
      method: "replaceState",
      state: { initial: true },
      title: "",
      url: "/invoices?tab=open#top",
    });

    mockWindow.history.pushState({ a: 1 }, "", "/accounting/bills?page=2");
    mockWindow.history.replaceState({ a: 2 }, "", "/accounting");
    assert.equal(historyCalls[1].url, "/bills?page=2");
    assert.equal(historyCalls[2].url, "/");

    await mockWindow.fetch("/api/customers", { method: "GET" });
    await mockWindow.fetch("https://erp.example.com/api/invoices?limit=10");
    await mockWindow.fetch("/accounting/api/already");
    assert.equal(fetchCalls[0].input, "/accounting/api/customers");
    assert.equal(fetchCalls[1].input, "https://erp.example.com/accounting/api/invoices?limit=10");
    assert.equal(fetchCalls[2].input, "/accounting/api/already");

    const xhr = new mockWindow.XMLHttpRequest();
    xhr.open("POST", "/api/payments", true);
    xhr.open("GET", "/static/logo.png", true);
    assert.equal(xhrOpenCalls[0].url, "/accounting/api/payments");
    assert.equal(xhrOpenCalls[1].url, "/static/logo.png");

    // Verify dynamic Vite modulepreload <script> & <link> rewriting via property setters and setAttribute
    const dynScript = mockWindow.document.createElement("script");
    dynScript.src = "/assets/lazy-chunk.js";
    assert.equal(dynScript.src, "/accounting/assets/lazy-chunk.js");
    dynScript.setAttribute("src", "/static/worker.js");
    assert.equal(dynScript.getAttribute("src"), "/accounting/static/worker.js");
    dynScript.src = "/accounting/assets/already.js";
    assert.equal(dynScript.src, "/accounting/assets/already.js");
    dynScript.src = "https://cdn.example.com/lib.js";
    assert.equal(dynScript.src, "https://cdn.example.com/lib.js");

    const dynLink = mockWindow.document.createElement("link");
    dynLink.href = "/assets/lazy-chunk.css";
    assert.equal(dynLink.href, "/accounting/assets/lazy-chunk.css");
    dynLink.setAttribute("href", "/favicons/icon-32.png");
    assert.equal(dynLink.getAttribute("href"), "/accounting/favicons/icon-32.png");
    dynLink.href = "https://erp.example.com/assets/vendor.js";
    assert.equal(dynLink.href, "https://erp.example.com/accounting/assets/vendor.js");

    // Verify Bearer header was injected and rikin_session cookie was stripped
    const lastHtmlReq = mockBigcapital.state.requests.find((r) => r.url === "/");
    assert.equal(lastHtmlReq.headers.authorization, "Bearer bc_live_key_9876");
    assert.ok(!(lastHtmlReq.headers.cookie || "").includes(SESSION_COOKIE_NAME));

    // JS and CSS bundles must pass through byte-for-byte unchanged (never regex-rewritten)
    const rawJsSample = `window.__init = () => fetch("/api/customers").then(() => "/static/icon.svg");`;
    const rawCssSample = `body{background:url("/static/bg.png")}/* /api/test */`;
    assert.equal(rewriteProxyTextBody(rawJsSample, false), rawJsSample);
    assert.equal(rewriteProxyTextBody(rawCssSample, false), rawCssSample);

    const proxyJsRes = await fetch(`${baseUrl}/accounting/assets/app.js`, { headers: adminHeaders });
    assert.equal(proxyJsRes.status, 200);
    const jsBody = await proxyJsRes.text();
    assert.equal(jsBody, rawJsSample);

    const proxyCssRes = await fetch(`${baseUrl}/accounting/assets/styles.css`, { headers: adminHeaders });
    assert.equal(proxyCssRes.status, 200);
    const cssBody = await proxyCssRes.text();
    assert.equal(cssBody, rawCssSample);

    // Root-level missing /assets/*, /favicons/*, and /manifest.json requests forward into /accounting proxy
    const rootAssetRes = await fetch(`${baseUrl}/assets/app.js`, { headers: adminHeaders });
    assert.equal(rootAssetRes.status, 200);
    assert.equal(await rootAssetRes.text(), rawJsSample);

    const rootFaviconRes = await fetch(`${baseUrl}/favicons/icon.png`, { headers: adminHeaders });
    assert.equal(rootFaviconRes.status, 200);
    assert.equal(rootFaviconRes.headers.get("content-type"), "image/png");

    const rootManifestRes = await fetch(`${baseUrl}/manifest.json`, { headers: adminHeaders });
    assert.equal(rootManifestRes.status, 200);
    assert.deepEqual(await rootManifestRes.json(), { name: "Bigcapital" });

    // Conditional headers are stripped and upstream HTTP 304 is converted to 204 without crashing Node 22 undici
    const condRes = await fetch(`${baseUrl}/accounting/status-304`, {
      headers: {
        ...adminHeaders,
        "If-None-Match": '"bc-v1"',
        "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT",
      },
    });
    assert.equal(condRes.status, 204);
    const req304 = mockBigcapital.state.requests.find((r) => r.url === "/status-304");
    assert.equal(req304.headers["if-none-match"], undefined);
    assert.equal(req304.headers["if-modified-since"], undefined);

    // Redirect Location rewriting (relative + absolute upstream origin)
    const relRedirRes = await fetch(`${baseUrl}/accounting/redirect-test`, {
      headers: adminHeaders,
      redirect: "manual",
    });
    assert.equal(relRedirRes.status, 302);
    assert.equal(relRedirRes.headers.get("location"), "/accounting/login?next=/dashboard");

    const absRedirRes = await fetch(`${baseUrl}/accounting/abs-redirect-test`, {
      headers: adminHeaders,
      redirect: "manual",
    });
    assert.equal(absRedirRes.status, 302);
    assert.equal(absRedirRes.headers.get("location"), "/accounting/journals?tab=1");

    // ── 4. Background idempotent sync & offline resilience ─────────────
    // Create customer (triggers background customer sync)
    const custRes = await fetch(`${baseUrl}/api/customers`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "Northwind Logistics",
        email: "ap@northwind.example",
        phone: "555-0199",
        address: "100 Harbor Way",
        city: "Portland",
        state: "OR",
        zip: "97201",
      }),
    });
    assert.equal(custRes.status, 201);
    const createdCustomer = await custRes.json();

    const custMap = await waitForCondition(() =>
      get("SELECT * FROM accounting_sync_map WHERE entity_type = 'customer' AND local_id = ?", [createdCustomer.id]),
    );
    assert.equal(custMap.sync_status, "synced");
    assert.equal(custMap.external_id, "101");
    const custReq = mockBigcapital.state.requests.find((r) => r.method === "POST" && r.url === "/api/customers");
    assert.ok(custReq && custReq.body);
    assert.equal(custReq.body.displayName, "Northwind Logistics");
    assert.equal(custReq.body.currencyCode, "USD");

    // Create invoice and record full payment (triggers paid invoice + payment sync)
    const invRow = await get(
      `INSERT INTO invoices (identifier, customer_id, status, subtotal, tax_rate, tax_amount, total, due_date)
       VALUES ('INV-TEST-001', ?, 'sent', 200, 0, 0, 200, '2026-12-31') RETURNING *`,
      [createdCustomer.id],
    );
    await run(
      `INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, total)
       VALUES (?, 'Diagnostic & Calibration', 1, 200, 200)`,
      [invRow.id],
    );

    const payRes = await fetch(`${baseUrl}/api/invoices/${invRow.id}/payments`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        amount: 200,
        method: "card",
        reference: "CH-TEST-1",
      }),
    });
    assert.equal(payRes.status, 201);

    const invMap = await waitForCondition(async () => {
      const i = await get("SELECT * FROM accounting_sync_map WHERE entity_type = 'invoice' AND local_id = ?", [
        invRow.id,
      ]);
      const p = await get("SELECT * FROM accounting_sync_map WHERE entity_type = 'payment' LIMIT 1");
      return i && p ? { i, p } : null;
    });
    assert.equal(invMap.i.sync_status, "synced");
    assert.equal(invMap.p.sync_status, "synced");
    assert.equal(mockBigcapital.state.customersPosted, 1);
    assert.equal(mockBigcapital.state.invoicesPosted, 1);
    assert.equal(mockBigcapital.state.paymentsPosted, 1);
    const invReq = mockBigcapital.state.requests.find((r) => r.method === "POST" && r.url === "/api/sale-invoices");
    assert.ok(invReq && invReq.body);
    assert.equal(invReq.body.customerId, 101);
    assert.equal(typeof invReq.body.customerId, "number");
    const payReq = mockBigcapital.state.requests.find((r) => r.method === "POST" && r.url === "/api/payments-received");
    assert.ok(payReq && payReq.body);
    assert.equal(payReq.body.customerId, 101);
    assert.equal(payReq.body.entries[0].invoiceId, 201);

    // Re-marking paid via PUT must NOT duplicate invoice/customer/payment posts
    const putAgainRes = await fetch(`${baseUrl}/api/invoices/${invRow.id}`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ status: "paid" }),
    });
    assert.equal(putAgainRes.status, 200);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(mockBigcapital.state.customersPosted, 1);
    assert.equal(mockBigcapital.state.invoicesPosted, 1);
    assert.equal(mockBigcapital.state.paymentsPosted, 1);

    // Test failure logging when Bigcapital is down & non-blocking PO submission
    mockBigcapital.state.failApi = true;
    const poRow = await get(
      `INSERT INTO purchase_orders (identifier, vendor_name, vendor_invoice_number, status, subtotal, tax_amount, total)
       VALUES ('PO-TEST-001', 'Supply House Co', 'VINV-77', 'draft', 145, 0, 145) RETURNING *`,
    );
    await run(
      `INSERT INTO purchase_order_items (purchase_order_id, part_name, part_number, qty_ordered, unit_cost, total)
       VALUES (?, 'Control Board', 'CB-900', 1, 145, 145)`,
      [poRow.id],
    );

    const poSubmitRes = await fetch(`${baseUrl}/api/purchase-orders/${poRow.id}`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ status: "submitted" }),
    });
    // Primary Rikin mutation succeeds even while Bigcapital returns 500
    assert.equal(poSubmitRes.status, 200);

    const failedBillMap = await waitForCondition(async () => {
      const m = await get("SELECT * FROM accounting_sync_map WHERE entity_type = 'bill' AND local_id = ?", [poRow.id]);
      return m && m.sync_status === "failed" ? m : null;
    });
    assert.equal(failedBillMap.sync_status, "failed");
    assert.ok(failedBillMap.error_message.includes("HTTP 500"));

    const settingsWithErr = await get("SELECT last_error FROM accounting_settings WHERE id = 1");
    assert.ok(settingsWithErr.last_error.includes("HTTP 500"));

    // Restore Bigcapital & retry failed via endpoint
    mockBigcapital.state.failApi = false;
    const retryRes = await fetch(`${baseUrl}/api/settings/accounting/retry-failed`, {
      method: "POST",
      headers: adminHeaders,
    });
    assert.equal(retryRes.status, 200);
    const retryPayload = await retryRes.json();
    assert.equal(retryPayload.attempted, 1);
    assert.equal(retryPayload.succeeded, 1);
    assert.equal(retryPayload.failed, 0);
    assert.equal(mockBigcapital.state.billsPosted, 1);

    const recoveredBill = await get("SELECT * FROM accounting_sync_map WHERE entity_type = 'bill' AND local_id = ?", [
      poRow.id,
    ]);
    assert.equal(recoveredBill.sync_status, "synced");
    assert.equal(recoveredBill.external_id, "401");
    assert.equal(recoveredBill.error_message, null);

    // Verify structured Bigcapital HTTP 400 validation errors serialize into clean human-readable text (never [object Object])
    const err1 = formatBigcapitalErrorMessage({ message: { code: "BAD_INPUT", field: "name" } }, "", 400, "Bad Request");
    assert.ok(!err1.includes("[object Object]") && err1.includes("BAD_INPUT") && err1.includes("name"));
    const err2 = formatBigcapitalErrorMessage({ error: ["field_a required", "field_b invalid"] }, "", 400, "Bad Request");
    assert.ok(!err2.includes("[object Object]") && err2.includes("field_a required") && err2.includes("field_b invalid"));
    const err3 = formatBigcapitalErrorMessage({ errors: [{ field: "total", msg: "must be > 0" }] }, "", 400, "Bad Request");
    assert.ok(!err3.includes("[object Object]") && err3.includes("total") && err3.includes("must be > 0"));

    mockBigcapital.state.failValidation = true;
    const badCustRes = await fetch(`${baseUrl}/api/customers`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "Validation Failure Test Co",
        email: "invalid-email",
      }),
    });
    assert.equal(badCustRes.status, 201);
    const badCust = await badCustRes.json();
    const badCustMap = await waitForCondition(async () => {
      const m = await get("SELECT * FROM accounting_sync_map WHERE entity_type = 'customer' AND local_id = ?", [
        badCust.id,
      ]);
      return m && m.sync_status === "failed" ? m : null;
    });
    assert.ok(badCustMap.error_message.includes("HTTP 400:"));
    assert.ok(!badCustMap.error_message.includes("[object Object]"));
    assert.ok(badCustMap.error_message.includes("VALIDATION_ERROR"));
    mockBigcapital.state.failValidation = false;

    // Suppress unused helper warning while confirming helper export works cleanly
    assert.equal(typeof retryFailedAccountingSyncs, "function");
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
    await mockBigcapital.close();
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    rmSync(dir, { recursive: true, force: true });
  }
});
