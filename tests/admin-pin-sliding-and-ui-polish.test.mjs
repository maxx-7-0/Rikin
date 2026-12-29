import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "rikin-admin-pin-pass-c-"));
process.env.DATABASE_PATH = join(tempDir, "test.sqlite");
process.env.UPLOADS_DIR = join(tempDir, "uploads");
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_EMAIL = "admin@example.com";
process.env.ADMIN_PASSWORD = "AdminTestPassword123!";
process.env.ADMIN_PIN = "246810";
process.env.CORS_ALLOWED_ORIGINS = "https://field.example.test";

const { ADMIN_STEP_UP_MINUTES } = await import("../src/server/lib/auth-store.ts");
const { get, run } = await import("../src/server/db.ts");
const { default: app } = await import("../src/server/index.ts");
const { formatAdminPinCountdown } = await import("../src/client/hooks/use-admin-pin-countdown.ts");
const { markAdminPinLocked, isAdminPinLockEpochCurrent } = await import("../src/client/api.ts");
const { formatCurrency, formatCents } = await import("../src/client/utils/billing-format.ts");
const { resolveSettingsRoute } = await import("../src/client/settings-nav.ts");

async function loginAdmin() {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin" },
    body: JSON.stringify({ username: "admin", password: "AdminTestPassword123!" }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie")?.split(";")[0] || "";
  assert.ok(cookie.length > 0, "Expected session cookie");
  return cookie;
}

test("ADMIN_STEP_UP_MINUTES is 20 and sliding window refreshes only on step-up-protected routes", async () => {
  assert.equal(ADMIN_STEP_UP_MINUTES, 20);
  const cookie = await loginAdmin();

  // 1. Unlock Admin PIN -> 20-minute window with matching adminUnlockedUntil + expires_at + header
  const beforeUnlock = Date.now();
  const unlockRes = await app.request("/api/auth/verify-admin-pin", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "Rikin",
      Cookie: cookie,
      Origin: "https://field.example.test",
    },
    body: JSON.stringify({ pin: "246810" }),
  });
  assert.equal(unlockRes.status, 200);
  const unlockBody = await unlockRes.json();
  const unlockHeader = unlockRes.headers.get("X-Admin-Unlocked-Until");
  assert.equal(unlockBody.adminUnlocked, true);
  assert.ok(unlockBody.adminUnlockedUntil);
  assert.equal(unlockBody.expires_at, unlockBody.adminUnlockedUntil);
  assert.equal(unlockHeader, unlockBody.adminUnlockedUntil);
  assert.match(unlockRes.headers.get("Access-Control-Expose-Headers") || "", /X-Admin-Unlocked-Until/i);

  const initialExpiryMs = Date.parse(unlockBody.adminUnlockedUntil);
  const expectedMin = beforeUnlock + 19 * 60 * 1000;
  const expectedMax = beforeUnlock + 21 * 60 * 1000;
  assert.ok(initialExpiryMs >= expectedMin && initialExpiryMs <= expectedMax, "Initial TTL should be ~20 minutes");

  // 2. Backdate admin_unlocked_until to +2 minutes to prove sliding refresh vs non-refresh
  const twoMinAhead = new Date(Date.now() + 2 * 60 * 1000).toISOString();
  await run("UPDATE user_sessions SET admin_unlocked_until = ?", [twoMinAhead]);

  // 3. Regular non-step-up GET /api/auth/me must NOT extend admin_unlocked_until or emit header
  const meRes = await app.request("/api/auth/me", {
    method: "GET",
    headers: { "X-Requested-With": "Rikin", Cookie: cookie },
  });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.headers.get("X-Admin-Unlocked-Until"), null);
  const meBody = await meRes.json();
  assert.equal(meBody.adminUnlocked, true);
  assert.equal(meBody.adminUnlockedUntil, twoMinAhead);
  assert.equal(meBody.expires_at, twoMinAhead);

  // 4. Verified step-up-protected admin endpoint MUST extend window back to ~20m and emit header
  const stepUpBefore = Date.now();
  const rolesRes = await app.request("/api/admin/roles", {
    method: "GET",
    headers: {
      "X-Requested-With": "Rikin",
      Cookie: cookie,
      Origin: "https://field.example.test",
    },
  });
  assert.equal(rolesRes.status, 200);
  const refreshedHeader = rolesRes.headers.get("X-Admin-Unlocked-Until");
  assert.ok(refreshedHeader, "Expected X-Admin-Unlocked-Until on verified step-up request");
  assert.match(rolesRes.headers.get("Access-Control-Expose-Headers") || "", /X-Admin-Unlocked-Until/i);
  const refreshedMs = Date.parse(refreshedHeader);
  assert.ok(
    refreshedMs > Date.parse(twoMinAhead) + 15 * 60 * 1000,
    "Step-up request must slide expiry forward to ~20 minutes",
  );
  assert.ok(refreshedMs >= stepUpBefore + 19 * 60 * 1000);

  // Verify DB matches refreshed header
  const row = await get("SELECT admin_unlocked_until FROM user_sessions LIMIT 1");
  assert.equal(row?.admin_unlocked_until, refreshedHeader);

  // 5. Lock Admin PIN must immediately clear DB, NOT emit X-Admin-Unlocked-Until, and block subsequent step-up
  const lockRes = await app.request("/api/auth/lock-admin-pin", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "Rikin", Cookie: cookie },
    body: JSON.stringify({}),
  });
  assert.equal(lockRes.status, 200);
  assert.equal(lockRes.headers.get("X-Admin-Unlocked-Until"), null);

  const lockedRow = await get("SELECT admin_unlocked_until FROM user_sessions LIMIT 1");
  assert.equal(lockedRow?.admin_unlocked_until, null);

  const deniedRes = await app.request("/api/admin/roles", {
    method: "GET",
    headers: { "X-Requested-With": "Rikin", Cookie: cookie },
  });
  assert.equal(deniedRes.status, 403);
  const deniedBody = await deniedRes.json();
  assert.equal(deniedBody.code, "ADMIN_PIN_REQUIRED");
});

