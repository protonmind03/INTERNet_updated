// Pinning and filling from the library (Plan A, Task 7; design A section 8).
//
// A submission keeps the form version it was started on; a new one after a version
// goes into force uses it; the app's offline copy is accepted on sync; and the forms
// the library fills are logged with the version and the file's sha256.
//
// Publishing needs an active Director, which takes the office's powers from the
// coordinators while api.test.cjs runs beside this file, so this file has a database
// and an API server of its own (migrated fresh, the real server.ts, dropped at the end).
// The trainee writes through the real routes; versions are published through the
// lifecycle functions the template routes call.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const path = require("node:path");
const { after, before, test } = require("node:test");
const bcrypt = require("bcryptjs");
const { Client, Pool } = require("pg");
const { formDocx, p } = require("./fixtures/templates/build-field-fixtures.cjs");

require("tsx/cjs");
const { approveVersion, submitVersion, uploadVersion, publishDue, publishBlock, versionById, TemplateError } = require("../src/templates/lifecycle.ts");
const { seedTemplateFiles } = require("../src/templates/seed.ts");

const backendDir = path.join(__dirname, "..");
const OWN_DB = `internet_ojt_t7_${process.pid}`;
const adminUrl = new URL(process.env.DATABASE_PUBLIC_URL);
adminUrl.pathname = "/postgres";
const ownUrl = new URL(process.env.DATABASE_PUBLIC_URL);
ownUrl.pathname = `/${OWN_DB}`;
let PORT = 0;
let base = "";
/** A free port from the system: one worked out from the pid could be another test file's server's, run at the same time. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = require("node:net").createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}
const PASSWORD = "Made-Up-Trainee-7!";

async function onAdmin(text) {
  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(text);
  } finally {
    await client.end();
  }
}

let pool;
let server;
let token;

const DIRECTOR = { db: null, actor: { role: "director", id: "T7-DIR" } };
const ADMIN = { db: null, actor: { role: "admin", id: "T7-ADM-1" } };
const REASON = "Checked against the PSU original.";

before(async () => {
  await onAdmin(`DROP DATABASE IF EXISTS "${OWN_DB}" WITH (FORCE)`);
  await onAdmin(`CREATE DATABASE "${OWN_DB}"`);
  const migrate = spawnSync("npm run -s db:migrate", { cwd: backendDir, env: { ...process.env, DATABASE_PUBLIC_URL: ownUrl.toString() }, shell: true, encoding: "utf8" });
  assert.equal(migrate.status, 0, migrate.stderr);
  pool = new Pool({ connectionString: ownUrl.toString(), max: 10 });
  // The seeded forms' files and fields (server.ts does this at start, without waiting).
  const seeded = await seedTemplateFiles(pool);
  assert.deepEqual(seeded.problems, []);
  DIRECTOR.db = pool;
  ADMIN.db = pool;
  const campus = (await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
  await pool.query(
    `INSERT INTO directors (director_id, email, password, name, is_active, must_change_password) VALUES ('T7-DIR', 't7-dir@x.test', 'x', 'Made Up Director', TRUE, FALSE);
     INSERT INTO system_admins (admin_id, email, password, name, must_change_password) VALUES ('T7-ADM-1', 't7-adm1@x.test', 'x', 'Made Up Admin One', FALSE);`
  );
  await pool.query(
    `INSERT INTO students (student_id, email, password, name, campus_id, must_change_password) VALUES ('T7-STU-1', 't7-stu@x.test', $1, 'Made Up Trainee Seven', $2, FALSE)`,
    [await bcrypt.hash(PASSWORD, 4), campus]
  );
  PORT = await freePort();
  base = `http://127.0.0.1:${PORT}`;
  server = spawn(process.execPath, [require.resolve("tsx/cli"), path.join(backendDir, "src", "server.ts")], {
    cwd: backendDir,
    env: { ...process.env, DATABASE_PUBLIC_URL: ownUrl.toString(), PORT: String(PORT), API_BASE_URL: base },
    stdio: "ignore",
  });
  let up = false;
  for (let i = 0; i < 90 && !up; i += 1) {
    // A server that exited (its port taken, a crash) fails here, not later with a hang.
    assert.ok(server.exitCode === null && server.signalCode === null, `the API exited before it was ready (code ${server.exitCode})`);
    up = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
    if (!up) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(up && server.exitCode === null, "the API did not start in 90 s");
  const login = await call("POST", "/api/login/student", { email: "t7-stu@x.test", password: PASSWORD }, null);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  token = login.body.token;
});

after(async () => {
  if (server) server.kill();
  if (pool) await pool.end();
  await new Promise((resolve) => setTimeout(resolve, 500));
  await onAdmin(`DROP DATABASE IF EXISTS "${OWN_DB}" WITH (FORCE)`);
});

// ---------------------------------------------------------------- helpers

async function call(method, route, body, as = token) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { ...(as ? { Authorization: `Bearer ${as}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

const versionRow = async (code, version) =>
  (
    await pool.query(
      `SELECT v.id, v.status, v.sha256, v.psu_revision FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = $1 AND v.version = $2`,
      [code, version]
    )
  ).rows[0];

/** The Director approves a version now, or for `effectiveAt`. */
async function approve(code, version, effectiveAt) {
  const row = await versionRow(code, version);
  return approveVersion(DIRECTOR, row.id, { confirmText: `PUBLISH ${code} v${version}`, reason: REASON, effectiveAt });
}

