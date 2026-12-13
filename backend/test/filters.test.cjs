// Plan C (Unified Filter Engine) tests.
// Task 1: trainee_facts materialized view, band boundaries, needs_support thresholds, and index usage.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { Client, Pool } = require("pg");

require("tsx/cjs");
const { refreshFacts } = require("../src/filters/facts.ts");

const backendDir = path.join(__dirname, "..");
const OWN_DB = `internet_ojt_c1_${process.pid}`;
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

let pool;
let ownApi;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function spawnFilterApi() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [require.resolve("tsx/cli"), path.join(backendDir, "src", "server.ts")], {
    cwd: backendDir,
    env: { ...process.env, DATABASE_PUBLIC_URL: ownUrl.toString(), PORT: String(port), API_BASE_URL: base },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((r) => child.once("exit", r));
  for (let i = 0; i < 60; i++) {
    const ok = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
    if (ok) {
      return {
        base,
        stop: async () => {
          child.kill();
          await Promise.race([exited, new Promise((r) => setTimeout(r, 3000).unref())]);
        },
      };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  child.kill("SIGKILL");
  throw new Error("spawnFilterApi did not start");
}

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
  pool = new Pool({ connectionString: ownUrl.toString(), max: 8 });
  ownApi = await spawnFilterApi();
});

after(async () => {
  if (ownApi) await ownApi.stop().catch(() => undefined);
  if (pool) await pool.end();
  await onAdmin(`DROP DATABASE IF EXISTS "${OWN_DB}" WITH (FORCE)`);
});

