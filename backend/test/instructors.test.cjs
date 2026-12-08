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
    // A coordinator of another program (AB), whose scope has no part of that section.
    const other = await tempAccount("OTHERPROGRAM", [["coordinator", "program", fx.acAbId]]);
    const none = await login("coordinator", other.email, other.password);
    assert.equal((await call(none.token, "PUT", `/api/coordinator/instructors/${enc(madeId)}/sections`, { sections: [] })).response.status, 404);
    assert.ok(!(await call(none.token, "GET", "/api/coordinator/instructors")).body.instructors.some((row) => row.coordinator_id === madeId));
    await dropAccount(other);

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
  // The exact count is asserted on this file's own program (below): other files add AC BSIT trainees meanwhile.
  assert.ok(home.body.without_section >= 1);
  assert.ok(!JSON.stringify(home.body).includes(fx.noSection), "no name of a trainee without a section");

  // Companies and supervisors are those of their trainees, not of the campus.
  const companies = (await get("/api/instructor/companies")).body.companies.map((row) => row.id);
  assert.ok(companies.includes(fx.companies.a.id));
  for (const hidden of [fx.companies.b.id, fx.companies.ln.id, fx.companies.idor.id]) assert.ok(!companies.includes(hidden));
  const supervisors = (await get("/api/instructor/supervisors")).body.supervisors.map((row) => row.supervisor_id);
  assert.ok(supervisors.includes(fx.supervisors.a1.id));
  for (const hidden of [fx.supervisors.a2.id, fx.supervisors.b1.id, fx.supervisors.ln.id]) assert.ok(!supervisors.includes(hidden));

  // Reviewing a weekly report: theirs, not another section's. (Their own week, apart from the
  // fixture's 2026-01-05, which permissions.test.cjs decides at the same time, and from its
  // journal.create week 2026-01-12, which it writes as the trainee: a Reviewed row there races it.)
  const week = "2026-01-19";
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
    // An account of this test's own (INSTR is read by other test files at the same time): taught, then its grant withdrawn.
    const own = await tempAccount("CEILING", [["instructor", "section", fx.blocks.it], ["instructor", "section", fx.blocks.cs]]);
    try {
      await sql(`INSERT INTO instructor_sections (account_id, block_id, term_id) VALUES ($1, $2, $3)`, [own.id, fx.blocks.it, fx.terms.open]);
      assert.deepEqual((await as(own.id, "instructor")).sections, [fx.blocks.it]);
      await sql(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'test' WHERE account_id = $1 AND scope_id = $2 AND revoked_at IS NULL`, [own.id, fx.blocks.it]);
      const narrowed = await as(own.id, "instructor");
      assert.equal(narrowed.kind, "grants", "a grant is still live");
      assert.deepEqual(narrowed.sections, [], "taught, but no longer inside any grant");
    } finally {
      await dropAccount(own);
    }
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
  // An instructor of this test's own: its grants are revoked here, and INSTR is in use by other test files.
  const own = await tempAccount("REVOKED", [["instructor", "section", fx.blocks.it], ["instructor", "section", fx.blocks.cs]]);
  await sql(`INSERT INTO instructor_sections (account_id, block_id, term_id) VALUES ($1, $2, $3)`, [own.id, fx.blocks.it, fx.terms.open]);
  const instructor = await signIn(own);
  assert.equal((await call(instructor.token, "GET", "/api/instructor/trainees")).response.status, 200);
  const director = await directorApp(fx.director.id);
  try {
    // The Director sees every live grant.
    const all = await director.request("GET", "/api/director/grants?role=instructor");
    assert.equal(all.status, 200);
    const mine = all.body.grants.filter((grant) => grant.account_id === own.id);
    assert.equal(mine.length, 2, "both of its section grants");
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
    const give = await call(coordinator.token, "PUT", `/api/coordinator/instructors/${enc(own.id)}/sections`, { sections: [{ block_id: fx.blocks.it, term_id: fx.terms.open }] });
    assert.equal(give.response.status, 404, "no live instructor grant: not found");
    // A Director never revokes their own access.
    const directorGrant = await sql(`SELECT id FROM role_grants WHERE account_kind = 'director' AND account_id = $1 AND revoked_at IS NULL`, [fx.director.id]);
    assert.equal((await director.request("DELETE", `/api/director/grants/${directorGrant[0].id}`)).status, 409);
  } finally {
    await director.close();
    await dropAccount(own);
  }
  // The real API gives no Director route to a coordinator or an instructor.
  const again = await signIn(fx.instructors.instr);
  assert.equal((await call(again.token, "DELETE", "/api/director/grants/1")).response.status, 403);
  assert.equal((await call(again.token, "GET", "/api/director/grants")).response.status, 403);
});

/*
| Fix round 1: "a coordinator" is someone who holds a LIVE coordinator grant,
| everywhere. An instructor is a coordinators row too.
*/
const bcrypt = require("bcryptjs");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TEMP_PASSWORD = "BFxTemp12345!";

/** A fixture-owned faculty account of this test's own, with exactly these live grants: [role, scopeKind, scopeId]. */
async function tempAccount(label, grants, createdAt = null) {
  const id = `${PREFIX}T-${label}-${Date.now().toString(36)}`;
  const email = `${id.toLowerCase()}@internet.test`;
  await sql(
    `INSERT INTO coordinators (coordinator_id, email, password, name, department, is_active, must_change_password, created_at)
     VALUES ($1, $2, $3, $4, 'B-FX', TRUE, FALSE, COALESCE($5::timestamptz, NOW()))`,
    [id, email, await bcrypt.hash(TEMP_PASSWORD, 4), `${PREFIX}${label}`, createdAt]
  );
  for (const [role, kind, scopeId] of grants) {
    await sql(
      `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason) VALUES ('faculty', $1, $2, $3, $4, 'B-FX fixture', 'test')`,
      [id, role, kind, scopeId]
    );
  }
  return { id, email, password: TEMP_PASSWORD };
}
const dropAccount = (account) => sql(`DELETE FROM coordinators WHERE coordinator_id = $1`, [account.id]);
const revokeAll = (account, role) =>
  sql(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'test' WHERE account_id = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR role = $2)`, [account.id, role ?? null]);

