// Plan D (System Administrator operations) tests.
// Task 1: immutable, hash-chained audit log (migration 103, audit F-12).
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { after, before, test } = require("node:test");
const bcrypt = require("bcryptjs");
const { Client, Pool } = require("pg");

require("tsx/cjs");
const { verifyAuditChain } = require("../src/services/audit.ts");
const { concurrency, consumeLimit, inFlightCount } = require("../src/ops/limits.ts");
const { totpCode } = require("../src/ops/mfa.ts");

const backendDir = path.join(__dirname, "..");
let apiBaseUrl = process.env.API_BASE_URL || "http://127.0.0.1:5055";
let ownApi = null;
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
  // Run ops.test.cjs against its own isolated API on OWN_DB so creating an admin account
  // or toggling feature flags never interferes with api.test.cjs running in parallel in CI.
  ownApi = await spawnApi({});
  apiBaseUrl = ownApi.base;
  sharedPool = pool;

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
  if (ownApi) await ownApi.stop().catch(() => undefined);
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

  // Superuser bypass in throwaway DB only: tamper details on targetId, verify it breaks, then restore.
  await pool.query(`ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_change`);
  try {
    await pool.query(`UPDATE audit_log SET details = '{"step":999}'::jsonb WHERE id = $1`, [targetId]);
    const verified = await verifyAuditChain(pool);
    assert.equal(verified.ok, false);
    assert.equal(verified.brokenAt, targetId);
    await pool.query(`UPDATE audit_log SET details = '{"step":1}'::jsonb WHERE id = $1`, [targetId]);
  } finally {
    await pool.query(`ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_change`);
  }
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
  // Run against an isolated API process on OWN_DB so toggling read_only / kill.timein never
  // interferes with other test files running in parallel against the shared CI API.
  const hash = await bcrypt.hash(THROWAWAY_PASS, 4);
  const admId = `D2-ADM-${process.pid}`;
  const admEmail = `${admId.toLowerCase()}@ops.test`;
  const crdId = `D2-CRD-${process.pid}`;
  const crdEmail = `${crdId.toLowerCase()}@ops.test`;
  await pool.query(
    `INSERT INTO system_admins (admin_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'D2 Admin', TRUE, FALSE)
     ON CONFLICT (admin_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE, must_change_password = FALSE`,
    [admId, admEmail, hash]
  );
  await pool.query(
    `INSERT INTO coordinators (coordinator_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'D2 Coord', TRUE, FALSE)
     ON CONFLICT (coordinator_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE, must_change_password = FALSE`,
    [crdId, crdEmail, hash]
  );
  await pool.query(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id)
     VALUES ('faculty', $1, 'coordinator', 'system', NULL) ON CONFLICT DO NOTHING`,
    [crdId]
  );

  const iso = await spawnApi({});
  const getIso = async (route, token) => {
    const res = await fetch(`${iso.base}${route}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const writeIso = async (method, route, body, token) => {
    const res = await fetch(`${iso.base}${route}`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) };
  };

  try {
    const isoAdmin = (await writeIso("POST", "/api/login/admin", { email: admEmail, password: THROWAWAY_PASS }, null)).body.token;
    const isoCoord = (await writeIso("POST", "/api/login/coordinator", { email: crdEmail, password: THROWAWAY_PASS }, null)).body.token;

    // Auth & validation on /api/admin/flags
    assert.equal((await getIso("/api/admin/flags", null)).status, 401);
    assert.equal((await getIso("/api/admin/flags", isoCoord)).status, 403);
    const listed = await getIso("/api/admin/flags", isoAdmin);
    assert.equal(listed.status, 200);
    assert.ok(listed.body.flags.some((f) => f.key === "read_only"));
    assert.ok(listed.body.flags.some((f) => f.key === "kill.timein"));
    assert.equal((await writeIso("PUT", "/api/admin/flags/nope", { enabled: true, reason: "test" }, isoAdmin)).status, 404);
    assert.equal((await writeIso("PUT", "/api/admin/flags/read_only", { enabled: "yes", reason: "test" }, isoAdmin)).status, 400);
    assert.equal((await writeIso("PUT", "/api/admin/flags/read_only", { enabled: true, reason: "no" }, isoAdmin)).status, 400);

    // Turn read-only mode ON.
    const on = await writeIso("PUT", "/api/admin/flags/read_only", { enabled: true, reason: "Scheduled maintenance" }, isoAdmin);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.flag.enabled, true);

    // Reads still work.
    assert.equal((await getIso("/api/health", null)).status, 200);
    assert.equal((await getIso("/api/admin/flags", isoAdmin)).status, 200);
    assert.equal((await getIso("/api/templates", isoCoord)).status, 200);

    // Writes are refused with 503 + retryAfter.
    const ann = await writeIso("POST", "/api/coordinator/announcements", { title: "Test", message: "Test" }, isoCoord);
    assert.equal(ann.status, 503, JSON.stringify(ann.body));
    assert.equal(ann.body.code, "READ_ONLY");
    assert.equal(ann.body.retryAfter, 300);
    assert.equal(ann.headers.get("retry-after"), "300");

    // Review Focus 2: offline time-in replay gets 503 + retryAfter so the phone queue keeps it.
    const offline = await writeIso("POST", "/api/attendance/offline-time-in", {}, isoCoord);
    assert.equal(offline.status, 503, JSON.stringify(offline.body));
    assert.equal(offline.body.retryAfter, 300);

    // Review Focus 1: the flags route stays writable so the admin can turn read-only OFF.
    const off = await writeIso("PUT", "/api/admin/flags/read_only", { enabled: false, reason: "Maintenance complete" }, isoAdmin);
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.flag.enabled, false);

    // Audited in audit_log.
    const audits = (
      await pool.query(
        `SELECT details FROM audit_log WHERE action = 'flag.change' AND entity_id = 'read_only' AND actor_id = $1 ORDER BY id DESC LIMIT 2`,
        [admId]
      )
    ).rows;
    assert.equal(audits.length, 2);

    // kill.timein pauses only time-in/attendance writes with 503 + retryAfter.
    const killOn = await writeIso("PUT", "/api/admin/flags/kill.timein", { enabled: true, reason: "Investigating time-in issue" }, isoAdmin);
    assert.equal(killOn.status, 200, JSON.stringify(killOn.body));
    const att = await writeIso("POST", "/api/attendance", {}, isoCoord);
    assert.equal(att.status, 503, JSON.stringify(att.body));
    assert.equal(att.body.code, "MODULE_PAUSED");
    assert.equal(att.body.module, "timein");
    assert.equal(att.body.retryAfter, 300);
    assert.match(att.body.message, /Time-in is paused by the administrator/i);

    const offlineKill = await writeIso("POST", "/api/attendance/offline-time-in", {}, isoCoord);
    assert.equal(offlineKill.status, 503, JSON.stringify(offlineKill.body));
    assert.equal(offlineKill.body.module, "timein");

    const nonTimeIn = await writeIso("POST", "/api/coordinator/announcements", {}, isoCoord);
    assert.notEqual(nonTimeIn.status, 503, "kill.timein must not pause announcements");

    await writeIso("PUT", "/api/admin/flags/kill.timein", { enabled: false, reason: "Test cleanup" }, isoAdmin);
  } finally {
    await iso.stop();
  }
});

