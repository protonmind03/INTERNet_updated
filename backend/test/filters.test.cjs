// Plan C (Unified Filter Engine) tests.
// Task 1: trainee_facts materialized view, band boundaries, needs_support thresholds, and index usage.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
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
});

after(async () => {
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
