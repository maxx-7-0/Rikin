import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "rikin-managed-gw-"));
process.env.DATABASE_PATH = join(tempDir, "test.sqlite");
process.env.UPLOADS_DIR = join(tempDir, "uploads");
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_EMAIL = "admin@example.com";
process.env.ADMIN_PASSWORD = "AdminTestPassword123!";
process.env.ADMIN_PIN = "246810";

const {
  extractOpenAiCompatErrorMessage,
  serializeOpenAiMetadata,
  redactPiiText,
  runStructuredExtraction,
  testAiProviderConnection,
  saveAiSettings,
  getAiResolvedConfig,
} = await import("../src/server/lib/ai-provider.ts");
const { z } = await import("../src/server/app-factory.ts");
const { default: app } = await import("../src/server/index.ts");

async function loginAndUnlock() {
  const loginRes = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ username: "admin", password: "AdminTestPassword123!" }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] || "";
  const pinRes = await app.request("/api/auth/verify-admin-pin", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin", Cookie: cookie },
    body: JSON.stringify({ pin: "246810" }),
  });
  assert.equal(pinRes.status, 200);
  return cookie;
}

test("Structured error parsing handles OpenAI, LiteLLM/FastAPI detail, auth, 429, budget errors without [object Object] or secret leaks", () => {
  const secretKey = "mllm_live_supersecret999";

  // OpenAI { error: { message } }
  const openaiErr = extractOpenAiCompatErrorMessage(
    400,
    JSON.stringify({ error: { message: "Invalid model alias requested", type: "invalid_request_error" } }),
    [secretKey],
  );
  assert.match(openaiErr, /Invalid model alias requested/);
  assert.doesNotMatch(openaiErr, /\[object Object\]/);

  // LiteLLM / FastAPI { detail: string }
  const detailStrErr = extractOpenAiCompatErrorMessage(
    401,
    JSON.stringify({ detail: `Invalid virtual key Bearer ${secretKey}` }),
    [secretKey],
  );
  assert.match(detailStrErr, /Authentication failed \(HTTP 401\)/);
  assert.doesNotMatch(detailStrErr, new RegExp(secretKey));
  assert.match(detailStrErr, /\[REDACTED-KEY\]/);

  // FastAPI validation { detail: [{ loc, msg }] }
  const detailArrErr = extractOpenAiCompatErrorMessage(
    422,
    JSON.stringify({ detail: [{ loc: ["body", "metadata"], msg: "Input should be a valid dictionary" }] }),
  );
  assert.match(detailArrErr, /body\.metadata: Input should be a valid dictionary/);
  assert.doesNotMatch(detailArrErr, /\[object Object\]/);

  // Nested object detail { detail: { message } }
  const detailObjErr = extractOpenAiCompatErrorMessage(
    402,
    JSON.stringify({ detail: { message: "Virtual key budget exceeded for this month" } }),
  );
  assert.match(detailObjErr, /Budget exceeded \(HTTP 402\)/);
  assert.match(detailObjErr, /Virtual key budget exceeded/);
  assert.doesNotMatch(detailObjErr, /\[object Object\]/);

  // Rate limit 429
  const rateLimitErr = extractOpenAiCompatErrorMessage(
    429,
    JSON.stringify({ error: { message: "Rate limit reached for key" } }),
  );
  assert.match(rateLimitErr, /Rate limited \(HTTP 429\)/);

  // Opaque nested error object never produces [object Object]
  const opaqueObjErr = extractOpenAiCompatErrorMessage(
    500,
    JSON.stringify({ error: { code: "upstream_error", type: "proxy_failure" } }),
  );
  assert.doesNotMatch(opaqueObjErr, /\[object Object\]/);
  assert.match(opaqueObjErr, /proxy_failure/);
});

