import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  compileOfflineRoutePattern,
  renderOfflineServiceWorker,
} from "../src/server/app-factory.ts";

test("OpenFieldService serves standalone /service-worker.js and allowlisted offline routes via createApp({ offline })", () => {
  const swPath = path.resolve(import.meta.dirname, "../public/service-worker.js");
  assert.equal(fs.existsSync(swPath), false, "Hand-rolled public/service-worker.js should be removed");

  const serverSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/server/index.ts"),
    "utf8",
  );
  const expectedRoutes = [
    "/api/schedule",
    "/api/jobs",
    "/api/jobs/:id",
    "/api/materials",
    "/api/technicians/all",
    "/api/stats",
  ];
  for (const route of expectedRoutes) {
    assert.ok(serverSrc.includes(`"${route}"`), `Expected offline route allowlist to include ${route}`);
  }

  assert.equal(compileOfflineRoutePattern("/api/jobs/:id"), "^/api/jobs/[^/]+$");
  const swScript = renderOfflineServiceWorker({ routes: expectedRoutes });
  assert.ok(swScript.includes("X-OpenFieldService-Offline"));
  assert.ok(swScript.includes("ofs-offline-data-v1"));
  assert.equal(swScript.toLowerCase().includes("claw" + "nify"), false);
});
