// Form template notifications and acknowledgements (Plan A, Task 6; design A §8, §9).
//
// Like templates-lifecycle.test.cjs, this file keeps its templates, Director,
// administrators and faculty in a database of its own (migrated fresh, dropped at
// the end) and runs the real route handlers (routes/templates.ts) in a small app of
// its own. Two campuses: Lingayen (LN) and Alaminos (AC), with coordinators and
// instructors on each, so "exactly the faculty in scope" is something a wrong query
// can fail. The job (templates/notify.ts sendTemplateNotices) is called directly
// with a recorder in place of server.ts createNotification and the mailer.
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { after, before, test } = require("node:test");
const express = require("express");
const { Client, Pool } = require("pg");
const { formDocx, p } = require("./fixtures/templates/build-field-fixtures.cjs");

require("tsx/cjs");
const { resolveScope, withScope } = require("../src/auth/scope.ts");
const { registerTemplateRoutes } = require("../src/routes/templates.ts");
const { publishDue } = require("../src/templates/lifecycle.ts");
const { sendTemplateNotices, facultyAudience } = require("../src/templates/notify.ts");
const { JOB_NAMES } = require("../src/jobs/registry.ts");
const { permissionFor, can } = require("../src/auth/permissions.ts");

const backendDir = path.join(__dirname, "..");

const OWN_DB = `internet_ojt_t6_${process.pid}`;
const adminUrl = new URL(process.env.DATABASE_PUBLIC_URL);
adminUrl.pathname = "/postgres";
const ownUrl = new URL(process.env.DATABASE_PUBLIC_URL);
ownUrl.pathname = `/${OWN_DB}`;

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
let base;
const campus = {};

const ACCOUNT = {
  coordinator: ["SELECT is_active FROM coordinators WHERE coordinator_id = $1", "faculty"],
  instructor: ["SELECT is_active FROM coordinators WHERE coordinator_id = $1", "faculty"],
  director: ["SELECT is_active FROM directors WHERE director_id = $1", "director"],
  admin: ["SELECT is_active FROM system_admins WHERE admin_id = $1", "admin"],
};

/** server.ts requireRole, in short: x-test-as "role|id". */
const gate = (roles) => {
  const allowed = [].concat(roles);
  return async (req, res, next) => {
    try {
      const [role, id] = String(req.get("x-test-as") || "").split("|");
      if (!allowed.includes(role)) return res.status(403).json({ message: `${allowed.join(" or ")} access only.` });
      const [sql, accountKind] = ACCOUNT[role];
      const found = await pool.query(sql, [id]);
      if (!found.rows[0]?.is_active) return res.status(403).json({ message: "This account is unavailable." });
      const tokenRole = role === "instructor" ? "coordinator" : role;
      req.auth = { role: tokenRole, id, activeRole: role, accountKind };
      const scope = await resolveScope(pool, req.auth);
      return withScope(scope, () => next());
    } catch (error) {
      return next(error);
    }
  };
};

