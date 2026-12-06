// Plan B final review fixes: who is told, who is shown, what may be written.
//
//   C1  a notification about one trainee (or one supervisor) reaches only the
//       coordinators whose grant covers them; the "your coordinator" card
//       never shows a coordinator who does not cover the reader
//   I1  a supervisor's concern that names no intern belongs to the
//       coordinators who can see that supervisor
//   I2  while no system-scope account is active, an office coordinator may
//       revise the shared FM-13 form and the requirements asked of every program
//   I4  a coordinator writes a trainee only inside their grant
//
// This file owns every row it reads (B-FX-NS-), on two campuses no other
// test file uses: Binmaley (BIN) and Sta. Maria (SM). The trainees are kept
// out of every term (api.test.cjs counts its term's trainees).
const assert = require("node:assert/strict");
const test = require("node:test");
const http = require("node:http");
const { Client } = require("pg");
const bcrypt = require("bcryptjs");
const express = require("express");
const { jsonRequest, login, authHeaders } = require("./helpers.cjs");

require("tsx/cjs");
const { resolveScope, withScope, sharedRecordsScope } = require("../src/auth/scope.ts");
const { registerDeliverableRoutes } = require("../src/routes/deliverables.ts");

const P = "B-FX-NS-";
const PASSWORD = "BFxNotify123!";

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
  await sql(`DELETE FROM complaint_messages WHERE complaint_id IN (SELECT id FROM complaints WHERE student_id LIKE $1 OR filed_by_supervisor_id LIKE $1)`, [like]);
  await sql(`DELETE FROM complaints WHERE student_id LIKE $1 OR filed_by_supervisor_id LIKE $1`, [like]);
  await sql(`DELETE FROM attendance_appeals WHERE student_id LIKE $1`, [like]);
  await sql(`DELETE FROM final_evaluations WHERE student_id LIKE $1`, [like]);
  await sql(`DELETE FROM student_notes WHERE student_id LIKE $1`, [like]);
  for (const table of ["attendance", "documents", "evaluations", "tasks", "deployments"]) {
    await sql(`DELETE FROM ${table} WHERE student_id LIKE $1`, [like]);
  }
  await sql(`DELETE FROM students WHERE student_id LIKE $1`, [like]);
  await sql(`DELETE FROM supervisors WHERE supervisor_id LIKE $1`, [like]);
  await sql(`DELETE FROM companies WHERE name LIKE $1`, [like]);
  await sql(`DELETE FROM ojt_requirements WHERE name LIKE $1`, [like]);
  await sql(`DELETE FROM role_grants WHERE account_id LIKE $1`, [like]);
  await sql(`DELETE FROM coordinators WHERE coordinator_id LIKE $1`, [like]);
  await sql(`DELETE FROM programs WHERE name LIKE $1`, [like]);
  await sql(`DELETE FROM colleges WHERE name LIKE $1`, [like]);
}

