import { OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { DBEnv } from "../db.js";
import { get, query, run } from "../db.js";
import { ensurePartUnitsSchema } from "../fsm-part-units.js";
import { checkPermission, getSessionFromContext, isAgentBypassRequest } from "../middleware/permissions.js";

type Env = { Bindings: DBEnv };

export const tutorialApp = new OpenAPIHono<Env>();

export type TutorialTrackKey = "technician" | "dispatcher" | "admin";
const ALL_TRACKS: TutorialTrackKey[] = ["technician", "dispatcher", "admin"];

let tutorialSchemaReady = false;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function ensureTutorialSchema(): Promise<void> {
  if (tutorialSchemaReady) return;
  await ensurePartUnitsSchema();
  await ensureColumn("customers", "is_demo", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("customers", "demo_owner_user_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("jobs", "is_demo", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("jobs", "demo_owner_user_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("materials", "is_demo", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("materials", "demo_owner_user_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("part_units", "is_demo", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("part_units", "demo_owner_user_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("sites", "is_demo", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("sites", "demo_owner_user_id", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("assets", "is_demo", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("assets", "demo_owner_user_id", "TEXT NOT NULL DEFAULT ''");

  await run(`
    CREATE TABLE IF NOT EXISTS tutorial_progress (
      user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      is_enabled INTEGER NOT NULL DEFAULT 1,
      completed_tracks_json TEXT NOT NULL DEFAULT '[]',
      active_track TEXT NOT NULL DEFAULT '',
      banner_dismissed INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_customers_is_demo ON customers(is_demo, demo_owner_user_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_jobs_is_demo ON jobs(is_demo, demo_owner_user_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_materials_is_demo ON materials(is_demo, demo_owner_user_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_part_units_is_demo ON part_units(is_demo, demo_owner_user_id)");
  tutorialSchemaReady = true;
}

// ── Workspace Toggle Helpers ────────────────────────────────────────

export async function isWorkspaceTutorialModeEnabled(): Promise<boolean> {
  await ensureTutorialSchema();
  const row = await get<{ value: string }>(
    "SELECT value FROM app_settings WHERE key = 'tutorial_mode_enabled'",
  );
  if (!row) return true; // Enabled by default so new staff see onboarding banner until Admin turns it off
  const v = row.value.trim().toLowerCase();
  return v !== "false" && v !== "0" && v !== "off";
}

async function setWorkspaceTutorialModeEnabled(enabled: boolean): Promise<void> {
  await run(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES ('tutorial_mode_enabled', ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [enabled ? "true" : "false"],
  );
}

// ── Active-Learner Demo Visibility Helper ───────────────────────────

/**
 * Returns the authenticated user's ID if and only if:
 *  1. Workspace Tutorial Mode is enabled, AND
 *  2. The user currently has an active tutorial session (`active_track != ''`).
 *
 * Used by standard list endpoints (jobs, customers, materials, part-units, assets)
 * so `is_demo = 1` records are ONLY visible to the active learner and hidden from
 * all other staff. Analytics, KPIs, stock counts, and CSV exports ALWAYS exclude `is_demo = 1`.
 */
export async function getActiveDemoOwnerForRequest(c: Context): Promise<string | null> {
  try {
    await ensureTutorialSchema();
    const session = await getSessionFromContext(c);
    if (!session?.userId) return null;
    const enabled = await isWorkspaceTutorialModeEnabled();
    if (!enabled) return null;
    const prog = await get<{ active_track: string }>(
      "SELECT active_track FROM tutorial_progress WHERE user_id = ?",
      [session.userId],
    );
    if (!prog?.active_track) return null;
    return session.userId;
  } catch {
    return null;
  }
}

// ── Progress Parsing & Role Mapping ─────────────────────────────────

function parseCompletedTracks(raw: unknown): TutorialTrackKey[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((t): t is TutorialTrackKey => ALL_TRACKS.includes(t as TutorialTrackKey));
  } catch {
    return [];
  }
}

function resolveDefaultTrack(role?: string, isSystemAdmin?: boolean): TutorialTrackKey {
  if (isSystemAdmin || role === "admin") return "admin";
  if (role === "technician") return "technician";
  return "dispatcher";
}

function resolveAllowedTracks(role?: string, isSystemAdmin?: boolean): TutorialTrackKey[] {
  if (isSystemAdmin || role === "admin") {
    return ["admin", "dispatcher", "technician"];
  }
  return [resolveDefaultTrack(role, isSystemAdmin)];
}

async function getOrCreateUserProgress(userId: string) {
  await run(
    "INSERT OR IGNORE INTO tutorial_progress (user_id, is_enabled, completed_tracks_json, active_track, banner_dismissed) VALUES (?, 1, '[]', '', 0)",
    [userId],
  );
  const row = await get<{
    user_id: string;
    is_enabled: number;
    completed_tracks_json: string;
    active_track: string;
    banner_dismissed: number;
    updated_at: string;
  }>("SELECT * FROM tutorial_progress WHERE user_id = ?", [userId]);

  return {
    user_id: userId,
    is_enabled: Number(row?.is_enabled ?? 1) === 1,
    completed_tracks: parseCompletedTracks(row?.completed_tracks_json),
    active_track: (ALL_TRACKS.includes((row?.active_track || "") as TutorialTrackKey)
      ? row?.active_track
      : "") as TutorialTrackKey | "",
    banner_dismissed: Number(row?.banner_dismissed ?? 0) === 1,
    updated_at: row?.updated_at || "",
  };
}

// ── Isolated Demo Sandbox Seeder & Cleanup ──────────────────────────

export interface DemoSandboxSummary {
  customer_id: string | null;
  asset_id: string | null;
  job_id: string | null;
  job_identifier: string | null;
  material_id: string | null;
  part_unit_id: string | null;
  part_unit_code: string | null;
}

async function getDemoSummaryForUser(userId: string): Promise<DemoSandboxSummary> {
  const [cust, asset, job, mat, pu] = await Promise.all([
    get<{ id: string }>(
      "SELECT id FROM customers WHERE is_demo = 1 AND demo_owner_user_id = ? ORDER BY created_at ASC LIMIT 1",
      [userId],
    ),
    get<{ id: string }>(
      "SELECT id FROM assets WHERE is_demo = 1 AND demo_owner_user_id = ? ORDER BY created_at ASC LIMIT 1",
      [userId],
    ),
    get<{ id: string; identifier: string }>(
      "SELECT id, identifier FROM jobs WHERE is_demo = 1 AND demo_owner_user_id = ? ORDER BY created_at ASC LIMIT 1",
      [userId],
    ),
    get<{ id: string }>(
      "SELECT id FROM materials WHERE is_demo = 1 AND demo_owner_user_id = ? ORDER BY created_at ASC LIMIT 1",
      [userId],
    ),
    get<{ id: string; unit_code: string }>(
      "SELECT id, unit_code FROM part_units WHERE is_demo = 1 AND demo_owner_user_id = ? ORDER BY created_at ASC LIMIT 1",
      [userId],
    ),
  ]);

  return {
    customer_id: cust?.id ?? null,
    asset_id: asset?.id ?? null,
    job_id: job?.id ?? null,
    job_identifier: job?.identifier ?? null,
    material_id: mat?.id ?? null,
    part_unit_id: pu?.id ?? null,
    part_unit_code: pu?.unit_code ?? null,
  };
}

/**
 * Seeds a self-contained, learner-scoped demo sandbox (`is_demo = 1`) without
 * ever incrementing `_meta.job_counter` or `_meta.part_unit_counter`.
 */
export async function seedDemoSandboxForUser(params: {
  userId: string;
  technicianId: string | null;
}): Promise<DemoSandboxSummary> {
  await ensureTutorialSchema();
  const existing = await getDemoSummaryForUser(params.userId);
  if (existing.customer_id && existing.job_id && existing.material_id && existing.part_unit_id) {
    return existing;
  }

  const shortTag = params.userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 4).toUpperCase() || "USR1";

  // 1. Demo Customer
  let customerId = existing.customer_id;
  if (!customerId) {
    const cust = await get<{ id: string }>(
      `INSERT INTO customers (name, email, phone, address, city, state, zip, notes, is_demo, demo_owner_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
       RETURNING id`,
      [
        "DEMO — Avery Brooks",
        "avery.demo@example.com",
        "(555) 010-2040",
        "410 Demo Oak Ln",
        "Austin",
        "TX",
        "78701",
        "Isolated tutorial sandbox customer. Safe to edit or delete.",
        params.userId,
      ],
    );
    customerId = cust!.id;
  }

  // 2. Demo Site + Equipment / Asset
  let assetId = existing.asset_id;
  if (!assetId && customerId) {
    let siteRow = await get<{ id: string }>(
      "SELECT id FROM sites WHERE customer_id = ? AND is_demo = 1 AND demo_owner_user_id = ? LIMIT 1",
      [customerId, params.userId],
    );
    if (!siteRow) {
      siteRow = await get<{ id: string }>(
        `INSERT INTO sites (customer_id, name, address, contact_name, contact_phone, access_instructions, is_demo, demo_owner_user_id)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)
         RETURNING id`,
        [
          customerId,
          "DEMO Residence — Kitchen",
          "410 Demo Oak Ln, Austin, TX 78701",
          "Avery Brooks",
          "(555) 010-2040",
          "Side gate unlocked; demo sandbox property.",
          params.userId,
        ],
      );
    }
    if (siteRow?.id) {
      const asset = await get<{ id: string }>(
        `INSERT INTO assets (customer_id, site_id, name, manufacturer, model, serial_number, status, notes, is_demo, demo_owner_user_id)
         VALUES (?, ?, ?, ?, ?, ?, 'in_service', ?, 1, ?)
         RETURNING id`,
        [
          customerId,
          siteRow.id,
          "DEMO Smart Refrigerator",
          "LG",
          "LRFXS2503S",
          `DEMO-SN-${shortTag}`,
          "Sample appliance unit for Guided Tutorial inspection.",
          params.userId,
        ],
      );
      assetId = asset?.id ?? null;
    }
  }

  // 3. Pick technician (learner's linked tech if available, else first active tech)
  let assignedTechId = params.technicianId;
  if (!assignedTechId) {
    const tech = await get<{ id: string }>("SELECT id FROM technicians WHERE active = 1 ORDER BY name ASC LIMIT 1");
    assignedTechId = tech?.id ?? null;
  }
  const svcType = await get<{ id: string }>("SELECT id FROM service_types ORDER BY name ASC LIMIT 1");

  // 4. Demo Job (strictly DEMO-JOB-* identifier; never touches _meta.job_counter)
  let jobId = existing.job_id;
  let jobIdentifier = existing.job_identifier;
  if (!jobId && customerId) {
    const baseIdentifier = "DEMO-JOB-01";
    const taken = await get<{ id: string }>("SELECT id FROM jobs WHERE identifier = ?", [baseIdentifier]);
    const identifier = taken ? `DEMO-JOB-${shortTag}` : baseIdentifier;
    const today = new Date().toISOString().split("T")[0];
    const job = await get<{ id: string; identifier: string }>(
      `INSERT INTO jobs (identifier, customer_id, asset_id, technician_id, service_type_id, status, priority, scheduled_date, scheduled_time, duration, price, address, notes, is_demo, demo_owner_user_id)
       VALUES (?, ?, ?, ?, ?, 'confirmed', 'high', ?, '10:00', 60, 225, ?, ?, 1, ?)
       RETURNING id, identifier`,
      [
        identifier,
        customerId,
        assetId,
        assignedTechId,
        svcType?.id ?? null,
        today,
        "410 Demo Oak Ln, Austin, TX 78701",
        "Guided Tutorial demo work order — inspect equipment, scan DEMO-P-0001, and mark complete.",
        params.userId,
      ],
    );
    jobId = job!.id;
    jobIdentifier = job!.identifier;

    // Attach an existing active tag (if available) so tag badges & Dispatch tag filters work immediately
    const activeTags = await query<{ id: string; allowed_entities_json: string }>(
      "SELECT id, COALESCE(allowed_entities_json, '[]') AS allowed_entities_json FROM tags WHERE is_active = 1 ORDER BY sort_order ASC, created_at ASC LIMIT 10",
    );
    const jobTag = activeTags.find((t) => {
      try {
        const arr = JSON.parse(t.allowed_entities_json || "[]");
        return !Array.isArray(arr) || arr.length === 0 || arr.includes("job");
      } catch {
        return true;
      }
    });
    if (jobTag) {
      await run(
        "INSERT OR IGNORE INTO entity_tags (tag_id, entity_type, entity_id) VALUES (?, 'job', ?)",
        [jobTag.id, jobId],
      );
    }
  }

  // 5. Demo Material (`materials`) — excluded from real stock counts
  let materialId = existing.material_id;
  if (!materialId) {
    const mat = await get<{ id: string }>(
      `INSERT INTO materials (part_code, name, sku, part_number, supplier, unit, unit_cost, in_stock, is_demo, demo_owner_user_id)
       VALUES ('DEMO-MAT', 'DEMO Dual Run Capacitor (45/5 uF)', 'DEMO-CAP-45', 'DEMO-W10876600', 'Demo Supply Co', 'ea', 24.0, 1, 1, ?)
       RETURNING id`,
      [params.userId],
    );
    materialId = mat!.id;
  }

  // 6. Demo Serialized Part Unit (`DEMO-P-0001`) — NEVER touches _meta.part_unit_counter!
  let partUnitId = existing.part_unit_id;
  let partUnitCode = existing.part_unit_code;
  if (!partUnitId && materialId) {
    const baseCode = "DEMO-P-0001";
    const takenCode = await get<{ id: string }>("SELECT id FROM part_units WHERE unit_code = ?", [baseCode]);
    const unitCode = takenCode ? `DEMO-P-${shortTag}` : baseCode;
    const loc = await get<{ id: string }>("SELECT id FROM locations WHERE active = 1 ORDER BY created_at ASC LIMIT 1");
    const pu = await get<{ id: string; unit_code: string }>(
      `INSERT INTO part_units (unit_code, material_id, part_number, quantity, unit_cost, distributor_name, distributor_invoice_number, location_id, status, notes, is_demo, demo_owner_user_id)
       VALUES (?, ?, 'DEMO-W10876600', 1, 24.0, 'Demo Supply Co', 'DEMO-INV-001', ?, 'in_stock', 'Tutorial sandbox unit — safe to scan onto DEMO-JOB.', 1, ?)
       RETURNING id, unit_code`,
      [unitCode, materialId, loc?.id ?? null, params.userId],
    );
    partUnitId = pu!.id;
    partUnitCode = pu!.unit_code;
  }

  return {
    customer_id: customerId,
    asset_id: assetId,
    job_id: jobId,
    job_identifier: jobIdentifier,
    material_id: materialId,
    part_unit_id: partUnitId,
    part_unit_code: partUnitCode,
  };
}

export async function cleanupDemoDataForUser(userId: string): Promise<{
  part_units: number;
  jobs: number;
  assets: number;
  materials: number;
  customers: number;
}> {
  await ensureTutorialSchema();
  const [puCnt, jCnt, aCnt, mCnt, cCnt] = await Promise.all([
    get<{ n: number }>("SELECT COUNT(*) AS n FROM part_units WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM assets WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM materials WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM customers WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]),
  ]);

  // Delete in strict leaf-to-root FK-safe order
  await run(
    "DELETE FROM part_unit_events WHERE part_unit_id IN (SELECT id FROM part_units WHERE is_demo = 1 AND demo_owner_user_id = ?) OR asset_id IN (SELECT id FROM assets WHERE is_demo = 1 AND demo_owner_user_id = ?) OR job_id IN (SELECT id FROM jobs WHERE is_demo = 1 AND demo_owner_user_id = ?)",
    [userId, userId, userId],
  );
  await run(
    "DELETE FROM job_materials WHERE job_id IN (SELECT id FROM jobs WHERE is_demo = 1 AND demo_owner_user_id = ?) OR material_id IN (SELECT id FROM materials WHERE is_demo = 1 AND demo_owner_user_id = ?)",
    [userId, userId],
  );
  await run(
    "DELETE FROM entity_tags WHERE entity_type = 'job' AND entity_id IN (SELECT id FROM jobs WHERE is_demo = 1 AND demo_owner_user_id = ?)",
    [userId],
  );
  await run(
    "DELETE FROM entity_tags WHERE entity_type = 'customer' AND entity_id IN (SELECT id FROM customers WHERE is_demo = 1 AND demo_owner_user_id = ?)",
    [userId],
  );
  await run(
    "DELETE FROM location_stock WHERE material_id IN (SELECT id FROM materials WHERE is_demo = 1 AND demo_owner_user_id = ?)",
    [userId],
  );
  await run("DELETE FROM part_units WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]);
  await run("DELETE FROM jobs WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]);
  await run(
    "DELETE FROM asset_history WHERE asset_id IN (SELECT id FROM assets WHERE is_demo = 1 AND demo_owner_user_id = ?)",
    [userId],
  );
  await run("DELETE FROM assets WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]);
  await run("DELETE FROM sites WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]);
  await run("DELETE FROM materials WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]);
  await run("DELETE FROM customers WHERE is_demo = 1 AND demo_owner_user_id = ?", [userId]);
  await run("UPDATE tutorial_progress SET active_track = '', updated_at = datetime('now') WHERE user_id = ?", [
    userId,
  ]);

  return {
    part_units: Number(puCnt?.n || 0),
    jobs: Number(jCnt?.n || 0),
    assets: Number(aCnt?.n || 0),
    materials: Number(mCnt?.n || 0),
    customers: Number(cCnt?.n || 0),
  };
}

export async function cleanupAllDemoData(): Promise<{
  part_units: number;
  jobs: number;
  assets: number;
  materials: number;
  customers: number;
}> {
  await ensureTutorialSchema();
  const [puCnt, jCnt, aCnt, mCnt, cCnt] = await Promise.all([
    get<{ n: number }>("SELECT COUNT(*) AS n FROM part_units WHERE is_demo = 1"),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE is_demo = 1"),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM assets WHERE is_demo = 1"),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM materials WHERE is_demo = 1"),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM customers WHERE is_demo = 1"),
  ]);

  await run(
    "DELETE FROM part_unit_events WHERE part_unit_id IN (SELECT id FROM part_units WHERE is_demo = 1) OR asset_id IN (SELECT id FROM assets WHERE is_demo = 1) OR job_id IN (SELECT id FROM jobs WHERE is_demo = 1)",
  );
  await run(
    "DELETE FROM job_materials WHERE job_id IN (SELECT id FROM jobs WHERE is_demo = 1) OR material_id IN (SELECT id FROM materials WHERE is_demo = 1)",
  );
  await run(
    "DELETE FROM entity_tags WHERE entity_type = 'job' AND entity_id IN (SELECT id FROM jobs WHERE is_demo = 1)",
  );
  await run(
    "DELETE FROM entity_tags WHERE entity_type = 'customer' AND entity_id IN (SELECT id FROM customers WHERE is_demo = 1)",
  );
  await run("DELETE FROM location_stock WHERE material_id IN (SELECT id FROM materials WHERE is_demo = 1)");
  await run("DELETE FROM part_units WHERE is_demo = 1");
  await run("DELETE FROM jobs WHERE is_demo = 1");
  await run("DELETE FROM asset_history WHERE asset_id IN (SELECT id FROM assets WHERE is_demo = 1)");
  await run("DELETE FROM assets WHERE is_demo = 1");
  await run("DELETE FROM sites WHERE is_demo = 1");
  await run("DELETE FROM materials WHERE is_demo = 1");
  await run("DELETE FROM customers WHERE is_demo = 1");
  await run("UPDATE tutorial_progress SET active_track = '', updated_at = datetime('now')");

  return {
    part_units: Number(puCnt?.n || 0),
    jobs: Number(jCnt?.n || 0),
    assets: Number(aCnt?.n || 0),
    materials: Number(mCnt?.n || 0),
    customers: Number(cCnt?.n || 0),
  };
}

// ── Per-User Tutorial Routes ────────────────────────────────────────

tutorialApp.get("/api/tutorial/state", async (c) => {
  await ensureTutorialSchema();
  const session = await getSessionFromContext(c);
  const workspaceEnabled = await isWorkspaceTutorialModeEnabled();

  if (!session) {
    if (isAgentBypassRequest(c)) {
      return c.json({
        workspace_enabled: workspaceEnabled,
        default_track: "admin" as TutorialTrackKey,
        allowed_tracks: ALL_TRACKS,
        progress: {
          is_enabled: true,
          completed_tracks: [],
          active_track: "",
          banner_dismissed: true,
          updated_at: "",
        },
        has_demo_data: false,
        demo_records: {
          customer_id: null,
          asset_id: null,
          job_id: null,
          job_identifier: null,
          material_id: null,
          part_unit_id: null,
          part_unit_code: null,
        },
      });
    }
    return c.json({ error: "Authentication required" }, 401);
  }

  const progress = await getOrCreateUserProgress(session.userId);
  const defaultTrack = resolveDefaultTrack(session.role, session.isSystemAdmin);
  const allowedTracks = resolveAllowedTracks(session.role, session.isSystemAdmin);
  const demoRecords = await getDemoSummaryForUser(session.userId);
  const hasDemoData = Boolean(
    demoRecords.customer_id || demoRecords.job_id || demoRecords.material_id || demoRecords.part_unit_id,
  );

  return c.json({
    workspace_enabled: workspaceEnabled,
    default_track: defaultTrack,
    allowed_tracks: allowedTracks,
    progress,
    has_demo_data: hasDemoData,
    demo_records: demoRecords,
  });
});

const StartTutorialSchema = z.object({
  track: z.enum(["technician", "dispatcher", "admin"]).optional(),
});

tutorialApp.post("/api/tutorial/start", async (c) => {
  await ensureTutorialSchema();
  const session = await getSessionFromContext(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const workspaceEnabled = await isWorkspaceTutorialModeEnabled();
  if (!workspaceEnabled) {
    return c.json({ error: "Guided Tutorial Mode is disabled by your workspace Admin." }, 403);
  }

  const parsed = StartTutorialSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: "Invalid tutorial track" }, 400);
  }

  const defaultTrack = resolveDefaultTrack(session.role, session.isSystemAdmin);
  const allowedTracks = resolveAllowedTracks(session.role, session.isSystemAdmin);
  const requestedTrack = parsed.data.track ?? defaultTrack;
  if (!allowedTracks.includes(requestedTrack)) {
    return c.json({ error: "You can only run your assigned role walkthrough track." }, 403);
  }

  await getOrCreateUserProgress(session.userId);
  const demoRecords = await seedDemoSandboxForUser({
    userId: session.userId,
    technicianId: session.technicianId,
  });

  await run(
    "UPDATE tutorial_progress SET is_enabled = 1, active_track = ?, updated_at = datetime('now') WHERE user_id = ?",
    [requestedTrack, session.userId],
  );

  const progress = await getOrCreateUserProgress(session.userId);
  return c.json(
    {
      ok: true,
      workspace_enabled: true,
      track: requestedTrack,
      default_track: defaultTrack,
      allowed_tracks: allowedTracks,
      progress,
      has_demo_data: true,
      demo_records: demoRecords,
    },
    201,
  );
});

const CompleteTutorialSchema = z.object({
  track: z.enum(["technician", "dispatcher", "admin"]),
  cleanup_demo: z.boolean().optional(),
});

tutorialApp.post("/api/tutorial/complete", async (c) => {
  await ensureTutorialSchema();
  const session = await getSessionFromContext(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const parsed = CompleteTutorialSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Invalid completion payload" }, 400);

  const prev = await getOrCreateUserProgress(session.userId);
  const nextCompleted = Array.from(new Set([...prev.completed_tracks, parsed.data.track]));

  await run(
    "UPDATE tutorial_progress SET completed_tracks_json = ?, active_track = '', banner_dismissed = 1, updated_at = datetime('now') WHERE user_id = ?",
    [JSON.stringify(nextCompleted), session.userId],
  );

  let cleaned = null;
  if (parsed.data.cleanup_demo !== false) {
    cleaned = await cleanupDemoDataForUser(session.userId);
  }

  const progress = await getOrCreateUserProgress(session.userId);
  return c.json({ ok: true, progress, cleaned });
});

const ExitTutorialSchema = z.object({
  cleanup_demo: z.boolean().optional(),
});

tutorialApp.post("/api/tutorial/exit", async (c) => {
  await ensureTutorialSchema();
  const session = await getSessionFromContext(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const parsed = ExitTutorialSchema.safeParse(await c.req.json().catch(() => ({})));
  const shouldCleanup = parsed.success ? parsed.data.cleanup_demo !== false : true;

  await getOrCreateUserProgress(session.userId);
  let cleaned = null;
  if (shouldCleanup) {
    cleaned = await cleanupDemoDataForUser(session.userId);
  } else {
    await run("UPDATE tutorial_progress SET active_track = '', updated_at = datetime('now') WHERE user_id = ?", [
      session.userId,
    ]);
  }

  const progress = await getOrCreateUserProgress(session.userId);
  return c.json({ ok: true, progress, cleaned });
});

const UpdateTutorialPrefsSchema = z.object({
  is_enabled: z.boolean().optional(),
  banner_dismissed: z.boolean().optional(),
  reset_completed: z.boolean().optional(),
});

tutorialApp.put("/api/tutorial/preferences", async (c) => {
  await ensureTutorialSchema();
  const session = await getSessionFromContext(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const parsed = UpdateTutorialPrefsSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Invalid tutorial preferences" }, 400);

  await getOrCreateUserProgress(session.userId);
  const d = parsed.data;
  const sets: string[] = [];
  const vals: unknown[] = [];

  if (d.is_enabled !== undefined) {
    sets.push("is_enabled = ?");
    vals.push(d.is_enabled ? 1 : 0);
  }
  if (d.banner_dismissed !== undefined) {
    sets.push("banner_dismissed = ?");
    vals.push(d.banner_dismissed ? 1 : 0);
  }
  if (d.reset_completed) {
    sets.push("completed_tracks_json = '[]'");
    sets.push("banner_dismissed = 0");
  }
  if (sets.length > 0) {
    sets.push("updated_at = datetime('now')");
    await run(`UPDATE tutorial_progress SET ${sets.join(", ")} WHERE user_id = ?`, [...vals, session.userId]);
  }

  const progress = await getOrCreateUserProgress(session.userId);
  return c.json({ ok: true, progress });
});

// ── Admin Master Settings (Step-Up PIN Protected) ───────────────────

async function getWorkspaceDemoCounts() {
  const [cCnt, jCnt, mCnt, puCnt, aCnt, activeCnt] = await Promise.all([
    get<{ n: number }>("SELECT COUNT(*) AS n FROM customers WHERE is_demo = 1"),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE is_demo = 1"),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM materials WHERE is_demo = 1"),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM part_units WHERE is_demo = 1"),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM assets WHERE is_demo = 1"),
    get<{ n: number }>("SELECT COUNT(*) AS n FROM tutorial_progress WHERE COALESCE(active_track, '') != ''"),
  ]);
  return {
    customers: Number(cCnt?.n || 0),
    jobs: Number(jCnt?.n || 0),
    materials: Number(mCnt?.n || 0),
    part_units: Number(puCnt?.n || 0),
    assets: Number(aCnt?.n || 0),
    active_learners: Number(activeCnt?.n || 0),
  };
}

tutorialApp.get("/api/settings/tutorial", async (c) => {
  await ensureTutorialSchema();
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;

  const [enabled, demoCounts] = await Promise.all([
    isWorkspaceTutorialModeEnabled(),
    getWorkspaceDemoCounts(),
  ]);

  return c.json({
    tutorial_mode_enabled: enabled,
    active_learners: demoCounts.active_learners,
    demo_counts: demoCounts,
  });
});

const AdminTutorialToggleSchema = z.object({
  tutorial_mode_enabled: z.boolean(),
});

tutorialApp.put("/api/settings/tutorial", async (c) => {
  await ensureTutorialSchema();
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;

  const parsed = AdminTutorialToggleSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Invalid tutorial toggle payload" }, 400);

  await setWorkspaceTutorialModeEnabled(parsed.data.tutorial_mode_enabled);
  let cleaned = null;
  if (!parsed.data.tutorial_mode_enabled) {
    cleaned = await cleanupAllDemoData();
  }
  const demoCounts = await getWorkspaceDemoCounts();

  return c.json({
    ok: true,
    tutorial_mode_enabled: parsed.data.tutorial_mode_enabled,
    cleaned,
    demo_counts: demoCounts,
  });
});

tutorialApp.post("/api/settings/tutorial/cleanup", async (c) => {
  await ensureTutorialSchema();
  const { errorResponse } = await checkPermission(c, "tab.settings", {
    requireAdminRole: true,
    requireAdminStepUp: true,
  });
  if (errorResponse) return errorResponse as never;

  const cleaned = await cleanupAllDemoData();
  const demoCounts = await getWorkspaceDemoCounts();
  return c.json({ ok: true, cleaned, demo_counts: demoCounts });
});