/*
| The faculty:
|   T6-CO-LN    coordinator, campus LN                       in scope of an LN form
|   T6-CO-AC    coordinator, campus AC                       not
|   T6-CO-SYS   coordinator, system grant                    in scope of every form
|   T6-IN-LN    instructor (program grant in LN), teaches an LN section this term
|   T6-IN-AC    instructor (program grant in AC), teaches an AC section
|   T6-BOTH     coordinator AND instructor on LN             told once, not twice
|   T6-CO-OFF   coordinator on LN, account deactivated       not
|   T6-CO-REV   coordinator on LN, grant revoked             not
*/
const IN_SCOPE_LN = ["T6-BOTH", "T6-CO-LN", "T6-CO-SYS", "T6-IN-LN"];
const EVERY_FACULTY = ["T6-BOTH", "T6-CO-AC", "T6-CO-LN", "T6-CO-SYS", "T6-IN-AC", "T6-IN-LN"];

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
  pool = new Pool({ connectionString: ownUrl.toString(), max: 10 });
  for (const code of ["LN", "AC"]) campus[code] = (await pool.query(`SELECT id FROM campuses WHERE code = $1`, [code])).rows[0].id;
  await pool.query(
    `INSERT INTO directors (director_id, email, password, name, is_active, must_change_password) VALUES ('T6-DIR', 't6-dir@x.test', 'x', 'Made Up Director', TRUE, FALSE);
     INSERT INTO system_admins (admin_id, email, password, name, must_change_password) VALUES ('T6-ADM-1', 't6-adm1@x.test', 'x', 'Made Up Admin One', FALSE);`
  );
  const faculty = ["T6-CO-LN", "T6-CO-AC", "T6-CO-SYS", "T6-IN-LN", "T6-IN-AC", "T6-BOTH", "T6-CO-OFF", "T6-CO-REV"];
  for (const id of faculty) {
    await pool.query(`INSERT INTO coordinators (coordinator_id, email, password, name) VALUES ($1, $2, 'x', $3)`, [id, `${id.toLowerCase()}@x.test`, `Made Up ${id}`]);
  }
  await pool.query(`UPDATE coordinators SET is_active = FALSE WHERE coordinator_id = 'T6-CO-OFF'`);
  const term = (await pool.query(`INSERT INTO terms (name, start_date, end_date) VALUES ('T6 open term', CURRENT_DATE - 30, CURRENT_DATE + 90) RETURNING id`)).rows[0].id;
  const sections = {};
  for (const code of ["LN", "AC"]) {
    const college = (await pool.query(`INSERT INTO colleges (name, campus_id) VALUES ($1, $2) RETURNING id`, [`T6 College ${code}`, campus[code]])).rows[0].id;
    const program = (await pool.query(`INSERT INTO programs (college_id, name, short_code) VALUES ($1, $2, $3) RETURNING id`, [college, `T6 Program ${code}`, `T6${code}`])).rows[0].id;
    const block = (await pool.query(`INSERT INTO blocks (program_id, year_level, section, term_id) VALUES ($1, 4, 'A', $2) RETURNING id`, [program, term])).rows[0].id;
    sections[code] = { program, block };
  }
  const grant = (id, role, kind, scopeId) =>
    pool.query(`INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, reason) VALUES ('faculty', $1, $2, $3, $4, 'Task 6 test')`, [id, role, kind, scopeId]);
  await grant("T6-CO-LN", "coordinator", "campus", campus.LN);
  await grant("T6-CO-AC", "coordinator", "campus", campus.AC);
  await grant("T6-CO-SYS", "coordinator", "system", null);
  await grant("T6-IN-LN", "instructor", "program", sections.LN.program);
  await grant("T6-IN-AC", "instructor", "program", sections.AC.program);
  await grant("T6-BOTH", "coordinator", "campus", campus.LN);
  await grant("T6-BOTH", "instructor", "program", sections.LN.program);
  await grant("T6-CO-OFF", "coordinator", "campus", campus.LN);
  await grant("T6-CO-REV", "coordinator", "campus", campus.LN);
  await pool.query(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'test' WHERE account_id = 'T6-CO-REV'`);
  for (const [id, code] of [["T6-IN-LN", "LN"], ["T6-IN-AC", "AC"], ["T6-BOTH", "LN"]]) {
    await pool.query(`INSERT INTO instructor_sections (account_id, block_id, term_id) VALUES ($1, $2, $3)`, [id, sections[code].block, term]);
  }

  const app = express();
  app.use(express.json());
  registerTemplateRoutes(app, { pool, requireRole: gate });
  app.use((error, _req, res, _next) => res.status(error.status && error.expose ? error.status : 500).json({ message: error.message }));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  if (pool) await pool.end();
  await onAdmin(`DROP DATABASE IF EXISTS "${OWN_DB}" WITH (FORCE)`);
});

// ---------------------------------------------------------------- helpers

const DIRECTOR = "director|T6-DIR";
const ADMIN = "admin|T6-ADM-1";
const REASON = "Checked against the PSU original.";

async function call(as, method, route, body) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { "x-test-as": as, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = response.headers.get("content-type") || "";
  const payload = type.includes("json") ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, body: payload };
}

async function upload(code, bytes, version, summary = "Task 6 test upload") {
  const form = new FormData();
  form.append("file", new Blob([bytes]), "form.docx");
  form.append("change_summary", summary);
  form.append("version", version);
  const response = await fetch(`${base}/api/templates/${code}/versions`, { method: "POST", headers: { "x-test-as": ADMIN }, body: form });
  return { status: response.status, body: await response.json() };
}

let codes = 0;
async function newTemplate(campusCode) {
  codes += 1;
  const code = `A-FX-T6-${codes}`;
  await pool.query(`INSERT INTO form_templates (code, title, audience, campus_id) VALUES ($1, 'Task 6 test form', '{student}', $2)`, [
    code,
    campusCode ? campus[campusCode] : null,
  ]);
  return code;
}

const formV = (n) => formDocx({ body: [p("Name of Trainee: ", "{{student.name}}"), p(`Revision ${n} `, "{{input.date}}")] });
const formWithCompany = () =>
  formDocx({ body: [p("Name of Trainee: ", "{{student.name}}"), p("Company: ", "{{company.name}}"), p("Revision 2 ", "{{input.date}}")] });

async function submitAndApprove(code, version, extra = {}) {
  assert.equal((await call(ADMIN, "POST", `/api/templates/${code}/versions/${version}/submit`, {})).status, 200);
  const approved = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/${version}/approve`, { confirm_text: `PUBLISH ${code} v${version}`, reason: REASON, ...extra });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return approved.body.version;
}