test("an account with no live grant has no role: it does not sign in, and a coordinator whose grant was revoked loses the office", async () => {
  const fx = await buildInstructorFixture();
  const instructor = await tempAccount("NOROLE", [["instructor", "section", fx.blocks.it]]);
  const both = await tempAccount("LOSES", [["coordinator", "program", fx.acBsitId], ["instructor", "section", fx.blocks.it]]);
  const signInAs = (account) =>
    jsonRequest("/api/login/coordinator", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: account.email, password: account.password }) });
  try {
    const session = await signIn(instructor);
    assert.equal(session.active_role, "instructor");
    await revokeAll(instructor);
    // Not a coordinator token, whatever the fallback: sign-in is refused, and so is the token already held.
    const again = await signInAs(instructor);
    assert.equal(again.response.status, 403, JSON.stringify(again.body));
    assert.match(again.body.message, /no role/i);
    assert.equal(again.body.token, undefined);
    assert.equal((await call(session.token, "GET", "/api/instructor/trainees")).response.status, 403);
    // An account that never held a grant has no role either.
    const none = await signInAs(fx.coordinators.none);
    assert.equal(none.response.status, 403, "a coordinators row with no grant cannot sign in");

    // A coordinator whose coordinator grant is revoked: the next request, every office and staff route is closed.
    const coordinator = await signIn(both);
    assert.equal(coordinator.active_role, "coordinator");
    assert.equal((await call(coordinator.token, "GET", "/api/coordinator/students")).response.status, 200);
    await revokeAll(both, "coordinator");
    const target = `/api/coordinator/coordinators/${enc(both.id)}/status`;
    for (const [method, route, body] of [
      ["PATCH", target, { is_active: true }],
      ["GET", "/api/coordinator/students"],
      ["GET", "/api/coordinator/coordinators"],
      ["PUT", "/api/coordinators/" + enc(both.id) + "/password", {}],
    ]) {
      const answer = await call(coordinator.token, method, route, body);
      assert.equal(answer.response.status, 403, `${method} ${route}: ${JSON.stringify(answer.body)}`);
    }
    // They sign in again as the instructor they still are.
    assert.equal((await signIn(both)).active_role, "instructor");
  } finally {
    await dropAccount(instructor);
    await dropAccount(both);
  }
});

