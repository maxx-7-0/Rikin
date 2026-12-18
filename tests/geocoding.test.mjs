import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";

import {
  extractZipOrCityFallback,
  geocodeAddressChain,
  normalizeUsAddress,
  RIKIN_GEO_USER_AGENT,
} from "../src/server/lib/geocoder.ts";

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function textResponse(body, status) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain" } });
}

test("normalizeUsAddress expands USPS street abbreviations and cleans commas without corrupting cities/states", () => {
  assert.equal(
    normalizeUsAddress("21 Skyler Vw Ln, Uniontown, PA 15401"),
    "21 Skyler View Lane, Uniontown, PA 15401",
  );
  assert.equal(
    normalizeUsAddress("21 Skyler Vw Ln Uniontown PA 15401"),
    "21 Skyler View Lane, Uniontown, PA 15401",
  );
  assert.equal(
    normalizeUsAddress("21 Skyler View Lane, Uniontown, PA 15401"),
    "21 Skyler View Lane, Uniontown, PA 15401",
  );
  assert.equal(
    normalizeUsAddress("100 St Charles Ave, St. Louis, MO 63101"),
    "100 St Charles Avenue, St. Louis, MO 63101",
  );
  assert.equal(
    normalizeUsAddress("400 Congress Ave., Austin, tx, 78701"),
    "400 Congress Avenue, Austin, TX 78701",
  );

  const fb = extractZipOrCityFallback("21 Skyler Vw Ln, Uniontown, PA 15401");
  assert.equal(fb.zip5, "15401");
  assert.equal(fb.city, "Uniontown");
  assert.equal(fb.state, "PA");
  assert.equal(fb.cityStateZip, "Uniontown, PA 15401");
});

test("geocodeAddressChain uses US Census Geocoder first when no Google key is set and parses y/x coordinates", async () => {
  const calls = [];
  const warnings = [];
  const mockFetch = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers || {} });
    assert.ok(String(url).startsWith("https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?"));
    assert.ok(String(url).includes("benchmark=Public_AR_Current"));
    assert.ok(String(url).includes("format=json"));
    assert.ok(String(url).includes(encodeURIComponent("21 Skyler View Lane, Uniontown, PA 15401")));
    return jsonResponse({
      result: {
        addressMatches: [
          {
            matchedAddress: "21 SKYLER VIEW LN, UNIONTOWN, PA, 15401",
            coordinates: { x: -79.72345, y: 39.90123 },
            tigerLine: { tigerLineId: "640123456" },
          },
        ],
      },
    });
  };

  const res = await geocodeAddressChain("21 Skyler Vw Ln, Uniontown, PA 15401", {
    fetchFn: mockFetch,
    logger: { warn: (m) => warnings.push(String(m)) },
  });

  assert.equal(res.found, true);
  assert.equal(res.provider, "census");
  assert.equal(res.approximate, false);
  assert.equal(res.lat, 39.90123);
  assert.equal(res.lng, -79.72345);
  assert.equal(res.place_id, "census:640123456");
  assert.equal(calls.length, 1);
  assert.equal(warnings.length, 0);
});

test("geocodeAddressChain tries Google first when configured, logs 429 quota, and falls back to Census -> OSM -> ZIP centroid", async () => {
  const calls = [];
  const warnings = [];
  const mockFetch = async (url, init) => {
    const s = String(url);
    calls.push({ url: s, headers: init?.headers || {} });

    if (s.startsWith("https://geocode.googleapis.com/")) {
      return textResponse('{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}', 429);
    }
    if (s.startsWith("https://geocoding.geo.census.gov/")) {
      return jsonResponse({ result: { addressMatches: [] } });
    }
    if (s.startsWith("https://nominatim.openstreetmap.org/")) {
      assert.equal(init?.headers?.["User-Agent"], RIKIN_GEO_USER_AGENT);
      return textResponse("Access blocked by rate limit", 403);
    }
    if (s.startsWith("https://api.zippopotam.us/us/15401")) {
      return jsonResponse({
        places: [
          {
            "place name": "Uniontown",
            "state abbreviation": "PA",
            latitude: "39.9001",
            longitude: "-79.7164",
          },
        ],
      });
    }
    return textResponse("unexpected url", 500);
  };

  const res = await geocodeAddressChain("21 Skyler Vw Ln, Uniontown, PA 15401", {
    googleKey: "test-google-key-should-not-be-logged",
    fetchFn: mockFetch,
    logger: { warn: (m) => warnings.push(String(m)) },
  });

  assert.equal(res.found, true);
  assert.equal(res.provider, "zip_centroid");
  assert.equal(res.approximate, true);
  assert.equal(res.quotaExceeded, true);
  assert.equal(res.lat, 39.9001);
  assert.equal(res.lng, -79.7164);
  assert.equal(calls.length, 4);

  // Verify server logs captured provider name, status code, and body snippet without leaking API key
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /provider=google status=429/);
  assert.equal(warnings[0].includes("test-google-key-should-not-be-logged"), false);
  assert.match(warnings[1], /provider=census status=200/);
  assert.match(warnings[2], /provider=osm status=403/);
  assert.match(warnings[2], /Access blocked by rate limit/);
});

