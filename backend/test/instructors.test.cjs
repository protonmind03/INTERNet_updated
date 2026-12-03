// Plan B Task 6: the Subject Instructor, and acting as another role (migration 096).
//
// An instructor is a faculty account (a coordinators row) holding only
// instructor grants. Who they see is the sections they teach in an open term,
// inside those grants (src/auth/scope.ts). Fixture-owned people only
// (fixtures/org.cjs buildInstructorFixture): INSTR, a pure instructor of the
// AC BSIT section; BOTH, a coordinator of AC BSIT and an instructor of the
// BSCS section. The Director is never activated: the Director routes run in
// a small app of this file that stands in for the Director's gate (the
// handlers are the real ones, on the shared database).
const assert = require("node:assert/strict");
const test = require("node:test");
const http = require("node:http");
const { Client, Pool } = require("pg");
const express = require("express");
const jwt = require("jsonwebtoken");
const { jsonRequest, login, authHeaders } = require("./helpers.cjs");
const { buildInstructorFixture, PREFIX } = require("./fixtures/org.cjs");

require("tsx/cjs");
const { resolveScope } = require("../src/auth/scope.ts");
const { registerInstructorAccountRoutes } = require("../src/routes/instructorAccounts.ts");

async function sql(text, params = []) {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    return (await db.query(text, params)).rows;
  } finally {
    await db.end();
  }
}

const enc = encodeURIComponent;
const MISSING = `${PREFIX}NOBODY-0000`;

