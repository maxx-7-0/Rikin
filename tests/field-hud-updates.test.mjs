import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

import {
  formatJobNavigationAddress,
  formatScheduledTimeDisplay,
  formatTime12h,
  getHudCardFieldChips,
} from "../src/client/lib/field-hud-format.ts";
import { buildNativeNavigationUrl } from "../src/client/maps/google-loader.ts";

test("formatTime12h and formatScheduledTimeDisplay always output 12-hour uppercase AM/PM with arrival window support", () => {
  assert.equal(formatTime12h("09:00"), "9:00 AM");
  assert.equal(formatTime12h("00:00"), "12:00 AM");
  assert.equal(formatTime12h("00:15"), "12:15 AM");
  assert.equal(formatTime12h("12:00"), "12:00 PM");
  assert.equal(formatTime12h("12:45"), "12:45 PM");
  assert.equal(formatTime12h("13:05"), "1:05 PM");
  assert.equal(formatTime12h("23:59"), "11:59 PM");
  assert.equal(formatTime12h("9:30 am"), "9:30 AM");
  assert.equal(formatTime12h("4:15pm"), "4:15 PM");

  // Single start time when no arrival window exists
  assert.equal(formatScheduledTimeDisplay("09:00", "Customer reports refrigerator warm"), "9:00 AM");
  assert.equal(formatScheduledTimeDisplay("14:30", ""), "2:30 PM");

  // Explicit arrival window in notes takes precedence and formats both bounds in 12-hour AM/PM
  assert.equal(
    formatScheduledTimeDisplay("08:00", "Washer leaking\nArrival window: 08:00-17:00"),
    "8:00 AM - 5:00 PM",
  );
  assert.equal(
    formatScheduledTimeDisplay("09:00", "Arrival Window: 8:00 - 12:00 pm\nCall on arrival"),
    "8:00 AM - 12:00 PM",
  );
  assert.equal(
    formatScheduledTimeDisplay("13:00", "Window: 1:00 - 4:00 pm"),
    "1:00 PM - 4:00 PM",
  );

  // Explicit range inside scheduled_time itself
  assert.equal(formatScheduledTimeDisplay("09:00-12:00", ""), "9:00 AM - 12:00 PM");
});

test("buildNativeNavigationUrl and formatJobNavigationAddress prefer URL-encoded street address over raw coordinates", () => {
  // Enriches street with customer city/state/zip without duplication
  const fullAddr = formatJobNavigationAddress({
    address: "742 Evergreen Terrace",
    customer_city: "Springfield",
    customer_state: "IL",
    customer_zip: "62704",
  });
  assert.equal(fullAddr, "742 Evergreen Terrace, Springfield, IL 62704");

  // Does not duplicate city/state/zip when job.address already contains them
  const noDupAddr = formatJobNavigationAddress({
    address: "742 Evergreen Terrace, Springfield, IL 62704",
    customer_city: "Springfield",
    customer_state: "IL",
    customer_zip: "62704",
  });
  assert.equal(noDupAddr, "742 Evergreen Terrace, Springfield, IL 62704");

  // Falls back to customer address if job.address is empty
  const customerFallbackAddr = formatJobNavigationAddress({
    address: "",
    customer_address: "21 Skyler View Lane",
    customer_city: "Uniontown",
    customer_state: "PA",
    customer_zip: "15401",
  });
  assert.equal(customerFallbackAddr, "21 Skyler View Lane, Uniontown, PA 15401");

  // Street address MUST beat coordinates when both exist
  const urlWithBoth = buildNativeNavigationUrl(39.8991, -79.7254, fullAddr);
  assert.ok(urlWithBoth);
  assert.equal(
    urlWithBoth.includes(encodeURIComponent("742 Evergreen Terrace, Springfield, IL 62704")),
    true,
    "Navigation URL must contain URL-encoded street address",
  );
  assert.equal(
    urlWithBoth.includes("39.8991"),
    false,
    "Navigation URL must not pass raw coordinates when a street address exists",
  );

  // Last-resort fallback to coordinates ONLY when street address is empty
  const urlCoordsFallback = buildNativeNavigationUrl(39.8991, -79.7254, "   ");
  assert.ok(urlCoordsFallback);
  assert.equal(urlCoordsFallback.includes(encodeURIComponent("39.8991,-79.7254")), true);

  // Returns null when neither address nor coordinates exist
  assert.equal(buildNativeNavigationUrl(null, null, ""), null);
});

