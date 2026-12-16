import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRequestListener } from "@hono/node-server";

test("Mobile APK version helpers parse RikinNativeAndroid user-agent tokens and compare semver accurately", async () => {
  const {
    parseRikinNativeAndroidVersion,
    compareSemver,
    isValidMobileVersionString,
  } = await import("../src/shared/mobile-version.ts");

  assert.equal(
    parseRikinNativeAndroidVersion(
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 RikinNativeAndroid/1.0.5 Mobile Safari/537.36",
    ),
    "1.0.5",
  );
  assert.equal(parseRikinNativeAndroidVersion("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"), null);
  assert.equal(compareSemver("1.2.0", "1.0.5"), 1);
  assert.equal(compareSemver("1.2.0", "1.2.0"), 0);
  assert.equal(compareSemver("1.0.5", "1.2.0"), -1);
  assert.equal(compareSemver("1.10.0", "1.2.9"), 1);
  assert.equal(isValidMobileVersionString("1.0.0"), true);
  assert.equal(isValidMobileVersionString("2.14.3-beta.1"), true);
  assert.equal(isValidMobileVersionString("not-a-version"), false);
});

test("Mobile APK hosting: validation, atomic storage, public version transitions, auth gating & streaming", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-mobile-apk-"));
  const apkStoragePath = join(dir, "nested", "mobile", "rikin-locked.apk");
  const prevDbPath = process.env.DATABASE_PATH;
  const prevApkPath = process.env.MOBILE_APK_PATH;
  const prevAppUrl = process.env.APP_URL;

  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.MOBILE_APK_PATH = apkStoragePath;
  process.env.APP_URL = "https://field.example.test";

  const { closeLocalDatabase, initDB, openLocalDatabase, get } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureMobileSchema } = await import("../src/server/routes/mobile.ts");
  const {
    ensureAuthRbacSchema,
    createUserSession,
    unlockAdminSudoWindow,
    SESSION_COOKIE_NAME,
  } = await import("../src/server/lib/auth-store.ts");
  const { hashSecret } = await import("../src/server/lib/crypto.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();
  await ensureMobileSchema();

  const server = http.createServer(getRequestListener((request) => app.fetch(request)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Seed unlocked Admin, locked Admin, and non-admin Dispatcher user
    await fetch(`${baseUrl}/api/auth/me`);
    const adminUser = await get("SELECT id FROM users WHERE lower(username) = 'admin' LIMIT 1");
    assert.ok(adminUser?.id);

    const unlockedAdminSession = await createUserSession({
      userId: adminUser.id,
      userAgent: "test-unlocked-admin",
      ipAddress: "127.0.0.1",
    });
    await unlockAdminSudoWindow(unlockedAdminSession.sessionId);

    const lockedAdminSession = await createUserSession({
      userId: adminUser.id,
      userAgent: "test-locked-admin",
      ipAddress: "127.0.0.1",
    });

    const dispatcherRole = await get("SELECT id FROM roles WHERE lower(name) = 'dispatcher' LIMIT 1");
    assert.ok(dispatcherRole?.id);
    const pwHash = await hashSecret("disp1234");
    const dispatcherUser = await get(
      `INSERT INTO users (username, display_name, role_id, password_hash, is_active, must_change_password)
       VALUES ('tech.mobile', 'Mobile Technician', ?, ?, 1, 0) RETURNING id`,
      [dispatcherRole.id, pwHash],
    );
    const staffSession = await createUserSession({
      userId: dispatcherUser.id,
      userAgent: "RikinNativeAndroid/1.0.0",
      ipAddress: "127.0.0.1",
    });

    const unlockedAdminHeaders = {
      Cookie: `${SESSION_COOKIE_NAME}=${unlockedAdminSession.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
    };
    const lockedAdminHeaders = {
      Cookie: `${SESSION_COOKIE_NAME}=${lockedAdminSession.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
    };
    const staffHeaders = {
      Cookie: `${SESSION_COOKIE_NAME}=${staffSession.rawToken}`,
      "X-Requested-With": "XMLHttpRequest",
    };

    // ── 1. Initial public version & unprovisioned download gating ────────
    const initialVerRes = await fetch(`${baseUrl}/api/public/app-version`);
    assert.equal(initialVerRes.status, 200);
    const initialVer = await initialVerRes.json();
    assert.equal(initialVer.apkAvailable, false);
    assert.equal(initialVer.fileSizeBytes, 0);
    assert.equal(initialVer.nativeVersion, null);
    assert.equal(initialVer.downloadPath, "/api/mobile/app.apk");
    assert.equal(initialVer.publicOrigin, "https://field.example.test");

    // Unauthenticated APK download must be 401 JSON (even if ?agent=1 is appended)
    const unauthApkRes = await fetch(`${baseUrl}/api/mobile/app.apk`);
    assert.equal(unauthApkRes.status, 401);
    const unauthAgentRes = await fetch(`${baseUrl}/api/mobile/app.apk?agent=1`);
    assert.equal(unauthAgentRes.status, 401);

    // Authenticated APK download before upload returns 404 JSON
    const missingApkRes = await fetch(`${baseUrl}/api/mobile/app.apk`, { headers: staffHeaders });
    assert.equal(missingApkRes.status, 404);
    const missingApkBody = await missingApkRes.json();
    assert.equal(missingApkBody.error, "Android APK not provisioned for this workspace");

    // ── 2. Upload auth & validation checks ───────────────────────────────
    const validApkBytes = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from("rikin-test-android-apk-archive-payload-1234567890"),
    ]);

    const buildUploadForm = (filename, bytes, nativeVersion = "1.2.0", minSupportedVersion = "1.0.5") => {
      const form = new FormData();
      form.append("apk", new Blob([bytes], { type: "application/vnd.android.package-archive" }), filename);
      form.append("nativeVersion", nativeVersion);
      form.append("minSupportedVersion", minSupportedVersion);
      return form;
    };

    // Unauthenticated upload -> 401
    const unauthUploadRes = await fetch(`${baseUrl}/api/settings/mobile/apk`, {
      method: "POST",
      headers: { "X-Requested-With": "XMLHttpRequest" },
      body: buildUploadForm("app.apk", validApkBytes),
    });
    assert.equal(unauthUploadRes.status, 401);

    // Non-admin upload -> 403
    const staffUploadRes = await fetch(`${baseUrl}/api/settings/mobile/apk`, {
      method: "POST",
      headers: staffHeaders,
      body: buildUploadForm("app.apk", validApkBytes),
    });
    assert.equal(staffUploadRes.status, 403);

    // Locked Admin without Step-Up PIN -> 403
    const lockedUploadRes = await fetch(`${baseUrl}/api/settings/mobile/apk`, {
      method: "POST",
      headers: lockedAdminHeaders,
      body: buildUploadForm("app.apk", validApkBytes),
    });
    assert.equal(lockedUploadRes.status, 403);

    // Non-.apk extension -> 400
    const badExtRes = await fetch(`${baseUrl}/api/settings/mobile/apk`, {
      method: "POST",
      headers: unlockedAdminHeaders,
      body: buildUploadForm("app.zip", validApkBytes),
    });
    assert.equal(badExtRes.status, 400);

    // Invalid ZIP magic bytes -> 400
    const badMagicRes = await fetch(`${baseUrl}/api/settings/mobile/apk`, {
      method: "POST",
      headers: unlockedAdminHeaders,
      body: buildUploadForm("corrupt.apk", Buffer.from("NOT_A_ZIP_HEADER_APK")),
    });
    assert.equal(badMagicRes.status, 400);

    // Invalid version string -> 400
    const badVerRes = await fetch(`${baseUrl}/api/settings/mobile/apk`, {
      method: "POST",
      headers: unlockedAdminHeaders,
      body: buildUploadForm("app.apk", validApkBytes, "invalid-ver", "1.0.0"),
    });
    assert.equal(badVerRes.status, 400);

    // ── 3. Valid upload creates parent dirs, writes atomically & updates version ──
    const uploadRes = await fetch(`${baseUrl}/api/settings/mobile/apk`, {
      method: "POST",
      headers: unlockedAdminHeaders,
      body: buildUploadForm("rikin-field-release.apk", validApkBytes, "1.2.0", "1.0.5"),
    });
    assert.equal(uploadRes.status, 200);
    const uploadedMeta = await uploadRes.json();
    assert.equal(uploadedMeta.apkAvailable, true);
    assert.equal(uploadedMeta.nativeVersion, "1.2.0");
    assert.equal(uploadedMeta.minSupportedVersion, "1.0.5");
    assert.equal(uploadedMeta.originalFilename, "rikin-field-release.apk");
    assert.equal(uploadedMeta.fileSizeBytes, validApkBytes.byteLength);
    assert.ok(uploadedMeta.updatedAt);

    assert.equal(existsSync(apkStoragePath), true);
    assert.deepEqual(readFileSync(apkStoragePath), validApkBytes);
    const dirEntries = readdirSync(dirname(apkStoragePath));
    assert.deepEqual(dirEntries, ["rikin-locked.apk"]);

    const liveVerRes = await fetch(`${baseUrl}/api/public/app-version`);
    assert.equal(liveVerRes.status, 200);
    const liveVer = await liveVerRes.json();
    assert.equal(liveVer.apkAvailable, true);
    assert.equal(liveVer.nativeVersion, "1.2.0");
    assert.equal(liveVer.minSupportedVersion, "1.0.5");
    assert.equal(liveVer.fileSizeBytes, validApkBytes.byteLength);
    assert.equal(liveVer.downloadPath, "/api/mobile/app.apk");

    // ── 4. Authenticated staff download streams exact binary & headers ─────
    const downloadRes = await fetch(`${baseUrl}/api/mobile/app.apk`, { headers: staffHeaders });
    assert.equal(downloadRes.status, 200);
    assert.equal(downloadRes.headers.get("content-type"), "application/vnd.android.package-archive");
    assert.equal(downloadRes.headers.get("content-disposition"), 'attachment; filename="rikin-field.apk"');
    assert.equal(downloadRes.headers.get("content-length"), String(validApkBytes.byteLength));
    const downloadedBuf = Buffer.from(await downloadRes.arrayBuffer());
    assert.deepEqual(downloadedBuf, validApkBytes);

    // ── 5. Delete APK requires Admin + PIN & resets state cleanly ──────────
    const lockedDeleteRes = await fetch(`${baseUrl}/api/settings/mobile/apk`, {
      method: "DELETE",
      headers: lockedAdminHeaders,
    });
    assert.equal(lockedDeleteRes.status, 403);

    const deleteRes = await fetch(`${baseUrl}/api/settings/mobile/apk`, {
      method: "DELETE",
      headers: unlockedAdminHeaders,
    });
    assert.equal(deleteRes.status, 200);
    const deletedBody = await deleteRes.json();
    assert.equal(deletedBody.ok, true);
    assert.equal(deletedBody.apkAvailable, false);
    assert.equal(existsSync(apkStoragePath), false);

    const postDeleteVerRes = await fetch(`${baseUrl}/api/public/app-version`);
    assert.equal(postDeleteVerRes.status, 200);
    const postDeleteVer = await postDeleteVerRes.json();
    assert.equal(postDeleteVer.apkAvailable, false);
    assert.equal(postDeleteVer.fileSizeBytes, 0);

    const postDeleteDownloadRes = await fetch(`${baseUrl}/api/mobile/app.apk`, { headers: staffHeaders });
    assert.equal(postDeleteDownloadRes.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevApkPath === undefined) delete process.env.MOBILE_APK_PATH;
    else process.env.MOBILE_APK_PATH = prevApkPath;
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
    rmSync(dir, { recursive: true, force: true });
  }
});
