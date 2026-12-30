import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function loginWith(app, identifier, password) {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ username: identifier, password }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, `Expected login 200, got ${res.status}: ${JSON.stringify(body)}`);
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

test("Bigcapital sync: hyphenated endpoints, non-empty customer payload, and human-readable error parsing", async () => {
  const {
    BIGCAPITAL_API_PATHS,
    buildBigcapitalCustomerPayload,
    formatBigcapitalErrorMessage,
    normalizeStoredBigcapitalError,
  } = await import("../src/server/services/bigcapitalSync.ts");

  // 1. Verify Bigcapital hyphenated REST paths
  assert.equal(BIGCAPITAL_API_PATHS.saleInvoices, "/api/sale-invoices");
  assert.equal(BIGCAPITAL_API_PATHS.paymentsReceived, "/api/payments-received");
  assert.equal(BIGCAPITAL_API_PATHS.saleEstimates, "/api/sale-estimates");

  // 2. Verify single-word and blank customer names always populate non-empty camelCase displayName, firstName, lastName, and ISO currencyCode
  const singleWord = buildBigcapitalCustomerPayload(
    {
      id: "12345678-1111-2222-3333-444444444444",
      name: "Acme",
      email: "  ",
      phone: "",
      address: "",
    },
    "USD",
  );
  assert.equal(singleWord.displayName, "Acme");
  assert.equal(singleWord.firstName, "Acme");
  assert.equal(singleWord.lastName, "Acme");
  assert.equal(singleWord.currencyCode, "USD");
  assert.equal(singleWord.customerType, "individual");
  assert.equal(singleWord.email, undefined);
  const singleWordJson = JSON.parse(JSON.stringify(singleWord));
  assert.equal("email" in singleWordJson, false);
  assert.equal("display_name" in singleWordJson, false);
  assert.equal("first_name" in singleWordJson, false);
  assert.equal("last_name" in singleWordJson, false);

  const blankCustomer = buildBigcapitalCustomerPayload(
    {
      id: "abcdef12-1111-2222-3333-444444444444",
      name: "   ",
      email: "user@example.com",
      phone: "555-1234",
      address: "123 Main St",
    },
    "$",
  );
  assert.ok(blankCustomer.displayName.length > 0);
  assert.ok(blankCustomer.firstName.length > 0);
  assert.ok(blankCustomer.lastName.length > 0);
  assert.equal(blankCustomer.currencyCode, "USD");
  assert.equal(blankCustomer.email, "user@example.com");
  assert.equal(blankCustomer.workPhone, "555-1234");
  assert.equal(blankCustomer.billingAddress1, "123 Main St");

  const multiWord = buildBigcapitalCustomerPayload(
    {
      id: "99999999-1111-2222-3333-444444444444",
      name: "Jane Marie Doe",
      email: "",
      phone: "",
      address: "",
    },
    "USD",
  );
  assert.equal(multiWord.displayName, "Jane Marie Doe");
  assert.equal(multiWord.firstName, "Jane");
  assert.equal(multiWord.lastName, "Marie Doe");
  assert.equal(multiWord.currencyCode, "USD");

  // 3. Verify structured NestJS/class-validator JSON errors never produce [object Object]
  const parsed = formatBigcapitalErrorMessage(
    {
      errors: [
        {
          property: "last_name",
          constraints: { isNotEmpty: "last_name should not be empty" },
        },
      ],
    },
    "",
    400,
    "Bad Request",
  );
  assert.ok(!parsed.includes("[object Object]"), `Unexpected [object Object]: ${parsed}`);
  assert.ok(parsed.includes("last_name should not be empty"), `Expected readable error, got: ${parsed}`);

  const nestedObj = formatBigcapitalErrorMessage(
    { error: { message: { detail: "Invalid customer_id" } } },
    "",
    422,
    "Unprocessable Entity",
  );
  assert.ok(!nestedObj.includes("[object Object]"));
  assert.ok(nestedObj.includes("Invalid customer_id"));

  const legacyObjStr = normalizeStoredBigcapitalError("Bigcapital HTTP 400: [object Object]");
  assert.ok(!legacyObjStr.includes("[object Object]"));
});

