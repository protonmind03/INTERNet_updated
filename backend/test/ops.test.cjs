// Plan D (System Administrator operations) tests.
// Task 1: immutable, hash-chained audit log (migration 103, audit F-12).
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { after, before, test } = require("node:test");
const bcrypt = require("bcryptjs");
const { Client, Pool } = require("pg");

require("tsx/cjs");
const { verifyAuditChain } = require("../src/services/audit.ts");

const backendDir = path.join(__dirname, "..");
const apiBaseUrl = process.env.API_BASE_URL || "http://127.0.0.1:5055";
const OWN_DB = `internet_ojt_d1_${process.pid}`;
const adminUrl = new URL(process.env.DATABASE_PUBLIC_URL);
adminUrl.pathname = "/postgres";
const ownUrl = new URL(process.env.DATABASE_PUBLIC_URL);
ownUrl.pathname = `/${OWN_DB}`;

async function onAdmin(sql) {
  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

async function apiJson(route, token) {
  const res = await fetch(`${apiBaseUrl}${route}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

let pool;
let sharedPool;
let adminToken;
let coordinatorToken;
const THROWAWAY_ADMIN = `D1-ADM-${process.pid}`;
const THROWAWAY_COORD = `D1-CRD-${process.pid}`;
const THROWAWAY_PASS = "Made-Up-Ops-D1!";

before(async () => {
  await onAdmin(`DROP DATABASE IF EXISTS "${OWN_DB}" WITH (FORCE)`);
  await onAdmin(`CREATE DATABASE "${OWN_DB}"`);
  const migrate = spawnSync("npm run -s db:migrate", {
    cwd: backendDir,
    env: { ...process.env, DATABASE_PUBLIC_URL: ownUrl.toString() },
    shell: true,
    encoding: "utf8",
  });
  assert.equal(migrate.status, 0, migrate.stderr);
  pool = new Pool({ connectionString: ownUrl.toString(), max: 10 });
  sharedPool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL, max: 4 });

  // Throwaway admin + coordinator on the shared API database for route-level checks.
  const hash = await bcrypt.hash(THROWAWAY_PASS, 4);
  const adminEmail = `${THROWAWAY_ADMIN.toLowerCase()}@ops.test`;
  const coordEmail = `${THROWAWAY_COORD.toLowerCase()}@ops.test`;
  await sharedPool.query(
    `INSERT INTO system_admins (admin_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'Ops Test Admin', TRUE, FALSE)
     ON CONFLICT (admin_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE, must_change_password = FALSE`,
    [THROWAWAY_ADMIN, adminEmail, hash]
  );
  await sharedPool.query(
    `INSERT INTO coordinators (coordinator_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'Ops Test Coord', TRUE, FALSE)
     ON CONFLICT (coordinator_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE, must_change_password = FALSE`,
    [THROWAWAY_COORD, coordEmail, hash]
  );
  await sharedPool.query(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id)
     VALUES ('faculty', $1, 'coordinator', 'system', NULL)
     ON CONFLICT DO NOTHING`,
    [THROWAWAY_COORD]
  );

  const login = async (role, email, password) => {
    const res = await fetch(`${apiBaseUrl}/api/login/${role}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body.token;
  };
  adminToken = await login("admin", adminEmail, THROWAWAY_PASS);
  coordinatorToken = await login("coordinator", coordEmail, THROWAWAY_PASS);
});

after(async () => {
  if (sharedPool) {
    await sharedPool.query(`DELETE FROM system_admins WHERE admin_id = $1`, [THROWAWAY_ADMIN]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM coordinators WHERE coordinator_id = $1`, [THROWAWAY_COORD]).catch(() => undefined);
    await sharedPool.end();
  }
  if (pool) await pool.end();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await onAdmin(`DROP DATABASE IF EXISTS "${OWN_DB}" WITH (FORCE)`);
});

test("UPDATE audit_log raises and DELETE audit_log raises (no bypass)", async () => {
  const inserted = (
    await pool.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
       VALUES ('admin', 'D1-ADM', 'd1.immutable_test', 'system', '1', '{"ok":true}'::jsonb)
       RETURNING id, prev_hash, row_hash`
    )
  ).rows[0];
  assert.match(inserted.prev_hash, /^[0-9a-f]{64}$/);
  assert.match(inserted.row_hash, /^[0-9a-f]{64}$/);

  await assert.rejects(
    pool.query(`UPDATE audit_log SET action = 'tampered' WHERE id = $1`, [inserted.id]),
    (err) => err && err.code === "55000" && /append-only/i.test(err.message)
  );
  await assert.rejects(
    pool.query(`DELETE FROM audit_log WHERE id = $1`, [inserted.id]),
    (err) => err && err.code === "55000" && /append-only/i.test(err.message)
  );
});

test("hash chain verifies across sequential and concurrent inserts, and bounded [from, to] ranges", async () => {
  // Concurrent inserts serialize via advisory lock so the chain never forks.
  const ids = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      pool
        .query(
          `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
           VALUES ('admin', 'D1-ADM', $1, 'system', $2, $3::jsonb)
           RETURNING id`,
          [`d1.concurrent.${i}`, String(i), JSON.stringify({ idx: i })]
        )
        .then((r) => Number(r.rows[0].id))
    )
  );
  ids.sort((a, b) => a - b);

  const full = await verifyAuditChain(pool);
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.ok(full.checked >= 12);

  const slice = await verifyAuditChain(pool, { from: ids[2], to: ids[8], batchSize: 3 });
  assert.equal(slice.ok, true, JSON.stringify(slice));
  assert.equal(slice.checked, 7);
  assert.equal(slice.firstId, ids[2]);
  assert.equal(slice.lastId, ids[8]);
});

test("a tampered row (via superuser disabling trigger in test) breaks verification at that exact id", async () => {
  const rows = [];
  for (let i = 0; i < 4; i += 1) {
    const r = (
      await pool.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ('admin', 'D1-ADM', $1, 'system', $2, $3::jsonb)
         RETURNING id`,
        [`d1.tamper.${i}`, String(i), JSON.stringify({ step: i })]
      )
    ).rows[0];
    rows.push(Number(r.id));
  }
  const targetId = rows[1];

  // Superuser bypass in throwaway DB only: tamper details on targetId, then re-enable trigger.
  await pool.query(`ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_change`);
  try {
    await pool.query(`UPDATE audit_log SET details = '{"step":999}'::jsonb WHERE id = $1`, [targetId]);
  } finally {
    await pool.query(`ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_change`);
  }

  const verified = await verifyAuditChain(pool);
  assert.equal(verified.ok, false);
  assert.equal(verified.brokenAt, targetId);
});

