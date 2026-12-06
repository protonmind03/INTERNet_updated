// Plan B Task 10: each role's home, and the routes cleared from the scope allowlist.
//
// This file owns every row it reads (B-FX-HOME-), on two campuses no other
// test file uses: San Carlos (SC) and Infanta (IN). A coordinator holds a
// campus grant on each, so every count below is exact: what is on SC is the
// SC coordinator's and never the IN coordinator's. The Director is never
// activated (an active Director changes what coordinators may do, and
// api.test.cjs runs beside this): the Director's routes run in a small app of
// this file that stands in for the Director's gate and resolves the scope as
// the server does (the handlers are the real ones, on the shared database).
const assert = require("node:assert/strict");
const test = require("node:test");
const http = require("node:http");
const { Client, Pool } = require("pg");
const bcrypt = require("bcryptjs");
const express = require("express");
const { jsonRequest, login, authHeaders } = require("./helpers.cjs");

require("tsx/cjs");
const { resolveScope, withScope } = require("../src/auth/scope.ts");
const { registerDirectorRoutes } = require("../src/routes/director.ts");
const { registerInstructorAccountRoutes } = require("../src/routes/instructorAccounts.ts");

const P = "B-FX-HOME-";
const PASSWORD = "BFxHome123!";

async function sql(text, params = []) {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    return (await db.query(text, params)).rows;
  } finally {
    await db.end();
  }
}
const one = async (text, params) => (await sql(text, params))[0];

