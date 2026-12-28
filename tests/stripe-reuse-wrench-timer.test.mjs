import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

test("Stripe Checkout reuse, Payment Attempts drawer, and Wrench Time timer lifecycle + both safeguards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-stripe-timer-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  const prevAdminPw = process.env.ADMIN_PASSWORD;
  const prevAdminPin = process.env.ADMIN_PIN;

  process.env.DATABASE_PATH = join(dir, "test.sqlite");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-stripe-timer-key-0123456789abcdef";
  process.env.ADMIN_PASSWORD = "TestAdminPassword123!";
  process.env.ADMIN_PIN = "4321";

  try {
    const { closeLocalDatabase, get, query, run } = await import("../src/server/db.ts");
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema } = await import("../src/server/lib/auth-store.ts");
    const { ensureTicketPaymentsSchema } = await import("../src/server/lib/ticket-payments-ledger.ts");
    const { ensureBillingPipelineSchema } = await import("../src/server/lib/billing-pipeline.ts");
    const {
      formatPaymentMethodLabel,
      isPaymentAttemptStatus,
      isStripeMethod,
    } = await import("../src/client/utils/billing-format.ts");
    const {
      computeWrenchTimeMetrics,
      findActiveTimerLog,
      formatWrenchDuration,
    } = await import("../src/client/utils/wrench-timer.ts");

    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();
    await ensureTicketPaymentsSchema();
    await ensureBillingPipelineSchema();

    const reqJson = async (method, path, body, token) => {
      const headers = { "Content-Type": "application/json" };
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

    // Bootstrap & sign in as Admin
    const loginRes = await reqJson("POST", "/api/auth/login", {
      username: "admin",
      password: "TestAdminPassword123!",
    });
    assert.equal(loginRes.status, 200, "Admin login should succeed");
    const adminToken = loginRes.data.token;

    // Seed Customer + Technician user for RBAC check
    const customerId = randomUUID();
    await run(
      `INSERT INTO customers (id, name, email, phone, address)
       VALUES (?, 'Timer & Stripe QA Customer', 'qa@example.com', '555-0199', '100 Main St')`,
      [customerId],
    );

    const unlockRes = await reqJson("POST", "/api/auth/verify-admin-pin", { pin: "4321" }, adminToken);
    assert.equal(unlockRes.status, 200, "Admin PIN unlock should succeed");

    const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician'");
    assert.ok(techRole?.id, "Technician role must exist");
    const techCreate = await reqJson(
      "POST",
      "/api/admin/users",
      {
        username: "qa_tech_timer",
        display_name: "QA Tech",
        password: "TechPassword123!",
        role_id: techRole.id,
      },
      adminToken,
    );
    assert.equal(techCreate.status, 201, `Create tech user failed: ${JSON.stringify(techCreate.data)}`);
    const techLogin = await reqJson("POST", "/api/auth/login", {
      username: "qa_tech_timer",
      password: "TechPassword123!",
    });
    assert.equal(techLogin.status, 200);
    const techToken = techLogin.data.token;

    // =========================================================================
    // PART 1A: SCAN QR CHECKOUT SESSION REUSE (ZERO DUPLICATE PENDING ROWS)
    // =========================================================================
    const demoJobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, notes, customer_id, status, scheduled_date, price, is_demo)
       VALUES (?, 'JOB-QR1', 'Demo QR Reuse Job', ?, 'in_progress', '2026-12-24', 125.00, 1)`,
      [demoJobId, customerId],
    );
    const demoInvId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, due_date)
       VALUES (?, 'INV-0101', ?, ?, 'sent', 125.00, 0, 0, 125.00, '2026-12-30')`,
      [demoInvId, customerId, demoJobId],
    );

    const qr1 = await reqJson(
      "POST",
      `/api/tickets/${demoJobId}/payments/stripe/qr-session`,
      { amount_cents: 12500, invoice_id: demoInvId, allocation_mode: "single" },
      adminToken,
    );
    assert.equal(qr1.status, 201, "First QR session should be created");
    assert.ok(qr1.data.session_id);

    const qr2 = await reqJson(
      "POST",
      `/api/tickets/${demoJobId}/payments/stripe/qr-session`,
      { amount_cents: 12500, invoice_id: demoInvId, allocation_mode: "single" },
      adminToken,
    );
    assert.equal(qr2.status, 200, "Reopening QR for exact same invoice & amount should reuse (200)");
    assert.equal(qr2.data.reused, true, "Response must indicate reused: true");
    assert.equal(qr2.data.session_id, qr1.data.session_id, "Must reuse identical session_id");
    assert.equal(qr2.data.payment_id, qr1.data.payment_id, "Must reuse identical payment_id");

    const pendingQrRows = await query(
      "SELECT id FROM ticket_payments WHERE ticket_id = ? AND method = 'stripe_qr' AND status = 'pending'",
      [demoJobId],
    );
    assert.equal(pendingQrRows.length, 1, "Must NOT create duplicate pending rows on QR reopen");

    // Different amount creates a separate session
    const qrPartial = await reqJson(
      "POST",
      `/api/tickets/${demoJobId}/payments/stripe/qr-session`,
      { amount_cents: 5000, invoice_id: demoInvId, allocation_mode: "single" },
      adminToken,
    );
    assert.equal(qrPartial.status, 201);
    assert.notEqual(qrPartial.data.session_id, qr1.data.session_id);

    // Code-level invariants for live Stripe Checkout Session reuse (Scan QR & Customer Portal)
    const tpSrc = readFileSync(join(process.cwd(), "src/server/routes/ticket-payments.ts"), "utf8");
    assert.ok(
      tpSrc.includes("stripe.checkout.sessions.retrieve(p.stripe_checkout_session_id)"),
      "Scan QR must retrieve live Stripe Checkout Session before creating a new one",
    );
    assert.ok(
      tpSrc.includes('liveSession.status === "open" && isNotExpired && liveSession.url'),
      "Scan QR must check status === open and expiration before reusing URL",
    );
    const fsmSrc = readFileSync(join(process.cwd(), "src/server/fsm-suite.ts"), "utf8");
    assert.ok(
      fsmSrc.includes("AND method = 'customer_portal'") &&
        fsmSrc.includes("stripe.checkout.sessions.retrieve(p.stripe_checkout_session_id)") &&
        fsmSrc.includes("INSERT INTO ticket_payments"),
      "Customer Portal Pay Online must record pending customer_portal attempts and reuse open Stripe sessions",
    );

    // Card tab reload-loop & mount error regression invariants
    const apiSrc = readFileSync(join(process.cwd(), "src/client/api.ts"), "utf8");
    assert.ok(
      apiSrc.includes("signal?: AbortSignal") && apiSrc.includes('name === "AbortError"'),
      "Client api() must accept AbortSignal and re-throw AbortError without wrapping as OfflineError",
    );
    const modalSrc = readFileSync(join(process.cwd(), "src/client/components/collect-payment-modal.tsx"), "utf8");
    assert.ok(
      modalSrc.includes("inFlightKeyRef") &&
        modalSrc.includes("mountedKeyRef") &&
        modalSrc.includes("new AbortController()") &&
        modalSrc.includes("allocationKey"),
      "CollectPaymentModal must guard Card intent calls with primitive allocationKey, inFlightKeyRef, mountedKeyRef, and AbortController",
    );
    assert.equal(
      modalSrc.includes("initializeCardIntent"),
      false,
      "CollectPaymentModal must NOT re-introduce unstable initializeCardIntent callback dependency",
    );
    assert.ok(
      modalSrc.includes('paymentEl.on("loaderror", (event?: unknown)') &&
        modalSrc.includes("error?.message") &&
        modalSrc.includes("if (!cardMountRef.current)"),
      "CollectPaymentModal must surface exact Stripe loaderror message and verify mount container",
    );
    assert.ok(
      tpSrc.includes("REUSABLE_PI_STATUSES") &&
        tpSrc.includes("liveClientSecret.length > 0") &&
        tpSrc.includes("resource_missing"),
      "Backend PaymentIntent reuse must verify strict status + non-empty client_secret and expire dead rows",
    );
    assert.ok(
      modalSrc.includes("}, [cardMountKey]);") &&
        modalSrc.includes('key="stripe-card-mount"') &&
        modalSrc.includes("pay-element-loading is-overlay") &&
        modalSrc.includes("hidden={!cardLoading}") &&
        !modalSrc.includes('console.log("[StripeCard]"'),
      "CollectPaymentModal must lock Card effect to [cardMountKey], keep cardMountRef permanently mounted behind CSS overlay, and have temporary [StripeCard] logs removed",
    );

    // =========================================================================
    // PART 1B: PAYMENT ATTEMPTS DRAWER & SAFEGUARD #2 (ADMIN REVIEW INDICATOR)
    // =========================================================================
    assert.equal(isPaymentAttemptStatus("pending"), true);
    assert.equal(isPaymentAttemptStatus("expired"), true);
    assert.equal(isPaymentAttemptStatus("failed"), true);
    assert.equal(isPaymentAttemptStatus("succeeded"), false);
    assert.equal(isPaymentAttemptStatus("voided"), false);
    assert.equal(isPaymentAttemptStatus("refunded"), false);
    assert.equal(isPaymentAttemptStatus("pending_sync"), false);

    assert.equal(isStripeMethod("customer_portal"), true);
    assert.equal(formatPaymentMethodLabel("customer_portal"), "Portal");

    const invDetailSrc = readFileSync(join(process.cwd(), "src/client/components/invoice-detail.tsx"), "utf8");
    const hudPaySrc = readFileSync(join(process.cwd(), "src/client/components/ticket-payment-section.tsx"), "utf8");
    for (const [label, src] of [
      ["Desktop Invoice Detail", invDetailSrc],
      ["Mobile Field HUD TicketPaymentSection", hudPaySrc],
    ]) {
      assert.ok(
        src.includes("Incomplete Attempts ({") && src.includes("hasFlaggedAttempts"),
        `${label} must render collapsible Incomplete Attempts drawer with hasFlaggedAttempts warning indicator`,
      );
      assert.ok(
        src.includes("pay-drawer-review-alert"),
        `${label} must surface Admin Review badge directly on collapsed drawer toggle header`,
      );
    }

    // =========================================================================
    // PART 2A: START TIMER -> STOP TIMER PERSISTENCE & RELOAD
    // =========================================================================
    const activeJobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, notes, customer_id, status, scheduled_date, price)
       VALUES (?, 'JOB-TMR1', 'Active Timer Test Job', ?, 'in_progress', '2026-12-24', 200.00)`,
      [activeJobId, customerId],
    );

    const startTimeIso = new Date(Date.now() - 45 * 60 * 1000).toISOString(); // 45 mins ago
    const startRes = await reqJson(
      "POST",
      `/api/tickets/${activeJobId}/timer`,
      { action: "start", occurred_at: startTimeIso, client_mutation_id: `start-${randomUUID()}` },
      adminToken,
    );
    assert.equal(startRes.status, 201);
    assert.equal(startRes.data.log.is_active, true);
    assert.equal(startRes.data.log.ended_at, "");
    assert.equal(startRes.data.log.stopped_at, null);

    // Calling start again while running must be idempotent (no duplicate open start rows)
    const dupStartRes = await reqJson(
      "POST",
      `/api/tickets/${activeJobId}/timer`,
      { action: "start", occurred_at: new Date().toISOString() },
      adminToken,
    );
    assert.equal(dupStartRes.status, 200);
    assert.equal(dupStartRes.data.already_running, true);

    // Stop Timer now
    const stopTimeIso = new Date().toISOString();
    const stopRes = await reqJson(
      "POST",
      `/api/tickets/${activeJobId}/timer`,
      { action: "stop", occurred_at: stopTimeIso, client_mutation_id: `stop-${randomUUID()}` },
      adminToken,
    );
    assert.equal(stopRes.status, 201);
    assert.equal(stopRes.data.closed_count, 1, "Stop Timer must close the open start row");

    // Verify full reload via GET /api/jobs/:id
    const jobReload = await reqJson("GET", `/api/jobs/${activeJobId}`, undefined, adminToken);
    assert.equal(jobReload.status, 200);
    const reloadedLogs = jobReload.data.job.timer_logs;
    assert.equal(findActiveTimerLog(reloadedLogs), null, "No active timer should remain after Stop Timer");

    const metricsAfterStop = computeWrenchTimeMetrics(jobReload.data.job, Date.now() + 60 * 60 * 1000);
    assert.equal(metricsAfterStop.wrenchLive, false, "Wrench Time must NOT stay live after Stop Timer");
    assert.equal(metricsAfterStop.wrenchMins, 45, "Elapsed time must freeze at saved 45 minutes even 1h later");
    assert.equal(formatWrenchDuration(metricsAfterStop.wrenchMins), "45m");

    // =========================================================================
    // PART 2B: SAFEGUARD #1 — NO DOUBLE-COUNTING LEGACY START + STOP LOGS
    // =========================================================================
    const legacyJobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, notes, customer_id, status, scheduled_date, price)
       VALUES (?, 'JOB-LEG1', 'Legacy Double Count Test', ?, 'in_progress', '2026-12-24', 150.00)`,
      [legacyJobId, customerId],
    );
    // Simulate legacy bug state: open 'start' row + legacy 'stop' row carrying duration_seconds = 1800 (30 min)
    await run(
      `INSERT INTO ticket_timer_logs (id, ticket_id, action, started_at, ended_at, duration_seconds, occurred_at, synced_at)
       VALUES (?, ?, 'start', '2026-12-24T10:00:00.000Z', '', 0, '2026-12-24T10:00:00.000Z', '2026-12-24T10:00:00.000Z')`,
      [randomUUID(), legacyJobId],
    );
    await run(
      `INSERT INTO ticket_timer_logs (id, ticket_id, action, started_at, ended_at, duration_seconds, occurred_at, synced_at)
       VALUES (?, ?, 'stop', '', '2026-12-24T10:30:00.000Z', 1800, '2026-12-24T10:30:00.000Z', '2026-12-24T10:30:00.000Z')`,
      [randomUUID(), legacyJobId],
    );

    // Direct client helper check (even BEFORE DB repair): closed start (1800s) + stop (1800s) must NEVER sum to 60m!
    const directNoDouble = computeWrenchTimeMetrics(
      {
        status: "in_progress",
        en_route_at: null,
        started_at: "2026-12-24T10:00:00.000Z",
        completed_at: null,
        drive_minutes: 0,
        timer_logs: [
          {
            id: "s1",
            ticket_id: legacyJobId,
            technician_id: null,
            action: "start",
            started_at: "2026-12-24T10:00:00.000Z",
            ended_at: "2026-12-24T10:30:00.000Z",
            stopped_at: "2026-12-24T10:30:00.000Z",
            duration_seconds: 1800,
            duration_minutes: 30,
            note: "",
            client_mutation_id: null,
            occurred_at: "2026-12-24T10:00:00.000Z",
            synced_at: "",
          },
          {
            id: "s2",
            ticket_id: legacyJobId,
            technician_id: null,
            action: "stop",
            started_at: "",
            ended_at: "2026-12-24T10:30:00.000Z",
            stopped_at: "2026-12-24T10:30:00.000Z",
            duration_seconds: 1800,
            duration_minutes: 30,
            note: "",
            client_mutation_id: null,
            occurred_at: "2026-12-24T10:30:00.000Z",
            synced_at: "",
          },
        ],
      },
      Date.now(),
    );
    assert.equal(directNoDouble.wrenchMins, 30, "Safeguard #1: must NOT double-count start + stop rows");

    // Server repair via GET /api/jobs/:id must pair start+stop, set start duration=1800s, zero stop duration=0
    const legacyReload = await reqJson("GET", `/api/jobs/${legacyJobId}`, undefined, adminToken);
    assert.equal(legacyReload.status, 200);
    const legacyMetrics = computeWrenchTimeMetrics(legacyReload.data.job, Date.now());
    assert.equal(legacyMetrics.wrenchLive, false);
    assert.equal(legacyMetrics.wrenchMins, 30, "Repaired legacy logs must total 30m (never 60m)");
    const dbStopRow = await get(
      "SELECT duration_seconds FROM ticket_timer_logs WHERE ticket_id = ? AND action = 'stop'",
      [legacyJobId],
    );
    assert.equal(Number(dbStopRow.duration_seconds), 0, "Repaired legacy stop row must have duration_seconds = 0");

    // =========================================================================
    // PART 2C: AUTO-STOP ON COMPLETION + ORPHANED TIMER ON ALREADY-COMPLETED JOB
    // =========================================================================
    // 1. Live running timer auto-stops when marking job Completed via PUT /api/jobs/:id
    const autoStopStartIso = "2026-12-24T14:00:00.000Z";
    const autoStopCompleteIso = "2026-12-24T15:15:00.000Z"; // 75m
    const autoJobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, notes, customer_id, status, scheduled_date, price)
       VALUES (?, 'JOB-AUTO1', 'Auto Stop On Complete', ?, 'in_progress', '2026-12-24', 180.00)`,
      [autoJobId, customerId],
    );
    await reqJson(
      "POST",
      `/api/tickets/${autoJobId}/timer`,
      { action: "start", occurred_at: autoStopStartIso },
      adminToken,
    );
    const completeRes = await reqJson(
      "PUT",
      `/api/jobs/${autoJobId}`,
      { status: "completed", completed_at: autoStopCompleteIso },
      adminToken,
    );
    assert.equal(completeRes.status, 200);
    const autoReload = await reqJson("GET", `/api/jobs/${autoJobId}`, undefined, adminToken);
    const autoMetrics = computeWrenchTimeMetrics(autoReload.data.job, Date.now() + 8 * 3600_000);
    assert.equal(autoMetrics.wrenchLive, false, "Completed job timer must auto-stop");
    assert.equal(autoMetrics.isCompleted, true);
    assert.equal(autoMetrics.wrenchMins, 75, "Auto-stopped duration must equal 75m (1h 15m)");

    // Starting a timer on a completed job must be rejected
    const startOnCompleted = await reqJson(
      "POST",
      `/api/tickets/${autoJobId}/timer`,
      { action: "start" },
      adminToken,
    );
    assert.equal(startOnCompleted.status, 400, "Starting a timer on a completed job must be blocked");

    // 2. Orphaned open timer on an ALREADY-COMPLETED job (exact JOB-10 symptom)
    const job10OrphanId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, notes, customer_id, status, scheduled_date, started_at, completed_at, price)
       VALUES (?, 'JOB-10-ORPHAN', 'Orphaned Completed Job', ?, 'completed', '2026-12-24', '2026-12-24 12:00:00', '2026-12-24 13:56:00', 300.00)`,
      [job10OrphanId, customerId],
    );
    await run(
      `INSERT INTO ticket_timer_logs (id, ticket_id, action, started_at, ended_at, duration_seconds, occurred_at, synced_at)
       VALUES (?, ?, 'start', '2026-12-24 12:00:00', '', 0, '2026-12-24 12:00:00', '2026-12-24 12:00:00')`,
      [randomUUID(), job10OrphanId],
    );
    const orphanReload = await reqJson("GET", `/api/jobs/${job10OrphanId}`, undefined, adminToken);
    assert.equal(orphanReload.status, 200);
    const orphanMetrics = computeWrenchTimeMetrics(orphanReload.data.job, Date.now() + 14 * 3600_000);
    assert.equal(orphanMetrics.wrenchLive, false, "Orphaned completed job timer must be closed on hydration");
    assert.equal(orphanMetrics.wrenchMins, 116, "Orphaned timer must freeze at completed_at (1h 56m = 116m)");

    // =========================================================================
    // PART 2D: ADMIN WRENCH TIME DURATION EDIT + RBAC + UTC TIMEZONE CHECK
    // =========================================================================
    const techEditRes = await reqJson(
      "PUT",
      `/api/tickets/${job10OrphanId}/timer/duration`,
      { duration_minutes: 95, note: "Tech attempt" },
      techToken,
    );
    assert.equal(techEditRes.status, 403, "Technicians must NOT edit saved Wrench Time duration");

    const adminEditRes = await reqJson(
      "PUT",
      `/api/tickets/${job10OrphanId}/timer/duration`,
      { duration_minutes: 95, note: "Capped runaway timer" },
      adminToken,
    );
    assert.equal(adminEditRes.status, 200);
    const afterEditReload = await reqJson("GET", `/api/jobs/${job10OrphanId}`, undefined, adminToken);
    const afterEditMetrics = computeWrenchTimeMetrics(afterEditReload.data.job, Date.now());
    assert.equal(afterEditMetrics.wrenchLive, false);
    assert.equal(afterEditMetrics.wrenchMins, 95, "Admin edit must set total Wrench Time to 95m without double-counting");

    // UTC normalization check: SQLite UTC string '2026-12-24 10:00:00' vs nowMs = 2026-12-24T10:25:00Z -> 25m (no TZ offset jump)
    const utcNowMs = Date.parse("2026-12-24T10:25:00.000Z");
    const utcCheck = computeWrenchTimeMetrics(
      {
        status: "in_progress",
        en_route_at: null,
        started_at: "2026-12-24 10:00:00",
        completed_at: null,
        drive_minutes: 0,
        timer_logs: [
          {
            id: "u1",
            ticket_id: "t-utc",
            technician_id: null,
            action: "start",
            started_at: "2026-12-24 10:00:00",
            ended_at: "",
            stopped_at: null,
            duration_seconds: 0,
            duration_minutes: 0,
            note: "",
            client_mutation_id: null,
            occurred_at: "2026-12-24 10:00:00",
            synced_at: "",
          },
        ],
      },
      utcNowMs,
    );
    assert.equal(utcCheck.wrenchLive, true);
    assert.equal(utcCheck.wrenchMins, 25, "SQLite UTC timestamp must compute exact 25m elapsed with no timezone jump");

    // =========================================================================
    // PART 2E: REOPENED JOB (E.G. JOB-10) CLEARS completed_at & TICKS PAST 0m
    // =========================================================================
    const reopenJobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, notes, customer_id, status, scheduled_date, started_at, completed_at, price)
       VALUES (?, 'JOB-10-REOPEN', 'Reopened Completed Job', ?, 'completed', '2026-12-23', '2026-12-23T17:00:00.000Z', '2026-12-23T18:56:00.000Z', 300.00)`,
      [reopenJobId, customerId],
    );
    await run(
      `INSERT INTO ticket_timer_logs (id, ticket_id, action, started_at, ended_at, duration_seconds, occurred_at, synced_at)
       VALUES (?, ?, 'start', '2026-12-23T17:00:00.000Z', '2026-12-23T18:56:00.000Z', 6960, '2026-12-23T17:00:00.000Z', '2026-12-23T18:56:00.000Z')`,
      [randomUUID(), reopenJobId],
    );

    // 1. Even if a non-completed job synthetically still has yesterday's completed_at,
    //    computeWrenchTimeMetrics MUST treat isCompleted = false (never hide toggle or clamp to 0m)
    const staleOpenMetrics = computeWrenchTimeMetrics(
      {
        status: "open",
        en_route_at: null,
        started_at: "2026-12-24T17:00:00.000Z",
        completed_at: "2026-12-23T18:56:00.000Z",
        drive_minutes: 0,
        timer_logs: [
          {
            id: "r-open",
            ticket_id: reopenJobId,
            technician_id: null,
            action: "start",
            started_at: "2026-12-24T17:00:00.000Z",
            ended_at: "",
            stopped_at: null,
            duration_seconds: 0,
            duration_minutes: 0,
            note: "",
            client_mutation_id: null,
            occurred_at: "2026-12-24T17:00:00.000Z",
            synced_at: "",
          },
        ],
      },
      Date.parse("2026-12-24T17:18:00.000Z"),
    );
    assert.equal(staleOpenMetrics.isCompleted, false, "Reopened job must NOT be treated as completed due to stale completed_at");
    assert.equal(staleOpenMetrics.wrenchLive, true, "Active timer must tick live on reopened job");
    assert.equal(staleOpenMetrics.wrenchMins, 18, "Elapsed time must tick past 0m (18m)");

    // 2. Reopening via PUT /api/jobs/:id clears completed_at to NULL in SQLite
    const reopenRes = await reqJson("PUT", `/api/jobs/${reopenJobId}`, { status: "open" }, adminToken);
    assert.equal(reopenRes.status, 200);
    const reopenRow = await get("SELECT status, completed_at FROM jobs WHERE id = ?", [reopenJobId]);
    assert.equal(reopenRow.status, "open");
    assert.equal(reopenRow.completed_at, null, "Reopening a completed job must clear completed_at");

    // 3. Transitioning to in_progress (Start Job) opens a fresh UTC ISO 'start' row ending in 'Z'
    const startJobRes = await reqJson("PUT", `/api/jobs/${reopenJobId}`, { status: "in_progress" }, adminToken);
    assert.equal(startJobRes.status, 200);
    const afterStartJob = await reqJson("GET", `/api/jobs/${reopenJobId}`, undefined, adminToken);
    const openTimerAfterStartJob = findActiveTimerLog(afterStartJob.data.job.timer_logs, false);
    assert.ok(openTimerAfterStartJob, "Start Job must create an active open 'start' row in ticket_timer_logs");
    assert.ok(
      String(openTimerAfterStartJob.started_at).endsWith("Z"),
      `Start Job timer started_at must be canonical UTC ISO ending in Z, got ${openTimerAfterStartJob.started_at}`,
    );

    // 4. Stopping the reopened timer with EST/UTC SQLite normalization preserves exact elapsed minutes (no 0m clamp)
    const estTestJobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, notes, customer_id, status, scheduled_date, started_at, completed_at, price)
       VALUES (?, 'JOB-EST1', 'EST Offset Timer Test', ?, 'in_progress', '2026-12-24', '2026-12-24 17:00:00', NULL, 200.00)`,
      [estTestJobId, customerId],
    );
    await run(
      `INSERT INTO ticket_timer_logs (id, ticket_id, action, started_at, ended_at, duration_seconds, occurred_at, synced_at)
       VALUES (?, ?, 'start', '2026-12-24 17:00:00', '', 0, '2026-12-24 17:00:00', '2026-12-24 17:00:00')`,
      [randomUUID(), estTestJobId],
    );
    const estStopRes = await reqJson(
      "POST",
      `/api/tickets/${estTestJobId}/timer`,
      { action: "stop", occurred_at: "2026-12-24T17:42:00.000Z" },
      adminToken,
    );
    assert.equal(estStopRes.status, 201);
    const estClosedRow = await get(
      "SELECT duration_seconds FROM ticket_timer_logs WHERE ticket_id = ? AND action = 'start'",
      [estTestJobId],
    );
    assert.equal(Number(estClosedRow.duration_seconds), 2520, "SQLite UTC string stopped 42m later must save 2520s (42m)");

    closeLocalDatabase();
  } finally {
    process.env.DATABASE_PATH = prevDbPath;
    process.env.UPLOADS_DIR = prevUploads;
    process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
    if (prevAdminPw !== undefined) process.env.ADMIN_PASSWORD = prevAdminPw;
    if (prevAdminPin !== undefined) process.env.ADMIN_PIN = prevAdminPin;
    rmSync(dir, { recursive: true, force: true });
  }
});