/** A new version of `code` uploaded by the admin and sent for approval (`body` its paragraphs). */
async function newVersion(code, version, body, rev = "2") {
  const bytes = formDocx({ header: { code, rev }, body });
  const row = await uploadVersion(ADMIN, code, bytes, { version, changeSummary: "Task 7 test version" });
  await submitVersion(ADMIN, row.id);
  return row;
}

/** Monday `weeksAgo` weeks before this week's, Manila time, as YYYY-MM-DD. */
function monday(weeksAgo) {
  const manila = new Date(Date.now() + 8 * 3600e3);
  const day = new Date(Date.UTC(manila.getUTCFullYear(), manila.getUTCMonth(), manila.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7) - 7 * weeksAgo);
  return day.toISOString().slice(0, 10);
}

const WORDS = { activities: "I sorted the stock room and logged deliveries.", learnings: "I learned how the receiving checklist works." };
const writeWeek = (week, extra = {}) => call("PUT", `/api/journals/student/T7-STU-1/${week}`, { ...WORDS, ...extra });
const pinOf = async (week) =>
  (await pool.query(`SELECT template_version_id FROM journals WHERE student_id = 'T7-STU-1' AND week_start = $1`, [week])).rows[0]?.template_version_id ?? null;

// FM-19's own fields, so v1.1 removes nothing a report is printed with.
const FM19_V2 = [
  p("Name: ", "{{student.name}}"),
  p("Company: ", "{{company.name}}"),
  p("Week 1: ", "{{weeks.0.dates}}", " ", "{{weeks.0.tasks}}", " ", "{{weeks.0.learned}}"),
  p("Supervisor: ", "{{supervisor.name}}"),
];

// ---------------------------------------------------------------- the tests (in order: they share FM-19's history)

test("with no version in force a report keeps no pin, and the app is told there is none (ruling P1)", async () => {
  const none = await call("GET", "/api/templates/FM-AA-INT-19/published");
  assert.equal(none.status, 200, JSON.stringify(none.body));
  assert.equal(none.body.version, null, "the seeded version still awaits the Director");
  assert.equal((await writeWeek(monday(8))).status, 201);
  assert.equal(await pinOf(monday(8)), null);
});

