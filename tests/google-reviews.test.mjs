import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

function startMockSmtpServer() {
  return new Promise((resolve, reject) => {
    const received = [];
    const server = net.createServer((socket) => {
      let state = "CMD";
      let current = { from: "", to: [], data: "" };
      let buffer = "";
      socket.write("220 mock-smtp.local ESMTP Ready\r\n");

      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        while (true) {
          if (state === "DATA") {
            const endIdx = buffer.indexOf("\r\n.\r\n");
            if (endIdx === -1) break;
            current.data += buffer.slice(0, endIdx);
            buffer = buffer.slice(endIdx + 5);
            received.push({ ...current, to: [...current.to] });
            current = { from: "", to: [], data: "" };
            state = "CMD";
            socket.write("250 2.0.0 OK queued\r\n");
            continue;
          }
          const lineIdx = buffer.indexOf("\r\n");
          if (lineIdx === -1) break;
          const line = buffer.slice(0, lineIdx);
          buffer = buffer.slice(lineIdx + 2);
          const upper = line.toUpperCase();

          if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
            socket.write("250-mock-smtp.local\r\n250 AUTH PLAIN LOGIN\r\n");
          } else if (upper.startsWith("AUTH PLAIN")) {
            socket.write("235 2.7.0 Authentication successful\r\n");
          } else if (upper.startsWith("AUTH LOGIN")) {
            state = "AUTH_USER";
            socket.write("334 VXNlcm5hbWU6\r\n");
          } else if (state === "AUTH_USER") {
            state = "AUTH_PASS";
            socket.write("334 UGFzc3dvcmQ6\r\n");
          } else if (state === "AUTH_PASS") {
            state = "CMD";
            socket.write("235 2.7.0 Authentication successful\r\n");
          } else if (upper.startsWith("MAIL FROM:")) {
            current.from = line.slice(10).trim();
            socket.write("250 2.1.0 OK\r\n");
          } else if (upper.startsWith("RCPT TO:")) {
            current.to.push(line.slice(8).trim());
            socket.write("250 2.1.5 OK\r\n");
          } else if (upper === "DATA") {
            state = "DATA";
            socket.write("354 Start mail input; end with <CRLF>.<CRLF>\r\n");
          } else if (upper === "QUIT") {
            socket.write("221 2.0.0 Bye\r\n");
            socket.end();
          } else if (upper === "RSET" || upper === "NOOP") {
            socket.write("250 OK\r\n");
          } else {
            socket.write("250 OK\r\n");
          }
        }
      });
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        received,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("Automated Google Review Funnel: kill-switch, selectable triggers, idempotent queue, persistent worker, unauthenticated /rate/:token compliant vs gated flows, dispatcher feedback resolution, and admin audit log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-google-reviews-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  const prevAppUrl = process.env.APP_URL;
  delete process.env.APP_URL;
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-reviews-encryption-key-256-bit-secret";

  const mockSmtp = await startMockSmtpServer();

  const { closeLocalDatabase, initDB, openLocalDatabase, get, query } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema, createUserSession, unlockAdminSudoWindow } = await import(
    "../src/server/lib/auth-store.ts"
  );
  const { ensureReviewSchema, processDueReviewRequests } = await import("../src/server/routes/reviews.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();
  await ensureReviewSchema();

  const server = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseHttp = `http://127.0.0.1:${addr.port}`;

  // Warm up startup migrations
  await fetch(`${baseHttp}/api/auth/me`);

  try {
    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin'");
    const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
    assert.ok(adminUser);

    const adminSess = await createUserSession({
      userId: adminUser.id,
      ipAddress: "127.0.0.1",
      userAgent: "reviews-test",
    });

    const req = async (path, { method = "GET", token, body, headers: extra = {} } = {}) => {
      const headers = { ...extra };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(`${baseHttp}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json };
    };

    // 1. Admin settings require Step-Up PIN (403 while locked)
    assert.equal((await req("/api/settings/reviews", { token: adminSess.rawToken })).status, 403);
    await unlockAdminSudoWindow(adminSess.sessionId);

    // 2. Verify safe defaults: enabled = false, gating_enabled = false, trigger = work_order_completed
    const initCfg = await req("/api/settings/reviews", { token: adminSess.rawToken });
    assert.equal(initCfg.status, 200);
    assert.equal(initCfg.json.settings.enabled, false);
    assert.equal(initCfg.json.settings.gating_enabled, false);
    assert.equal(initCfg.json.settings.trigger_event, "work_order_completed");
    assert.equal(initCfg.json.settings.send_delay_minutes, 30);
    assert.equal(initCfg.json.settings.channel, "email");
    assert.equal(initCfg.json.sms_configured, false);

    // Configure local mock SMTP so queue worker delivers real emails
    const smtpSave = await req("/api/settings/comms/smtp", {
      method: "PUT",
      token: adminSess.rawToken,
      body: {
        email_enabled: true,
        smtp_host: "127.0.0.1",
        smtp_port: mockSmtp.port,
        smtp_secure: false,
        smtp_user: "reviews@serviceelite.test",
        smtp_pass: "secret-pass",
        smtp_from_name: "Service Elite",
        event_toggles: {
          booking_confirmed: { email: false, sms: false },
          tech_en_route: { email: false, sms: false },
          job_completed: { email: false, sms: false },
        },
      },
    });
    assert.equal(smtpSave.status, 200);

    // 3. Cannot enable without valid https:// URL, and cannot select SMS when unconfigured
    const badEnable = await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { enabled: true, google_review_url: "" },
    });
    assert.equal(badEnable.status, 400);

    const badHttpUrl = await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { enabled: true, google_review_url: "http://g.page/r/insecure/review" },
    });
    assert.equal(badHttpUrl.status, 400);

    const badSms = await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { channel: "sms" },
    });
    assert.equal(badSms.status, 400);

    // Seed customer + jobs helper
    const custRes = await req("/api/customers", {
      method: "POST",
      token: adminSess.rawToken,
      body: {
        name: "Maya Lin",
        email: "maya@homeowner.test",
        phone: "512-555-0144",
        address: "101 Oak St",
      },
    });
    assert.equal(custRes.status, 201);
    const customerId = custRes.json.id;

    const createJob = async (notes) => {
      const r = await req("/api/jobs", {
        method: "POST",
        token: adminSess.rawToken,
        body: {
          customer_id: customerId,
          scheduled_date: "2026-12-15",
          scheduled_time: "09:00",
          notes,
        },
      });
      assert.equal(r.status, 201);
      return r.json.id;
    };

    // 4. Kill-switch OFF: completing a job ignores trigger; manual send returns 403
    const jobOff = await createJob("Kill-switch OFF test");
    assert.equal(
      (await req(`/api/jobs/${jobOff}`, { method: "PUT", token: adminSess.rawToken, body: { status: "completed" } })).status,
      200,
    );
    assert.equal(
      await get("SELECT id FROM review_requests WHERE work_order_id = ?", [jobOff]),
      undefined,
      "Kill-switch OFF must not queue review requests",
    );
    assert.equal(
      (await req(`/api/jobs/${jobOff}/review-request`, { method: "POST", token: adminSess.rawToken, body: {} })).status,
      403,
    );

    // 5. Enable module with valid https:// URL and 30-min delay
    const googleUrl = "https://g.page/r/rikin-demo-profile/review";
    const enableRes = await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: {
        enabled: true,
        google_review_url: googleUrl,
        trigger_event: "work_order_completed",
        send_delay_minutes: 30,
        gating_enabled: false,
      },
    });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.json.settings.enabled, true);

    // 6. work_order_completed trigger + idempotency when reopened and re-completed
    const job1 = await createJob("Complete trigger test");
    assert.equal(
      (await req(`/api/jobs/${job1}`, { method: "PUT", token: adminSess.rawToken, body: { status: "completed" } })).status,
      200,
    );
    const req1 = await get("SELECT * FROM review_requests WHERE work_order_id = ?", [job1]);
    assert.ok(req1, "Completing job should queue review_requests row");
    assert.equal(req1.status, "scheduled");
    const scheduledMs = Date.parse(req1.scheduled_for);
    assert.ok(scheduledMs > Date.now() + 25 * 60_000, "scheduled_for should reflect 30m delay");

    // Reopen and re-complete job1 -> MUST NOT duplicate or overwrite row
    await req(`/api/jobs/${job1}`, { method: "PUT", token: adminSess.rawToken, body: { status: "in_progress" } });
    await req(`/api/jobs/${job1}`, { method: "PUT", token: adminSess.rawToken, body: { status: "completed" } });
    const countJob1 = await get("SELECT COUNT(*) AS n FROM review_requests WHERE work_order_id = ?", [job1]);
    assert.equal(countJob1.n, 1);

    // Worker run BEFORE scheduled_for sends nothing
    const earlyRun = await processDueReviewRequests({ origin: baseHttp });
    assert.equal(earlyRun.sent, 0);
    assert.equal(mockSmtp.received.filter((m) => m.data.includes("/rate/")).length, 0);

    // Worker run AFTER scheduled_for delivers email via SMTP and updates status = 'sent'
    const futureIso = new Date(Date.now() + 35 * 60_000).toISOString();
    const dueRun = await processDueReviewRequests({ nowIso: futureIso, origin: baseHttp });
    assert.equal(dueRun.sent, 1);
    const sentReviewEmails = mockSmtp.received.filter((m) => m.data.includes("/rate/"));
    assert.equal(sentReviewEmails.length, 1);
    assert.ok(sentReviewEmails[0].data.includes(`/rate/${req1.token}`));

    const req1Sent = await get("SELECT * FROM review_requests WHERE id = ?", [req1.id]);
    assert.equal(req1Sent.status, "sent");
    assert.ok(req1Sent.sent_at);

    // 7. Trigger event = invoice_sent
    const switchSent = await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { trigger_event: "invoice_sent", send_delay_minutes: 0 },
    });
    assert.equal(switchSent.status, 200);

    const job2 = await createJob("Invoice sent trigger test");
    // Completing job2 must NOT queue under invoice_sent trigger
    await req(`/api/jobs/${job2}`, { method: "PUT", token: adminSess.rawToken, body: { status: "completed" } });
    assert.equal(await get("SELECT id FROM review_requests WHERE work_order_id = ?", [job2]), undefined);

    const inv2 = await req("/api/invoices", {
      method: "POST",
      token: adminSess.rawToken,
      body: {
        customer_id: customerId,
        job_id: job2,
        lines: [{ description: "Service visit", quantity: 1, unit_price: 150 }],
      },
    });
    assert.equal(inv2.status, 201);
    await req(`/api/invoices/${inv2.json.id}`, {
      method: "PUT",
      token: adminSess.rawToken,
      body: { status: "sent" },
    });
    const req2 = await get("SELECT * FROM review_requests WHERE work_order_id = ?", [job2]);
    assert.ok(req2, "Marking invoice sent should queue review_requests row");

    // 8. Trigger event = invoice_paid
    await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { trigger_event: "invoice_paid", send_delay_minutes: 0 },
    });
    const job3 = await createJob("Invoice paid trigger test");
    const inv3 = await req("/api/invoices", {
      method: "POST",
      token: adminSess.rawToken,
      body: {
        customer_id: customerId,
        job_id: job3,
        lines: [{ description: "Repair visit", quantity: 1, unit_price: 200 }],
      },
    });
    assert.equal(inv3.status, 201);
    const sendInv3 = await req(`/api/invoices/${inv3.json.id}`, {
      method: "PUT",
      token: adminSess.rawToken,
      body: { status: "sent" },
    });
    assert.equal(sendInv3.status, 200);
    const payRes = await req(`/api/invoices/${inv3.json.id}/payments`, {
      method: "POST",
      token: adminSess.rawToken,
      body: { amount: Number(inv3.json.total) || 200, method: "card" },
    });
    assert.equal(payRes.status, 201);
    assert.equal(payRes.json.status, "paid");
    const req3 = await get("SELECT * FROM review_requests WHERE work_order_id = ?", [job3]);
    assert.ok(req3, "Paying invoice should queue review_requests row");

    // 9. Trigger event = manual_only + manual button endpoint idempotency
    await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { trigger_event: "manual_only" },
    });
    const job4 = await createJob("Manual review send test");
    await req(`/api/jobs/${job4}`, { method: "PUT", token: adminSess.rawToken, body: { status: "completed" } });
    assert.equal(await get("SELECT id FROM review_requests WHERE work_order_id = ?", [job4]), undefined);

    const manual1 = await req(`/api/jobs/${job4}/review-request`, {
      method: "POST",
      token: adminSess.rawToken,
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "dispatch.rikin-demo.com",
      },
      body: {},
    });
    assert.equal(manual1.status, 201);
    assert.equal(manual1.json.already_exists, false);
    assert.equal(manual1.json.request.status, "sent");
    const unfold = (raw) => String(raw || "").replace(/=\r?\n/g, "");
    const proxyMail = mockSmtp.received.find((m) => unfold(m.data).includes(`/rate/${manual1.json.request.token}`));
    assert.ok(proxyMail, "Manual send should deliver review email via SMTP");
    assert.ok(
      unfold(proxyMail.data).includes(`https://dispatch.rikin-demo.com/rate/${manual1.json.request.token}`),
      "Review email link should honor X-Forwarded-Proto and X-Forwarded-Host behind reverse proxy",
    );

    // Explicit APP_URL overrides forwarded host headers
    process.env.APP_URL = "https://app.rikin-prod.com";
    const job4b = await createJob("APP_URL precedence test");
    const manualAppUrl = await req(`/api/jobs/${job4b}/review-request`, {
      method: "POST",
      token: adminSess.rawToken,
      headers: {
        "x-forwarded-proto": "http",
        "x-forwarded-host": "spoofed.example.net",
      },
      body: {},
    });
    assert.equal(manualAppUrl.status, 201);
    const appUrlMail = mockSmtp.received.find((m) => unfold(m.data).includes(`/rate/${manualAppUrl.json.request.token}`));
    assert.ok(
      appUrlMail && unfold(appUrlMail.data).includes(`https://app.rikin-prod.com/rate/${manualAppUrl.json.request.token}`),
      "Explicit APP_URL must take precedence over forwarded headers",
    );
    delete process.env.APP_URL;

    // Second manual click is idempotent
    const manual2 = await req(`/api/jobs/${job4}/review-request`, {
      method: "POST",
      token: adminSess.rawToken,
      body: {},
    });
    assert.equal(manual2.status, 200);
    assert.equal(manual2.json.already_exists, true);

    // 10. Unauthenticated public /api/public/rate/:token (NO session cookie, NO Bearer token, NO X-Requested-With)
    // 10a. 5-Star submission -> google_link_shown = 1 & redirect_url returned
    const pubGet1 = await req(`/api/public/rate/${req1.token}`);
    assert.equal(pubGet1.status, 200);
    assert.equal(pubGet1.json.gating_enabled, false);
    assert.equal(pubGet1.json.google_review_url, googleUrl);

    const pubRate5 = await req(`/api/public/rate/${req1.token}`, {
      method: "POST",
      body: { rating: 5 },
    });
    assert.equal(pubRate5.status, 200);
    assert.equal(pubRate5.json.google_link_shown, true);
    assert.equal(pubRate5.json.redirect_url, googleUrl);
    const req1Rated = await get("SELECT status, rating, google_link_shown FROM review_requests WHERE id = ?", [req1.id]);
    assert.equal(req1Rated.status, "rated");
    assert.equal(req1Rated.rating, 5);
    assert.equal(req1Rated.google_link_shown, 1);

    // 10b. 1-3 Star compliant default (gating_enabled = 0) -> private feedback saved AND google_link_shown = 1
    const pubRate2 = await req(`/api/public/rate/${req2.token}`, {
      method: "POST",
      body: { rating: 2, private_feedback: "Arrival window slipped by 40 minutes." },
    });
    assert.equal(pubRate2.status, 200);
    assert.equal(pubRate2.json.gating_enabled, false);
    assert.equal(pubRate2.json.google_link_shown, true);
    assert.equal(pubRate2.json.google_review_url, googleUrl);
    assert.equal(pubRate2.json.redirect_url, null);

    // 10c. Toggle review gating ON live -> previously created req3 immediately evaluates gated!
    const enableGating = await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { gating_enabled: true },
    });
    assert.equal(enableGating.status, 200);

    const pubGet3Gated = await req(`/api/public/rate/${req3.token}`);
    assert.equal(pubGet3Gated.status, 200);
    assert.equal(pubGet3Gated.json.gating_enabled, true);
    assert.equal(pubGet3Gated.json.google_review_url, null, "Gated mode must not leak Google URL on GET");

    const pubRate1Gated = await req(`/api/public/rate/${req3.token}`, {
      method: "POST",
      body: { rating: 1, private_feedback: "Unit is still leaking after visit." },
    });
    assert.equal(pubRate1Gated.status, 200);
    assert.equal(pubRate1Gated.json.gating_enabled, true);
    assert.equal(pubRate1Gated.json.google_link_shown, false);
    assert.equal(pubRate1Gated.json.google_review_url, null);
    assert.equal(pubRate1Gated.json.redirect_url, null);

    const req3Rated = await get("SELECT rating, private_feedback, google_link_shown FROM review_requests WHERE id = ?", [req3.id]);
    assert.equal(req3Rated.rating, 1);
    assert.equal(req3Rated.google_link_shown, 0);
    assert.match(req3Rated.private_feedback, /still leaking/i);

    // Toggle gating back OFF to record disabled_review_gating audit entry
    await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { gating_enabled: false },
    });

    // 11. Dispatcher Customer Feedback drawer feed & Mark Resolved
    const fbBefore = await req("/api/reviews/feedback", { token: adminSess.rawToken });
    assert.equal(fbBefore.status, 200);
    assert.equal(fbBefore.json.open_count, 2);
    assert.equal(fbBefore.json.resolved_count, 0);
    assert.equal(fbBefore.json.items.length, 2, "Only 1-3 star ratings should appear in low-rating feedback feed");

    const resolveRes = await req(`/api/reviews/feedback/${req3.id}/resolve`, {
      method: "POST",
      token: adminSess.rawToken,
      body: { resolved: true },
    });
    assert.equal(resolveRes.status, 200);
    const fbAfter = await req("/api/reviews/feedback", { token: adminSess.rawToken });
    assert.equal(fbAfter.json.open_count, 1);
    assert.equal(fbAfter.json.resolved_count, 1);

    // 12. Kill-switch sweep: schedule a pending row, turn enabled OFF, verify worker marks it 'skipped' without sending
    await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { trigger_event: "work_order_completed", send_delay_minutes: 30 },
    });
    const job5 = await createJob("Kill-switch sweep test");
    await req(`/api/jobs/${job5}`, { method: "PUT", token: adminSess.rawToken, body: { status: "completed" } });
    const req5Before = await get("SELECT * FROM review_requests WHERE work_order_id = ?", [job5]);
    assert.equal(req5Before.status, "scheduled");

    const emailsBeforeKill = mockSmtp.received.length;
    await req("/api/settings/reviews", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { enabled: false },
    });

    const killSweep = await processDueReviewRequests({
      nowIso: new Date(Date.now() + 60 * 60_000).toISOString(),
      origin: baseHttp,
    });
    assert.ok(killSweep.skipped >= 1);
    assert.equal(killSweep.sent, 0);
    assert.equal(mockSmtp.received.length, emailsBeforeKill, "Disabled kill-switch must send zero emails");
    const req5After = await get("SELECT status FROM review_requests WHERE id = ?", [req5Before.id]);
    assert.equal(req5After.status, "skipped");

    // 13. Verify review_settings_audit captured all tracked admin actions with user_id & timestamp
    const auditRows = await query("SELECT user_id, action, created_at FROM review_settings_audit ORDER BY id ASC");
    const actions = new Set(auditRows.map((r) => r.action));
    for (const expectedAction of [
      "enabled_reviews",
      "disabled_reviews",
      "enabled_review_gating",
      "disabled_review_gating",
      "updated_review_url",
      "updated_trigger_event",
    ]) {
      assert.ok(actions.has(expectedAction), `Expected audit action '${expectedAction}' in review_settings_audit`);
    }
    assert.ok(auditRows.every((r) => r.user_id === adminUser.id && Boolean(r.created_at)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await mockSmtp.close();
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
    rmSync(dir, { recursive: true, force: true });
  }
});
