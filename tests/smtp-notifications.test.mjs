import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

/**
 * Minimal in-process SMTP server using node:net so nodemailer executes a real
 * SMTP handshake (EHLO, AUTH PLAIN, MAIL FROM, RCPT TO, DATA, QUIT).
 */
function startMockSmtpServer() {
  const received = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    let inData = false;
    let current = { from: "", to: [], data: "" };

    socket.write("220 mock.smtp.local ESMTP Ready\r\n");

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf("\r\n.\r\n");
          if (endIdx === -1) break;
          current.data += buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          received.push({ ...current });
          current = { from: "", to: [], data: "" };
          socket.write("250 2.0.0 OK queued as <mock-msg-1@mock.smtp.local>\r\n");
          continue;
        }
        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd === -1) break;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        const upper = line.toUpperCase();

        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          socket.write("250-mock.smtp.local\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n");
        } else if (upper.startsWith("AUTH PLAIN")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper.startsWith("AUTH LOGIN")) {
          socket.write("334 VXNlcm5hbWU6\r\n");
        } else if (upper.startsWith("MAIL FROM:")) {
          current.from = line.slice(10).trim();
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper.startsWith("RCPT TO:")) {
          current.to.push(line.slice(8).trim());
          socket.write("250 2.1.5 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else if (upper === "RSET" || upper === "NOOP") {
          socket.write("250 OK\r\n");
        } else {
          socket.write("235 OK\r\n");
        }
      }
    });
  });

  return new Promise((resolve) => {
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

async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 60));
  }
  return null;
}