test("a weekly report started on v1 stays v1 after v2 is published", async () => {
  await approve("FM-AA-INT-19", "1.0");
  const v1 = await versionRow("FM-AA-INT-19", "1.0");
  assert.equal(v1.status, "published");

  const published = await call("GET", "/api/templates/FM-AA-INT-19/published");
  assert.equal(published.status, 200);
  assert.equal(published.body.version.id, v1.id);
  assert.equal(published.body.version.sha256, v1.sha256);
  assert.equal(published.body.version.psu_revision, "Rev. 1");
  assert.ok(Array.isArray(published.body.version.field_schema));

  assert.equal((await writeWeek(monday(6))).status, 201);
  assert.equal(await pinOf(monday(6)), v1.id, "pinned to the version in force when it was made");
  // The offline draft of another week, started on v1 (the app's cached copy).
  const offlineWeek = monday(5);

  await newVersion("FM-AA-INT-19", "1.1", FM19_V2);
  await approve("FM-AA-INT-19", "1.1");
  const v2 = await versionRow("FM-AA-INT-19", "1.1");
  assert.equal(v2.status, "published");

  // Edited and sent again after v2: still v1.
  assert.equal((await writeWeek(monday(6), { activities: `${WORDS.activities} And I counted the shelves.` })).status, 200);
  assert.equal(await pinOf(monday(6)), v1.id);
  // Even when the app names v2 for it.
  assert.equal((await writeWeek(monday(6), { template_version_id: v2.id })).status, 200);
  assert.equal(await pinOf(monday(6)), v1.id, "a pin is never moved, whatever the app sends");
  // Nor by hand.
  await assert.rejects(pool.query(`UPDATE journals SET template_version_id = $1 WHERE student_id = 'T7-STU-1' AND week_start = $2`, [v2.id, monday(6)]), (e) => e.code === "55000");

  // The offline trainee with cached v1 syncs after v2 is in force: accepted as v1.
  const synced = await writeWeek(offlineWeek, { template_version_id: v1.id });
  assert.equal(synced.status, 201, JSON.stringify(synced.body));
  assert.equal(await pinOf(offlineWeek), v1.id);
});

test("a new weekly report after the effective date uses v2", async () => {
  const v2 = await versionRow("FM-AA-INT-19", "1.1");
  assert.equal((await writeWeek(monday(4))).status, 201);
  assert.equal(await pinOf(monday(4)), v2.id, "made after v1.1 went into force");

  // v1.2, approved for an hour from now: until then new reports are still v1.1.
  await newVersion("FM-AA-INT-19", "1.2", FM19_V2, "3");
  const later = new Date(Date.now() + 3600e3).toISOString();
  await approve("FM-AA-INT-19", "1.2", later);
  const v3 = await versionRow("FM-AA-INT-19", "1.2");
  assert.equal(v3.status, "pending_approval", "scheduled");
  assert.equal((await writeWeek(monday(3))).status, 201);
  assert.equal(await pinOf(monday(3)), v2.id, "before the effective date");
  // A version approved but not yet in force cannot be named by the app either.
  const early = await writeWeek(monday(2), { template_version_id: v3.id });
  assert.equal(early.status, 400, JSON.stringify(early.body));
  assert.equal(early.body.code, "BAD_TEMPLATE_VERSION");

  await pool.query(`UPDATE form_template_versions SET effective_at = NOW() - interval '1 second' WHERE id = $1`, [v3.id]);
  await publishDue(pool);
  assert.equal((await versionRow("FM-AA-INT-19", "1.2")).status, "published");
  assert.equal((await writeWeek(monday(2))).status, 201);
  assert.equal(await pinOf(monday(2)), v3.id, "after the effective date");
  assert.equal(await pinOf(monday(4)), v2.id, "the earlier reports keep theirs");
  assert.equal(await pinOf(monday(6)), (await versionRow("FM-AA-INT-19", "1.0")).id);
});

