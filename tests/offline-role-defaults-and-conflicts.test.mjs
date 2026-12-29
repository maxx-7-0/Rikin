import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "rikin-offline-policy-"));
process.env.DATABASE_PATH = join(tempDir, "test.sqlite");
process.env.UPLOADS_DIR = join(tempDir, "uploads");
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_EMAIL = "admin@example.com";
process.env.ADMIN_PASSWORD = "AdminTestPassword123!";
process.env.ADMIN_PIN = "246810";

const {
  getOfflineStorageOverride,
  setOfflineStorageOverride,
  resetOfflineStorageOverride,
  resolveEffectiveOfflineStorage,
  shouldShowOfflineDisabledBanner,
  isNonStandaloneIosSafari,
  isSensitiveOfflineBlockedPath,
  isOfflineDataRequest,
  stripCostFieldsForCache,
  evaluateLogoutQueueAction,
  canCompleteSyncFirstLogout,
  requestPersistentStorage,
  OFFLINE_DEVICE_OVERRIDE_KEY,
} = await import("../src/client/offline.ts");

const {
  isTimestampNewer,
  extractNewOfflineNoteDelta,
  mergeStaleOfflineNote,
} = await import("../src/server/lib/offline-conflict.ts");

const { isSensitiveNoStoreApiPath } = await import("../src/server/middleware/permissions.ts");
const { getRawDatabase, run, get, query } = await import("../src/server/db.ts");
const { ensureAuthRbacSchema } = await import("../src/server/lib/auth-store.ts");
const { default: app } = await import("../src/server/index.ts");

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

async function loginAs(username, password) {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `Login failed for ${username}`);
  const cookie = res.headers.get("set-cookie")?.split(";")[0] || "";
  assert.ok(cookie.length > 0, "Expected session cookie");
  return { cookie, body: await res.json() };
}

