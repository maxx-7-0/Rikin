import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

test("AI_PRESETS uses consistent snake_case schema and Google Gemini API preset values", async () => {
  const { AI_PRESETS, validateAiBaseUrl } = await import("../src/server/lib/ai-provider.ts");

  assert.ok(Array.isArray(AI_PRESETS) && AI_PRESETS.length >= 6);
  for (const preset of AI_PRESETS) {
    assert.equal(typeof preset.id, "string");
    assert.equal(typeof preset.label, "string");
    assert.ok(["openai_compat", "ollama", "cli"].includes(preset.provider_mode));
    assert.equal(typeof preset.base_url, "string");
    assert.equal(typeof preset.model, "string");
    assert.equal(typeof preset.cli_command, "string");
    assert.equal(typeof preset.requires_key, "boolean");
    assert.equal(typeof preset.vision_capable, "boolean");
    assert.equal(typeof preset.notes, "string");

    // Ensure legacy camelCase keys are not present
    assert.equal("mode" in preset, false);
    assert.equal("baseUrl" in preset, false);
    assert.equal("cliCommand" in preset, false);
    assert.equal("requiresKey" in preset, false);
    assert.equal("visionCapable" in preset, false);
  }

  const gemini = AI_PRESETS.find((p) => p.id === "google_gemini");
  assert.ok(gemini, "Google Gemini API preset should exist");
  assert.equal(gemini.label, "Google Gemini API");
  assert.equal(gemini.provider_mode, "openai_compat");
  assert.equal(gemini.base_url, "https://generativelanguage.googleapis.com/v1beta/openai");
  assert.equal(gemini.model, "gemini-2.5-flash");
  assert.equal(gemini.requires_key, true);
  assert.equal(gemini.vision_capable, true);

  // Defensive trimming in validateAiBaseUrl
  assert.equal(validateAiBaseUrl(undefined).valid, false);
  assert.equal(validateAiBaseUrl(null).valid, false);
  assert.equal(validateAiBaseUrl("   ").valid, false);
  assert.equal(validateAiBaseUrl("ftp://example.com").valid, false);
  assert.equal(validateAiBaseUrl("http://169.254.169.254/latest").valid, false);
  const okUrl = validateAiBaseUrl("  https://generativelanguage.googleapis.com/v1beta/openai/  ");
  assert.equal(okUrl.valid, true);
  assert.equal(okUrl.normalized, "https://generativelanguage.googleapis.com/v1beta/openai");
});