test("GET /api/admin/audit/verify requires admin, validates range, and verifies the live chain", async () => {
  assert.equal((await apiJson("/api/admin/audit/verify", null)).status, 401);
  assert.equal((await apiJson("/api/admin/audit/verify", coordinatorToken)).status, 403);
  assert.equal((await apiJson("/api/admin/audit/verify?from=abc", adminToken)).status, 400);
  assert.equal((await apiJson("/api/admin/audit/verify?from=10&to=5", adminToken)).status, 400);

  const ok = await apiJson("/api/admin/audit/verify", adminToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body));
  assert.ok(typeof ok.body.checked === "number");
});

// ---------------------------------------------------------------- Task 2: feature flags, read-only mode, kill switches

async function apiWrite(method, route, body, token) {
  const res = await fetch(`${apiBaseUrl}${route}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const parsed = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, body: parsed };
}

test("Task 2 (Review Focus 1 & 2): read-only mode refuses writes with 503 + retryAfter, allows reads, keeps flags writable, and holds offline time-in", async () => {
  // Auth & validation on /api/admin/flags
  assert.equal((await apiJson("/api/admin/flags", null)).status, 401);
  assert.equal((await apiJson("/api/admin/flags", coordinatorToken)).status, 403);
  const listed = await apiJson("/api/admin/flags", adminToken);
  assert.equal(listed.status, 200);
  assert.ok(listed.body.flags.some((f) => f.key === "read_only"));
  assert.ok(listed.body.flags.some((f) => f.key === "kill.timein"));
  assert.equal((await apiWrite("PUT", "/api/admin/flags/nope", { enabled: true, reason: "test" }, adminToken)).status, 404);
  assert.equal((await apiWrite("PUT", "/api/admin/flags/read_only", { enabled: "yes", reason: "test" }, adminToken)).status, 400);
  assert.equal((await apiWrite("PUT", "/api/admin/flags/read_only", { enabled: true, reason: "no" }, adminToken)).status, 400);

  try {
    // Turn read-only mode ON.
    const on = await apiWrite("PUT", "/api/admin/flags/read_only", { enabled: true, reason: "Scheduled maintenance" }, adminToken);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.flag.enabled, true);

    // Reads still work.
    assert.equal((await apiJson("/api/health", null)).status, 200);
    assert.equal((await apiJson("/api/admin/flags", adminToken)).status, 200);
    assert.equal((await apiJson("/api/templates", coordinatorToken)).status, 200);

    // Writes are refused with 503 + retryAfter.
    const ann = await apiWrite("POST", "/api/coordinator/announcements", { title: "Test", message: "Test" }, coordinatorToken);
    assert.equal(ann.status, 503, JSON.stringify(ann.body));
    assert.equal(ann.body.code, "READ_ONLY");
    assert.equal(ann.body.retryAfter, 300);
    assert.equal(ann.headers.get("retry-after"), "300");

    // Review Focus 2: offline time-in replay gets 503 + retryAfter so the phone queue keeps it.
    const offline = await apiWrite("POST", "/api/attendance/offline-time-in", {}, coordinatorToken);
    assert.equal(offline.status, 503, JSON.stringify(offline.body));
    assert.equal(offline.body.retryAfter, 300);

    // Review Focus 1: the flags route stays writable so the admin can turn read-only OFF.
    const off = await apiWrite("PUT", "/api/admin/flags/read_only", { enabled: false, reason: "Maintenance complete" }, adminToken);
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.flag.enabled, false);

    // Audited in audit_log.
    const audits = (
      await sharedPool.query(
        `SELECT details FROM audit_log WHERE action = 'flag.change' AND entity_id = 'read_only' AND actor_id = $1 ORDER BY id DESC LIMIT 2`,
        [THROWAWAY_ADMIN]
      )
    ).rows;
    assert.equal(audits.length, 2);
  } finally {
    await apiWrite("PUT", "/api/admin/flags/read_only", { enabled: false, reason: "Test cleanup" }, adminToken).catch(() => undefined);
  }
});

test("Task 2: kill.timein pauses only time-in/attendance writes with 503 + retryAfter", async () => {
  try {
    const on = await apiWrite("PUT", "/api/admin/flags/kill.timein", { enabled: true, reason: "Investigating time-in issue" }, adminToken);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.flag.enabled, true);

    // Attendance / offline time-in writes return 503 with the plain pause message.
    const att = await apiWrite("POST", "/api/attendance", {}, coordinatorToken);
    assert.equal(att.status, 503, JSON.stringify(att.body));
    assert.equal(att.body.code, "MODULE_PAUSED");
    assert.equal(att.body.module, "timein");
    assert.equal(att.body.retryAfter, 300);
    assert.match(att.body.message, /Time-in is paused by the administrator/i);

    const offline = await apiWrite("POST", "/api/attendance/offline-time-in", {}, coordinatorToken);
    assert.equal(offline.status, 503, JSON.stringify(offline.body));
    assert.equal(offline.body.module, "timein");

    // Non-time-in writes are NOT blocked by kill.timein (validation/auth runs as usual, never 503).
    const ann = await apiWrite("POST", "/api/coordinator/announcements", {}, coordinatorToken);
    assert.notEqual(ann.status, 503, "kill.timein must not pause announcements");
  } finally {
    await apiWrite("PUT", "/api/admin/flags/kill.timein", { enabled: false, reason: "Test cleanup" }, adminToken).catch(() => undefined);
  }
});
