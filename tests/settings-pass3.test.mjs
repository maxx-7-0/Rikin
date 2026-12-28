import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function loginWith(app, identifier, password, extraHeaders = {}) {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "Rikin",
      ...extraHeaders,
    },
    body: JSON.stringify({ username: identifier, password }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, `Expected login 200 for ${identifier}, got ${res.status}: ${JSON.stringify(body)}`);
  return body.token;
}

async function unlockAdminPin(app, token, pin) {
  const res = await app.request("/api/auth/verify-admin-pin", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "X-Requested-With": "Rikin",
    },
    body: JSON.stringify({ pin }),
  });
  assert.equal(res.status, 200, `Expected admin PIN verify 200, got ${res.status}`);
}

test("Pass 3 unit checks: PII redaction, RBAC Admin-only defaults, and permission group coverage", async () => {
  const { redactPiiText } = await import("../src/server/lib/ai-provider.ts");
  const {
    SYSTEM_ROLE_SEEDS,
    PERMISSION_UI_GROUPS,
    VISIBLE_PERMISSIONS_CATALOG,
  } = await import("../src/shared/permissions.ts");

  // 1. PII redaction strips SSNs and payment card numbers while preserving normal invoice totals & dates
  const sample =
    "Customer John Doe SSN 123-45-6789 paid with card 4111-1111-1111-1111 on 2026-04-15 for $450.00 (Model XR15-036).";
  const redacted = redactPiiText(sample);
  assert.ok(!redacted.includes("123-45-6789"), "SSN must be redacted");
  assert.ok(!redacted.includes("4111-1111-1111-1111"), "Card number must be redacted");
  assert.ok(redacted.includes("[REDACTED-SSN]"), "SSN replacement token expected");
  assert.ok(redacted.includes("[REDACTED-CARD]"), "Card replacement token expected");
  assert.ok(redacted.includes("$450.00"), "Invoice amount must remain intact");
  assert.ok(redacted.includes("2026-04-15"), "Date must remain intact");

  // 2. All 4 decoupled RBAC permissions default ON for Admin ONLY (OFF for Dispatcher, Technician, Warehouse)
  const roleByName = Object.fromEntries(SYSTEM_ROLE_SEEDS.map((r) => [r.name, r.permissions]));
  const decoupledKeys = [
    "action.payments.void_refund",
    "action.jobs.delete",
    "action.timesheets.approve_pay",
    "action.accounting.executive_kpis",
  ];
  for (const key of decoupledKeys) {
    assert.equal(roleByName.Admin[key], true, `Admin should default ON for ${key}`);
    assert.equal(Boolean(roleByName.Dispatcher[key]), false, `Dispatcher should default OFF for ${key}`);
    assert.equal(Boolean(roleByName.Technician[key]), false, `Technician should default OFF for ${key}`);
    assert.equal(Boolean(roleByName.Warehouse[key]), false, `Warehouse should default OFF for ${key}`);
  }

  // 3. Every visible permission remains covered cleanly across the 5 UI groups with no duplicates
  assert.equal(PERMISSION_UI_GROUPS.length, 5);
  const groupedKeys = PERMISSION_UI_GROUPS.flatMap((g) => [...g.keys]);
  const visibleKeys = VISIBLE_PERMISSIONS_CATALOG.map((p) => p.key);
  assert.equal(new Set(groupedKeys).size, groupedKeys.length);
  assert.equal(groupedKeys.length, visibleKeys.length);
  for (const key of decoupledKeys) {
    assert.ok(groupedKeys.includes(key), `Expected ${key} in PERMISSION_UI_GROUPS`);
  }
});

