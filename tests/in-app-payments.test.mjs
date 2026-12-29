import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";

test("In-App Ticket Payments: unified ledger, cash/check + photo, portal sync, Stripe webhook idempotency, demo isolation, and RBAC", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-in-app-payments-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  const prevStripeKey = process.env.STRIPE_SECRET_KEY;
  const prevStripePub = process.env.STRIPE_PUBLISHABLE_KEY;
  const prevStripeWebhook = process.env.STRIPE_WEBHOOK_SECRET;
  const prevAdminPw = process.env.ADMIN_PASSWORD;
  const prevAdminPin = process.env.ADMIN_PIN;

  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-in-app-payments-encryption-key-256b";
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_PUBLISHABLE_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PIN;

  try {
    const { closeLocalDatabase, initDB, openLocalDatabase, get, query, run } = await import("../src/server/db.ts");
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema } = await import("../src/server/lib/auth-store.ts");
    const { ensureTicketPaymentsSchema } = await import("../src/server/lib/ticket-payments-ledger.ts");
    const { computeEnhancedAnalytics } = await import("../src/server/fsm-analytics.ts");

    const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(sqlite);
    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();
    await ensureTicketPaymentsSchema();

    const reqRaw = async (method, path, body, token, extraHeaders = {}) => {
      const headers = { "X-Requested-With": "Rikin", ...extraHeaders };
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const init = { method, headers };
      if (body instanceof FormData) {
        init.body = body;
      } else if (typeof body === "string") {
        init.body = body;
      } else if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      return app.request(new Request(`http://localhost${path}`, init));
    };

    const reqJson = async (method, path, body, token, extraHeaders = {}) => {
      const res = await reqRaw(method, path, body, token, extraHeaders);
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data, headers: res.headers };
    };

    // ── 1. Authenticate Admin, create Dispatcher & Technician accounts ──
    const adminLogin = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "admin1234",
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.data.token;

    const pinUnlock = await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "1234" }, adminToken);
    assert.equal(pinUnlock.status, 200);

    const rolesRes = await reqJson("GET", "/api/admin/roles", undefined, adminToken);
    const techRole = rolesRes.data.roles.find((r) => r.name.toLowerCase() === "technician");
    const dispatcherRole = rolesRes.data.roles.find((r) => r.name.toLowerCase() === "dispatcher");
    assert.ok(techRole && dispatcherRole, "Technician and Dispatcher roles should exist");
    assert.equal(techRole.permissions["action.payments.collect"], true, "Technician should default to Collect Payments ON");

    const techCreate = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "fieldtech1",
        display_name: "Alex FieldTech",
        role_id: techRole.id,
        password: "TechPassword1!",
        email: "alex@example.com",
      },
      adminToken,
    );
    assert.equal(techCreate.status, 201);

    const dispCreate = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "dispatch1",
        display_name: "Dana Dispatcher",
        role_id: dispatcherRole.id,
        password: "DispPassword1!",
        email: "dana@example.com",
      },
      adminToken,
    );
    assert.equal(dispCreate.status, 201);

    const techLogin = await reqJson("POST", "/api/auth/login", {
      username: "fieldtech1",
      password: "TechPassword1!",
    });
    assert.equal(techLogin.status, 200);
    const techToken = techLogin.data.token;

    const dispLogin = await reqJson("POST", "/api/auth/login", {
      username: "dispatch1",
      password: "DispPassword1!",
    });
    assert.equal(dispLogin.status, 200);
    const dispToken = dispLogin.data.token;

    // ── 2. Stripe Publishable Key settings validation & persistence ──
    const badPub = await reqJson(
      "PUT",
      "/api/settings/payments",
      { stripe_publishable_key: "sk_test_wrong_prefix" },
      adminToken,
    );
    assert.equal(badPub.status, 400, "Non-pk_ publishable key must be rejected");

    const webhookSecret = "whsec_test_in_app_payments_secret_123456";
    const saveStripe = await reqJson(
      "PUT",
      "/api/settings/payments",
      {
        stripe_secret_key: "sk_test_51DummySecretKeyForWebhookVerification12345",
        stripe_publishable_key: "pk_test_51DummyPublishableKey12345",
        stripe_webhook_secret: webhookSecret,
      },
      adminToken,
    );
    assert.equal(saveStripe.status, 200);
    assert.equal(saveStripe.data.stripeConfigured, true);
    assert.equal(saveStripe.data.publishableKeyConfigured, true);
    assert.equal(saveStripe.data.webhookSecretConfigured, true);
    assert.match(saveStripe.data.stripePublishableKeyPreview, /^pk_test_51Du••••2345$/);

    // ── 3. Create customer & open ticket WITHOUT an invoice ($250.00) ──
    const custRes = await reqJson(
      "POST",
      "/api/customers",
      {
        name: "Maya Patel",
        email: "maya.patel@example.com",
        phone: "555-0199",
        address: "742 Evergreen Terrace",
        city: "Austin",
        state: "TX",
        zip: "78701",
      },
      adminToken,
    );
    assert.equal(custRes.status, 201);
    const customerId = custRes.data.id;

    const jobRes = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "Compressor capacitor & tune-up",
        price: 250,
        scheduled_date: "2026-12-23",
        scheduled_time: "10:00",
        status: "in_progress",
      },
      adminToken,
    );
    assert.equal(jobRes.status, 201);
    const ticketId = jobRes.data.id;

    // Initial GET /api/tickets/:id/payments shows $250.00 unpaid with no invoice yet
    const initLedger = await reqJson("GET", `/api/tickets/${ticketId}/payments`, undefined, techToken);
    assert.equal(initLedger.status, 200);
    assert.equal(initLedger.data.invoice_total_cents, 25000);
    assert.equal(initLedger.data.amount_paid_cents, 0);
    assert.equal(initLedger.data.balance_due_cents, 25000);
    assert.equal(initLedger.data.payment_status, "unpaid");
    assert.equal(initLedger.data.can_collect, true);
    assert.equal(initLedger.data.can_void, false);

    // ── 4. Technician records partial Cash payment ($100 applied, $120 tendered -> $20 change) ──
    const cashKey = randomUUID();
    const cashPay = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/offline`,
      {
        method: "cash",
        amount_cents: 10000,
        tendered_cents: 12000,
        idempotency_key: cashKey,
        notes: "Partial cash deposit on-site",
      },
      techToken,
    );
    assert.equal(cashPay.status, 201);
    assert.ok(cashPay.data.invoice_id, "First payment must auto-create linked invoice");
    assert.equal(cashPay.data.payment.method, "cash");
    assert.equal(cashPay.data.payment.tendered_cents, 12000);
    assert.equal(cashPay.data.payment.change_due_cents, 2000);
    assert.equal(cashPay.data.amount_paid_cents, 10000);
    assert.equal(cashPay.data.balance_due_cents, 15000);
    assert.equal(cashPay.data.payment_status, "partial");
    const invoiceId = cashPay.data.invoice_id;
    const cashPaymentId = cashPay.data.payment.id;

    // ── 5. Idempotency replay on offline cash payment must NOT duplicate row ──
    const cashReplay = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/offline`,
      {
        method: "cash",
        amount_cents: 10000,
        tendered_cents: 12000,
        idempotency_key: cashKey,
      },
      techToken,
    );
    assert.equal(cashReplay.status, 200);
    assert.equal(cashReplay.data.idempotent_replay, true);
    assert.equal(cashReplay.data.payment.id, cashPaymentId);
    assert.equal(cashReplay.data.amount_paid_cents, 10000);

    // ── 6. Technician records remaining $150.00 Check payment with multipart check photo ──
    const checkKey = randomUUID();
    const form = new FormData();
    form.append("method", "check");
    form.append("amount_cents", "15000");
    form.append("check_number", "4021");
    form.append("idempotency_key", checkKey);
    form.append("notes", "Front of check photographed");
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    form.append("photo", new Blob([fakeJpeg], { type: "image/jpeg" }), "check-4021.jpg");

    const checkPay = await reqJson("POST", `/api/tickets/${ticketId}/payments/offline`, form, techToken);
    assert.equal(checkPay.status, 201);
    assert.equal(checkPay.data.payment.method, "check");
    assert.equal(checkPay.data.payment.check_number, "4021");
    assert.match(checkPay.data.payment.check_photo_url, /^\/api\/ticket-payments\/check-photos\/check-.*\.jpg$/);
    assert.equal(checkPay.data.amount_paid_cents, 25000);
    assert.equal(checkPay.data.balance_due_cents, 0);
    assert.equal(checkPay.data.payment_status, "paid");
    const checkPaymentId = checkPay.data.payment.id;
    const checkPhotoUrl = checkPay.data.payment.check_photo_url;

    // Check photo requires authentication & serves with nosniff
    const unauthPhoto = await reqRaw("GET", checkPhotoUrl, undefined, null);
    assert.equal(unauthPhoto.status, 401, "Check photo must NOT be publicly accessible");
    const authPhoto = await reqRaw("GET", checkPhotoUrl, undefined, techToken);
    assert.equal(authPhoto.status, 200);
    assert.equal(authPhoto.headers.get("content-type"), "image/jpeg");
    assert.equal(authPhoto.headers.get("x-content-type-options"), "nosniff");

    // Send receipt email works cleanly on succeeded payment
    const receiptRes = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/${checkPaymentId}/receipt`,
      {},
      techToken,
    );
    assert.equal(receiptRes.status, 200);
    assert.equal(receiptRes.data.ok, true);
    assert.equal(receiptRes.data.to, "maya.patel@example.com");

    // ── 7. Customer Portal immediately reflects Paid state and blocks duplicate payment ──
    const portalLinkRes = await reqJson(
      "POST",
      "/api/portal/tokens",
      { customer_id: customerId, job_id: ticketId },
      adminToken,
    );
    assert.equal(portalLinkRes.status, 201);
    const portalToken = portalLinkRes.data.token;

    const portalGet = await reqJson("GET", `/api/portal/${portalToken}`, undefined, null);
    assert.equal(portalGet.status, 200);
    const portalInv = portalGet.data.invoices.find((i) => i.id === invoiceId);
    assert.ok(portalInv, "Auto-created invoice should appear in Customer Portal");
    assert.equal(portalInv.status, "paid");
    assert.equal(portalInv.amount_paid_cents, 25000);
    assert.equal(portalInv.balance_due_cents, 0);

    const dupPortalPay = await reqJson(
      "POST",
      `/api/portal/${portalToken}/invoices/${invoiceId}/checkout`,
      {},
      null,
    );
    assert.equal(dupPortalPay.status, 400, "Customer portal must block paying an already-paid invoice");

    // ── 8. Void RBAC: Technician & Dispatcher blocked (403), Admin allowed with reason & updates balance ──
    const techVoid = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/${checkPaymentId}/void`,
      { void_reason: "Trying to void as tech" },
      techToken,
    );
    assert.equal(techVoid.status, 403, "Technician must receive 403 Forbidden on void");

    const dispVoid = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/${checkPaymentId}/void`,
      { void_reason: "Trying to void as dispatcher" },
      dispToken,
    );
    assert.equal(dispVoid.status, 403, "Dispatcher must receive 403 Forbidden on Admin-only void");

    const adminVoidMissingReason = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/${checkPaymentId}/void`,
      { void_reason: "" },
      adminToken,
    );
    assert.equal(adminVoidMissingReason.status, 400, "Void reason must be required");

    const adminVoid = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/${checkPaymentId}/void`,
      { void_reason: "Check bounced / wrong amount entered" },
      adminToken,
    );
    assert.equal(adminVoid.status, 200);
    assert.equal(adminVoid.data.payment.status, "voided");
    assert.equal(adminVoid.data.payment.void_reason, "Check bounced / wrong amount entered");
    assert.ok(adminVoid.data.payment.voided_by_user_id);
    assert.equal(adminVoid.data.amount_paid_cents, 10000);
    assert.equal(adminVoid.data.balance_due_cents, 15000);
    assert.equal(adminVoid.data.payment_status, "partial");

    // Portal immediately reflects restored $150.00 balance after void
    const portalAfterVoid = await reqJson("GET", `/api/portal/${portalToken}`, undefined, null);
    const portalInvAfterVoid = portalAfterVoid.data.invoices.find((i) => i.id === invoiceId);
    assert.equal(portalInvAfterVoid.balance_due_cents, 15000);
    assert.equal(portalInvAfterVoid.amount_paid_cents, 10000);
    assert.notEqual(portalInvAfterVoid.status, "paid");

    // ── 9. Permission toggle: disabling action.payments.collect blocks collection ──
    const updateTechRole = await reqJson(
      "PUT",
      `/api/admin/roles/${techRole.id}`,
      {
        name: techRole.name,
        description: techRole.description,
        permissions: { ...techRole.permissions, "action.payments.collect": false },
      },
      adminToken,
    );
    assert.equal(updateTechRole.status, 200);

    const blockedCollect = await reqJson(
      "POST",
      `/api/tickets/${ticketId}/payments/offline`,
      { method: "cash", amount_cents: 5000, tendered_cents: 5000, idempotency_key: randomUUID() },
      techToken,
    );
    assert.equal(blockedCollect.status, 403, "Tech without action.payments.collect must receive 403");

    // Restore permission for remaining tests
    await reqJson(
      "PUT",
      `/api/admin/roles/${techRole.id}`,
      {
        name: techRole.name,
        description: techRole.description,
        permissions: { ...techRole.permissions, "action.payments.collect": true },
      },
      adminToken,
    );

    // ── 10. Stripe Webhook Idempotency (payment_intent.succeeded & checkout.session.completed) ──
    const job2Res = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "Coil cleaning & thermostat install",
        price: 300,
        scheduled_date: "2026-12-23",
        scheduled_time: "14:00",
        status: "in_progress",
      },
      adminToken,
    );
    assert.equal(job2Res.status, 201);
    const ticket2Id = job2Res.data.id;

    // Invalid signature rejected with 400
    const badSig = await reqRaw(
      "POST",
      "/api/webhooks/stripe",
      JSON.stringify({ id: "evt_bad", type: "payment_intent.succeeded", data: { object: {} } }),
      null,
      { "Content-Type": "application/json", "stripe-signature": "t=12345,v1=deadbeef" },
    );
    assert.equal(badSig.status, 400, "Invalid Stripe webhook signature must be rejected");

    const stripeHelper = new Stripe("sk_test_51DummySecretKeyForWebhookVerification12345");
    const sendSignedWebhook = async (eventObj) => {
      const payload = JSON.stringify(eventObj);
      const sigHeader = stripeHelper.webhooks.generateTestHeaderString({
        payload,
        secret: webhookSecret,
      });
      return reqJson("POST", "/api/webhooks/stripe", payload, null, {
        "Content-Type": "application/json",
        "stripe-signature": sigHeader,
      });
    };

    // Send payment_intent.succeeded ($100.00) TWICE
    const piEvent = {
      id: "evt_pi_test_1",
      object: "event",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_test_in_app_card_001",
          object: "payment_intent",
          amount: 10000,
          amount_received: 10000,
          status: "succeeded",
          metadata: {
            ticket_id: ticket2Id,
            source: "in_app_card",
            collected_by_name: "Alex FieldTech",
          },
        },
      },
    };
    const wh1 = await sendSignedWebhook(piEvent);
    const wh2 = await sendSignedWebhook(piEvent);
    assert.equal(wh1.status, 200);
    assert.equal(wh2.status, 200);

    // Send checkout.session.completed ($200.00 QR) TWICE
    const csEvent = {
      id: "evt_cs_test_1",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_in_app_qr_001",
          object: "checkout.session",
          payment_status: "paid",
          amount_total: 20000,
          payment_intent: "pi_test_qr_underlying_001",
          metadata: {
            ticket_id: ticket2Id,
            source: "in_app_qr",
            collected_by_name: "Alex FieldTech",
          },
        },
      },
    };
    const wh3 = await sendSignedWebhook(csEvent);
    const wh4 = await sendSignedWebhook(csEvent);
    assert.equal(wh3.status, 200);
    assert.equal(wh4.status, 200);

    const ticket2Ledger = await reqJson("GET", `/api/tickets/${ticket2Id}/payments`, undefined, adminToken);
    assert.equal(ticket2Ledger.status, 200);
    assert.equal(ticket2Ledger.data.payments.length, 2, "Webhook replays must produce exactly 2 ledger rows, zero duplicates");
    assert.equal(ticket2Ledger.data.amount_paid_cents, 30000);
    assert.equal(ticket2Ledger.data.balance_due_cents, 0);
    assert.equal(ticket2Ledger.data.payment_status, "paid");

    // ── 11. Demo Mode Isolation (is_demo = 1): works without Stripe keys & excluded from analytics ──
    // Clear live Stripe keys to guarantee demo mode never touches real Stripe
    await reqJson(
      "PUT",
      "/api/settings/payments",
      { clear_stripe_key: true, clear_publishable_key: true, clear_webhook_secret: true },
      adminToken,
    );

    const demoJobRes = await reqJson(
      "POST",
      "/api/jobs",
      {
        customer_id: customerId,
        title: "Training Demo Ticket",
        price: 500,
        scheduled_date: "2026-12-23",
        scheduled_time: "16:00",
        status: "in_progress",
      },
      adminToken,
    );
    assert.equal(demoJobRes.status, 201);
    const demoTicketId = demoJobRes.data.id;
    await run("UPDATE jobs SET is_demo = 1 WHERE id = ?", [demoTicketId]);

    // Simulated Stripe Card Intent
    const demoIntent = await reqJson(
      "POST",
      `/api/tickets/${demoTicketId}/payments/stripe/intent`,
      { amount_cents: 20000 },
      techToken,
    );
    assert.equal(demoIntent.status, 201);
    assert.equal(demoIntent.data.is_demo, true);
    assert.match(demoIntent.data.payment_intent_id, /^pi_demo_/);

    const demoConfirm = await reqJson(
      "POST",
      `/api/tickets/${demoTicketId}/payments/${demoIntent.data.payment_id}/demo-confirm`,
      {},
      techToken,
    );
    assert.equal(demoConfirm.status, 200);
    assert.equal(demoConfirm.data.amount_paid_cents, 20000);
    assert.equal(demoConfirm.data.balance_due_cents, 30000);

    // Simulated Stripe QR Session + Public zero-login completion verification
    const demoQr = await reqJson(
      "POST",
      `/api/tickets/${demoTicketId}/payments/stripe/qr-session`,
      { amount_cents: 30000 },
      techToken,
    );
    assert.equal(demoQr.status, 201);
    assert.equal(demoQr.data.is_demo, true);
    assert.match(demoQr.data.session_id, /^cs_demo_/);

    const publicComplete = await reqJson(
      "GET",
      `/api/public/payment-complete?session_id=${encodeURIComponent(demoQr.data.session_id)}`,
      undefined,
      null,
    );
    assert.equal(publicComplete.status, 200);
    assert.equal(publicComplete.data.paid, true);
    assert.equal(publicComplete.data.is_demo, true);

    const demoLedger = await reqJson("GET", `/api/tickets/${demoTicketId}/payments`, undefined, techToken);
    assert.equal(demoLedger.data.amount_paid_cents, 50000);
    assert.equal(demoLedger.data.balance_due_cents, 0);
    assert.equal(demoLedger.data.payment_status, "paid");

    // Confirm real analytics & dashboard EXCLUDE the $500 demo ticket/payments
    // Real tickets: Ticket1 ($250 total, $100 cash paid, $150 check voided -> $150 unpaid) + Ticket2 ($300 paid -> $0 unpaid)
    const analytics = await computeEnhancedAnalytics({ start: "2026-12-01", end: "2026-12-31" });
    assert.equal(analytics.kpis.total_jobs, 2, "Analytics total_jobs must exclude is_demo = 1 tickets");
    assert.equal(
      analytics.kpis.unpaid_total,
      150,
      "Analytics unpaid_total must reflect $150.00 remaining from unified ticket_payments ledger and exclude demo ticket",
    );
    assert.ok(
      !analytics.jobs.some((j) => j.id === demoTicketId),
      "Demo ticket must never appear in real analytics jobs list",
    );

    const dashRes = await reqJson("GET", "/api/stats", undefined, adminToken);
    assert.equal(dashRes.status, 200);
    assert.equal(
      dashRes.data.jobs,
      2,
      "Dashboard stats.jobs must exclude is_demo = 1 training tickets",
    );

    // Verify all rows exist cleanly in ticket_payments (including soft-voided check row)
    const allRows = await query("SELECT method, status, is_demo FROM ticket_payments");
    assert.ok(allRows.some((r) => r.method === "check" && r.status === "voided"), "Voided check must be retained for audit");
    assert.ok(allRows.some((r) => r.method === "stripe_card" && r.is_demo === 1), "Demo card payment recorded with is_demo=1");
    assert.ok(allRows.some((r) => r.method === "stripe_qr" && r.is_demo === 1), "Demo QR payment recorded with is_demo=1");

    await closeLocalDatabase();
  } finally {
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevUploads === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = prevUploads;
    if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    if (prevStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = prevStripeKey;
    if (prevStripePub === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
    else process.env.STRIPE_PUBLISHABLE_KEY = prevStripePub;
    if (prevStripeWebhook === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = prevStripeWebhook;
    if (prevAdminPw === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPw;
    if (prevAdminPin === undefined) delete process.env.ADMIN_PIN;
    else process.env.ADMIN_PIN = prevAdminPin;
    rmSync(dir, { recursive: true, force: true });
  }
});