test("only a live coordinator grant makes a recipient: messages, the profile's coordinator and the weekly digest", async () => {
  const fx = await buildInstructorFixture();
  // The longest-serving "coordinator" by date, were instructors counted.
  const instructor = await tempAccount("RECIPIENT", [["instructor", "section", fx.blocks.it]], "2000-01-01T00:00:00Z");
  const coordinator = await tempAccount("DIGEST", [["coordinator", "program", fx.acBsitId]]);
  const alertCompany = `${PREFIX}Alert Company`;
  const stamp = Date.now().toString(36).toUpperCase();
  const digestTrainees = { it: `${PREFIX}DG-IT-${stamp}`, cs: `${PREFIX}DG-CS-${stamp}` };
  const digestSupervisors = { it: `${PREFIX}DG-SUP-IT-${stamp}`, cs: `${PREFIX}DG-SUP-CS-${stamp}` };
  const pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL });
  try {
    const student = await login("student", fx.traineeLogins.it.email, fx.traineeLogins.it.password);
    const write = (to) => call(student.token, "POST", "/api/messages", { to_role: "coordinator", to_id: to, subject: "B-FX hello", body: "B-FX a message." });
    assert.equal((await write(instructor.id)).response.status, 403, "a trainee does not write to an instructor as 'the coordinator'");
    const profile = await call(student.token, "GET", `/api/students/${enc(fx.trainees.it)}/profile`);
    assert.equal(profile.response.status, 200);
    assert.notEqual(profile.body.coordinator?.coordinator_id, instructor.id, "the profile's coordinator is a coordinator");

    // The weekly digest goes to coordinators only (the alerts are the programme's, not per scope).
    require("tsx/cjs");
    const { sendCoordinatorDigests } = require("../src/services/insights.ts");
    await sql(`DELETE FROM companies WHERE name = $1`, [alertCompany]);
    await sql(`INSERT INTO companies (name, moa_expiry, is_active) VALUES ($1, '2032-01-19', TRUE)`, [alertCompany]);
    // This test's own two trainees (BSIT, BSCS) and their own supervisors: the fixture's
    // trainees are moved between supervisors by permissions.test.cjs at the same time.
    for (const [student, supervisor, programId] of [[digestTrainees.it, digestSupervisors.it, fx.acBsitId], [digestTrainees.cs, digestSupervisors.cs, fx.acBscsId]]) {
      await sql(
        `INSERT INTO supervisors (supervisor_id, email, password, name, company, company_id, is_active, must_change_password)
         VALUES ($1, $2, 'x', $1, $3, $4, TRUE, FALSE)`,
        [supervisor, `${supervisor.toLowerCase()}@internet.test`, fx.companies.a.name, fx.companies.a.id]
      );
      const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
      await db.connect();
      try {
        await db.query("BEGIN");
        await db.query(
          `INSERT INTO students (student_id, email, password, name, is_active, campus_id, program_id, supervisor_id)
           VALUES ($1, $2, 'x', $1, TRUE, $3, $4, $5)`,
          [student, `${student.toLowerCase()}@internet.test`, fx.campuses.ac, programId, supervisor]
        );
        await db.query(`UPDATE students SET term_id = NULL WHERE student_id = $1`, [student]);
        await db.query("COMMIT");
      } finally {
        await db.end();
      }
      // Older than anything else waiting, so it is first in the digest's list (ten at most).
      await sql(`INSERT INTO absences (student_id, date, reason, status, created_at) VALUES ($1, '2020-01-06', 'Digest scope test.', 'Pending', '2020-01-06 09:00')`, [student]);
    }
    const outbox = [];
    await sendCoordinatorDigests(pool, { now: new Date("2032-01-05T08:00:00+08:00"), env: { FRONTEND_URL: "https://example.test" }, smtpReady: true, send: async (email) => { outbox.push(email); } });
    const to = outbox.map((email) => email.to);
    assert.ok(to.includes(coordinator.email), "a coordinator is emailed");
    assert.ok(!to.includes(instructor.email), "an instructor is not");
    assert.ok(!to.includes(fx.instructors.instr.email));
    // Each digest names only what is inside the reader's grant: the BSIT coordinator hears of the supervisor
    // with a waiting absence in BSIT, not of the BSCS one.
    const mine = outbox.find((email) => email.to === coordinator.email);
    assert.ok(mine.text.includes(digestSupervisors.it), mine.text);
    assert.ok(!mine.text.includes(digestSupervisors.cs), "no name outside the grant");
  } finally {
    await sql(`DELETE FROM companies WHERE name = $1`, [alertCompany]);
    await sql(`DELETE FROM absences WHERE reason = 'Digest scope test.'`);
    await sql(`DELETE FROM students WHERE student_id = ANY($1::text[])`, [Object.values(digestTrainees)]);
    await sql(`DELETE FROM supervisors WHERE supervisor_id = ANY($1::text[])`, [Object.values(digestSupervisors)]);
    await sql(`DELETE FROM digest_log WHERE kind = 'coordinator_weekly' AND period_key LIKE '2032-%'`);
    await sql(`DELETE FROM message_threads WHERE subject = 'B-FX hello'`).catch(() => undefined);
    await pool.end();
    await dropAccount(instructor);
    await dropAccount(coordinator);
  }
});