/** A template of `campusCode` (null: every campus) whose v1.0 is published. */
async function publishedTemplate(campusCode, summary = "First version of the form") {
  const code = await newTemplate(campusCode);
  assert.equal((await upload(code, formV(0), "1.0", summary)).status, 201);
  await submitAndApprove(code, "1.0");
  return code;
}

const versionId = async (code, version) =>
  (await pool.query(`SELECT v.id FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = $1 AND v.version = $2`, [code, version])).rows[0].id;

/** The moment a Manila date and time names. */
const manila = (day, time) => new Date(`${day}T${time}:00+08:00`);

/**
 * The job, with a recorder for the in-app notification and the email. A named day
 * (`today`) runs at 10:00 Manila that day unless `now` says otherwise.
 */
async function runJob(options = {}) {
  const told = [];
  const emailed = [];
  if (options.today && !options.now) options = { ...options, now: manila(options.today, "10:00") };
  const result = await sendTemplateNotices(pool, {
    tell: async (to, note) => {
      told.push({ to, note });
    },
    email: async (to, subject, text) => {
      emailed.push({ to, subject, text });
      return true;
    },
    ...options,
  });
  return { result, told, emailed };
}

/** The Manila date `days` after the version went into force. */
async function dayAfterPublish(code, version, days) {
  return (
    await pool.query(
      `SELECT to_char((v.published_at AT TIME ZONE 'Asia/Manila')::date + $3::int, 'YYYY-MM-DD') AS day
       FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id WHERE t.code = $1 AND v.version = $2`,
      [code, version, days]
    )
  ).rows[0].day;
}

const toldIds = (told, code) => told.filter((t) => t.note.message.includes(code)).map((t) => t.to.id).sort();

// ---------------------------------------------------------------- who is told

test("publish notifies exactly the in-scope coordinators and instructors", async () => {
  const code = await publishedTemplate("LN", "Moved the signature block to page 2");
  // Before the job runs, the publish itself wrote down who is to be told.
  const planned = (
    await pool.query(`SELECT account_id FROM template_notices WHERE version_id = $1 AND stage = 'published' ORDER BY account_id`, [await versionId(code, "1.0")])
  ).rows.map((r) => r.account_id);
  assert.deepEqual(planned, IN_SCOPE_LN);

  const { told, emailed } = await runJob();
  assert.deepEqual(toldIds(told, code), IN_SCOPE_LN, "LN coordinators, the system coordinator and LN instructors; never AC, inactive or revoked");
  for (const t of told.filter((x) => x.note.message.includes(code))) {
    assert.equal(t.to.role, "coordinator");
    assert.match(t.note.title, new RegExp(code));
    assert.match(t.note.message, /Moved the signature block to page 2/, "the change summary");
    assert.match(t.note.message, /v1\.0/);
    assert.match(t.note.message, /\d{4}-\d{2}-\d{2}/, "the effective date");
    assert.match(t.note.message, /field/i, "the field counts");
    assert.ok(t.note.link && t.note.link.startsWith("/"), "a link into the app");
    assert.equal(t.note.type, "template_published");
  }
  assert.deepEqual(emailed.filter((e) => e.text.includes(code)).map((e) => e.to.id).sort(), IN_SCOPE_LN, "and by email where it is set up");

  // The job again (a retry, or the other replica): nobody is told twice.
  const again = await runJob();
  assert.deepEqual(toldIds(again.told, code), []);

  // A form for every campus: every active faculty member with a live grant.
  const all = await publishedTemplate(null);
  assert.deepEqual(toldIds((await runJob()).told, all), EVERY_FACULTY);
  assert.deepEqual((await facultyAudience(pool, campus.AC)).map((a) => a.id).sort(), ["T6-CO-AC", "T6-CO-SYS", "T6-IN-AC"]);
});

