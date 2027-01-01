import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

test("Pre-Return P0 regressions: comms inbox/thread RBAC + >100 search, quotes standalone/helper RBAC + pre-limit search, customer & recurring delete RBAC", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-pre-return-p0-"));
  const prev = {
    db: process.env.DATABASE_PATH,
    uploads: process.env.UPLOADS_DIR,
    key: process.env.SETTINGS_ENCRYPTION_KEY,
    pw: process.env.ADMIN_PASSWORD,
    pin: process.env.ADMIN_PIN,
  };
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-pre-return-p0-key-256b";
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PIN;

  const { closeLocalDatabase, initDB, openLocalDatabase, get, run } = await import("../src/server/db.ts");
  try {
    const { default: app } = await import("../src/server/index.ts");
    const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
    const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
    const { ensureAuthRbacSchema, createUserSession } = await import("../src/server/lib/auth-store.ts");
    const { ensureCustomizationSchema } = await import("../src/server/fsm-customization.ts");
    const { ensureInventoryPricingSchema } = await import("../src/server/lib/inventory-pricing.ts");
    const { ensureTicketWorkflowSchema } = await import("../src/server/routes/ticket-workflows.ts");
    const { ensureOpsUpgradeSchema } = await import("../src/server/fsm-ops-upgrade.ts");
    const { ensureCommsSchema } = await import("../src/server/fsm-comms.ts");

    const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
    initDB(sqlite);
    await ensureFsmMigrations();
    await ensureSuiteMigrations();
    await ensureAuthRbacSchema();
    await ensureCustomizationSchema();
    await ensureInventoryPricingSchema();
    await ensureTicketWorkflowSchema();
    await ensureOpsUpgradeSchema();
    await ensureCommsSchema();

    const reqJson = async (method, path, body, token) => {
      const headers = { "X-Requested-With": "Rikin" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const init = { method, headers };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await app.request(new Request(`http://localhost${path}`, init));
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    };

    // ── Seed users & sessions (Admin, Tech A, Tech Helper, Restricted Read-Only) ──
    const adminUser = await get("SELECT id FROM users WHERE username = 'admin' LIMIT 1");
    assert.ok(adminUser?.id, "admin user must exist");
    const adminSession = await createUserSession({ userId: adminUser.id, userAgent: "test-admin", ipAddress: "127.0.0.1" });
    const adminToken = adminSession.rawToken;

    const techRole = await get("SELECT id FROM roles WHERE name = 'Technician' LIMIT 1");
    assert.ok(techRole?.id, "Technician role must exist");

    const techAId = randomUUID();
    const techBId = randomUUID();
    const techHelperId = randomUUID();
    await run("INSERT INTO technicians (id, name, phone, email, active) VALUES (?, 'Tech Alpha', '555-0101', 'alpha@test.local', 1)", [techAId]);
    await run("INSERT INTO technicians (id, name, phone, email, active) VALUES (?, 'Tech Bravo', '555-0102', 'bravo@test.local', 1)", [techBId]);
    await run("INSERT INTO technicians (id, name, phone, email, active) VALUES (?, 'Tech Helper', '555-0103', 'helper@test.local', 1)", [techHelperId]);

    const techAUserId = randomUUID();
    const techHelperUserId = randomUUID();
    await run(
      `INSERT INTO users (id, username, display_name, password_hash, role_id, technician_id, is_active)
       VALUES (?, 'tech_alpha', 'Tech Alpha', 'hash', ?, ?, 1)`,
      [techAUserId, techRole.id, techAId],
    );
    await run(
      `INSERT INTO users (id, username, display_name, password_hash, role_id, technician_id, is_active)
       VALUES (?, 'tech_helper', 'Tech Helper', 'hash', ?, ?, 1)`,
      [techHelperUserId, techRole.id, techHelperId],
    );
    const techAToken = (await createUserSession({ userId: techAUserId, userAgent: "test-tech-a", ipAddress: "127.0.0.1" })).rawToken;
    const techHelperToken = (await createUserSession({ userId: techHelperUserId, userAgent: "test-tech-helper", ipAddress: "127.0.0.1" })).rawToken;

    // Restricted role lacking action.jobs.delete and action.jobs.create_edit
    const restrictedRoleId = randomUUID();
    const restrictedUserId = randomUUID();
    await run(
      `INSERT INTO roles (id, name, description, is_system)
       VALUES (?, 'ReadOnlyClerk', 'No delete/create perms', 0)`,
      [restrictedRoleId],
    );
    await run(
      `INSERT INTO role_permissions (role_id, permission_key, enabled)
       VALUES (?, 'tab.customers', 1), (?, 'tab.jobs', 1)`,
      [restrictedRoleId, restrictedRoleId],
    );
    await run(
      `INSERT INTO users (id, username, display_name, password_hash, role_id, is_active)
       VALUES (?, 'clerk_ro', 'Read Only Clerk', 'hash', ?, 1)`,
      [restrictedUserId, restrictedRoleId],
    );
    const restrictedToken = (await createUserSession({ userId: restrictedUserId, userAgent: "test-ro", ipAddress: "127.0.0.1" })).rawToken;

    // ── Seed customers & jobs ──
    const custId = randomUUID();
    await run(
      `INSERT INTO customers (id, name, phone, email, address) VALUES (?, 'Acme Cooling', '412-555-0199', 'acme@test.local', '100 Main St')`,
      [custId],
    );
    const jobTechA = randomUUID();
    const jobTechB = randomUUID();
    const jobHelper = randomUUID();
    const jobUnassigned = randomUUID();

    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, status, scheduled_date, address, warranty_claim_number)
       VALUES (?, 'JOB-ALPHA-1', ?, ?, 'scheduled', '2026-05-01', '100 Main St', 'WRN-ALPHA-1')`,
      [jobTechA, custId, techAId],
    );
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, status, scheduled_date, address, warranty_claim_number)
       VALUES (?, 'JOB-BRAVO-1', ?, ?, 'scheduled', '2026-05-01', '200 Oak Ave', 'WRN-BRAVO-1')`,
      [jobTechB, custId, techBId],
    );
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, status, scheduled_date, address, warranty_claim_number)
       VALUES (?, 'JOB-HELPER-1', ?, ?, 'scheduled', '2026-05-01', '300 Pine Rd', 'WRN-HELPER-1')`,
      [jobHelper, custId, techBId],
    );
    await run(
      `INSERT INTO job_technicians (job_id, technician_id, role) VALUES (?, ?, 'helper')`,
      [jobHelper, techHelperId],
    );
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, status, scheduled_date, address)
       VALUES (?, 'JOB-UNASSIGNED-1', ?, NULL, 'scheduled', '2026-05-01', '400 Elm St')`,
      [jobUnassigned, custId],
    );

    // ════════════════════════════════════════════════════════════════════
    // 1. P0-2: GET /api/comms/inbox, /api/comms/summary & /api/jobs/:id/messages
    // ════════════════════════════════════════════════════════════════════
    await run(
      `INSERT INTO job_messages (id, job_id, audience, sender_type, sender_name, body, created_at)
       VALUES (?, ?, 'internal', 'staff', 'Admin', 'Alpha note', '2026-05-02T10:00:00Z')`,
      [randomUUID(), jobTechA],
    );
    await run(
      `INSERT INTO job_messages (id, job_id, audience, sender_type, sender_name, body, created_at)
       VALUES (?, ?, 'internal', 'staff', 'Admin', 'Bravo secret note', '2026-05-02T10:05:00Z')`,
      [randomUUID(), jobTechB],
    );
    await run(
      `INSERT INTO job_messages (id, job_id, audience, sender_type, sender_name, body, created_at)
       VALUES (?, ?, 'internal', 'staff', 'Admin', 'Helper coordination note', '2026-05-02T10:10:00Z')`,
      [randomUUID(), jobHelper],
    );
    await run(
      `INSERT INTO job_messages (id, job_id, audience, sender_type, sender_name, body, created_at)
       VALUES (?, ?, 'internal', 'staff', 'Admin', 'Unassigned dispatch note', '2026-05-02T10:15:00Z')`,
      [randomUUID(), jobUnassigned],
    );

    // Tech Alpha only sees jobTechA (never jobTechB, jobHelper, or unassigned)
    const inboxAlpha = await reqJson("GET", "/api/comms/inbox", undefined, techAToken);
    assert.equal(inboxAlpha.status, 200);
    const alphaThreadIds = inboxAlpha.data.threads.map((t) => t.job_id);
    assert.deepEqual(alphaThreadIds, [jobTechA], "Lead tech should only see own assigned job threads");

    const summaryAlpha = await reqJson("GET", "/api/comms/summary", undefined, techAToken);
    assert.equal(summaryAlpha.status, 200);
    assert.deepEqual(Object.keys(summaryAlpha.data.by_job), [jobTechA], "Comms summary must be field-scoped");

    // Tech Helper sees jobHelper via job_technicians, and NOT jobTechA / jobTechB / unassigned
    const inboxHelper = await reqJson("GET", "/api/comms/inbox", undefined, techHelperToken);
    assert.equal(inboxHelper.status, 200);
    assert.deepEqual(
      inboxHelper.data.threads.map((t) => t.job_id),
      [jobHelper],
      "Helper tech should see assisted job threads via job_technicians",
    );

    // Direct job thread endpoints enforce field scoping
    const bravoGetAsAlpha = await reqJson("GET", `/api/jobs/${jobTechB}/messages`, undefined, techAToken);
    assert.equal(bravoGetAsAlpha.status, 403, "Field tech cannot read another tech's job thread");
    const bravoPostAsAlpha = await reqJson(
      "POST",
      `/api/jobs/${jobTechB}/messages`,
      { audience: "internal", body: "Unauthorized probe" },
      techAToken,
    );
    assert.equal(bravoPostAsAlpha.status, 403, "Field tech cannot post to another tech's job thread");
    const helperGetOwn = await reqJson("GET", `/api/jobs/${jobHelper}/messages`, undefined, techHelperToken);
    assert.equal(helperGetOwn.status, 200, "Helper tech can read assisted job thread");

    // Seed 105 newer job threads so an old thread sits beyond LIMIT 100
    const oldTargetJobId = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, status, scheduled_date, address)
       VALUES (?, 'JOB-OLD-999', ?, ?, 'completed', '2025-01-01', '999 Archive Ln')`,
      [oldTargetJobId, custId, techAId],
    );
    await run(
      `INSERT INTO job_messages (id, job_id, audience, sender_type, sender_name, body, created_at)
       VALUES (?, ?, 'internal', 'staff', 'Admin', 'Needs flux_capacitor_100% replacement', '2025-01-01T08:00:00Z')`,
      [randomUUID(), oldTargetJobId],
    );
    for (let i = 0; i < 105; i += 1) {
      const fillerJobId = randomUUID();
      await run(
        `INSERT INTO jobs (id, identifier, customer_id, technician_id, status, scheduled_date, address)
         VALUES (?, ?, ?, ?, 'scheduled', '2026-06-01', '500 Fill St')`,
        [fillerJobId, `JOB-FILL-${i}`, custId, techBId],
      );
      await run(
        `INSERT INTO job_messages (id, job_id, audience, sender_type, sender_name, body, created_at)
         VALUES (?, ?, 'internal', 'staff', 'Admin', ?, ?)`,
        [randomUUID(), fillerJobId, `Filler message ${i}`, `2026-06-01T12:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`],
      );
    }

    // Search for old thread beyond row 100 including literal '%' and '_' characters
    const inboxSearchBeyond100 = await reqJson(
      "GET",
      `/api/comms/inbox?search=${encodeURIComponent("flux_capacitor_100%")}`,
      undefined,
      adminToken,
    );
    assert.equal(inboxSearchBeyond100.status, 200);
    assert.equal(
      inboxSearchBeyond100.data.threads.some((t) => t.job_id === oldTargetJobId),
      true,
      "Pre-limit SQL search must find threads older than the 100 most recent",
    );

    // Ensure literal '%' wildcard is escaped and does not return all 100 threads
    const inboxPercentOnly = await reqJson(
      "GET",
      `/api/comms/inbox?search=${encodeURIComponent("%")}`,
      undefined,
      adminToken,
    );
    assert.equal(inboxPercentOnly.status, 200);
    assert.deepEqual(
      inboxPercentOnly.data.threads.map((t) => t.job_id),
      [oldTargetJobId],
      "LIKE ESCAPE '\\' must treat '%' as a literal character",
    );

    // ════════════════════════════════════════════════════════════════════
    // 2. P0-3: GET /api/quotes & GET /api/quotes/{id} & quote mutations
    // ════════════════════════════════════════════════════════════════════
    const quoteStandaloneId = randomUUID();
    const quoteAlphaId = randomUUID();
    const quoteBravoId = randomUUID();
    const quoteHelperId = randomUUID();

    await run(
      `INSERT INTO quotes (id, identifier, customer_id, job_id, title, status, created_at)
       VALUES (?, 'QT-STAND-1', ?, NULL, 'Standalone Office Bid', 'draft', '2026-05-03T10:00:00Z')`,
      [quoteStandaloneId, custId],
    );
    await run(
      `INSERT INTO quotes (id, identifier, customer_id, job_id, title, status, created_at)
       VALUES (?, 'QT-ALPHA-1', ?, ?, 'Alpha Compressor Quote', 'draft', '2026-05-03T10:05:00Z')`,
      [quoteAlphaId, custId, jobTechA],
    );
    await run(
      `INSERT INTO quotes (id, identifier, customer_id, job_id, title, status, created_at)
       VALUES (?, 'QT-BRAVO-1', ?, ?, 'Bravo Coil Quote', 'draft', '2026-05-03T10:10:00Z')`,
      [quoteBravoId, custId, jobTechB],
    );
    await run(
      `INSERT INTO quotes (id, identifier, customer_id, job_id, title, status, created_at)
       VALUES (?, 'QT-HELPER-1', ?, ?, 'Helper Condenser Quote', 'draft', '2026-05-03T10:15:00Z')`,
      [quoteHelperId, custId, jobHelper],
    );

    // Field-scoped Tech Alpha sees ONLY quoteAlphaId (standalone & Bravo & Helper blocked)
    const quotesAlpha = await reqJson("GET", "/api/quotes", undefined, techAToken);
    assert.equal(quotesAlpha.status, 200);
    assert.deepEqual(
      quotesAlpha.data.quotes.map((q) => q.id),
      [quoteAlphaId],
      "Field-scoped tech must not see standalone (job_id IS NULL) or other techs' quotes",
    );

    // Helper tech sees quoteHelperId via job_technicians (standalone blocked)
    const quotesHelper = await reqJson("GET", "/api/quotes", undefined, techHelperToken);
    assert.equal(quotesHelper.status, 200);
    assert.deepEqual(
      quotesHelper.data.quotes.map((q) => q.id),
      [quoteHelperId],
      "Helper tech must see assisted job quotes and not standalone quotes",
    );

    // Direct detail & mutation endpoints reject standalone and other tech quotes with 403
    assert.equal((await reqJson("GET", `/api/quotes/${quoteStandaloneId}`, undefined, techAToken)).status, 403);
    assert.equal((await reqJson("GET", `/api/quotes/${quoteBravoId}`, undefined, techAToken)).status, 403);
    assert.equal(
      (await reqJson("PUT", `/api/quotes/${quoteStandaloneId}`, { title: "Tampered" }, techAToken)).status,
      403,
    );
    assert.equal((await reqJson("POST", `/api/quotes/${quoteStandaloneId}/send`, {}, techAToken)).status, 403);
    assert.equal((await reqJson("DELETE", `/api/quotes/${quoteStandaloneId}`, undefined, techAToken)).status, 403);
    assert.equal((await reqJson("GET", `/api/quotes/${quoteHelperId}`, undefined, techHelperToken)).status, 200);

    // Pre-limit search on GET /api/quotes beyond 100 rows + ESCAPE '\'
    const oldQuoteId = randomUUID();
    await run(
      `INSERT INTO quotes (id, identifier, customer_id, job_id, title, status, created_at)
       VALUES (?, 'QT-OLD-100', ?, ?, 'Archive 50%_Discount Estimate', 'sent', '2024-01-01T00:00:00Z')`,
      [oldQuoteId, custId, jobTechA],
    );
    for (let i = 0; i < 105; i += 1) {
      await run(
        `INSERT INTO quotes (id, identifier, customer_id, job_id, title, status, created_at)
         VALUES (?, ?, ?, NULL, ?, 'draft', ?)`,
        [
          randomUUID(),
          `QT-FILL-${i}`,
          custId,
          `Filler quote ${i}`,
          `2026-07-01T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        ],
      );
    }

    const adminQuoteSearch = await reqJson(
      "GET",
      `/api/quotes?search=${encodeURIComponent("50%_Discount")}`,
      undefined,
      adminToken,
    );
    assert.equal(adminQuoteSearch.status, 200);
    assert.deepEqual(
      adminQuoteSearch.data.quotes.map((q) => q.id),
      [oldQuoteId],
      "GET /api/quotes?search=... must filter in SQL before LIMIT 100 and escape LIKE wildcards",
    );

    // ════════════════════════════════════════════════════════════════════
    // 3. P0-1 & P0-5: DELETE /api/customers/{id} & DELETE /api/recurring/{id} RBAC
    // ════════════════════════════════════════════════════════════════════
    const deletableCustId = randomUUID();
    await run(
      `INSERT INTO customers (id, name, phone, email) VALUES (?, 'Temp Customer', '555-0199', 'temp@test.local')`,
      [deletableCustId],
    );
    const schedId = randomUUID();
    await run(
      `INSERT INTO recurring_schedules (id, customer_id, title, interval, next_due_date, lead_days, duration, price, active)
       VALUES (?, ?, 'Quarterly PM', 'quarterly', '2026-08-01', 14, 60, 189, 1)`,
      [schedId, deletableCustId],
    );

    // Restricted clerk cannot delete customer or recurring schedule
    assert.equal(
      (await reqJson("DELETE", `/api/customers/${deletableCustId}`, undefined, restrictedToken)).status,
      403,
      "Restricted role lacking action.jobs.delete must get 403 on DELETE /api/customers/:id",
    );
    assert.equal(
      (await reqJson("DELETE", `/api/recurring/${schedId}`, undefined, restrictedToken)).status,
      403,
      "Restricted role lacking action.jobs.delete/create_edit must get 403 on DELETE /api/recurring/:id",
    );

    // Technician (has action.jobs.create_edit, lacks action.jobs.delete) cannot delete customer
    assert.equal(
      (await reqJson("DELETE", `/api/customers/${deletableCustId}`, undefined, techAToken)).status,
      403,
      "Technician lacking action.jobs.delete must get 403 on DELETE /api/customers/:id",
    );

    // Admin can delete recurring schedule and customer
    assert.equal((await reqJson("DELETE", `/api/recurring/${schedId}`, undefined, adminToken)).status, 200);
    assert.equal((await reqJson("DELETE", `/api/customers/${deletableCustId}`, undefined, adminToken)).status, 200);

    // ════════════════════════════════════════════════════════════════════
    // 4. Add-on: GET /api/customers (+ /all, /{id}, sub-routes) & GET /api/invoices (+ /{id})
    // ════════════════════════════════════════════════════════════════════
    const custBravoOnlyId = randomUUID();
    const custHelperOnlyId = randomUUID();
    await run(
      `INSERT INTO customers (id, name, phone, email) VALUES (?, 'Bravo Exclusive Co', '555-0201', 'bravo-only@test.local')`,
      [custBravoOnlyId],
    );
    await run(
      `INSERT INTO customers (id, name, phone, email) VALUES (?, 'Helper Shared Co', '555-0202', 'helper-only@test.local')`,
      [custHelperOnlyId],
    );

    const jobBravoOnly = randomUUID();
    const jobHelperOnlyAssisted = randomUUID();
    const jobHelperOnlyOther = randomUUID();
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, status, scheduled_date, address)
       VALUES (?, 'JOB-BRAVO-ONLY', ?, ?, 'scheduled', '2026-05-05', '700 Bravo St')`,
      [jobBravoOnly, custBravoOnlyId, techBId],
    );
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, status, scheduled_date, address)
       VALUES (?, 'JOB-HELPER-ASSIST', ?, ?, 'scheduled', '2026-05-06', '800 Helper St')`,
      [jobHelperOnlyAssisted, custHelperOnlyId, techBId],
    );
    await run(
      `INSERT INTO job_technicians (job_id, technician_id, role) VALUES (?, ?, 'helper')`,
      [jobHelperOnlyAssisted, techHelperId],
    );
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, technician_id, status, scheduled_date, address)
       VALUES (?, 'JOB-HELPER-OTHER', ?, ?, 'scheduled', '2026-05-07', '800 Helper St')`,
      [jobHelperOnlyOther, custHelperOnlyId, techBId],
    );

    // Unauthenticated GET /api/customers must return 401
    const unauthCustomers = await reqJson("GET", "/api/customers");
    assert.equal(unauthCustomers.status, 401, "Unauthenticated GET /api/customers must return 401");

    // Tech Alpha sees only custId with job_count scoped to Tech Alpha's 2 jobs (jobTechA + oldTargetJobId)
    const custListAlpha = await reqJson("GET", "/api/customers", undefined, techAToken);
    assert.equal(custListAlpha.status, 200);
    assert.deepEqual(
      custListAlpha.data.customers.map((c) => c.id),
      [custId],
      "Field-scoped lead tech must see only assigned customers",
    );
    assert.equal(custListAlpha.data.total, 1);
    assert.equal(
      custListAlpha.data.customers[0].job_count,
      2,
      "GET /api/customers job_count must be scoped to the tech's own assigned jobs",
    );

    // Tech Helper sees custId (job_count=1) and custHelperOnlyId (job_count=1, not 2), never custBravoOnlyId
    const custListHelper = await reqJson("GET", "/api/customers", undefined, techHelperToken);
    assert.equal(custListHelper.status, 200);
    const helperCustMap = new Map(custListHelper.data.customers.map((c) => [c.id, c.job_count]));
    assert.equal(helperCustMap.size, 2);
    assert.equal(helperCustMap.get(custId), 1);
    assert.equal(helperCustMap.get(custHelperOnlyId), 1, "Helper tech job_count must exclude unassisted jobs on shared customer");
    assert.equal(helperCustMap.has(custBravoOnlyId), false);

    // GET /api/customers/all & detail + sub-routes enforce the same field scoping
    const custAllAlpha = await reqJson("GET", "/api/customers/all", undefined, techAToken);
    assert.equal(custAllAlpha.status, 200);
    assert.deepEqual(custAllAlpha.data.customers.map((c) => c.id), [custId]);

    assert.equal((await reqJson("GET", `/api/customers/${custBravoOnlyId}`, undefined, techAToken)).status, 403);
    assert.equal((await reqJson("GET", `/api/customers/${custBravoOnlyId}/credits`, undefined, techAToken)).status, 403);
    assert.equal((await reqJson("GET", `/api/customers/${custBravoOnlyId}/sites`, undefined, techAToken)).status, 403);
    assert.equal((await reqJson("GET", `/api/customers/${custBravoOnlyId}/assets`, undefined, techAToken)).status, 403);

    const custDetailAlpha = await reqJson("GET", `/api/customers/${custId}`, undefined, techAToken);
    assert.equal(custDetailAlpha.status, 200);
    assert.equal(
      custDetailAlpha.data.jobs.length,
      2,
      "GET /api/customers/:id must only return the field-scoped tech's own jobs on a shared customer",
    );
    assert.equal(
      custDetailAlpha.data.jobs.every((j) => j.id === jobTechA || j.id === oldTargetJobId),
      true,
    );

    // Invoices: lead + helper tech access, standalone and other-tech blocked on both list and detail
    const invAlphaId = randomUUID();
    const invBravoId = randomUUID();
    const invHelperId = randomUUID();
    const invStandaloneId = randomUUID();
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total)
       VALUES (?, 'INV-ALPHA-1', ?, ?, 'sent', 100, 0, 0, 100)`,
      [invAlphaId, custId, jobTechA],
    );
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total)
       VALUES (?, 'INV-BRAVO-1', ?, ?, 'sent', 200, 0, 0, 200)`,
      [invBravoId, custBravoOnlyId, jobBravoOnly],
    );
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total)
       VALUES (?, 'INV-HELPER-1', ?, ?, 'sent', 300, 0, 0, 300)`,
      [invHelperId, custHelperOnlyId, jobHelperOnlyAssisted],
    );
    await run(
      `INSERT INTO invoices (id, identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total)
       VALUES (?, 'INV-STAND-1', ?, NULL, 'sent', 400, 0, 0, 400)`,
      [invStandaloneId, custId],
    );

    const invListAlpha = await reqJson("GET", "/api/invoices", undefined, techAToken);
    assert.equal(invListAlpha.status, 200);
    assert.deepEqual(invListAlpha.data.invoices.map((i) => i.id), [invAlphaId]);

    const invListHelper = await reqJson("GET", "/api/invoices", undefined, techHelperToken);
    assert.equal(invListHelper.status, 200);
    assert.deepEqual(
      invListHelper.data.invoices.map((i) => i.id),
      [invHelperId],
      "GET /api/invoices must include invoices for helper-assigned jobs via job_technicians",
    );

    // Direct GET /api/invoices/:id matches list scoping
    assert.equal((await reqJson("GET", `/api/invoices/${invAlphaId}`, undefined, techAToken)).status, 200);
    assert.equal((await reqJson("GET", `/api/invoices/${invBravoId}`, undefined, techAToken)).status, 403);
    assert.equal((await reqJson("GET", `/api/invoices/${invStandaloneId}`, undefined, techAToken)).status, 403);
    assert.equal((await reqJson("GET", `/api/invoices/${invHelperId}`, undefined, techHelperToken)).status, 200);
    assert.equal((await reqJson("GET", `/api/invoices/${invBravoId}`, undefined, techHelperToken)).status, 403);
    assert.equal((await reqJson("GET", `/api/invoices/${invStandaloneId}`, undefined, techHelperToken)).status, 403);
  } finally {
    closeLocalDatabase();
    if (prev.db === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prev.db;
    if (prev.uploads === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = prev.uploads;
    if (prev.key === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = prev.key;
    if (prev.pw === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prev.pw;
    if (prev.pin === undefined) delete process.env.ADMIN_PIN;
    else process.env.ADMIN_PIN = prev.pin;
  }
});