function call(token, method, route, body) {
  const headers = authHeaders(token);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return jsonRequest(route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

const signIn = (account) => login("coordinator", account.email, account.password);

test("coordinator creates an instructor only inside its grant", async () => {
  const fx = await buildInstructorFixture();
  const coordinator = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
  const email = `b-fx-made-${Date.now().toString(36)}@internet.test`;
  const body = (blockId, extra = {}) => ({
    name: `${PREFIX}Made Instructor`,
    email,
    password: "StartingPass123!",
    sections: [{ block_id: blockId, term_id: fx.terms.open, subject_code: "IT402" }],
    ...extra,
  });
  let madeId;
  try {
    // The BSCS section is outside this coordinator's BSIT grant: not found, nothing written.
    const outside = await call(coordinator.token, "POST", "/api/coordinator/instructors", body(fx.blocks.cs));
    assert.equal(outside.response.status, 404, JSON.stringify(outside.body));
    const missing = await call(coordinator.token, "POST", "/api/coordinator/instructors", body(999999999));
    assert.equal(missing.response.status, 404);
    assert.deepEqual(missing.body, outside.body, "outside and missing cannot be told apart");
    assert.equal((await sql(`SELECT 1 FROM coordinators WHERE email = $1`, [email])).length, 0);
    // A weak password and no sections are refused before anything is made.
    assert.equal((await call(coordinator.token, "POST", "/api/coordinator/instructors", body(fx.blocks.it, { password: "short" }))).response.status, 400);
    assert.equal((await call(coordinator.token, "POST", "/api/coordinator/instructors", body(fx.blocks.it, { sections: [] }))).response.status, 400);

    const made = await call(coordinator.token, "POST", "/api/coordinator/instructors", body(fx.blocks.it));
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    madeId = made.body.instructor.coordinator_id;
    assert.match(madeId, /^\d{2}-AC-\d{3}$/, "a staff ID on the campus of the section");
    // Only an instructor grant, on that section: no coordinator grant.
    const grants = await sql(`SELECT role, scope_kind, scope_id, granted_by FROM role_grants WHERE account_id = $1 AND revoked_at IS NULL`, [madeId]);
    assert.deepEqual(grants.map((g) => [g.role, g.scope_kind, Number(g.scope_id), g.granted_by]), [["instructor", "section", fx.blocks.it, fx.coordinators.program.id]]);
    const taught = await sql(`SELECT block_id, term_id, subject_code FROM instructor_sections WHERE account_id = $1`, [madeId]);
    assert.deepEqual(taught.map((row) => [row.block_id, row.term_id, row.subject_code]), [[fx.blocks.it, fx.terms.open, "IT402"]]);
    const audit = await sql(`SELECT action FROM audit_log WHERE actor_id = $1 AND entity_id = $2`, [fx.coordinators.program.id, madeId]);
    assert.ok(audit.some((row) => row.action === "instructor.create"));
    const grantAudit = await sql(`SELECT 1 FROM audit_log WHERE action = 'grant.create' AND details->>'account_id' = $1`, [madeId]);
    assert.equal(grantAudit.length, 1, "the grant is audited");

    // The same email is not made twice.
    assert.equal((await call(coordinator.token, "POST", "/api/coordinator/instructors", body(fx.blocks.it))).response.status, 409);

    // Sections change inside the grant only.
    const put = (sections) => call(coordinator.token, "PUT", `/api/coordinator/instructors/${enc(madeId)}/sections`, { sections });
    assert.equal((await put([{ block_id: fx.blocks.cs, term_id: fx.terms.open }])).response.status, 404);
    const saved = await put([{ block_id: fx.blocks.it, term_id: fx.terms.open, subject_code: "IT499" }]);
    assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.sections.map((row) => row.subject_code), ["IT499"]);
    const choices = await call(coordinator.token, "GET", "/api/coordinator/instructors/choices");
    assert.equal(choices.response.status, 200);
    const offered = choices.body.sections.map((row) => row.block_id);
    assert.ok(offered.includes(fx.blocks.it), "the BSIT section is offered");
    assert.ok(!offered.includes(fx.blocks.cs) && !offered.includes(fx.blocks.itClosed), "not another program's, nor a closed term's");
    const listed = await call(coordinator.token, "GET", "/api/coordinator/instructors");
    assert.equal(listed.response.status, 200);
    assert.ok(listed.body.instructors.some((row) => row.coordinator_id === madeId));
    // A coordinator with no part of that section finds neither the account nor its sections.
    const none = await login("coordinator", fx.coordinators.none.email, fx.coordinators.none.password);
    assert.equal((await call(none.token, "PUT", `/api/coordinator/instructors/${enc(madeId)}/sections`, { sections: [] })).response.status, 404);
    assert.ok(!(await call(none.token, "GET", "/api/coordinator/instructors")).body.instructors.some((row) => row.coordinator_id === madeId));

    // The instructor signs in on the staff sign-in, acting as an instructor.
    const session = await login("coordinator", email, "StartingPass123!");
    assert.equal(session.active_role, "instructor");
    assert.equal(jwt.decode(session.token).activeRole, "instructor");
    // Neither a student, an admin nor an instructor makes instructors.
    assert.equal((await call(session.token, "POST", "/api/coordinator/instructors", body(fx.blocks.it))).response.status, 403);
  } finally {
    if (madeId) await sql(`DELETE FROM coordinators WHERE coordinator_id = $1`, [madeId]);
  }
});

test("instructor sees only their sections", async () => {
  const fx = await buildInstructorFixture();
  const instructor = await signIn(fx.instructors.instr);
  assert.equal(jwt.decode(instructor.token).activeRole, "instructor");
  const get = (path) => call(instructor.token, "GET", path);

  const list = await get("/api/instructor/trainees");
  assert.equal(list.response.status, 200);
  const ids = list.body.trainees.map((row) => row.student_id);
  assert.ok(ids.includes(fx.trainees.it), "their section's trainee");
  for (const hidden of [fx.trainees.cs, fx.trainees.ab, fx.noSection]) assert.ok(!ids.includes(hidden), `${hidden} is outside their sections`);

  // Outside and missing answer alike, on every route about one trainee.
  for (const suffix of ["", "/attendance", "/journals", "/evaluation", "/deployment"]) {
    const outside = await get(`/api/instructor/trainees/${enc(fx.trainees.cs)}${suffix}`);
    const missing = await get(`/api/instructor/trainees/${enc(MISSING)}${suffix}`);
    assert.equal(outside.response.status, 404, `outside ${suffix}`);
    assert.deepEqual(outside.body, missing.body, `outside and missing alike ${suffix}`);
    assert.equal((await get(`/api/instructor/trainees/${enc(fx.trainees.it)}${suffix}`)).response.status, 200, `inside ${suffix}`);
  }
  // A trainee with no section is invisible, not just unlisted.
  assert.equal((await get(`/api/instructor/trainees/${enc(fx.noSection)}`)).response.status, 404);

  // Home: the section, a count (no names) of trainees in the program without one.
  const home = await get("/api/instructor/home");
  assert.equal(home.response.status, 200, JSON.stringify(home.body));
  assert.deepEqual(home.body.sections.map((row) => [row.block_id, row.subject_code]), [[fx.blocks.it, "IT401"]], "the closed term's section is not theirs");
  assert.equal(typeof home.body.without_section, "number");
  const [{ count }] = await sql(
    `SELECT COUNT(*)::int AS count FROM students WHERE is_active = TRUE AND block_id IS NULL AND program_id = $1`,
    [fx.acBsitId]
  );
  assert.equal(home.body.without_section, count);
  assert.ok(home.body.without_section >= 1);
  assert.ok(!JSON.stringify(home.body).includes(fx.noSection), "no name of a trainee without a section");

  // Companies and supervisors are those of their trainees, not of the campus.
  const companies = (await get("/api/instructor/companies")).body.companies.map((row) => row.id);
  assert.ok(companies.includes(fx.companies.a.id));
  for (const hidden of [fx.companies.b.id, fx.companies.ln.id, fx.companies.idor.id]) assert.ok(!companies.includes(hidden));
  const supervisors = (await get("/api/instructor/supervisors")).body.supervisors.map((row) => row.supervisor_id);
  assert.ok(supervisors.includes(fx.supervisors.a1.id));
  for (const hidden of [fx.supervisors.a2.id, fx.supervisors.b1.id, fx.supervisors.ln.id]) assert.ok(!supervisors.includes(hidden));

  // Reviewing a weekly report: theirs, not another section's. (Their own weeks, apart from the
  // fixture's, which permissions.test.cjs decides at the same time.)
  const week = "2026-01-12";
  for (const student of [fx.trainees.it, fx.trainees.cs]) {
    await sql(
      `INSERT INTO journals (student_id, week_start, activities, learnings, status) VALUES ($1, $2, 'B-FX instructor week', 'B-FX learnings', 'Reviewed')
       ON CONFLICT (student_id, week_start) DO UPDATE SET instructor_reviewed_by = NULL, instructor_reviewed_at = NULL, instructor_notes = NULL, status = 'Reviewed'`,
      [student, week]
    );
  }
  const [mine] = await sql(`SELECT id FROM journals WHERE student_id = $1 AND week_start = $2`, [fx.trainees.it, week]);
  const [theirs] = await sql(`SELECT id FROM journals WHERE student_id = $1 AND week_start = $2`, [fx.trainees.cs, week]);
  try {
    assert.ok((await get("/api/instructor/home")).body.pending_review >= 1, "a waiting report is counted");
    const reviewed = await call(instructor.token, "PATCH", `/api/instructor/journals/${mine.id}/review`, { notes: "B-FX good work." });
    assert.equal(reviewed.response.status, 200, JSON.stringify(reviewed.body));
    assert.equal(reviewed.body.journal.status, "Reviewed", "the supervisor's status is left as it was");
    const [after] = await sql(`SELECT instructor_reviewed_by, instructor_notes, review_notes FROM journals WHERE id = $1`, [mine.id]);
    assert.deepEqual([after.instructor_reviewed_by, after.instructor_notes, after.review_notes], [fx.instructors.instr.id, "B-FX good work.", null]);
    const listed = await get(`/api/instructor/trainees/${enc(fx.trainees.it)}/journals`);
    assert.ok(listed.body.journals.some((row) => row.id === mine.id && row.instructor_reviewed_at));
    const outside = await call(instructor.token, "PATCH", `/api/instructor/journals/${theirs.id}/review`, { notes: "x" });
    const missing = await call(instructor.token, "PATCH", `/api/instructor/journals/999999999/review`, { notes: "x" });
    assert.equal(outside.response.status, 404);
    assert.deepEqual(outside.body, missing.body);
    const [untouched] = await sql(`SELECT instructor_reviewed_at FROM journals WHERE id = $1`, [theirs.id]);
    assert.equal(untouched.instructor_reviewed_at, null);

    // A note to their sections reaches their trainee and nobody else.
    const sent = await call(instructor.token, "POST", "/api/instructor/announcements", { title: "B-FX instructor note", message: "B-FX note for the section." });
    assert.equal(sent.response.status, 201, JSON.stringify(sent.body));
    assert.equal(sent.body.recipients, 1);
    assert.equal((await call(instructor.token, "POST", "/api/instructor/announcements", { title: "B-FX instructor note", message: "B-FX note.", block_id: fx.blocks.cs })).response.status, 409);
  } finally {
    await sql(`DELETE FROM notifications WHERE title = 'Announcement: B-FX instructor note'`);
    await sql(`DELETE FROM journals WHERE week_start = $1 AND student_id = ANY($2)`, [week, [fx.trainees.it, fx.trainees.cs]]);
  }

  // Not the coordinator's pages, nor anyone else's.
  for (const path of ["/api/coordinator/students", "/api/coordinator/dashboard", "/api/coordinator/instructors"]) {
    assert.equal((await get(path)).response.status, 403, path);
  }
  const student = await login("student", fx.traineeLogins.it.email, fx.traineeLogins.it.password);
  assert.equal((await call(student.token, "GET", "/api/instructor/trainees")).response.status, 403);
  const coordinator = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
  assert.equal((await call(coordinator.token, "GET", "/api/instructor/trainees")).response.status, 403);
});

test("only sections in an open term count, inside the grant (scope resolver)", async () => {
  const fx = await buildInstructorFixture();
  const pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL });
  try {
    const as = (id, activeRole) => resolveScope(pool, { role: "coordinator", id, activeRole, accountKind: "faculty" });
    const instr = await as(fx.instructors.instr.id, "instructor");
    assert.equal(instr.kind, "grants");
    assert.deepEqual(instr.sections, [fx.blocks.it], "the closed term's section is out");
    assert.deepEqual([instr.campuses, instr.colleges, instr.programs, instr.system], [[], [], [], false]);
    // No instructor grant, no scope: a coordinator-only account acting as an instructor sees nothing.
    assert.equal((await as(fx.coordinators.program.id, "instructor")).kind, "none");
    // A grant narrower than the sections taught hides the rest.
    await sql(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'test' WHERE account_id = $1 AND role = 'instructor' AND scope_kind = 'section' AND scope_id = $2 AND revoked_at IS NULL`, [fx.instructors.instr.id, fx.blocks.it]);
    assert.deepEqual((await as(fx.instructors.instr.id, "instructor")).sections, [], "taught, but no longer inside any grant");
    const both = await as(fx.instructors.both.id, "instructor");
    assert.deepEqual(both.sections, [fx.blocks.cs]);
    assert.equal((await as(fx.instructors.both.id, "coordinator")).programs.includes(fx.acBsitId), true);
  } finally {
    await pool.end();
    await buildInstructorFixture();
  }
});

test("a coordinator-instructor switches role and scope changes", async () => {
  const fx = await buildInstructorFixture();
  const session = await signIn(fx.instructors.both);
  assert.equal(session.active_role, "coordinator", "signs in as a coordinator when they hold the role");
  const students = async (token) => {
    const { response, body } = await call(token, "GET", `/api/coordinator/students?q=${PREFIX}S-`);
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.students.map((row) => row.student_id);
  };
  const traineesOf = async (token) => {
    const { response, body } = await call(token, "GET", "/api/instructor/trainees");
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.trainees.map((row) => row.student_id);
  };
  // As a coordinator: the BSIT program, not the BSCS trainee.
  const asCoordinator = await students(session.token);
  assert.ok(asCoordinator.includes(fx.trainees.it));
  assert.ok(!asCoordinator.includes(fx.trainees.cs));
  assert.equal((await call(session.token, "GET", "/api/instructor/trainees")).response.status, 403, "not an instructor yet");

  const roles = await call(session.token, "GET", "/api/me/roles");
  assert.equal(roles.response.status, 200);
  assert.deepEqual([...roles.body.roles].sort(), ["coordinator", "instructor"]);
  assert.equal(roles.body.active, "coordinator");

  const switched = await call(session.token, "POST", "/api/me/active-role", { role: "instructor" });
  assert.equal(switched.response.status, 200, JSON.stringify(switched.body));
  assert.equal(jwt.decode(switched.body.token).activeRole, "instructor");
  // As an instructor: the BSCS section's trainee, not the BSIT one; the coordinator's pages close.
  const asInstructor = await traineesOf(switched.body.token);
  assert.ok(asInstructor.includes(fx.trainees.cs));
  assert.ok(!asInstructor.includes(fx.trainees.it));
  assert.equal((await call(switched.body.token, "GET", "/api/coordinator/students")).response.status, 403);
  assert.equal((await call(switched.body.token, "GET", "/api/me/roles")).body.active, "instructor");

  const back = await call(switched.body.token, "POST", "/api/me/active-role", { role: "coordinator" });
  assert.equal(back.response.status, 200);
  assert.ok((await students(back.body.token)).includes(fx.trainees.it));

  const audit = await sql(`SELECT details FROM audit_log WHERE action = 'role_switch' AND actor_id = $1 ORDER BY id DESC LIMIT 2`, [fx.instructors.both.id]);
  assert.deepEqual(audit.map((row) => `${row.details.from}>${row.details.to}`), ["instructor>coordinator", "coordinator>instructor"]);
});

test("switching to a role without a grant is refused", async () => {
  const fx = await buildInstructorFixture();
  const instructor = await signIn(fx.instructors.instr);
  const refused = async (token, role) => {
    const { response, body } = await call(token, "POST", "/api/me/active-role", { role });
    assert.equal(response.status, 403, `${role}: ${JSON.stringify(body)}`);
    assert.equal(body.token, undefined);
  };
  await refused(instructor.token, "coordinator");
  await refused(instructor.token, "director");
  await refused(instructor.token, "admin");
  await refused(instructor.token, "nonsense");
  const coordinator = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
  await refused(coordinator.token, "instructor");
  const student = await login("student", fx.traineeLogins.it.email, fx.traineeLogins.it.password);
  await refused(student.token, "instructor");
  // Nothing was written for the refusals.
  assert.equal((await sql(`SELECT 1 FROM audit_log WHERE action = 'role_switch' AND actor_id = ANY($1)`, [[fx.instructors.instr.id, fx.coordinators.program.id]])).length, 0);
  // A signed-in token of a pure instructor still acts as one.
  assert.equal((await call(instructor.token, "GET", "/api/instructor/home")).response.status, 200);
  // Without a token the roles routes refuse too.
  assert.equal((await jsonRequest("/api/me/roles")).response.status, 401);
});

/** The Director's routes, real handlers, behind a gate that stands in for an active Director (none is activated in tests). */
async function directorApp(directorId) {
  const pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL });
  const app = express();
  app.use(express.json());
  const asDirector = (req, _res, next) => {
    req.auth = { role: "director", id: directorId };
    next();
  };
  const refuse = (_req, res) => res.status(403).json({ message: "Coordinator access only." });
  registerInstructorAccountRoutes(app, { pool, requireCoordinator: refuse, requireDirector: asDirector, hashPassword: async (value) => value, passwordPolicyError: () => null });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    request: async (method, path) => {
      const response = await fetch(base + path, { method });
      return { status: response.status, body: await response.json() };
    },
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await pool.end();
    },
  };
}

test("director revokes a grant and the next request is refused", async () => {
  const fx = await buildInstructorFixture();
  const instructor = await signIn(fx.instructors.instr);
  assert.equal((await call(instructor.token, "GET", "/api/instructor/trainees")).response.status, 200);
  const director = await directorApp(fx.director.id);
  try {
    // The Director sees every live grant.
    const all = await director.request("GET", "/api/director/grants?role=instructor");
    assert.equal(all.status, 200);
    const mine = all.body.grants.filter((grant) => grant.account_id === fx.instructors.instr.id);
    assert.equal(mine.length, 2, "both of INSTR's section grants");
    assert.ok(mine.every((grant) => grant.role === "instructor" && grant.account_name));
    // A missing grant and a bad id are not found.
    assert.equal((await director.request("DELETE", "/api/director/grants/999999999")).status, 404);
    assert.equal((await director.request("DELETE", "/api/director/grants/abc")).status, 404);
    // Revoking one grant narrows the instructor; revoking the last refuses their next request.
    for (const grant of mine) {
      const done = await director.request("DELETE", `/api/director/grants/${grant.id}`);
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal((await director.request("DELETE", `/api/director/grants/${grant.id}`)).status, 404, "already revoked");
    }
    const refused = await call(instructor.token, "GET", "/api/instructor/trainees");
    assert.equal(refused.response.status, 403);
    assert.equal(refused.body.code, "ROLE_REVOKED");
    // Audited as the Director's.
    const audit = await sql(`SELECT actor_role, actor_id FROM audit_log WHERE action = 'grant.revoke' AND entity_id = ANY($1) ORDER BY id`, [mine.map((grant) => String(grant.id))]);
    assert.deepEqual(audit.map((row) => [row.actor_role, row.actor_id]), mine.map(() => ["director", fx.director.id]));
    // A coordinator who made the instructor cannot give back what the Director withdrew.
    const coordinator = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
    const give = await call(coordinator.token, "PUT", `/api/coordinator/instructors/${enc(fx.instructors.instr.id)}/sections`, { sections: [{ block_id: fx.blocks.it, term_id: fx.terms.open }] });
    assert.equal(give.response.status, 404, "no live instructor grant: not found");
    // A Director never revokes their own access.
    const own = await sql(`SELECT id FROM role_grants WHERE account_kind = 'director' AND account_id = $1 AND revoked_at IS NULL`, [fx.director.id]);
    assert.equal((await director.request("DELETE", `/api/director/grants/${own[0].id}`)).status, 409);
  } finally {
    await director.close();
    await buildInstructorFixture();
  }
  // The real API gives no Director route to a coordinator or an instructor.
  const again = await signIn(fx.instructors.instr);
  assert.equal((await call(again.token, "DELETE", "/api/director/grants/1")).response.status, 403);
  assert.equal((await call(again.token, "GET", "/api/director/grants")).response.status, 403);
});