test("getHudCardFieldChips renders only enabled non-empty core and custom job fields respecting visibility rules", () => {
  const sampleJob = {
    id: "job-1",
    identifier: "JOB-101",
    customer_id: "cust-1",
    asset_id: null,
    technician_id: null,
    service_type_id: null,
    status: "scheduled",
    priority: "urgent",
    scheduled_date: "2026-12-21",
    scheduled_time: "09:00",
    duration: 60,
    price: 175,
    address: "100 Main St",
    notes: "Dryer not heating",
    completion_notes: "",
    is_recurring: 0,
    recurrence_interval: "",
    next_recurrence_date: "",
    custom_fields: {
      cf_brand: "LG",
      cf_product: "Dryer",
      cf_warranty_num: "",
      cf_vip_code: "GATE-99",
    },
    tags: [],
    created_at: "",
    updated_at: "",
  };

  // Default: nothing enabled -> empty chips list
  assert.deepEqual(
    getHudCardFieldChips({ job: sampleJob, coreOverrides: [], customFields: [] }),
    [],
  );

  // Enabled core + custom fields; empty fields and hidden conditional fields are omitted
  const chips = getHudCardFieldChips({
    job: sampleJob,
    coreOverrides: [
      {
        entity_type: "job",
        field_key: "priority",
        custom_label: null,
        placeholder: null,
        is_required: false,
        is_hidden: false,
        show_on_hud_card: true,
      },
      {
        entity_type: "job",
        field_key: "completion_notes",
        custom_label: null,
        placeholder: null,
        is_required: false,
        is_hidden: false,
        show_on_hud_card: true, // empty on sampleJob -> should not render
      },
    ],
    customFields: [
      {
        id: "f1",
        entity_type: "job",
        field_key: "cf_brand",
        display_label: "Brand",
        field_type: "select",
        options: ["LG"],
        default_value: null,
        placeholder: null,
        is_required: false,
        show_on_hud_card: true,
        sort_order: 1,
        visibility_rules: null,
        is_active: true,
      },
      {
        id: "f2",
        entity_type: "job",
        field_key: "cf_warranty_num",
        display_label: "Warranty #",
        field_type: "text",
        options: [],
        default_value: null,
        placeholder: null,
        is_required: false,
        show_on_hud_card: true, // empty value -> should not render
        sort_order: 2,
        visibility_rules: null,
        is_active: true,
      },
      {
        id: "f3",
        entity_type: "job",
        field_key: "cf_product",
        display_label: "Product",
        field_type: "select",
        options: ["Dryer"],
        default_value: null,
        placeholder: null,
        is_required: false,
        show_on_hud_card: false, // toggle off -> should not render
        sort_order: 3,
        visibility_rules: null,
        is_active: true,
      },
      {
        id: "f4",
        entity_type: "job",
        field_key: "cf_vip_code",
        display_label: "VIP Access",
        field_type: "text",
        options: [],
        default_value: null,
        placeholder: null,
        is_required: false,
        show_on_hud_card: true,
        sort_order: 4,
        visibility_rules: {
          match: "ALL",
          conditions: [{ source_field: "__tags", operator: "contains", value: "vip" }],
        },
        is_active: true,
      },
    ],
  });

  assert.deepEqual(
    chips.map((c) => ({ label: c.label, value: c.value })),
    [
      { label: "Priority", value: "Urgent" },
      { label: "Brand", value: "LG" },
    ],
  );
});

