import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Users <-> Technicians Sync, Custom Roles, Per-User Opt-In, Van Auto-Creation & Permission Scoping", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rikin-user-tech-sync-"));
  const prevDbPath = process.env.DATABASE_PATH;
  const prevUploads = process.env.UPLOADS_DIR;
  const prevEncKey = process.env.SETTINGS_ENCRYPTION_KEY;
  process.env.DATABASE_PATH = join(dir, "rikin.db");
  process.env.UPLOADS_DIR = join(dir, "uploads");
  process.env.SETTINGS_ENCRYPTION_KEY = "test-user-tech-sync-encryption-key-256b";

  const { closeLocalDatabase, initDB, openLocalDatabase, get, query, run } = await import("../src/server/db.ts");
  const { default: app } = await import("../src/server/index.ts");
  const { ensureFsmMigrations } = await import("../src/server/fsm-extensions.ts");
  const { ensureSuiteMigrations } = await import("../src/server/fsm-auth-webhooks.ts");
  const { ensureAuthRbacSchema, createUserSession } = await import("../src/server/lib/auth-store.ts");
  const { backfillUsersAndTechnicians } = await import("../src/server/lib/technician-sync.ts");

  const sqlite = openLocalDatabase(process.env.DATABASE_PATH);
  initDB(sqlite);
  await ensureFsmMigrations();
  await ensureSuiteMigrations();
  await ensureAuthRbacSchema();

  const adminRole = await get("SELECT id FROM roles WHERE lower(name) = 'admin'");
  const dispatcherRole = await get("SELECT id FROM roles WHERE lower(name) = 'dispatcher'");
  const techRole = await get("SELECT id FROM roles WHERE lower(name) = 'technician'");
  assert.ok(adminRole && dispatcherRole && techRole, "Built-in roles should exist");

  // Confirm default action.field_assignable seeded ON only for Technician
  const rolePermRows = await query(
    `SELECT r.name, rp.enabled
     FROM roles r
     LEFT JOIN role_permissions rp ON rp.role_id = r.id AND rp.permission_key = 'action.field_assignable'
     WHERE r.id IN (?, ?, ?)`,
    [adminRole.id, dispatcherRole.id, techRole.id],
  );
  const byRoleName = new Map(rolePermRows.map((r) => [r.name, Number(r.enabled || 0)]));
  assert.equal(byRoleName.get("Technician"), 1, "Technician role should have action.field_assignable ON");
  assert.equal(byRoleName.get("Admin"), 0, "Admin role should have action.field_assignable OFF");
  assert.equal(byRoleName.get("Dispatcher"), 0, "Dispatcher role should have action.field_assignable OFF");

  // Create unlocked Admin session via /api/auth/verify-admin-pin
  const adminUser = await get("SELECT id FROM users WHERE role_id = ? AND is_active = 1 LIMIT 1", [adminRole.id]);
  assert.ok(adminUser, "Admin user should exist");
  const adminSess = await createUserSession({ userId: adminUser.id });

  const reqJson = async (method, path, body, token = adminSess.rawToken) => {
    const headers = { Authorization: `Bearer ${token}` };
    const init = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await app.request(new Request(`http://localhost${path}`, init));
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  const unlockRes = await reqJson("POST", "/api/auth/verify-admin-pin", { pin: (process.env.ADMIN_PIN || "1234").trim() });
  assert.equal(unlockRes.status, 200, "Admin PIN unlock should succeed");

  // Seed customer + standalone contractor technician
  const custId = crypto.randomUUID();
  await run(
    "INSERT INTO customers (id, name, email, phone, address) VALUES (?, 'Apex HVAC Client', 'client@apex.test', '555-0100', '42 Oak Ave')",
    [custId],
  );
  const standaloneTechId = crypto.randomUUID();
  await run(
    "INSERT INTO technicians (id, name, email, phone, color, active) VALUES (?, 'Contractor Lou', 'lou@sub.test', '555-0111', '#9333ea', 1)",
    [standaloneTechId],
  );

  // 1. Create a user with Technician role -> auto-creates technician profile + 1 van location
  const createTechUserRes = await reqJson("POST", "/api/admin/users", {
    username: "elena.field",
    display_name: "Elena Vance",
    role_id: techRole.id,
    password: "password123",
    email: "elena@company.test",
    phone: "555-0122",
    color: "#2563eb",
  });
  assert.equal(createTechUserRes.status, 201, `Create Tech user failed: ${JSON.stringify(createTechUserRes.data)}`);
  const elenaUser = createTechUserRes.data.user;
  assert.ok(elenaUser.technician_id, "Technician user should get linked technician_id automatically");
  assert.equal(elenaUser.is_field_assignable, true);
  assert.equal(elenaUser.technician_email, "elena@company.test");
  assert.equal(elenaUser.technician_color, "#2563eb");

  const elenaTechRow = await get("SELECT * FROM technicians WHERE id = ?", [elenaUser.technician_id]);
  assert.equal(elenaTechRow.user_id, elenaUser.id);
  assert.equal(elenaTechRow.active, 1);

  const elenaVans = await query("SELECT * FROM locations WHERE technician_id = ?", [elenaUser.technician_id]);
  assert.equal(elenaVans.length, 1, "Technician sync should auto-create exactly one van location");
  assert.equal(elenaVans[0].type, "van");

  // 2. Create a Dispatcher user -> NO technician profile or van should be created
  const createDispRes = await reqJson("POST", "/api/admin/users", {
    username: "morgan.office",
    display_name: "Morgan Office",
    role_id: dispatcherRole.id,
    password: "password123",
  });
  assert.equal(createDispRes.status, 201);
  const morganUser = createDispRes.data.user;
  assert.equal(morganUser.technician_id, null, "Dispatcher user should not auto-create technician profile");
  assert.equal(morganUser.is_field_assignable, false);

  // Check /api/technicians and /api/technicians/all
  const techsListRes = await reqJson("GET", "/api/technicians");
  assert.equal(techsListRes.status, 200);
  const elenaInList = techsListRes.data.technicians.find((t) => t.id === elenaUser.technician_id);
  const standaloneInList = techsListRes.data.technicians.find((t) => t.id === standaloneTechId);
  assert.ok(elenaInList, "Synced tech appears in /api/technicians");
  assert.equal(elenaInList.username, "elena.field");
  assert.equal(elenaInList.user_role_name, "Technician");
  assert.ok(standaloneInList && standaloneInList.user_id == null, "Standalone tech remains unlinked");

  const techsLookupRes = await reqJson("GET", "/api/technicians/all");
  assert.ok(techsLookupRes.data.technicians.some((t) => t.id === elenaUser.technician_id));
  assert.ok(techsLookupRes.data.technicians.some((t) => t.id === standaloneTechId));

  // Assign ticket to Elena + create second ticket for Contractor Lou
  const jobElenaRes = await reqJson("POST", "/api/jobs", {
    customer_id: custId,
    technician_id: elenaUser.technician_id,
    scheduled_date: "2026-12-18",
    notes: "Elena ticket",
  });
  assert.equal(jobElenaRes.status, 201);
  const jobLouRes = await reqJson("POST", "/api/jobs", {
    customer_id: custId,
    technician_id: standaloneTechId,
    scheduled_date: "2026-12-18",
    notes: "Lou ticket",
  });
  assert.equal(jobLouRes.status, 201);

  // 3. Custom role with NO "tech" in name ("Field Partner") + action.field_assignable ON
  const customRoleRes = await reqJson("POST", "/api/admin/roles", {
    name: "Field Partner",
    description: "Custom field contractor role",
  });
  assert.equal(customRoleRes.status, 201);
  const partnerRoleId = customRoleRes.data.role.id;

  const updateCustomPermsRes = await reqJson("PUT", `/api/admin/roles/${partnerRoleId}`, {
    permissions: {
      "tab.jobs": true,
      "action.jobs.create_edit": true,
      "action.field_assignable": true,
      "action.inventory.scan_use": true,
    },
  });
  assert.equal(updateCustomPermsRes.status, 200);

  const createPartnerUserRes = await reqJson("POST", "/api/admin/users", {
    username: "pat.partner",
    display_name: "Pat Partner",
    role_id: partnerRoleId,
    password: "password123",
  });
  assert.equal(createPartnerUserRes.status, 201);
  const patUser = createPartnerUserRes.data.user;
  assert.ok(patUser.technician_id, "Custom role user with action.field_assignable should sync to technicians");

  // Assign a ticket to Pat and verify permission-driven scoping when signed in as Pat (no hardcoded "technician" role)
  const jobPatRes = await reqJson("POST", "/api/jobs", {
    customer_id: custId,
    technician_id: patUser.technician_id,
    scheduled_date: "2026-12-18",
    notes: "Pat ticket",
  });
  assert.equal(jobPatRes.status, 201);

  const patSess = await createUserSession({ userId: patUser.id });
  const patJobsRes = await reqJson("GET", "/api/jobs", undefined, patSess.rawToken);
  assert.equal(patJobsRes.status, 200);
  assert.equal(patJobsRes.data.jobs.length, 1, "Custom field role should be scoped to its own jobs");
  assert.equal(patJobsRes.data.jobs[0].id, jobPatRes.data.id);

  const patDispatchRes = await reqJson("GET", "/api/dispatch?date=2026-12-18", undefined, patSess.rawToken);
  assert.equal(patDispatchRes.status, 200);
  assert.equal(patDispatchRes.data.jobs.length, 1, "Custom field role /api/dispatch should only show own jobs");

  // 4. Per-user opt-in: enable action.field_assignable on Dispatcher Morgan (even though Dispatcher role has it OFF)
  const optInRes = await reqJson("PUT", `/api/admin/users/${morganUser.id}/permissions`, {
    overrides: {
      "action.field_assignable": true,
      "action.users.manage": true, // should still be blocked by role ceiling!
    },
  });
  assert.equal(optInRes.status, 200);
  assert.equal(optInRes.data.effectivePermissions["action.field_assignable"], true);
  assert.equal(
    optInRes.data.effectivePermissions["action.users.manage"],
    false,
    "Non-opt-in permission must still respect strict role ceiling",
  );

  const morganTech = await get("SELECT * FROM technicians WHERE user_id = ?", [morganUser.id]);
  assert.ok(morganTech && morganTech.active === 1, "Opted-in Dispatcher should now have active technician row");
  const morganVans = await query("SELECT * FROM locations WHERE technician_id = ?", [morganTech.id]);
  assert.equal(morganVans.length, 1, "Opted-in Dispatcher should get one van location");

  // Opt Morgan back OFF -> technician marked inactive
  const optOutRes = await reqJson("PUT", `/api/admin/users/${morganUser.id}/permissions`, {
    overrides: { "action.field_assignable": false },
  });
  assert.equal(optOutRes.status, 200);
  const morganTechAfterOptOut = await get("SELECT active FROM technicians WHERE id = ?", [morganTech.id]);
  assert.equal(morganTechAfterOptOut.active, 0, "Opting out should mark linked technician inactive");

  // 5. Deactivate Elena -> technician inactive, excluded from /api/technicians/all, assignment rejected, historical job intact
  const deactivateRes = await reqJson("PUT", `/api/admin/users/${elenaUser.id}`, { is_active: false });
  assert.equal(deactivateRes.status, 200);
  const elenaTechInactive = await get("SELECT active FROM technicians WHERE id = ?", [elenaUser.technician_id]);
  assert.equal(elenaTechInactive.active, 0);

  const activeLookupAfterDeactivate = await reqJson("GET", "/api/technicians/all");
  assert.ok(!activeLookupAfterDeactivate.data.technicians.some((t) => t.id === elenaUser.technician_id));

  const assignInactiveRes = await reqJson("POST", "/api/jobs", {
    customer_id: custId,
    technician_id: elenaUser.technician_id,
    scheduled_date: "2026-12-19",
  });
  assert.equal(assignInactiveRes.status, 400, "Assigning an inactive technician to a new job should be rejected");

  const historicalJob = await get("SELECT technician_id FROM jobs WHERE id = ?", [jobElenaRes.data.id]);
  assert.equal(historicalJob.technician_id, elenaUser.technician_id, "Historical job assignment preserved");

  // Reactivate Elena -> technician active again, NO duplicate van created
  const reactivateRes = await reqJson("PUT", `/api/admin/users/${elenaUser.id}`, { is_active: true });
  assert.equal(reactivateRes.status, 200);
  const elenaTechReactivated = await get("SELECT active FROM technicians WHERE id = ?", [elenaUser.technician_id]);
  assert.equal(elenaTechReactivated.active, 1);
  const elenaVansAfterReactivate = await query("SELECT * FROM locations WHERE technician_id = ?", [elenaUser.technician_id]);
  assert.equal(elenaVansAfterReactivate.length, 1, "Reactivation must not duplicate van locations");

  // 6. Unambiguous backfill & idempotency check
  const legacyTechId = crypto.randomUUID();
  const legacyUserId = crypto.randomUUID();
  await run(
    "INSERT INTO technicians (id, name, email, phone, color, active) VALUES (?, 'Sam Legacy', 'sam@legacy.test', '', '#0d9488', 1)",
    [legacyTechId],
  );
  await run(
    `INSERT INTO users (id, username, display_name, role_id, password_hash, is_active)
     VALUES (?, 'sam.legacy', 'Sam Legacy', ?, 'scrypt:test:hash', 1)`,
    [legacyUserId, techRole.id],
  );

  const bf1 = await backfillUsersAndTechnicians();
  assert.ok(bf1.linkedExisting >= 1, "Backfill should link unambiguous unlinked user/tech pair");
  const bf2 = await backfillUsersAndTechnicians();
  assert.equal(bf2.linkedExisting, 0, "Second backfill run should be idempotent");

  const samUser = await get("SELECT technician_id FROM users WHERE id = ?", [legacyUserId]);
  const samTech = await get("SELECT user_id FROM technicians WHERE id = ?", [legacyTechId]);
  assert.equal(samUser.technician_id, legacyTechId);
  assert.equal(samTech.user_id, legacyUserId);
  const samVans = await query("SELECT * FROM locations WHERE technician_id = ?", [legacyTechId]);
  assert.equal(samVans.length, 1, "Backfill should ensure exactly one van without duplicating");

  // Standalone contractor Lou must still remain unlinked
  const louRow = await get("SELECT user_id, active FROM technicians WHERE id = ?", [standaloneTechId]);
  assert.equal(louRow.user_id, null);
  assert.equal(louRow.active, 1);

  closeLocalDatabase();
  if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = prevDbPath;
  if (prevUploads === undefined) delete process.env.UPLOADS_DIR;
  else process.env.UPLOADS_DIR = prevUploads;
  if (prevEncKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
  else process.env.SETTINGS_ENCRYPTION_KEY = prevEncKey;
  rmSync(dir, { recursive: true, force: true });
});