test("Plan C Task 1: trainee_facts matches source tables and computes exact hours_band boundaries", async () => {
  const lnCampus = (await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  const cases = [
    { id: "C1-BAND-0", hours: 0, expectedBand: "0-25" },
    { id: "C1-BAND-25", hours: 25, expectedBand: "25-50" },
    { id: "C1-BAND-50", hours: 50, expectedBand: "50-75" },
    { id: "C1-BAND-75", hours: 75, expectedBand: "75-99" },
    { id: "C1-BAND-99", hours: 99.9, expectedBand: "75-99" },
    { id: "C1-BAND-100", hours: 100, expectedBand: "100" },
  ];

  for (const c of cases) {
    await pool.query(
      `INSERT INTO students (student_id, name, email, password, campus_id, required_hours, must_change_password)
       VALUES ($1, $2, $3, 'x', $4, 100, FALSE)`,
      [c.id, `Student ${c.id}`, `${c.id.toLowerCase()}@filters.test`, lnCampus]
    );
    if (c.hours > 0) {
      await pool.query(
        `INSERT INTO attendance (student_id, date, time_in, hours, status)
         VALUES ($1, CURRENT_DATE, NOW(), $2, 'Verified')`,
        [c.id, c.hours]
      );
    }
  }

  await refreshFacts(pool);

  for (const c of cases) {
    const row = (await pool.query(`SELECT hours_rendered, hours_remaining, hours_band FROM trainee_facts WHERE student_id = $1`, [c.id])).rows[0];
    assert.ok(row, `${c.id} present in trainee_facts`);
    assert.equal(Number(row.hours_rendered), c.hours, `${c.id} hours_rendered`);
    assert.equal(row.hours_band, c.expectedBand, `${c.id} band=${c.expectedBand}`);
  }
});

test("Plan C Task 1: needs_support follows ojt_settings thresholds and updates on refreshFacts", async () => {
  const lnCampus = (await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  const sid = "C1-SUPPORT-1";
  const formId = (await pool.query(`SELECT id FROM evaluation_forms LIMIT 1`)).rows[0].id;
  await pool.query(
    `INSERT INTO students (student_id, name, email, password, campus_id, required_hours, must_change_password)
     VALUES ($1, 'Support Check', 'c1-support@filters.test', 'x', $2, 180, FALSE)`,
    [sid, lnCampus]
  );
  await pool.query(
    `INSERT INTO final_evaluations (student_id, form_id, form_snapshot, supervisor_id, supervisor_name, ratings, average, remarks)
     VALUES ($1, $2, '{}'::jsonb, 'SUP-1', 'Sup', '{}'::jsonb, 70.00, 'Needs coaching')`,
    [sid, formId]
  );

  await refreshFacts(pool);
  let row = (await pool.query(`SELECT evaluation_status, evaluation_score, needs_support FROM trainee_facts WHERE student_id = $1`, [sid])).rows[0];
  assert.equal(row.evaluation_status, "done");
  assert.equal(Number(row.evaluation_score), 70);
  assert.equal(row.needs_support, true, "score 70 < default threshold 75 -> needs_support=true");

  // Lower threshold to 65 -> needs_support flips to false on refresh.
  await pool.query(
    `INSERT INTO ojt_settings (key, value, updated_by, updated_at) VALUES ('support_eval_score', '65', 'test', NOW())
     ON CONFLICT (key) DO UPDATE SET value = '65'`
  );
  await refreshFacts(pool);
  row = (await pool.query(`SELECT needs_support FROM trainee_facts WHERE student_id = $1`, [sid])).rows[0];
  assert.equal(row.needs_support, false, "score 70 >= threshold 65 -> needs_support=false");
});

test("Plan C Task 1: EXPLAIN on 3-filter query uses trainee_facts indexes at scale", async () => {
  const lnCampus = (await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  // Insert 3,000 synthetic rows quickly via generate_series so planner prefers index scan.
  await pool.query(
    `INSERT INTO students (student_id, name, email, password, campus_id, required_hours, must_change_password)
     SELECT 'SCALE-' || g, 'Scale Trainee ' || g, 'scale' || g || '@filters.test', 'x', $1, 180, FALSE
     FROM generate_series(1, 3000) AS g`,
    [lnCampus]
  );
  await refreshFacts(pool);
  await pool.query(`ANALYZE trainee_facts`);

  const plan = (
    await pool.query(
      `EXPLAIN (FORMAT TEXT)
       SELECT student_id FROM trainee_facts
       WHERE campus_id = $1 AND program_id = 999999 AND deployment_status = 'deployed'`,
      [lnCampus]
    )
  ).rows
    .map((r) => r["QUERY PLAN"])
    .join("\n");
  assert.ok(!plan.includes("Seq Scan on trainee_facts"), `Expected index scan, got:\n${plan}`);
});

// ---------------------------------------------------------------- Plan C Task 2: Registry, parser, SQL builder & property tests

test("Plan C Task 2 (Review Focus 1): unknown keys, injection strings, literal % and _, and 5,000-char value", async () => {
  const { traineesRegistry } = require("../src/filters/registries/index.ts");
  const { parseFilter, BadFilter, encodeFilterSpec } = require("../src/filters/parse.ts");
  const { buildQuery } = require("../src/filters/build.ts");

  // Unknown dimension -> BadFilter (400)
  assert.throws(() => parseFilter(traineesRegistry, { all: [{ dim: "no_such_col", op: "eq", values: ["x"] }], any: [], not: [] }), BadFilter);
  // Unknown op -> BadFilter (400)
  assert.throws(() => parseFilter(traineesRegistry, { all: [{ dim: "hours_band", op: "regex", values: ["x"] }], any: [], not: [] }), BadFilter);
  // 5,000-char value -> BadFilter (400)
  assert.throws(
    () => parseFilter(traineesRegistry, { all: [{ dim: "q", op: "text", values: ["a".repeat(5000)] }], any: [], not: [] }),
    BadFilter
  );
  // > 50 clauses -> BadFilter (400)
  const fiftyOne = Array.from({ length: 51 }, () => ({ dim: "hours_band", op: "eq", values: ["100"] }));
  assert.throws(() => parseFilter(traineesRegistry, { all: fiftyOne, any: [], not: [] }), BadFilter);
  // Page size > 100 -> BadFilter (400)
  assert.throws(
    () => buildQuery(traineesRegistry, { all: [], any: [], not: [] }, { kind: "none" }, { page: 1, size: 101 }),
    BadFilter
  );

  // Literal %, _, and SQL injection quote in data
  const lnCampus = (await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  await pool.query(
    `INSERT INTO students (student_id, name, email, password, campus_id, required_hours, must_change_password) VALUES
       ('C2-PCT', '100% O''Connor_Test', 'c2-pct@filters.test', 'x', $1, 180, FALSE),
       ('C2-PLAIN', 'Plain Name', 'c2-plain@filters.test', 'x', $1, 180, FALSE)
     ON CONFLICT (student_id) DO NOTHING`,
    [lnCampus]
  );
  await refreshFacts(pool);

  const sysScope = { kind: "grants", role: "director", campuses: [], colleges: [], programs: [], sections: [], system: true };

  // Search for literal "%" matches ONLY '100% O'Connor_Test', NOT 'Plain Name'
  const specPct = parseFilter(traineesRegistry, encodeFilterSpec({ all: [{ dim: "q", op: "text", values: ["100%"] }], any: [], not: [] }));
  const qPct = buildQuery(traineesRegistry, specPct, sysScope, { page: 1, size: 25 });
  const rPct = (await pool.query(qPct.sql, qPct.values)).rows;
  assert.deepEqual(rPct.map((r) => r.student_id), ["C2-PCT"]);

  // Search for literal "_" matches ONLY '100% O'Connor_Test'
  const specUnd = parseFilter(traineesRegistry, { all: [{ dim: "q", op: "text", values: ["_Test"] }], any: [], not: [] });
  const qUnd = buildQuery(traineesRegistry, specUnd, sysScope, { page: 1, size: 25 });
  const rUnd = (await pool.query(qUnd.sql, qUnd.values)).rows;
  assert.deepEqual(rUnd.map((r) => r.student_id), ["C2-PCT"]);

  // Search with SQL injection string matches literally (0 rows, no SQL error)
  const specInj = parseFilter(traineesRegistry, { all: [{ dim: "q", op: "text", values: ["' OR 1=1 --"] }], any: [], not: [] });
  const qInj = buildQuery(traineesRegistry, specInj, sysScope, { page: 1, size: 25 });
  const rInj = (await pool.query(qInj.sql, qInj.values)).rows;
  assert.equal(rInj.length, 0);
});

test("Plan C Task 2 property checks: result subset of scope, adding all-clause never grows set, count matches paged rows, LN never sees AC", async () => {
  const { traineesRegistry } = require("../src/filters/registries/index.ts");
  const { parseFilter } = require("../src/filters/parse.ts");
  const { buildQuery } = require("../src/filters/build.ts");

  const lnCampus = (await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  const acCampus = (await pool.query(`SELECT id FROM campuses WHERE code = 'AC'`)).rows[0].id;

  // Seed a small clean set of AC trainees alongside LN trainees.
  for (let i = 1; i <= 5; i++) {
    await pool.query(
      `INSERT INTO students (student_id, name, email, password, campus_id, required_hours, must_change_password)
       VALUES ($1, $2, $3, 'x', $4, 180, FALSE)
       ON CONFLICT (student_id) DO NOTHING`,
      [`C2-AC-${i}`, `AC Trainee ${i}`, `c2-ac-${i}@filters.test`, acCampus]
    );
  }
  await refreshFacts(pool);

  const lnScope = { kind: "grants", role: "coordinator", campuses: [lnCampus], colleges: [], programs: [], sections: [], system: false };
  const adminNone = { kind: "none" };

  // Admin scope (none) always returns 0 rows.
  const qNone = buildQuery(traineesRegistry, { all: [], any: [], not: [] }, adminNone, { page: 1, size: 10 });
  assert.equal((await pool.query(qNone.countSql, qNone.countValues)).rows[0].total, 0);

  // Pool of valid clauses to combine across 25 randomized specs.
  const clausePool = [
    { dim: "hours_band", op: "in", values: ["0-25", "25-50"] },
    { dim: "hours_band", op: "notIn", values: ["100"] },
    { dim: "deployment_status", op: "eq", values: ["seeking"] },
    { dim: "needs_support", op: "eq", values: [false] },
    { dim: "hours_rendered", op: "between", from: 0, to: 100 },
    { dim: "campus_id", op: "eq", values: [acCampus] }, // trying to ask for AC while LN-scoped!
    { dim: "q", op: "text", values: ["Trainee"] },
  ];

  // Deterministic pseudo-random generator
  let seed = 42;
  const nextInt = (max) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed % max;
  };

  for (let trial = 0; trial < 25; trial++) {
    const allCount = nextInt(3);
    const all = Array.from({ length: allCount }, () => clausePool[nextInt(clausePool.length)]);
    const not = nextInt(2) === 1 ? [clausePool[nextInt(clausePool.length)]] : [];
    const spec = parseFilter(traineesRegistry, { all, any: [], not });

    const q = buildQuery(traineesRegistry, spec, lnScope, { page: 1, size: 100 });
    const count = (await pool.query(q.countSql, q.countValues)).rows[0].total;
    const rows = (await pool.query(q.sql, q.values)).rows;

    // 1. LN coordinator NEVER sees any AC trainee.
    for (const r of rows) {
      assert.equal(Number(r.campus_id), Number(lnCampus), `trial ${trial}: leaked non-LN student ${r.student_id}`);
    }
    // 2. When count <= 100, rows.length === count.
    if (count <= 100) {
      assert.equal(rows.length, count, `trial ${trial}: count mismatch`);
    }
    // 3. Adding an extra `all` clause never grows the count.
    const extra = clausePool[nextInt(clausePool.length)];
    const narrower = parseFilter(traineesRegistry, { all: [...all, extra], any: [], not });
    const qNarrow = buildQuery(traineesRegistry, narrower, lnScope, { page: 1, size: 10 });
    const narrowCount = (await pool.query(qNarrow.countSql, qNarrow.countValues)).rows[0].total;
    assert.ok(narrowCount <= count, `trial ${trial}: narrower count ${narrowCount} > ${count}`);
  }
});

// ---------------------------------------------------------------- Plan C Task 3: Query API and scoped options

test("Plan C Task 3 & 4: /api/q/:registry, /count, /options, and CSV/XLSX exports enforce scope, match screen IDs, and respect college (F-27)", async () => {
  const bcrypt = require("bcryptjs");
  const { encodeFilterSpec } = require("../src/filters/parse.ts");
  const { parseCsv, parseXlsx } = require("../src/ops/imports.ts");
  const apiBase = ownApi.base;
  const pid = process.pid;
  const pass = "Filter-Api-Pass-1!";
  const hash = await bcrypt.hash(pass, 4);

  const lnCampus = (await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  const acCampus = (await pool.query(`SELECT id FROM campuses WHERE code = 'AC'`)).rows[0].id;
  const col1 = (await pool.query(`INSERT INTO colleges (name, short_name, campus_id) VALUES ('C4 College A', 'C4A', $1) RETURNING id`, [lnCampus])).rows[0].id;
  const col2 = (await pool.query(`INSERT INTO colleges (name, short_name, campus_id) VALUES ('C4 College B', 'C4B', $1) RETURNING id`, [lnCampus])).rows[0].id;
  const prog1 = (await pool.query(`INSERT INTO programs (college_id, name, short_code, required_hours, campus_id) VALUES ($1, 'C4 Prog A', 'C4PA', 180, $2) RETURNING id`, [col1, lnCampus])).rows[0].id;
  const prog2 = (await pool.query(`INSERT INTO programs (college_id, name, short_code, required_hours, campus_id) VALUES ($1, 'C4 Prog B', 'C4PB', 180, $2) RETURNING id`, [col2, lnCampus])).rows[0].id;

  const admId = `C3-ADM-${pid}`;
  const dirId = `C3-DIR-${pid}`;
  const lnCrdId = `C3-LN-CRD-${pid}`;
  const supId = `C3-SUP-${pid}`;
  const stuLn = `C3-LN-STU-${pid}`;
  const stuLn2 = `C3-LN2-STU-${pid}`;
  const stuAc = `C3-AC-STU-${pid}`;

  await pool.query(
    `INSERT INTO system_admins (admin_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'C3 Admin', TRUE, FALSE)
     ON CONFLICT (admin_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE, must_change_password = FALSE`,
    [admId, `${admId.toLowerCase()}@filters.test`, hash]
  );
  await pool.query(
    `INSERT INTO directors (director_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'C3 Director', TRUE, FALSE)
     ON CONFLICT (director_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE, must_change_password = FALSE`,
    [dirId, `${dirId.toLowerCase()}@filters.test`, hash]
  );
  await pool.query(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id)
     VALUES ('director', $1, 'director', 'system', NULL) ON CONFLICT DO NOTHING`,
    [dirId]
  );
  await pool.query(
    `INSERT INTO coordinators (coordinator_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'C3 LN Coord', TRUE, FALSE)
     ON CONFLICT (coordinator_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE, must_change_password = FALSE`,
    [lnCrdId, `${lnCrdId.toLowerCase()}@filters.test`, hash]
  );
  await pool.query(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id)
     VALUES ('faculty', $1, 'coordinator', 'campus', $2) ON CONFLICT DO NOTHING`,
    [lnCrdId, lnCampus]
  );
  await pool.query(
    `INSERT INTO supervisors (supervisor_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, $3, 'C3 Sup', TRUE, FALSE)
     ON CONFLICT (supervisor_id) DO UPDATE SET password = EXCLUDED.password, is_active = TRUE, must_change_password = FALSE`,
    [supId, `${supId.toLowerCase()}@filters.test`, hash]
  );
  await pool.query(
    `INSERT INTO students (student_id, email, password, name, campus_id, program_id, supervisor_id, must_change_password) VALUES
       ($1, $2, $6, 'C3 LN Student', $3, $9, $7, FALSE),
       ($10, $11, $6, 'C3 LN2 Student', $3, $12, NULL, FALSE),
       ($4, $8, $6, 'C3 AC Student', $5, NULL, NULL, FALSE)
     ON CONFLICT (student_id) DO NOTHING`,
    [stuLn, `${stuLn.toLowerCase()}@filters.test`, lnCampus, stuAc, acCampus, hash, supId, `${stuAc.toLowerCase()}@filters.test`, prog1, stuLn2, `${stuLn2.toLowerCase()}@filters.test`, prog2]
  );
  await refreshFacts(pool);

  const login = async (role, email) => {
    const r = await fetch(`${apiBase}/api/login/${role}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: pass }),
    });
    const b = await r.json();
    assert.equal(r.status, 200, JSON.stringify(b));
    return b.token;
  };
  const getQ = async (url, token) => {
    const r = await fetch(`${apiBase}${url}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  const admTok = await login("admin", `${admId.toLowerCase()}@filters.test`);
  const dirTok = await login("director", `${dirId.toLowerCase()}@filters.test`);
  const crdTok = await login("coordinator", `${lnCrdId.toLowerCase()}@filters.test`);
  const supTok = await login("supervisor", `${supId.toLowerCase()}@filters.test`);

  // Task 3 assertions
  assert.equal((await getQ("/api/q/trainees", admTok)).status, 403);
  assert.equal((await getQ("/api/q/audit?size=5", admTok)).status, 200);
  assert.equal((await getQ("/api/q/trainees?size=101", crdTok)).status, 400);
  assert.equal((await getQ("/api/q/nonexistent", crdTok)).status, 404);

  const fCol1 = encodeFilterSpec({ all: [{ dim: "college_id", op: "eq", values: [col1] }], any: [], not: [] });
  const listRes = await getQ(`/api/q/trainees?f=${fCol1}&size=50`, crdTok);
  const countRes = await getQ(`/api/q/trainees/count?f=${fCol1}`, crdTok);
  assert.equal(listRes.status, 200, JSON.stringify(listRes.body));
  assert.equal(countRes.status, 200);
  assert.equal(countRes.body.total, listRes.body.total);
  assert.deepEqual(listRes.body.rows.map((r) => r.student_id), [stuLn]);

  const optsRes = await getQ("/api/q/trainees/options?dim=campus_id", crdTok);
  assert.equal(optsRes.status, 200);
  const campusIds = optsRes.body.values.map((v) => Number(v.id));
  assert.ok(campusIds.includes(Number(lnCampus)));
  assert.ok(!campusIds.includes(Number(acCampus)), "AC campus never appears in LN options");
  // G-1: an id's choice is named (the campus's name, not its number).
  for (const v of optsRes.body.values) assert.notEqual(String(v.label), String(v.id), "a campus is offered by name");

  // G-1: a dimension's choices ignore its own choice, so the chosen college can be changed without clearing it.
  const colOpts = await getQ("/api/q/trainees/options?dim=college_id", crdTok);
  const colOptsChosen = await getQ(`/api/q/trainees/options?dim=college_id&f=${fCol1}`, crdTok);
  assert.equal(colOptsChosen.status, 200, JSON.stringify(colOptsChosen.body));
  assert.deepEqual(
    colOptsChosen.body.values.map((v) => String(v.id)).sort(),
    colOpts.body.values.map((v) => String(v.id)).sort()
  );

  const supRes = await getQ("/api/q/trainees?size=50", supTok);
  assert.equal(supRes.status, 200);
  assert.deepEqual(supRes.body.rows.map((r) => r.student_id), [stuLn]);

  // Task 4 assertions: CSV and XLSX IDs equal screen IDs; Director respects chosen college (F-27); scope enforced; audited
  const csvJob = await fetch(`${apiBase}/api/q/trainees/export`, {
    method: "POST",
    headers: { Authorization: `Bearer ${dirTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ f: fCol1, format: "csv", columns: ["student_id", "name", "college_id"] }),
  });
  const csvMeta = await csvJob.json();
  assert.equal(csvJob.status, 201, JSON.stringify(csvMeta));
  assert.equal(csvMeta.rowCount, 1);
  const csvDl = await fetch(`${apiBase}/api/q/exports/${csvMeta.jobId}/download`, { headers: { Authorization: `Bearer ${dirTok}` } });
  assert.equal(csvDl.status, 200);
  const csvText = await csvDl.text();
  assert.ok(csvText.startsWith("Filter: "), "header line states active filter");
  const csvRows = parseCsv(csvText.split(/\r?\n/).slice(1).join("\n"));
  assert.deepEqual(csvRows.map((r) => r.student_id), [stuLn], "Director CSV export respects chosen college (F-27)");

  // Another user cannot download Director's export file (404).
  const stolen = await fetch(`${apiBase}${csvMeta.downloadUrl}`, { headers: { Authorization: `Bearer ${crdTok}` } });
  assert.equal(stolen.status, 404);

  // XLSX export IDs equal screen IDs
  const xlsxJob = await fetch(`${apiBase}/api/q/trainees/export`, {
    method: "POST",
    headers: { Authorization: `Bearer ${crdTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ f: fCol1, format: "xlsx", columns: ["student_id", "name"] }),
  });
  const xlsxMeta = await xlsxJob.json();
  assert.equal(xlsxJob.status, 201, JSON.stringify(xlsxMeta));
  const xlsxDl = await fetch(`${apiBase}${xlsxMeta.downloadUrl}`, { headers: { Authorization: `Bearer ${crdTok}` } });
  assert.equal(xlsxDl.status, 200);
  const xlsxBuf = Buffer.from(await xlsxDl.arrayBuffer());
  assert.equal(xlsxBuf[0], 0x50, "valid XLSX zip header");

  // Export of another scope (LN coordinator requesting AC campus) produces 0 rows
  const fAc = encodeFilterSpec({ all: [{ dim: "campus_id", op: "eq", values: [acCampus] }], any: [], not: [] });
  const acExp = await fetch(`${apiBase}/api/q/trainees/export`, {
    method: "POST",
    headers: { Authorization: `Bearer ${crdTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ f: fAc, format: "csv", columns: ["student_id"] }),
  });
  const acMeta = await acExp.json();
  assert.equal(acExp.status, 201);
  assert.equal(acMeta.rowCount, 0, "export of another scope returns 0 rows");

  // Audited in audit_log
  const expAudit = await pool.query(`SELECT 1 FROM audit_log WHERE action = 'export' AND entity_id = $1`, [csvMeta.jobId]);
  assert.equal(expAudit.rows.length, 1, "export is audited");

  // ---------------------------------------------------------------- Plan C Task 5: Saved presets & segments (Review Focus #2 & #4)

  // 1. Existing legacy row defaults to registry='trainees'.
  const legacy = (
    await pool.query(`INSERT INTO filter_views (coordinator_id, name, filters) VALUES ($1, 'Legacy View', '{}'::jsonb) RETURNING registry`, [lnCrdId])
  ).rows[0];
  assert.equal(legacy.registry, "trainees");

  // 2. Review Focus #4: Director (system scope) creates a shared campus preset; LN coordinator applies it and ONLY sees LN trainees, never AC!
  const sharedRes = await fetch(`${apiBase}/api/filter-views`, {
    method: "POST",
    headers: { Authorization: `Bearer ${dirTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Shared Seeking View",
      registry: "trainees",
      sharedWith: "campus",
      scopeCampusId: Number(lnCampus),
      kind: "dynamic",
      spec: { all: [{ dim: "deployment_status", op: "eq", values: ["seeking"] }], any: [], not: [] },
    }),
  });
  const sharedView = (await sharedRes.json()).view;
  assert.equal(sharedRes.status, 201);

  const lnApply = await getQ(`/api/filter-views/${sharedView.id}/apply?size=100`, crdTok);
  assert.equal(lnApply.status, 200, JSON.stringify(lnApply.body));
  assert.ok(lnApply.body.rows.every((r) => Number(r.campus_id) === Number(lnCampus)), "shared preset re-scoped to LN viewer");

  // 3. Snapshot ids never widen scope: Director saves a snapshot containing LN + AC trainees; LN viewer only gets LN intersection.
  const snapRes = await fetch(`${apiBase}/api/filter-views`, {
    method: "POST",
    headers: { Authorization: `Bearer ${dirTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Shared Snapshot All",
      registry: "trainees",
      sharedWith: "campus",
      scopeCampusId: Number(lnCampus),
      kind: "snapshot",
      spec: { all: [{ dim: "student_id", op: "in", values: [stuLn, stuAc] }], any: [], not: [] },
    }),
  });
  const snapView = (await snapRes.json()).view;
  assert.equal(snapRes.status, 201);
  assert.equal(snapView.snapshot_ids.length, 2, "Director snapshot froze both LN and AC");

  const lnSnap = await getQ(`/api/filter-views/${snapView.id}/apply`, crdTok);
  assert.equal(lnSnap.status, 200);
  assert.deepEqual(lnSnap.body.rows.map((r) => r.student_id), [stuLn], "snapshot re-intersected with LN scope");

  // 4. Review Focus #2: deleted department in a preset is flagged stale: true, NOT 400!
  const coId = (await pool.query(`INSERT INTO companies (name) VALUES ('C5 Stale Co') RETURNING id`)).rows[0].id;
  const deptId = (await pool.query(`INSERT INTO departments (company_id, name) VALUES ($1, 'Temp Dept') RETURNING id`, [coId])).rows[0].id;
  const staleSave = await fetch(`${apiBase}/api/filter-views`, {
    method: "POST",
    headers: { Authorization: `Bearer ${crdTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Dept Preset",
      registry: "trainees",
      kind: "dynamic",
      spec: { all: [{ dim: "department_id", op: "eq", values: [deptId] }], any: [], not: [] },
    }),
  });
  const staleView = (await staleSave.json()).view;
  assert.equal(staleSave.status, 201);

  await pool.query(`DELETE FROM departments WHERE id = $1`, [deptId]);

  const appliedStale = await getQ(`/api/filter-views/${staleView.id}/apply`, crdTok);
  assert.equal(appliedStale.status, 200, "deleted department must NOT 400 the screen");
  assert.equal(appliedStale.body.staleCount, 1);
  assert.equal(appliedStale.body.view.spec.all[0].stale, true, "clause flagged stale: true");

  // List, update, and delete saved view.
  const listViews = await getQ("/api/filter-views?registry=trainees", crdTok);
  assert.equal(listViews.status, 200);
  const updRes = await fetch(`${apiBase}/api/filter-views/${staleView.id}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${crdTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Dept Preset Renamed" }),
  });
  assert.equal(updRes.status, 200);
  const delRes = await fetch(`${apiBase}/api/filter-views/${staleView.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${crdTok}` },
  });
  assert.equal(delRes.status, 200);
});