test("Backend persists show_on_hud_card on core & custom fields and /api/schedule returns parsed custom_fields + customer address", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-hud-fields-"));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(dir, "rikin.db");

  const { closeLocalDatabase, initDB, openLocalDatabase, get, run } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const {
    ensureAuthRbacSchema,
    createUserSession,
    SESSION_COOKIE_NAME,
  } = await import("../src/server/lib/auth-store.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();

  const server = http.createServer(getRequestListener((request) => app.fetch(request)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await fetch(`${baseUrl}/api/auth/me`);
    const adminUser = await get("SELECT id FROM users WHERE lower(username) = 'admin' LIMIT 1");
    assert.ok(adminUser?.id);

    const session = await createUserSession({
      userId: adminUser.id,
      userAgent: "hud-fields-test",
      ipAddress: "127.0.0.1",
    });
    // Mark Admin step-up unlocked for this test session
    await run(
      "UPDATE user_sessions SET admin_unlocked_until = datetime('now', '+1 hour') WHERE id = ?",
      [session.sessionId],
    );

    const headers = {
      Cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
    };

    // 1. Save Core Job Field override with show_on_hud_card = true
    const coreRes = await fetch(`${baseUrl}/api/admin/fields/core`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        entity_type: "job",
        field_key: "priority",
        show_on_hud_card: true,
      }),
    });
    assert.equal(coreRes.status, 200);
    const coreJson = await coreRes.json();
    assert.equal(coreJson.override.show_on_hud_card, true);

    // 2. Create Custom Job Field without specifying show_on_hud_card -> defaults to false
    const createRes = await fetch(`${baseUrl}/api/admin/fields/custom`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        entity_type: "job",
        display_label: "Warranty Claim #",
        field_type: "text",
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.field.show_on_hud_card, false);

    // 3. Toggle custom field show_on_hud_card -> true
    const updateRes = await fetch(`${baseUrl}/api/admin/fields/custom/${created.field.id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ show_on_hud_card: true }),
    });
    assert.equal(updateRes.status, 200);
    const updated = await updateRes.json();
    assert.equal(updated.field.show_on_hud_card, true);

    // 4. Verify bootstrap reflects both core and custom flags
    const bootRes = await fetch(`${baseUrl}/api/customization/bootstrap`, { headers });
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    const coreOv = boot.coreOverrides.find((o) => o.entity_type === "job" && o.field_key === "priority");
    const cfDef = boot.customFields.find((f) => f.id === created.field.id);
    assert.equal(coreOv?.show_on_hud_card, true);
    assert.equal(cfDef?.show_on_hud_card, true);

    // 5. Verify /api/schedule returns parsed custom_fields object + customer street/city/state/zip
    const custId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const jobId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
    await run(
      `INSERT INTO customers (id, name, phone, address, city, state, zip)
       VALUES (?, 'Jordan Lee', '555-0199', '88 Maple Ave', 'Pittsburgh', 'PA', '15213')`,
      [custId],
    );
    await run(
      `INSERT INTO jobs (id, identifier, customer_id, scheduled_date, scheduled_time, duration, status, address, custom_fields)
       VALUES (?, 'JOB-7701', ?, '2026-12-21', '09:00', 60, 'scheduled', '88 Maple Ave', ?)`,
      [jobId, custId, JSON.stringify({ [created.field.field_key]: "CLM-4402" })],
    );

    const schedRes = await fetch(`${baseUrl}/api/schedule?start=2026-12-21&end=2026-12-21`, { headers });
    assert.equal(schedRes.status, 200);
    const schedData = await schedRes.json();
    const job = schedData.jobs.find((j) => j.id === jobId);
    assert.ok(job);
    assert.equal(typeof job.custom_fields, "object");
    assert.equal(job.custom_fields[created.field.field_key], "CLM-4402");
    assert.equal(job.customer_city, "Pittsburgh");
    assert.equal(job.customer_state, "PA");
    assert.equal(job.customer_zip, "15213");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