test("a section of a closed term paired with an open term is refused, and is not taught", async () => {
  const fx = await buildInstructorFixture();
  const coordinator = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
  const put = (sections) => call(coordinator.token, "PUT", `/api/coordinator/instructors/${enc(fx.instructors.instr.id)}/sections`, { sections });
  // The closed term's block, with the open term's id.
  const mismatched = await put([{ block_id: fx.blocks.itClosed, term_id: fx.terms.open }]);
  assert.equal(mismatched.response.status, 400, JSON.stringify(mismatched.body));
  const created = await call(coordinator.token, "POST", "/api/coordinator/instructors", {
    name: `${PREFIX}Mismatch`, email: `b-fx-mismatch-${Date.now().toString(36)}@internet.test`, password: "StartingPass123!",
    sections: [{ block_id: fx.blocks.itClosed, term_id: fx.terms.open }],
  });
  assert.equal(created.response.status, 400);
  // Written around the route, it is invisible to the scope.
  const stray = await tempAccount("STRAY", [["instructor", "section", fx.blocks.itClosed]]);
  const pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL });
  try {
    await sql(`INSERT INTO instructor_sections (account_id, block_id, term_id) VALUES ($1, $2, $3)`, [stray.id, fx.blocks.itClosed, fx.terms.open]);
    const scope = await resolveScope(pool, { role: "coordinator", id: stray.id, activeRole: "instructor", accountKind: "faculty" });
    assert.deepEqual(scope.sections, [], "the block is not in the term the row says");
  } finally {
    await pool.end();
    await dropAccount(stray);
  }
});

