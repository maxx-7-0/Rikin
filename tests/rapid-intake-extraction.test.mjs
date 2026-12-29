import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

// Valid 1x1 PNG (base64)
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8m0AAAAASUVORK5CYII=";

test("RAPID_INTAKE_JSON_SCHEMA enforces strict non-empty object properties for Gemini structured output", async () => {
  const { RAPID_INTAKE_JSON_SCHEMA } = await import("../src/server/lib/rapid-intake-extractor.ts");

  assert.equal(RAPID_INTAKE_JSON_SCHEMA.type, "object");
  assert.equal(RAPID_INTAKE_JSON_SCHEMA.additionalProperties, false);

  const visit = (node, path) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "object") {
      assert.ok(
        node.properties && Object.keys(node.properties).length > 0,
        `Schema object at ${path} must define non-empty properties`,
      );
      assert.equal(node.additionalProperties, false, `Schema object at ${path} must set additionalProperties: false`);
      for (const [k, v] of Object.entries(node.properties)) {
        visit(v, `${path}.${k}`);
      }
    }
    if (node.items) {
      visit(node.items, `${path}[]`);
    }
  };
  visit(RAPID_INTAKE_JSON_SCHEMA, "root");

  const equipProps = RAPID_INTAKE_JSON_SCHEMA.properties.equipment.properties;
  for (const field of ["brand", "product", "model_number", "serial_number", "install_date"]) {
    assert.ok(field in equipProps, `equipment schema should include ${field}`);
  }
});

test("normalizeRapidIntakeExtraction guarantees non-null nested objects and handles missing or aliased keys", async () => {
  const { normalizeRapidIntakeExtraction } = await import("../src/server/lib/rapid-intake-extractor.ts");

  // 1. Completely empty / null payload must never produce undefined nested objects
  const emptyNorm = normalizeRapidIntakeExtraction(null);
  assert.equal(emptyNorm.nested.customer.name, "");
  assert.equal(emptyNorm.nested.unit.serial_number, "");
  assert.equal(emptyNorm.nested.equipment.serial_number, "");
  assert.equal(emptyNorm.nested.dispatch.complaint_or_notes, "");

  // 2. Missing equipment object + flat alias keys (Order Num / S/N / Observation Notes)
  const flatAliased = normalizeRapidIntakeExtraction({
    customer_name: "Jamie Rivera",
    phone: "724-555-0192",
    service_address: "21 Skyler View Lane, Uniontown, PA 15401",
    order_number: "WO-998877",
    portal: "Assurant",
    manufacturer: "Whirlpool",
    appliance_type: "Refrigerator",
    modelNumber: "WRF555SDFZ",
    serialNumber: "K91234567",
    installDate: "03/15/2021",
    scheduled_date: "2026-12-20",
    arrival_window: "08:00-12:00",
    observation_notes: "Freezer cold but fresh food section warm",
    additional_notes: "Call 15 min prior to arrival",
    suggested_custom_fields: [{ field_key: "notes_extra", value: "Gate 4B" }],
  });

  assert.equal(flatAliased.nested.customer.name, "Jamie Rivera");
  assert.equal(flatAliased.nested.customer.address, "21 Skyler View Lane");
  assert.equal(flatAliased.nested.customer.city, "Uniontown");
  assert.equal(flatAliased.nested.customer.state, "PA");
  assert.equal(flatAliased.nested.customer.zip, "15401");
  assert.equal(flatAliased.nested.unit.serial_number, "K91234567");
  assert.equal(flatAliased.nested.equipment.serial_number, "K91234567");
  assert.equal(flatAliased.nested.unit.install_date, "2021-03-15");
  assert.equal(flatAliased.structured.dispatch_warranty_number, "WO-998877");
  assert.equal(flatAliased.structured.work_order_source, "Assurant");
  assert.equal(flatAliased.nested.dispatch.preferred_time, "08:00");
  assert.equal(
    flatAliased.nested.dispatch.complaint_or_notes,
    "Freezer cold but fresh food section warm\nCall 15 min prior to arrival\nArrival window: 08:00-12:00",
  );
  assert.equal(flatAliased.nested.dispatch.complaint_or_notes.includes("Source:"), false);
  assert.equal(flatAliased.nested.dispatch.complaint_or_notes.includes("Ref:"), false);
  assert.deepEqual(flatAliased.structured.suggested_custom_fields, { notes_extra: "Gate 4B" });
});

