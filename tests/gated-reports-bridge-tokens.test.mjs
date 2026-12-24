import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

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
          socket.write("250 2.0.0 OK queued as <mock-msg@mock.smtp.local>\r\n");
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
      resolve({
        port: server.address().port,
        received,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("Part A (Gated Service Report PDFs) & Part B (Browser Bridge Multi-Token Management)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-gated-reports-bridge-"));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(dir, "rikin.db");

  const mockSmtp = await startMockSmtpServer();
  const capturedEmails = mockSmtp.received;

  const { initDB, openLocalDatabase, get, run, query } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema, createUserSession, unlockAdminSudoWindow } = await import(
    "../src/server/lib/auth-store.ts"
  );
  const { ensureServiceReportSchema } = await import("../src/server/lib/service-report-pdf.ts");
  const { ensureBridgeSchema } = await import("../src/server/routes/bridge.ts");
  const { dispatchLifecycleNotification, saveSmtpSettings } = await import("../src/server/lib/notifications.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();
  await ensureServiceReportSchema();
  await ensureBridgeSchema();

  const server = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseHttp = `http://127.0.0.1:${server.address().port}`;

  // Trigger full lazy migration chain once
  await fetch(`${baseHttp}/api/auth/me`);

  const req = async (path, { method = "GET", token, body, headers: extraHeaders = {} } = {}) => {
    const headers = { ...extraHeaders };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${baseHttp}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/pdf")) {
      const buffer = Buffer.from(await res.arrayBuffer());
      return { status: res.status, buffer, contentType, headers: res.headers };
    }
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json, contentType, headers: res.headers };
  };

  try {
    // Prepare Admin, Dispatcher, and Technician sessions
    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin'");
    const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician'");
    const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
    assert.ok(adminUser, "Admin user should exist");

    // Ensure a Technician user exists
    let techUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [techRole.id]);
    if (!techUser) {
      await run(
        `INSERT INTO users (display_name, email, username, password_hash, role_id, is_active)
         VALUES ('Field Tech One', 'tech1@rikin.test', 'tech1', 'x', ?, 1)`,
        [techRole.id]
      );
      techUser = await get("SELECT id FROM users WHERE username = 'tech1'");
    }

    const adminSess = await createUserSession({
      userId: adminUser.id,
      ipAddress: "127.0.0.1",
      userAgent: "test-admin",
    });
    const techSess = await createUserSession({
      userId: techUser.id,
      ipAddress: "127.0.0.1",
      userAgent: "test-tech",
    });

    // =========================================================================
    // PART A: GATED SERVICE REPORT PDFs
    // =========================================================================

    // Create customer with email + portal token via real API
    const custCreate = await req("/api/customers", {
      method: "POST",
      token: adminSess.rawToken,
      body: {
        name: "Alice Customer",
        phone: "555-0101",
        email: "alice@example.com",
        address: "123 Main St",
        sms_opt_in: 0,
        email_opt_in: 1,
      },
    });
    assert.equal(custCreate.status, 201);
    const customer = custCreate.json;

    // Create completed ticket + invoice + checklist item via real API
    const jobCreate = await req("/api/jobs", {
      method: "POST",
      token: adminSess.rawToken,
      body: {
        customer_id: customer.id,
        description: "HVAC Compressor Replacement",
        status: "completed",
        scheduled_date: "2026-12-23",
        notes: "Internal tech note: weird rattle",
        completion_notes: "Replaced compressor & recharged",
        total_amount: 485.0,
      },
    });
    assert.equal(jobCreate.status, 201);
    const job = await get("SELECT id, service_report_published FROM jobs WHERE id = ?", [jobCreate.json.id]);
    assert.equal(Number(job.service_report_published || 0), 0, "New tickets must default to unpublished (0)");

    const portalLinkRes = await req("/api/portal/tokens", {
      method: "POST",
      token: adminSess.rawToken,
      body: { customer_id: customer.id, job_id: job.id },
    });
    assert.equal(portalLinkRes.status, 201);
    const portalToken = portalLinkRes.json.token;

    const invCreate = await req("/api/invoices", {
      method: "POST",
      token: adminSess.rawToken,
      body: {
        job_id: job.id,
        customer_id: customer.id,
        tax_rate: 0,
        lines: [{ description: "Compressor Replacement", quantity: 1, unit_price: 485.0 }],
      },
    });
    assert.equal(invCreate.status, 201);
    const createdInvId = invCreate.json.id || invCreate.json.invoice?.id;
    assert.ok(createdInvId, "Created invoice id should be returned");
    const invIssue = await req(`/api/invoices/${createdInvId}/issue`, {
      method: "POST",
      token: adminSess.rawToken,
      body: { send_email: false },
    });
    assert.equal(invIssue.status, 200);
    const addCheck = await req(`/api/jobs/${job.id}/checklist`, {
      method: "POST",
      token: adminSess.rawToken,
      body: { label: "Pressure test passed" },
    });
    assert.equal(addCheck.status, 201);
    const checkItem = await get("SELECT id FROM job_checklist WHERE job_id = ? LIMIT 1", [job.id]);

    // A1. Customer Portal hides Service Report when unpublished, while keeping invoice & balance due visible
    const portalHidden = await req(`/api/portal/${portalToken}`);
    assert.equal(portalHidden.status, 200);
    const pJobHidden = portalHidden.json.jobs.find((j) => String(j.id) === String(job.id));
    assert.ok(pJobHidden, "Job should appear in customer portal");
    assert.equal(pJobHidden.service_report_published, false, "Portal job must report service_report_published=false");
    assert.equal(pJobHidden.service_report_pdf_url, null, "Portal PDF URL must be null when unpublished");
    assert.equal(pJobHidden.completion_notes, "", "Completion notes must be stripped when unpublished");
    assert.equal(pJobHidden.notes, "", "Notes must be stripped when unpublished");
    assert.deepEqual(pJobHidden.checklist, [], "Checklist must be hidden when unpublished");
    assert.equal(portalHidden.json.invoices.length, 1, "Invoice must remain visible in portal");
    assert.equal(portalHidden.json.invoices[0].balance_due_cents, 48500, "Balance due must remain visible");

    // A2. Direct portal PDF download returns 403 when unpublished
    const directPdfHidden = await req(`/api/portal/${portalToken}/jobs/${job.id}/service-report.pdf`);
    assert.equal(directPdfHidden.status, 403, "Direct PDF download must return 403 while unpublished");

    // A3. Technician (default permissions OFF) receives 403 on publish & send
    const techPub = await req(`/api/tickets/${job.id}/service-report/publish`, {
      method: "POST",
      token: techSess.rawToken,
      body: { published: true },
    });
    assert.equal(techPub.status, 403, "Technician must be blocked from publishing by default");

    const techSend = await req(`/api/tickets/${job.id}/service-report/send`, {
      method: "POST",
      token: techSess.rawToken,
      body: { include_portal_link: true },
    });
    assert.equal(techSend.status, 403, "Technician must be blocked from sending report PDF by default");

    // A4. Automated job_completed email when unpublished must NOT leak completion notes or claim Service Report is ready
    await saveSmtpSettings({
      email_enabled: true,
      smtp_host: "127.0.0.1",
      smtp_port: mockSmtp.port,
      smtp_secure: false,
      smtp_user: "dispatch@rikin.test",
      smtp_pass: "testpass",
      from_name: "Rikin Service",
      event_toggles: {
        booking_confirmed: { email: false, sms: false },
        tech_en_route: { email: false, sms: false },
        job_completed: { email: true, sms: false },
      },
    });
    const beforeAutoCount = capturedEmails.length;
    await dispatchLifecycleNotification({
      jobId: job.id,
      eventType: "job_completed",
      origin: baseHttp,
      channels: "email",
      triggeredBy: "system_auto",
    });
    assert.equal(capturedEmails.length, beforeAutoCount + 1, "Completion email should send");
    const autoEmail = capturedEmails[capturedEmails.length - 1];
    assert.ok(
      !String(autoEmail.data || "").includes("Replaced compressor"),
      "Automated completion email must not expose unpublished completion notes"
    );
    assert.ok(
      !String(autoEmail.data || "").toLowerCase().includes("service report"),
      "Automated completion email must not mention Service Report when unpublished"
    );
    assert.ok(
      String(autoEmail.data || "").includes("Invoice"),
      "Automated completion email should still link to invoice/receipt"
    );

    // A5. Publish to Portal (does NOT send email, reveals portal section & PDF download)
    const emailCountBeforePublish = capturedEmails.length;
    const notifCountBeforePublish = Number((await get("SELECT COUNT(*) as c FROM notification_logs")).c);
    const pubRes = await req(`/api/tickets/${job.id}/service-report/publish`, {
      method: "POST",
      token: adminSess.rawToken,
      body: { published: true },
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.json.service_report_published, true);
    assert.ok(pubRes.json.service_report_published_at, "published_at should be stamped");
    assert.equal(capturedEmails.length, emailCountBeforePublish, "Publish must NOT send an email");
    assert.equal(
      Number((await get("SELECT COUNT(*) as c FROM notification_logs")).c),
      notifCountBeforePublish,
      "Publish must NOT log an outbound email"
    );

    // Portal now shows report & PDF URL
    const portalVisible = await req(`/api/portal/${portalToken}`);
    assert.equal(portalVisible.status, 200);
    const pJobVisible = portalVisible.json.jobs.find((j) => String(j.id) === String(job.id));
    assert.equal(pJobVisible.service_report_published, true);
    assert.equal(pJobVisible.service_report_pdf_url, `/api/portal/${portalToken}/jobs/${job.id}/service-report.pdf`);
    assert.equal(pJobVisible.checklist.length, 1);

    // Direct portal PDF download now returns 200 + valid PDF
    const directPdfOk = await req(`/api/portal/${portalToken}/jobs/${job.id}/service-report.pdf`);
    assert.equal(directPdfOk.status, 200);
    assert.ok(directPdfOk.contentType.includes("application/pdf"));
    assert.equal(directPdfOk.buffer.subarray(0, 8).toString("latin1"), "%PDF-1.4");

    // A6. Editing ticket notes/checklist after publish sets service_report_updated_since_publish = 1 silently
    const editRes = await req(`/api/jobs/${job.id}/notes`, {
      method: "POST",
      token: adminSess.rawToken,
      body: { content: "Added follow-up pressure reading 118 PSI" },
    });
    assert.equal(editRes.status, 201);
    const statusAfterNote = await req(`/api/tickets/${job.id}/service-report/status`, {
      token: adminSess.rawToken,
    });
    assert.equal(statusAfterNote.status, 200);
    assert.equal(
      statusAfterNote.json.service_report_updated_since_publish,
      true,
      "Adding a note after publish should set updated_since_publish=true"
    );
    assert.equal(capturedEmails.length, emailCountBeforePublish, "Editing must NOT silently email customer");

    // A7. Send Report PDF emails customer with PDF attachment, stamps sent_at, clears drift flag
    const sendRes = await req(`/api/tickets/${job.id}/service-report/send`, {
      method: "POST",
      token: adminSess.rawToken,
      body: { include_portal_link: true, message: "Thanks for choosing us!" },
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.json.ok, true);
    assert.equal(sendRes.json.to, "alice@example.com");
    assert.equal(sendRes.json.service_report_published, true);
    assert.ok(sendRes.json.service_report_sent_at);
    assert.equal(sendRes.json.service_report_updated_since_publish, false);

    assert.equal(capturedEmails.length, emailCountBeforePublish + 1, "Send should deliver 1 email");
    const sentEmail = capturedEmails[capturedEmails.length - 1];
    assert.ok(sentEmail.to.some((addr) => addr.includes("alice@example.com")), "Email must target alice@example.com");
    assert.ok(sentEmail.data.includes("Content-Type: application/pdf"), "MIME email must include application/pdf attachment");
    assert.ok(sentEmail.data.includes("JVBERi0xLjQ"), "Base64 PDF attachment must start with %PDF-1.4");

    const sentLog = await get(
      `SELECT event_type, status, recipient FROM notification_logs WHERE job_id = ? AND event_type = 'service_report_sent'`,
      [job.id]
    );
    assert.ok(sentLog, "Send must be recorded in notification_logs");
    assert.equal(sentLog.status, "sent");

    // Checklist edit after send also marks updated_since_publish
    await req(`/api/checklist/${checkItem.id}`, {
      method: "PUT",
      token: adminSess.rawToken,
      body: { checked: true },
    });
    const statusAfterCheck = await req(`/api/tickets/${job.id}/service-report/status`, {
      token: adminSess.rawToken,
    });
    assert.equal(statusAfterCheck.json.service_report_updated_since_publish, true);

    // A8. Re-hiding from portal immediately blocks direct PDF download again
    const unpubRes = await req(`/api/tickets/${job.id}/service-report/publish`, {
      method: "POST",
      token: adminSess.rawToken,
      body: { published: false },
    });
    assert.equal(unpubRes.status, 200);
    assert.equal(unpubRes.json.service_report_published, false);
    const directPdfBlockedAgain = await req(`/api/portal/${portalToken}/jobs/${job.id}/service-report.pdf`);
    assert.equal(directPdfBlockedAgain.status, 403);

    // A9. Customer with no email: /send returns 400, /publish still succeeds
    const noEmailCustRes = await req("/api/customers", {
      method: "POST",
      token: adminSess.rawToken,
      body: { name: "No Email Bob", phone: "555-0199" },
    });
    assert.equal(noEmailCustRes.status, 201);
    const noEmailJobRes = await req("/api/jobs", {
      method: "POST",
      token: adminSess.rawToken,
      body: {
        customer_id: noEmailCustRes.json.id,
        description: "Quick Repair",
        status: "completed",
        scheduled_date: "2026-12-23",
      },
    });
    assert.equal(noEmailJobRes.status, 201);
    const noEmailJob = noEmailJobRes.json;

    const sendNoEmail = await req(`/api/tickets/${noEmailJob.id}/service-report/send`, {
      method: "POST",
      token: adminSess.rawToken,
      body: {},
    });
    assert.equal(sendNoEmail.status, 400, "Send without customer email must return 400");

    const pubNoEmail = await req(`/api/tickets/${noEmailJob.id}/service-report/publish`, {
      method: "POST",
      token: adminSess.rawToken,
      body: { published: true },
    });
    assert.equal(pubNoEmail.status, 200, "Publish without customer email must still succeed");

    // =========================================================================
    // PART B: BROWSER BRIDGE MULTI-TOKEN MANAGEMENT
    // =========================================================================

    // Non-admin blocked (403)
    const techListTokens = await req("/api/browser-bridge/tokens", { token: techSess.rawToken });
    assert.equal(techListTokens.status, 403, "Non-admin cannot list bridge tokens");

    // Admin with locked PIN blocked (403)
    const lockedListTokens = await req("/api/browser-bridge/tokens", { token: adminSess.rawToken });
    assert.equal(lockedListTokens.status, 403, "Admin with locked step-up PIN cannot list bridge tokens");

    // Unlock Admin Step-Up PIN and enable bridge
    await unlockAdminSudoWindow(adminSess.sessionId);
    const toggleBridge = await req("/api/settings/bridge/toggle", {
      method: "PUT",
      token: adminSess.rawToken,
      body: { enabled: true },
    });
    assert.equal(toggleBridge.status, 200);

    // B1. Create 2 named tokens
    const create1 = await req("/api/browser-bridge/tokens", {
      method: "POST",
      token: adminSess.rawToken,
      body: { name: "Sarah Desk Chrome" },
    });
    assert.equal(create1.status, 201);
    assert.ok(create1.json.token.startsWith("rikin_br_"));
    assert.equal(create1.json.record.name, "Sarah Desk Chrome");
    assert.equal(create1.json.record.status, "Active");

    const create2 = await req("/api/browser-bridge/tokens", {
      method: "POST",
      token: adminSess.rawToken,
      body: { name: "Dispatch Laptop 2" },
    });
    assert.equal(create2.status, 201);
    assert.ok(create2.json.token.startsWith("rikin_br_"));
    assert.notEqual(create1.json.token, create2.json.token);

    // B2. List tokens never leaks raw token or hash
    const list1 = await req("/api/browser-bridge/tokens", { token: adminSess.rawToken });
    assert.equal(list1.status, 200);
    assert.equal(list1.json.tokens.length, 2);
    for (const row of list1.json.tokens) {
      assert.equal(row.token, undefined, "List must never expose raw token");
      assert.equal(row.token_hash, undefined, "List must never expose token_hash");
      assert.ok(
        typeof row.token_prefix === "string" && row.token_prefix.startsWith("rikin_br_") && row.token_prefix.length < 24,
        "List should show masked/truncated token prefix"
      );
    }

    // B3. Both tokens authenticate against /api/bridge/config (Bearer & X-Bridge-Token) & stamp last_used_at
    const cfg1 = await req("/api/bridge/config", { token: create1.json.token });
    assert.equal(cfg1.status, 200, "Token 1 should authenticate via Authorization Bearer");

    const cfg2 = await req("/api/bridge/config", {
      headers: { "X-Bridge-Token": create2.json.token },
    });
    assert.equal(cfg2.status, 200, "Token 2 should authenticate via X-Bridge-Token header");

    const listAfterUse = await req("/api/browser-bridge/tokens", { token: adminSess.rawToken });
    const row1Used = listAfterUse.json.tokens.find((t) => t.id === create1.json.record.id);
    const row2Used = listAfterUse.json.tokens.find((t) => t.id === create2.json.record.id);
    assert.ok(row1Used.last_used_at, "Token 1 last_used_at should be recorded on first use");
    assert.ok(row2Used.last_used_at, "Token 2 last_used_at should be recorded on first use");

    // B4. Revoking Token 1 immediately blocks Token 1 (401) while Token 2 keeps working (200)
    const rev1 = await req(`/api/browser-bridge/tokens/${create1.json.record.id}/revoke`, {
      method: "POST",
      token: adminSess.rawToken,
      body: {},
    });
    assert.equal(rev1.status, 200);
    assert.equal(rev1.json.ok, true);

    const cfg1AfterRevoke = await req("/api/bridge/config", { token: create1.json.token });
    assert.equal(cfg1AfterRevoke.status, 401, "Revoked token 1 must be immediately rejected (401)");

    const cfg2AfterRevoke = await req("/api/bridge/config", { token: create2.json.token });
    assert.equal(cfg2AfterRevoke.status, 200, "Active token 2 must continue working after token 1 is revoked");

    const listAfterRevoke = await req("/api/browser-bridge/tokens", { token: adminSess.rawToken });
    const revokedRow = listAfterRevoke.json.tokens.find((t) => t.id === create1.json.record.id);
    assert.equal(revokedRow.status, "Revoked");
    assert.ok(revokedRow.revoked_at, "Revoked token must retain revoked_at audit timestamp");

    // B5. Legacy single token migration: seed app_settings hash -> auto-migrated as "Legacy Token"
    const legacyRaw = `rikin_br_${crypto.randomBytes(24).toString("hex")}`;
    const legacyHash = crypto.createHash("sha256").update(legacyRaw).digest("hex");
    await run(
      `INSERT INTO app_settings (key, value) VALUES ('bridge_token_hash', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [legacyHash]
    );
    // Automatic migration runs on GET /api/browser-bridge/tokens and auth middleware
    const listWithLegacy = await req("/api/browser-bridge/tokens", { token: adminSess.rawToken });
    const legacyRow = listWithLegacy.json.tokens.find((t) => t.name === "Legacy Token");
    assert.ok(legacyRow, "Legacy single token should migrate cleanly as 'Legacy Token'");
    assert.equal(legacyRow.status, "Active");

    const cfgLegacyOk = await req("/api/bridge/config", { token: legacyRaw });
    assert.equal(cfgLegacyOk.status, 200, "Migrated Legacy Token must continue authenticating");

    const revLegacy = await req(`/api/browser-bridge/tokens/${legacyRow.id}/revoke`, {
      method: "POST",
      token: adminSess.rawToken,
      body: {},
    });
    assert.equal(revLegacy.status, 200);
    const cfgLegacyBlocked = await req("/api/bridge/config", { token: legacyRaw });
    assert.equal(cfgLegacyBlocked.status, 401, "Revoked Legacy Token must immediately return 401");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await mockSmtp.close();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});