// ---------------------------------------------------------------- Task 3: shared rate limits & peak-day concurrency guard

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function spawnApi(env) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [require.resolve("tsx/cli"), path.join(backendDir, "src", "server.ts")], {
    cwd: backendDir,
    env: {
      ...process.env,
      ...env,
      DATABASE_PUBLIC_URL: ownUrl.toString(),
      PORT: String(port),
      API_BASE_URL: base,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = [];
  const keep = (c) => {
    out.push(String(c));
    if (out.length > 100) out.splice(0, out.length - 100);
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  child.exited = new Promise((resolve) => child.once("exit", resolve));
  for (let i = 0; i < 60; i += 1) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`spawned API exited early (${child.exitCode}): ${out.join("").slice(-600)}`);
    }
    const ok = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);
    if (ok) {
      return {
        base,
        stop: async () => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill();
            const done = await Promise.race([child.exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 5000).unref())]);
            if (!done) {
              child.kill("SIGKILL");
              await Promise.race([child.exited, new Promise((r) => setTimeout(r, 2000).unref())]);
            }
          }
        },
      };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill("SIGKILL");
  throw new Error(`spawned API did not start: ${out.join("").slice(-600)}`);
}

test("Task 3: shared rate limit resets cleanly after the window", async () => {
  // The window is one fixed second; under a loaded runner the three calls
  // can straddle its edge (the third then counts 1 in a new window). Try
  // again with a fresh bucket when that happens, never more than five times.
  let bucket, r1, r2, r3;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    bucket = `d3:reset:${process.pid}:${Date.now()}:${attempt}`;
    r1 = await consumeLimit(pool, bucket, 1, 2);
    r2 = await consumeLimit(pool, bucket, 1, 2);
    r3 = await consumeLimit(pool, bucket, 1, 2);
    if (r3.hits === 3) break;
  }
  assert.equal(r3.hits, 3, "three calls landed in one window");
  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, false);
  assert.ok(r3.retryAfter >= 1);

  await new Promise((r) => setTimeout(r, 1150));
  const afterReset = await consumeLimit(pool, bucket, 1, 2);
  assert.equal(afterReset.allowed, true, "limit resets in the next window");
});

test("Task 3: concurrency guard sheds excess load with 503 + Retry-After: 5 and releases cleanly", async () => {
  const guard = concurrency("d3-shed-test", 2);
  const server = http.createServer((req, res) => {
    const wrapped = Object.assign(res, {
      status(code) {
        res.statusCode = code;
        return wrapped;
      },
      json(body) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(body));
        return wrapped;
      },
    });
    guard(req, wrapped, () => {
      setTimeout(() => {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
      }, 150);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/work`;
  try {
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(url).then(async (r) => ({ status: r.status, retryAfter: r.headers.get("retry-after"), body: await r.json() }))
      )
    );
    const ok = results.filter((r) => r.status === 200);
    const shed = results.filter((r) => r.status === 503);
    assert.equal(ok.length, 2, "exactly 2 concurrent requests admitted");
    assert.equal(shed.length, 3, "3 excess requests shed");
    for (const r of shed) {
      assert.equal(r.retryAfter, "5");
      assert.equal(r.body.code, "SERVER_BUSY");
      assert.equal(r.body.retryAfter, 5);
    }
    assert.equal(inFlightCount("d3-shed-test"), 0, "all in-flight slots released");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Task 3 (Review Focus 3): two API processes behind one database share login and endpoint rate limits", async () => {
  const hash = await bcrypt.hash(THROWAWAY_PASS, 4);
  const email = `d3-shared-${process.pid}@ops.test`;
  await pool.query(
    `INSERT INTO system_admins (admin_id, email, password, name, is_active, must_change_password)
     VALUES ('D3-ADM', $1, $2, 'D3 Shared Admin', TRUE, FALSE)
     ON CONFLICT (admin_id) DO UPDATE SET email = EXCLUDED.email, password = EXCLUDED.password, is_active = TRUE, must_change_password = FALSE`,
    [email, hash]
  );

  const env = { LOGIN_IP_MAX_FAILURES: "4", API_RATE_LIMIT_PER_MIN: "3" };
  const [procA, procB] = await Promise.all([spawnApi(env), spawnApi(env)]);
  try {
    // Sign in once on Process A to get a bearer token for the per-user API limit test.
    const loginRes = await fetch(`${procA.base}/api/login/admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: THROWAWAY_PASS }),
    });
    assert.equal(loginRes.status, 200);
    const { token } = await loginRes.json();

    // 1) Per-user API limit (max 3/min) shared across Process A and Process B.
    const hitApi = (base) => fetch(`${base}/api/admin/flags`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal((await hitApi(procA.base)).status, 200);
    assert.equal((await hitApi(procB.base)).status, 200);
    assert.equal((await hitApi(procA.base)).status, 200);
    const fourth = await hitApi(procB.base);
    assert.equal(fourth.status, 429, "4th call across two processes hits shared 3/min limit");
    assert.equal((await fourth.json()).code, "TOO_MANY");

    // 2) Per-IP failed login limit (max 4) shared across Process A and Process B.
    const badLogin = (base, i) =>
      fetch(`${base}/api/login/admin`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: `nonexistent-${i}@ops.test`, password: "WrongPassword123!" }),
      });
    assert.equal((await badLogin(procA.base, 1)).status, 401);
    assert.equal((await badLogin(procB.base, 2)).status, 401);
    assert.equal((await badLogin(procA.base, 3)).status, 401);
    assert.equal((await badLogin(procB.base, 4)).status, 401);
    // Allow finish handler's async recordHit on the 4th 401 to commit.
    await new Promise((r) => setTimeout(r, 150));
    const fifth = await badLogin(procA.base, 5);
    assert.equal(fifth.status, 429, "5th failed login on Process A blocked by shared IP counter");
    assert.equal((await fifth.json()).code, "TOO_MANY");
  } finally {
    await Promise.all([procA.stop(), procB.stop()]);
  }
});

// ---------------------------------------------------------------- Task 4: MFA, sessions & admin IP allow-list