test("Countdown formatting, lock-epoch race guard, 2FA banner deep link, and Settings/Admin currency formatting", () => {
  const now = Date.parse("2026-12-28T12:00:00.000Z");

  const eighteenMin = formatAdminPinCountdown(true, new Date(now + 17 * 60_000 + 20_000).toISOString(), now);
  assert.equal(eighteenMin.active, true);
  assert.equal(eighteenMin.badgeLabel, "Admin Unlocked (18m)");
  assert.equal(eighteenMin.sidebarLabel, "Admin Unlocked (18m) · Lock");
  assert.equal(eighteenMin.expired, false);

  const underOneMin = formatAdminPinCountdown(true, new Date(now + 25_000).toISOString(), now);
  assert.equal(underOneMin.active, true);
  assert.equal(underOneMin.badgeLabel, "Admin Unlocked (<1m)");
  assert.equal(underOneMin.sidebarLabel, "Admin Unlocked (<1m) · Lock");

  const expired = formatAdminPinCountdown(true, new Date(now - 1000).toISOString(), now);
  assert.equal(expired.active, false);
  assert.equal(expired.expired, true);
  assert.equal(expired.sidebarLabel, "Unlock Admin PIN");

  // Lock-epoch race guard invalidates older in-flight responses immediately after Lock
  const beforeEpoch = markAdminPinLocked();
  assert.equal(isAdminPinLockEpochCurrent(beforeEpoch), true);
  const afterEpoch = markAdminPinLocked();
  assert.equal(isAdminPinLockEpochCurrent(beforeEpoch), false);
  assert.equal(isAdminPinLockEpochCurrent(afterEpoch), true);

  // 2FA banner deep link resolves cleanly to /settings/account
  const accountRoute = resolveSettingsRoute("account", "");
  assert.equal(accountRoute.kind, "settings");
  assert.equal(accountRoute.tab, "account");
  assert.equal(accountRoute.needsRedirect, false);

  const aliasRoute = resolveSettingsRoute("account-security", "");
  assert.equal(aliasRoute.kind, "settings");
  assert.equal(aliasRoute.tab, "account");

  const settingsViewSrc = readFileSync(join(process.cwd(), "src/client/components/settings-view.tsx"), "utf8");
  assert.match(settingsViewSrc, /navigateToPath\("\/settings\/account"\)/);
  assert.match(settingsViewSrc, /Recommended for Administrators:/);

  // Currency formatter emits thousands separators and Settings/Admin components avoid manual .toFixed(2) currency strings
  assert.equal(formatCurrency(1234.5, "$"), "$1,234.50");
  assert.equal(formatCents(454750, "$"), "$4,547.50");

  const auditSrc = readFileSync(
    join(process.cwd(), "src/client/components/settings/unified-audit-log-section.tsx"),
    "utf8",
  );
  assert.doesNotMatch(auditSrc, /\.toFixed\(2\)/);
  assert.match(auditSrc, /formatCents/);

  const serviceTypesSrc = readFileSync(
    join(process.cwd(), "src/client/components/service-type-list.tsx"),
    "utf8",
  );
  assert.doesNotMatch(serviceTypesSrc, /default_price\.toFixed\(2\)/);
  assert.match(serviceTypesSrc, /formatCurrency/);
});

test.after(() => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
});