test("geocodeAddressChain returns diagnostic error details when all upstream providers fail", async () => {
  const warnings = [];
  const mockFetch = async (url) => {
    const s = String(url);
    if (s.startsWith("https://geocoding.geo.census.gov/")) {
      return textResponse("Service temporarily unavailable", 503);
    }
    if (s.startsWith("https://nominatim.openstreetmap.org/")) {
      return textResponse("Too many requests", 429);
    }
    if (s.startsWith("https://api.zippopotam.us/")) {
      return textResponse("Not found", 404);
    }
    return textResponse("err", 500);
  };

  const res = await geocodeAddressChain("999 Nowhere Rd, Ghosttown, ZZ 00000", {
    fetchFn: mockFetch,
    logger: { warn: (m) => warnings.push(String(m)) },
  });

  assert.equal(res.found, false);
  assert.equal(res.lat, null);
  assert.equal(res.lng, null);
  assert.equal(res.provider, "none");
  assert.ok(res.error && res.error.includes("census: HTTP 503"));
  assert.ok(res.error && res.error.includes("osm: HTTP 429"));
  assert.ok(Array.isArray(res.providerErrors) && res.providerErrors.length >= 2);
  assert.ok(warnings.length >= 2);
});

test("POST /api/geo/geocode and POST /api/bridge/import-dispatch persist US Census coordinates cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-geo-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const origFetch = globalThis.fetch;
  process.env.DATABASE_PATH = join(dir, "rikin.db");

  const { initDB, openLocalDatabase, get } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureAuthRbacSchema, createUserSession, unlockAdminSudoWindow } = await import(
    "../src/server/lib/auth-store.ts"
  );
  const { ensureBridgeSchema } = await import("../src/server/routes/bridge.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureAuthRbacSchema();
  await ensureBridgeSchema();

  // Stub only external geocoder URLs; pass localhost requests straight through to real fetch
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.startsWith("https://geocoding.geo.census.gov/")) {
      return jsonResponse({
        result: {
          addressMatches: [
            {
              matchedAddress: "21 SKYLER VIEW LN, UNIONTOWN, PA, 15401",
              coordinates: { x: -79.72345, y: 39.90123 },
              tigerLine: { tigerLineId: "640123456" },
            },
          ],
        },
      });
    }
    if (
      urlStr.startsWith("https://nominatim.openstreetmap.org/") ||
      urlStr.startsWith("https://api.zippopotam.us/") ||
      urlStr.startsWith("https://geocode.googleapis.com/")
    ) {
      return jsonResponse([]);
    }
    return origFetch(input, init);
  };

  const server = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Trigger lazy migrations once
  await origFetch(`${baseUrl}/api/auth/me`);

  try {
    const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin'");
    const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
    assert.ok(adminUser);
    const adminSess = await createUserSession({
      userId: adminUser.id,
      ipAddress: "127.0.0.1",
      userAgent: "geo-test",
    });
    await unlockAdminSudoWindow(adminSess.sessionId);

    // 1. Direct POST /api/geo/geocode returns US Census coordinates
    const geoRes = await origFetch(`${baseUrl}/api/geo/geocode`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSess.rawToken}`,
      },
      body: JSON.stringify({ address: "21 Skyler Vw Ln, Uniontown, PA 15401" }),
    });
    assert.equal(geoRes.status, 200);
    const geoJson = await geoRes.json();
    assert.equal(geoJson.found, true);
    assert.equal(geoJson.provider, "census");
    assert.equal(geoJson.approximate, false);
    assert.equal(geoJson.lat, 39.90123);
    assert.equal(geoJson.lng, -79.72345);

    // 2. Enable Browser Bridge, generate token, and import a dispatch -> background auto-geocoding persists job coords
    const enableRes = await origFetch(`${baseUrl}/api/settings/bridge/toggle`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSess.rawToken}`,
      },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableRes.status, 200);

    const tokRes = await origFetch(`${baseUrl}/api/settings/bridge/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSess.rawToken}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(tokRes.status, 200);
    const { token: bridgeToken } = await tokRes.json();

    const impRes = await origFetch(`${baseUrl}/api/bridge/import-dispatch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bridgeToken}`,
      },
      body: JSON.stringify({
        dispatchNumber: "GEO-BRIDGE-1001",
        profileName: "ServicePower",
        customerName: "Claire Mercer",
        phone: "724-555-0191",
        address: "21 Skyler Vw Ln",
        city: "Uniontown",
        state: "PA",
        zip: "15401",
        brand: "Lg",
        model: "DLE8400BE",
        serial: "SN-GEO-1001",
        issueDescription: "No heat",
      }),
    });
    assert.equal(impRes.status, 200);
    const impJson = await impRes.json();
    assert.equal(impJson.ok, true);

    // Poll briefly for background auto-geocode persistence on the newly created job
    let persistedJob = null;
    for (let i = 0; i < 40; i++) {
      persistedJob = await get("SELECT lat, lng, place_id, geocoded_at FROM jobs WHERE id = ?", [impJson.jobId]);
      if (persistedJob && persistedJob.lat != null && persistedJob.lng != null) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(persistedJob);
    assert.equal(persistedJob.lat, 39.90123);
    assert.equal(persistedJob.lng, -79.72345);
    assert.equal(persistedJob.place_id, "census:640123456");
    assert.ok(persistedJob.geocoded_at);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise((resolve) => server.close(resolve));
    try {
      sqlite.close();
    } catch {
      // ignore
    }
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