function call(token, method, route, body) {
  const headers = authHeaders(token);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return jsonRequest(route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const enc = encodeURIComponent;

async function removeOwnRows() {
  const like = `${P}%`;
  await sql(`DELETE FROM notifications WHERE coordinator_id LIKE $1 OR student_id LIKE $1 OR supervisor_id LIKE $1`, [like]);
  await sql(`DELETE FROM complaints WHERE student_id LIKE $1 OR description LIKE $1`, [like]);
  for (const table of ["attendance", "documents", "evaluations", "tasks", "ojt_schedule"]) {
    await sql(`DELETE FROM ${table} WHERE student_id LIKE $1`, [like]);
  }
  await sql(`DELETE FROM students WHERE student_id LIKE $1`, [like]);
  await sql(`DELETE FROM supervisors WHERE supervisor_id LIKE $1`, [like]);
  await sql(`DELETE FROM companies WHERE name LIKE $1`, [like]);
  await sql(`DELETE FROM ojt_requirements WHERE name LIKE $1`, [like]);
  await sql(`DELETE FROM role_grants WHERE account_id LIKE $1`, [like]);
  await sql(`DELETE FROM coordinators WHERE coordinator_id LIKE $1`, [like]);
  await sql(`DELETE FROM directors WHERE director_id LIKE $1`, [like]);
  await sql(`DELETE FROM programs WHERE name LIKE $1`, [like]);
  await sql(`DELETE FROM colleges WHERE name LIKE $1`, [like]);
}

let built;
/** Two campuses, a coordinator on each; on SC a company, two supervisors and two placed trainees. */
async function world() {
  if (built) return built;
  await removeOwnRows();
  const hash = await bcrypt.hash(PASSWORD, 4);
  const campus = async (code) => (await one(`SELECT id FROM campuses WHERE code = $1`, [code])).id;
  const sc = await campus("SC");
  const inn = await campus("IN");
  const program = async (campusId, code) => {
    const college = await one(`INSERT INTO colleges (name, short_name, campus_id) VALUES ($1, $2, $3) RETURNING id`, [`${P}College ${code}`, `${P}${code}`, campusId]);
    return (await one(`INSERT INTO programs (college_id, name, short_code) VALUES ($1, $2, $3) RETURNING id`, [college.id, `${P}Program ${code}`, `BFXH${code}`])).id;
  };
  const programs = { sc: await program(sc, "SC"), in: await program(inn, "IN") };

  const coordinator = async (key, campusId) => {
    const id = `${P}C-${key}`;
    const email = `${id.toLowerCase()}@internet.test`;
    await sql(
      `INSERT INTO coordinators (coordinator_id, email, password, name, department, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, 'B-FX', TRUE, FALSE)`,
      [id, email, hash, `${P}Coordinator ${key}`]
    );
    await sql(
      `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
       VALUES ('faculty', $1, 'coordinator', 'campus', $2, 'B-FX home test', 'test fixture')`,
      [id, campusId]
    );
    return { id, token: (await login("coordinator", email, PASSWORD)).token };
  };
  const coordinators = { sc: await coordinator("SC", sc), in: await coordinator("IN", inn) };
  // An active system-scope account, so the campus coordinators are not the office's
  // (an office coordinator may revise every-program requirements while none is active).
  await sql(
    `INSERT INTO coordinators (coordinator_id, email, password, name, department, is_active, must_change_password)
     VALUES ($1, $2, $3, $4, 'B-FX', TRUE, FALSE)`,
    [`${P}C-SYS`, `${P.toLowerCase()}c-sys@internet.test`, hash, `${P}Coordinator SYS`]
  );
  await sql(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
     VALUES ('faculty', $1, 'coordinator', 'system', NULL, 'B-FX home test', 'test fixture')`,
    [`${P}C-SYS`]
  );

  const company = await one(`INSERT INTO companies (name, address, is_active) VALUES ($1, 'B-FX Street, San Carlos', TRUE) RETURNING id, name`, [`${P}Co SC`]);
  await sql(`DELETE FROM company_campuses WHERE company_id = $1`, [company.id]);
  await sql(`INSERT INTO company_campuses (company_id, campus_id) VALUES ($1, $2)`, [company.id, sc]);
  const frontOffice = (await one(`INSERT INTO departments (company_id, name) VALUES ($1, $2) RETURNING id`, [company.id, `${P}Front Office`])).id;

  const supervisor = async (key, status) => {
    const id = `${P}SUP-${key}`;
    const email = `${id.toLowerCase()}@internet.test`;
    await sql(
      `INSERT INTO supervisors (supervisor_id, email, password, name, company, company_id, is_active, must_change_password, verification_status)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, FALSE, $7)`,
      [id, email, hash, `${P}Supervisor ${key}`, company.name, company.id, status]
    );
    return { id, name: `${P}Supervisor ${key}`, email };
  };
  const supervisors = { sc: await supervisor("SC", "unverified"), other: await supervisor("SCV", "verified") };

  const trainee = async (key, status, departmentSql) => {
    const id = `${P}T-${key}`;
    const email = `${id.toLowerCase()}@internet.test`;
    await sql(
      `INSERT INTO students (student_id, email, password, name, is_active, must_change_password, campus_id, program_id, required_hours, supervisor_id)
       VALUES ($1, $2, $3, $4, TRUE, FALSE, $5, $6, 486, $7)`,
      [id, email, hash, `${P}Trainee ${key}`, sc, programs.sc, supervisors.sc.id]
    );
    await sql(
      `INSERT INTO deployments (student_id, company_id, department_id, supervisor_id, required_hours, status, created_by)
       VALUES ($1, $2, ${departmentSql}, $3, 486, $4, 'B-FX home test')`,
      [id, company.id, supervisors.sc.id, status]
    );
    return { id, name: `${P}Trainee ${key}`, email };
  };
  const trainees = {
    // Placed in the company's "Unassigned" department: seeking until the department is recorded.
    waiting: await trainee("WAIT", "seeking", "ensure_unassigned_department($2)"),
    deployed: await trainee("DEP", "deployed", String(frontOffice)),
  };

  built = { sc, inn, programs, coordinators, company, supervisors, trainees, hash };
  return built;
}

test.after(async () => {
  await removeOwnRows();
});

const row = (actions, key) => actions.groups.flatMap((group) => group.rows).find((item) => item.key === key);

test("the coordinator's home asks for the departments and supervisor checks inside the grant only", async () => {
  const w = await world();
  const sc = await call(w.coordinators.sc.token, "GET", "/api/coordinator/actions");
  assert.equal(sc.response.status, 200, JSON.stringify(sc.body));
  const departments = row(sc.body, "needs_department");
  assert.ok(departments, "trainees waiting for a department are on the SC coordinator's list");
  assert.equal(departments.count, 1, "the trainee in Unassigned, not the deployed one");
  assert.deepEqual(departments.names, [w.trainees.waiting.name]);
  assert.equal(departments.link, "/coordinator/clearance");
  const toVerify = row(sc.body, "supervisors_to_verify");
  assert.ok(toVerify, "unverified supervisors are on the SC coordinator's list");
  assert.equal(toVerify.count, 1, "the unverified supervisor, not the verified one");
  assert.deepEqual(toVerify.names, [w.supervisors.sc.name]);
  assert.equal(toVerify.link, `/coordinator/supervisors/${enc(w.supervisors.sc.id)}`, "one supervisor: their own page");

  const inn = await call(w.coordinators.in.token, "GET", "/api/coordinator/actions");
  assert.equal(inn.response.status, 200, JSON.stringify(inn.body));
  assert.equal(row(inn.body, "needs_department"), undefined, "an SC trainee is never on the IN coordinator's list");
  assert.equal(row(inn.body, "supervisors_to_verify"), undefined, "an SC supervisor is never on the IN coordinator's list");
});

test("concerns and supervisors on the coordinator's home are counted inside the grant", async () => {
  const w = await world();
  await sql(
    `INSERT INTO complaints (student_id, report_type, category, description, status) VALUES ($1, 'supervisor', 'Safety', $2, 'Pending')`,
    [w.trainees.waiting.id, `${P}concern for the counts`]
  );
  try {
    const sc = await call(w.coordinators.sc.token, "GET", "/api/coordinator/dashboard");
    assert.equal(sc.response.status, 200, JSON.stringify(sc.body));
    assert.equal(sc.body.pendingComplaints, 1);
    assert.deepEqual(sc.body.supervisors, { active: 2, total: 2 });
    assert.equal(row((await call(w.coordinators.sc.token, "GET", "/api/coordinator/actions")).body, "concerns")?.count, 1);

    const inn = await call(w.coordinators.in.token, "GET", "/api/coordinator/dashboard");
    assert.equal(inn.response.status, 200, JSON.stringify(inn.body));
    assert.equal(inn.body.pendingComplaints, 0, "a concern about an SC trainee is not counted on IN");
    assert.deepEqual(inn.body.supervisors, { active: 0, total: 0 }, "SC supervisors are not counted on IN");
    assert.equal(row((await call(w.coordinators.in.token, "GET", "/api/coordinator/actions")).body, "concerns"), undefined);
  } finally {
    await sql(`DELETE FROM complaints WHERE description = $1`, [`${P}concern for the counts`]);
  }
});

test("a trainee's concern reaches only the coordinators whose grant covers them", async () => {
  const w = await world();
  const trainee = await login("student", w.trainees.waiting.email, PASSWORD);
  const filed = await call(trainee.token, "POST", "/api/complaints", {
    report_type: "supervisor",
    category: "Safety",
    description: `${P}a concern the SC coordinator is told of`,
  });
  assert.equal(filed.response.status, 201, JSON.stringify(filed.body));
  const told = async (coordinatorId) =>
    (await sql(`SELECT 1 FROM notifications WHERE coordinator_id = $1 AND title = 'New concern filed'`, [coordinatorId])).length;
  assert.equal(await told(w.coordinators.sc.id), 1, "the SC coordinator is told");
  assert.equal(await told(w.coordinators.in.id), 0, "the IN coordinator is not");
});

test("the programs page counts only the reader's trainees", async () => {
  const w = await world();
  const count = async (token) => {
    const answer = await call(token, "GET", "/api/coordinator/academics");
    assert.equal(answer.response.status, 200, JSON.stringify(answer.body));
    return answer.body.programs.find((program) => program.id === w.programs.sc)?.students;
  };
  assert.equal(await count(w.coordinators.sc.token), 2);
  assert.equal(await count(w.coordinators.in.token), 0, "SC trainees are not counted for the IN coordinator");
});

test("a trainee sees their own placement on Today", async () => {
  const w = await world();
  const placement = async (trainee) => {
    const signedIn = await login("student", trainee.email, PASSWORD);
    const answer = await call(signedIn.token, "GET", `/api/students/${enc(trainee.id)}/clearance`);
    assert.equal(answer.response.status, 200, JSON.stringify(answer.body));
    return answer.body.placement;
  };
  assert.deepEqual(await placement(w.trainees.waiting), {
    company: w.company.name,
    department: null,
    status: "seeking",
    supervisor: w.supervisors.sc.name,
  });
  assert.deepEqual(await placement(w.trainees.deployed), {
    company: w.company.name,
    department: `${P}Front Office`,
    status: "deployed",
    supervisor: w.supervisors.sc.name,
  });
  // Someone else's: refused, as before.
  const other = await login("student", w.trainees.waiting.email, PASSWORD);
  assert.equal((await call(other.token, "GET", `/api/students/${enc(w.trainees.deployed.id)}/clearance`)).response.status, 403);
});

/** The Director's routes behind a gate that stands in for an active Director and resolves the scope as the server does. */
async function directorApp(directorId) {
  const pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL });
  const app = express();
  app.use(express.json());
  const asDirector = (req, res, next) => {
    req.auth = { role: "director", id: directorId };
    resolveScope(pool, req.auth).then((scope) => withScope(scope, () => next()), (error) => res.status(500).json({ message: String(error) }));
  };
  const refuse = (_req, res) => res.status(403).json({ message: "Coordinator access only." });
  registerDirectorRoutes(app, { pool, requireDirector: asDirector });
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

/** A Director account of this file, never active; with a system grant or none. */
async function director(key, grant) {
  const id = `${P}DIR-${key}`;
  await sql(
    `INSERT INTO directors (director_id, email, password, name, is_active, must_change_password)
     VALUES ($1, $2, 'x', $3, FALSE, FALSE) ON CONFLICT (director_id) DO NOTHING`,
    [id, `${id.toLowerCase()}@internet.test`, `${P}Director ${key}`]
  );
  if (grant) {
    await sql(
      `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
       VALUES ('director', $1, 'director', 'system', NULL, 'B-FX home test', 'test fixture') ON CONFLICT DO NOTHING`,
      [id]
    );
  }
  return id;
}

test("the Director reviews the grants a page at a time, newest first", async () => {
  await world();
  const app = await directorApp(await director("PAGES", true));
  try {
    const page = await app.request("GET", "/api/director/grants?account=faculty&order=recent&limit=1");
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.grants.length, 1);
    assert.equal(page.body.limit, 1);
    assert.equal(page.body.offset, 0);
    assert.ok(page.body.total >= 2, "the two coordinators of this file at least");

    const next = await app.request("GET", "/api/director/grants?account=faculty&order=recent&limit=1&offset=1");
    assert.equal(next.body.grants.length, 1);
    assert.notEqual(next.body.grants[0].id, page.body.grants[0].id, "the next page is the next grant");

    const all = await app.request("GET", "/api/director/grants?account=faculty&order=recent&limit=500");
    assert.equal(all.body.limit, 100, "never more than 100 a page");
    assert.ok(all.body.grants.length <= 100);
    assert.ok(all.body.grants.every((grant) => grant.account_kind === "faculty"), "faculty grants only");
    const times = all.body.grants.map((grant) => Date.parse(grant.granted_at));
    assert.deepEqual(times, [...times].sort((a, b) => b - a), "newest first");
    const mine = all.body.grants.filter((grant) => grant.account_id.startsWith(P));
    assert.equal(mine.length, 3, "the two campus coordinators and the system one");
    assert.ok(mine.every((grant) => grant.scope_name && grant.account_name), "who and where, in words");

    assert.equal((await app.request("GET", "/api/director/grants?limit=0")).status, 400);
    assert.equal((await app.request("GET", "/api/director/grants?offset=-1")).status, 400);
    assert.equal((await app.request("GET", "/api/director/grants?account=student")).status, 400);
  } finally {
    await app.close();
  }
});

test("the Director's overview and agencies are read through the Director's grants", async () => {
  const w = await world();
  const seesAll = await directorApp(await director("SYSTEM", true));
  const seesNone = await directorApp(await director("NONE", false));
  try {
    const all = await seesAll.request("GET", "/api/director/overview");
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.ok(all.body.campus.interns >= 2, "a system grant counts every intern");
    const college = all.body.colleges.find((item) => item.college === `${P}College SC`);
    assert.equal(college?.interns, 2);
    assert.ok((await seesAll.request("GET", "/api/director/htes")).body.companies.some((item) => item.id === w.company.id));

    const none = await seesNone.request("GET", "/api/director/overview");
    assert.equal(none.status, 200, JSON.stringify(none.body));
    assert.equal(none.body.campus.interns, 0, "no grant: nothing (fail closed)");
    assert.equal(none.body.campus.agreements_ending, 0);
    assert.ok(none.body.colleges.every((item) => item.interns === 0));
    assert.deepEqual((await seesNone.request("GET", "/api/director/htes")).body.companies, []);
  } finally {
    await seesAll.close();
    await seesNone.close();
  }
});

test("the routes cleared from the scope allowlist answer inside the scope only", async () => {
  const w = await world();
  const sc = w.coordinators.sc.token;
  const inn = w.coordinators.in.token;
  const deployed = w.trainees.deployed.id;
  await sql(`INSERT INTO evaluations (student_id, evaluator_type, evaluator_id, rating) VALUES ($1, 'supervisor', $2, 4)`, [deployed, w.supervisors.sc.id]);
  const document = await one(
    `INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes, status)
     VALUES ($1, $2, 'home.pdf', $3, 'application/pdf', 10, 'Pending') RETURNING id`,
    [deployed, `${P}Letter`, `${P}${Date.now()}.pdf`]
  );
  const log = await one(
    `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status)
     VALUES ($1, '2026-01-06', '2026-01-06 08:00', '2026-01-06 17:00', 8, 'Pending') RETURNING id`,
    [deployed]
  );
  await sql(`INSERT INTO ojt_schedule (student_id, day, start_time, end_time, hours, is_active) VALUES ($1, 'Monday', '08:00', '17:00', 8, TRUE)`, [deployed]);
  const team = await one(
    `INSERT INTO tasks (student_id, title, assigned_by, priority, status, due_date, group_task_id)
     VALUES ($1, $2, $3, 'Medium', 'Pending', CURRENT_DATE + 30, nextval('tasks_group_task_id_seq')) RETURNING group_task_id`,
    [deployed, `${P}team task`, w.supervisors.sc.name]
  );

  // Coordinators: the SC coordinator's trainees, never on IN.
  const has = (list, key = "student_id") => list.some((item) => item[key] === deployed);
  const students = (token) => call(token, "GET", `/api/coordinator/students?q=${enc(P)}`);
  assert.equal((await students(sc)).body.students.length, 2);
  assert.equal((await students(inn)).body.students.length, 0);
  assert.equal((await call(sc, "GET", `/api/coordinator/students/counts?q=${enc(P)}`)).body.counts.all, 2);
  assert.equal((await call(inn, "GET", `/api/coordinator/students/counts?q=${enc(P)}`)).body.counts.all, 0);
  assert.ok(has((await call(sc, "GET", "/api/coordinator/evaluations")).body.evaluations));
  assert.ok(!has((await call(inn, "GET", "/api/coordinator/evaluations")).body.evaluations));
  assert.ok(has((await call(sc, "GET", "/api/coordinator/monitoring")).body.students));
  assert.ok(!has((await call(inn, "GET", "/api/coordinator/monitoring")).body.students));
  assert.ok(has((await call(sc, "GET", "/api/coordinator/documents")).body.documents));
  assert.ok(!has((await call(inn, "GET", "/api/coordinator/documents")).body.documents));
  assert.ok(!has((await call(inn, "GET", "/api/coordinator/documents")).body.students));

  // Supervisors: their own interns only. SCV works at the same company and supervises no one.
  const own = await login("supervisor", w.supervisors.sc.email, PASSWORD);
  const other = await login("supervisor", `${P.toLowerCase()}sup-scv@internet.test`, PASSWORD);
  assert.ok((await call(own.token, "GET", "/api/supervisor/review-count")).body.by_kind.time_ins >= 1);
  assert.equal((await call(other.token, "GET", "/api/supervisor/review-count")).body.waiting, 0);
  assert.ok(has((await call(own.token, "GET", "/api/supervisor/schedules")).body.schedules));
  assert.deepEqual((await call(other.token, "GET", "/api/supervisor/schedules")).body.schedules, []);
  assert.ok(has((await call(own.token, "GET", "/api/documents/supervisor")).body.documents));
  assert.deepEqual((await call(other.token, "GET", "/api/documents/supervisor")).body.documents, []);
  assert.deepEqual((await call(other.token, "GET", "/api/supervisor/final-evaluations")).body.student_ids, []);
  const edit = await call(other.token, "PUT", `/api/tasks/team/${team.group_task_id}`, { title: "Taken over", priority: "Medium", due_date: "2099-01-01" });
  assert.equal(edit.response.status, 404, "another supervisor's team task is not found");
  assert.equal((await one(`SELECT title FROM tasks WHERE group_task_id = $1`, [team.group_task_id])).title, `${P}team task`);
  await sql(`UPDATE documents SET status = 'Approved', reviewed_at = NOW() WHERE id = $1`, [document.id]);
  assert.equal((await call(other.token, "POST", `/api/documents/${document.id}/review/undo`)).response.status, 409);
  assert.equal((await one(`SELECT status FROM documents WHERE id = $1`, [document.id])).status, "Approved", "nothing undone");

  // Trainees: their own records only.
  const waiting = await login("student", w.trainees.waiting.email, PASSWORD);
  const breakEnd = await call(waiting.token, "PUT", `/api/attendance/${log.id}/break-end`, {});
  assert.equal(breakEnd.response.status, 404, "another trainee's log is not found");
  const requirements = await call(waiting.token, "GET", "/api/ojt-requirements");
  assert.equal(requirements.response.status, 200);
  assert.ok(requirements.body.requirements.every((item) => !("student_id" in item)), "requirements, never another trainee's row");
});

/*
| Fix round 1 (review I1): the supervisor's home has their interns' placement,
| and the profile nudge tells the supervisor's own gaps from the coordinator's.
*/

test("a supervisor's interns come with their department and deployment, Unassigned shown as no department", async () => {
  const w = await world();
  const own = await login("supervisor", w.supervisors.sc.email, PASSWORD);
  const answer = await call(own.token, "GET", `/api/supervisor/${enc(w.supervisors.sc.id)}/interns`);
  assert.equal(answer.response.status, 200, JSON.stringify(answer.body));
  const intern = (id) => answer.body.interns.find((item) => item.student_id === id);
  assert.equal(intern(w.trainees.waiting.id)?.department, null, "Unassigned is not a department");
  assert.equal(intern(w.trainees.waiting.id)?.deployment_status, "seeking");
  assert.equal(intern(w.trainees.deployed.id)?.department, `${P}Front Office`);
  assert.equal(intern(w.trainees.deployed.id)?.deployment_status, "deployed");

  const other = await login("supervisor", `${P.toLowerCase()}sup-scv@internet.test`, PASSWORD);
  const theirs = await call(other.token, "GET", `/api/supervisor/${enc(w.supervisors.other.id)}/interns`);
  assert.deepEqual(theirs.body.interns, [], "another supervisor's interns are never listed");
});

test("the profile's missing fields say who fills them: the supervisor or the coordinator", async () => {
  const w = await world();
  const own = await login("supervisor", w.supervisors.sc.email, PASSWORD);
  const answer = await call(own.token, "GET", `/api/supervisors/${enc(w.supervisors.sc.id)}/profile`);
  assert.equal(answer.response.status, 200, JSON.stringify(answer.body));
  const by = Object.fromEntries(answer.body.completeness.missing.map((item) => [item.field, item.by]));
  assert.equal(by.privacy_consent, "you");
  for (const field of ["signing_authority", "valid_id", "moa_reference", "verification"]) {
    assert.equal(by[field], "coordinator", `${field} is the coordinator's to record`);
  }
});