test("Task 4 (Review Focus 4): admin MFA enrol, confirm, login challenge, wrong-code lockout, and one-time recovery code", async () => {
  const mfaAdminId = `D4-MFA-${process.pid}`;
  const mfaEmail = `${mfaAdminId.toLowerCase()}@ops.test`;
  const hash = await bcrypt.hash(THROWAWAY_PASS, 4);
  await sharedPool.query(
    `INSERT INTO system_admins (admin_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'MFA Test Admin', TRUE, FALSE)
     ON CONFLICT (admin_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE, must_change_password = FALSE`,
    [mfaAdminId, mfaEmail, hash]
  );

  try {
    // Sign in before MFA is enabled.
    const firstLogin = await apiWrite("POST", "/api/login/admin", { email: mfaEmail, password: THROWAWAY_PASS }, null);
    assert.equal(firstLogin.status, 200);
    const token = firstLogin.body.token;
    assert.equal((await apiJson("/api/me/mfa", token)).body.enabled, false);

    // Enrol & confirm with a real RFC 6238 TOTP code.
    const enrol = await apiWrite("POST", "/api/me/mfa/enrol", {}, token);
    assert.equal(enrol.status, 200);
    assert.match(enrol.body.otpauthUrl, /^otpauth:\/\/totp\//);
    assert.ok(enrol.body.secret.length >= 16);

    const badConfirm = await apiWrite("POST", "/api/me/mfa/confirm", { code: "000000" }, token);
    assert.equal(badConfirm.status, 400);

    const confirmed = await apiWrite("POST", "/api/me/mfa/confirm", { code: totpCode(enrol.body.secret) }, token);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.recoveryCodes.length, 10);
    assert.equal((await apiJson("/api/me/mfa", token)).body.enabled, true);

    // Next sign-in requires MFA and never issues a usable session token yet.
    const step1 = await apiWrite("POST", "/api/login/admin", { email: mfaEmail, password: THROWAWAY_PASS }, null);
    assert.equal(step1.status, 200);
    assert.equal(step1.body.mfaRequired, true);
    assert.ok(step1.body.mfaToken);
    assert.equal(step1.body.token, undefined);
    // mfaToken cannot access protected routes.
    assert.equal((await apiJson("/api/admin/flags", step1.body.mfaToken)).status, 403);

    // Wrong code -> 401 and counts toward lockout.
    const wrong = await apiWrite("POST", "/api/auth/mfa", { mfaToken: step1.body.mfaToken, code: "111111" }, null);
    assert.equal(wrong.status, 401);

    // Review Focus 4: recovery code works once, then stops working.
    const recovery = confirmed.body.recoveryCodes[0];
    const recovered = await apiWrite("POST", "/api/auth/mfa", { mfaToken: step1.body.mfaToken, recoveryCode: recovery }, null);
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.ok(recovered.body.token);
    assert.equal((await apiJson("/api/admin/flags", recovered.body.token)).status, 200);

    // Reusing the exact same recovery code is refused (401).
    const step1Again = await apiWrite("POST", "/api/login/admin", { email: mfaEmail, password: THROWAWAY_PASS }, null);
    const replay = await apiWrite("POST", "/api/auth/mfa", { mfaToken: step1Again.body.mfaToken, recoveryCode: recovery }, null);
    assert.equal(replay.status, 401, "used recovery code must stop working");
  } finally {
    await sharedPool.query(`DELETE FROM mfa_recovery_codes WHERE account_kind = 'admin' AND account_id = $1`, [mfaAdminId]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM user_mfa WHERE account_kind = 'admin' AND account_id = $1`, [mfaAdminId]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM sessions WHERE account_kind = 'admin' AND account_id = $1`, [mfaAdminId]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM system_admins WHERE admin_id = $1`, [mfaAdminId]).catch(() => undefined);
  }
});

test("Task 4: revoking one session leaves others active; admin can revoke another account's session; IP allow-list blocks outside IPs", async () => {
  // Sign in twice as our throwaway coordinator to get two distinct sessions.
  const coordEmail = `${THROWAWAY_COORD.toLowerCase()}@ops.test`;
  const s1 = await apiWrite("POST", "/api/login/coordinator", { email: coordEmail, password: THROWAWAY_PASS }, null);
  const s2 = await apiWrite("POST", "/api/login/coordinator", { email: coordEmail, password: THROWAWAY_PASS }, null);
  assert.equal(s1.status, 200);
  assert.equal(s2.status, 200);

  const listed = await apiJson("/api/me/sessions", s1.body.token);
  assert.equal(listed.status, 200);
  assert.ok(listed.body.sessions.length >= 2);
  const current = listed.body.sessions.find((s) => s.current);
  const other = listed.body.sessions.find((s) => !s.current);
  assert.ok(current && other, "lists both current and other sessions");

  // Self-revoke `other` (s2); `current` (s1) stays active while s2 gets 401.
  const revOwn = await apiWrite("DELETE", `/api/me/sessions/${other.id}`, {}, s1.body.token);
  assert.equal(revOwn.status, 200);
  assert.equal((await apiJson("/api/me/sessions", s1.body.token)).status, 200, "other session stays active");
  assert.equal((await apiJson("/api/me/sessions", s2.body.token)).status, 401, "revoked session is refused");

  // Admin revokes s1 (`current`).
  const revAdmin = await apiWrite(
    "DELETE",
    `/api/admin/accounts/coordinator/${encodeURIComponent(THROWAWAY_COORD)}/sessions/${current.id}`,
    {},
    adminToken
  );
  assert.equal(revAdmin.status, 200);
  assert.equal((await apiJson("/api/me/sessions", s1.body.token)).status, 401, "admin-revoked session is refused");

  // Optional admin IP allow-list: block localhost when set to a non-matching CIDR, then clear it.
  try {
    const bad = await apiWrite("PUT", "/api/admin/security", { admin_ip_allowlist: ["not-an-ip"] }, adminToken);
    assert.equal(bad.status, 400);
    const set = await apiWrite("PUT", "/api/admin/security", { admin_ip_allowlist: ["198.51.100.0/24"] }, adminToken);
    assert.equal(set.status, 200);
    const blocked = await apiWrite(
      "POST",
      "/api/login/admin",
      { email: `${THROWAWAY_ADMIN.toLowerCase()}@ops.test`, password: THROWAWAY_PASS },
      null
    );
    assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
    assert.equal(blocked.body.code, "IP_NOT_ALLOWED");
  } finally {
    await apiWrite("PUT", "/api/admin/security", { admin_ip_allowlist: [] }, adminToken).catch(() => undefined);
  }
});

// ---------------------------------------------------------------- Task 5: system-issued one-time passwords (F-25)

test("Task 5 (F-25): coordinator cannot choose password (400), print-once slip is audited, and issued OTP forces change even outside production", async () => {
  const sid = `D5-STU-${process.pid}`;
  const stuEmail = `${sid.toLowerCase()}@ops.test`;
  const hash = await bcrypt.hash("StartingPass123!", 4);
  const campus = (await sharedPool.query(`SELECT id FROM campuses ORDER BY id LIMIT 1`)).rows[0].id;
  await sharedPool.query(
    `INSERT INTO students (student_id, email, password, name, campus_id, must_change_password)
     VALUES ($1, $2, $3, 'OTP Test Student', $4, FALSE)
     ON CONFLICT (student_id) DO UPDATE SET password = EXCLUDED.password, must_change_password = FALSE`,
    [sid, stuEmail, hash, campus]
  );

  try {
    // Coordinator trying to pick a password is refused (400).
    const chosen = await apiWrite(
      "POST",
      `/api/coordinator/students/${encodeURIComponent(sid)}/reset-password`,
      { password: "CoordinatorChosen123!" },
      coordinatorToken
    );
    assert.equal(chosen.status, 400, JSON.stringify(chosen.body));

    // Email delivery: queues accounts.send_otp and never returns the password in the HTTP response.
    const emailed = await apiWrite(
      "POST",
      `/api/coordinator/students/${encodeURIComponent(sid)}/reset-password`,
      { delivery: "email" },
      coordinatorToken
    );
    assert.equal(emailed.status, 200, JSON.stringify(emailed.body));
    assert.equal(emailed.body.delivery, "email");
    assert.equal(emailed.body.password, undefined, "emailed OTP is never returned in the API response");

    // Print-once slip: returns 12-char OTP once and writes audit_log 'password_slip_printed'.
    const printed = await apiWrite(
      "POST",
      `/api/coordinator/students/${encodeURIComponent(sid)}/reset-password`,
      { delivery: "print" },
      coordinatorToken
    );
    assert.equal(printed.status, 200, JSON.stringify(printed.body));
    assert.equal(printed.body.delivery, "print");
    assert.equal(printed.body.password.length, 12);

    const slipAudit = (
      await sharedPool.query(
        `SELECT 1 FROM audit_log WHERE action = 'password_slip_printed' AND entity_id = $1`,
        [sid]
      )
    ).rows;
    assert.ok(slipAudit.length >= 1, "password_slip_printed is audited");

    // Signing in with the issued OTP forces a password change even outside production.
    const otpLogin = await apiWrite("POST", "/api/login/student", { email: stuEmail, password: printed.body.password }, null);
    assert.equal(otpLogin.status, 200, JSON.stringify(otpLogin.body));
    assert.equal(otpLogin.body.must_change_password, true);
    const blocked = await apiJson("/api/templates", otpLogin.body.token);
    assert.equal(blocked.status, 403, "normal routes blocked until OTP is changed");
    assert.equal(blocked.body.code, "PASSWORD_CHANGE_REQUIRED");

    // Changing the password clears the block.
    const changed = await apiWrite(
      "PUT",
      `/api/students/${encodeURIComponent(sid)}/password`,
      { current_password: printed.body.password, new_password: "BrandNewPass123!" },
      otpLogin.body.token
    );
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const afterLogin = await apiWrite("POST", "/api/login/student", { email: stuEmail, password: "BrandNewPass123!" }, null);
    assert.equal(afterLogin.status, 200);
    assert.equal(afterLogin.body.must_change_password, false);
    assert.equal((await apiJson("/api/templates", afterLogin.body.token)).status, 200);
  } finally {
    await sharedPool.query(`DELETE FROM sessions WHERE account_kind = 'student' AND account_id = $1`, [sid]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM students WHERE student_id = $1`, [sid]).catch(() => undefined);
  }
});