test("the server refuses a version the app names that is not one of the form's in-force versions (400)", async () => {
  const draft = await uploadVersion(ADMIN, "FM-AA-INT-19", formDocx({ header: { code: "FM-AA-INT-19", rev: "4" }, body: FM19_V2 }), { version: "1.3", changeSummary: "A draft" });
  const pendingSeed = await versionRow("FM-AA-INT-20", "1.0");
  await approve("FM-AA-INT-17", "1.0");
  const otherForm = await versionRow("FM-AA-INT-17", "1.0");
  assert.equal(otherForm.status, "published");
  for (const [what, value] of [
    ["a draft", draft.id],
    ["another form's version, awaiting approval", pendingSeed.id],
    ["another form's version in force", otherForm.id],
    ["no such version", 99999999],
    ["not a number", "v1"],
    ["a negative number", -3],
  ]) {
    const answer = await writeWeek(monday(1), { template_version_id: value });
    assert.equal(answer.status, 400, `${what}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, "BAD_TEMPLATE_VERSION", what);
  }
  assert.equal(await pinOf(monday(1)), null, "nothing was written");
  // The database holds the same rule for any other way in.
  await assert.rejects(
    pool.query(`INSERT INTO journals (student_id, week_start, activities, learnings, template_version_id) VALUES ('T7-STU-1', $1, 'x', 'y', $2)`, [monday(1), draft.id]),
    (e) => e.code === "23514"
  );
  // The feedback form (FM-20) checks it too: v1.0 awaits approval.
  const feedback = await call("PUT", "/api/students/T7-STU-1/feedback-form", { ratings: {}, template_version_id: pendingSeed.id });
  assert.equal(feedback.status, 400, JSON.stringify(feedback.body));
  assert.equal((await call("PUT", "/api/students/T7-STU-1/feedback-form", { ratings: {} })).status, 200, "none named: the server decides");
  assert.equal(
    (await pool.query(`SELECT template_version_id FROM student_feedback_forms WHERE student_id = 'T7-STU-1'`)).rows[0].template_version_id,
    null,
    "FM-20 has no version in force"
  );
});

test("every submission table is pinned by the database: a day's report, a document by its form, a hard copy by its record", async () => {
  const v3 = await versionRow("FM-AA-INT-19", "1.2");
  const day = (await pool.query(`INSERT INTO daily_reports (student_id, report_date) VALUES ('T7-STU-1', CURRENT_DATE - 3) RETURNING template_version_id`)).rows[0];
  assert.equal(day.template_version_id, v3.id);
  await approve("FM-AA-INT-03", "1.0");
  const consentForm = await versionRow("FM-AA-INT-03", "1.0");
  const consent = (
    await pool.query(
      `INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes) VALUES ('T7-STU-1', 'Consent', 'c.pdf', 'c.pdf', 'application/pdf', 10) RETURNING id, template_version_id`
    )
  ).rows[0];
  assert.equal(consent.template_version_id, consentForm.id, "Consent is FM-AA-INT-03");
  const medical = (
    await pool.query(
      `INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes) VALUES ('T7-STU-1', 'Medical examination', 'm.pdf', 'm.pdf', 'application/pdf', 10) RETURNING template_version_id`
    )
  ).rows[0];
  assert.equal(medical.template_version_id, null, "not a university form");
  const copy = (
    await pool.query(
      `INSERT INTO hard_copies (record_type, record_id, student_id, received_on, received_by_name, recorded_by, template_version_id)
       VALUES ('document', $1, 'T7-STU-1', CURRENT_DATE, 'Made Up Clerk', 'T7-ADM-1', $2) RETURNING template_version_id`,
      [consent.id, v3.id]
    )
  ).rows[0];
  assert.equal(copy.template_version_id, consentForm.id, "the paper copy is of its record's version, whatever was sent");
});

test("form_outputs logs version and sha256", async () => {
  const v3 = await versionRow("FM-AA-INT-19", "1.2");
  const made = await call("POST", "/api/templates/FM-AA-INT-19/versions/1.2/outputs", { format: "docx" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.output.version_id, v3.id);
  assert.equal(made.body.output.sha256, v3.sha256);
  const row = (await pool.query(`SELECT student_id, version_id, sha256, format FROM form_outputs WHERE id = $1`, [made.body.output.id])).rows[0];
  assert.deepEqual({ ...row, student_id: row.student_id.trim() }, { student_id: "T7-STU-1", version_id: v3.id, sha256: v3.sha256, format: "docx" });
  // A version that was in force (archived since) is logged too: an offline print from the cached copy.
  assert.equal((await call("POST", "/api/templates/FM-AA-INT-19/versions/1.0/outputs", { format: "pdf" })).status, 201);
  assert.equal((await call("POST", "/api/templates/FM-AA-INT-19/versions/1.2/outputs", { format: "exe" })).status, 400);
  assert.equal((await call("POST", "/api/templates/FM-AA-INT-19/versions/1.3/outputs", { format: "docx" })).status, 404, "a draft was never given to anyone");
  assert.equal((await call("POST", "/api/templates/FM-AA-INT-20/versions/1.0/outputs", { format: "docx" })).status, 404, "awaiting approval");
  assert.equal((await call("POST", "/api/templates/FM-AA-INT-19/versions/1.2/outputs", { format: "docx" }, null)).status, 401);
});

test("the publish block finds a real open report pinned to the version in force", async () => {
  const v3 = await versionRow("FM-AA-INT-19", "1.2");
  // A report sent back to the trainee is open: they will print it again on its version.
  await pool.query(`UPDATE journals SET status = 'Returned' WHERE student_id = 'T7-STU-1' AND week_start = $1`, [monday(2)]);
  assert.equal(await pinOf(monday(2)), v3.id);
  // v1.4 drops the supervisor's name, which v1.2 prints.
  const v4 = await newVersion("FM-AA-INT-19", "1.4", FM19_V2.slice(0, 3), "5");
  const block = await publishBlock(pool, await versionById(pool, v3.id), await versionById(pool, v4.id));
  assert.equal(block.blocked, true, JSON.stringify(block));
  assert.deepEqual(block.fields, ["supervisor.name"]);
  // And the day's report made above, which no submitted week covers yet.
  assert.deepEqual(block.openRows, { daily_reports: 1, journals: 1 });
  await assert.rejects(approve("FM-AA-INT-19", "1.4"), (e) => e instanceof TemplateError && e.code === "FIELDS_IN_USE");
});

// ---------------------------------------------------------------- fix round 1 (task-7-review-1.md)

test("an in-progress report started on v1 still fills from v1 online once v2 is in force: the app reads its pin and v1's details (I1)", async () => {
  const v1 = await versionRow("FM-AA-INT-19", "1.0");
  const v3 = await versionRow("FM-AA-INT-19", "1.2");
  // The trainee's reports say which version each was started on.
  const list = await call("GET", "/api/journals/student/T7-STU-1");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const week = (start) => list.body.journals.find((journal) => journal.week_start === start);
  assert.equal(week(monday(6)).template_version_id, v1.id, "started on v1.0");
  assert.equal(week(monday(2)).template_version_id, v3.id, "started on v1.2");
  assert.ok(Object.prototype.hasOwnProperty.call(week(monday(8)), "template_version_id"));
  assert.equal(week(monday(8)).template_version_id, null, "made before any version was in force: the app's own layout");

  // In force now: v1.2. The pinned v1.0's details, to fill, show and log with.
  assert.equal((await call("GET", "/api/templates/FM-AA-INT-19/published")).body.version.id, v3.id);
  const pinned = await call("GET", `/api/templates/FM-AA-INT-19/published?version=${v1.id}`);
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  assert.equal(pinned.body.version.id, v1.id);
  assert.equal(pinned.body.version.version, "1.0");
  assert.equal(pinned.body.version.sha256, v1.sha256);
  assert.equal(pinned.body.version.psu_revision, "Rev. 1");
  // Its file, as the trainee fills it.
  const file = await fetch(`${base}/api/templates/FM-AA-INT-19/versions/1.0/file`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(file.status, 200);
  assert.equal(createHash("sha256").update(Buffer.from(await file.arrayBuffer())).digest("hex"), v1.sha256);
  // And what was printed is logged as v1.0, not as the version in force.
  const made = await call("POST", "/api/templates/FM-AA-INT-19/versions/1.0/outputs", { format: "docx", id: randomUUID() });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.output.version_id, v1.id);
  assert.equal(made.body.output.sha256, v1.sha256);

  // Never a version that was not in force, or another form's: none (the app's own layout).
  const draft = await versionRow("FM-AA-INT-19", "1.3");
  const otherForm = await versionRow("FM-AA-INT-17", "1.0");
  for (const id of [draft.id, otherForm.id, 99999999]) {
    const answer = await call("GET", `/api/templates/FM-AA-INT-19/published?version=${id}`);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.version, null, `version ${id}`);
  }
  const junk = await call("GET", "/api/templates/FM-AA-INT-19/published?version=abc");
  assert.equal(junk.status, 400);
  assert.equal(junk.body.code, "BAD_TEMPLATE_VERSION");
});

test("the feedback form's read and save give its pin (I1)", async () => {
  const none = await call("GET", "/api/students/T7-STU-1/feedback-form");
  assert.equal(none.status, 200);
  assert.ok(Object.prototype.hasOwnProperty.call(none.body.form, "template_version_id"));
  assert.equal(none.body.form.template_version_id, null, "made while FM-20 had no version in force");
  // A form started once FM-20 v1.0 is in force is pinned to it, and the app is told so.
  await approve("FM-AA-INT-20", "1.0");
  const v1 = await versionRow("FM-AA-INT-20", "1.0");
  await pool.query(`DELETE FROM student_feedback_forms WHERE student_id = 'T7-STU-1'`);
  const saved = await call("PUT", "/api/students/T7-STU-1/feedback-form", { ratings: {} });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.form.template_version_id, v1.id);
  assert.equal((await call("GET", "/api/students/T7-STU-1/feedback-form")).body.form.template_version_id, v1.id);
});

test("the other submission tables are pinned to their own forms: a final evaluation, an overtime request, a site visit, a final evaluation's hard copy (M7)", async () => {
  for (const code of ["FM-AA-INT-13", "FM-AA-INT-16", "FM-AA-INT-18"]) await approve(code, "1.0");
  const fm13 = await versionRow("FM-AA-INT-13", "1.0");
  const fm16 = await versionRow("FM-AA-INT-16", "1.0");
  const fm18 = await versionRow("FM-AA-INT-18", "1.0");
  const evaluation = (
    await pool.query(
      `INSERT INTO final_evaluations (student_id, form_id, form_snapshot, supervisor_id, supervisor_name, ratings, average, remarks)
       VALUES ('T7-STU-1', 1, '{}', 'T7-SUP', 'Made Up Supervisor', '{}', 4, 'Good work.') RETURNING id, template_version_id`
    )
  ).rows[0];
  assert.equal(evaluation.template_version_id, fm13.id, "a final evaluation is FM-AA-INT-13");
  const overtime = (
    await pool.query(
      `INSERT INTO overtime_requests (student_id, work_date, planned_start, planned_end, reason)
       VALUES ('T7-STU-1', CURRENT_DATE, '17:00', '19:00', 'The stock count runs late.') RETURNING template_version_id`
    )
  ).rows[0];
  assert.equal(overtime.template_version_id, fm18.id, "an overtime request is FM-AA-INT-18");
  const company = (await pool.query(`INSERT INTO companies (name) VALUES ('Made Up Company Seven') RETURNING id`)).rows[0].id;
  const visit = (
    await pool.query(
      `INSERT INTO site_visits (company_id, visit_date, visited_by, visited_by_name, findings)
       VALUES ($1, CURRENT_DATE, 'T7-COORD', 'Made Up Coordinator', 'The trainee is at work.') RETURNING template_version_id`,
      [company]
    )
  ).rows[0];
  assert.equal(visit.template_version_id, fm16.id, "a site visit is FM-AA-INT-16");
  const copy = (
    await pool.query(
      `INSERT INTO hard_copies (record_type, record_id, student_id, received_on, received_by_name, recorded_by)
       VALUES ('final_evaluation', $1, 'T7-STU-1', CURRENT_DATE, 'Made Up Clerk', 'T7-ADM-1') RETURNING template_version_id`,
      [evaluation.id]
    )
  ).rows[0];
  assert.equal(copy.template_version_id, fm13.id, "the paper copy of a final evaluation is of its version");
});

test("the app may name only the version in force or one superseded in the last 30 days; never older, never purged (M1)", async () => {
  const v1 = await versionRow("FM-AA-INT-19", "1.0");
  const v2 = await versionRow("FM-AA-INT-19", "1.1");
  const v3 = await versionRow("FM-AA-INT-19", "1.2");
  assert.equal(v2.status, "archived");
  // Superseded today: an offline draft started on it is accepted.
  assert.equal((await writeWeek(monday(10), { template_version_id: v2.id })).status, 201);
  assert.equal(await pinOf(monday(10)), v2.id);
  // Superseded 31 days ago: too old to have been started on.
  await pool.query(`UPDATE form_template_versions SET archived_at = NOW() - interval '31 days' WHERE id = $1`, [v2.id]);
  const old = await writeWeek(monday(11), { template_version_id: v2.id });
  assert.equal(old.status, 400, JSON.stringify(old.body));
  assert.equal(old.body.code, "BAD_TEMPLATE_VERSION");
  await assert.rejects(
    pool.query(`INSERT INTO journals (student_id, week_start, activities, learnings, template_version_id) VALUES ('T7-STU-1', $1, 'x', 'y', $2)`, [monday(11), v2.id]),
    (e) => e.code === "23514"
  );
  // Purged: its file is gone, so never named, and never filled from.
  await pool.query(`UPDATE form_template_versions SET status = 'purged', purged_at = NOW() WHERE id = $1`, [v1.id]);
  const purged = await writeWeek(monday(11), { template_version_id: v1.id });
  assert.equal(purged.status, 400, JSON.stringify(purged.body));
  assert.equal(purged.body.code, "BAD_TEMPLATE_VERSION");
  assert.equal((await call("GET", `/api/templates/FM-AA-INT-19/published?version=${v1.id}`)).body.version, null);
  assert.equal(await pinOf(monday(11)), null, "nothing was written");
  // The version in force is always fine.
  assert.equal((await writeWeek(monday(11), { template_version_id: v3.id })).status, 201);
  assert.equal(await pinOf(monday(11)), v3.id);
});

test("an output log sent again is recorded once (the app's own id), and a trainee's logs are capped per minute (M3)", async () => {
  const id = randomUUID();
  const first = await call("POST", "/api/templates/FM-AA-INT-19/versions/1.2/outputs", { format: "docx", id });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const again = await call("POST", "/api/templates/FM-AA-INT-19/versions/1.2/outputs", { format: "docx", id });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.output.id, first.body.output.id);
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM form_outputs WHERE client_id = $1`, [id])).rows[0].n, 1);
  assert.equal((await call("POST", "/api/templates/FM-AA-INT-19/versions/1.2/outputs", { format: "docx", id: "not-an-id" })).status, 400);
  // A script cannot add rows without bound: past the cap, 429 (the app keeps those and sends them later).
  const answers = [];
  for (let i = 0; i < 65; i += 1) answers.push((await call("POST", "/api/templates/FM-AA-INT-19/versions/1.2/outputs", { format: "docx", id: randomUUID() })).status);
  assert.ok(answers.includes(429), `no 429 in ${answers.join(",")}`);
});