/*
| Fix round 1 (review I2): requirements inside the coordinator's grant.
|   (a) a campus coordinator's new requirement is asked of their programs only
|   (b) one aimed only outside the grant is not found (404), before the body is read
|   (c) one asked of every program (or of programs outside the grant too) is
|       changed only by staff who cover every campus (403)
|   (d) a campus coordinator aims a requirement only at their own programs
|       (an id outside the grant is refused as one that does not exist, 400)
|   (e) only the trainees it is asked of are told, and their supervisors
*/

/** A trainee of this file on the IN campus, for the requirement tests only (removed after each). */
async function infantaTrainee(w) {
  const id = `${P}T-IN`;
  await sql(
    `INSERT INTO students (student_id, email, password, name, is_active, must_change_password, campus_id, program_id, required_hours)
     VALUES ($1, $2, $3, $4, TRUE, FALSE, $5, $6, 486) ON CONFLICT (student_id) DO NOTHING`,
    [id, `${id.toLowerCase()}@internet.test`, w.hash, `${P}Trainee IN`, w.inn, w.programs.in]
  );
  return id;
}
async function removeInfantaTrainee() {
  await sql(`DELETE FROM notifications WHERE student_id = $1`, [`${P}T-IN`]);
  await sql(`DELETE FROM students WHERE student_id = $1`, [`${P}T-IN`]);
}
async function requirement(name, programIds, active = true) {
  return (
    await one(
      `INSERT INTO ojt_requirements (name, description, sort_order, is_active, applies_to)
       VALUES ($1, 'B-FX', 950, $2, $3::jsonb) RETURNING id`,
      [`${P}${name}`, active, JSON.stringify({ program_ids: programIds, block_ids: [] })]
    )
  ).id;
}
const toldAbout = async (name) =>
  (await sql(`SELECT student_id, supervisor_id FROM notifications WHERE message LIKE $1`, [`%${name}%`])).map((row) => row.student_id || row.supervisor_id);