// ---------------------------------------------------------------- Task 6: read-only "view as" (migration 106, D-21)

test("Task 6 (D-21): coordinator views as in-scope trainee (read-only, audited, 15-min expiry), out-of-scope -> 404, admin -> 403", async () => {
  const lnCampus = (await sharedPool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  const acCampus = (await sharedPool.query(`SELECT id FROM campuses WHERE code = 'AC'`)).rows[0].id;
  const lnCoordId = `D6-LN-CRD-${process.pid}`;
  const lnCoordEmail = `${lnCoordId.toLowerCase()}@ops.test`;
  const lnStuId = `D6-LN-STU-${process.pid}`;
  const acStuId = `D6-AC-STU-${process.pid}`;
  const hash = await bcrypt.hash(THROWAWAY_PASS, 4);

  await sharedPool.query(
    `INSERT INTO coordinators (coordinator_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'LN Scoped Coord', TRUE, FALSE)
     ON CONFLICT (coordinator_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE`,
    [lnCoordId, lnCoordEmail, hash]
  );
  await sharedPool.query(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id)
     VALUES ('faculty', $1, 'coordinator', 'campus', $2) ON CONFLICT DO NOTHING`,
    [lnCoordId, lnCampus]
  );
  await sharedPool.query(
    `INSERT INTO students (student_id, email, password, name, campus_id, must_change_password) VALUES
       ($1, $2, $5, 'LN ViewAs Student', $3, FALSE),
       ($4, $6, $5, 'AC ViewAs Student', $7, FALSE)
     ON CONFLICT (student_id) DO NOTHING`,
    [lnStuId, `${lnStuId.toLowerCase()}@ops.test`, lnCampus, acStuId, hash, `${acStuId.toLowerCase()}@ops.test`, acCampus]
  );

  try {
    const lnLogin = await apiWrite("POST", "/api/login/coordinator", { email: lnCoordEmail, password: THROWAWAY_PASS }, null);
    assert.equal(lnLogin.status, 200);
    const lnToken = lnLogin.body.token;

    // Admin is refused (403).
    const asAdmin = await apiWrite("POST", "/api/view-as", { targetKind: "student", targetId: lnStuId, reason: "Checking support" }, adminToken);
    assert.equal(asAdmin.status, 403);

    // Out-of-scope trainee -> 404 (never leaks existence).
    const outOfScope = await apiWrite("POST", "/api/view-as", { targetKind: "student", targetId: acStuId, reason: "Checking AC student" }, lnToken);
    assert.equal(outOfScope.status, 404);

    // In-scope trainee -> 200 with 15-min read-only token.
    const started = await apiWrite("POST", "/api/view-as", { targetKind: "student", targetId: lnStuId, reason: "Helping trainee check forms" }, lnToken);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const viewToken = started.body.token;
    const impId = started.body.impersonation.id;

    // GET works and is audited as view_as_request.
    const readRes = await apiJson("/api/templates", viewToken);
    assert.equal(readRes.status, 200);

    // Any write is refused with 403 "Viewing as <name> is read-only."
    const writeRes = await apiWrite("POST", "/api/attendance", {}, viewToken);
    assert.equal(writeRes.status, 403, JSON.stringify(writeRes.body));
    assert.equal(writeRes.body.code, "VIEW_AS_READ_ONLY");
    assert.match(writeRes.body.message, /LN ViewAs Student.*read-only/i);

    const audited = (
      await sharedPool.query(
        `SELECT 1 FROM audit_log WHERE action = 'view_as_request' AND entity_id = $1 AND details->>'impersonation_id' = $2`,
        [lnStuId, impId]
      )
    ).rows;
    assert.ok(audited.length >= 1, "every request under view-as is audited");

    // Clock expiry at 15 min (via SQL): next request returns 401.
    await sharedPool.query(`UPDATE impersonations SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [impId]);
    assert.equal((await apiJson("/api/templates", viewToken)).status, 401, "expired view-as token is refused");

    // Ending an active session immediately invalidates it.
    const started2 = await apiWrite("POST", "/api/view-as", { targetKind: "student", targetId: lnStuId, reason: "Second check" }, lnToken);
    assert.equal(started2.status, 200);
    const ended = await apiWrite("POST", "/api/view-as/end", { id: started2.body.impersonation.id }, started2.body.token);
    assert.equal(ended.status, 200);
    assert.equal((await apiJson("/api/templates", started2.body.token)).status, 401);
  } finally {
    await sharedPool.query(`DELETE FROM impersonations WHERE actor_id = $1`, [lnCoordId]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM sessions WHERE account_id = $1`, [lnCoordId]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM students WHERE student_id = ANY($1)`, [[lnStuId, acStuId]]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM coordinators WHERE coordinator_id = $1`, [lnCoordId]).catch(() => undefined);
  }
});

// ---------------------------------------------------------------- Task 7: errors dashboard, readiness, Report a problem

test("Task 7: server errors group by fingerprint and count distinct hashed accounts", async () => {
  const { recordServerError, listGroupedErrors } = require("../src/ops/problems.ts");
  const err1 = new TypeError("Cannot read properties of undefined");
  err1.stack = "TypeError: Cannot read\n    at getAttendance (src/routes/attendance.ts:42:10)\n    at Layer.handle";
  const err2 = new TypeError("Different message same location");
  err2.stack = "TypeError: Different\n    at getAttendance (src/routes/attendance.ts:42:10)\n    at Layer.handle";

  const r1 = await recordServerError(pool, {
    route: "GET /api/attendance",
    error: err1,
    reqId: "req-aaa-1",
    account: { role: "student", id: "26-LN-001" },
  });
  const r2 = await recordServerError(pool, {
    route: "GET /api/attendance",
    error: err2,
    reqId: "req-aaa-2",
    account: { role: "student", id: "26-LN-002" },
  });
  const r3 = await recordServerError(pool, {
    route: "GET /api/attendance",
    error: err1,
    reqId: "req-aaa-3",
    account: { role: "student", id: "26-LN-001" },
  });

  assert.equal(r1.fingerprint, r2.fingerprint, "same route + error class + top frame -> same fingerprint");
  assert.equal(r2.fingerprint, r3.fingerprint);

  const grouped = await listGroupedErrors(pool, { since: new Date(Date.now() - 3600_000) });
  const match = grouped.find((g) => g.fingerprint === r1.fingerprint);
  assert.ok(match, "fingerprint present in grouped errors");
  assert.equal(match.count, 3);
  assert.equal(match.affected_accounts, 2, "distinct hashed accounts = 2");
  assert.equal(match.sample_req_id, "req-aaa-3");
  assert.ok(match.release.length > 0);
  // Raw student ID must never appear in stored row.
  const rawRow = (await pool.query(`SELECT * FROM problem_reports WHERE fingerprint = $1`, [r1.fingerprint])).rows[0];
  assert.ok(!JSON.stringify(rawRow).includes("26-LN-001"), "raw account id must not be stored");

  // GET /api/admin/errors?since= returns grouped errors for admin and 403 for coordinator.
  const asCoord = await apiJson("/api/admin/errors", coordinatorToken);
  assert.equal(asCoord.status, 403);
  const asAdmin = await apiJson(`/api/admin/errors?since=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}`, adminToken);
  assert.equal(asAdmin.status, 200, JSON.stringify(asAdmin.body));
  assert.ok(Array.isArray(asAdmin.body.errors));
  assert.ok(Array.isArray(asAdmin.body.user_reports));
});

test("Task 7: alert email sent once per hour per fingerprint when >20 in 10 min", async () => {
  const { recordServerError } = require("../src/ops/problems.ts");
  await pool.query(
    `INSERT INTO system_admins (admin_id, email, password, name, is_active, must_change_password)
     VALUES ('D7-ALERT-ADM', 'd7-alert@ops.test', 'x', 'Alert Admin', TRUE, FALSE)
     ON CONFLICT (admin_id) DO UPDATE SET is_active = TRUE`
  );
  const sent = [];
  const alertMailer = async (msg) => {
    sent.push(msg);
  };
  const err = new RangeError("Burst failure");
  err.stack = "RangeError: Burst\n    at burstHandler (src/routes/burst.ts:99:5)";

  let t = Date.now();
  const forAlertAdmin = () => sent.filter((m) => m.to === "d7-alert@ops.test");
  // First 20 hits: no alert yet.
  for (let i = 0; i < 20; i++) {
    await recordServerError(pool, { route: "POST /api/burst", error: err, reqId: `req-b-${i}`, now: () => t, alertMailer });
  }
  assert.equal(forAlertAdmin().length, 0, "20 hits should not alert yet");

  // 21st hit exceeds 20/10 min -> sends 1 alert.
  await recordServerError(pool, { route: "POST /api/burst", error: err, reqId: "req-b-21", now: () => t, alertMailer });
  assert.equal(forAlertAdmin().length, 1, "21st hit triggers alert email");

  // 22nd..25th hits within the same hour -> throttled (still 1 alert).
  for (let i = 22; i <= 25; i++) {
    await recordServerError(pool, { route: "POST /api/burst", error: err, reqId: `req-b-${i}`, now: () => t + 1000, alertMailer });
  }
  assert.equal(forAlertAdmin().length, 1, "throttled to 1 alert per hour per fingerprint");

  // After 61 minutes, a fresh spike of 21 hits triggers a second alert.
  t += 61 * 60 * 1000;
  for (let i = 0; i < 21; i++) {
    await recordServerError(pool, { route: "POST /api/burst", error: err, reqId: `req-b2-${i}`, now: () => t, alertMailer });
  }
  assert.equal(forAlertAdmin().length, 2, "alert fires again after 1-hour throttle window");
});

test("Task 7: /api/health/ready reports each dependency", async () => {
  const res = await apiJson("/api/health/ready", null);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, "ok");
  assert.ok(res.body.checks, "checks object present");
  assert.equal(res.body.checks.database?.status, "ok");
  assert.ok(["ok", "error"].includes(res.body.checks.storage?.status));
  assert.ok(["ok", "unconfigured"].includes(res.body.checks.email?.status));
  assert.ok(["ok", "starting", "degraded"].includes(res.body.checks.queue?.status));
  assert.ok(["ok", "unconfigured"].includes(res.body.checks.push?.status));
});

test("Task 7: report a problem stores no email or name", async () => {
  const res = await apiWrite(
    "POST",
    "/api/problem-reports",
    {
      route: "/student/dtr?token=secret123",
      role: "student",
      appVersion: "1.2.3",
      text: "The time-out button froze after tapping submit.",
      requestIds: ["req-1", "req-2", "req-3", "req-4", "req-5", "req-6-dropped"],
      email: "juan.delacruz@psu.edu.ph",
      name: "Juan Dela Cruz",
    },
    null
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const row = (await sharedPool.query(`SELECT * FROM user_problem_reports WHERE id = $1`, [res.body.id])).rows[0];
  assert.ok(row, "report saved");
  assert.equal(row.route, "/student/dtr", "query string stripped from route");
  assert.equal(row.role, "student");
  assert.equal(row.app_version, "1.2.3");
  assert.deepEqual(row.request_ids, ["req-1", "req-2", "req-3", "req-4", "req-5"]);
  const serialized = JSON.stringify(row);
  assert.ok(!serialized.includes("juan.delacruz@psu.edu.ph"), "email must not be stored");
  assert.ok(!serialized.includes("Juan Dela Cruz"), "name must not be stored");

  // Text > 1000 chars -> 400.
  const tooLong = await apiWrite(
    "POST",
    "/api/problem-reports",
    { route: "/student/dtr", role: "student", appVersion: "1.2.3", text: "x".repeat(1001) },
    null
  );
  assert.equal(tooLong.status, 400);

  await sharedPool.query(`DELETE FROM user_problem_reports WHERE id = $1`, [res.body.id]).catch(() => undefined);
});

// ---------------------------------------------------------------- Task 8: bulk import with dry run, idempotency, and undo (migration 108)

function buildMinimalXlsx(rows) {
  const PizZip = require("pizzip");
  const zip = new PizZip();
  const xmlEsc = (s) =>
    String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const colLetter = (idx) => {
    let n = idx + 1;
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };
  const sheetRows = rows
    .map((cells, rIdx) => {
      const cellXml = cells
        .map(
          (val, cIdx) =>
            `<c r="${colLetter(cIdx)}${rIdx + 1}" t="inlineStr"><is><t>${xmlEsc(val)}</t></is></c>`
        )
        .join("");
      return `<row r="${rIdx + 1}">${cellXml}</row>`;
    })
    .join("");
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
  );
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>`
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`
  );
  return zip.generate({ type: "nodebuffer" });
}

async function uploadImport({ kind, filename, buffer, idempotencyKey, token }) {
  const form = new FormData();
  form.append("kind", kind);
  form.append("idempotencyKey", idempotencyKey);
  form.append("file", new Blob([buffer]), filename);
  const res = await fetch(`${apiBaseUrl}/api/imports`, {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test("Task 8 (Review Focus 5): dry run writes nothing, idempotency replays, commit+undo restores, undo refuses after time-in, scope & 5001-row limit enforced", async () => {
  const pid = process.pid;
  const s1 = `D8-STU1-${pid}`;
  const s2 = `D8-STU2-${pid}`;
  const sExisting = `D8-EX-${pid}`;
  const lnCampus = (await sharedPool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  const acCampus = (await sharedPool.query(`SELECT id FROM campuses WHERE code = 'AC'`)).rows[0].id;
  const lnCoordId = `D8-LN-CRD-${pid}`;
  const lnCoordEmail = `${lnCoordId.toLowerCase()}@ops.test`;
  const hash = await bcrypt.hash(THROWAWAY_PASS, 4);

  await sharedPool.query(
    `INSERT INTO coordinators (coordinator_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'D8 LN Coord', TRUE, FALSE)
     ON CONFLICT (coordinator_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE`,
    [lnCoordId, lnCoordEmail, hash]
  );
  await sharedPool.query(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id)
     VALUES ('faculty', $1, 'coordinator', 'campus', $2) ON CONFLICT DO NOTHING`,
    [lnCoordId, lnCampus]
  );
  await sharedPool.query(
    `INSERT INTO students (student_id, email, password, name, campus_id, required_hours, must_change_password)
     VALUES ($1, $2, $3, 'Original Name', $4, 180, FALSE)
     ON CONFLICT (student_id) DO UPDATE SET name = 'Original Name', required_hours = 180`,
    [sExisting, `${sExisting.toLowerCase()}@ops.test`, hash, lnCampus]
  );

  try {
    // 1. 5,001 rows -> 400
    const lines = ["student_id,name,email,campus_code"];
    for (let i = 0; i < 5001; i++) lines.push(`BIG-${i},Name ${i},big${i}@ops.test,LN`);
    const tooMany = await uploadImport({
      kind: "students",
      filename: "too-many.csv",
      buffer: Buffer.from(lines.join("\n"), "utf8"),
      idempotencyKey: `d8-too-many-${pid}`,
      token: adminToken,
    });
    assert.equal(tooMany.status, 400, JSON.stringify(tooMany.body));

    // 2. Scope check: LN-scoped coordinator importing an AC-campus student gets a row error.
    const lnLogin = await apiWrite("POST", "/api/login/coordinator", { email: lnCoordEmail, password: THROWAWAY_PASS }, null);
    assert.equal(lnLogin.status, 200);
    const lnToken = lnLogin.body.token;
    const outScopeCsv = `student_id,name,email,campus_code\nD8-AC-${pid},AC Student,d8-ac-${pid}@ops.test,AC\n`;
    const outScopeRes = await uploadImport({
      kind: "students",
      filename: "out-scope.csv",
      buffer: Buffer.from(outScopeCsv, "utf8"),
      idempotencyKey: `d8-scope-${pid}`,
      token: lnToken,
    });
    assert.equal(outScopeRes.status, 200, JSON.stringify(outScopeRes.body));
    assert.equal(outScopeRes.body.rowsOk, 0);
    assert.equal(outScopeRes.body.rowsFailed, 1);
    assert.match(outScopeRes.body.errors[0].message, /scope/i);

    // 3. Dry run with XLSX (1 insert + 1 update) writes nothing; same idempotency key replays the same batch.
    const xlsxBuf = buildMinimalXlsx([
      ["student_id", "name", "email", "campus_code", "required_hours"],
      [s1, "Imported Student One", `${s1.toLowerCase()}@ops.test`, "LN", "240"],
      [sExisting, "Updated Name", `${sExisting.toLowerCase()}@ops.test`, "LN", "300"],
    ]);
    const idemKey = `d8-batch1-${pid}`;
    const dry1 = await uploadImport({
      kind: "students",
      filename: "students.xlsx",
      buffer: xlsxBuf,
      idempotencyKey: idemKey,
      token: adminToken,
    });
    assert.equal(dry1.status, 200, JSON.stringify(dry1.body));
    assert.equal(dry1.body.rowsOk, 2);
    assert.equal(dry1.body.rowsFailed, 0);

    // Dry run must write nothing to students.
    assert.equal((await sharedPool.query(`SELECT 1 FROM students WHERE student_id = $1`, [s1])).rows.length, 0);
    assert.equal((await sharedPool.query(`SELECT name FROM students WHERE student_id = $1`, [sExisting])).rows[0].name, "Original Name");

    // Idempotency replay returns the exact same batchId.
    const dry2 = await uploadImport({
      kind: "students",
      filename: "students.xlsx",
      buffer: xlsxBuf,
      idempotencyKey: idemKey,
      token: adminToken,
    });
    assert.equal(dry2.status, 200);
    assert.equal(dry2.body.batchId, dry1.body.batchId);
    assert.equal(dry2.body.replayed, true);

    // 4. Commit -> poll until committed -> verify insert + update -> undo -> verify exact restore.
    const commitRes = await apiWrite("POST", `/api/imports/${dry1.body.batchId}/commit`, {}, adminToken);
    assert.ok([200, 202].includes(commitRes.status), JSON.stringify(commitRes.body));
    let batchStatus = commitRes.body.status;
    for (let i = 0; i < 40 && batchStatus !== "committed" && batchStatus !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const poll = await apiJson(`/api/imports/${dry1.body.batchId}`, adminToken);
      batchStatus = poll.body.batch?.status;
    }
    assert.equal(batchStatus, "committed", "batch committed");
    assert.equal((await sharedPool.query(`SELECT 1 FROM students WHERE student_id = $1`, [s1])).rows.length, 1);
    assert.equal((await sharedPool.query(`SELECT name FROM students WHERE student_id = $1`, [sExisting])).rows[0].name, "Updated Name");

    const undo1 = await apiWrite("POST", `/api/imports/${dry1.body.batchId}/undo`, {}, adminToken);
    assert.equal(undo1.status, 200, JSON.stringify(undo1.body));
    assert.equal((await sharedPool.query(`SELECT 1 FROM students WHERE student_id = $1`, [s1])).rows.length, 0, "inserted student removed on undo");
    const restored = (await sharedPool.query(`SELECT name, required_hours FROM students WHERE student_id = $1`, [sExisting])).rows[0];
    assert.equal(restored.name, "Original Name", "updated student restored exactly on undo");
    assert.equal(Number(restored.required_hours), 180);

    // 5. Review Focus #5: commit a student, record a time-in in attendance_logs, undo MUST refuse (409) listing blocking rows.
    const csv2 = `student_id,name,email,campus_code\n${s2},Timed In Trainee,${s2.toLowerCase()}@ops.test,LN\n`;
    const dry3 = await uploadImport({
      kind: "students",
      filename: "timed-in.csv",
      buffer: Buffer.from(csv2, "utf8"),
      idempotencyKey: `d8-batch2-${pid}`,
      token: adminToken,
    });
    assert.equal(dry3.status, 200);
    const commit2 = await apiWrite("POST", `/api/imports/${dry3.body.batchId}/commit`, {}, adminToken);
    assert.ok([200, 202].includes(commit2.status));
    let st2 = commit2.body.status;
    for (let i = 0; i < 40 && st2 !== "committed" && st2 !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 250));
      st2 = (await apiJson(`/api/imports/${dry3.body.batchId}`, adminToken)).body.batch?.status;
    }
    assert.equal(st2, "committed");

    await sharedPool.query(
      `INSERT INTO attendance (student_id, date, time_in) VALUES ($1, CURRENT_DATE, NOW())`,
      [s2]
    );
    const blockedUndo = await apiWrite("POST", `/api/imports/${dry3.body.batchId}/undo`, {}, adminToken);
    assert.equal(blockedUndo.status, 409, JSON.stringify(blockedUndo.body));
    assert.ok(Array.isArray(blockedUndo.body.blockingRows) && blockedUndo.body.blockingRows.length === 1);
    assert.equal(blockedUndo.body.blockingRows[0].entityId, s2);
    // Student must still exist.
    assert.equal((await sharedPool.query(`SELECT 1 FROM students WHERE student_id = $1`, [s2])).rows.length, 1);

    // GET /api/imports lists batches for admin.
    const listRes = await apiJson("/api/imports", adminToken);
    assert.equal(listRes.status, 200);
    assert.ok(Array.isArray(listRes.body.batches) && listRes.body.batches.length >= 2);
  } finally {
    await sharedPool.query(`DELETE FROM attendance WHERE student_id = $1`, [s2]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM students WHERE student_id = ANY($1)`, [[s1, s2, sExisting]]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM import_batches WHERE idempotency_key LIKE $1`, [`d8-%-${pid}`]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM sessions WHERE account_id = $1`, [lnCoordId]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM coordinators WHERE coordinator_id = $1`, [lnCoordId]).catch(() => undefined);
  }
});

