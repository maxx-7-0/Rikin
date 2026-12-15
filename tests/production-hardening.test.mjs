import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

test("Production hardening: /api/health probe, security headers, and ?agent bypass lockdown in production", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofs-prod-hardening-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAllowBypass = process.env.ALLOW_AGENT_BYPASS;

  process.env.DATABASE_PATH = join(dir, "test-prod.db");

  const { closeLocalDatabase, initDB, openLocalDatabase } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema } = await import("../src/server/lib/auth-store.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();

  const server = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseHttp = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. /api/health responds 200 without auth and includes security headers
    const healthRes = await fetch(`${baseHttp}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(healthRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.status, "healthy");
    assert.equal(healthJson.db, "connected");

    // 2. Non-production permits ?agent=1
    process.env.NODE_ENV = "test";
    delete process.env.ALLOW_AGENT_BYPASS;
    const devAgentRes = await fetch(`${baseHttp}/api/jobs?agent=1`);
    assert.equal(devAgentRes.status, 200);

    // 3. Production disables ?agent=1 and ?mode=agent by default
    process.env.NODE_ENV = "production";
    delete process.env.ALLOW_AGENT_BYPASS;
    const prodAgentRes = await fetch(`${baseHttp}/api/jobs?agent=1`);
    assert.equal(prodAgentRes.status, 401);
    const prodAgentJson = await prodAgentRes.json();
    assert.equal(prodAgentJson.code, "AUTH_REQUIRED");

    const prodModeRes = await fetch(`${baseHttp}/api/jobs?mode=agent`);
    assert.equal(prodModeRes.status, 401);

    // 4. Explicit opt-in flag ALLOW_AGENT_BYPASS=true overrides only when requested
    process.env.ALLOW_AGENT_BYPASS = "true";
    const optInRes = await fetch(`${baseHttp}/api/jobs?agent=1`);
    assert.equal(optInRes.status, 200);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevAllowBypass === undefined) {
      delete process.env.ALLOW_AGENT_BYPASS;
    } else {
      process.env.ALLOW_AGENT_BYPASS = prevAllowBypass;
    }
    if (prevDbPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDbPath;
    }
    await new Promise((resolve) => server.close(resolve));
    closeLocalDatabase();
    rmSync(dir, { recursive: true, force: true });
  }
});