test("(a)+(e) a campus coordinator's new requirement is asked of their programs only, and only those trainees are told", async () => {
  const w = await world();
  const infanta = await infantaTrainee(w);
  try {
    const name = `${P}Req made on SC`;
    const made = await call(w.coordinators.sc.token, "POST", "/api/coordinator/requirements", { name, sort_order: 950 });
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    const saved = await one(`SELECT applies_to FROM ojt_requirements WHERE id = $1`, [made.body.requirement.id]);
    const programs = saved.applies_to.program_ids ?? [];
    assert.ok(programs.includes(w.programs.sc), "asked of the SC program");
    assert.ok(!programs.includes(w.programs.in), "never of the IN program");
    const campuses = await sql(`SELECT DISTINCT campus_id FROM programs WHERE id = ANY($1::int[])`, [programs]);
    assert.deepEqual(campuses.map((row) => row.campus_id), [w.sc], "only programs on the coordinator's campus");

    const told = await toldAbout(name);
    assert.ok(told.includes(w.trainees.waiting.id) && told.includes(w.trainees.deployed.id), "the SC trainees are told");
    assert.ok(told.includes(w.supervisors.sc.id), "their supervisor is told");
    assert.ok(!told.includes(infanta), "the IN trainee is not told");
    assert.ok(!told.includes(w.supervisors.other.id), "a supervisor with none of those trainees is not told");
    assert.ok(told.every((id) => id.startsWith(P)), "no trainee of any other campus is told");
  } finally {
    await removeInfantaTrainee();
  }
});

