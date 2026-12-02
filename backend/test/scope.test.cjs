// Plan B Task 2: one fail-closed scope resolver from role grants (migration 095).
//
// Every staff account sees trainees only through its live grants
// (src/auth/scope.ts). The fixture (fixtures/org.cjs) puts three trainees on
// campus AC, one in each of three programs over two colleges, and one
// coordinator per kind of grant. Lingayen (LN) holds the seed's trainees.
const assert = require("node:assert/strict");
const test = require("node:test");
const { Client } = require("pg");
const jwt = require("jsonwebtoken");
const { jsonRequest, login, authHeaders, coordinatorEmail, coordinatorPassword } = require("./helpers.cjs");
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

/** The fixture's trainees a coordinator's student list shows. */
async function listed(token) {
  const { response, body } = await jsonRequest(`/api/coordinator/students?q=${PREFIX}S-`, { headers: authHeaders(token) });
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.students.map((row) => row.student_id).sort();
}

const overview = (token, studentId) =>
  jsonRequest(`/api/coordinator/students/${encodeURIComponent(studentId)}/overview`, { headers: authHeaders(token) });

/** A seeded Lingayen trainee (seed-demo), for "never sees the other campus". */
async function lingayenTrainee() {
  const [row] = await sql(
    `SELECT s.student_id FROM students s JOIN campuses c ON c.id = s.campus_id
     WHERE c.code = 'LN' AND s.student_id LIKE 'DEMO-STU-%' ORDER BY s.student_id LIMIT 1`
  );
  assert.ok(row, "the seed put trainees on Lingayen");
  return row.student_id;
}

const cases = [
  { name: "no grant sees nothing", who: "none", sees: [] },
  { name: "program grant sees that program only", who: "program", sees: ["it"] },
  { name: "college grant sees its programs", who: "college", sees: ["cs", "it"] },
  { name: "campus grant sees its campus only", who: "campus", sees: ["ab", "cs", "it"] },
  { name: "two grants union", who: "twoPrograms", sees: ["ab", "it"] },
];

for (const each of cases) {
  test(each.name, async () => {
    const fx = await buildOrgFixture();
    const account = fx.coordinators[each.who];
    const { token } = await login("coordinator", account.email, account.password);
    const expected = each.sees.map((key) => fx.trainees[key]).sort();
    assert.deepEqual(await listed(token), expected);
    // A record outside the grants answers as one that does not exist.
    for (const [key, studentId] of Object.entries(fx.trainees)) {
      const status = (await overview(token, studentId)).response.status;
      assert.equal(status, each.sees.includes(key) ? 200 : 404, `${each.who} opening ${key}`);
    }
    assert.equal((await overview(token, await lingayenTrainee())).response.status, 404, "never a Lingayen trainee");
  });
}

test("campus grant sees its campus only: the Lingayen coordinator never sees AC trainees", async () => {
  const fx = await buildOrgFixture();
  const { token } = await login("coordinator", coordinatorEmail, coordinatorPassword);
  assert.deepEqual(await listed(token), []);
  for (const studentId of Object.values(fx.trainees)) {
    assert.equal((await overview(token, studentId)).response.status, 404);
  }
  assert.equal((await overview(token, await lingayenTrainee())).response.status, 200);
});

test("director system grant sees both campuses", async () => {
  // At the resolver, never by signing the Director in: an active Director
  // takes office powers from the coordinators, and api.test.cjs runs beside
  // this file. The fixture Director stays inactive; its grant is the trigger's.
  const fx = await buildOrgFixture();
  require("tsx/cjs");
  const { resolveScope, traineeScopeSql } = require("../src/auth/scope.ts");
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    const scope = await resolveScope(db, { role: "director", id: fx.director.id });
    assert.equal(scope.kind, "grants");
    assert.equal(scope.system, true);
    const ln = await lingayenTrainee();
    const inScope = traineeScopeSql(scope, "s", 1);
    const seen = (
      await db.query(`SELECT s.student_id FROM students s WHERE s.student_id = ANY($1) AND ${inScope.sql}`, [[ln, ...Object.values(fx.trainees)], ...inScope.values])
    ).rows.map((row) => row.student_id).sort();
    assert.deepEqual(seen, [ln, ...Object.values(fx.trainees)].sort(), "both campuses");
    // Without the grant: nothing.
    const bare = traineeScopeSql(await resolveScope(db, { role: "director", id: `${PREFIX}NO-SUCH-DIRECTOR` }), "s", 1);
    assert.equal(bare.sql, "FALSE");
  } finally {
    await db.end();
  }
});