test("Pure helpers: override precedence, reset, banner visibility, iOS Safari tip, persistence guard, logout guard, allowlist & cost stripping", async () => {
  const storage = createMemoryStorage();

  // Default mode is auto -> follows role default
  assert.equal(getOfflineStorageOverride(storage), "auto");
  assert.equal(resolveEffectiveOfflineStorage(true, "auto"), true);
  assert.equal(resolveEffectiveOfflineStorage(false, "auto"), false);

  // Explicit per-device overrides win over role default
  setOfflineStorageOverride("on", storage);
  assert.equal(getOfflineStorageOverride(storage), "on");
  assert.equal(resolveEffectiveOfflineStorage(false, getOfflineStorageOverride(storage)), true);

  setOfflineStorageOverride("off", storage);
  assert.equal(getOfflineStorageOverride(storage), "off");
  assert.equal(resolveEffectiveOfflineStorage(true, getOfflineStorageOverride(storage)), false);

  // Reset returns to auto
  resetOfflineStorageOverride(storage);
  assert.equal(storage.getItem(OFFLINE_DEVICE_OVERRIDE_KEY), null);
  assert.equal(getOfflineStorageOverride(storage), "auto");

  // Banner visibility rules
  assert.equal(
    shouldShowOfflineDisabledBanner({ roleDefault: false, offlineStorageEnabled: false, isFieldRoute: false }),
    false,
    "Desktop users whose role defaults to Off should not see Offline storage is off banner",
  );
  assert.equal(
    shouldShowOfflineDisabledBanner({ roleDefault: true, offlineStorageEnabled: false, isFieldRoute: false }),
    true,
    "Tech role default On with storage disabled should show banner",
  );
  assert.equal(
    shouldShowOfflineDisabledBanner({ roleDefault: false, offlineStorageEnabled: false, isFieldRoute: true }),
    true,
    "Field HUD route with storage disabled should always show banner",
  );
  assert.equal(
    shouldShowOfflineDisabledBanner({ roleDefault: true, offlineStorageEnabled: true, isFieldRoute: true }),
    false,
  );

  // iOS Safari non-standalone detection
  const iosSafariUa =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
  const iosChromeUa =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/123.0.0.0 Mobile/15E148 Safari/604.1";
  const desktopUa =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  assert.equal(isNonStandaloneIosSafari(iosSafariUa, false), true);
  assert.equal(isNonStandaloneIosSafari(iosSafariUa, true), false);
  assert.equal(isNonStandaloneIosSafari(iosChromeUa, false), false);
  assert.equal(isNonStandaloneIosSafari(desktopUa, false), false);

  // Safe Persistence API guard when navigator.storage is unavailable
  const persistStatus = await requestPersistentStorage();
  assert.ok(["granted", "standard", "unsupported"].includes(persistStatus));

  // Logout unsynced-queue guard logic
  assert.equal(evaluateLogoutQueueAction(0), "proceed");
  assert.equal(evaluateLogoutQueueAction(3), "confirm_modal");
  assert.equal(
    canCompleteSyncFirstLogout({ isOnline: false, remainingPending: 0, failedCount: 0, conflictCount: 0 }),
    false,
    "Offline Sync Now First must never auto-logout",
  );
  assert.equal(
    canCompleteSyncFirstLogout({ isOnline: true, remainingPending: 0, failedCount: 1, conflictCount: 0 }),
    false,
    "Failed item must keep Sign-Out modal open",
  );
  assert.equal(
    canCompleteSyncFirstLogout({ isOnline: true, remainingPending: 0, failedCount: 0, conflictCount: 1 }),
    false,
    "Conflict item must keep Sign-Out modal open",
  );
  assert.equal(
    canCompleteSyncFirstLogout({ isOnline: true, authFailed: true, remainingPending: 0, failedCount: 0, conflictCount: 0 }),
    false,
    "Auth expiry during sync must pause Sign-Out",
  );
  assert.equal(
    canCompleteSyncFirstLogout({ isOnline: true, remainingPending: 0, failedCount: 0, conflictCount: 0 }),
    true,
  );

  // Sensitive paths strictly blocked from offline cache & marked no-store
  for (const sensitivePath of [
    "/api/admin/roles",
    "/api/settings/payments",
    "/api/settings/ai",
    "/api/vault/status",
    "/api/stripe/status",
    "/api/payments",
    "/api/invoices",
    "/api/tickets/abc/payments",
    "/api/jobs/abc/payment-attempts",
    "/api/auth/me",
    "/api/audit-log",
  ]) {
    assert.equal(isSensitiveOfflineBlockedPath(sensitivePath), true, `Expected blocked: ${sensitivePath}`);
    assert.equal(isOfflineDataRequest("GET", sensitivePath), false, `Expected uncacheable: ${sensitivePath}`);
    assert.equal(isSensitiveNoStoreApiPath(sensitivePath), true, `Expected no-store: ${sensitivePath}`);
  }

  // Wholesale cost stripping for Cache Storage copies
  const scrubbed = stripCostFieldsForCache({
    id: "m1",
    name: "Igniter",
    unit_price: 85,
    unit_cost: 22.5,
    markup_pct: 277,
    margin_dollars: 62.5,
    nested: { supplier_cost: 19, part_number: "IG-100" },
  });
  assert.equal(scrubbed.unit_price, 85);
  assert.equal(scrubbed.nested.part_number, "IG-100");
  assert.equal("unit_cost" in scrubbed, false);
  assert.equal("markup_pct" in scrubbed, false);
  assert.equal("margin_dollars" in scrubbed, false);
  assert.equal("supplier_cost" in scrubbed.nested, false);
});