test("(b)+(e) a requirement aimed only at another campus is not found, before its body is read; its own coordinator tells only its trainees", async () => {
  const w = await world();
  const infanta = await infantaTrainee(w);
  try {
    const id = await requirement("Req of IN", [w.programs.in]);
    const sc = w.coordinators.sc.token;
    assert.equal((await call(sc, "PUT", `/api/coordinator/requirements/${id}`, {})).response.status, 404, "404 even with no name");
    assert.equal((await call(sc, "PUT", `/api/coordinator/requirements/${id}`, { name: `${P}Taken`, is_active: false })).response.status, 404);
    assert.equal((await call(sc, "PUT", `/api/coordinator/requirements/${id}/deliverable`, { reviewer_role: "nobody" })).response.status, 404);
    const kept = await one(`SELECT name, is_active FROM ojt_requirements WHERE id = $1`, [id]);
    assert.deepEqual(kept, { name: `${P}Req of IN`, is_active: true }, "nothing changed");

    const renamed = `${P}Req of IN renamed`;
    const own = await call(w.coordinators.in.token, "PUT", `/api/coordinator/requirements/${id}`, { name: renamed, sort_order: 950 });
    assert.equal(own.response.status, 200, JSON.stringify(own.body));
    const told = await toldAbout(renamed);
    assert.deepEqual(told, [infanta], "only the IN trainee it is asked of is told");
  } finally {
    await removeInfantaTrainee();
  }
});

