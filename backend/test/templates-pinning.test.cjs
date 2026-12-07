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
const PORT = 5900 + (process.pid % 90);
const base = `http://127.0.0.1:${PORT}`;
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
  server = spawn(process.execPath, [require.resolve("tsx/cli"), path.join(backendDir, "src", "server.ts")], {
    cwd: backendDir,
    env: { ...process.env, DATABASE_PUBLIC_URL: ownUrl.toString(), PORT: String(PORT), API_BASE_URL: base },
    stdio: "ignore",
  });
  for (let i = 0; i < 90; i += 1) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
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