test("POST /api/ai/parse-dispatch returns guaranteed nested extracted shape, auto-maps Custom Fields, and handles missing equipment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-rapid-intake-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploadsDir = process.env.UPLOADS_DIR;
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");

  const { closeLocalDatabase, initDB, openLocalDatabase, get, run } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const {
    ensureAuthRbacSchema,
    createUserSession,
    unlockAdminSudoWindow,
    SESSION_COOKIE_NAME,
  } = await import("../src/server/lib/auth-store.ts");
  const { ensureCustomizationSchema, getActiveCustomFieldDefinitions } = await import(
    "../src/server/fsm-customization.ts"
  );
  const { INVOICE_JSON_SCHEMA, INVOICE_ZOD_SCHEMA } = await import("../src/server/lib/doc-reader.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();
  await ensureCustomizationSchema();

  // Ensure Warranty # text field exists and rename starter cf_appliance_type label to "Product"
  await run(
    `INSERT OR IGNORE INTO custom_field_definitions
     (id, entity_type, field_key, display_label, field_type, options_json, is_required, is_active, sort_order)
     VALUES ('cf-rapid-warranty', 'job', 'warranty_number', 'Warranty #', 'text', '[]', 0, 1, 10)`,
  );
  await run(
    `UPDATE custom_field_definitions SET display_label = 'Product' WHERE entity_type = 'job' AND field_key = 'cf_appliance_type'`,
  );

  let nextMockPayload = {};
  const mockAiServer = http.createServer((req, res) => {
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(nextMockPayload) } }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((resolve) => mockAiServer.listen(0, "127.0.0.1", resolve));
  const mockAiPort = mockAiServer.address().port;

  const server = http.createServer(getRequestListener((request) => app.fetch(request)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await fetch(`${baseUrl}/api/auth/me`);
    const adminUser = await get("SELECT id FROM users WHERE lower(username) = 'admin' LIMIT 1");
    assert.ok(adminUser?.id);

    const adminSession = await createUserSession({
      userId: adminUser.id,
      userAgent: "rapid-intake-test",
      ipAddress: "127.0.0.1",
    });
    await unlockAdminSudoWindow(adminSession.sessionId);

    const headers = {
      Cookie: `${SESSION_COOKIE_NAME}=${adminSession.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
    };

    // Configure AI provider to point to local mock OpenAI-compatible endpoint (vision enabled)
    const putAi = await fetch(`${baseUrl}/api/settings/ai`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        enabled: true,
        provider_mode: "openai_compat",
        base_url: `http://127.0.0.1:${mockAiPort}/v1`,
        api_key: "test-mock-key",
        model: "mock-vision-1",
      }),
    });
    assert.equal(putAi.status, 200);

    // Case 1: Full structured ServicePower dispatch sheet
    nextMockPayload = {
      customer: {
        name: "Taylor Brooks",
        phone: "412-555-0144",
        email: "taylor@example.com",
        service_address: "21 Skyler View Lane, Uniontown, PA 15401",
      },
      equipment: {
        brand: "Lg",
        product: "electric   dryer",
        model_number: "DLE8400BE.AEBEUUS",
        serial_number: "608TNFA4R043",
        install_date: "2023-07-10",
      },
      dispatch: {
        dispatch_warranty_number: "RNN261216055699",
        work_order_source: "ServicePower",
        scheduled_date: "2026-12-22",
        scheduled_time_window: "08:00-17:00",
        service_type: "Repair",
        issue_description: "Dryer powers on but no heat",
        notes: "Use side entrance",
      },
      suggested_custom_fields: [],
      suggested_tags: [],
    };

    const res1 = await fetch(`${baseUrl}/api/ai/parse-dispatch`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        file_name: "servicepower-dispatch.png",
        mime_type: "image/png",
        data_base64: TINY_PNG_BASE64,
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();

    assert.equal(body1.ai_status, "parsed");
    assert.equal(body1.extracted.unit.serial_number, "608TNFA4R043");
    assert.equal(body1.extracted.equipment.serial_number, "608TNFA4R043");
    assert.equal(body1.extracted.unit.manufacturer, "LG");
    assert.equal(body1.extracted.unit.product, "Electric Dryer");
    assert.equal(body1.extracted.unit.model, "DLE8400BE.AEBEUUS");
    assert.equal(body1.extracted.unit.install_date, "2023-07-10");
    assert.equal(body1.extracted.dispatch.preferred_date, "2026-12-22");
    assert.equal(body1.extracted.dispatch.preferred_time, "08:00");
    assert.equal(
      body1.extracted.dispatch.complaint_or_notes,
      "Dryer powers on but no heat\nUse side entrance\nArrival window: 08:00-17:00",
    );
    assert.equal(body1.extracted.dispatch.complaint_or_notes.includes("Source:"), false);
    assert.equal(body1.extracted.dispatch.complaint_or_notes.includes("Ref:"), false);

    // Verify auto-mapped Job Custom Fields (Warranty #, normalized Brand, auto-added Dispatch Source & Product)
    assert.equal(body1.suggested_custom_fields.warranty_number, "RNN261216055699");
    assert.equal(body1.suggested_custom_fields.cf_brand, "LG");
    assert.equal(body1.suggested_custom_fields.dispatch_source, "ServicePower");
    assert.equal(body1.suggested_custom_fields.cf_appliance_type, "Electric Dryer");

    const updatedDefs = await getActiveCustomFieldDefinitions("job");
    const productDef = updatedDefs.find((d) => d.field_key === "cf_appliance_type");
    const coreSourceRow = await get(
      "SELECT options_json FROM core_field_overrides WHERE entity_type = 'job' AND field_key = 'dispatch_source'",
    );
    const coreSourceOptions = JSON.parse(coreSourceRow?.options_json || "[]");
    assert.ok(productDef?.options.includes("Electric Dryer"));
    assert.ok(coreSourceOptions.includes("ServicePower"));

    // Case 2: Model omits equipment/unit object entirely -> must still return guaranteed empty objects, never undefined
    nextMockPayload = {
      customer_name: "Alex Morgan",
      phone: "412-555-0199",
      problem_description: "Dishwasher leaking from bottom door seal",
    };

    const res2 = await fetch(`${baseUrl}/api/ai/parse-dispatch`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        file_name: "partial-sheet.png",
        mime_type: "image/png",
        data_base64: TINY_PNG_BASE64,
      }),
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();

    assert.equal(body2.ai_status, "parsed");
    assert.equal(body2.extracted.customer.name, "Alex Morgan");
    assert.equal(body2.extracted.unit.serial_number, "");
    assert.equal(body2.extracted.equipment.serial_number, "");
    assert.equal(body2.extracted.dispatch.complaint_or_notes, "Dishwasher leaking from bottom door seal");

    // Case 3: Verify /api/intake/extract-document returns the same guaranteed nested `extracted` + flat `structured`
    const res3 = await fetch(`${baseUrl}/api/intake/extract-document`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        file_name: "partial-sheet-2.png",
        mime_type: "image/png",
        data_base64: TINY_PNG_BASE64,
      }),
    });
    assert.equal(res3.status, 200);
    const body3 = await res3.json();
    assert.equal(body3.extracted.unit.serial_number, "");
    assert.equal(body3.structured.customer_name, "Alex Morgan");

    // Guardrail: Parts Inventory invoice schemas remain untouched
    assert.ok(INVOICE_JSON_SCHEMA?.properties?.line_items, "INVOICE_JSON_SCHEMA should remain intact");
    assert.ok(typeof INVOICE_ZOD_SCHEMA?.safeParse === "function", "INVOICE_ZOD_SCHEMA should remain intact");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockAiServer.close(resolve));
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevUploadsDir === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = prevUploadsDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