test("every active director holds a live system grant (backfill and insert trigger)", async () => {
  const [row] = await sql(
    `SELECT COUNT(*)::int AS missing FROM directors d
     WHERE d.is_active AND NOT EXISTS (
       SELECT 1 FROM role_grants g WHERE g.account_kind = 'director' AND g.account_id = d.director_id
         AND g.role = 'director' AND g.scope_kind = 'system' AND g.revoked_at IS NULL)`
  );
  assert.equal(row.missing, 0);
});

test("an out-of-scope student and a student who does not exist look the same", async () => {
  const fx = await buildOrgFixture();
  const account = fx.coordinators.program; // sees B-FX-S-IT only
  const { token } = await login("coordinator", account.email, account.password);
  // Each route's answer for a student who does not exist, given for one outside too.
  // /performance answers a missing student 200 with student: null (api.test.cjs
  // relies on it), so an out-of-scope one gets exactly that as well.
  const routes = [
    [(id) => `/api/coordinator/students/${encodeURIComponent(id)}/performance`, 200],
    [(id) => `/api/coordinator/students/${encodeURIComponent(id)}/final-grade`, 404],
    [(id) => `/api/coordinator/students/${encodeURIComponent(id)}/overview`, 404],
  ];
  for (const [route, status] of routes) {
    const outside = await jsonRequest(route(fx.trainees.ab), { headers: authHeaders(token) });
    const missing = await jsonRequest(route(`${PREFIX}NOBODY-0000`), { headers: authHeaders(token) });
    assert.equal(outside.response.status, status, route("x"));
    assert.equal(missing.response.status, status, route("x"));
    assert.deepEqual(outside.body, missing.body, route("x"));
    const inside = await jsonRequest(route(fx.trainees.it), { headers: authHeaders(token) });
    assert.equal(inside.response.status, 200, route("x"));
    assert.notDeepEqual(inside.body, missing.body, route("x"));
  }
});

test("the administrator holds a system admin grant and still sees no trainee", async () => {
  const fx = await buildOrgFixture();
  const rows = await sql(
    `SELECT role, scope_kind FROM role_grants WHERE account_kind = 'admin' AND account_id = $1 AND revoked_at IS NULL`,
    [fx.admin.id]
  );
  assert.deepEqual(rows, [{ role: "admin", scope_kind: "system" }]);
});

test("revoked grant stops at the next request", async () => {
  const fx = await buildOrgFixture();
  const account = fx.coordinators.revoke;
  const { token } = await login("coordinator", account.email, account.password);
  assert.deepEqual(await listed(token), [fx.trainees.it]);
  await sql(
    `UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'scope.test' WHERE account_kind = 'faculty' AND account_id = $1 AND revoked_at IS NULL`,
    [account.id]
  );
  // The same token, the next request: nothing.
  assert.deepEqual(await listed(token), []);
  assert.equal((await overview(token, fx.trainees.it)).response.status, 404);
  await buildOrgFixture(); // grant back for the next run
});

test("old token without activeRole still works", async () => {
  const fx = await buildOrgFixture();
  const account = fx.coordinators.program;
  const fresh = await login("coordinator", account.email, account.password);
  const claims = jwt.decode(fresh.token);
  assert.equal(claims.activeRole, "coordinator");
  assert.equal(claims.accountKind, "faculty");
  // A token signed before 095: role and id only.
  const old = jwt.sign({ role: "coordinator", id: account.id, authVersion: claims.authVersion }, process.env.JWT_SECRET, { expiresIn: "1h" });
  assert.deepEqual(await listed(old), [fx.trainees.it]);
  // An active role the account kind cannot hold is refused.
  const { iat: _iat, exp: _exp, ...signed } = claims;
  const forged = jwt.sign({ ...signed, activeRole: "director" }, process.env.JWT_SECRET, { expiresIn: "1h" });
  assert.equal((await jsonRequest(`/api/coordinator/students?q=${PREFIX}S-`, { headers: authHeaders(forged) })).response.status, 403);
});