test("Pass 3 end-to-end: all 9 Settings trade-shop controls, RBAC enforcement, and audit metadata", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-settings-pass3-"));
  const prevEnv = {
    DATABASE_PATH: process.env.DATABASE_PATH,
    UPLOADS_DIR: process.env.UPLOADS_DIR,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    ADMIN_PIN: process.env.ADMIN_PIN,
    MANAGED_SMTP_HOST: process.env.MANAGED_SMTP_HOST,
    MANAGED_SMS_WEBHOOK_URL: process.env.MANAGED_SMS_WEBHOOK_URL,
  };
  process.env.DATABASE_PATH = join(dir, "test.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.ADMIN_PASSWORD = "AdminInitPassword123!";
  process.env.ADMIN_PIN = "1234";
  delete process.env.MANAGED_SMTP_HOST;
  delete process.env.MANAGED_SMS_WEBHOOK_URL;

  const { closeLocalDatabase, run } = await import("../src/server/db.ts");
  const { resetRuntimeConfigCacheForTests } = await import("../src/server/config.ts");
  const { resetFirstBootProvisionStateForTests, ensureFirstBootProvisioning } = await import(
    "../src/server/lib/first-boot-provision.ts"
  );
  const { loadServiceReportBundle } = await import("../src/server/lib/service-report-pdf.ts");

  closeLocalDatabase();
  resetRuntimeConfigCacheForTests();
  resetFirstBootProvisionStateForTests();
  await ensureFirstBootProvisioning();

  const { default: app } = await import("../src/server/index.ts");

  try {
    const adminToken = await loginWith(app, "admin", "AdminInitPassword123!", {
      "X-Forwarded-For": "203.0.113.42",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/125.0.0.0",
    });
    await unlockAdminPin(app, adminToken, "1234");
    const adminHeaders = {
      Authorization: `Bearer ${adminToken}`,
      "Content-Type": "application/json",
      "X-Requested-With": "Rikin",
      "X-Forwarded-For": "203.0.113.42",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/125.0.0.0",
    };

    // ── 1. Company & Branding legal/dispatch metadata + 2. Billing numbering/tax/terms + 8. Field App policies ──
    const wsPut = await app.request("/api/settings/workspace", {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        company_name: "Summit Mechanical HVAC",
        company_address: "420 Industrial Pkwy, Denver, CO 80202",
        company_timezone: "America/Denver",
        company_business_hours: "Mon–Fri 7:00 AM – 6:00 PM",
        company_license_number: "CO-HVAC-88421",
        company_epa_number: "EPA-608-99104",
        job_prefix: "WO",
        invoice_prefix: "INV",
        quote_prefix: "EST",
        job_next_number: 2500,
        invoice_next_number: 5100,
        quote_next_number: 3200,
        tax_parts_default: true,
        tax_labor_default: false,
        terms_estimate_authorization: "Estimate valid for 30 days.",
        terms_diagnostic_fee: "Diagnostic fee credited toward approved repair.",
        terms_invoice_warranty: "All work warranted 1 year per local mechanical code.",
        field_photo_compression_enabled: false,
        field_gps_tracking_mode: "en_route_only",
      }),
    });
    assert.equal(wsPut.status, 200, `Workspace PUT failed: ${await wsPut.clone().text()}`);
    const wsBody = await wsPut.json();
    assert.equal(wsBody.company_address, "420 Industrial Pkwy, Denver, CO 80202");
    assert.equal(wsBody.company_license_number, "CO-HVAC-88421");
    assert.equal(wsBody.company_epa_number, "EPA-608-99104");
    assert.equal(wsBody.job_next_number, 2500);
    assert.equal(wsBody.invoice_next_number, 5100);
    assert.equal(wsBody.quote_next_number, 3200);
    assert.equal(wsBody.tax_parts_default, true);
    assert.equal(wsBody.tax_labor_default, false);
    assert.equal(wsBody.terms_estimate_authorization, "Estimate valid for 30 days.");
    assert.equal(wsBody.terms_diagnostic_fee, "Diagnostic fee credited toward approved repair.");
    assert.equal(wsBody.terms_invoice_warranty, "All work warranted 1 year per local mechanical code.");
    assert.equal(wsBody.field_photo_compression_enabled, false);
    assert.equal(wsBody.field_gps_tracking_mode, "en_route_only");

    // Public app-version endpoint reflects Field App photo & GPS policies
    const pubAppRes = await app.request("/api/public/app-version");
    assert.equal(pubAppRes.status, 200);
    const pubAppBody = await pubAppRes.json();
    assert.equal(pubAppBody.fieldPhotoCompressionEnabled, false);
    assert.equal(pubAppBody.fieldGpsTrackingMode, "en_route_only");

    // Forward-only Starting Sequence Numbers: moving backward below existing floor must be rejected with 400
    const backwardSeqRes = await app.request("/api/settings/workspace", {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ job_next_number: 100 }),
    });
    assert.equal(backwardSeqRes.status, 400, "Lowering job_next_number below current floor must fail with 400");

    // Create a customer and job to verify job_next_number=2500 is issued
    const custCreateRes = await app.request("/api/customers", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "Alpine Coffee Roasters",
        phone: "303-555-0199",
        email: "ops@alpinecoffee.test",
        address: "100 Blake St, Denver, CO",
      }),
    });
    assert.equal(custCreateRes.status, 201);
    const customer = await custCreateRes.json();

    // ── 7. Custom Field `show_on_portal_pdf` toggle (default OFF vs ON) ──
    const cfPublicRes = await app.request("/api/admin/fields/custom", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        entity_type: "job",
        field_key: "cf_permit_number",
        display_label: "City Permit #",
        field_type: "text",
        show_on_portal_pdf: true,
      }),
    });
    assert.equal(cfPublicRes.status, 201, `Create public custom field failed: ${await cfPublicRes.clone().text()}`);
    const cfPublicBody = await cfPublicRes.json();
    assert.equal(cfPublicBody.field.show_on_portal_pdf, true);

    const cfInternalRes = await app.request("/api/admin/fields/custom", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        entity_type: "job",
        field_key: "cf_internal_gate_pin",
        display_label: "Internal Alarm Code",
        field_type: "text",
      }),
    });
    assert.equal(cfInternalRes.status, 201);
    const cfInternalBody = await cfInternalRes.json();
    assert.equal(cfInternalBody.field.show_on_portal_pdf, false, "show_on_portal_pdf must default to false");

    const jobCreateRes = await app.request("/api/jobs", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        customer_id: customer.id,
        notes: "Rooftop RTU Cooling Inspection",
        status: "scheduled",
        scheduled_date: "2026-05-01",
        custom_fields: {
          cf_permit_number: "DEN-2026-771",
          cf_internal_gate_pin: "SECRET-9944",
        },
      }),
    });
    assert.equal(jobCreateRes.status, 201, `Create job failed: ${await jobCreateRes.clone().text()}`);
    const job = await jobCreateRes.json();
    assert.equal(job.identifier, "WO-2500", "First job after advancing sequence should use WO-2500");

    // Verify Service Report bundle includes company legal metadata, warranty terms, and ONLY show_on_portal_pdf=true custom fields
    const bundle = await loadServiceReportBundle(job.id);
    assert.ok(bundle, "Service report bundle should load");
    assert.equal(bundle.workspace.company_address, "420 Industrial Pkwy, Denver, CO 80202");
    assert.equal(bundle.workspace.company_license_number, "CO-HVAC-88421");
    assert.equal(bundle.workspace.company_epa_number, "EPA-608-99104");
    assert.equal(
      bundle.workspace.terms_invoice_warranty,
      "All work warranted 1 year per local mechanical code.",
    );
    assert.deepEqual(
      bundle.customFields.map((f) => [f.label, f.value]),
      [["City Permit #", "DEN-2026-771"]],
      "Only show_on_portal_pdf=true custom fields should appear in Service Report PDF bundle",
    );

    // ── 2b. Multi-Zone Tax Rates CRUD ──
    const taxCreateRes = await app.request("/api/settings/tax-zones", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "Denver City Tax",
        rate_percent: 8.81,
        is_default: true,
      }),
    });
    assert.equal(taxCreateRes.status, 201, `Create tax zone failed: ${await taxCreateRes.clone().text()}`);
    const taxCreated = await taxCreateRes.json();
    const createdZone = (taxCreated.tax_zones || []).find((z) => z.id === taxCreated.id);
    assert.ok(createdZone, "Created tax zone should be present in tax_zones array");
    assert.equal(createdZone.name, "Denver City Tax");
    assert.equal(createdZone.rate_percent, 8.81);

    const taxListRes = await app.request("/api/settings/tax-zones", { headers: adminHeaders });
    assert.equal(taxListRes.status, 200);
    const taxListBody = await taxListRes.json();
    assert.ok((taxListBody.tax_zones || []).some((z) => z.id === createdZone.id));

    // ── 3. Bigcapital Chart of Accounts mapping persistence ──
    const acctPutRes = await app.request("/api/settings/accounting", {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: false,
        bigcapital_url: "",
        auto_sync_invoices: true,
        auto_sync_customers: true,
        auto_sync_bills: true,
        account_mappings: {
          parts_revenue: { id: "4001", name: "Parts Sales" },
          labor_revenue: { id: "4002", name: "Service Labor" },
          diagnostic_fees: { id: "4003", name: "Diagnostic Fees" },
          sales_tax_liability: { id: "2100", name: "Sales Tax Payable" },
          clearing_stripe: { id: "1010", name: "Stripe Clearing" },
          clearing_cash: { id: "1020", name: "Cash on Hand" },
          clearing_check: { id: "1030", name: "Undeposited Checks" },
        },
      }),
    });
    assert.equal(acctPutRes.status, 200, `Accounting PUT failed: ${await acctPutRes.clone().text()}`);
    const acctGetRes = await app.request("/api/settings/accounting", { headers: adminHeaders });
    assert.equal(acctGetRes.status, 200);
    const acctGetBody = await acctGetRes.json();
    assert.equal(acctGetBody.account_mappings.parts_revenue.id, "4001");
    assert.equal(acctGetBody.account_mappings.labor_revenue.id, "4002");
    assert.equal(acctGetBody.account_mappings.sales_tax_liability.id, "2100");
    assert.equal(acctGetBody.account_mappings.clearing_stripe.id, "1010");

    // ── 4. Channels (Email & SMS): Managed vs Custom modes with unset-relay diagnostic notice ──
    const commsPutRes = await app.request("/api/settings/comms", {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        email_delivery_mode: "managed",
        managed_email_reply_to: "dispatch@alpinecoffee.test",
        sms_delivery_mode: "managed",
      }),
    });
    assert.equal(commsPutRes.status, 200, `Comms PUT failed: ${await commsPutRes.clone().text()}`);
    const commsGetRes = await app.request("/api/settings/comms", { headers: adminHeaders });
    assert.equal(commsGetRes.status, 200);
    const commsBody = await commsGetRes.json();
    assert.equal(commsBody.delivery_modes.email_delivery_mode, "managed");
    assert.equal(commsBody.delivery_modes.sms_delivery_mode, "managed");
    assert.equal(commsBody.delivery_modes.managed_email_reply_to, "dispatch@alpinecoffee.test");
    assert.equal(commsBody.delivery_modes.managed_email_relay_configured, false);
    assert.equal(commsBody.delivery_modes.managed_sms_relay_configured, false);

    // Sending test email in managed mode without env relay returns clear diagnostic notice (no silent fallback)
    const managedEmailTestRes = await app.request("/api/settings/comms/test-email", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ to: "test@alpinecoffee.test" }),
    });
    assert.equal(managedEmailTestRes.status, 400);
    const managedEmailTestBody = await managedEmailTestRes.json();
    assert.match(
      managedEmailTestBody.errorMessage || managedEmailTestBody.error || managedEmailTestBody.message || "",
      /Managed Email|MANAGED_SMTP/i,
    );

    // ── 5. AI Document Intake: Managed Gateway mode + PII redaction default ON + write-only key ──
    const aiPutRes = await app.request("/api/settings/ai", {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        routing_mode: "managed_gateway",
        managed_gateway_url: "https://gateway.example.com/v1",
        managed_virtual_api_key: "vk-secret-managed-key-12345",
        managed_monthly_budget_usd: 150,
        pii_redaction_enabled: true,
        enabled: true,
      }),
    });
    assert.equal(aiPutRes.status, 200, `AI settings PUT failed: ${await aiPutRes.clone().text()}`);
    const aiGetRes = await app.request("/api/settings/ai", { headers: adminHeaders });
    assert.equal(aiGetRes.status, 200);
    const aiBody = await aiGetRes.json();
    assert.equal(aiBody.routing_mode, "managed_gateway");
    assert.equal(aiBody.managed_gateway_url, "https://gateway.example.com/v1");
    assert.equal(aiBody.has_managed_virtual_api_key, true);
    assert.equal(
      "managed_virtual_api_key" in aiBody,
      false,
      "Write-only gateway virtual key must never be returned in plaintext",
    );
    assert.equal(aiBody.pii_redaction_enabled, true);

    // ── 6. Industry Preset Packs: list + strictly append-only apply ──
    const presetsRes = await app.request("/api/settings/industry-presets", { headers: adminHeaders });
    assert.equal(presetsRes.status, 200);
    const presetsBody = await presetsRes.json();
    assert.ok(Array.isArray(presetsBody.presets) && presetsBody.presets.length >= 4);

    // Create a custom service type first to confirm preset application never deletes or overwrites it
    const customSvcRes = await app.request("/api/service-types", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Custom Walk-In Cooler Tune-Up", default_duration: 90 }),
    });
    assert.equal(customSvcRes.status, 201, `Create service type failed: ${await customSvcRes.clone().text()}`);
    const customSvc = await customSvcRes.json();

    const applyRes = await app.request("/api/settings/industry-presets/apply", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ pack_id: "residential_hvac" }),
    });
    assert.equal(applyRes.status, 200, `Apply HVAC preset failed: ${await applyRes.clone().text()}`);
    const applyBody = await applyRes.json();
    assert.ok(applyBody.appended.service_types > 0, "HVAC preset should add service types");

    // Re-applying same pack is idempotent & strictly append-only (0 duplicates added, existing custom preserved)
    const applyAgainRes = await app.request("/api/settings/industry-presets/apply", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ pack_id: "residential_hvac" }),
    });
    assert.equal(applyAgainRes.status, 200);
    const applyAgainBody = await applyAgainRes.json();
    assert.equal(applyAgainBody.appended.service_types, 0);

    const svcListRes = await app.request("/api/service-types", { headers: adminHeaders });
    const svcListBody = await svcListRes.json();
    const svcItems = Array.isArray(svcListBody) ? svcListBody : svcListBody.service_types || [];
    assert.ok(
      svcItems.some((s) => s.id === customSvc.id && s.name === "Custom Walk-In Cooler Tune-Up"),
      "Pre-existing service type must remain untouched after applying preset",
    );

    // ── 9. Decoupled RBAC enforcement, User Deactivation vs Hard Delete guard, and Audit Log IP/UA ──
    const rolesRes = await app.request("/api/admin/roles", { headers: adminHeaders });
    const rolesBody = await rolesRes.json();
    const dispatcherRole = (rolesBody.roles || []).find((r) => r.name.toLowerCase() === "dispatcher");
    assert.ok(dispatcherRole, "Dispatcher role should exist");

    const dispCreateRes = await app.request("/api/admin/users", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        username: "dispatch_jane",
        display_name: "Jane Dispatcher",
        email: "jane@alpinecoffee.test",
        role_id: dispatcherRole.id,
        password: "DispatchStrongPassword2026!",
      }),
    });
    assert.equal(dispCreateRes.status, 201, `Create dispatcher failed: ${await dispCreateRes.clone().text()}`);
    const dispUser = (await dispCreateRes.json()).user;

    const dispToken = await loginWith(app, "dispatch_jane", "DispatchStrongPassword2026!", {
      "X-Forwarded-For": "198.51.100.77",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/126.0",
    });
    const dispHeaders = {
      Authorization: `Bearer ${dispToken}`,
      "Content-Type": "application/json",
      "X-Requested-With": "Rikin",
    };

    // Dispatcher (without Admin-only permissions) must get 403 on all 4 decoupled sensitive endpoints:
    // (a) Delete job & delete customer -> action.jobs.delete
    const dispDelJobRes = await app.request(`/api/jobs/${job.id}`, {
      method: "DELETE",
      headers: dispHeaders,
    });
    assert.equal(dispDelJobRes.status, 403, "Dispatcher without action.jobs.delete must be blocked from deleting jobs");

    const dispDelCustRes = await app.request(`/api/customers/${customer.id}`, {
      method: "DELETE",
      headers: dispHeaders,
    });
    assert.equal(
      dispDelCustRes.status,
      403,
      "Dispatcher without action.jobs.delete must be blocked from deleting customers",
    );

    // (b) Approve timesheets -> action.timesheets.approve_pay
    const sampleTechId = "11111111-2222-4333-8444-555555555555";
    const dispApproveTsRes = await app.request("/api/timesheets/approve", {
      method: "POST",
      headers: dispHeaders,
      body: JSON.stringify({
        technician_id: sampleTechId,
        period_start: "2026-04-01",
        period_end: "2026-04-15",
        status: "approved",
        hourly_rate_cents: 4200,
      }),
    });
    assert.equal(
      dispApproveTsRes.status,
      403,
      "Dispatcher without action.timesheets.approve_pay must be blocked from approving timesheets",
    );

    // Admin succeeds on approving timesheets
    const adminApproveTsRes = await app.request("/api/timesheets/approve", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        technician_id: sampleTechId,
        period_start: "2026-04-01",
        period_end: "2026-04-15",
        status: "approved",
        hourly_rate_cents: 4200,
      }),
    });
    assert.equal(adminApproveTsRes.status, 200, "Admin with action.timesheets.approve_pay should approve timesheets");

    // (c) Void invoice payment -> action.payments.void_refund
    const dispVoidPayRes = await app.request("/api/invoice-payments/22222222-3333-4444-8555-666666666666", {
      method: "DELETE",
      headers: dispHeaders,
    });
    assert.equal(
      dispVoidPayRes.status,
      403,
      "Dispatcher without action.payments.void_refund must get 403 before payment lookup",
    );

    // (d) Executive KPIs / Analytics -> action.accounting.executive_kpis
    const dispAnalyticsRes = await app.request("/api/analytics", { headers: dispHeaders });
    assert.equal(
      dispAnalyticsRes.status,
      403,
      "Dispatcher without action.accounting.executive_kpis or tab.analytics must get 403",
    );

    // Link a historical record (published service report) to dispatch_jane and verify Hard Delete returns 409 USER_HAS_HISTORY
    await run(
      "UPDATE jobs SET service_report_published = 1, service_report_published_by_user_id = ? WHERE id = ?",
      [dispUser.id, job.id],
    );

    const hardDeleteBlockedRes = await app.request(`/api/admin/users/${dispUser.id}`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    assert.equal(hardDeleteBlockedRes.status, 409, "Hard deleting user with historical records must fail with 409");
    const hardDeleteBlockedBody = await hardDeleteBlockedRes.json();
    assert.equal(hardDeleteBlockedBody.code, "USER_HAS_HISTORY");
    assert.ok(hardDeleteBlockedBody.historical_record_count >= 1);

    // Deactivating dispatch_jane revokes their active sessions immediately and writes a user_deactivated audit entry
    const deactivateRes = await app.request(`/api/admin/users/${dispUser.id}`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ is_active: false }),
    });
    assert.equal(deactivateRes.status, 200);

    const dispMeAfterDeactivate = await app.request("/api/auth/me", { headers: dispHeaders });
    const dispMeBody = await dispMeAfterDeactivate.json();
    assert.equal(
      Boolean(dispMeBody.authenticated),
      false,
      "Deactivated user's session token must be immediately invalidated on /api/auth/me",
    );
    const dispJobsAfterDeactivate = await app.request("/api/jobs", { headers: dispHeaders });
    assert.equal(
      dispJobsAfterDeactivate.status,
      401,
      "Deactivated user's session token must be rejected with 401 on protected API routes",
    );

    // Audit Log returns ip_address and user_agent on security events
    const auditRes = await app.request("/api/admin/audit-log?limit=50", { headers: adminHeaders });
    assert.equal(auditRes.status, 200);
    const auditBody = await auditRes.json();
    const deactivatedEntry = (auditBody.entries || []).find(
      (e) => e.action === "user_deactivated" && e.target_user_id === dispUser.id,
    );
    assert.ok(deactivatedEntry, "Expected user_deactivated entry in auth audit log");
    assert.equal(deactivatedEntry.ip_address, "203.0.113.42");
    assert.match(deactivatedEntry.user_agent || "", /Chrome\/125/);
  } finally {
    closeLocalDatabase();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetRuntimeConfigCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});