test("Pure note auto-merge helper: strips shared prefix, prevents duplicate paragraphs, and guards retries", () => {
  assert.equal(isTimestampNewer("2026-12-28 15:05:00", "2026-12-28 15:00:00"), true);
  assert.equal(isTimestampNewer("2026-12-28 15:00:00", "2026-12-28 15:05:00"), false);
  assert.equal(isTimestampNewer("2026-12-28T15:05:00.000Z", "2026-12-28 15:00:00"), true);

  // Shared prefix stripped cleanly against base note (full-textarea edit)
  const delta = extractNewOfflineNoteDelta(
    "Line 1\nDispatcher added gate code 4421.",
    "Line 1\nTech replaced igniter.",
    "Line 1",
  );
  assert.equal(delta, "Tech replaced igniter.");

  const merged1 = mergeStaleOfflineNote({
    serverNote: "Line 1\nDispatcher added gate code 4421.",
    clientNote: "Line 1\nTech replaced igniter.",
    baseNote: "Line 1",
    authorName: "tech1",
    timestampIso: "2026-12-28T15:10:00.000Z",
    mutationId: "mut-12345678-abcd",
  });
  assert.equal(merged1.appended, true);
  assert.ok(merged1.merged.includes("Dispatcher added gate code 4421."));
  assert.ok(merged1.merged.includes("Tech replaced igniter."));
  assert.ok(merged1.merged.includes("Offline edit by tech1"));
  // Ensure "Line 1" appears only once!
  assert.equal((merged1.merged.match(/Line 1/g) || []).length, 1);

  // Retry with same mutationId does NOT duplicate the note
  const mergedRetry = mergeStaleOfflineNote({
    serverNote: merged1.merged,
    clientNote: "Line 1\nTech replaced igniter.",
    baseNote: "Line 1",
    authorName: "tech1",
    timestampIso: "2026-12-28T15:10:00.000Z",
    mutationId: "mut-12345678-abcd",
  });
  assert.equal(mergedRetry.appended, false);
  assert.equal(mergedRetry.duplicateSkipped, true);
  assert.equal(mergedRetry.merged, merged1.merged);
});