// ---------------------------------------------------------------- Task 9: weekly backup restore test (migration 109)

test("Task 9: restore test passes on a fresh backup and records its duration; a truncated dump fails and alerts", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const { runBackupRestoreTest, buildTableManifest, findPgBin } = require("../src/ops/restoreTest.ts");

  await pool.query(
    `INSERT INTO system_admins (admin_id, email, password, name, is_active, must_change_password)
     VALUES ('D9-ALERT-ADM', 'd9-alert@ops.test', 'x', 'DR Alert Admin', TRUE, FALSE)
     ON CONFLICT (admin_id) DO UPDATE SET is_active = TRUE`
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "d9-restore-"));
  const dumpFile = path.join(tmpDir, "fresh.dump");
  const truncatedFile = path.join(tmpDir, "truncated.dump");
  const pgDump = findPgBin("pg_dump");

  try {
    // Capture manifest of the 20 largest tables before dumping.
    const manifest = await buildTableManifest(pool, 20);
    assert.ok(manifest.length > 0, "manifest has tables");

    const dumped = spawnSync(pgDump, ["-Fc", "-f", dumpFile, ownUrl.toString()], { encoding: "utf8" });
    assert.equal(dumped.status, 0, dumped.stderr);

    const alerts = [];
    const alertMailer = async (msg) => {
      alerts.push(msg);
    };

    // 1. Fresh backup passes and records kind='restore_test' + duration_ms in backup_runs.
    const okRes = await runBackupRestoreTest(pool, {
      dumpPath: dumpFile,
      manifest,
      databaseUrl: ownUrl.toString(),
      scratchDbName: `internet_restore_test_${process.pid}`,
      alertMailer,
    });
    assert.equal(okRes.ok, true, JSON.stringify(okRes));
    assert.ok(typeof okRes.durationMs === "number" && okRes.durationMs >= 0);
    assert.deepEqual(okRes.mismatches, []);
    assert.equal(alerts.length, 0, "no alert on passing restore test");

    const okRow = (await pool.query(`SELECT kind, status, duration_ms, mismatches FROM backup_runs WHERE id = $1`, [okRes.id])).rows[0];
    assert.equal(okRow.kind, "restore_test");
    assert.equal(okRow.status, "ok");
    assert.ok(okRow.duration_ms >= 0);

    // 2. Truncated dump fails the test, records status='failed', and sends alert email.
    const raw = fs.readFileSync(dumpFile);
    fs.writeFileSync(truncatedFile, raw.subarray(0, Math.min(256, Math.floor(raw.length / 4))));

    const failRes = await runBackupRestoreTest(pool, {
      dumpPath: truncatedFile,
      manifest,
      databaseUrl: ownUrl.toString(),
      scratchDbName: `internet_restore_test_${process.pid}`,
      alertMailer,
    });
    assert.equal(failRes.ok, false, "truncated dump must fail");
    assert.ok(alerts.some((m) => m.to === "d9-alert@ops.test"), "admin alerted on failed restore test");

    const failRow = (await pool.query(`SELECT kind, status FROM backup_runs WHERE id = $1`, [failRes.id])).rows[0];
    assert.equal(failRow.kind, "restore_test");
    assert.equal(failRow.status, "failed");

    // Admin endpoint POST /api/admin/backups/restore-test requires admin (403 for coordinator).
    const asCoord = await apiWrite("POST", "/api/admin/backups/restore-test", {}, coordinatorToken);
    assert.equal(asCoord.status, 403);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Task 10: settings, campus wizard, privacy, feedback, cache, query counter, seed guard

test("Task 10.1: settings changes are audited and validated (retention 7-365)", async () => {
  const badLow = await apiWrite("PUT", "/api/admin/settings/photo_retention_days", { value: 3 }, adminToken);
  assert.equal(badLow.status, 400);
  const badHigh = await apiWrite("PUT", "/api/admin/settings/photo_retention_days", { value: 400 }, adminToken);
  assert.equal(badHigh.status, 400);

  const ok = await apiWrite("PUT", "/api/admin/settings/photo_retention_days", { value: 120 }, adminToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.value, 120);

  const read = await apiJson("/api/admin/settings", adminToken);
  assert.equal(read.status, 200);
  assert.equal(read.body.settings.photo_retention_days, 120);

  const audit = await sharedPool.query(
    `SELECT 1 FROM audit_log WHERE action = 'admin_setting_updated' AND entity_id = 'photo_retention_days' ORDER BY id DESC LIMIT 1`
  );
  assert.equal(audit.rows.length, 1, "settings update audited");
});

test("Task 10.2: campus wizard creates a usable campus, college, program, and first coordinator grant", async () => {
  const suffix = String(process.pid).slice(-4);
  const code = "ZZ";
  const coordId = `D10-CRD-${process.pid}`;
  const coordEmail = `${coordId.toLowerCase()}@ops.test`;
  try {
    const res = await apiWrite(
      "POST",
      "/api/admin/campuses/onboard",
      {
        code,
        name: `Test Campus ${suffix}`,
        colleges: [
          {
            code: `C${suffix}`,
            name: `College of Test ${suffix}`,
            programs: [{ code: `BS${suffix}`, name: `BS Test ${suffix}`, requiredHours: 300 }],
          },
        ],
        coordinator: { id: coordId, name: "Campus First Coord", email: coordEmail },
      },
      adminToken
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.campus.code, code);
    assert.equal(res.body.collegesCreated, 1);
    assert.equal(res.body.programsCreated, 1);
    assert.ok(res.body.coordinator.oneTimePassword.length >= 12);

    // First coordinator can sign in with issued OTP and must change password.
    const login = await apiWrite("POST", "/api/login/coordinator", {
      email: coordEmail,
      password: res.body.coordinator.oneTimePassword,
    }, null);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.must_change_password, true);

    const grants = await sharedPool.query(
      `SELECT scope_kind, scope_id FROM role_grants WHERE account_id = $1 AND role = 'coordinator'`,
      [coordId]
    );
    assert.equal(grants.rows.length, 1);
    assert.equal(grants.rows[0].scope_kind, "campus");
    assert.equal(Number(grants.rows[0].scope_id), Number(res.body.campus.id));
  } finally {
    await sharedPool.query(`DELETE FROM sessions WHERE account_id = $1`, [coordId]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM role_grants WHERE account_id = $1`, [coordId]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM coordinators WHERE coordinator_id = $1`, [coordId]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM campuses WHERE code = $1`, [code]).catch(() => undefined);
  }
});

test("Task 10.3 & 10.4: data export contains only subject records; deletion refused while legal retention applies", async () => {
  const PizZip = require("pizzip");
  const s1 = `D10-SUB1-${process.pid}`;
  const s2 = `D10-SUB2-${process.pid}`;
  const lnCampus = (await sharedPool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  const hash = await bcrypt.hash(THROWAWAY_PASS, 4);

  await sharedPool.query(
    `INSERT INTO students (student_id, email, password, name, campus_id, must_change_password) VALUES
       ($1, $2, $5, 'Subject One', $3, FALSE),
       ($4, $6, $5, 'Other Student Secret', $3, FALSE)
     ON CONFLICT (student_id) DO NOTHING`,
    [s1, `${s1.toLowerCase()}@ops.test`, lnCampus, s2, hash, `${s2.toLowerCase()}@ops.test`]
  );
  await sharedPool.query(`INSERT INTO attendance (student_id, date, time_in) VALUES ($1, CURRENT_DATE, NOW())`, [s1]);

  try {
    // Create export request and download ZIP.
    const expReq = await apiWrite(
      "POST",
      "/api/admin/privacy/requests",
      { subjectKind: "student", subjectId: s1, kind: "export", reason: "RA 10173 subject access" },
      adminToken
    );
    assert.equal(expReq.status, 201, JSON.stringify(expReq.body));

    const zipResp = await fetch(`${apiBaseUrl}/api/admin/privacy/requests/${expReq.body.request.id}/export`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(zipResp.status, 200);
    const zipBuf = Buffer.from(await zipResp.arrayBuffer());
    const zip = new PizZip(zipBuf);
    const profileJson = zip.file("profile.json").asText();
    assert.ok(profileJson.includes("Subject One"), "export includes subject");
    assert.ok(!profileJson.includes("Other Student Secret"), "export never includes other students");
    const attJson = zip.file("attendance.json").asText();
    assert.ok(attJson.includes(s1));
    assert.ok(!attJson.includes(s2));

    // Create deletion request -> refused (409) because s1 has recent attendance under legal retention.
    const delReq = await apiWrite(
      "POST",
      "/api/admin/privacy/requests",
      { subjectKind: "student", subjectId: s1, kind: "delete", reason: "Subject requested erasure" },
      adminToken
    );
    assert.equal(delReq.status, 201);
    const delExec = await apiWrite("POST", `/api/admin/privacy/requests/${delReq.body.request.id}/delete`, {}, adminToken);
    assert.equal(delExec.status, 409, JSON.stringify(delExec.body));
    assert.match(delExec.body.message, /retention/i);

    // List privacy requests.
    const list = await apiJson("/api/admin/privacy/requests", adminToken);
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body.requests));
  } finally {
    await sharedPool.query(`DELETE FROM attendance WHERE student_id = ANY($1)`, [[s1, s2]]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM data_requests WHERE subject_id = ANY($1)`, [[s1, s2]]).catch(() => undefined);
    await sharedPool.query(`DELETE FROM students WHERE student_id = ANY($1)`, [[s1, s2]]).catch(() => undefined);
  }
});