/** A trainee inserted and taken out of the running term in one transaction. */
async function insertTrainee(id, campusId, programId, supervisorId, hash) {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query(
      `INSERT INTO students (student_id, email, password, name, is_active, must_change_password, campus_id, program_id, required_hours, supervisor_id)
       VALUES ($1, $2, $3, $4, TRUE, FALSE, $5, $6, 486, $7)`,
      [id, `${id.toLowerCase()}@internet.test`, hash, `${P}Trainee ${id.slice(P.length)}`, campusId, programId, supervisorId]
    );
    await db.query(`UPDATE students SET term_id = NULL WHERE student_id = $1`, [id]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

let built;
/**
 * BIN: two programs (P1, P2) of one college, a company, a supervisor with an
 * intern in P1 and a supervisor with none. SM: a program, a company, a
 * supervisor. Coordinators: BIN (campus), SM (campus), P1 (program P1 only),
 * and SYS (system), so a system-scope account is active.
 */
async function world() {
  if (built) return built;
  await removeOwnRows();
  const hash = await bcrypt.hash(PASSWORD, 4);
  const campus = async (code) => (await one(`SELECT id FROM campuses WHERE code = $1`, [code])).id;
  const bin = await campus("BIN");
  const sm = await campus("SM");
  const college = async (campusId, code) =>
    (await one(`INSERT INTO colleges (name, short_name, campus_id) VALUES ($1, $2, $3) RETURNING id`, [`${P}College ${code}`, `${P}${code}`, campusId])).id;
  const program = async (collegeId, code) =>
    (await one(`INSERT INTO programs (college_id, name, short_code) VALUES ($1, $2, $3) RETURNING id`, [collegeId, `${P}Program ${code}`, `BFXNS${code}`])).id;
  const binCollege = await college(bin, "BIN");
  const programs = { p1: await program(binCollege, "P1"), p2: await program(binCollege, "P2"), sm: await program(await college(sm, "SM"), "SM") };

  const coordinator = async (key, scopeKind, scopeId) => {
    const id = `${P}C-${key}`;
    const email = `${id.toLowerCase()}@internet.test`;
    await sql(
      `INSERT INTO coordinators (coordinator_id, email, password, name, department, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, 'B-FX', TRUE, FALSE)`,
      [id, email, hash, `${P}Coordinator ${key}`]
    );
    await sql(
      `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
       VALUES ('faculty', $1, 'coordinator', $2, $3, 'B-FX notify test', 'test fixture')`,
      [id, scopeKind, scopeId]
    );
    return { id, token: (await login("coordinator", email, PASSWORD)).token };
  };
  const coordinators = {
    bin: await coordinator("BIN", "campus", bin),
    sm: await coordinator("SM", "campus", sm),
    p1: await coordinator("P1", "program", programs.p1),
    sys: await coordinator("SYS", "system", null),
  };

  const company = async (key, campusId) => {
    const row = await one(`INSERT INTO companies (name, address, is_active) VALUES ($1, 'B-FX Street', TRUE) RETURNING id, name`, [`${P}Co ${key}`]);
    await sql(`INSERT INTO company_campuses (company_id, campus_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [row.id, campusId]);
    await sql(`DELETE FROM company_campuses WHERE company_id = $1 AND campus_id <> $2`, [row.id, campusId]);
    return row;
  };
  const companies = { bin: await company("BIN", bin), sm: await company("SM", sm) };

  const supervisor = async (key, placed) => {
    const id = `${P}SUP-${key}`;
    const email = `${id.toLowerCase()}@internet.test`;
    await sql(
      `INSERT INTO supervisors (supervisor_id, email, password, name, company, company_id, is_active, must_change_password, verification_status,
                                can_sign, authority_ref, job_title, esignature_path)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, FALSE, 'verified', TRUE, 'B-FX letter', 'B-FX Supervisor', 'seed:b-fx-specimen')`,
      [id, email, hash, `${P}Supervisor ${key}`, placed.name, placed.id]
    );
    return { id, name: `${P}Supervisor ${key}`, email, token: (await login("supervisor", email, PASSWORD)).token };
  };
  const supervisors = { bin: await supervisor("BIN", companies.bin), lone: await supervisor("LONE", companies.bin), sm: await supervisor("SM", companies.sm) };

  const traineeId = `${P}T-BIN`;
  await insertTrainee(traineeId, bin, programs.p1, supervisors.bin.id, hash);
  await sql(
    `INSERT INTO deployments (student_id, company_id, department_id, supervisor_id, required_hours, status, created_by)
     VALUES ($1, $2, ensure_unassigned_department($2), $3, 486, 'deployed', 'B-FX notify test')`,
    [traineeId, companies.bin.id, supervisors.bin.id]
  );
  const trainee = { id: traineeId, email: `${traineeId.toLowerCase()}@internet.test` };
  trainee.token = (await login("student", trainee.email, PASSWORD)).token;

  built = { bin, sm, programs, coordinators, companies, supervisors, trainee, hash };
  return built;
}

test.after(async () => {
  await removeOwnRows();
});

/** How many notifications titled `title` each coordinator got. */
async function told(w, title) {
  const rows = await sql(
    `SELECT coordinator_id, COUNT(*)::int AS n FROM notifications WHERE coordinator_id LIKE $1 AND title = $2 GROUP BY coordinator_id`,
    [`${P}%`, title]
  );
  const count = (id) => rows.find((row) => row.coordinator_id === id)?.n ?? 0;
  return { bin: count(w.coordinators.bin.id), sm: count(w.coordinators.sm.id), p1: count(w.coordinators.p1.id), sys: count(w.coordinators.sys.id) };
}

/* ---------- C1: who is told ---------- */

test("C1 a reply on a trainee's concern reaches only the coordinators whose grant covers the trainee", async () => {
  const w = await world();
  const filed = await call(w.trainee.token, "POST", "/api/complaints", { report_type: "supervisor", category: "Safety", description: `${P}a concern to reply on` });
  assert.equal(filed.response.status, 201, JSON.stringify(filed.body));
  const reply = await call(w.trainee.token, "POST", `/api/complaints/${filed.body.complaint.id}/messages`, { message: "Any news on this, please?" });
  assert.equal(reply.response.status, 201, JSON.stringify(reply.body));
  const counts = await told(w, "Reply on a concern");
  assert.equal(counts.bin, 1, "the BIN campus coordinator is told");
  assert.equal(counts.p1, 1, "the coordinator of the trainee's program is told");
  assert.equal(counts.sm, 0, "the SM coordinator is not told");
});

test("C1 an appeal reaches only the coordinators whose grant covers the trainee", async () => {
  const w = await world();
  const log = await one(
    `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status, verified_at, verifier_role)
     VALUES ($1, CURRENT_DATE - 1, NOW() - interval '30 hours', NOW() - interval '22 hours', 8, 'Rejected', NOW(), 'supervisor') RETURNING id`,
    [w.trainee.id]
  );
  const appeal = await call(w.trainee.token, "POST", "/api/appeals", { attendance_id: log.id, kind: "attendance_rejection", reason: "I was there the whole day, see the gate log." });
  assert.equal(appeal.response.status, 201, JSON.stringify(appeal.body));
  const counts = await told(w, "New appeal");
  assert.equal(counts.bin, 1);
  assert.equal(counts.sm, 0, "the SM coordinator is not told");
});

test("C1 a supervisor's note about an intern reaches only the coordinators whose grant covers the intern", async () => {
  const w = await world();
  const note = await call(w.supervisors.bin.token, "POST", `/api/student-notes/${enc(w.trainee.id)}`, { message: "Quiet this week; may need a check-in." });
  assert.equal(note.response.status, 201, JSON.stringify(note.body));
  const counts = await told(w, "Note from a supervisor");
  assert.equal(counts.bin, 1);
  assert.equal(counts.sm, 0, "the SM coordinator never reads the note's preview");
});

test("C1 a final evaluation reaches only the coordinators whose grant covers the intern", async () => {
  const w = await world();
  const submit = async () => {
    const form = (await call(w.supervisors.bin.token, "GET", "/api/evaluation-form")).body.form;
    const ratings = Object.fromEntries(form.criteria.map((criterion) => [criterion.key, 4]));
    return call(w.supervisors.bin.token, "PUT", `/api/final-evaluations/${enc(w.trainee.id)}`, { form_id: form.id, ratings, remarks: "Reliable and quick to learn." });
  };
  let sent = await submit();
  if (sent.response.status === 409) sent = await submit(); // the form was revised by another file meanwhile
  assert.equal(sent.response.status, 201, JSON.stringify(sent.body));
  const counts = await told(w, "Final evaluation submitted");
  assert.equal(counts.bin, 1);
  assert.equal(counts.sm, 0, "the SM coordinator never sees the score");
});

/** True when the coordinator's live grant covers the trainee (or the supervisor's company campus). */
async function covers(coordinatorId, campusId) {
  const rows = await sql(
    `SELECT 1 FROM role_grants g WHERE g.account_kind = 'faculty' AND g.account_id = $1 AND g.role = 'coordinator' AND g.revoked_at IS NULL
       AND (g.scope_kind = 'system' OR (g.scope_kind = 'campus' AND g.scope_id = $2)
            OR (g.scope_kind = 'program' AND g.scope_id IN (SELECT id FROM programs WHERE campus_id = $2))
            OR (g.scope_kind = 'college' AND g.scope_id IN (SELECT id FROM colleges WHERE campus_id = $2)))`,
    [coordinatorId, campusId]
  );
  return rows.length > 0;
}

test("C1 the 'your coordinator' card shows only a coordinator whose grant covers the reader", async () => {
  const w = await world();
  const student = await call(w.trainee.token, "GET", `/api/students/${enc(w.trainee.id)}/profile`);
  assert.equal(student.response.status, 200, JSON.stringify(student.body));
  const shown = student.body.coordinator;
  assert.ok(shown, "a covering coordinator exists, so one is shown");
  assert.notEqual(shown.coordinator_id, w.coordinators.sm.id);
  assert.ok(await covers(shown.coordinator_id, w.bin), `${shown.coordinator_id} does not cover the BIN trainee`);

  const supervisor = await call(w.supervisors.sm.token, "GET", `/api/supervisors/${enc(w.supervisors.sm.id)}/profile`);
  assert.equal(supervisor.response.status, 200, JSON.stringify(supervisor.body));
  const theirs = supervisor.body.coordinator;
  assert.ok(theirs, "a covering coordinator exists, so one is shown");
  assert.notEqual(theirs.coordinator_id, w.coordinators.bin.id);
  assert.ok(await covers(theirs.coordinator_id, w.sm), `${theirs.coordinator_id} does not cover the SM supervisor's company`);
});

/* ---------- I1: a supervisor's concern about no intern ---------- */

test("I1 a supervisor's concern naming no intern is listed, counted and notified to the coordinators who see that supervisor", async () => {
  const w = await world();
  const description = `${P}workplace concern with no intern named`;
  const before = await told(w, "New concern filed");
  const filed = await call(w.supervisors.lone.token, "POST", "/api/complaints/supervisor", { category: "Safety", description });
  assert.equal(filed.response.status, 201, JSON.stringify(filed.body));
  const id = filed.body.complaint.id;
  assert.equal(filed.body.complaint.reported_student_id, null);

  const after = await told(w, "New concern filed");
  assert.equal(after.bin - before.bin, 1, "the BIN coordinator (the supervisor's company is on BIN) is told");
  assert.equal(after.sm - before.sm, 0, "the SM coordinator is not");

  const listed = async (token) => (await call(token, "GET", `/api/coordinator/complaints?q=${enc(description)}`)).body.complaints.map((row) => row.id);
  assert.deepEqual(await listed(w.coordinators.bin.token), [id], "listed for BIN");
  assert.deepEqual(await listed(w.coordinators.sm.token), [], "never for SM");
  const counted = async (token) => (await call(token, "GET", `/api/coordinator/complaints/counts?q=${enc(description)}`)).body.counts.all;
  assert.equal(await counted(w.coordinators.bin.token), 1);
  assert.equal(await counted(w.coordinators.sm.token), 0);

  // The thread and the decision: inside for BIN, the same 404 as a missing concern for SM.
  assert.equal((await call(w.coordinators.bin.token, "GET", `/api/complaints/${id}/messages`)).response.status, 200);
  const outside = await call(w.coordinators.sm.token, "GET", `/api/complaints/${id}/messages`);
  const missing = await call(w.coordinators.sm.token, "GET", `/api/complaints/999999999/messages`);
  assert.equal(outside.response.status, 404);
  assert.deepEqual(outside.body, missing.body);
  assert.equal((await call(w.coordinators.sm.token, "PUT", `/api/coordinator/complaints/${id}/resolve`, { status: "Resolved", resolution_notes: "x" })).response.status, 404);

  // The supervisor replies: the same coordinators are told.
  const repliesBefore = await told(w, "Reply on a concern");
  const reply = await call(w.supervisors.lone.token, "POST", `/api/complaints/${id}/messages`, { message: "Adding a detail about the site." });
  assert.equal(reply.response.status, 201, JSON.stringify(reply.body));
  const replies = await told(w, "Reply on a concern");
  assert.equal(replies.bin - repliesBefore.bin, 1);
  assert.equal(replies.sm - repliesBefore.sm, 0);
});

/* ---------- I4: writes inside the grant ---------- */

test("I4 a program coordinator creates and edits trainees only in their program; supervisors and companies only inside the grant", async () => {
  const w = await world();
  const p1 = w.coordinators.p1.token;
  const bin = w.coordinators.bin.token;
  const make = (token, key, extra) =>
    call(token, "POST", "/api/coordinator/students", {
      student_id: `${P}N-${key}`,
      email: `${P.toLowerCase()}n-${key.toLowerCase()}@internet.test`,
      password: "StartingPass123!",
      name: `${P}New ${key}`,
      ...extra,
    });
  const exists = async (key) => (await sql(`SELECT 1 FROM students WHERE student_id = $1`, [`${P}N-${key}`])).length > 0;

  // A program of the campus, outside the program grant: as one that does not exist, nothing written.
  const outside = await make(p1, "P2", { program_id: w.programs.p2 });
  assert.equal(outside.response.status, 400, JSON.stringify(outside.body));
  assert.equal(outside.body.message, "That program does not exist.");
  assert.equal(await exists("P2"), false);
  // No program at all would be outside a program grant too.
  const none = await make(p1, "NONE", {});
  assert.equal(none.response.status, 400, JSON.stringify(none.body));
  assert.equal(await exists("NONE"), false);
  // Their own program: made.
  const inside = await make(p1, "P1", { program_id: w.programs.p1 });
  assert.equal(inside.response.status, 201, JSON.stringify(inside.body));
  await sql(`UPDATE students SET term_id = NULL WHERE student_id = $1`, [`${P}N-P1`]);

  // A supervisor of another campus: as one that does not exist, nothing written.
  const foreignSupervisor = await make(bin, "SUP", { program_id: w.programs.p1, supervisor_id: w.supervisors.sm.id });
  assert.equal(foreignSupervisor.response.status, 400, JSON.stringify(foreignSupervisor.body));
  assert.equal(foreignSupervisor.body.message, "Selected supervisor does not exist.");
  assert.equal(await exists("SUP"), false);

  // A company of another campus named by text: as one that does not exist, nothing written
  // (a typed name cannot be kept as text: the 020 trigger links it to the company of that name).
  const foreignCompany = await make(bin, "CO", { program_id: w.programs.p1, company: w.companies.sm.name });
  assert.equal(foreignCompany.response.status, 400, JSON.stringify(foreignCompany.body));
  assert.equal(foreignCompany.body.message, "That company does not exist.");
  assert.equal(await exists("CO"), false);
  // A name with no record is kept as typed, as before.
  const typed = await make(bin, "TYPED", { program_id: w.programs.p1, company: `${P}Not recorded anywhere` });
  assert.equal(typed.response.status, 201, JSON.stringify(typed.body));
  await sql(`UPDATE students SET term_id = NULL WHERE student_id = $1`, [`${P}N-TYPED`]);
  // Its own campus's company by name is linked as before.
  const ownCompany = await make(bin, "OWN", { program_id: w.programs.p1, company: w.companies.bin.name });
  assert.equal(ownCompany.response.status, 201, JSON.stringify(ownCompany.body));
  await sql(`UPDATE students SET term_id = NULL WHERE student_id = $1`, [`${P}N-OWN`]);
  assert.equal((await one(`SELECT company_id FROM students WHERE student_id = $1`, [`${P}N-OWN`])).company_id, w.companies.bin.id);

  // Edits: the program coordinator's trainee moved to P2, or given an SM supervisor: refused, nothing written.
  const id = enc(`${P}N-P1`);
  const move = await call(p1, "PUT", `/api/coordinator/students/${id}`, { program_id: w.programs.p2 });
  assert.equal(move.response.status, 400, JSON.stringify(move.body));
  assert.equal(move.body.message, "That program does not exist.");
  const give = await call(p1, "PUT", `/api/coordinator/students/${id}`, { supervisor_id: w.supervisors.sm.id });
  assert.equal(give.response.status, 400, JSON.stringify(give.body));
  assert.equal(give.body.message, "Selected supervisor does not exist.");
  const kept = await one(`SELECT program_id, supervisor_id FROM students WHERE student_id = $1`, [`${P}N-P1`]);
  assert.deepEqual(kept, { program_id: w.programs.p1, supervisor_id: null });
  const moveCompany = await call(bin, "PUT", `/api/coordinator/students/${id}`, { company: w.companies.sm.name });
  assert.equal(moveCompany.response.status, 400, JSON.stringify(moveCompany.body));
  assert.equal(moveCompany.body.message, "That company does not exist.");
  assert.equal((await one(`SELECT company_id FROM students WHERE student_id = $1`, [`${P}N-P1`])).company_id, null);
  // The bulk import refuses the same rows.
  const imported = await call(p1, "POST", "/api/coordinator/students/import", {
    dry_run: true,
    students: [
      { student_id: `${P}I-1`, name: `${P}Import 1`, email: `${P.toLowerCase()}i-1@internet.test`, program: "BFXNSP2" },
      { student_id: `${P}I-2`, name: `${P}Import 2`, email: `${P.toLowerCase()}i-2@internet.test`, program: "BFXNSP1", supervisor_id: w.supervisors.sm.id },
      { student_id: `${P}I-3`, name: `${P}Import 3`, email: `${P.toLowerCase()}i-3@internet.test`, program: "BFXNSP1", company: w.companies.sm.name },
      { student_id: `${P}I-4`, name: `${P}Import 4`, email: `${P.toLowerCase()}i-4@internet.test`, program: "BFXNSP1" },
    ],
  });
  assert.equal(imported.response.status, 200, JSON.stringify(imported.body));
  assert.deepEqual(imported.body.results.map((row) => row.status), ["error", "error", "error", "ok"], JSON.stringify(imported.body.results));
  // An in-scope supervisor is given as before.
  const ok = await call(p1, "PUT", `/api/coordinator/students/${id}`, { supervisor_id: w.supervisors.bin.id });
  assert.equal(ok.response.status, 200, JSON.stringify(ok.body));
});

/* ---------- I2: the shared FM-13 form and every-program requirements ---------- */

/**
 * A small app on ONE connection inside an open transaction, so the state
 * "no system-scope account is active" is made and seen here only: the
 * system grants are revoked and every Director made inactive inside the
 * transaction, which is rolled back. No other test file (api.test.cjs runs
 * beside this) ever sees it. The routes are the real ones.
 */
async function isolatedOffice(coordinatorId) {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  await db.query("BEGIN");
  const pool = {
    query: (...args) => db.query(...args),
    connect: async () => ({ query: (...args) => db.query(...args), release: () => {} }),
  };
  const app = express();
  app.use(express.json());
  const asCoordinator = (req, _res, next) => {
    req.auth = { role: "coordinator", id: coordinatorId, activeRole: "coordinator", accountKind: "faculty" };
    resolveScope(pool, req.auth).then((scope) => withScope(scope, next), next);
  };
  registerDeliverableRoutes(app, { pool, requireRole: () => asCoordinator, requireCoordinator: asCoordinator });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    db,
    pool,
    noSystemAccount: async () => {
      await db.query(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'notify-scope.test (rolled back)' WHERE scope_kind = 'system' AND revoked_at IS NULL AND role IN ('coordinator', 'director')`);
      await db.query(`UPDATE directors SET is_active = FALSE WHERE is_active = TRUE`);
    },
    put: async (path, body) => {
      const response = await fetch(base + path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    },
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await db.query("ROLLBACK").catch(() => {});
      await db.end();
    },
  };
}

test("I2 with a system-scope account active, a campus coordinator may not revise the shared form or an every-program requirement", async () => {
  const w = await world();
  const form = await call(w.coordinators.bin.token, "GET", "/api/evaluation-form");
  assert.equal(form.response.status, 200);
  assert.equal(form.body.can_edit, false);
  const refused = await call(w.coordinators.bin.token, "PUT", "/api/coordinator/evaluation-form", {});
  assert.equal(refused.response.status, 403);
  assert.equal(refused.body.code, "FORM_IS_SHARED");
  assert.equal((await call(w.coordinators.sys.token, "GET", "/api/evaluation-form")).body.can_edit, true);

  const everyone = await one(`INSERT INTO ojt_requirements (name, sort_order, is_active, applies_to) VALUES ($1, 960, FALSE, '{}'::jsonb) RETURNING id`, [`${P}Req for everyone (exists)`]);
  assert.equal((await call(w.coordinators.bin.token, "PUT", `/api/coordinator/requirements/${everyone.id}`, { name: `${P}Taken over`, sort_order: 960 })).response.status, 403);
  assert.equal((await call(w.coordinators.bin.token, "PUT", `/api/coordinator/requirements/${everyone.id}/deliverable`, {})).response.status, 403);
});

test("I2 with no system-scope account active, an office coordinator may revise the shared form and an every-program requirement", async () => {
  const w = await world();
  const office = await isolatedOffice(w.coordinators.bin.id);
  try {
    const everyone = (await office.db.query(
      `INSERT INTO ojt_requirements (name, sort_order, is_active, applies_to) VALUES ($1, 961, FALSE, '{}'::jsonb) RETURNING id`,
      [`${P}Req for everyone (none)`]
    )).rows[0];
    const scope = await resolveScope(office.pool, { role: "coordinator", id: w.coordinators.bin.id, activeRole: "coordinator", accountKind: "faculty" });

    // Before: a system-scope account is active (SYS), so the campus grant is what counts.
    assert.equal((await sharedRecordsScope(office.pool, scope)).system, false, "a system-scope account is active: the grant is what counts");
    assert.equal((await office.put(`/api/coordinator/requirements/${everyone.id}/deliverable`, {})).status, 403);

    await office.noSystemAccount();
    assert.equal((await sharedRecordsScope(office.pool, scope)).system, true, "no system-scope account: the office coordinator covers the shared records");
    const saved = await office.put(`/api/coordinator/requirements/${everyone.id}/deliverable`, {});
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const kept = (await office.db.query(`SELECT applies_to FROM ojt_requirements WHERE id = $1`, [everyone.id])).rows[0].applies_to;
    assert.deepEqual(kept.program_ids ?? [], [], "still asked of every program, not narrowed to the coordinator's");

    // A coordinator with no grant is never an office coordinator, whatever the state.
    const none = { kind: "none" };
    assert.equal((await sharedRecordsScope(office.pool, none)).kind, "none");
  } finally {
    await office.close();
  }
});