test("GET/PUT /api/settings/ai and POST /api/ai/test return standardized snake_case payloads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-ai-settings-"));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = join(dir, "rikin.db");

  const { closeLocalDatabase, initDB, openLocalDatabase, get } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const {
    ensureAuthRbacSchema,
    createUserSession,
    unlockAdminSudoWindow,
    SESSION_COOKIE_NAME,
  } = await import("../src/server/lib/auth-store.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();

  // Start a lightweight mock OpenAI-compatible provider for /api/ai/test
  const mockAiServer = http.createServer((req, res) => {
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({ status: "ok", echo: "ready" }),
              },
            },
          ],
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
      userAgent: "ai-settings-test",
      ipAddress: "127.0.0.1",
    });
    await unlockAdminSudoWindow(adminSession.sessionId);

    const headers = {
      Cookie: `${SESSION_COOKIE_NAME}=${adminSession.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
    };

    // 1. GET /api/settings/ai returns snake_case keys
    const getRes = await fetch(`${baseUrl}/api/settings/ai`, { headers });
    assert.equal(getRes.status, 200);
    const settings = await getRes.json();

    const expectedKeys = [
      "enabled",
      "configured",
      "provider_mode",
      "base_url",
      "model",
      "cli_command",
      "timeout_sec",
      "has_saved_key",
      "has_env_key",
      "has_env_gemini_fallback",
      "using_env_fallback",
      "env_overrides",
      "cli_available",
      "cli_unavailable_reason",
      "allowed_cli_executables",
      "presets",
    ];
    for (const key of expectedKeys) {
      assert.ok(key in settings, `Expected key '${key}' in /api/settings/ai response`);
    }
    for (const envKey of ["provider_mode", "base_url", "api_key", "model", "cli_command"]) {
      assert.equal(typeof settings.env_overrides[envKey], "boolean");
    }

    // 2. PUT /api/settings/ai saves Google Gemini preset values and key cleanly
    const putRes = await fetch(`${baseUrl}/api/settings/ai`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        enabled: true,
        provider_mode: "openai_compat",
        base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
        model: "gemini-2.5-flash",
        api_key: "test-gemini-key-123",
        cli_command: "",
        timeout_sec: 30,
      }),
    });
    assert.equal(putRes.status, 200);
    const updated = await putRes.json();
    assert.equal(updated.provider_mode, "openai_compat");
    assert.equal(updated.base_url, "https://generativelanguage.googleapis.com/v1beta/openai");
    assert.equal(updated.model, "gemini-2.5-flash");
    assert.equal(updated.timeout_sec, 30);
    assert.equal(updated.has_saved_key, true);

    // 3. POST /api/ai/test returns ok, provider_mode, model_used, duration_ms, sample
    const testOkRes = await fetch(`${baseUrl}/api/ai/test`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider_mode: "openai_compat",
        base_url: `http://127.0.0.1:${mockAiPort}/v1`,
        model: "gemini-2.5-flash",
        cli_command: "",
        timeout_sec: 15,
      }),
    });
    assert.equal(testOkRes.status, 200);
    const testOkBody = await testOkRes.json();
    assert.equal(testOkBody.ok, true);
    assert.equal(testOkBody.provider_mode, "openai_compat");
    assert.equal(testOkBody.model_used, "gemini-2.5-flash");
    assert.equal(typeof testOkBody.duration_ms, "number");
    assert.deepEqual(testOkBody.sample, { status: "ok", echo: "ready" });
    assert.equal("providerMode" in testOkBody, false);
    assert.equal("modelUsed" in testOkBody, false);
    assert.equal("durationMs" in testOkBody, false);

    // 4. POST /api/ai/test failure returns ok: false + error + snake_case metadata
    const testFailRes = await fetch(`${baseUrl}/api/ai/test`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider_mode: "openai_compat",
        base_url: `http://127.0.0.1:${mockAiPort}/bad-path`,
        model: "gemini-2.5-flash",
        timeout_sec: 10,
      }),
    });
    assert.equal(testFailRes.status, 200);
    const testFailBody = await testFailRes.json();
    assert.equal(testFailBody.ok, false);
    assert.equal(testFailBody.provider_mode, "openai_compat");
    assert.equal(testFailBody.model_used, "gemini-2.5-flash");
    assert.equal(typeof testFailBody.duration_ms, "number");
    assert.ok(typeof testFailBody.error === "string" && testFailBody.error.length > 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockAiServer.close(resolve));
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ai-intake-section.tsx initializes aiForm strings to empty and guards trim calls", () => {
  const src = readFileSync("src/client/components/settings/ai-intake-section.tsx", "utf8");
  assert.match(src, /provider_mode:\s*""/);
  assert.match(src, /base_url:\s*""/);
  assert.match(src, /model:\s*""/);
  assert.match(src, /cli_command:\s*""/);
  assert.doesNotMatch(src, /aiForm\.(base_url|model|cli_command|provider_mode)\.trim\(/);
  assert.doesNotMatch(src, /aiKeyInput\.trim\(/);
  assert.match(src, /\(aiForm\.base_url \|\| ""\)\.trim\(\)/);
  assert.match(src, /\(aiForm\.model \|\| ""\)\.trim\(\)/);
  assert.match(src, /\(aiForm\.cli_command \|\| ""\)\.trim\(\)/);
});