test("Consolidated wholesale permissions: single UI toggle and full backward compatibility", async () => {
  const {
    VISIBLE_PERMISSIONS_CATALOG,
    resolveEffectivePermissions,
    syncConsolidatedPermissionRecord,
  } = await import("../src/shared/permissions.ts");

  const wholesaleVisible = VISIBLE_PERMISSIONS_CATALOG.filter(
    (p) => p.key === "action.view_part_cost" || p.key === "action.financials.view_costs",
  );
  assert.equal(wholesaleVisible.length, 1);
  assert.equal(wholesaleVisible[0].key, "action.view_part_cost");
  assert.equal(wholesaleVisible[0].label, "View Wholesale Costs, Margins & Supplier Bills");

  // Legacy role with only action.financials.view_costs enabled still grants both
  const legacyRoleOnly = resolveEffectivePermissions({ "action.financials.view_costs": true }, {});
  assert.equal(legacyRoleOnly["action.view_part_cost"], true);
  assert.equal(legacyRoleOnly["action.financials.view_costs"], true);

  // User override disabling action.view_part_cost disables both
  const userDenied = resolveEffectivePermissions(
    { "action.financials.view_costs": true, "action.view_part_cost": true },
    { "action.view_part_cost": false },
  );
  assert.equal(userDenied["action.view_part_cost"], false);
  assert.equal(userDenied["action.financials.view_costs"], false);

  // Sync helper mirrors primary -> legacy and legacy -> primary
  const synced = syncConsolidatedPermissionRecord({ "action.view_part_cost": true });
  assert.equal(synced["action.financials.view_costs"], true);
});