test("the end-to-end setup script refuses any database but this machine's, and any server (I2)", () => {
  const script = path.join(backendDir, "..", "e2e", "tests", "support", "publish-form.cjs");
  const tsx = require.resolve("tsx/cli");
  const clean = { ...process.env };
  for (const name of Object.keys(clean)) if (name.startsWith("RAILWAY_ENVIRONMENT") || name === "NODE_ENV") delete clean[name];
  const local = "postgresql://postgres@localhost:5434/internet_ojt";
  for (const [what, env] of [
    ["a remote host", { ...clean, DATABASE_PUBLIC_URL: "postgresql://u:p@db.example.invalid:5432/railway" }],
    ["NODE_ENV=production", { ...clean, DATABASE_PUBLIC_URL: local, NODE_ENV: "production" }],
    ["RAILWAY_ENVIRONMENT", { ...clean, DATABASE_PUBLIC_URL: local, RAILWAY_ENVIRONMENT: "production" }],
    ["RAILWAY_ENVIRONMENT_NAME", { ...clean, DATABASE_PUBLIC_URL: local, RAILWAY_ENVIRONMENT_NAME: "staging" }],
    ["no database named", { ...clean, DATABASE_PUBLIC_URL: "" }],
  ]) {
    const run = spawnSync(process.execPath, [tsx, script, "FM-AA-INT-17"], { env, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(run.status, 0, `${what}: ${run.stdout}`);
    assert.match(run.stderr, /only against a database on this machine/i, what);
  }
});

test("the setup script reads the connection's final host: a host= or hostaddr= in the query, or PGHOST, that is not this machine is refused (T7 N5)", () => {
  const script = path.join(backendDir, "..", "e2e", "tests", "support", "publish-form.cjs");
  const tsx = require.resolve("tsx/cli");
  const clean = { ...process.env };
  for (const name of Object.keys(clean)) if (name.startsWith("RAILWAY_ENVIRONMENT") || name === "NODE_ENV" || name.startsWith("PG")) delete clean[name];
  for (const [what, env] of [
    ["host= in the query", { ...clean, DATABASE_PUBLIC_URL: "postgresql://postgres@localhost:5434/internet_ojt?host=db.example.invalid" }],
    ["hostaddr= in the query", { ...clean, DATABASE_PUBLIC_URL: "postgresql://postgres@localhost:5434/internet_ojt?hostaddr=203.0.113.7" }],
    ["two hosts", { ...clean, DATABASE_PUBLIC_URL: "postgresql://postgres@localhost,db.example.invalid:5434/internet_ojt" }],
    ["no host, PGHOST elsewhere", { ...clean, DATABASE_PUBLIC_URL: "postgresql:///internet_ojt", PGHOST: "db.example.invalid" }],
  ]) {
    const run = spawnSync(process.execPath, [tsx, script, "FM-AA-INT-17"], { env, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(run.status, 0, `${what}: ${run.stdout}`);
    assert.match(run.stderr, /only against a database on this machine/i, what);
  }
});

test("the 30-day rule is one database function, used by the trigger and by the app's check alike: day 29 accepted, day 31 refused (T7 N2)", async () => {
  // One rule in one place: the trigger and clientPin both call it, so they cannot drift.
  const fn = (await pool.query(`SELECT to_regprocedure('form_template_version_pinnable(integer, text)') IS NOT NULL AS ok`)).rows[0];
  assert.equal(fn.ok, true, "form_template_version_pinnable(integer, text) exists");
  const trigger = (await pool.query(`SELECT pg_get_functiondef('form_template_pin()'::regprocedure) AS src`)).rows[0].src;
  assert.match(trigger, /form_template_version_pinnable\(/, "the trigger uses it");
  const source = require("node:fs").readFileSync(path.join(backendDir, "src", "templates", "pinning.ts"), "utf8");
  assert.match(source, /form_template_version_pinnable\(/, "clientPin uses it");
  assert.doesNotMatch(source, /archived_at >= NOW\(\)/, "clientPin holds no copy of the rule");

  const v2 = await versionRow("FM-AA-INT-19", "1.1");
  assert.equal(v2.status, "archived");
  const insertDirect = (week) =>
    pool.query(`INSERT INTO journals (student_id, week_start, activities, learnings, template_version_id) VALUES ('T7-STU-1', $1, 'x', 'y', $2)`, [week, v2.id]);
  // Superseded 29 days ago: the route and the trigger both accept it.
  await pool.query(`UPDATE form_template_versions SET archived_at = NOW() - interval '29 days' WHERE id = $1`, [v2.id]);
  assert.equal((await writeWeek(monday(12), { template_version_id: v2.id })).status, 201);
  assert.equal(await pinOf(monday(12)), v2.id);
  await insertDirect(monday(13));
  assert.equal(await pinOf(monday(13)), v2.id);
  // 31 days ago: both refuse it.
  await pool.query(`UPDATE form_template_versions SET archived_at = NOW() - interval '31 days' WHERE id = $1`, [v2.id]);
  const late = await writeWeek(monday(14), { template_version_id: v2.id });
  assert.equal(late.status, 400, JSON.stringify(late.body));
  assert.equal(late.body.code, "BAD_TEMPLATE_VERSION");
  await assert.rejects(insertDirect(monday(15)), (e) => e.code === "23514");
});