test("Integration: role defaults, /api/auth/me, admin CRUD, no-store headers, and offline note/status conflicts", async () => {
  getRawDatabase();
  await ensureAuthRbacSchema();

  // Seeded built-in role defaults: Admin/Dispatcher OFF, Technician ON
  const rolesRows = await query("SELECT name, is_system, default_offline_storage FROM roles");
  const byName = new Map(rolesRows.map((r) => [r.name.toLowerCase(), Number(r.default_offline_storage)]));
  assert.equal(byName.get("admin"), 0, "Admin default_offline_storage must be 0");
  assert.equal(byName.get("dispatcher"), 0, "Dispatcher default_offline_storage must be 0");
  assert.equal(byName.get("technician"), 1, "Technician default_offline_storage must be 1");

  // Login as admin & verify /api/auth/me exposes default_offline_storage
  const admin = await loginAs("admin", "AdminTestPassword123!");
  const meRes = await app.request("/api/auth/me", {
    headers: { Cookie: admin.cookie },
  });
  assert.equal(meRes.status, 200);
  assert.match(meRes.headers.get("cache-control") || "", /no-store/i);
  const meJson = await meRes.json();
  assert.equal(meJson.default_offline_storage, false);
  assert.equal(meJson.user.defaultOfflineStorage, false);

  // Unlock admin PIN and toggle a custom role's default_offline_storage
  const pinRes = await app.request("/api/auth/verify-admin-pin", {
    method: "POST",
    headers: { Cookie: admin.cookie, "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ pin: "246810" }),
  });
  assert.equal(pinRes.status, 200);

  const rolesRes = await app.request("/api/admin/roles", {
    headers: { Cookie: admin.cookie },
  });
  assert.equal(rolesRes.status, 200);
  assert.match(rolesRes.headers.get("cache-control") || "", /no-store/i);

  const createRoleRes = await app.request("/api/admin/roles", {
    method: "POST",
    headers: { Cookie: admin.cookie, "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ name: "Seasonal Field", description: "Temp tech role", default_offline_storage: true }),
  });
  assert.equal(createRoleRes.status, 201);
  const createdRole = (await createRoleRes.json()).role;
  assert.equal(createdRole.default_offline_storage, true);

  const updateRoleRes = await app.request(`/api/admin/roles/${createdRole.id}`, {
    method: "PUT",
    headers: { Cookie: admin.cookie, "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ default_offline_storage: false }),
  });
  assert.equal(updateRoleRes.status, 200);
  assert.equal((await updateRoleRes.json()).role.default_offline_storage, false);

  // Sensitive endpoints emit Cache-Control: no-store
  for (const path of ["/api/settings/payments", "/api/invoices", "/api/audit-log"]) {
    const res = await app.request(path, { headers: { Cookie: admin.cookie } });
    assert.match(
      res.headers.get("cache-control") || "",
      /no-store/i,
      `Expected Cache-Control: no-store on ${path} (status ${res.status})`,
    );
  }

  // Wholesale cost response for Admin emits Cache-Control: no-store when cost fields are present
  await app.request("/api/materials", {
    method: "POST",
    headers: { Cookie: admin.cookie, "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ name: "Capacitor 45/5", sku: "CAP-455", unit_cost: 14.25, unit_price: 68 }),
  });
  const matRes = await app.request("/api/materials", { headers: { Cookie: admin.cookie } });
  assert.equal(matRes.status, 200);
  assert.match(
    matRes.headers.get("cache-control") || "",
    /no-store/i,
    "Admin GET /api/materials containing unit_cost must emit Cache-Control: no-store",
  );

  // Reconnect conflict handling on PUT /api/jobs/:id (stale note merge + status conflict preserved)
  const custRes = await app.request("/api/customers", {
    method: "POST",
    headers: { Cookie: admin.cookie, "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ name: "Conflict Test Customer", phone: "555-0100" }),
  });
  const custId = (await custRes.json()).id;
  const jobRes = await app.request("/api/jobs", {
    method: "POST",
    headers: { Cookie: admin.cookie, "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({
      customer_id: custId,
      scheduled_date: "2026-12-28",
      status: "scheduled",
      notes: "Initial note",
    }),
  });
  assert.equal(jobRes.status, 201);
  const jobId = (await jobRes.json()).id;

  // Simulate newer online edit by dispatcher
  await run(
    "UPDATE jobs SET status = 'confirmed', notes = ?, updated_at = '2026-12-28 16:00:00' WHERE id = ?",
    ["Initial note\nDispatcher confirmed arrival window.", jobId],
  );

  // Replay stale offline edit with older base_updated_at
  const replayPayload = {
    status: "in_progress",
    notes: "Initial note\nTech found blown fuse.",
    base_updated_at: "2026-12-28 15:00:00",
    base_notes: "Initial note",
    client_mutation_id: "offline-replay-0001",
    offline_edited_at: "2026-12-28T15:30:00.000Z",
  };
  const replayRes = await app.request(`/api/jobs/${jobId}`, {
    method: "PUT",
    headers: { Cookie: admin.cookie, "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify(replayPayload),
  });
  assert.equal(replayRes.status, 200);
  const replayJson = await replayRes.json();
  assert.equal(replayJson.sync_conflict, true);
  assert.equal(replayJson.conflicts.length, 1);
  assert.equal(replayJson.conflicts[0].field, "status");
  assert.equal(replayJson.conflicts[0].server_value, "confirmed");
  assert.equal(replayJson.conflicts[0].client_value, "in_progress");
  assert.deepEqual(replayJson.merged_note_fields, ["notes"]);

  const dbJob = await get("SELECT status, notes, has_sync_conflict FROM jobs WHERE id = ?", [jobId]);
  assert.equal(dbJob.status, "confirmed", "Online status must NOT be clobbered by stale offline status");
  assert.equal(dbJob.has_sync_conflict, 1, "has_sync_conflict flag must be set");
  assert.ok(dbJob.notes.includes("Dispatcher confirmed arrival window."));
  assert.ok(dbJob.notes.includes("Tech found blown fuse."));
  assert.equal((dbJob.notes.match(/Initial note/g) || []).length, 1, "Shared prefix must not duplicate");

  // Retrying the same replay payload (even with a different header/no middleware key) must NOT duplicate notes
  const replay2 = await app.request(`/api/jobs/${jobId}`, {
    method: "PUT",
    headers: { Cookie: admin.cookie, "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify(replayPayload),
  });
  assert.equal(replay2.status, 200);
  const dbJobAfterRetry = await get("SELECT notes FROM jobs WHERE id = ?", [jobId]);
  assert.equal(
    (dbJobAfterRetry.notes.match(/Tech found blown fuse\./g) || []).length,
    1,
    "Retried replay must not duplicate offline note",
  );

  // Allow fire-and-forget realtime event writes to settle cleanly before removing temp DB
  await new Promise((r) => setTimeout(r, 150));

  // Cleanup temp directory on exit
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore Windows/SQLite busy handle
  }
});