test("(c) a requirement for every program, or for programs outside the grant too, is changed only by staff covering every campus", async () => {
  const w = await world();
  const sc = w.coordinators.sc.token;
  const everyone = await requirement("Req for everyone", [], false);
  const both = await requirement("Req for both campuses", [w.programs.sc, w.programs.in], false);
  for (const id of [everyone, both]) {
    const put = await call(sc, "PUT", `/api/coordinator/requirements/${id}`, {});
    assert.equal(put.response.status, 403, `PUT ${id}: ${JSON.stringify(put.body)}`);
    assert.ok(put.body.message, "with a reason");
    assert.equal((await call(sc, "PUT", `/api/coordinator/requirements/${id}/deliverable`, {})).response.status, 403);
  }
  assert.equal((await one(`SELECT name FROM ojt_requirements WHERE id = $1`, [everyone])).name, `${P}Req for everyone`);
});

test("(d) a campus coordinator aims a requirement only at programs inside the grant", async () => {
  const w = await world();
  const sc = w.coordinators.sc.token;
  const id = await requirement("Req of SC", [w.programs.sc], false);
  const aim = (applies_to) => call(sc, "PUT", `/api/coordinator/requirements/${id}/deliverable`, { applies_to });
  const outside = await aim({ program_ids: [w.programs.in] });
  assert.equal(outside.response.status, 400, "an IN program is refused as one that does not exist");
  assert.equal(outside.body.message, "One of those programs or blocks does not exist.");
  assert.equal((await aim({ program_ids: [w.programs.sc, w.programs.in] })).response.status, 400);
  assert.equal((await aim({ program_ids: [w.programs.sc] })).response.status, 200);
  const all = await aim({});
  assert.equal(all.response.status, 200, "no programs named: every program the coordinator covers");
  const saved = (await one(`SELECT applies_to FROM ojt_requirements WHERE id = $1`, [id])).applies_to.program_ids;
  assert.ok(saved.includes(w.programs.sc) && !saved.includes(w.programs.in));
});
