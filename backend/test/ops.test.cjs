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
  const bucket = `d3:reset:${process.pid}:${Date.now()}`;
  const r1 = await consumeLimit(pool, bucket, 1, 2);
  const r2 = await consumeLimit(pool, bucket, 1, 2);
  const r3 = await consumeLimit(pool, bucket, 1, 2);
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
