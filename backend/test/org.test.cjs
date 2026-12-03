const assert = require("node:assert/strict");
const test = require("node:test");
const { Client } = require("pg");
const { jsonRequest, login, authHeaders } = require("./helpers.cjs");
const { buildOrgFixture, PREFIX } = require("./fixtures/org.cjs");

async function sql(text, params = []) {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    return (await db.query(text, params)).rows;
  } finally {
    await db.end();
  }
}

test("every college, program, student and company has a campus after migrate", async () => {
  const [row] = await sql(
    `SELECT (SELECT COUNT(*) FROM colleges WHERE campus_id IS NULL)::int AS colleges,
            (SELECT COUNT(*) FROM programs WHERE campus_id IS NULL)::int AS programs,
            (SELECT COUNT(*) FROM students WHERE campus_id IS NULL)::int AS students,
            (SELECT COUNT(*) FROM companies c WHERE NOT EXISTS (SELECT 1 FROM company_campuses cc WHERE cc.company_id = c.id))::int AS companies`
  );
  assert.deepEqual(row, { colleges: 0, programs: 0, students: 0, companies: 0 });
});

test("the nine campuses exist and only Lingayen is active", async () => {
  const rows = await sql(`SELECT code, is_active, onboarded_at IS NOT NULL AS onboarded FROM campuses ORDER BY code`);
  assert.equal(rows.length, 9);
  assert.deepEqual(rows.filter((r) => r.is_active).map((r) => r.code), ["LN"]);
  assert.equal(rows.find((r) => r.code === "LN").onboarded, true);
});

test("the same program code may exist on two campuses, but not twice on one", async () => {
  const fx = await buildOrgFixture();
  await buildOrgFixture(); // twice is safe
  const bsit = await sql(`SELECT campus_id FROM programs WHERE LOWER(short_code) = 'bsit' ORDER BY campus_id`);
  assert.deepEqual(bsit.map((r) => r.campus_id).sort(), [fx.campuses.ln, fx.campuses.ac].sort());
  await assert.rejects(
    sql(`INSERT INTO programs (college_id, name, short_code) VALUES ($1, $2, 'bsit')`, [fx.acCollegeId, `${PREFIX}Another`]),
    /programs_campus_short_code_key/
  );
});

test("program text links within the student's campus", async () => {
  const fx = await buildOrgFixture();
  const stamp = Date.now();
  // Inactive: the link does not depend on it, and an active trainee would
  // join the running term (trigger, migration 021) that api.test.cjs counts.
  try {
    const [ac] = await sql(
      `INSERT INTO students (student_id, email, password, name, program, campus_id, is_active) VALUES ($1, $2, 'x', $3, 'BSIT', $4, FALSE) RETURNING program_id`,
      [`${PREFIX}${stamp}-AC`, `b-fx-${stamp}-ac@internet.test`, `${PREFIX}AC Student`, fx.campuses.ac]
    );
    const [ln] = await sql(
      `INSERT INTO students (student_id, email, password, name, program, campus_id, is_active) VALUES ($1, $2, 'x', $3, 'BSIT', $4, FALSE) RETURNING program_id`,
      [`${PREFIX}${stamp}-LN`, `b-fx-${stamp}-ln@internet.test`, `${PREFIX}LN Student`, fx.campuses.ln]
    );
    assert.equal(ac.program_id, fx.acBsitId);
    assert.equal(ln.program_id, fx.lnBsitId);
  } finally {
    await sql(`DELETE FROM students WHERE student_id = ANY($1::text[])`, [[`${PREFIX}${stamp}-AC`, `${PREFIX}${stamp}-LN`]]);
  }
});

test("a student a coordinator creates is on the coordinator's campus", async () => {
  const fx = await buildOrgFixture();
  const { token } = await login("coordinator", fx.acCoordinator.email, fx.acCoordinator.password);
  const stamp = Date.now();
  try {
    const { response, body } = await jsonRequest("/api/coordinator/students", {
      method: "POST",
      headers: { ...authHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({
        student_id: `${PREFIX}${stamp}-API`,
        email: `b-fx-${stamp}-api@internet.test`,
        password: "StartPass123!",
        name: `${PREFIX}API Student`,
        program: "BSIT",
      }),
    });
    // Made through the API, it joined the running term (trigger, migration
    // 021): taken out at once, so api.test.cjs's term counts can see it for a
    // few milliseconds at most.
    await sql(`UPDATE students SET term_id = NULL WHERE student_id LIKE $1`, [`${PREFIX}${stamp}-%`]);
    assert.equal(response.status, 201, JSON.stringify(body));
    assert.equal(body.student.program_id, fx.acBsitId);
    const [row] = await sql(`SELECT campus_id FROM students WHERE student_id = $1`, [`${PREFIX}${stamp}-API`]);
    assert.equal(row.campus_id, fx.campuses.ac);
    // An LN program's id is not a program of this campus.
    const wrong = await jsonRequest("/api/coordinator/students", {
      method: "POST",
      headers: { ...authHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({
        student_id: `${PREFIX}${stamp}-BAD`, email: `b-fx-${stamp}-bad@internet.test`,
        password: "StartPass123!", name: `${PREFIX}Bad`, program_id: fx.lnBsitId,
      }),
    });
    assert.equal(wrong.response.status, 400);
  } finally {
    await sql(`DELETE FROM students WHERE student_id LIKE $1`, [`${PREFIX}${stamp}-%`]);
  }
});

test("the campus list is readable by a coordinator", async () => {
  const { token } = await login("coordinator", process.env.COORDINATOR_DEMO_EMAIL || "coordinator@internet.psu.edu.ph", process.env.COORDINATOR_DEMO_PASSWORD || "Coordinator123!");
  const { response, body } = await jsonRequest("/api/coordinator/campuses", { headers: authHeaders(token) });
  assert.equal(response.status, 200);
  assert.equal(body.campuses.length, 9);
  assert.equal(body.campuses[0].code, "LN");
});