test("Task 10.5: opening a restricted document writes an access log", async () => {
  const { recordRestrictedDocumentAccess } = require("../src/ops/privacy.ts");
  await recordRestrictedDocumentAccess(sharedPool, {
    actorRole: "coordinator",
    actorId: THROWAWAY_COORD,
    documentId: 999999,
    docType: "Medical Certificate",
    studentId: "DEMO-STU-0001",
  });
  const logged = await sharedPool.query(
    `SELECT 1 FROM audit_log WHERE action = 'restricted_document_accessed' AND entity_id = '999999' ORDER BY id DESC LIMIT 1`
  );
  assert.equal(logged.rows.length, 1, "restricted document access audited");
});

test("Task 10.6: feedback stores no personal data and whats-new returns CHANGES.md top section", async () => {
  const res = await apiWrite(
    "POST",
    "/api/feedback",
    {
      role: "student",
      route: "/student/home?secret=1",
      appVersion: "1.2.3",
      category: "ui",
      message: "The weekly report form is easy to use.",
      email: "private@psu.edu.ph",
      name: "Private Name",
    },
    null
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const row = (await sharedPool.query(`SELECT * FROM feedback_items WHERE id = $1`, [res.body.id])).rows[0];
  assert.ok(row);
  assert.equal(row.route, "/student/home");
  assert.ok(!JSON.stringify(row).includes("private@psu.edu.ph"));
  assert.ok(!JSON.stringify(row).includes("Private Name"));

  const board = await apiJson("/api/admin/feedback", adminToken);
  assert.equal(board.status, 200);
  assert.ok(board.body.items.some((i) => Number(i.id) === Number(res.body.id)));

  const patched = await apiWrite("PATCH", `/api/admin/feedback/${res.body.id}`, { status: "reviewed" }, adminToken);
  assert.equal(patched.status, 200);

  const whatsNew = await apiJson("/api/whats-new", null);
  assert.equal(whatsNew.status, 200);
  assert.ok(typeof whatsNew.body.title === "string" && whatsNew.body.title.length > 0);

  await sharedPool.query(`DELETE FROM feedback_items WHERE id = $1`, [res.body.id]).catch(() => undefined);
});

test("Task 10.7 & 10.8: seed refuses in production; reference cache works; no sampled request exceeds 30 queries", async () => {
  // 10.7: seed-demo refuses when NODE_ENV=production or APP_ENV=production.
  const prodSeed = spawnSync("npx tsx src/scripts/seed-demo.ts", {
    cwd: backendDir,
    env: { ...process.env, NODE_ENV: "production", APP_ENV: "production" },
    shell: true,
    encoding: "utf8",
  });
  assert.notEqual(prodSeed.status, 0, "seed-demo must refuse in production");
  assert.match(prodSeed.stderr + prodSeed.stdout, /staging|local|production/i);

  // 10.8: reference TTL cache caches loader result within 60 s and invalidates cleanly.
  const { TtlCache } = require("../src/ops/refCache.ts");
  const cache = new TtlCache(60_000);
  let loads = 0;
  const v1 = await cache.getOrLoad("terms", async () => (++loads, ["2025-2026"]));
  const v2 = await cache.getOrLoad("terms", async () => (++loads, ["2026-2027"]));
  assert.deepEqual(v1, ["2025-2026"]);
  assert.deepEqual(v2, ["2025-2026"]);
  assert.equal(loads, 1);
  cache.invalidate("terms");
  const v3 = await cache.getOrLoad("terms", async () => (++loads, ["2026-2027"]));
  assert.deepEqual(v3, ["2026-2027"]);
  assert.equal(loads, 2);

  // 10.8: X-Query-Count header on sampled routes stays <= 30.
  for (const route of ["/api/admin/settings", "/api/admin/errors", "/api/admin/feedback", "/api/imports"]) {
    const r = await fetch(`${apiBaseUrl}${route}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(r.status, 200, route);
    const qCount = Number(r.headers.get("x-query-count") || "0");
    assert.ok(qCount <= 30, `${route} ran ${qCount} queries (> 30)`);
  }
});

// ---------------------------------------------------------------- Task 11: Chaos drills

test("Task 11 chaos drill: killed DB connection makes readiness probe red (503 unavailable)", async () => {
  const { checkReadiness } = require("../src/ops/problems.ts");
  const brokenPool = {
    query: async () => {
      throw new Error("ECONNREFUSED 127.0.0.1:5434");
    },
  };
  const ready = await checkReadiness(brokenPool, { pushConfigured: () => false });
  assert.equal(ready.ok, false);
  assert.equal(ready.status, "unavailable");
  assert.equal(ready.checks.database.status, "error");
});
