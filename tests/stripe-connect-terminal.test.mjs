import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";

test("Stripe Connect Standard onboarding, strict BYOK backward compatibility, and universal Tap to Pay Terminal endpoints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-stripe-connect-terminal-"));
  const prevEnv = {
    DATABASE_PATH: process.env.DATABASE_PATH,
    UPLOADS_DIR: process.env.UPLOADS_DIR,
    SETTINGS_ENCRYPTION_KEY: process.env.SETTINGS_ENCRYPTION_KEY,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    ADMIN_PIN: process.env.ADMIN_PIN,
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    STRIPE_PUBLISHABLE_KEY: process.env.STRIPE_PUBLISHABLE_KEY,
    STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
    RIKIN_STRIPE_SECRET_KEY: process.env.RIKIN_STRIPE_SECRET_KEY,
    RIKIN_STRIPE_PUBLISHABLE_KEY: process.env.RIKIN_STRIPE_PUBLISHABLE_KEY,
    RIKIN_STRIPE_WEBHOOK_SECRET: process.env.RIKIN_STRIPE_WEBHOOK_SECRET,
  };

  process.env.DATABASE_PATH = join(dir, "test.sqlite");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-connect-terminal-key-0123456789abcdef";
  process.env.ADMIN_PASSWORD = "TestAdminPassword123!";
  process.env.ADMIN_PIN = "4321";
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_PUBLISHABLE_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  process.env.RIKIN_STRIPE_SECRET_KEY = "sk_test_platform_rikin_0001";
  process.env.RIKIN_STRIPE_PUBLISHABLE_KEY = "pk_test_platform_rikin_0001";
  process.env.RIKIN_STRIPE_WEBHOOK_SECRET = "whsec_platform_rikin_connect_secret";

  const stripeCalls = [];
  let mockCounter = 0;

  const createMockStripeClient = (secretKey) => {
    const record = (method, params, options) => {
      stripeCalls.push({ secretKey, method, params, options });
    };
    return {
      accounts: {
        create: async (params, options) => {
          record("accounts.create", params, options);
          return {
            id: "acct_connect_standard_123",
            details_submitted: false,
            charges_enabled: false,
            payouts_enabled: false,
          };
        },
        retrieve: async (accountId, options) => {
          record("accounts.retrieve", { accountId }, options);
          return {
            id: accountId,
            details_submitted: true,
            charges_enabled: true,
            payouts_enabled: true,
            business_profile: { name: "Service Elite HVAC" },
          };
        },
      },
      accountLinks: {
        create: async (params, options) => {
          record("accountLinks.create", params, options);
          return {
            url: `https://connect.stripe.com/setup/s/${params.account}`,
            expires_at: Math.floor(Date.now() / 1000) + 600,
          };
        },
      },
      terminal: {
        connectionTokens: {
          create: async (params, options) => {
            record("terminal.connectionTokens.create", params, options);
            mockCounter += 1;
            return { secret: `pst_test_secret_${mockCounter}` };
          },
        },
        locations: {
          list: async (params, options) => {
            record("terminal.locations.list", params, options);
            return {
              data: [
                {
                  id: "tml_existing_001",
                  display_name: "Main Service Counter",
                  address: { line1: "100 Main St", city: "Austin", state: "TX", postal_code: "78701", country: "US" },
                },
              ],
            };
          },
          create: async (params, options) => {
            record("terminal.locations.create", params, options);
            mockCounter += 1;
            return {
              id: `tml_created_${mockCounter}`,
              display_name: params.display_name,
              address: params.address,
            };
          },
        },
      },
      paymentIntents: {
        create: async (params, options) => {
          record("paymentIntents.create", params, options);
          mockCounter += 1;
          const id = `pi_mock_${mockCounter}`;
          return {
            id,
            client_secret: `${id}_secret_abc`,
            status: "requires_payment_method",
            amount: params.amount,
          };
        },
        retrieve: async (id, paramsOrOptions, maybeOptions) => {
          record("paymentIntents.retrieve", { id }, maybeOptions ?? paramsOrOptions);
          return {
            id,
            client_secret: `${id}_secret_abc`,
            status: "requires_payment_method",
          };
        },
        cancel: async (id, options) => {
          record("paymentIntents.cancel", { id }, options);
          return { id, status: "canceled" };
        },
      },
      checkout: {
        sessions: {
          create: async (params, options) => {
            record("checkout.sessions.create", params, options);
            mockCounter += 1;
            const id = `cs_mock_${mockCounter}`;
            return {
              id,
              url: `https://checkout.stripe.com/c/pay/${id}`,
              status: "open",
              expires_at: Math.floor(Date.now() / 1000) + 1800,
            };
          },
          retrieve: async (id, paramsOrOptions, maybeOptions) => {
            record("checkout.sessions.retrieve", { id }, maybeOptions ?? paramsOrOptions);
            return {
              id,
              url: `https://checkout.stripe.com/c/pay/${id}`,
              status: "open",
              payment_status: "unpaid",
              expires_at: Math.floor(Date.now() / 1000) + 1800,
            };
          },
          expire: async (id, options) => {
            record("checkout.sessions.expire", { id }, options);
            return { id, status: "expired" };
          },
        },
      },
    };
  };

  let closeLocalDatabase = null;
  let setStripeClientFactoryForTests = null;

  try {
    const dbMod = await import("../src/server/db.ts");
    closeLocalDatabase = dbMod.closeLocalDatabase;
    const { get, query, run } = dbMod;
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations, setEncryptedAppSetting } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema } = await import("../src/server/lib/auth-store.ts");
    const { ensureTicketPaymentsSchema } = await import("../src/server/lib/ticket-payments-ledger.ts");
    const { ensureBillingPipelineSchema } = await import("../src/server/lib/billing-pipeline.ts");
    const stripeCfgMod = await import("../src/server/lib/stripe-config.ts");
    setStripeClientFactoryForTests = stripeCfgMod.setStripeClientFactoryForTests;
    const { formatPaymentMethodLabel, isStripeMethod } = await import("../src/client/utils/billing-format.ts");

    setStripeClientFactoryForTests(createMockStripeClient);

    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();
    await ensureTicketPaymentsSchema();
    await ensureBillingPipelineSchema();

    const reqJson = async (method, path, body, token, extraHeaders = {}) => {
      const headers = { "Content-Type": "application/json", ...extraHeaders };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await app.request(path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text };
      }
      return { status: res.status, data };
    };

    // Bootstrap Admin + Technician users
    const loginRes = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "TestAdminPassword123!",
    });
    assert.equal(loginRes.status, 200);
    const adminTokenNoPin = loginRes.data.token;

    // A second Admin login we will unlock with Step-Up PIN
    const loginRes2 = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "TestAdminPassword123!",
    });
    assert.equal(loginRes2.status, 200);
    const adminToken = loginRes2.data.token;
    const unlockRes = await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "4321" }, adminToken);
    assert.equal(unlockRes.status, 200);

    // Create a Technician user and grant action.payments.collect
    const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician'");
    assert.ok(techRole?.id);
    await run(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_key) VALUES (?, 'action.payments.collect')`,
      [techRole.id],
    );
    const techCreate = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "tap_tech",
        display_name: "Tap Technician",
        password: "TechPassword123!",
        role_id: techRole.id,
      },
      adminToken,
    );
    assert.equal(techCreate.status, 201);
    const techLogin = await reqJson("POST", "/api/auth/login", {
      username: "tap_tech",
      password: "TechPassword123!",
    });
    assert.equal(techLogin.status, 200);
    const techToken = techLogin.data.token;

    // Seed Customer + Real (non-demo) Job + TWO Unpaid Invoices (for single & FIFO all_unpaid tests)
    const customerId = randomUUID();
    const portalToken = `portal_${randomUUID().replace(/-/g, "")}`;
    await run(
      `INSERT INTO customers (id, name, email, phone, address)
       VALUES (?, 'Service Elite Customer', 'customer@example.com', '555-0100', '200 Oak Ave')`,
      [customerId],
    );

    const jobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, notes, customer_id, status, scheduled_date, price, is_demo)
       VALUES (?, 'JOB-900', 'Live Stripe Connect & BYOK QA', ?, 'in_progress', '2026-12-25', 300.00, 0)`,
      [jobId, customerId],
    );
    await run(
      `INSERT INTO portal_tokens (token, customer_id, job_id) VALUES (?, ?, ?)`,
      [portalToken, customerId, jobId],
    );

    const inv1Id = randomUUID();
    const inv2Id = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date, created_at)
       VALUES (?, 'INV-0901', ?, ?, 'sent', 100.00, 0, 0, 100.00, '2026-12-26', '2026-12-24 10:00:00')`,
      [inv1Id, customerId, jobId],
    );
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date, created_at)
       VALUES (?, 'INV-0902', ?, ?, 'sent', 200.00, 0, 0, 200.00, '2026-12-28', '2026-12-25 10:00:00')`,
      [inv2Id, customerId, jobId],
    );

    // =========================================================================
    // TEST 1: PRE-EXISTING BYOK SHOP STAYS IN 'byok' MODE AUTOMATICALLY
    // =========================================================================
    await setEncryptedAppSetting("stripe_secret_key", "sk_test_shop_byok_9999");
    await setEncryptedAppSetting("stripe_publishable_key", "pk_test_shop_byok_9999");
    await setEncryptedAppSetting("stripe_webhook_secret", "whsec_shop_byok_9999");

    const settingsByok = await reqJson("GET", "/api/settings/payments", undefined, adminToken);
    assert.equal(settingsByok.status, 200);
    assert.equal(settingsByok.data.stripe_mode, "byok", "Pre-existing BYOK shop MUST automatically resolve to 'byok'");
    assert.equal(settingsByok.data.stripeConfigured, true);
    assert.equal(settingsByok.data.byokConfigured, true);
    assert.equal(settingsByok.data.platformConnectConfigured, true);

    // Save a Terminal Location ID via Settings
    const saveLocRes = await reqJson(
      "PUT",
      "/api/settings/payments",
      { stripe_terminal_location_id: "tml_byok_hq_01" },
      adminToken,
    );
    assert.equal(saveLocRes.status, 200);
    assert.equal(saveLocRes.data.stripe_terminal_location_id, "tml_byok_hq_01");
    assert.equal(saveLocRes.data.stripe_mode, "byok");

    // 1A. Card PaymentIntent in BYOK mode uses shop BYOK key & OMITS stripeAccount
    stripeCalls.length = 0;
    const byokCard = await reqJson(
      "POST",
      `/api/tickets/${jobId}/payments/stripe/intent`,
      { amount_cents: 10000, invoice_id: inv1Id, allocation_mode: "single" },
      adminToken,
    );
    assert.equal(byokCard.status, 201);
    assert.equal(byokCard.data.stripe_mode, "byok");
    assert.equal(byokCard.data.stripe_account, null);
    assert.equal(byokCard.data.publishable_key, "pk_test_shop_byok_9999");
    const byokCardCall = stripeCalls.find((c) => c.method === "paymentIntents.create");
    assert.ok(byokCardCall);
    assert.equal(byokCardCall.secretKey, "sk_test_shop_byok_9999");
    assert.equal(byokCardCall.options?.stripeAccount, undefined, "BYOK Card intent must NOT pass stripeAccount");

    // 1B. Scan QR in BYOK mode uses shop BYOK key & OMITS stripeAccount
    stripeCalls.length = 0;
    const byokQr = await reqJson(
      "POST",
      `/api/tickets/${jobId}/payments/stripe/qr-session`,
      { amount_cents: 10000, invoice_id: inv1Id, allocation_mode: "single" },
      adminToken,
    );
    assert.equal(byokQr.status, 201);
    const byokQrCall = stripeCalls.find((c) => c.method === "checkout.sessions.create");
    assert.ok(byokQrCall);
    assert.equal(byokQrCall.secretKey, "sk_test_shop_byok_9999");
    assert.equal(byokQrCall.options?.stripeAccount, undefined, "BYOK Scan QR must NOT pass stripeAccount");

    // 1C. Customer Portal Checkout in BYOK mode uses shop BYOK key & OMITS stripeAccount
    stripeCalls.length = 0;
    const byokPortal = await reqJson("POST", `/api/portal/${portalToken}/invoices/${inv1Id}/checkout`, {});
    assert.equal(byokPortal.status, 200);
    const byokPortalCall = stripeCalls.find((c) => c.method === "checkout.sessions.create");
    assert.ok(byokPortalCall);
    assert.equal(byokPortalCall.secretKey, "sk_test_shop_byok_9999");
    assert.equal(byokPortalCall.options?.stripeAccount, undefined, "BYOK Portal checkout must NOT pass stripeAccount");

    // 1D. Terminal Connection Token & PaymentIntent in BYOK mode (called by Technician with Collect Payments!)
    stripeCalls.length = 0;
    const byokConnTok = await reqJson("POST", "/api/terminal/connection-token", {}, techToken);
    assert.equal(byokConnTok.status, 200, "Technician with Collect Payments must be allowed to fetch Terminal connection token");
    assert.equal(byokConnTok.data.mode, "byok");
    assert.equal(byokConnTok.data.location_id, "tml_byok_hq_01");
    assert.ok(byokConnTok.data.secret.startsWith("pst_test_secret_"));
    const byokTokCall = stripeCalls.find((c) => c.method === "terminal.connectionTokens.create");
    assert.equal(byokTokCall.secretKey, "sk_test_shop_byok_9999");
    assert.equal(byokTokCall.options, undefined, "BYOK Terminal connection token must NOT pass stripeAccount");

    stripeCalls.length = 0;
    const byokTermPi = await reqJson(
      "POST",
      "/api/terminal/payment-intent",
      { ticket_id: jobId, invoice_id: inv1Id, amount_cents: 10000, allocation_mode: "single" },
      techToken,
    );
    assert.equal(byokTermPi.status, 201);
    assert.equal(byokTermPi.data.mode, "byok");
    assert.equal(byokTermPi.data.location_id, "tml_byok_hq_01");
    const byokTermCall = stripeCalls.find((c) => c.method === "paymentIntents.create");
    assert.equal(byokTermCall.secretKey, "sk_test_shop_byok_9999");
    assert.equal(byokTermCall.options?.stripeAccount, undefined, "BYOK Terminal PI must NOT pass stripeAccount");
    assert.deepEqual(
      byokTermCall.params.allowed_payment_method_types,
      ["card_present"],
      "Stripe SDK v23 Terminal PI MUST pass allowed_payment_method_types: ['card_present']",
    );
    assert.equal(byokTermCall.params.capture_method, "automatic");
    assert.equal(
      "payment_method_types" in byokTermCall.params,
      false,
      "Terminal PI MUST NOT send deprecated payment_method_types",
    );

    // =========================================================================
    // TEST 2: CONNECT ONBOARDING PRESERVES BYOK UNTIL EXPLICIT ADMIN SWITCH
    // =========================================================================
    stripeCalls.length = 0;
    const onboardRes = await reqJson("POST", "/api/stripe/connect/onboard", {}, adminToken);
    assert.equal(onboardRes.status, 200);
    assert.equal(onboardRes.data.account_id, "acct_connect_standard_123");
    assert.ok(onboardRes.data.url.startsWith("https://connect.stripe.com/"));
    assert.equal(
      onboardRes.data.stripe_mode,
      "byok",
      "Starting Connect onboarding on an existing BYOK shop MUST keep stripe_mode = 'byok'",
    );
    const acctCreateCall = stripeCalls.find((c) => c.method === "accounts.create");
    assert.equal(acctCreateCall.secretKey, "sk_test_platform_rikin_0001");
    assert.equal(acctCreateCall.params.type, "standard");
    const linkCreateCall = stripeCalls.find((c) => c.method === "accountLinks.create");
    assert.equal(linkCreateCall.params.account, "acct_connect_standard_123");
    assert.ok(linkCreateCall.params.return_url.includes("/settings/billing/payments?stripe_connect=return"));
    assert.ok(linkCreateCall.params.refresh_url.includes("/settings/billing/payments?stripe_connect=refresh"));

    // Checking status updates details_submitted & charges_enabled, STILL keeps 'byok' until explicit switch!
    stripeCalls.length = 0;
    const statusRes = await reqJson("GET", "/api/stripe/connect/status", undefined, adminToken);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.data.connected, true);
    assert.equal(statusRes.data.details_submitted, true);
    assert.equal(statusRes.data.charges_enabled, true);
    assert.equal(statusRes.data.stripe_mode, "byok", "Refreshing Connect status MUST NOT auto-switch BYOK shop");

    // Admin explicitly switches to Connect mode
    const switchConnectRes = await reqJson(
      "PUT",
      "/api/settings/payments",
      { stripe_mode: "connect" },
      adminToken,
    );
    assert.equal(switchConnectRes.status, 200);
    assert.equal(switchConnectRes.data.stripe_mode, "connect");
    assert.equal(switchConnectRes.data.stripeConfigured, true);

    // =========================================================================
    // TEST 3: CONNECT MODE FORWARDS { stripeAccount } ACROSS ALL CALLS + FIFO TERMINAL
    // =========================================================================
    // 3A. Terminal Locations list & create in Connect mode
    stripeCalls.length = 0;
    const locListRes = await reqJson("GET", "/api/terminal/locations", undefined, adminToken);
    assert.equal(locListRes.status, 200);
    assert.equal(locListRes.data.mode, "connect");
    assert.equal(stripeCalls[0].secretKey, "sk_test_platform_rikin_0001");
    assert.deepEqual(stripeCalls[0].options, { stripeAccount: "acct_connect_standard_123" });

    stripeCalls.length = 0;
    const locCreateRes = await reqJson(
      "POST",
      "/api/terminal/locations",
      {
        display_name: "Service Truck #4",
        address: { line1: "400 Congress Ave", city: "Austin", state: "TX", postal_code: "78701", country: "US" },
        set_active: true,
      },
      adminToken,
    );
    assert.equal(locCreateRes.status, 201);
    assert.equal(locCreateRes.data.active_location_id, locCreateRes.data.location.id);
    assert.equal(stripeCalls[0].secretKey, "sk_test_platform_rikin_0001");
    assert.deepEqual(stripeCalls[0].options, { stripeAccount: "acct_connect_standard_123" });
    const connectLocationId = locCreateRes.data.location.id;

    // 3B. Terminal Connection Token in Connect mode
    stripeCalls.length = 0;
    const connectTokRes = await reqJson("POST", "/api/terminal/connection-token", {}, techToken);
    assert.equal(connectTokRes.status, 200);
    assert.equal(connectTokRes.data.mode, "connect");
    assert.equal(connectTokRes.data.location_id, connectLocationId);
    assert.equal(stripeCalls[0].secretKey, "sk_test_platform_rikin_0001");
    assert.deepEqual(stripeCalls[0].options, { stripeAccount: "acct_connect_standard_123" });

    // 3C. Terminal PaymentIntent in Connect mode with All Unpaid (FIFO multi-invoice: $100 INV-0901 + $150 of $200 INV-0902 = $250)
    stripeCalls.length = 0;
    const connectTermPi = await reqJson(
      "POST",
      "/api/terminal/payment-intent",
      {
        ticket_id: jobId,
        amount_cents: 25000,
        allocation_mode: "all_unpaid",
      },
      techToken,
    );
    assert.equal(connectTermPi.status, 201);
    assert.equal(connectTermPi.data.mode, "connect");
    assert.equal(connectTermPi.data.location_id, connectLocationId);
    assert.equal(connectTermPi.data.allocation_mode, "all_unpaid");
    assert.equal(connectTermPi.data.allocations.length, 2, "FIFO all_unpaid must split across both unpaid invoices");
    assert.equal(connectTermPi.data.allocations[0].invoice_id, inv1Id);
    assert.equal(connectTermPi.data.allocations[0].amount_cents, 10000);
    assert.equal(connectTermPi.data.allocations[1].invoice_id, inv2Id);
    assert.equal(connectTermPi.data.allocations[1].amount_cents, 15000);

    const connectTermCall = stripeCalls.find((c) => c.method === "paymentIntents.create");
    assert.equal(connectTermCall.secretKey, "sk_test_platform_rikin_0001");
    assert.equal(connectTermCall.options.stripeAccount, "acct_connect_standard_123");
    assert.deepEqual(connectTermCall.params.allowed_payment_method_types, ["card_present"]);
    assert.equal(connectTermCall.params.capture_method, "automatic");
    assert.equal("payment_method_types" in connectTermCall.params, false);
    assert.equal(connectTermCall.params.metadata.source, "in_app_terminal");

    // Verify ledger rows written
    const ledgerRow = await get("SELECT * FROM ticket_payments WHERE id = ?", [connectTermPi.data.payment_id]);
    assert.equal(ledgerRow.method, "stripe_terminal");
    assert.equal(ledgerRow.status, "pending");
    assert.equal(ledgerRow.amount_cents, 25000);
    const allocRows = await query(
      "SELECT invoice_id, amount_cents FROM ticket_payment_allocations WHERE payment_id = ? ORDER BY amount_cents ASC",
      [connectTermPi.data.payment_id],
    );
    assert.equal(allocRows.length, 2);
    assert.equal(formatPaymentMethodLabel("stripe_terminal"), "Tap to Pay");
    assert.equal(isStripeMethod("stripe_terminal"), true);

    // 3D. Card PaymentIntent in Connect mode forwards stripeAccount and returns stripe_account + platform publishable_key
    stripeCalls.length = 0;
    const connectCardRes = await reqJson(
      "POST",
      `/api/tickets/${jobId}/payments/stripe/intent`,
      { amount_cents: 5000, invoice_id: inv2Id, allocation_mode: "single" },
      adminToken,
    );
    assert.equal(connectCardRes.status, 201);
    assert.equal(connectCardRes.data.stripe_mode, "connect");
    assert.equal(connectCardRes.data.stripe_account, "acct_connect_standard_123");
    assert.equal(connectCardRes.data.publishable_key, "pk_test_platform_rikin_0001");
    const connectCardCall = stripeCalls.find((c) => c.method === "paymentIntents.create");
    assert.equal(connectCardCall.secretKey, "sk_test_platform_rikin_0001");
    assert.equal(connectCardCall.options.stripeAccount, "acct_connect_standard_123");

    // =========================================================================
    // TEST 4: CONNECT WEBHOOK SIGNATURE + ACCOUNT MATCH + DISCONNECT FALLBACK
    // =========================================================================
    const sendSignedWebhook = async (eventObj, secret) => {
      const payload = JSON.stringify(eventObj);
      const sig = Stripe.webhooks.generateTestHeaderString({
        payload,
        secret,
      });
      const res = await app.request("/api/webhooks/stripe", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "stripe-signature": sig,
        },
        body: payload,
      });
      const text = await res.text();
      return { status: res.status, data: text ? JSON.parse(text) : null };
    };

    // 4A. Mismatched Connect event.account MUST be rejected (400)
    const badAcctHook = await sendSignedWebhook(
      {
        id: "evt_bad_acct_1",
        object: "event",
        account: "acct_wrong_shop_999",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: connectTermPi.data.payment_intent_id,
            amount_received: 25000,
            metadata: {
              payment_id: connectTermPi.data.payment_id,
              ticket_id: jobId,
              invoice_id: inv1Id,
              source: "in_app_terminal",
            },
          },
        },
      },
      process.env.RIKIN_STRIPE_WEBHOOK_SECRET,
    );
    assert.equal(badAcctHook.status, 400, "Connect webhook with mismatched event.account must be rejected");

    // 4B. Valid Connect webhook settles the pending stripe_terminal FIFO payment across INV-0901 (paid) & INV-0902 (partial $150/$200)
    const goodHook = await sendSignedWebhook(
      {
        id: "evt_good_term_1",
        object: "event",
        account: "acct_connect_standard_123",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: connectTermPi.data.payment_intent_id,
            amount_received: 25000,
            metadata: {
              payment_id: connectTermPi.data.payment_id,
              ticket_id: jobId,
              invoice_id: inv1Id,
              source: "in_app_terminal",
            },
          },
        },
      },
      process.env.RIKIN_STRIPE_WEBHOOK_SECRET,
    );
    assert.equal(goodHook.status, 200);
    const settledRow = await get("SELECT status, method FROM ticket_payments WHERE id = ?", [
      connectTermPi.data.payment_id,
    ]);
    assert.equal(settledRow.status, "succeeded");
    assert.equal(settledRow.method, "stripe_terminal");
    const inv1After = await get("SELECT status FROM invoices WHERE id = ?", [inv1Id]);
    assert.equal(inv1After.status, "paid", "INV-0901 ($100) must be fully paid via FIFO Tap to Pay webhook");

    // 4C. Connect account.updated webhook updates status fields
    const acctUpdHook = await sendSignedWebhook(
      {
        id: "evt_acct_upd_1",
        object: "event",
        account: "acct_connect_standard_123",
        type: "account.updated",
        data: {
          object: {
            id: "acct_connect_standard_123",
            details_submitted: true,
            charges_enabled: false,
          },
        },
      },
      process.env.RIKIN_STRIPE_WEBHOOK_SECRET,
    );
    assert.equal(acctUpdHook.status, 200);
    const afterAcctUpd = await reqJson("GET", "/api/settings/payments", undefined, adminToken);
    assert.equal(afterAcctUpd.data.stripe_connect_charges_enabled, false);

    // 4D. Disconnecting Stripe Connect clears Connect fields, preserves BYOK keys, and automatically falls back to 'byok'
    const disconnectRes = await reqJson("POST", "/api/stripe/connect/disconnect", {}, adminToken);
    assert.equal(disconnectRes.status, 200);
    assert.equal(disconnectRes.data.stripe_connect_account_id, null);
    assert.equal(disconnectRes.data.stripe_mode, "byok", "Disconnect must automatically fall back to saved BYOK keys");
    assert.equal(disconnectRes.data.byokConfigured, true, "Saved BYOK keys must remain intact after Connect disconnect");
    assert.equal(disconnectRes.data.stripeConfigured, true);

    // =========================================================================
    // TEST 5: RBAC & STEP-UP PIN ENFORCEMENT
    // =========================================================================
    const techOnboard = await reqJson("POST", "/api/stripe/connect/onboard", {}, techToken);
    assert.equal(techOnboard.status, 403, "Technician must be blocked from Stripe Connect onboarding");

    const techLocs = await reqJson("GET", "/api/terminal/locations", undefined, techToken);
    assert.equal(techLocs.status, 403, "Technician must be blocked from Terminal Locations admin endpoints");

    const noPinOnboard = await reqJson("POST", "/api/stripe/connect/onboard", {}, adminTokenNoPin);
    assert.equal(noPinOnboard.status, 403, "Admin without Step-Up PIN must be blocked from Connect onboarding");

    const noPinDisconnect = await reqJson("POST", "/api/stripe/connect/disconnect", {}, adminTokenNoPin);
    assert.equal(noPinDisconnect.status, 403, "Admin without Step-Up PIN must be blocked from Connect disconnect");

    const noAuthTok = await reqJson("POST", "/api/terminal/connection-token", {});
    assert.equal(noAuthTok.status, 401, "Unauthenticated Terminal connection token must return 401");

    // =========================================================================
    // TEST 6: OPENAPI 3.1 & LLMS.TXT DOCUMENTATION FOR BOTH TERMINAL ENDPOINTS
    // =========================================================================
    const openApiRes = await app.request("/api/openapi.json");
    assert.equal(openApiRes.status, 200);
    const openApiDoc = await openApiRes.json();
    assert.ok(openApiDoc.components?.securitySchemes?.cookieAuth, "cookieAuth securityScheme must be documented");
    assert.equal(openApiDoc.components.securitySchemes.cookieAuth.name, "rikin_session");
    assert.ok(openApiDoc.components?.securitySchemes?.bearerAuth, "bearerAuth securityScheme must be documented");

    const connOp = openApiDoc.paths?.["/api/terminal/connection-token"]?.post;
    assert.ok(connOp, "POST /api/terminal/connection-token must exist in /api/openapi.json");
    assert.deepEqual(connOp.security, [{ cookieAuth: [] }, { bearerAuth: [] }]);
    const conn200Props = connOp.responses?.["200"]?.content?.["application/json"]?.schema?.properties;
    assert.ok(conn200Props?.secret && conn200Props?.location_id && conn200Props?.mode);
    for (const code of ["200", "401", "403", "502", "503"]) {
      assert.ok(connOp.responses?.[code], `connection-token must document HTTP ${code}`);
    }

    const piOp = openApiDoc.paths?.["/api/terminal/payment-intent"]?.post;
    assert.ok(piOp, "POST /api/terminal/payment-intent must exist in /api/openapi.json");
    assert.deepEqual(piOp.security, [{ cookieAuth: [] }, { bearerAuth: [] }]);
    const piReqSchema = piOp.requestBody?.content?.["application/json"]?.schema;
    assert.deepEqual(piReqSchema?.required, ["ticket_id"]);
    for (const field of [
      "ticket_id",
      "amount_cents",
      "invoice_id",
      "allocation_mode",
      "allocations",
      "idempotency_key",
      "notes",
    ]) {
      assert.ok(piReqSchema?.properties?.[field], `payment-intent requestBody must document ${field}`);
    }
    const pi201Props = piOp.responses?.["201"]?.content?.["application/json"]?.schema?.properties;
    for (const field of [
      "payment_id",
      "payment_intent_id",
      "client_secret",
      "amount_cents",
      "location_id",
      "invoice_id",
      "invoice_identifier",
      "allocation_mode",
      "allocations",
      "mode",
      "is_demo",
    ]) {
      assert.ok(pi201Props?.[field], `payment-intent 201 response must document ${field}`);
    }
    for (const code of ["201", "400", "401", "403", "404", "502", "503"]) {
      assert.ok(piOp.responses?.[code], `payment-intent must document HTTP ${code}`);
    }

    const llmsRes = await app.request("/llms.txt");
    assert.equal(llmsRes.status, 200);
    const llmsLines = (await llmsRes.text()).split("\n");
    const connLines = llmsLines.filter((l) => l.includes("`POST /api/terminal/connection-token`"));
    const piLines = llmsLines.filter((l) => l.includes("`POST /api/terminal/payment-intent`"));
    assert.equal(connLines.length, 1, "llms.txt must list POST /api/terminal/connection-token exactly once");
    assert.ok(connLines[0].includes("secret") && connLines[0].includes("location_id") && connLines[0].includes("mode"));
    assert.equal(piLines.length, 1, "llms.txt must list POST /api/terminal/payment-intent exactly once");
    assert.ok(piLines[0].includes("action.payments.collect"));
  } finally {
    if (setStripeClientFactoryForTests) setStripeClientFactoryForTests(null);
    if (closeLocalDatabase) closeLocalDatabase();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