test("every publish path tells: a scheduled publish and a rollback", async () => {
  const code = await publishedTemplate("AC");
  await runJob();
  assert.equal((await upload(code, formWithCompany(), "1.1", "Added the company name")).status, 201);
  const later = new Date(Date.now() + 3600e3).toISOString();
  await submitAndApprove(code, "1.1", { effective_at: later });
  assert.deepEqual(toldIds((await runJob()).told, code), [], "not before it is in force");
  await pool.query(`UPDATE form_template_versions SET effective_at = NOW() - interval '1 second' WHERE id = $1`, [await versionId(code, "1.1")]);
  assert.ok((await publishDue(pool)).published.includes(await versionId(code, "1.1")));
  const scheduled = await runJob();
  assert.deepEqual(toldIds(scheduled.told, code), ["T6-CO-AC", "T6-CO-SYS", "T6-IN-AC"]);
  assert.match(scheduled.told.find((t) => t.note.message.includes(code)).note.message, /1 field added/, "the diff counts against the version it replaced");

  const rolled = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, {
    confirm_text: `ROLLBACK ${code} v1.0`,
    reason: "The company line confused trainees.",
  });
  assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
  const back = await runJob();
  assert.deepEqual(toldIds(back.told, code), ["T6-CO-AC", "T6-CO-SYS", "T6-IN-AC"], "a rollback is a new version in force: told again");
  assert.match(back.told.find((t) => t.note.message.includes(code)).note.message, /1 field removed/);
});

test("a notice not yet sent when a newer version goes out is dropped, not sent late", async () => {
  const code = await publishedTemplate("AC");
  assert.equal((await upload(code, formWithCompany(), "1.1")).status, 201);
  await submitAndApprove(code, "1.1");
  const { told, result } = await runJob();
  assert.ok(!told.some((t) => t.note.message.includes(`${code} v1.0`)), "v1.0 is no longer in force");
  assert.deepEqual(toldIds(told, code), ["T6-CO-AC", "T6-CO-SYS", "T6-IN-AC"], "only v1.1, once each");
  assert.ok(result.cancelled >= 3, JSON.stringify(result));
});

// ---------------------------------------------------------------- acknowledgements