test("SMTP settings encryption, Titan defaults, PIN protection, unified Email+SMS lifecycle notifications, opt-in respect, and resend receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-smtp-notify-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-settings-encryption-key-256-bit-secret";

  const mockSmtp = await startMockSmtpServer();

  const { initDB, openLocalDatabase, get, query } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema, createUserSession, unlockAdminSudoWindow } = await import(
    "../src/server/lib/auth-store.ts"
  );
  const { ensureCommsSchema } = await import("../src/server/fsm-comms.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();
  await ensureCommsSchema();

  const server = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseHttp = `http://127.0.0.1:${addr.port}`;

  // Trigger startup migrations
  await fetch(`${baseHttp}/api/auth/me`);

  try {
    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin'");
    const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
    assert.ok(adminUser);

    const adminSess = await createUserSession({
      userId: adminUser.id,
      ipAddress: "127.0.0.1",
      userAgent: "smtp-test",
    });

    const req = async (path, { method = "GET", token = adminSess.rawToken, body } = {}) => {
      const headers = {};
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

    // 1. PIN-protected: locked session must get 403
    const lockedGet = await req("/api/settings/comms/smtp");
    assert.equal(lockedGet.status, 403);
    const lockedTest = await req("/api/settings/comms/test-email", {
      method: "POST",
      body: { to: "ops@example.com" },
    });
    assert.equal(lockedTest.status, 403);

    // Unlock Admin Step-Up PIN
    await unlockAdminSudoWindow(adminSess.sessionId);

    // 2. Verify Titan Email defaults
    const defaultsRes = await req("/api/settings/comms/smtp");
    assert.equal(defaultsRes.status, 200);
    assert.equal(defaultsRes.json.smtp.email_enabled, false);
    assert.equal(defaultsRes.json.smtp.smtp_host, "smtp.titan.email");
    assert.equal(defaultsRes.json.smtp.smtp_port, 465);
    assert.equal(defaultsRes.json.smtp.smtp_secure, true);
    assert.equal(defaultsRes.json.smtp.smtp_from_name, "Service Elite");
    assert.equal(defaultsRes.json.smtp.has_smtp_pass, false);
    assert.equal(defaultsRes.json.smtp.smtp_pass_masked, "");

    // 3. Configure local mock SMTP server & verify AES-256-GCM encryption + UI masking
    const saveRes = await req("/api/settings/comms/smtp", {
      method: "PUT",
      body: {
        email_enabled: true,
        smtp_host: "127.0.0.1",
        smtp_port: mockSmtp.port,
        smtp_secure: false,
        smtp_user: "service@serviceelite.test",
        smtp_pass: "super-secret-titan-pass-99",
        smtp_from_name: "Service Elite",
        event_toggles: {
          booking_confirmed: { email: true, sms: true },
          tech_en_route: { email: true, sms: true },
          job_completed: { email: true, sms: true },
        },
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.smtp.has_smtp_pass, true);
    assert.equal(saveRes.json.smtp.smtp_pass_masked, "••••••••");
    assert.equal(saveRes.json.smtp.smtp_pass, undefined);

    const rawPassRow = await get("SELECT value FROM app_settings WHERE key = 'smtp_pass_encrypted'");
    assert.ok(rawPassRow?.value?.startsWith("enc:v1:"), "SMTP password must be stored encrypted with enc:v1: prefix");
    assert.ok(!rawPassRow.value.includes("super-secret-titan-pass-99"), "Plaintext password must never be stored");

    // Updating another field with masked password preserves stored password
    const updateFromRes = await req("/api/settings/comms/smtp", {
      method: "PUT",
      body: {
        smtp_from_name: "Service Elite Dispatch",
        smtp_pass: "••••••••",
      },
    });
    assert.equal(updateFromRes.status, 200);
    assert.equal(updateFromRes.json.smtp.has_smtp_pass, true);

    // 4. Send Test Email via real nodemailer -> mock SMTP server
    const testEmailRes = await req("/api/settings/comms/test-email", {
      method: "POST",
      body: { to: "admin-verify@example.com" },
    });
    assert.equal(testEmailRes.status, 200);
    assert.equal(testEmailRes.json.ok, true);
    assert.equal(mockSmtp.received.length, 1);
    assert.ok(mockSmtp.received[0].data.includes("SMTP Email Connection Verified"));

    // 5. Create Customer with explicit email_opt_in=1, sms_opt_in=1 and a Job
    const custRes = await req("/api/customers", {
      method: "POST",
      body: {
        name: "Elena <Script> Vance",
        email: "elena@example.com",
        phone: "+15125550142",
        address: "742 Evergreen Terrace",
        email_opt_in: 1,
        sms_opt_in: 1,
      },
    });
    assert.equal(custRes.status, 201);
    assert.equal(Number(custRes.json.email_opt_in), 1);
    assert.equal(Number(custRes.json.sms_opt_in), 1);

    const jobRes = await req("/api/jobs", {
      method: "POST",
      body: {
        customer_id: custRes.json.id,
        scheduled_date: "2026-12-20",
        scheduled_time: "10:30",
        duration: 90,
        price: 245,
        address: "742 Evergreen Terrace",
        status: "scheduled",
      },
    });
    assert.equal(jobRes.status, 201);
    const jobId = jobRes.json.id;

    // 6a. Move job to Confirmed -> fires booking_confirmed
    const confirmRes = await req(`/api/jobs/${jobId}`, {
      method: "PUT",
      body: { status: "confirmed" },
    });
    assert.equal(confirmRes.status, 200);

    const extractHtmlPart = (rawMime) => {
      const idx = rawMime.toLowerCase().indexOf("content-type: text/html");
      assert.ok(idx !== -1, "Expected text/html MIME part in email");
      return rawMime.slice(idx).replace(/=\r?\n/g, "");
    };

    const confirmedEmail = await waitFor(() =>
      mockSmtp.received.find((m) => m.data.includes("Booking Confirmed")),
    );
    assert.ok(confirmedEmail, "Booking Confirmed email should be delivered via SMTP");
    const confirmedHtml = extractHtmlPart(confirmedEmail.data);
    assert.ok(confirmedHtml.includes("742 Evergreen Terrace"));
    assert.ok(!confirmedHtml.includes("<Script>"), "HTML part must escape customer name");
    assert.ok(confirmedHtml.includes("&lt;Script&gt;"));

    // 6b. Move job to En Route -> fires tech_en_route
    const enRouteRes = await req(`/api/jobs/${jobId}`, {
      method: "PUT",
      body: { status: "en_route", drive_minutes: 18 },
    });
    assert.equal(enRouteRes.status, 200);

    const enRouteEmail = await waitFor(() =>
      mockSmtp.received.find((m) => m.data.includes("Technician En Route")),
    );
    assert.ok(enRouteEmail, "Tech En Route email should be delivered via SMTP");
    assert.ok(extractHtmlPart(enRouteEmail.data).includes("18 minutes"));

    // 6c. Move job to Completed with XSS-attempt resolution notes -> fires job_completed Brand Studio HTML receipt
    const completeRes = await req(`/api/jobs/${jobId}`, {
      method: "PUT",
      body: {
        status: "completed",
        completion_notes: "Replaced dual run capacitor <script>alert(1)</script> and verified 4.2A draw.",
      },
    });
    assert.equal(completeRes.status, 200);

    const completedEmail = await waitFor(() =>
      mockSmtp.received.find((m) => m.data.includes("Service Receipt &amp; Invoice")),
    );
    assert.ok(completedEmail, "Job Completed Brand Studio HTML receipt should be delivered via SMTP");
    const completedHtml = extractHtmlPart(completedEmail.data);
    assert.ok(completedHtml.includes("/portal/"), "Receipt must include Customer Portal link");
    assert.ok(!completedHtml.includes("<script>alert(1)</script>"), "Resolution notes must never execute raw HTML");
    assert.ok(!completedHtml.includes("Replaced dual run capacitor"), "Unpublished service report notes must stay hidden in automated completion email");

    // Wait briefly for all notification_logs rows to flush
    const logsAfterLifecycle = await waitFor(async () => {
      const r = await req(`/api/jobs/${jobId}/notification-logs`);
      return r.json.logs?.length >= 6 ? r.json : null;
    });
    assert.ok(logsAfterLifecycle, "Expected 6 notification_logs rows (email + sms for 3 events)");
    const sentEmails = logsAfterLifecycle.logs.filter((l) => l.channel === "email" && l.status === "sent");
    const skippedSms = logsAfterLifecycle.logs.filter((l) => l.channel === "sms" && l.status === "skipped");
    assert.equal(sentEmails.length, 3);
    assert.equal(skippedSms.length, 3);

    // 7. Publish service report & Manual Resend Receipt / Link with channel selection ("email")
    const pubRes = await req(`/api/tickets/${jobId}/service-report/publish`, {
      method: "POST",
      body: { published: true },
    });
    assert.equal(pubRes.status, 200);
    const beforeResendCount = mockSmtp.received.length;
    const resendRes = await req(`/api/jobs/${jobId}/resend-receipt`, {
      method: "POST",
      body: { channel: "email" },
    });
    assert.equal(resendRes.status, 201);
    assert.equal(resendRes.json.logs.length, 1);
    assert.equal(resendRes.json.logs[0].channel, "email");
    assert.equal(resendRes.json.logs[0].status, "sent");
    assert.equal(mockSmtp.received.length, beforeResendCount + 1);
    const resentHtml = extractHtmlPart(mockSmtp.received[mockSmtp.received.length - 1].data);
    assert.ok(!resentHtml.includes("<script>alert(1)</script>"), "Published resolution notes must be HTML-escaped");
    assert.ok(resentHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

    // 8. Customer Opt-Out respect: opt customer out of Email, then resend "both"
    const optOutRes = await req(`/api/customers/${custRes.json.id}`, {
      method: "PUT",
      body: { email_opt_in: 0, sms_opt_in: 0 },
    });
    assert.equal(optOutRes.status, 200);

    const beforeOptOutCount = mockSmtp.received.length;
    const resendOptOutRes = await req(`/api/jobs/${jobId}/resend-receipt`, {
      method: "POST",
      body: { channel: "both" },
    });
    assert.equal(resendOptOutRes.status, 201);
    assert.equal(mockSmtp.received.length, beforeOptOutCount, "Opted-out customer must not receive email");
    const emailOptOutLog = resendOptOutRes.json.logs.find((l) => l.channel === "email");
    const smsOptOutLog = resendOptOutRes.json.logs.find((l) => l.channel === "sms");
    assert.equal(emailOptOutLog?.status, "skipped");
    assert.ok(emailOptOutLog?.error_message.includes("opted out"));
    assert.equal(smsOptOutLog?.status, "skipped");
    assert.ok(smsOptOutLog?.error_message.includes("opted out"));

    // 9. Verify notification_logs persisted cleanly in SQLite
    const dbCount = await query("SELECT COUNT(*) AS n FROM notification_logs WHERE job_id = ?", [jobId]);
    assert.ok(Number(dbCount[0].n) >= 9);
  } finally {
    await new Promise((r) => server.close(() => r()));
    await mockSmtp.close();
    sqlite.close();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    rmSync(dir, { recursive: true, force: true });
  }
});