/** A database and an API of this test's own, so "the only coordinator" can be true. */
async function privateApi() {
  const name = `internet_ojt_guards_${process.pid}`;
  const admin = new URL(process.env.DATABASE_PUBLIC_URL);
  admin.pathname = "/postgres";
  const url = new URL(process.env.DATABASE_PUBLIC_URL);
  url.pathname = `/${name}`;
  const run = async (sqlText) => {
    const client = new Client({ connectionString: admin.toString() });
    await client.connect();
    try {
      await client.query(sqlText);
    } finally {
      await client.end();
    }
  };
  await run(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await run(`CREATE DATABASE "${name}"`);
  const backend = path.join(__dirname, "..");
  const migrated = spawnSync("npm run -s db:migrate", { cwd: backend, env: { ...process.env, DATABASE_PUBLIC_URL: url.toString() }, shell: true, encoding: "utf8" });
  assert.equal(migrated.status, 0, migrated.stderr);
  // A free port from the system: one worked out from the pid could be another test file's
  // server's (node --test runs files at once), and this file would then talk to that one.
  const port = await new Promise((resolve, reject) => {
    const probe = require("node:net").createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  const uploads = fs.mkdtempSync(path.join(os.tmpdir(), "guards-"));
  const server = spawn(process.execPath, [require.resolve("tsx/cli"), path.join(backend, "src", "server.ts")], {
    cwd: backend,
    env: { ...process.env, DATABASE_PUBLIC_URL: url.toString(), PORT: String(port), PRIVATE_UPLOAD_DIR: uploads },
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 90 && !up; i += 1) {
    assert.ok(server.exitCode === null && server.signalCode === null, `the API exited before it was ready (code ${server.exitCode})`);
    up = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
    if (!up) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(up && server.exitCode === null, "the API did not start in 90 s");
  const db = new Pool({ connectionString: url.toString() });
  return {
    base,
    db,
    close: async () => {
      server.kill();
      await db.end();
      fs.rmSync(uploads, { recursive: true, force: true });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await run(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
    },
  };
}

test("the last active coordinator is guarded: an active instructor does not count as one", async () => {
  const api = await privateApi();
  try {
    const hash = await bcrypt.hash(TEMP_PASSWORD, 4);
    const [{ id: lingayen }] = (await api.db.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows;
    const [{ id: program }] = (await api.db.query(`SELECT id FROM programs WHERE campus_id = $1 LIMIT 1`, [lingayen])).rows;
    const add = async (table, column, id, grants) => {
      await api.db.query(`INSERT INTO ${table} (${column}, email, password, name, is_active, must_change_password) VALUES ($1, $2, $3, $1, TRUE, FALSE)`, [id, `${id.toLowerCase()}@guards.test`, hash]);
      for (const [kind, role, scopeKind, scopeId] of grants) {
        await api.db.query(`INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id) VALUES ($1, $2, $3, $4, $5)`, [kind, id, role, scopeKind, scopeId]);
      }
    };
    await add("coordinators", "coordinator_id", "GUARD-COORD", [["faculty", "coordinator", "campus", lingayen]]);
    await add("coordinators", "coordinator_id", "GUARD-INSTR", [["faculty", "instructor", "program", program]]);
    await add("directors", "director_id", "GUARD-DIR", [["director", "director", "system", null]]);
    const asDirector = await (await fetch(`${api.base}/api/login/director`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "guard-dir@guards.test", password: TEMP_PASSWORD }) })).json();
    assert.ok(asDirector.token, JSON.stringify(asDirector));
    const patch = (id, active) =>
      fetch(`${api.base}/api/coordinator/coordinators/${id}/status`, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${asDirector.token}` }, body: JSON.stringify({ is_active: active }) });
    // The only coordinator, with an instructor beside them: refused.
    const refused = await patch("GUARD-COORD", false);
    assert.equal(refused.status, 409, await refused.text());
    assert.equal((await api.db.query(`SELECT is_active FROM coordinators WHERE coordinator_id = 'GUARD-COORD'`)).rows[0].is_active, true);
    // An instructor is not guarded, and the administrator's path says the same.
    assert.equal((await patch("GUARD-INSTR", false)).status, 200);
    await api.db.query(`UPDATE coordinators SET is_active = TRUE WHERE coordinator_id = 'GUARD-INSTR'`);
    const { actOnAccount } = require("../src/services/adminAccounts.ts");
    const deps = { pool: api.db, closeStreams: () => undefined, loginAttemptKey: (role, id) => `${role}:${id}` };
    await assert.rejects(actOnAccount(deps, { id: "ADMIN" }, "coordinator", "GUARD-COORD", "deactivate"), /only active coordinator/);
    await actOnAccount(deps, { id: "ADMIN" }, "coordinator", "GUARD-INSTR", "deactivate");
    assert.equal((await api.db.query(`SELECT is_active FROM coordinators WHERE coordinator_id = 'GUARD-INSTR'`)).rows[0].is_active, false);
  } finally {
    await api.close();
  }
});

/*
| Plan B final review: the count of trainees without a section, on this
| file's own program (no other file adds trainees to it), so it is exact
| whatever runs beside it.
*/
test("the Instructor home counts exactly the trainees of their program without a section (own data)", async () => {
  const fx = await buildInstructorFixture();
  const tag = Date.now().toString(36).toUpperCase();
  const program = (await sql(
    `INSERT INTO programs (college_id, name, short_code) VALUES ($1, $2, $3) RETURNING id`,
    [fx.acCollegeId, `${PREFIX}Own Count Program ${tag}`, `BFXOC${tag}`.slice(0, 20)]
  ))[0].id;
  const block = (await sql(`INSERT INTO blocks (program_id, year_level, section, term_id) VALUES ($1, 4, 'OC', $2) RETURNING id`, [program, fx.terms.open]))[0].id;
  const trainees = [`${PREFIX}OC-IN-${tag}`, `${PREFIX}OC-NONE1-${tag}`, `${PREFIX}OC-NONE2-${tag}`, `${PREFIX}OC-GONE-${tag}`];
  const own = await tempAccount(`OC${tag}`, [["instructor", "section", block]]);
  try {
    const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
    await db.connect();
    try {
      await db.query("BEGIN");
      for (const [index, id] of trainees.entries()) {
        await db.query(
          `INSERT INTO students (student_id, email, password, name, is_active, campus_id, program_id, block_id)
           VALUES ($1, $2, 'x', $3, $4, $5, $6, $7)`,
          [id, `${id.toLowerCase()}@internet.test`, `${PREFIX}Own count ${index}`, index !== 3, fx.campuses.ac, program, index === 0 ? block : null]
        );
      }
      await db.query(`UPDATE students SET term_id = NULL WHERE student_id = ANY($1::text[])`, [trainees]);
      await db.query("COMMIT");
    } finally {
      await db.end();
    }
    await sql(`INSERT INTO instructor_sections (account_id, block_id, term_id, subject_code, assigned_by) VALUES ($1, $2, $3, 'OC401', 'B-FX test')`, [own.id, block, fx.terms.open]);
    const session = await signIn(own);
    const home = await call(session.token, "GET", "/api/instructor/home");
    assert.equal(home.response.status, 200, JSON.stringify(home.body));
    assert.equal(home.body.without_section, 2, "the two active trainees with no section; not the sectioned one, not the inactive one");
    assert.ok(!JSON.stringify(home.body).includes(`${PREFIX}OC-NONE`), "no name of a trainee without a section");
  } finally {
    await sql(`DELETE FROM students WHERE student_id = ANY($1::text[])`, [trainees]);
    await sql(`DELETE FROM instructor_sections WHERE account_id = $1`, [own.id]);
    await dropAccount(own);
    await sql(`DELETE FROM blocks WHERE id = $1`, [block]);
    await sql(`DELETE FROM programs WHERE id = $1`, [program]);
  }
});

test("a coordinator sees a trainee with no section: listed and opened (Review Focus 2)", async () => {
  const fx = await buildInstructorFixture();
  const campus = await login("coordinator", fx.acCoordinator.email, fx.acCoordinator.password);
  const listed = await call(campus.token, "GET", `/api/coordinator/students?q=${enc(fx.noSection)}`);
  assert.equal(listed.response.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.students.map((row) => row.student_id), [fx.noSection], "listed for the AC campus coordinator");
  const opened = await call(campus.token, "GET", `/api/coordinator/students/${enc(fx.noSection)}/overview`);
  assert.equal(opened.response.status, 200, JSON.stringify(opened.body));
  // The BSIT program coordinator sees them too: the program clause does not need a section.
  const program = await login("coordinator", fx.coordinators.program.email, fx.coordinators.program.password);
  assert.equal((await call(program.token, "GET", `/api/coordinator/students/${enc(fx.noSection)}/overview`)).response.status, 200);
});

test("the instructors list is paged (at most 100), with a total, and refuses a bad page", async () => {
  const fx = await buildInstructorFixture();
  const coordinator = await login("coordinator", fx.acCoordinator.email, fx.acCoordinator.password);
  const list = (query) => call(coordinator.token, "GET", `/api/coordinator/instructors${query}`);
  for (const bad of ["?limit=0", "?limit=abc", "?limit=1.5", "?offset=-1", "?offset=x"]) {
    const refused = await list(bad);
    assert.equal(refused.response.status, 400, `${bad}: ${JSON.stringify(refused.body)}`);
  }
  const all = await list("");
  assert.equal(all.response.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.limit, 100);
  assert.equal(all.body.offset, 0);
  assert.equal(typeof all.body.total, "number");
  assert.ok(all.body.total >= 2, "INSTR and BOTH teach AC sections");
  const instr = all.body.instructors.find((row) => row.coordinator_id === fx.instructors.instr.id);
  assert.ok(instr, "INSTR is listed");
  const blocks = instr.sections.map((row) => row.block_id);
  assert.ok(blocks.includes(fx.blocks.it) && blocks.includes(fx.blocks.itClosed), "both their AC sections, of either term");
  // A program coordinator of AB sees neither INSTR (no AB section) nor any section outside AB.
  const ab = await tempAccount(`AB${Date.now().toString(36)}`, [["coordinator", "program", fx.acAbId]]);
  try {
    const session = await login("coordinator", ab.email, ab.password);
    const theirs = await call(session.token, "GET", "/api/coordinator/instructors");
    assert.equal(theirs.response.status, 200);
    assert.ok(!theirs.body.instructors.some((row) => row.coordinator_id === fx.instructors.instr.id));
  } finally {
    await dropAccount(ab);
  }
  assert.equal((await list("?limit=1000")).body.limit, 100, "capped at 100");
  const first = await list("?limit=1");
  assert.equal(first.body.instructors.length, 1);
  const second = await list("?limit=1&offset=1");
  assert.equal(second.body.instructors.length, 1);
  assert.notEqual(first.body.instructors[0].coordinator_id, second.body.instructors[0].coordinator_id, "pages do not repeat");
  assert.equal(first.body.total, all.body.total);
});