test("acknowledge records once", async () => {
  const code = await publishedTemplate("LN");
  await runJob();
  const mine = await call("coordinator|T6-CO-LN", "GET", `/api/templates/notices`);
  assert.equal(mine.status, 200);
  assert.ok(mine.body.notices.some((n) => n.code === code && n.version === "1.0" && n.change_summary), JSON.stringify(mine.body));

  const first = await call("coordinator|T6-CO-LN", "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {});
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.ok(first.body.acknowledged_at);
  assert.equal(first.body.already, false);
  const second = await call("coordinator|T6-CO-LN", "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {});
  assert.equal(second.status, 200);
  assert.equal(second.body.already, true);
  assert.equal(second.body.acknowledged_at, first.body.acknowledged_at, "the first time stands");
  const id = await versionId(code, "1.0");
  const rows = (await pool.query(`SELECT account_kind, account_id FROM template_acknowledgements WHERE version_id = $1`, [id])).rows;
  assert.deepEqual(rows, [{ account_kind: "faculty", account_id: "T6-CO-LN" }]);
  const audits = (await pool.query(`SELECT actor_role, actor_id, details FROM audit_log WHERE action = 'template.acknowledge' AND entity_id = $1`, [String(id)])).rows;
  assert.equal(audits.length, 1, "audited once");
  assert.equal(audits[0].actor_id, "T6-CO-LN");
  assert.deepEqual((await call("coordinator|T6-CO-LN", "GET", `/api/templates/notices`)).body.notices.filter((n) => n.code === code), [], "gone from the notice");

  // An instructor acknowledges for themself too; someone outside the campus cannot.
  assert.equal((await call("instructor|T6-IN-LN", "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {})).status, 201);
  assert.equal((await call("coordinator|T6-CO-AC", "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {})).status, 404);
  assert.equal((await call(ADMIN, "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {})).status, 403);
  assert.equal((await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {})).status, 403);
  // Only the version in force is acknowledged.
  assert.equal((await upload(code, formWithCompany(), "1.1")).status, 201);
  assert.equal((await call("coordinator|T6-CO-SYS", "POST", `/api/templates/${code}/versions/1.1/acknowledge`, {})).status, 409, "a draft");
});

test("admin sees who has not acknowledged", async () => {
  const code = await publishedTemplate("LN");
  await runJob();
  assert.equal((await call("coordinator|T6-CO-LN", "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {})).status, 201);
  const list = await call(ADMIN, "GET", `/api/templates/${code}/versions/1.0/acknowledgements`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.told, 4);
  assert.equal(list.body.acknowledged, 1);
  assert.deepEqual(list.body.waiting.map((w) => w.account_id).sort(), ["T6-BOTH", "T6-CO-SYS", "T6-IN-LN"]);
  assert.deepEqual(list.body.done.map((d) => d.account_id), ["T6-CO-LN"]);
  assert.ok(list.body.waiting.every((w) => w.name && w.told_at), JSON.stringify(list.body.waiting[0]));
  assert.equal((await call(DIRECTOR, "GET", `/api/templates/${code}/versions/1.0/acknowledgements`)).status, 200);
  assert.equal((await call("coordinator|T6-CO-LN", "GET", `/api/templates/${code}/versions/1.0/acknowledgements`)).status, 403);
});

// ---------------------------------------------------------------- reminders

test("reminders go only to non-acknowledgers", async () => {
  const code = await publishedTemplate("LN");
  await runJob();
  assert.equal((await call("coordinator|T6-CO-LN", "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {})).status, 201);

  assert.deepEqual(toldIds((await runJob({ today: await dayAfterPublish(code, "1.0", 2) })).told, code), [], "nothing on day 2");
  const day3 = await runJob({ today: await dayAfterPublish(code, "1.0", 3) });
  assert.deepEqual(toldIds(day3.told, code), ["T6-BOTH", "T6-CO-SYS", "T6-IN-LN"], "day 3: those who have not acknowledged");
  assert.ok(day3.told.filter((t) => t.note.message.includes(code)).every((t) => /reminder/i.test(t.note.title)));
  assert.deepEqual(toldIds((await runJob({ today: await dayAfterPublish(code, "1.0", 4) })).told, code), [], "once, not every day");

  // Day 7: one more acknowledged meanwhile, one lost the grant (no longer in scope).
  assert.equal((await call("coordinator|T6-BOTH", "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {})).status, 201);
  await pool.query(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'test' WHERE account_id = 'T6-CO-SYS'`);
  try {
    const day7 = await runJob({ today: await dayAfterPublish(code, "1.0", 7) });
    assert.deepEqual(toldIds(day7.told, code), ["T6-IN-LN"]);
    assert.deepEqual(toldIds((await runJob({ today: await dayAfterPublish(code, "1.0", 9) })).told, code), [], "no reminder after day 7");
  } finally {
    await pool.query(`UPDATE role_grants SET revoked_at = NULL, revoked_by = NULL WHERE account_id = 'T6-CO-SYS'`);
  }
});

test("no reminder once a newer version is in force", async () => {
  const code = await publishedTemplate("AC");
  await runJob();
  const day3 = await dayAfterPublish(code, "1.0", 3);
  assert.equal((await upload(code, formWithCompany(), "1.1")).status, 201);
  await submitAndApprove(code, "1.1");
  const { told } = await runJob({ today: day3 });
  // v1.1 went out the same day, so its own reminders are due too; v1.0's never are.
  assert.ok(!told.some((t) => t.note.title.includes(`${code} v1.0`)), JSON.stringify(told.map((t) => t.note.title)));
  assert.ok(told.some((t) => t.note.title.includes(`${code} v1.1`)), "the version in force is reminded");
});

test("a rollback is told to those who read the restored version before, and they acknowledge it again", async () => {
  const code = await publishedTemplate("AC");
  await runJob();
  const ack = (as) => call(as, "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {});
  assert.equal((await ack("coordinator|T6-CO-AC")).status, 201, "read v1.0 the first time");
  assert.equal((await upload(code, formWithCompany(), "1.1", "Added the company name")).status, 201);
  await submitAndApprove(code, "1.1");
  assert.deepEqual(toldIds((await runJob()).told, code), ["T6-CO-AC", "T6-CO-SYS", "T6-IN-AC"]);

  const rolled = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, {
    confirm_text: `ROLLBACK ${code} v1.0`,
    reason: "The company line confused trainees.",
  });
  assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
  const back = await runJob();
  assert.deepEqual(toldIds(back.told, code), ["T6-CO-AC", "T6-CO-SYS", "T6-IN-AC"], "told, also the one who had read v1.0 before it was withdrawn");
  const mine = await call("coordinator|T6-CO-AC", "GET", `/api/templates/notices`);
  assert.ok(mine.body.notices.some((n) => n.code === code && n.version === "1.0"), "the banner asks again");

  const again = await ack("coordinator|T6-CO-AC");
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.already, false, "a new acknowledgement for the new time in force");
  assert.equal((await ack("coordinator|T6-CO-AC")).body.already, true, "and once only");
  const rows = (await pool.query(`SELECT account_id FROM template_acknowledgements WHERE version_id = $1 ORDER BY acknowledged_at`, [await versionId(code, "1.0")])).rows;
  assert.deepEqual(rows.map((r) => r.account_id), ["T6-CO-AC", "T6-CO-AC"], "both kept");
  assert.deepEqual((await call("coordinator|T6-CO-AC", "GET", `/api/templates/notices`)).body.notices.filter((n) => n.code === code), []);

  // The admin's list counts acknowledgements of the time in force now.
  const list = await call(ADMIN, "GET", `/api/templates/${code}/versions/1.0/acknowledgements`);
  assert.deepEqual(list.body.done.map((d) => d.account_id), ["T6-CO-AC"]);
  assert.deepEqual(list.body.waiting.map((w) => w.account_id).sort(), ["T6-CO-SYS", "T6-IN-AC"]);

  // Reminders after the rollback: the same rule, so only those who have not read it since.
  const day3 = await runJob({ today: await dayAfterPublish(code, "1.0", 3) });
  assert.deepEqual(toldIds(day3.told, code), ["T6-CO-SYS", "T6-IN-AC"]);
});

test("a rollback reminds someone who read the restored version only before it was withdrawn", async () => {
  const code = await publishedTemplate("AC");
  await runJob();
  assert.equal((await call("coordinator|T6-CO-AC", "POST", `/api/templates/${code}/versions/1.0/acknowledge`, {})).status, 201);
  assert.equal((await upload(code, formWithCompany(), "1.1")).status, 201);
  await submitAndApprove(code, "1.1");
  const rolled = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, { confirm_text: `ROLLBACK ${code} v1.0`, reason: "Back to the first one." });
  assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
  await runJob();
  const day3 = await runJob({ today: await dayAfterPublish(code, "1.0", 3) });
  assert.ok(toldIds(day3.told, code).includes("T6-CO-AC"), "an acknowledgement from before the rollback does not count");
});

test("reminders go out only from 08:00 Manila time", async () => {
  const code = await publishedTemplate("AC");
  await runJob();
  const day3 = await dayAfterPublish(code, "1.0", 3);
  assert.deepEqual(toldIds((await runJob({ today: day3, now: manila(day3, "00:02") })).told, code), [], "not at midnight");
  assert.deepEqual(toldIds((await runJob({ today: day3, now: manila(day3, "07:59") })).told, code), [], "not before eight");
  assert.deepEqual(toldIds((await runJob({ today: day3, now: manila(day3, "08:00") })).told, code), ["T6-CO-AC", "T6-CO-SYS", "T6-IN-AC"], "from eight");
});

test("with email turned off the notice is still written in the app", async () => {
  const code = await publishedTemplate("AC");
  const { told, emailed, result } = await runJob({ email: null });
  assert.deepEqual(toldIds(told, code), ["T6-CO-AC", "T6-CO-SYS", "T6-IN-AC"]);
  assert.deepEqual(emailed, []);
  assert.equal(result.emailed, 0);
  const rows = (await pool.query(`SELECT notified_at, emailed_at FROM template_notices WHERE version_id = $1`, [await versionId(code, "1.0")])).rows;
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.notified_at && r.emailed_at === null), JSON.stringify(rows));
});

test("an account deactivated before the send is not told; its notice is cancelled", async () => {
  const code = await publishedTemplate("AC");
  await pool.query(`UPDATE coordinators SET is_active = FALSE WHERE coordinator_id = 'T6-CO-AC'`);
  try {
    const { told } = await runJob();
    assert.deepEqual(toldIds(told, code), ["T6-CO-SYS", "T6-IN-AC"]);
    const row = (
      await pool.query(`SELECT notified_at, cancelled_at, cancel_reason FROM template_notices WHERE version_id = $1 AND account_id = 'T6-CO-AC'`, [
        await versionId(code, "1.0"),
      ])
    ).rows[0];
    assert.equal(row.notified_at, null);
    assert.ok(row.cancelled_at);
    assert.equal(row.cancel_reason, "inactive");
  } finally {
    await pool.query(`UPDATE coordinators SET is_active = TRUE WHERE coordinator_id = 'T6-CO-AC'`);
  }
});

test("the admin's list does not show someone told only before a rollback, out of scope at it, as waiting (T6 N2)", async () => {
  const code = await publishedTemplate("AC");
  await runJob();
  assert.equal((await upload(code, formWithCompany(), "1.1")).status, 201);
  await submitAndApprove(code, "1.1");
  await runJob();
  // T6-IN-AC loses the grant; v1.0 comes back into force without them.
  await pool.query(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'test' WHERE account_id = 'T6-IN-AC'`);
  try {
    const rolled = await call(DIRECTOR, "POST", `/api/templates/${code}/versions/1.0/rollback`, { confirm_text: `ROLLBACK ${code} v1.0`, reason: "Back to the first one." });
    assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
    await runJob();
    const list = await call(ADMIN, "GET", `/api/templates/${code}/versions/1.0/acknowledgements`);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.waiting.map((w) => w.account_id).sort(), ["T6-CO-AC", "T6-CO-SYS"], "told for the time in force now");
    assert.equal(list.body.told, 2);
  } finally {
    await pool.query(`UPDATE role_grants SET revoked_at = NULL, revoked_by = NULL WHERE account_id = 'T6-IN-AC'`);
  }
});

// ---------------------------------------------------------------- wiring

test("the notify job is known, the routes are mapped, and an instructor may acknowledge", async () => {
  assert.ok(JOB_NAMES.includes("templates.notify"));
  assert.deepEqual(permissionFor("POST /api/templates/:code/versions/:v/acknowledge", "coordinator"), { resource: "template", action: "acknowledge" });
  assert.deepEqual(permissionFor("GET /api/templates/notices", "instructor"), { resource: "template", action: "acknowledge" });
  assert.deepEqual(permissionFor("GET /api/templates/:code/versions/:v/acknowledgements", "director"), { resource: "template", action: "read" });
  assert.notEqual(can("instructor", "template", "acknowledge"), "none");
  const client = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await client.connect();
  try {
    let rows = [];
    for (let attempt = 0; attempt < 50 && rows.length === 0; attempt += 1) {
      rows = (await client.query(`SELECT name, cron FROM pgboss.schedule WHERE name = 'templates.notify'`).catch(() => ({ rows: [] }))).rows;
      if (!rows.length) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.deepEqual(rows, [{ name: "templates.notify", cron: "*/5 * * * *" }]);
  } finally {
    await client.end();
  }
});