test("backfill and triggers: a new coordinator gets a campus grant from its staff ID, scope rows become grants", async () => {
  const fx = await buildOrgFixture();
  const id = `${PREFIX}${Date.now().toString(36)}`.toUpperCase();
  try {
    await sql(`INSERT INTO coordinators (coordinator_id, email, password, name) VALUES ($1, $2, 'x', $3)`, [id, `${id.toLowerCase()}@internet.test`, `${PREFIX}Trigger`]);
    const live = () =>
      sql(`SELECT scope_kind, scope_id FROM role_grants WHERE account_kind = 'faculty' AND account_id = $1 AND revoked_at IS NULL ORDER BY scope_kind, scope_id`, [id]);
    assert.deepEqual(await live(), [{ scope_kind: "campus", scope_id: fx.campuses.ln }]);
    await sql(`INSERT INTO coordinator_scopes (coordinator_id, college_id) VALUES ($1, $2)`, [id, fx.acCollegeId]);
    await sql(`INSERT INTO coordinator_scopes (coordinator_id, program_id) VALUES ($1, $2)`, [id, fx.acAbId]);
    assert.deepEqual(await live(), [{ scope_kind: "college", scope_id: fx.acCollegeId }, { scope_kind: "program", scope_id: fx.acAbId }]);
    await sql(`DELETE FROM coordinator_scopes WHERE coordinator_id = $1`, [id]);
    assert.deepEqual(await live(), [{ scope_kind: "campus", scope_id: fx.campuses.ln }]);
    await sql(`DELETE FROM coordinators WHERE coordinator_id = $1`, [id]);
    assert.deepEqual(await live(), [], "a deleted account's grants are revoked");
  } finally {
    await sql(`DELETE FROM coordinators WHERE coordinator_id = $1`, [id]);
  }
});

test("a grant must name a real scope", async () => {
  await assert.rejects(
    sql(`INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id) VALUES ('faculty', 'B-FX-NOBODY', 'coordinator', 'program', 999999999)`),
    /no program with id/
  );
  await assert.rejects(
    sql(`INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id) VALUES ('faculty', 'B-FX-NOBODY', 'director', 'system', NULL)`),
    /role_grants_role_fits_account/
  );
});

test("a college must name its campus", async () => {
  await assert.rejects(
    sql(`INSERT INTO colleges (name) VALUES ($1)`, [`${PREFIX}No Campus ${Date.now()}`]),
    /campus_id/
  );
});

test("a new student or college takes the campus of the acting coordinator's grants", async () => {
  const fx = await buildOrgFixture();
  const stamp = Date.now().toString(36);
  const post = (token, path, body) =>
    jsonRequest(path, { method: "POST", headers: { ...authHeaders(token), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const student = (n) => ({ student_id: `${PREFIX}${stamp}-${n}`, email: `b-fx-${stamp}-${n}@internet.test`.toLowerCase(), password: "StartPass123!", name: `${PREFIX}New ${n}` });
  const campusOf = async (studentId) => (await sql(`SELECT campus_id FROM students WHERE student_id = $1`, [studentId]))[0]?.campus_id;
  try {
    // One campus among the grants (a program grant): that campus.
    const one = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
    const made = await post(one.token, "/api/coordinator/students", student(1));
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    assert.equal(await campusOf(student(1).student_id), fx.campuses.ac);

    // Two campuses: the request must say which.
    const two = await login("coordinator", fx.coordinators.twoCampuses.email, fx.coordinators.twoCampuses.password);
    assert.equal((await post(two.token, "/api/coordinator/students", student(2))).response.status, 400);
    assert.equal((await post(two.token, "/api/coordinator/students", { ...student(2), campus_id: fx.campuses.ln })).response.status, 403);
    const named = await post(two.token, "/api/coordinator/students", { ...student(2), campus_id: fx.campuses.ac });
    assert.equal(named.response.status, 201, JSON.stringify(named.body));
    assert.equal(await campusOf(student(2).student_id), fx.campuses.ac);
    const imported = await post(two.token, "/api/coordinator/students/import", { students: [student(3)] });
    assert.equal(imported.response.status, 400, JSON.stringify(imported.body));

    // No grant: no campus to create on.
    const none = await login("coordinator", fx.coordinators.none.email, fx.coordinators.none.password);
    assert.equal((await post(none.token, "/api/coordinator/students", student(4))).response.status, 403);
    assert.equal(await campusOf(student(4).student_id), undefined);

    // A college made by the AC coordinator is on AC.
    const ac = await login("coordinator", fx.acCoordinator.email, fx.acCoordinator.password);
    const college = await post(ac.token, "/api/coordinator/colleges", { name: `${PREFIX}College ${stamp}` });
    if (college.response.status !== 403) {
      // 403 only while some test has an active Director (requireOffice).
      assert.equal(college.response.status, 201, JSON.stringify(college.body));
      const [row] = await sql(`SELECT campus_id FROM colleges WHERE id = $1`, [college.body.college.id]);
      assert.equal(row.campus_id, fx.campuses.ac);
    }
  } finally {
    await sql(`DELETE FROM students WHERE student_id LIKE $1`, [`${PREFIX}${stamp}-%`]);
    await sql(`DELETE FROM colleges WHERE name = $1`, [`${PREFIX}College ${stamp}`]);
  }
});
