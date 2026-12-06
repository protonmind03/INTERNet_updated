// Plan B Task 8: deployments are the record of placement, with history (migration 098).
//
// The backfill runs on a database of its own (migrate to 097, put students
// in, migrate 098), never the shared one. The rest uses rows this file owns
// (B-FX-DEP-, all on campus AC, active but in no term) and the AC coordinator
// of fixtures/org.cjs; never api.test.cjs's seeded people.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { Client } = require("pg");
const { jsonRequest, login, authHeaders } = require("./helpers.cjs");
const { buildOrgFixture, AC_COORDINATOR } = require("./fixtures/org.cjs");

const backendDir = path.join(__dirname, "..");
const realMigrations = path.join(backendDir, "migrations");
const adminUrl = new URL(process.env.DATABASE_PUBLIC_URL);
adminUrl.pathname = "/postgres";
const P = "B-FX-DEP-";

async function run(url, text, params = []) {
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return (await client.query(text, params)).rows;
  } finally {
    await client.end();
  }
}
const sql = (text, params = []) => run(new URL(process.env.DATABASE_PUBLIC_URL), text, params);

function call(token, method, route, body) {
  const headers = authHeaders(token);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return jsonRequest(route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

// --- this file's own people -------------------------------------------------

/**
 * The AC coordinator, AC campus and AC BSIT program of fixtures/org.cjs. Built
 * only when missing: a rebuild puts back grants that scope.test.cjs revokes
 * on purpose while it runs beside this file.
 */
async function orgFixture() {
  const [ready] = await sql(
    `SELECT c.id AS ac, p.id AS bsit FROM campuses c
     JOIN programs p ON p.campus_id = c.id AND LOWER(p.short_code) = 'bsit'
     WHERE c.code = 'AC'
       AND EXISTS (SELECT 1 FROM coordinators WHERE coordinator_id = $1 AND is_active)
       AND EXISTS (SELECT 1 FROM role_grants g WHERE g.account_kind = 'faculty' AND g.account_id = $1
                     AND g.role = 'coordinator' AND g.scope_kind = 'campus' AND g.scope_id = c.id AND g.revoked_at IS NULL)`,
    [AC_COORDINATOR.id]
  );
  if (!ready) return buildOrgFixture();
  return { campuses: { ac: ready.ac }, acBsitId: ready.bsit, acCoordinator: AC_COORDINATOR };
}

let built;
async function world() {
  if (built) return built;
  const fx = await orgFixture();
  const ac = fx.campuses.ac;
  await removeOwnRows();
  const company = async (letter) => {
    const [row] = await sql(`INSERT INTO companies (name, address, is_active) VALUES ($1, 'B-FX Street, Alaminos', TRUE) RETURNING id, name`, [`${P}Company ${letter}`]);
    await sql(`INSERT INTO company_campuses (company_id, campus_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [row.id, ac]);
    await sql(`DELETE FROM company_campuses WHERE company_id = $1 AND campus_id <> $2`, [row.id, ac]);
    return row;
  };
  const companies = { p: await company("P"), q: await company("Q"), r: await company("R") };
  const supervisor = async (key, at) => {
    const id = `${P}SUP-${key}`;
    await sql(
      `INSERT INTO supervisors (supervisor_id, email, password, name, company, is_active, must_change_password)
       VALUES ($1, $2, 'x', $3, $4, TRUE, FALSE)`,
      [id, `${id.toLowerCase()}@internet.test`, `${P}Supervisor ${key}`, at.name]
    );
    return id;
  };
  const supervisors = { p: await supervisor("P", companies.p), p2: await supervisor("P2", companies.p), q: await supervisor("Q", companies.q), r: await supervisor("R", companies.r) };
  const coordinator = await login("coordinator", fx.acCoordinator.email, fx.acCoordinator.password);
  built = { fx, ac, companies, supervisors, token: coordinator.token };
  return built;
}

let made = 0;
/**
 * A trainee of this file: active, on AC, in no term and no program (so no
 * other file's program or section counts see it), placed nowhere.
 */
async function trainee(w, label) {
  made += 1;
  const id = `${P}S-${label}-${process.pid}-${made}`;
  await sql(
    `INSERT INTO students (student_id, email, password, name, is_active, campus_id, eligibility_status)
     VALUES ($1, $2, 'x', $3, TRUE, $4, 'eligible')`,
    [id, `${id.toLowerCase()}@internet.test`, `${P}Trainee ${label}`, w.ac]
  );
  await sql(`UPDATE students SET term_id = NULL WHERE student_id = $1`, [id]);
  return id;
}

async function removeOwnRows() {
  await sql(`DELETE FROM documents WHERE student_id LIKE $1`, [`${P}%`]);
  await sql(`DELETE FROM students WHERE student_id LIKE $1`, [`${P}%`]);
  await sql(`DELETE FROM supervisors WHERE supervisor_id LIKE $1`, [`${P}%`]);
  await sql(`DELETE FROM companies WHERE name LIKE $1`, [`${P}%`]);
}

test.after(async () => {
  await removeOwnRows();
});

const edit = (w, id, body) => call(w.token, "PUT", `/api/coordinator/students/${encodeURIComponent(id)}`, body);
const open = async (id) => (await sql(`SELECT * FROM deployments WHERE student_id = $1 AND end_date IS NULL`, [id]))[0];
const all = (id) => sql(`SELECT * FROM deployments WHERE student_id = $1 ORDER BY id`, [id]);
const studentRow = async (id) => (await sql(`SELECT company, company_id, supervisor_id FROM students WHERE student_id = $1`, [id]))[0];
const department = async (w, companyId, name, slots = null) =>
  (await sql(`INSERT INTO departments (company_id, name, slots) VALUES ($1, $2, $3) RETURNING id`, [companyId, `${P}${name}`, slots]))[0].id;

// --- the tests ----------------------------------------------------------------

test("one open deployment per student (concurrent transfers)", async () => {
  const w = await world();
  const id = await trainee(w, "race");
  const placed = await edit(w, id, { company: w.companies.p.name });
  assert.equal(placed.response.status, 200, JSON.stringify(placed.body));

  // Two transfers at the same moment: both are answered, one after the other.
  const [toQ, toR] = await Promise.all([edit(w, id, { company: w.companies.q.name }), edit(w, id, { company: w.companies.r.name })]);
  assert.equal(toQ.response.status, 200, JSON.stringify(toQ.body));
  assert.equal(toR.response.status, 200, JSON.stringify(toR.body));
  const rows = await all(id);
  assert.equal(rows.filter((row) => row.end_date === null).length, 1, "exactly one open deployment");
  assert.equal(rows.length, 3, "the placement and both transfers are kept");
  const last = await open(id);
  assert.ok([w.companies.q.id, w.companies.r.id].includes(last.company_id));
  assert.equal(last.id, rows[rows.length - 1].id, "the open one is the latest");

  // The database refuses a second open one, whatever writes it.
  await assert.rejects(
    sql(
      `INSERT INTO deployments (student_id, company_id, department_id, required_hours, created_by)
       VALUES ($1, $2, ensure_unassigned_department($2), 180, 'test')`,
      [id, w.companies.p.id]
    ),
    (error) => error.code === "23505"
  );
});

test("transfer writes history and closes the old deployment", async () => {
  const w = await world();
  const id = await trainee(w, "move");
  assert.equal((await edit(w, id, { company: w.companies.p.name, supervisor_id: w.supervisors.p })).response.status, 200);
  const first = await open(id);
  assert.equal(first.company_id, w.companies.p.id);
  assert.equal(first.supervisor_id, w.supervisors.p);
  assert.equal(first.status, "seeking");
  assert.equal(first.created_by, w.fx.acCoordinator.id);
  const unassigned = (await sql(`SELECT is_unassigned FROM departments WHERE id = $1`, [first.department_id]))[0];
  assert.equal(unassigned.is_unassigned, true, "a new placement is in the company's Unassigned department");

  // A new supervisor at the same company: the same deployment, a history row.
  assert.equal((await edit(w, id, { supervisor_id: w.supervisors.p2 })).response.status, 200);
  const same = await open(id);
  assert.equal(same.id, first.id, "a supervisor change is not a transfer");
  const history = await sql(`SELECT supervisor_id, to_date, changed_by FROM deployment_supervisors WHERE deployment_id = $1 ORDER BY id`, [first.id]);
  assert.deepEqual(history.map((row) => row.supervisor_id), [w.supervisors.p, w.supervisors.p2]);
  assert.notEqual(history[0].to_date, null, "the old supervisor's stretch is closed");
  assert.equal(history[1].to_date, null);
  assert.equal(history[1].changed_by, w.fx.acCoordinator.id);

  // A transfer to another company: the old deployment is closed, with why; a new one opens.
  assert.equal((await edit(w, id, { company: w.companies.q.name, supervisor_id: w.supervisors.q })).response.status, 200);
  const [old, current] = await all(id);
  assert.notEqual(old.end_date, null, "the old deployment is closed");
  assert.match(old.ended_reason, /\S/);
  assert.equal(current.end_date, null);
  assert.equal(current.company_id, w.companies.q.id);
  assert.equal(current.supervisor_id, w.supervisors.q);
  const oldHistory = await sql(`SELECT COUNT(*)::int AS open FROM deployment_supervisors WHERE deployment_id = $1 AND to_date IS NULL`, [old.id]);
  assert.equal(oldHistory[0].open, 0, "nobody supervises a closed deployment");

  // Taken off the company: closed, no open deployment, the student row says no company.
  assert.equal((await edit(w, id, { company: "" })).response.status, 200);
  assert.equal(await open(id), undefined);
  assert.equal((await studentRow(id)).company_id, null);

  // Moving all of a supervisor's interns moves the deployment's supervisor.
  const other = await trainee(w, "reassign");
  assert.equal((await edit(w, other, { company: w.companies.r.name, supervisor_id: w.supervisors.r })).response.status, 200);
  const moved = await call(w.token, "POST", `/api/coordinator/supervisors/${encodeURIComponent(w.supervisors.r)}/reassign`, { to: w.supervisors.q });
  assert.equal(moved.response.status, 200, JSON.stringify(moved.body));
  assert.equal((await open(other)).supervisor_id, w.supervisors.q);
  assert.equal((await studentRow(other)).supervisor_id, w.supervisors.q);
});

test("deployed needs a real department", async () => {
  const w = await world();
  const id = await trainee(w, "dept");
  const own = await department(w, w.companies.p.id, "Records");
  const foreign = await department(w, w.companies.q.id, "Records");
  assert.equal((await edit(w, id, { company: w.companies.p.name })).response.status, 200);

  // Cleared while in "Unassigned": the clearance is recorded, the status waits for a department (PR-042).
  const cleared = await call(w.token, "POST", `/api/coordinator/students/${encodeURIComponent(id)}/clearance`, { override_reason: "Cleared by the deployments test." });
  assert.equal(cleared.response.status, 200, JSON.stringify(cleared.body));
  assert.equal((await open(id)).status, "seeking", "not deployed while the department is Unassigned");
  assert.notEqual((await sql(`SELECT cleared_for_deployment_at FROM students WHERE student_id = $1`, [id]))[0].cleared_for_deployment_at, null);

  // Another company's department is refused; nothing changes.
  const refused = await edit(w, id, { department_id: foreign });
  assert.equal(refused.response.status, 400, JSON.stringify(refused.body));
  assert.equal((await open(id)).status, "seeking");

  // The real department recorded: deployed, in a new deployment row (history kept).
  const placed = await edit(w, id, { department_id: own });
  assert.equal(placed.response.status, 200, JSON.stringify(placed.body));
  const now = await open(id);
  assert.equal(now.department_id, own);
  assert.equal(now.status, "deployed");
  assert.equal((await all(id)).length, 2);

  // Clearance taken back: seeking again.
  assert.equal((await call(w.token, "DELETE", `/api/coordinator/students/${encodeURIComponent(id)}/clearance`)).response.status, 200);
  assert.equal((await open(id)).status, "seeking");
});

test("department slots are enforced when set", async () => {
  const w = await world();
  const small = await department(w, w.companies.r.id, "One Desk", 1);
  const first = await trainee(w, "desk1");
  const second = await trainee(w, "desk2");
  assert.equal((await edit(w, first, { company: w.companies.r.name, department_id: small })).response.status, 200);
  assert.equal((await open(first)).department_id, small);

  assert.equal((await edit(w, second, { company: w.companies.r.name })).response.status, 200);
  const before = await open(second);
  const full = await edit(w, second, { department_id: small });
  assert.equal(full.response.status, 409, JSON.stringify(full.body));
  assert.equal(full.body.code, "NO_DEPARTMENT_SLOTS");
  const after = await open(second);
  assert.equal(after.id, before.id, "the refused move is undone");
  assert.notEqual(after.department_id, small);

  // Company slots still hold (the department has none set here).
  await sql(`UPDATE companies SET slots = 0 WHERE id = $1`, [w.companies.q.id]);
  try {
    const noRoom = await edit(w, second, { company: w.companies.q.name });
    assert.equal(noRoom.response.status, 409);
    assert.equal(noRoom.body.code, "NO_SLOTS");
    assert.equal((await open(second)).company_id, w.companies.r.id);
  } finally {
    await sql(`UPDATE companies SET slots = NULL WHERE id = $1`, [w.companies.q.id]);
  }
});

test("students.company_id mirrors the open deployment", async () => {
  const w = await world();
  const id = await trainee(w, "mirror");
  assert.equal((await edit(w, id, { company: w.companies.p.name, supervisor_id: w.supervisors.p })).response.status, 200);
  let row = await studentRow(id);
  assert.deepEqual(row, { company: w.companies.p.name, company_id: w.companies.p.id, supervisor_id: w.supervisors.p });

  // Any write of the open deployment shows on the student row.
  await sql(`UPDATE deployments SET supervisor_id = $2 WHERE student_id = $1 AND end_date IS NULL`, [id, w.supervisors.p2]);
  assert.equal((await studentRow(id)).supervisor_id, w.supervisors.p2);

  // A closed deployment does not: only the open one is copied.
  const opened = await open(id);
  await sql(`UPDATE deployments SET end_date = CURRENT_DATE, ended_reason = 'test' WHERE id = $1`, [opened.id]);
  await sql(`UPDATE deployments SET supervisor_id = $2 WHERE id = $1`, [opened.id, w.supervisors.p]);
  assert.equal((await studentRow(id)).supervisor_id, w.supervisors.p2, "the closed deployment is history");
  await sql(`UPDATE deployments SET end_date = NULL, ended_reason = NULL WHERE id = $1`, [opened.id]);
  assert.equal((await studentRow(id)).supervisor_id, w.supervisors.p, "re-opened, it is copied again");

  // Assigning a company from the choices board goes through the deployment too.
  const assigned = await call(w.token, "POST", `/api/coordinator/students/${encodeURIComponent(id)}/assign-company`, { company_id: w.companies.q.id });
  assert.equal(assigned.response.status, 200, JSON.stringify(assigned.body));
  row = await studentRow(id);
  const now = await open(id);
  assert.equal(now.company_id, w.companies.q.id);
  assert.deepEqual(row, { company: w.companies.q.name, company_id: w.companies.q.id, supervisor_id: null }, "a supervisor of another company is dropped");

  // A renamed company is renamed on its trainees' rows.
  const renamed = `${P}Company Q Renamed`;
  const company = (await sql(`SELECT * FROM companies WHERE id = $1`, [w.companies.q.id]))[0];
  const saved = await call(w.token, "PUT", `/api/coordinator/company-records/${w.companies.q.id}`, {
    name: renamed,
    address: company.address,
    hte_type: company.hte_type,
  });
  assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
  try {
    assert.equal((await studentRow(id)).company, renamed);
    assert.equal((await studentRow(id)).company_id, w.companies.q.id);
  } finally {
    await sql(`UPDATE companies SET name = $2 WHERE id = $1`, [w.companies.q.id, w.companies.q.name]);
  }
});

test("clearing records the department and deploys the trainee", async () => {
  const w = await world();
  const id = await trainee(w, "clearwith");
  const desk = await department(w, w.companies.p.id, "Front Desk");
  const foreign = await department(w, w.companies.q.id, "Front Desk");
  assert.equal((await edit(w, id, { company: w.companies.p.name })).response.status, 200);

  // The board says the department is still to be recorded.
  const board = await call(w.token, "GET", "/api/coordinator/clearance");
  const row = board.body.students.find((entry) => entry.student_id === id);
  assert.equal(row.department_required, true, JSON.stringify(row));
  assert.equal(row.deployment_status, "seeking");

  const url = `/api/coordinator/students/${encodeURIComponent(id)}/clearance`;
  const wrong = await call(w.token, "POST", url, { override_reason: "Cleared by the deployments test.", department_id: foreign });
  assert.equal(wrong.response.status, 400, JSON.stringify(wrong.body));
  assert.equal((await sql(`SELECT cleared_for_deployment_at FROM students WHERE student_id = $1`, [id]))[0].cleared_for_deployment_at, null, "nothing is saved");

  const cleared = await call(w.token, "POST", url, { override_reason: "Cleared by the deployments test.", department_id: desk });
  assert.equal(cleared.response.status, 200, JSON.stringify(cleared.body));
  const now = await open(id);
  assert.equal(now.department_id, desk);
  assert.equal(now.status, "deployed");
  const after = (await call(w.token, "GET", "/api/coordinator/clearance")).body.students.find((entry) => entry.student_id === id);
  assert.equal(after.department_required, false);
  assert.equal(after.deployment_status, "deployed");
  assert.equal(after.department_name, `${P}Front Desk`);

  // The students list carries the company and the department for the edit form's picker.
  const list = await call(w.token, "GET", `/api/coordinator/students?search=${encodeURIComponent(id)}`);
  const listed = (list.body.students ?? []).find((entry) => entry.student_id === id);
  assert.ok(listed, JSON.stringify(list.body).slice(0, 300));
  assert.equal(listed.company_id, w.companies.p.id);
  assert.equal(listed.department_id, desk);
  assert.equal(listed.deployment_status, "deployed");
});

/** Every requirement needed before deployment approved: with eligibility and a company, the trainee is ready. */
async function makeReady(w, id) {
  const board = await call(w.token, "GET", "/api/coordinator/clearance");
  const row = board.body.students.find((entry) => entry.student_id === id);
  for (const item of row.items) {
    await sql(
      `INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes, status)
       VALUES ($1, $2, 'ready.pdf', $3, 'application/pdf', 10, 'Approved')`,
      [id, item.name, `${id}-${item.name}-${Date.now()}-${Math.random()}.pdf`]
    );
  }
}

test("bulk clearing skips a trainee whose department is not recorded, and says so", async () => {
  const w = await world();
  const desk = await department(w, w.companies.p.id, "Bulk Desk");
  const placed = await trainee(w, "bulkok");
  const waiting = await trainee(w, "bulkwait");
  assert.equal((await edit(w, placed, { company: w.companies.p.name, department_id: desk })).response.status, 200);
  assert.equal((await edit(w, waiting, { company: w.companies.p.name })).response.status, 200);
  await makeReady(w, placed);
  await makeReady(w, waiting);

  const bulk = await call(w.token, "POST", "/api/coordinator/clearance/bulk", { student_ids: [placed, waiting] });
  assert.equal(bulk.response.status, 200, JSON.stringify(bulk.body));
  assert.deepEqual(bulk.body.cleared, [placed]);
  const skipped = bulk.body.results.find((row) => row.student_id === waiting);
  assert.deepEqual(skipped, { student_id: waiting, reason: "department_not_recorded" }, "nothing else about them");
  assert.equal((await open(placed)).status, "deployed");
  assert.equal((await open(waiting)).status, "seeking");
  const [fact] = await sql(`SELECT cleared_for_deployment_at FROM students WHERE student_id = $1`, [waiting]);
  assert.equal(fact.cleared_for_deployment_at, null, "nothing is recorded for the skipped trainee");
});

test("a typed company recorded later starts its trainees as seeking while Unassigned", async () => {
  const w = await world();
  const id = await trainee(w, "typed");
  const name = `${P}Later Co ${process.pid}`;
  assert.equal((await edit(w, id, { company: name })).response.status, 200);
  assert.equal(await open(id), undefined, "a name with no record: no deployment");
  // Cleared under the old process (a fact on the row).
  await sql(`UPDATE students SET cleared_for_deployment_at = NOW() WHERE student_id = $1`, [id]);
  const made = await call(w.token, "POST", "/api/coordinator/company-records", { name, hte_type: "government" });
  assert.equal(made.response.status, 201, JSON.stringify(made.body));
  const linked = await open(id);
  assert.equal(linked.company_id, made.body.company.id);
  assert.equal(linked.status, "seeking", "Unassigned is never deployed (PR-042); only 098's backfill was exempt");
});

test("a company with deployments cannot be deleted", async () => {
  const w = await world();
  const id = await trainee(w, "keep");
  assert.equal((await edit(w, id, { company: w.companies.r.name })).response.status, 200);
  await assert.rejects(sql(`DELETE FROM companies WHERE id = $1`, [w.companies.r.id]), (error) => error.code === "23001", "RESTRICT: the deployments are its history");
  assert.ok(await open(id));
});

test("renaming a company while trainees are placed there never deadlocks", async () => {
  const w = await world();
  const [company] = await sql(`INSERT INTO companies (name, address, is_active) VALUES ($1, 'B-FX Street, Alaminos', TRUE) RETURNING id, name`, [`${P}Company Busy`]);
  await sql(`INSERT INTO company_campuses (company_id, campus_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [company.id, w.ac]);
  await sql(`DELETE FROM company_campuses WHERE company_id = $1 AND campus_id <> $2`, [company.id, w.ac]);
  let current = company.name;
  const placed = await trainee(w, "busy0");
  assert.equal((await edit(w, placed, { company: current })).response.status, 200);
  for (let round = 1; round <= 20; round += 1) {
    const next = `${P}Company Busy ${round}`;
    const id = await trainee(w, `busy${round}`);
    const [renamed, moved, back] = await Promise.all([
      call(w.token, "PUT", `/api/coordinator/company-records/${company.id}`, { name: next, hte_type: "government" }),
      edit(w, id, { company_id: undefined, company: current }),
      edit(w, placed, { company: round % 2 ? "" : current }),
    ]);
    for (const answer of [renamed, moved, back]) assert.notEqual(answer.response.status, 500, JSON.stringify(answer.body));
    assert.equal(renamed.response.status, 200, JSON.stringify(renamed.body));
    current = next;
  }
});

test("a branch supervisor keeps their department when the same name is saved again", async () => {
  // Task 7's name lookup takes the main office's department first (NULLS FIRST):
  // saving the name a branch supervisor already has must not move them there.
  const w = await world();
  const [branch] = await sql(`INSERT INTO branches (company_id, name) VALUES ($1, $2) RETURNING id`, [w.companies.p.id, `${P}North Site`]);
  const [main] = await sql(`INSERT INTO departments (company_id, name) VALUES ($1, $2) RETURNING id`, [w.companies.p.id, `${P}Ops`]);
  const [north] = await sql(`INSERT INTO departments (company_id, branch_id, name) VALUES ($1, $2, $3) RETURNING id`, [w.companies.p.id, branch.id, `${P}Ops`]);
  await sql(`UPDATE supervisors SET department_id = $2, branch_id = $3 WHERE supervisor_id = $1`, [w.supervisors.p2, north.id, branch.id]);
  const saved = await call(w.token, "PUT", `/api/coordinator/supervisors/${encodeURIComponent(w.supervisors.p2)}`, { department: `${P}ops` });
  assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
  const [row] = await sql(`SELECT department_id FROM supervisors WHERE supervisor_id = $1`, [w.supervisors.p2]);
  assert.equal(row.department_id, north.id, "kept at the branch");
  assert.notEqual(row.department_id, main.id);
  await sql(`UPDATE supervisors SET department_id = NULL, branch_id = NULL WHERE supervisor_id = $1`, [w.supervisors.p2]);
});

test("a new trainee joins the running term on any campus: terms are university-wide", async () => {
  // Migration 021's trigger, unchanged: terms have no campus, so a trainee of
  // any campus joins the running one. Inside a transaction that is rolled
  // back, so no temporary trainee is ever counted by another file.
  const w = await world();
  const client = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    const term = (await client.query(
      `INSERT INTO terms (name, start_date, end_date) VALUES ($1, CURRENT_DATE - 1, CURRENT_DATE + 1) RETURNING id`,
      [`${P}Running ${process.pid}`]
    )).rows[0];
    // The newest running term wins (ORDER BY start_date DESC, id DESC): make this one newest.
    await client.query(`UPDATE terms SET start_date = CURRENT_DATE WHERE id = $1`, [term.id]);
    const [row] = (await client.query(
      `INSERT INTO students (student_id, email, password, name, is_active, campus_id)
       VALUES ($1, $2, 'x', 'Term Probe', TRUE, $3) RETURNING term_id`,
      [`${P}TERM-${process.pid}`, `${P.toLowerCase()}term-${process.pid}@internet.test`, w.ac]
    )).rows;
    assert.equal(row.term_id, term.id);
    // And a student must name a campus now (094's default is gone).
    await client.query("SAVEPOINT no_campus");
    await assert.rejects(
      client.query(`INSERT INTO students (student_id, email, password, name) VALUES ($1, $2, 'x', 'No Campus')`, [
        `${P}NOCAMPUS-${process.pid}`,
        `${P.toLowerCase()}nocampus-${process.pid}@internet.test`,
      ]),
      (error) => error.code === "23502"
    );
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
});

test("no route writes students.company_id directly", () => {
  const result = spawnSync(process.execPath, [require.resolve("tsx/cli"), "src/scripts/check-scope.ts"], { cwd: backendDir, encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const placement = spawnSync(process.execPath, [require.resolve("tsx/cli"), "src/scripts/check-scope.ts", path.join(__dirname, "fixtures", "scope-lint-placement")], {
    cwd: backendDir,
    encoding: "utf8",
  });
  assert.equal(placement.status, 1, placement.stdout + placement.stderr);
  assert.match(placement.stderr, /writes students\.(company|company_id|supervisor_id)/);
});

test("backfill gives every placed student one deployment", async () => {
  const dbName = `internet_ojt_deployments_${process.pid}`;
  const testUrl = new URL(process.env.DATABASE_PUBLIC_URL);
  testUrl.pathname = `/${dbName}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deployments-"));
  fs.mkdirSync(path.join(dir, "down"));
  const migrate = (upTo) => {
    for (const file of fs.readdirSync(realMigrations)) {
      if (/^\d+_.+\.sql$/.test(file) && Number(file.slice(0, 3)) <= upTo && !fs.existsSync(path.join(dir, file))) {
        fs.copyFileSync(path.join(realMigrations, file), path.join(dir, file));
      }
    }
    const result = spawnSync("npm run -s db:migrate", {
      cwd: backendDir,
      env: { ...process.env, DATABASE_PUBLIC_URL: testUrl.toString(), MIGRATIONS_DIR: dir },
      shell: true,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  };
  await run(adminUrl, `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await run(adminUrl, `CREATE DATABASE "${dbName}"`);
  try {
    migrate(97);
    await run(
      testUrl,
      `INSERT INTO terms (id, name, start_date, end_date, is_closed) VALUES (900, 'Backfill Term', '2026-06-01', '2026-10-30', TRUE);
       INSERT INTO companies (name) VALUES ('Backfill Co A'), ('Backfill Co B');
       INSERT INTO supervisors (supervisor_id, email, password, name, company) VALUES ('BF-SUP', 'bf@x.test', 'x', 'Sup', 'Backfill Co A');
       INSERT INTO students (student_id, email, password, name, company, supervisor_id, term_id, required_hours) VALUES
         ('BF-1', 'bf1@x.test', 'x', 'Seeking', 'Backfill Co A', 'BF-SUP', 900, 240),
         ('BF-2', 'bf2@x.test', 'x', 'Cleared', 'backfill co b', NULL, 900, 180),
         ('BF-3', 'bf3@x.test', 'x', 'Done', 'Backfill Co A', 'BF-SUP', 900, 300),
         ('BF-4', 'bf4@x.test', 'x', 'Typed only', 'Nowhere Recorded', NULL, 900, 180),
         ('BF-5', 'bf5@x.test', 'x', 'No company', NULL, 'BF-SUP', NULL, 180);
       UPDATE students SET cleared_for_deployment_at = '2026-06-15 10:00+08' WHERE student_id IN ('BF-2', 'BF-3');
       UPDATE students SET completion_approved_at = '2026-10-20 10:00+08' WHERE student_id = 'BF-3';`
    );
    const before = await run(testUrl, `SELECT student_id, company, company_id, supervisor_id FROM students ORDER BY student_id`);
    migrate(98);

    const rows = await run(
      testUrl,
      `SELECT d.*, TO_CHAR(d.start_date, 'YYYY-MM-DD') AS start, dep.is_unassigned, c.name AS company_name
       FROM deployments d JOIN departments dep ON dep.id = d.department_id JOIN companies c ON c.id = d.company_id
       ORDER BY d.student_id`
    );
    assert.deepEqual(rows.map((r) => r.student_id), ["BF-1", "BF-2", "BF-3"], "one per student with a company record, and only those");
    const by = Object.fromEntries(rows.map((r) => [r.student_id, r]));
    for (const r of rows) {
      assert.equal(r.end_date, null, "open");
      assert.equal(r.is_unassigned, true, "in the company's Unassigned department");
      assert.equal(r.branch_id, null);
      assert.equal(r.term_id, 900);
    }
    assert.equal(by["BF-1"].status, "seeking");
    assert.equal(by["BF-1"].supervisor_id, "BF-SUP");
    assert.equal(by["BF-1"].required_hours, 240);
    assert.equal(by["BF-1"].start, "2026-06-01", "not cleared: the start of the term");
    assert.equal(by["BF-2"].status, "deployed");
    assert.equal(by["BF-2"].company_name, "Backfill Co B");
    assert.equal(by["BF-2"].start, "2026-06-15", "cleared: the clearance date");
    assert.equal(by["BF-3"].status, "completed");
    const history = await run(testUrl, `SELECT d.student_id, h.supervisor_id, h.to_date FROM deployment_supervisors h JOIN deployments d ON d.id = h.deployment_id ORDER BY d.student_id`);
    assert.deepEqual(history.map((h) => [h.student_id, h.supervisor_id, h.to_date]), [["BF-1", "BF-SUP", null], ["BF-2", null, null], ["BF-3", "BF-SUP", null]]);
    assert.deepEqual(await run(testUrl, `SELECT student_id, company, company_id, supervisor_id FROM students ORDER BY student_id`), before, "the student rows are not touched");

    // Down: the tables go, the student rows stay exactly as they were.
    fs.copyFileSync(path.join(realMigrations, "down", "098_deployments.down.sql"), path.join(dir, "down", "098_deployments.down.sql"));
    const down = spawnSync("npm run -s db:rollback -- --to 097", {
      cwd: backendDir,
      env: { ...process.env, DATABASE_PUBLIC_URL: testUrl.toString(), MIGRATIONS_DIR: dir },
      shell: true,
      encoding: "utf8",
    });
    assert.equal(down.status, 0, down.stderr);
    assert.equal((await run(testUrl, `SELECT to_regclass('deployments') AS t`))[0].t, null);
    assert.deepEqual(await run(testUrl, `SELECT student_id, company, company_id, supervisor_id FROM students ORDER BY student_id`), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await run(adminUrl, `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  }
});