test("serializeOpenAiMetadata omits empty/invalid values and returns sanitized plain JSON object", () => {
  assert.equal(serializeOpenAiMetadata(undefined), undefined);
  assert.equal(serializeOpenAiMetadata(null), undefined);
  assert.equal(serializeOpenAiMetadata(""), undefined);
  assert.equal(serializeOpenAiMetadata("   "), undefined);
  assert.equal(serializeOpenAiMetadata({}), undefined);
  assert.equal(serializeOpenAiMetadata("{}"), undefined);
  assert.equal(serializeOpenAiMetadata("{invalid-json"), undefined);
  assert.equal(serializeOpenAiMetadata(["not", "an", "object"]), undefined);
  assert.equal(serializeOpenAiMetadata("42"), undefined);
  assert.equal(serializeOpenAiMetadata({ empty: undefined }), undefined);

  assert.deepEqual(serializeOpenAiMetadata({ source: "rikin", retry: undefined, attempt: 1 }), {
    source: "rikin",
    attempt: 1,
  });
  assert.deepEqual(serializeOpenAiMetadata('{"tenant":"acme","doc":"invoice"}'), {
    tenant: "acme",
    doc: "invoice",
  });
});

test("Managed Gateway requires explicit Model Alias, sends standard OpenAI headers, omits empty metadata, and runs no local-fallback retry loop", async () => {
  const cookie = await loginAndUnlock();

  // Save Managed Gateway WITHOUT model alias -> must report unconfigured (no silent local-fallback)
  await saveAiSettings({
    enabled: true,
    routing_mode: "managed_gateway",
    managed_gateway_url: "https://litellm.example.test/v1",
    managed_virtual_api_key: "vk-test-gateway-secret-12345",
    model: "",
  });

  const missingModelCfg = await getAiResolvedConfig();
  assert.equal(missingModelCfg.configured, false);
  assert.equal(missingModelCfg.model, "");

  const missingModelTest = await testAiProviderConnection({ routing_mode: "managed_gateway" }, "admin");
  assert.equal(missingModelTest.ok, false);
  assert.match(missingModelTest.error || "", /Model Alias is required/i);

  // Now configure explicit Model Alias via API
  const saveRes = await app.request("/api/settings/ai", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin", Cookie: cookie },
    body: JSON.stringify({
      enabled: true,
      routing_mode: "managed_gateway",
      managed_gateway_url: "https://litellm.example.test/v1",
      model: "rikin-intake-default",
    }),
  });
  assert.equal(saveRes.status, 200);

  const originalFetch = globalThis.fetch;
  const capturedCalls = [];
  try {
    // 1. Successful test connection using saved vaulted Virtual API Key + standard headers only
    globalThis.fetch = async (url, init) => {
      capturedCalls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ status: "ok", echo: "ready" }) } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const testRes = await app.request("/api/ai/test", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin", Cookie: cookie },
      body: JSON.stringify({ routing_mode: "managed_gateway" }),
    });
    assert.equal(testRes.status, 200);
    const testBody = await testRes.json();
    assert.equal(testBody.ok, true);
    assert.equal(testBody.model_used, "rikin-intake-default");
    assert.equal(capturedCalls.length, 1);

    const headers = capturedCalls[0].init.headers;
    assert.equal(headers.Authorization, "Bearer vk-test-gateway-secret-12345");
    assert.equal(headers["X-Rikin-Routing"], undefined);
    assert.equal(headers["X-Rikin-Budget-Cap-USD"], undefined);
    assert.equal(headers["X-Rikin-Fallback-Model"], undefined);

    const payload = JSON.parse(capturedCalls[0].init.body);
    assert.equal(payload.model, "rikin-intake-default");
    assert.equal("metadata" in payload, false, "Empty metadata must be omitted from payload");

    // 2. Failing LiteLLM call must NOT retry local-fallback and must return readable detail without secret leak
    capturedCalls.length = 0;
    globalThis.fetch = async (url, init) => {
      capturedCalls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({ detail: "Budget exceeded for key vk-test-gateway-secret-12345" }),
        { status: 402, headers: { "Content-Type": "application/json" } },
      );
    };

    const failResult = await runStructuredExtraction({
      docType: "test",
      filename: "fail-test.json",
      systemPrompt: "Return JSON",
      userPrompt: "Test",
      schemaName: "test_schema",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      zodSchema: z.object({ ok: z.boolean() }),
      metadata: { job_id: "job-123" },
      username: "admin",
    });
    assert.equal(failResult.status, "failed");
    assert.equal(capturedCalls.length, 1, "Must not run a Rikin-side local-fallback retry");
    assert.match(failResult.error || "", /Budget exceeded \(HTTP 402\)/);
    assert.doesNotMatch(failResult.error || "", /vk-test-gateway-secret-12345/);
    assert.doesNotMatch(failResult.error || "", /\[object Object\]/);

    const failPayload = JSON.parse(capturedCalls[0].init.body);
    assert.deepEqual(failPayload.metadata, { job_id: "job-123" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Pre-Call PII redaction scrubs SSNs and Luhn-valid cards while preserving trade-shop identifiers and non-Luhn strings", () => {
  const input = [
    "Customer SSN: 123-45-6789 and alt 123 45 6789.",
    "Labeled contiguous SSN: 987654321 and Social Security Number 234567890.",
    "Visa 4111-1111-1111-1111, Amex 3782 822463 10005, MC 5500000000000004.",
    "Phone (555) 867-5309, mobile 555-867-5309, toll-free 1-800-555-0199.",
    "HVAC Model XR15-036 / 24ACC636A003 / GDE450, Serial SN-2024-1234-5678-9012, W10884390, SN-123-45-6789.",
    "Non-Luhn warranty/part refs: 1234-5678-9012-3456 and 4512-8839-1029-4410.",
  ].join("\n");

  const out = redactPiiText(input);

  // Scrubbed values
  assert.doesNotMatch(out, /(?<![A-Za-z0-9-])123-45-6789(?![A-Za-z0-9-])/);
  assert.doesNotMatch(out, /123 45 6789/);
  assert.doesNotMatch(out, /987654321/);
  assert.doesNotMatch(out, /234567890/);
  assert.doesNotMatch(out, /4111-1111-1111-1111/);
  assert.doesNotMatch(out, /3782 822463 10005/);
  assert.doesNotMatch(out, /5500000000000004/);
  assert.ok(out.includes("[REDACTED-SSN]"));
  assert.ok(out.includes("[REDACTED-CARD]"));

  // Preserved trade-shop & non-Luhn values
  assert.ok(out.includes("(555) 867-5309"));
  assert.ok(out.includes("555-867-5309"));
  assert.ok(out.includes("1-800-555-0199"));
  assert.ok(out.includes("XR15-036"));
  assert.ok(out.includes("24ACC636A003"));
  assert.ok(out.includes("GDE450"));
  assert.ok(out.includes("SN-2024-1234-5678-9012"));
  assert.ok(out.includes("W10884390"));
  assert.ok(out.includes("SN-123-45-6789"));
  assert.ok(out.includes("1234-5678-9012-3456"));
  assert.ok(out.includes("4512-8839-1029-4410"));

  // UI keeps vault warning/clear controls, drops soft budget & fallback alias, adds text-only note
  const uiSrc = readFileSync(
    join(process.cwd(), "src/client/components/settings/ai-intake-section.tsx"),
    "utf8",
  );
  assert.doesNotMatch(uiSrc, /managed_monthly_budget_usd/);
  assert.doesNotMatch(uiSrc, /managed_fallback_model/);
  assert.doesNotMatch(uiSrc, /local-fallback/);
  assert.match(uiSrc, /Clear Stored Value/);
  assert.match(uiSrc, /text payloads only/i);
  assert.match(uiSrc, /not raw image or screenshot pixels/i);
});

test.after(() => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
});
