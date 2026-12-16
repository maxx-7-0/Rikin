import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("metadata.json declares camera, microphone, and geolocation frame permissions", () => {
  const meta = JSON.parse(readFileSync(resolve(process.cwd(), "metadata.json"), "utf8"));
  assert.ok(Array.isArray(meta.requestFramePermissions));
  assert.ok(meta.requestFramePermissions.includes("camera"));
  assert.ok(meta.requestFramePermissions.includes("microphone"));
  assert.ok(meta.requestFramePermissions.includes("geolocation"));
});

test("Hono responses include Permissions-Policy for camera, microphone, and geolocation and attachment storage honors UPLOADS_DIR", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-perms-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");

  const { closeLocalDatabase, initDB, openLocalDatabase } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { resolveAttachmentsDir } = await import("../src/server/fsm-ai-ingestion.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);

  try {
    const res = await app.fetch(new Request("http://127.0.0.1/api/health"));
    assert.equal(res.status, 200);
    const policy = res.headers.get("permissions-policy") || "";
    assert.match(policy, /camera=\(self\)/);
    assert.match(policy, /microphone=\(self\)/);
    assert.match(policy, /geolocation=\(self\)/);

    assert.equal(resolveAttachmentsDir(), resolve(process.cwd(), process.env.UPLOADS_DIR, "attachments"));
  } finally {
    closeLocalDatabase();
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevUploads === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = prevUploads;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("camera helper builds constraint fallbacks, selects preferred lens, formats errors, and stops tracks", async () => {
  const {
    buildCameraConstraintCandidates,
    pickPreferredCamera,
    formatCameraErrorMessage,
    stopMediaStream,
  } = await import("../src/client/utils/camera.ts");

  const candidates = buildCameraConstraintCandidates("cam-usb-1", "environment");
  assert.equal(candidates.length, 4);
  assert.deepEqual(candidates[0].video.deviceId, { exact: "cam-usb-1" });
  assert.deepEqual(candidates[1].video.facingMode, { ideal: "environment" });
  assert.deepEqual(candidates[2].video.facingMode, { ideal: "user" });
  assert.equal(candidates[3].video, true);

  const rear = pickPreferredCamera(
    [
      { id: "front-1", label: "Front FaceTime HD Camera" },
      { id: "back-1", label: "Camera2 0, facing back" },
    ],
    "environment",
  );
  assert.equal(rear?.id, "back-1");

  const laptopFallback = pickPreferredCamera([{ id: "cam-0", label: "Integrated Webcam" }], "environment");
  assert.equal(laptopFallback?.id, "cam-0");

  assert.match(formatCameraErrorMessage({ name: "NotAllowedError", message: "Permission denied" }), /permission was blocked/i);
  assert.match(formatCameraErrorMessage({ name: "NotFoundError", message: "Requested device not found" }), /No camera hardware/i);
  assert.match(formatCameraErrorMessage({ name: "NotReadableError", message: "Could not start video source" }), /in use/i);

  let stopped = 0;
  const fakeStream = {
    getTracks: () => [
      { stop: () => { stopped += 1; } },
      { stop: () => { stopped += 1; } },
    ],
  };
  stopMediaStream(fakeStream);
  assert.equal(stopped, 2);
});