test("Settings routes: dispatch_source dedup, 12-char password minimum, audit log dedup, status parity, and Google Reviews default OFF", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-settings-fixes-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploadsDir = process.env.UPLOADS_DIR;
  const prevAdminPw = process.env.ADMIN_PASSWORD;
  const prevAdminPin = process.env.ADMIN_PIN;
  process.env.DATABASE_PATH = join(dir, "test.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.ADMIN_PASSWORD = "AdminInitPassword123!";
  process.env.ADMIN_PIN = "1234";

  const { closeLocalDatabase, query } = await import("../src/server/db.ts");
  const { resetRuntimeConfigCacheForTests } = await import("../src/server/config.ts");
  const { resetFirstBootProvisionStateForTests, ensureFirstBootProvisioning } = await import(
    "../src/server/lib/first-boot-provision.ts"
  );
  const { recordAuthAuditLog } = await import("../src/server/lib/auth-store.ts");

  closeLocalDatabase();
  resetRuntimeConfigCacheForTests();
  resetFirstBootProvisionStateForTests();
  await ensureFirstBootProvisioning();

  const { default: app } = await import("../src/server/index.ts");

  try {
    const token = await loginWith(app, "admin", "AdminInitPassword123!");
    await unlockAdminPin(app, token, "1234");
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Requested-With": "Rikin",
    };

    // 1. Dispatch Source deduplication & configurable options on core field
    const custRes = await app.request("/api/admin/customization", { headers: authHeaders });
    assert.equal(custRes.status, 200);
    const custBody = await custRes.json();
    const activeCfDispatch = (custBody.customFields || []).filter(
      (f) => f.entity_type === "job" && f.field_key === "cf_dispatch_source" && f.is_active,
    );
    assert.equal(activeCfDispatch.length, 0, "Duplicate cf_dispatch_source should not be active");

    const saveCoreRes = await app.request("/api/admin/fields/core", {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        entity_type: "job",
        field_key: "dispatch_source",
        custom_label: "Lead Channel",
        placeholder: "Choose channel...",
        is_required: false,
        is_hidden: false,
        show_on_hud_card: true,
        editable_role_ids: [],
        options: ["Direct Call", "Google LSA", "Partner Portal"],
      }),
    });
    assert.equal(saveCoreRes.status, 200);
    const savedCore = await saveCoreRes.json();
    assert.deepEqual(savedCore.override.options, ["Direct Call", "Google LSA", "Partner Portal"]);

    // 2. Minimum password length raised from 6 to 12 characters
    const shortPwRes = await app.request("/api/auth/password", {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        current_password: "AdminInitPassword123!",
        new_password: "short123",
      }),
    });
    assert.equal(shortPwRes.status, 400, "Passwords under 12 characters must be rejected");

    const validPwRes = await app.request("/api/auth/password", {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        current_password: "AdminInitPassword123!",
        new_password: "StrongPassword2026!",
      }),
    });
    assert.equal(validPwRes.status, 200, "12+ character password should succeed");

    // 3. Security Audit Log deduplication on rapid identical events
    await recordAuthAuditLog({
      actorUserId: "u-dedup",
      actorUsername: "admin",
      targetUserId: "u-dedup",
      action: "self_session_revoked",
      metadata: { scope: "single_device" },
    });
    await recordAuthAuditLog({
      actorUserId: "u-dedup",
      actorUsername: "admin",
      targetUserId: "u-dedup",
      action: "self_session_revoked",
      metadata: { scope: "single_device" },
    });
    const dedupRows = await query(
      "SELECT id FROM auth_audit_log WHERE actor_user_id = ? AND action = 'self_session_revoked'",
      ["u-dedup"],
    );
    assert.equal(dedupRows.length, 1, "Rapid identical self_session_revoked writes must deduplicate to 1 row");

    // 4. Ticket statuses include confirmed and en_route matching notification triggers
    const statusRes = await app.request("/api/ticket-statuses", { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    const statusKeys = (statusBody.statuses || []).map((s) => s.key);
    assert.ok(statusKeys.includes("confirmed"), `Expected 'confirmed' in ticket statuses: ${statusKeys.join(", ")}`);
    assert.ok(statusKeys.includes("en_route"), `Expected 'en_route' in ticket statuses: ${statusKeys.join(", ")}`);
    assert.ok(statusKeys.includes("complete"), `Expected 'complete' in ticket statuses: ${statusKeys.join(", ")}`);

    // 5. Google Reviews gating_enabled defaults to OFF (false)
    const revRes = await app.request("/api/settings/reviews", { headers: authHeaders });
    assert.equal(revRes.status, 200);
    const revBody = await revRes.json();
    assert.equal(revBody.settings.gating_enabled, false, "Suppress Google Review Link must default to OFF");

    // 6. Unified Audit Log billing-credits endpoint responds cleanly with Admin PIN unlocked
    const billingAuditRes = await app.request("/api/admin/audit-log/billing-credits?limit=25", {
      headers: authHeaders,
    });
    assert.equal(billingAuditRes.status, 200);
    const billingAuditBody = await billingAuditRes.json();
    assert.ok(Array.isArray(billingAuditBody.entries), "billing-credits audit endpoint must return entries array");
  } finally {
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevUploadsDir === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = prevUploadsDir;
    if (prevAdminPw === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPw;
    if (prevAdminPin === undefined) delete process.env.ADMIN_PIN;
    else process.env.ADMIN_PIN = prevAdminPin;
    resetRuntimeConfigCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Pass 2: PERMISSION_UI_GROUPS covers 100% of VISIBLE_PERMISSIONS_CATALOG with zero duplicates", async () => {
  const { PERMISSION_UI_GROUPS, VISIBLE_PERMISSIONS_CATALOG, WHOLESALE_COST_LEGACY_KEY } = await import(
    "../src/shared/permissions.ts"
  );

  assert.equal(PERMISSION_UI_GROUPS.length, 5, "Expected exactly 5 permission groups");
  const groupedKeys = PERMISSION_UI_GROUPS.flatMap((g) => [...g.keys]);
  const uniqueGrouped = new Set(groupedKeys);
  assert.equal(uniqueGrouped.size, groupedKeys.length, "PERMISSION_UI_GROUPS must not contain duplicate keys");

  const visibleKeys = VISIBLE_PERMISSIONS_CATALOG.map((p) => p.key);
  assert.equal(
    groupedKeys.length,
    visibleKeys.length,
    `Expected ${visibleKeys.length} grouped permissions, got ${groupedKeys.length}`,
  );
  for (const key of visibleKeys) {
    assert.ok(uniqueGrouped.has(key), `Missing visible permission '${key}' in PERMISSION_UI_GROUPS`);
  }
  assert.ok(
    !uniqueGrouped.has(WHOLESALE_COST_LEGACY_KEY),
    "Legacy wholesale alias action.financials.view_costs must stay consolidated behind action.view_part_cost",
  );
});

test("Settings nav registry has 9 flat horizontal tabs, enforces RBAC visibility, and resolves all legacy & Pass 2 redirects", async () => {
  const {
    SETTINGS_TOP_TABS,
    getVisibleSettingsTabs,
    resolveSettingsRoute,
  } = await import("../src/client/settings-nav.ts");

  assert.equal(SETTINGS_TOP_TABS.length, 9, "Expected exactly 9 top-level Settings tabs");
  assert.deepEqual(
    SETTINGS_TOP_TABS.map((t) => t.id),
    [
      "preferences",
      "account",
      "company",
      "billing",
      "workflow",
      "fields-tags",
      "communications",
      "field-app",
      "integrations",
    ],
  );

  // Non-admin staff see ONLY Preferences & Account
  const nonAdminTabs = getVisibleSettingsTabs({
    canManageSettings: false,
    isSystemAdmin: false,
  });
  assert.deepEqual(
    nonAdminTabs.map((t) => t.id),
    ["preferences", "account"],
    "Non-admin users must only see Preferences and Account",
  );

  // Admin sees all 9 tabs and exact inner sub-tab counts on multi-workflow tabs
  const adminTabs = getVisibleSettingsTabs({
    canManageSettings: true,
    isSystemAdmin: true,
  });
  assert.equal(adminTabs.length, 9);
  const subTabCounts = Object.fromEntries(
    adminTabs.map((t) => [t.id, t.subTabs ? t.subTabs.length : 0]),
  );
  assert.deepEqual(subTabCounts, {
    preferences: 0,
    account: 0,
    company: 0,
    billing: 4,
    workflow: 2,
    "fields-tags": 0, // FieldsTagsManager owns its native 2 sub-tabs
    communications: 3,
    "field-app": 0,
    integrations: 4,
  });

  // External standalone ADMIN redirects
  assert.deepEqual(resolveSettingsRoute("users-roles"), { kind: "external", path: "/users-roles" });
  assert.deepEqual(resolveSettingsRoute("users"), { kind: "external", path: "/users-roles" });
  assert.deepEqual(resolveSettingsRoute("", "?tab=access"), { kind: "external", path: "/users-roles" });
  assert.deepEqual(resolveSettingsRoute("audit-log"), { kind: "external", path: "/audit-log" });
  assert.deepEqual(resolveSettingsRoute("", "?tab=audit"), { kind: "external", path: "/audit-log" });

  // Pass 2 URLs & bare paths -> canonical 9-tab routes
  const expectedSettingsMappings = [
    ["", "", "/settings/preferences", true],
    ["preferences", "", "/settings/preferences", false],
    ["", "?tab=appearance", "/settings/preferences", true],
    ["account", "", "/settings/account", false],
    ["company-branding", "", "/settings/company", true],
    ["", "?tab=branding", "/settings/company", true],
    ["company", "", "/settings/company", false],
    ["billing", "", "/settings/billing/tax", true],
    ["billing/tax", "", "/settings/billing/tax", false],
    ["payments", "", "/settings/billing/payments", true],
    ["billing/payments", "", "/settings/billing/payments", false],
    ["", "?stripe_connect=return", "/settings/billing/payments", true],
    ["billing/payments", "?stripe_connect=return", "/settings/billing/payments", false],
    ["accounting", "", "/settings/billing/accounting", true],
    ["billing/payers", "", "/settings/billing/payers", false],
    ["payers", "", "/settings/billing/payers", true],
    ["warranties", "", "/settings/billing/payers", true],
    ["service-types", "", "/settings/workflow/services", true],
    ["", "?tab=services", "/settings/workflow/services", true],
    ["ticket-statuses", "", "/settings/workflow/statuses", true],
    ["fields-tags", "", "/settings/fields-tags", false],
    ["", "?tab=customization", "/settings/fields-tags", true],
    ["channels", "", "/settings/communications/channels", true],
    ["", "?tab=comms", "/settings/communications/channels", true],
    ["templates", "", "/settings/communications/templates", true],
    ["google-reviews", "", "/settings/communications/reviews", true],
    ["field-app", "", "/settings/field-app", false],
    ["", "?tab=mobile", "/settings/field-app", true],
    ["ai-intake", "", "/settings/integrations/ai", true],
    ["", "?tab=field", "/settings/integrations/ai", true],
    ["maps-routing", "", "/settings/integrations/maps", true],
    ["browser-bridge", "", "/settings/integrations/browser-bridge", true],
    ["", "?tab=bridge", "/settings/integrations/browser-bridge", true],
    ["webhooks", "", "/settings/integrations/webhooks", true],
    ["unknown-slug", "", "/settings/preferences", true],
  ];

  for (const [subPath, search, expectedPath, expectedRedirect] of expectedSettingsMappings) {
    const resolved = resolveSettingsRoute(subPath, search);
    assert.equal(resolved.kind, "settings", `Expected settings route for '${subPath}' '${search}'`);
    assert.equal(resolved.canonicalPath, expectedPath, `Mismatch for '${subPath}' '${search}'`);
    assert.equal(resolved.needsRedirect, expectedRedirect, `Redirect flag mismatch for '${subPath}' '${search}'`);
  }
});

