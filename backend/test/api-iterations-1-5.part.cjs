/*
| API tests: Iterations 1 to 5 (ids and time, capture, offline time-in, rejections and appeals).
|
| G-4: split out of api.test.cjs, which loads this file after its own tests,
| in the same process and order as before. Helpers shared: apiShared.cjs.
*/
const assert = require("node:assert/strict");
const { before, test } = require("node:test");

const {
  apiBaseUrl,
  allowedLocalHosts,
  studentEmail,
  studentPassword,
  coordinatorEmail,
  coordinatorPassword,
  sendOnce,
  jsonRequest,
  sampleFiles,
  authHeaders,
  auditOnceWritten,
  login,
} = require("./helpers.cjs");
const fs = require("node:fs");
const nodePath = require("node:path");
const { jsonBody, localTestPool, needsWrites, rejectionFixture, runBackendScript, shiftDay, supervisorPassword, supervisorSession, sweepRoutes, signedIn } = require("./apiShared.cjs");

let student;
let studentToken;
let coordinator;
let coordinatorToken;

before(async () => {
  // One sign-in shared with the api-*.part.cjs files (apiShared.cjs).
  ({ student, studentToken, coordinator, coordinatorToken } = await signedIn());
  assert.equal(typeof student.student_id, "string");
  assert.equal(typeof coordinator.coordinator_id, "string");
});

/*
|--------------------------------------------------------------------------
| Iteration 1: ids, Philippine time, and a test for every route
|--------------------------------------------------------------------------
*/

test("ids are compared one way, as trimmed text where an empty id names nothing, on both sides (M2)", () => {
  require("tsx/cjs");
  const server = require("../src/services/ids.ts");
  const app = require("../../my-pwa/src/lib/ids.ts");
  for (const { sameId, cleanId } of [server, app]) {
    assert.equal(sameId("DEMO-STU-0001", " DEMO-STU-0001 "), true);
    assert.equal(sameId(12, "12"), true, "a numeric id and the picker's text");
    assert.equal(sameId("DEMO-STU-0001", "DEMO-STU-0002"), false);
    assert.equal(sameId("abc", "ABC"), false, "ids keep their capitals");
    for (const [left, right] of [["", ""], [null, null], [undefined, ""], ["  ", " "]]) {
      assert.equal(sameId(left, right), false, `${JSON.stringify(left)} and ${JSON.stringify(right)} name nothing`);
    }
    assert.equal(cleanId("  STU-1 "), "STU-1");
    assert.equal(cleanId(null), "");
  }
  assert.equal(server.sqlSameId("s.supervisor_id", "$1"), "TRIM(s.supervisor_id::text) = TRIM($1::text)");
});

test("ids a coordinator types are saved without outer spaces, so a plain comparison finds them (M2)", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const stamp = Date.now();
  const sid = `TRIM-${stamp}`;
  const supId = `TRIMSUP-${stamp}`;
  try {
    const made = await jsonRequest("/api/coordinator/students", jsonBody(coordinatorToken, "POST", {
      student_id: `  ${sid} `,
      email: `${sid.toLowerCase()}@trim.test`,
      password: "TrimTest123!",
      name: "Trim Check",
      supervisor_id: ` ${supervisor.supervisor.supervisor_id}  `,
    }));
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    const supMade = await jsonRequest("/api/coordinator/supervisors", jsonBody(coordinatorToken, "POST", {
      supervisor_id: ` ${supId} `,
      email: `${supId.toLowerCase()}@trim.test`,
      password: "TrimTest123!",
      name: "Trim Supervisor",
    }));
    assert.equal(supMade.response.status, 201, JSON.stringify(supMade.body));
    const stored = (await pool.query(`SELECT student_id, supervisor_id FROM students WHERE student_id = $1`, [sid])).rows[0];
    assert.deepEqual(stored, { student_id: sid, supervisor_id: supervisor.supervisor.supervisor_id });
    assert.equal((await pool.query(`SELECT 1 FROM supervisors WHERE supervisor_id = $1`, [supId])).rows.length, 1);

    // An edit that names the supervisor with spaces keeps the same one, and announces no change.
    const edited = await jsonRequest(`/api/coordinator/students/${sid}`, jsonBody(coordinatorToken, "PUT", { supervisor_id: `${supervisor.supervisor.supervisor_id} ` }));
    assert.equal(edited.response.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.student.supervisor_id, supervisor.supervisor.supervisor_id);
    const announced = await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE student_id = $1 AND title = 'Supervisor assigned'`, [sid]);
    assert.equal(announced.rows[0].n, 1, "only the first assignment is announced");
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 OR supervisor_id = $2 OR message LIKE '%Trim Check%'`, [sid, supId]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM supervisors WHERE supervisor_id = $1`, [supId]);
    await pool.end();
  }
});

test("Philippine time comes from one module, and its SQL reads the same on a UTC connection (M3)", async () => {
  require("tsx/cjs");
  const ph = require("../src/services/phTime.ts");
  // 16:30 UTC on the 16th is half past midnight on Saturday the 17th in Manila.
  assert.deepEqual(ph.phClock(new Date("2026-10-16T16:30:00Z")), { date: "2026-10-17", time: "00:30", weekday: 6 });
  assert.equal(ph.phToday(new Date("2026-10-16T15:59:00Z")), "2026-10-16");
  assert.equal(ph.phMoment("2026-10-17", "08:00").toISOString(), "2026-10-17T00:00:00.000Z");
  assert.equal(ph.PH_PG_OPTIONS, "-c timezone=Asia/Manila");

  const { Client } = require("pg");
  const url = new URL(process.env.DATABASE_PUBLIC_URL || "");
  assert.ok(allowedLocalHosts.has(url.hostname), "direct database tests are for a local database only");
  const wall = "'2026-10-17 08:00:00'::timestamp";
  const read = async (zone) => {
    const client = new Client({ connectionString: url.toString(), options: `-c timezone=${zone}` });
    await client.connect();
    try {
      return (await client.query(
        `SELECT ${ph.phSql.today}::text AS today,
                EXTRACT(EPOCH FROM ${ph.phSql.moment(wall)})::bigint AS helper,
                EXTRACT(EPOCH FROM ${wall}::timestamptz)::bigint AS naive,
                ${ph.phSql.date("'2026-10-16T16:30:00Z'::timestamptz")}::text AS day,
                TO_CHAR(${ph.phSql.wallTime("'2026-10-16T16:30:00Z'::timestamptz")}, 'HH24:MI') AS clock`
      )).rows[0];
    } finally {
      await client.end();
    }
  };
  const moment = Date.parse("2026-10-17T08:00:00+08:00") / 1000;
  for (const zone of ["UTC", "Asia/Manila", "America/Los_Angeles"]) {
    const before = ph.phToday();
    const row = await read(zone);
    assert.equal(Number(row.helper), moment, `${zone}: a stored Philippine time is the same moment`);
    assert.equal(row.day, "2026-10-17", zone);
    assert.equal(row.clock, "00:30", zone);
    assert.ok([before, ph.phToday()].includes(row.today), `${zone}: today is the Philippine day`);
  }
  // Without the helper, a UTC reader is eight hours off. This is why it exists.
  assert.equal(Number((await read("UTC")).naive), moment + 8 * 3600);
});

test("the app shows Philippine days and times whatever zone the device is set to (M3)", () => {
  require("tsx/cjs");
  const ph = require("../../my-pwa/src/lib/phTime.ts");
  const format = require("../../my-pwa/src/lib/format.ts");
  const kept = process.env.TZ;
  try {
    // A device in Kiribati (UTC+14), then one on UTC: the answers must not move.
    for (const zone of ["Pacific/Kiritimati", "UTC"]) {
      process.env.TZ = zone;
      assert.equal(ph.phDateKey("2026-10-16T17:00:00.000Z"), "2026-10-17", zone);
      assert.equal(ph.phDateKey("2026-10-16"), "2026-10-16", zone);
      assert.equal(ph.phHour(new Date("2026-10-16T17:00:00Z")), 1, zone);
      assert.equal(format.formatTime("2026-10-16T17:05:00.000Z").replace(/\s/g, " "), "1:05 AM", zone);
      assert.equal(format.formatDate("2026-10-17"), "Oct 17, 2026", zone);
      assert.equal(ph.formatPhDay("2026-10-17", { weekday: "short" }), "Sat", zone);
      assert.equal(ph.phCalendarDate(2026, 12, 32).toISOString(), "2026-12-31T16:00:00.000Z", "a day past the month's end rolls over");
      assert.equal(ph.phAddDays("2026-10-31", 1), "2026-11-01");
      assert.equal(ph.daysBetween("2026-10-17", "2026-10-20"), 3);
      assert.equal(format.greetingFor(new Date("2026-10-16T23:00:00Z")), "Good morning", `${zone}: 7 AM in Manila`);
    }
  } finally {
    if (kept === undefined) delete process.env.TZ;
    else process.env.TZ = kept;
  }
});

test("the backend's date lint refuses a date formatted without its time zone (M3)", () => {
  require("tsx/cjs");
  const { timeZoneProblems } = require("../src/scripts/lint-time-zone.ts");
  const lines = (source) => timeZoneProblems(source).map((problem) => problem.line);
  assert.deepEqual(lines(`const a = d.toLocaleDateString("en-PH");`), [1]);
  assert.deepEqual(lines(`const a = d.toLocaleTimeString("en-PH", { hour: "numeric" });`), [1]);
  assert.deepEqual(lines(`const a = new Date().toLocaleString();`), [1]);
  assert.deepEqual(lines(`const a = new Intl.DateTimeFormat("en-CA", options(x));`), [1]);
  assert.deepEqual(lines(`const a = d.toLocaleDateString("en-PH", { timeZone: PH_TIME_ZONE, month: "short" });`), []);
  assert.deepEqual(lines(`const a = new Intl.DateTimeFormat("en-CA", {\n  timeZone,\n  year: "numeric",\n});`), []);
  assert.deepEqual(lines(`// d.toLocaleDateString()\nconst s = "x.toLocaleDateString()";\nconst n = (5).toLocaleString("en-PH");`), [], "comments, strings and numbers are left alone");
});

test("the route check reads every registration and matches an address however its id is written (M10)", () => {
  require("tsx/cjs");
  const { registeredRoutes, routePattern } = require("../src/scripts/check-route-tests.ts");
  assert.ok(routePattern("/api/attendance/:id/break-end").test("jsonRequest(`/api/attendance/${logId}/break-end`, x)"));
  assert.ok(routePattern("/api/absences/:id").test('fetch("/api/absences/12", x)'));
  assert.ok(!routePattern("/api/attendance/:id").test("`/api/attendance/${logId}/break-end`"), "a longer address is another route");
  assert.ok(routePattern("/api/coordinator/students").test("`/api/coordinator/students?term=${id}`"));
  // It sees the same routes the guard sweep reads.
  const source = nodePath.join(__dirname, "..", "src");
  const files = [nodePath.join(source, "server.ts"), ...fs.readdirSync(nodePath.join(source, "routes")).map((file) => nodePath.join(source, "routes", file))];
  assert.equal(registeredRoutes(files).length, sweepRoutes.length);
});

test("supervisor routes not named elsewhere: dashboard, own concerns, and own password (M10)", async (t) => {
  const supervisor = await supervisorSession();
  const id = supervisor.supervisor.supervisor_id;
  const other = encodeURIComponent(`${id}-other`);

  const dashboard = await jsonRequest(`/api/supervisor/dashboard/${encodeURIComponent(id)}`, { headers: authHeaders(supervisor.token) });
  assert.equal(dashboard.response.status, 200, JSON.stringify(dashboard.body));
  assert.equal(typeof dashboard.body.totalInterns, "number");
  assert.equal((await jsonRequest(`/api/supervisor/dashboard/${other}`, { headers: authHeaders(supervisor.token) })).response.status, 403);
  assert.equal((await jsonRequest(`/api/supervisor/dashboard/${encodeURIComponent(id)}`, { headers: authHeaders(studentToken) })).response.status, 403);

  const concerns = await jsonRequest(`/api/complaints/supervisor/${encodeURIComponent(id)}`, { headers: authHeaders(supervisor.token) });
  assert.equal(concerns.response.status, 200);
  assert.ok(Array.isArray(concerns.body.complaints));
  assert.ok(concerns.body.complaints.every((row) => row.filed_by_supervisor_id === id), "only the concerns this supervisor filed");
  assert.equal((await jsonRequest(`/api/complaints/supervisor/${other}`, { headers: authHeaders(supervisor.token) })).response.status, 403);

  // Someone else's password, never; checked before anything is read.
  const notMine = await jsonRequest(`/api/supervisors/${other}/password`, jsonBody(supervisor.token, "PUT", { current_password: supervisorPassword, new_password: "Whatever123!x" }));
  assert.equal(notMine.response.status, 403);
  if (needsWrites(t)) return;

  // A throwaway supervisor changes their own: a wrong current one is refused, then it works and the new one signs in.
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const supId = `PWSUP-${Date.now()}`;
  const email = `${supId.toLowerCase()}@password.test`;
  try {
    await pool.query(`INSERT INTO supervisors (supervisor_id, email, password, name, is_active) VALUES ($1, $2, $3, 'Password Check', TRUE)`, [supId, email, await bcrypt.hash("OldPassword123!", 4)]);
    const mine = await login("supervisor", email, "OldPassword123!");
    const wrong = await jsonRequest(`/api/supervisors/${supId}/password`, jsonBody(mine.token, "PUT", { current_password: "NotThePassword1!", new_password: "NewPassword456!" }));
    assert.equal(wrong.response.status, 401);
    const same = await jsonRequest(`/api/supervisors/${supId}/password`, jsonBody(mine.token, "PUT", { current_password: "OldPassword123!", new_password: "OldPassword123!" }));
    assert.equal(same.response.status, 400);
    const changed = await jsonRequest(`/api/supervisors/${supId}/password`, jsonBody(mine.token, "PUT", { current_password: "OldPassword123!", new_password: "NewPassword456!" }));
    assert.equal(changed.response.status, 200, JSON.stringify(changed.body));
    await login("supervisor", email, "NewPassword456!");
  } finally {
    await pool.query(`DELETE FROM supervisors WHERE supervisor_id = $1`, [supId]);
    await pool.end();
  }
});

test("student routes not named elsewhere: company, documents, unread count and read-all (M10)", async (t) => {
  const own = encodeURIComponent(student.student_id);
  const company = await jsonRequest(`/api/company/${own}`, { headers: authHeaders(studentToken) });
  assert.equal(company.response.status, 200, JSON.stringify(company.body));
  assert.equal((await jsonRequest("/api/company/someone-else", { headers: authHeaders(studentToken) })).response.status, 403);

  const documents = await jsonRequest("/api/documents/student", { headers: authHeaders(studentToken) });
  assert.equal(documents.response.status, 200);
  assert.ok(documents.body.documents.every((row) => row.student_id === student.student_id), "only the student's own");
  assert.equal((await jsonRequest("/api/documents/student")).response.status, 401);
  assert.equal((await jsonRequest("/api/documents/student", { headers: authHeaders(coordinatorToken) })).response.status, 403);

  assert.equal((await jsonRequest("/api/notifications/student/someone-else/unread-count", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/notifications/student/someone-else/read-all", jsonBody(studentToken, "PUT", {}))).response.status, 403);
  if (needsWrites(t)) return;

  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const sid = `UNREAD-${Date.now()}`;
  const email = `${sid.toLowerCase()}@unread.test`;
  try {
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, $3, 'Unread Check', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, email, await bcrypt.hash("UnreadTest123!", 4)]);
    await pool.query(`INSERT INTO notifications (student_id, title, message, type) VALUES ($1, 'One', 'First', 'info'), ($1, 'Two', 'Second', 'info')`, [sid]);
    const mine = await login("student", email, "UnreadTest123!");
    const count = async () => (await jsonRequest(`/api/notifications/student/${sid}/unread-count`, { headers: authHeaders(mine.token) })).body.count;
    assert.equal(await count(), 2);
    const read = await jsonRequest(`/api/notifications/student/${sid}/read-all`, jsonBody(mine.token, "PUT", {}));
    assert.equal(read.response.status, 200);
    assert.equal(await count(), 0);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

test("absences: the supervisor's list holds their interns' requests, and a student withdraws an unreviewed one (M10)", async (t) => {
  const supervisor = await supervisorSession();
  const list = await jsonRequest("/api/absences/supervisor", { headers: authHeaders(supervisor.token) });
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body.absences));
  assert.equal((await jsonRequest("/api/absences/supervisor", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/absences/not-a-number", jsonBody(studentToken, "DELETE", {}))).response.status, 404);
  if (needsWrites(t)) return;

  require("tsx/cjs");
  const { phToday } = require("../src/services/phTime.ts");
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const sid = `ABSENT-${Date.now()}`;
  const email = `${sid.toLowerCase()}@absence.test`;
  try {
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, campus_id) VALUES ($1, $2, $3, 'Absence Check', TRUE, $4, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, email, await bcrypt.hash("AbsenceTest123!", 4), supervisor.supervisor.supervisor_id]);
    const mine = await login("student", email, "AbsenceTest123!");
    const filed = await jsonRequest("/api/absences", jsonBody(mine.token, "POST", { date: shiftDay(phToday(), 10), reason: "A medical appointment." }));
    assert.equal(filed.response.status, 201, JSON.stringify(filed.body));
    const absenceId = filed.body.absence.id;
    const seen = (await jsonRequest("/api/absences/supervisor", { headers: authHeaders(supervisor.token) })).body.absences;
    assert.ok(seen.some((row) => row.id === absenceId), "the supervisor sees their intern's request");

    // Only its owner withdraws it, and only once.
    assert.equal((await jsonRequest(`/api/absences/${absenceId}`, jsonBody(studentToken, "DELETE", {}))).response.status, 404, "another student cannot");
    assert.equal((await jsonRequest(`/api/absences/${absenceId}`, jsonBody(mine.token, "DELETE", {}))).response.status, 200);
    assert.equal((await jsonRequest(`/api/absences/${absenceId}`, jsonBody(mine.token, "DELETE", {}))).response.status, 404);
    assert.equal((await pool.query(`SELECT 1 FROM absences WHERE id = $1`, [absenceId])).rows.length, 0);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 OR message LIKE 'Absence Check %'`, [sid]);
    await pool.query(`DELETE FROM removed_records WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM absences WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

test("coordinator edits not named elsewhere: college, major, company, term, site visit and a coordinator's status (M10)", async (t) => {
  // A coordinator never deactivates themselves; a bad value is refused first.
  const me = encodeURIComponent(coordinator.coordinator_id);
  assert.equal((await jsonRequest(`/api/coordinator/coordinators/${me}/status`, jsonBody(coordinatorToken, "PATCH", { is_active: "no" }))).response.status, 400);
  assert.equal((await jsonRequest(`/api/coordinator/coordinators/${me}/status`, jsonBody(coordinatorToken, "PATCH", { is_active: false }))).response.status, 409);
  assert.equal((await jsonRequest("/api/coordinator/colleges/999999999", jsonBody(coordinatorToken, "PUT", { name: "Nobody" }))).response.status, 404);
  assert.equal((await jsonRequest("/api/coordinator/majors/999999999", jsonBody(coordinatorToken, "PUT", { name: "Nobody" }))).response.status, 404);
  assert.equal((await jsonRequest("/api/coordinator/company-records/abc", jsonBody(coordinatorToken, "PUT", { name: "Nobody" }))).response.status, 404);
  assert.equal((await jsonRequest("/api/coordinator/terms/abc", jsonBody(coordinatorToken, "PUT", {}))).response.status, 404);
  assert.equal((await jsonRequest("/api/coordinator/site-visits/abc", jsonBody(coordinatorToken, "DELETE", {}))).response.status, 404);
  if (needsWrites(t)) return;

  const send = (method, path, payload) => jsonRequest(path, jsonBody(coordinatorToken, method, payload));
  const pool = localTestPool();
  const stamp = String(Date.now()).slice(-7);
  const made = { college: null, program: null, major: null, company: null, term: null, student: null };
  const bcrypt = require("bcryptjs");
  try {
    made.college = (await send("POST", "/api/coordinator/colleges", { name: `Edit College ${stamp}`, short_name: `EC${stamp}` })).body.college.id;
    const college = await send("PUT", `/api/coordinator/colleges/${made.college}`, { name: `Edited College ${stamp}`, is_active: false });
    assert.equal(college.response.status, 200, JSON.stringify(college.body));
    assert.deepEqual([college.body.college.name, college.body.college.short_name, college.body.college.is_active], [`Edited College ${stamp}`, `EC${stamp}`, false], "what is not sent is kept");
    assert.equal((await send("PUT", `/api/coordinator/colleges/${made.college}`, { is_active: "yes" })).response.status, 400);

    made.program = (await send("POST", "/api/coordinator/programs", { college_id: made.college, name: `BS Edit ${stamp}`, short_code: `BSE${stamp}` })).body.program.id;
    made.major = (await send("POST", "/api/coordinator/majors", { program_id: made.program, name: "Before" })).body.major.id;
    const major = await send("PUT", `/api/coordinator/majors/${made.major}`, { name: "After" });
    assert.equal(major.response.status, 200, JSON.stringify(major.body));
    assert.deepEqual([major.body.major.name, major.body.major.is_active], ["After", true]);
    assert.equal((await send("PUT", `/api/coordinator/majors/${made.major}`, { name: "x" })).response.status, 400);

    made.company = (await pool.query(`INSERT INTO companies (name) VALUES ($1) RETURNING id`, [`Edit Company ${stamp}`])).rows[0].id;
    const company = await send("PUT", `/api/coordinator/company-records/${made.company}`, { name: `Edited Company ${stamp}`, slots: 4, contact_email: "hr@example.com" });
    assert.equal(company.response.status, 200, JSON.stringify(company.body));
    assert.equal(company.body.company.name, `Edited Company ${stamp}`);
    assert.equal((await send("PUT", `/api/coordinator/company-records/${made.company}`, { name: `Edited Company ${stamp}`, contact_email: "not an email" })).response.status, 400);
    const off = await send("PATCH", `/api/coordinator/company-records/${made.company}/status`, { is_active: false });
    assert.equal(off.response.status, 200);
    assert.equal(off.body.company.is_active, false);
    assert.equal((await send("PATCH", `/api/coordinator/company-records/${made.company}/status`, {})).response.status, 400);
    assert.equal((await send("PATCH", "/api/coordinator/company-records/999999999/status", { is_active: true })).response.status, 404);

    const visit = (await send("POST", "/api/coordinator/site-visits", { company_id: made.company, visit_date: "2026-02-10", findings: "First look at the desks." })).body.visit;
    const revisit = await send("PUT", `/api/coordinator/site-visits/${visit.id}`, { company_id: made.company, visit_date: "2026-02-11", findings: "It was the 11th." });
    assert.equal(revisit.response.status, 200, JSON.stringify(revisit.body));
    assert.equal(revisit.body.visit.visit_date, "2026-02-11");
    assert.equal((await send("DELETE", `/api/coordinator/site-visits/${visit.id}`, {})).response.status, 200);
    assert.equal((await send("PUT", `/api/coordinator/site-visits/${visit.id}`, { company_id: made.company, visit_date: "2026-02-11", findings: "This visit was removed a moment ago." })).response.status, 404);

    made.term = (await send("POST", "/api/coordinator/terms", { name: `Edit Term ${stamp}`, start_date: "2032-01-05", end_date: "2032-05-28" })).body.term.id;
    const term = await send("PUT", `/api/coordinator/terms/${made.term}`, { name: `Edited Term ${stamp}`, start_date: "2032-01-12", end_date: "2032-05-28" });
    assert.equal(term.response.status, 200, JSON.stringify(term.body));
    assert.equal(term.body.term.name, `Edited Term ${stamp}`);
    assert.equal((await send("PUT", `/api/coordinator/terms/${made.term}`, { name: `Edited Term ${stamp}`, start_date: "2032-06-01", end_date: "2032-05-28" })).response.status, 400, "a term ends after it starts");

    made.student = `TERM-${stamp}`;
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, $3, 'Term Check', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [made.student, `${made.student.toLowerCase()}@term.test`, await bcrypt.hash("TermTest123!", 4)]);
    assert.equal((await send("POST", `/api/coordinator/terms/${made.term}/students`, { student_ids: [] })).response.status, 400);
    const added = await send("POST", `/api/coordinator/terms/${made.term}/students`, { student_ids: [` ${made.student} `] });
    assert.equal(added.response.status, 200, JSON.stringify(added.body));
    assert.equal(added.body.count, 1);
    assert.equal((await pool.query(`SELECT term_id FROM students WHERE student_id = $1`, [made.student])).rows[0].term_id, made.term);
  } finally {
    if (made.student) await pool.query(`DELETE FROM students WHERE student_id = $1`, [made.student]);
    if (made.term) await pool.query(`DELETE FROM terms WHERE id = $1`, [made.term]);
    if (made.company) {
      await pool.query(`DELETE FROM removed_records WHERE table_name = 'site_visits' AND data->>'company_id' = $1::text`, [made.company]);
      await pool.query(`DELETE FROM site_visits WHERE company_id = $1`, [made.company]);
      await pool.query(`DELETE FROM companies WHERE id = $1`, [made.company]);
    }
    if (made.major) await pool.query(`DELETE FROM majors WHERE id = $1`, [made.major]);
    if (made.program) await pool.query(`DELETE FROM programs WHERE id = $1`, [made.program]);
    if (made.college) await pool.query(`DELETE FROM colleges WHERE id = $1`, [made.college]);
    await pool.end();
  }
});

/*
|--------------------------------------------------------------------------
| Iteration 3: student capture
|--------------------------------------------------------------------------
*/

test("the camera check's levels: one or two head turns by default, both and the light test when strict", () => {
  require("tsx/cjs");
  const { pickLivenessPrompts, requiredPrompts } = require("../src/services/liveness.ts");
  // A fixed "random" choice, so each branch is seen.
  const always = (value) => () => value;
  assert.deepEqual(pickLivenessPrompts("standard", always(0)), { prompts: ["turn-left"], spare: null });
  assert.deepEqual(pickLivenessPrompts("standard", always(1)), { prompts: ["turn-right", "turn-left"], spare: null });
  assert.deepEqual(pickLivenessPrompts("strict", always(0)), { prompts: ["turn-left", "turn-right"], spare: "blink" });
  for (let run = 0; run < 50; run += 1) {
    const { prompts, spare } = pickLivenessPrompts("standard");
    assert.ok(prompts.length >= 1 && prompts.length <= 2 && spare === null);
    assert.ok(prompts.every((prompt) => prompt.startsWith("turn-")), "no blink or smile by default");
  }

  // Standard: the turns, whatever the light test says (it does not run).
  const standard = { level: "standard", prompts: ["turn-right"], spare: null };
  assert.deepEqual(requiredPrompts(standard, "skipped"), ["turn-right"]);
  // Strict: the spare too, unless the light test passed.
  const strict = { level: "strict", prompts: ["turn-left", "turn-right"], spare: "blink" };
  assert.deepEqual(requiredPrompts(strict, "passed"), ["turn-left", "turn-right"]);
  assert.deepEqual(requiredPrompts(strict, "inconclusive"), ["turn-left", "turn-right", "blink"]);
  assert.deepEqual(requiredPrompts(strict, "skipped"), ["turn-left", "turn-right", "blink"], "reduced motion skips the light test, so the spare is asked");
  // A ticket issued before the levels keeps its old rule.
  assert.deepEqual(requiredPrompts({ prompts: ["blink", "smile"], spare: "turn-left" }, "inconclusive"), ["blink", "smile", "turn-left"]);
});

test("a rejected time-in photo puts the student on the strict check until a log is verified; rejecting a day does not", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { phToday } = require("../src/services/phTime.ts");
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const sid = `STRICT-${Date.now()}`;
  const email = `${sid.toLowerCase()}@strict.test`;
  try {
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, campus_id) VALUES ($1, $2, $3, 'Strict Check', TRUE, $4, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, email, await bcrypt.hash("StrictTest123!", 4), supervisor.supervisor.supervisor_id]);
    const mine = await login("student", email, "StrictTest123!");
    const challenge = async () => (await jsonRequest("/api/attendance/liveness-challenge", { method: "POST", headers: authHeaders(mine.token) })).body;
    const strictNow = async () => (await pool.query(`SELECT liveness_strict FROM students WHERE student_id = $1`, [sid])).rows[0].liveness_strict;
    const decide = (id, status, extra = {}) => jsonRequest(`/api/attendance/${id}/status`, jsonBody(supervisor.token, "PATCH", { status, ...extra }));
    const log = async (daysAgo, open = false) =>
      (await pool.query(
        `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status, image_url)
         VALUES ($1, $2::date, $2::date + TIME '08:00', CASE WHEN $3 THEN NULL ELSE $2::date + TIME '16:00' END, CASE WHEN $3 THEN NULL ELSE 8 END, 'Pending', '/uploads/strict-check.jpg') RETURNING id`,
        [sid, shiftDay(phToday(), -daysAgo), open]
      )).rows[0].id;

    assert.equal((await challenge()).level, "standard");

    // Rejecting a whole day does not change the check.
    const past = await log(3);
    assert.equal((await decide(past, "Rejected", { reason: "Not at work that day." })).response.status, 200);
    assert.equal(await strictNow(), false);

    // Rejecting the photo does: both head turns, the light test and a blink as the spare.
    const today = await log(0, true);
    const rejected = await jsonRequest(`/api/attendance/${today}/reject-time-in`, jsonBody(supervisor.token, "POST", { reason: "The photo is too dark to see a face." }));
    assert.equal(rejected.response.status, 200, JSON.stringify(rejected.body));
    assert.equal(await strictNow(), true);
    const hard = await challenge();
    assert.equal(hard.level, "strict");
    assert.deepEqual([...hard.prompts].sort(), ["turn-left", "turn-right"]);
    assert.equal(hard.spare, "blink");

    // Verified: back to the standard check. Withdrawn: strict again.
    const second = await log(2);
    assert.equal((await decide(second, "Verified")).response.status, 200);
    assert.equal(await strictNow(), false);
    assert.equal((await challenge()).level, "standard");
    assert.equal((await decide(second, "Pending")).response.status, 200);
    assert.equal(await strictNow(), true);

    // An appeal that overturns the photo rejection takes it away too.
    const appeal = await jsonRequest("/api/appeals", jsonBody(mine.token, "POST", { attendance_id: today, kind: "time_in_rejection", reason: "The light in the office was off this morning." }));
    assert.equal(appeal.response.status, 201, JSON.stringify(appeal.body));
    const overturned = await jsonRequest(`/api/coordinator/appeals/${appeal.body.appeal.id}`, jsonBody(coordinatorToken, "PUT", { decision: "overturned", note: "The photo is dark but the face is visible." }));
    assert.equal(overturned.response.status, 200, JSON.stringify(overturned.body));
    assert.equal(await strictNow(), false);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 OR message LIKE 'Strict Check%' OR message LIKE '%Strict Check%'`, [sid]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

test("a concern's new coordinator replies are counted for its student until they open the conversation", async (t) => {
  if (needsWrites(t)) return;
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const sid = `REPLY-${Date.now()}`;
  const email = `${sid.toLowerCase()}@reply.test`;
  try {
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, $3, 'Reply Check', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, email, await bcrypt.hash("ReplyTest123!", 4)]);
    const mine = await login("student", email, "ReplyTest123!");
    const concernId = (await pool.query(
      `INSERT INTO complaints (student_id, report_type, category, description) VALUES ($1, 'supervisor', 'Workplace safety', 'The fire exit is locked.') RETURNING id`,
      [sid]
    )).rows[0].id;
    const newReplies = async () =>
      (await jsonRequest(`/api/complaints/student/${sid}`, { headers: authHeaders(mine.token) })).body.complaints.find((row) => row.id === concernId).new_replies;

    assert.equal(await newReplies(), 0);
    // The student's own message is not news to them.
    assert.equal((await jsonRequest(`/api/complaints/${concernId}/messages`, jsonBody(mine.token, "POST", { message: "It was locked again today." }))).response.status, 201);
    assert.equal(await newReplies(), 0);
    // Two coordinator replies: counted.
    for (const message of ["We will call the company.", "They have unlocked it."]) {
      assert.equal((await jsonRequest(`/api/complaints/${concernId}/messages`, jsonBody(coordinatorToken, "POST", { message }))).response.status, 201);
    }
    assert.equal(await newReplies(), 2);
    // The coordinator reading it changes nothing for the student.
    assert.equal((await jsonRequest(`/api/complaints/${concernId}/messages`, { headers: authHeaders(coordinatorToken) })).response.status, 200);
    assert.equal(await newReplies(), 2);
    // The student opening it: read.
    assert.equal((await jsonRequest(`/api/complaints/${concernId}/messages`, { headers: authHeaders(mine.token) })).response.status, 200);
    assert.equal(await newReplies(), 0);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 OR message LIKE '%Workplace safety%'`, [sid]);
    await pool.query(`DELETE FROM complaints WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

test("after the head turns the photo waits for the button, which is enabled only on a good frame", () => {
  require("tsx/cjs");
  const { createEngine, MIN_SHARPNESS } = require("../../my-pwa/src/lib/liveness/engine.ts");
  let now = 0;
  const face = (extra = {}) => ({
    time: (now += 40), faces: 1, centerX: 0.5, centerY: 0.5, size: 0.5, turn: 0.5,
    eyeMostOpen: 0.05, eyeMostClosed: 0.1, smile: 0, mouthOpen: 0, mouthWidth: 0.4,
    brightness: 120, speed: 0, sharpness: 80, ...extra,
  });
  const run = (engine, frames, extra) => {
    let view;
    for (let index = 0; index < frames; index += 1) view = engine.step(face(extra));
    return view;
  };
  const toCapture = () => {
    now = 0;
    const engine = createEngine({ prompts: ["turn-left"], spare: null, flash: false });
    run(engine, 20); // framed and held
    run(engine, 5, { turn: 0.7 }); // the turn
    let view = run(engine, 20); // facing forward again, past the celebration
    assert.equal(view.phase, "capture");
    return engine;
  };

  // No flash and no spare on the standard level: one prompt, then the photo.
  const engine = toCapture();
  assert.deepEqual(engine.report().completed, ["turn-left"]);
  assert.equal(engine.report().flash, "skipped");

  // Never taken by itself, however long the good frames go on.
  let view = run(engine, 200);
  assert.equal(view.phase, "capture");
  assert.equal(view.shoot, true);
  assert.equal(engine.takePhoto(now).phase, "passed");

  // Not enabled on a blurred frame, eyes closed or a turned head; a tap then does nothing.
  for (const bad of [{ sharpness: MIN_SHARPNESS - 1 }, { eyeMostClosed: 0.9, eyeMostOpen: 0.9 }, { turn: 0.7 }]) {
    const waiting = toCapture();
    run(waiting, 10);
    view = run(waiting, 3, bad);
    assert.equal(view.shoot, false, JSON.stringify(bad));
    assert.equal(waiting.takePhoto(now).phase, "capture");
    // Good frames again: enabled after a few in a row.
    assert.equal(run(waiting, 1).shoot, false, "one good frame is not enough");
    assert.equal(run(waiting, 3).shoot, true);
  }

  // A second face: the check starts over at once.
  const crowded = toCapture();
  view = crowded.step(face({ faces: 2 }));
  assert.deepEqual([view.phase, view.notice], ["position", "another-face"]);

  // The face gone: up to 1.5 seconds is forgiven, longer starts over.
  const lost = toCapture();
  run(lost, 30, { faces: 0 }); // 1.2 s
  assert.equal(run(lost, 3).phase, "capture");
  view = run(lost, 40, { faces: 0 }); // 1.6 s
  assert.deepEqual([view.phase, view.hint, view.notice], ["position", "no-face", "face-lost"]);
  // Why it started over stays until the person is back in place and it moves on.
  assert.equal(run(lost, 3).notice, "face-lost");
  assert.equal(run(lost, 20).notice, null);

  // The strict level: the light test first, and the spare when it is unclear.
  now = 0;
  const strict = createEngine({ prompts: ["turn-left", "turn-right"], spare: "blink", flash: true });
  assert.equal(run(strict, 20).phase, "flash");
  assert.deepEqual(strict.finishFlash("inconclusive", now).prompts, ["turn-left", "turn-right", "blink"]);
  // Strict with reduced motion: no light test, the spare asked from the start.
  assert.deepEqual(createEngine({ prompts: ["turn-left", "turn-right"], spare: "blink", flash: false }).step(face()).prompts, ["turn-left", "turn-right", "blink"]);
});

/*
|--------------------------------------------------------------------------
| Iteration 4: offline time-in with an attested photo
|--------------------------------------------------------------------------
*/

/** A phone's key, as WebCrypto would make it: P-256, signatures as raw r||s. */
function phoneKey() {
  const { generateKeyPairSync, sign } = require("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  return {
    jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
    sign: (message) => sign("sha256", Buffer.from(message, "utf8"), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url"),
  };
}

test("an attested offline time-in's rules: the key, the signed text, the signature and the clock", () => {
  require("tsx/cjs");
  const rules = require("../src/services/offlineAttestation.ts");
  const key = phoneKey();
  assert.ok("jwk" in rules.readPublicJwk(key.jwk));
  assert.ok("problem" in rules.readPublicJwk({ ...key.jwk, d: "secret" }), "a private key is refused");
  assert.ok("problem" in rules.readPublicJwk({ ...key.jwk, crv: "P-384" }));
  assert.ok("problem" in rules.readPublicJwk({ ...key.jwk, x: "not a point" }));
  assert.match(rules.keyThumbprint(key.jwk), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(rules.keyThumbprint(key.jwk), rules.keyThumbprint({ y: key.jwk.y, x: key.jwk.x, crv: "P-256", kty: "EC" }), "member order does not matter");

  const attestation = {
    voucher_jti: "0b5b3f0e-6a3c-4f55-9f2a-1d2e3f4a5b6c",
    key_id: rules.keyThumbprint(key.jwk),
    photo_sha256: "a".repeat(64),
    local_time: "2026-10-17T00:30:00.000Z",
    counter: 7,
    offset_at_issue_ms: -1500,
  };
  const message = rules.attestationMessage(attestation);
  assert.equal(message, JSON.stringify(["internet-offline-time-in-v1", attestation.voucher_jti, attestation.key_id, "a".repeat(64), attestation.local_time, 7, -1500]));
  // The app builds the very same text.
  const app = require("../../my-pwa/src/lib/attestation.ts");
  assert.equal(app.attestationMessage(attestation), message);

  const signature = key.sign(message);
  assert.equal(rules.signatureValid(key.jwk, message, signature), true);
  assert.equal(rules.signatureValid(key.jwk, message.replace("7,", "8,"), signature), false, "a changed field breaks it");
  assert.equal(rules.signatureValid(phoneKey().jwk, message, signature), false, "another phone's key");
  assert.equal(rules.signatureValid(key.jwk, message, "short"), false);
  assert.ok("problem" in rules.readAttestation(JSON.stringify({ ...attestation, counter: 0 })), "the counter starts at 1");
  assert.ok("problem" in rules.readAttestation(JSON.stringify({ ...attestation, photo_sha256: "xyz" })));

  // Two minutes of difference is allowed; more is a moved clock.
  assert.equal(rules.clockCheck(0, 120).clock_moved, false);
  assert.equal(rules.clockCheck(0, 121).clock_moved, true);
  assert.equal(rules.clockCheck(-60_000, -181).clock_moved, true);
  assert.equal(rules.clockCheck(3_600_000, 3_650).clock_moved, false, "a clock that was off all along is not a moved one");
});

test("the phone's key and its vouchers: students only, a public key only, vouchers for the scheduled days only", async (t) => {
  const supervisor = await supervisorSession();
  const key = phoneKey();
  assert.equal((await jsonRequest("/api/attendance/device-key", jsonBody(supervisor.token, "POST", { public_key_jwk: key.jwk }))).response.status, 403);
  assert.equal((await jsonRequest("/api/attendance/device-key", { method: "POST" })).response.status, 401);
  const bad = await jsonRequest("/api/attendance/device-key", jsonBody(studentToken, "POST", { public_key_jwk: { ...key.jwk, d: "x" } }));
  assert.equal(bad.response.status, 400);
  assert.equal(bad.body.code, "DEVICE_KEY_UNREADABLE");
  assert.equal((await jsonRequest("/api/attendance/offline-vouchers", jsonBody(supervisor.token, "POST", {}))).response.status, 403);
  const unknown = await jsonRequest("/api/attendance/offline-vouchers", jsonBody(studentToken, "POST", { key_id: "nobody", client_sent_at: new Date().toISOString() }));
  assert.equal(unknown.response.status, 400);
  assert.equal(unknown.body.code, "DEVICE_UNKNOWN");
  if (needsWrites(t)) return;

  require("tsx/cjs");
  const { keyThumbprint } = require("../src/services/offlineAttestation.ts");
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const sid = `KEY-${Date.now()}`;
  try {
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, $3, 'Key Check', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, `${sid.toLowerCase()}@key.test`, await bcrypt.hash("KeyCheck123!", 4)]);
    const mine = (await login("student", `${sid.toLowerCase()}@key.test`, "KeyCheck123!")).token;
    const registered = await jsonRequest("/api/attendance/device-key", jsonBody(mine, "POST", { public_key_jwk: key.jwk }));
    assert.equal(registered.response.status, 200);
    assert.equal(registered.body.key_id, keyThumbprint(key.jwk));
    // Registering again is the same key.
    assert.equal((await jsonRequest("/api/attendance/device-key", jsonBody(mine, "POST", { public_key_jwk: key.jwk }))).body.key_id, registered.body.key_id);
    const ask = () => jsonRequest("/api/attendance/offline-vouchers", jsonBody(mine, "POST", { key_id: registered.body.key_id, client_sent_at: new Date().toISOString() }));
    assert.equal((await jsonRequest("/api/attendance/offline-vouchers", jsonBody(mine, "POST", { key_id: registered.body.key_id }))).response.status, 400, "the phone's clock is needed");
    // No schedule, no vouchers.
    assert.deepEqual((await ask()).body.vouchers, []);
    // Mondays and Wednesdays: the next two of those, each with head turns only on the standard level.
    await pool.query(`INSERT INTO ojt_schedule (student_id, day, start_time, end_time) VALUES ($1, 'Monday', '08:00', '17:00'), ($1, 'wednesday ', '08:00', '17:00')`, [sid]);
    const issued = await ask();
    assert.equal(issued.response.status, 200);
    assert.equal(issued.body.vouchers.length, 2);
    for (const voucher of issued.body.vouchers) {
      assert.ok([1, 3].includes(new Date(`${voucher.date}T12:00:00Z`).getUTCDay()), voucher.date);
      assert.equal(voucher.level, "standard");
      assert.ok(voucher.prompts.every((prompt) => prompt.startsWith("turn-")));
    }
    assert.equal(typeof issued.body.offset_ms, "number");
    // Asking again hands out the same unspent vouchers: a time-in waiting on the phone may carry one.
    const jtis = (body) => body.vouchers.map((voucher) => JSON.parse(Buffer.from(voucher.token.split(".")[1], "base64url").toString()).jti);
    assert.deepEqual(jtis((await ask()).body), jtis(issued.body));
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM offline_vouchers WHERE student_id = $1`, [sid])).rows[0].n, 2);
    // A change of level since (strict after a rejection) gives new ones.
    await pool.query(`UPDATE students SET liveness_strict = TRUE WHERE student_id = $1`, [sid]);
    const strict = (await ask()).body;
    assert.equal(strict.vouchers[0].level, "strict");
    assert.notDeepEqual(jtis(strict), jtis(issued.body));
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM offline_vouchers WHERE student_id = $1`, [sid])).rows[0].n, 2);
    // Past five keys, the oldest is retired.
    for (let index = 0; index < 5; index += 1) await jsonRequest("/api/attendance/device-key", jsonBody(mine, "POST", { public_key_jwk: phoneKey().jwk }));
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM device_keys WHERE student_id = $1 AND revoked_at IS NULL`, [sid])).rows[0].n, 5);
    const retired = await jsonRequest("/api/attendance/device-key", jsonBody(mine, "POST", { public_key_jwk: key.jwk }));
    assert.equal(retired.response.status, 409);
    assert.equal(retired.body.code, "DEVICE_REVOKED");
  } finally {
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

test("an offline time-in with a photo: every refusal, then accepted once, a replay, a spent voucher, a reused counter and a moved clock", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { phToday } = require("../src/services/phTime.ts");
  const { attestationMessage } = require("../src/services/offlineAttestation.ts");
  const { createHash, randomUUID } = require("node:crypto");
  const jwt = require("jsonwebtoken");
  const bcrypt = require("bcryptjs");
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const sid = `ATTEST-${Date.now()}`;
  const email = `${sid.toLowerCase()}@attest.test`;
  try {
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, supervisor_id, campus_id) VALUES ($1, $2, $3, 'Attest Check', TRUE, $4, (SELECT id FROM campuses WHERE code = 'LN'))`, [sid, email, await bcrypt.hash("AttestCheck123!", 4), supervisor.supervisor.supervisor_id]);
    await pool.query(
      // Every day, open all day (Iteration 18: a time-in opens 30 minutes before the shift),
      // so the test reads the same whatever hour it runs; the lunch is at the day's very end.
      `INSERT INTO ojt_schedule (student_id, day, start_time, end_time, lunch_start, lunch_end)
       SELECT $1, day, '00:00', '23:59', '23:57', '23:58' FROM unnest(ARRAY['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday']) AS day`,
      [sid]
    );
    const mine = (await login("student", email, "AttestCheck123!")).token;
    const key = phoneKey();
    const keyId = (await jsonRequest("/api/attendance/device-key", jsonBody(mine, "POST", { public_key_jwk: key.jwk }))).body.key_id;
    const vouchers = async () =>
      (await jsonRequest("/api/attendance/offline-vouchers", jsonBody(mine, "POST", { key_id: keyId, client_sent_at: new Date().toISOString() }))).body.vouchers;
    const claims = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    let issued = await vouchers();
    const today = phToday();
    if (issued[0]?.date !== today) {
      t.skip("today is a holiday on this database, so no voucher is given for it");
      return;
    }
    const photo = Buffer.from(sampleFiles.jpg);
    let counter = 0;
    const occurredAt = () => new Date(Date.now() - 5_000).toISOString();

    /** A time-in as the phone sends it, with any part replaced. */
    const send = async (voucher, change = {}) => {
      const at = change.occurred_at ?? occurredAt();
      const vc = claims(voucher.token);
      const attestation = {
        voucher_jti: vc.jti,
        key_id: keyId,
        photo_sha256: createHash("sha256").update(photo).digest("hex"),
        local_time: at,
        counter: change.counter ?? (counter += 1),
        offset_at_issue_ms: vc.offset_ms,
        ...(change.attestation ?? {}),
      };
      const form = new FormData();
      const fields = {
        occurred_at: at,
        client_request_id: change.requestId ?? randomUUID(),
        client_sent_at: new Date(Date.now() + (change.clockAheadMs ?? 0)).toISOString(),
        voucher: change.voucher ?? voucher.token,
        attestation: change.rawAttestation ?? JSON.stringify(attestation),
        signature: change.signature ?? (change.signer ?? key).sign(attestationMessage(attestation)),
        liveness_report: JSON.stringify({ completed: change.completed ?? voucher.prompts, flash: "skipped", attempts: 1 }),
        ...(change.fields ?? {}),
      };
      for (const [name, value] of Object.entries(fields)) if (value !== null) form.set(name, value);
      if (change.photo !== null) form.set("image", new Blob([change.photo ?? photo], { type: "image/jpeg" }), "time-in.jpg");
      const response = await fetch(new URL("/api/attendance/offline-time-in", apiBaseUrl), { method: "POST", headers: authHeaders(mine), body: form });
      return { status: response.status, body: await response.json().catch(() => ({})), requestId: fields.client_request_id };
    };
    const refused = async (label, result, status, code) => {
      assert.equal(result.status, status, `${label}: ${JSON.stringify(result.body)}`);
      assert.equal(result.body.code, code, label);
      assert.equal(typeof result.body.message, "string");
    };
    const logs = async () => (await pool.query(`SELECT id FROM attendance WHERE student_id = $1`, [sid])).rows;
    const todays = () => issued.find((voucher) => voucher.date === today);
    const tomorrows = () => issued.find((voucher) => voucher.date !== today);

    // Every refusal, none of which adds a log or spends anything.
    await refused("no photo", await send(todays(), { photo: null }), 400, "PHOTO_MISSING");
    await refused("unreadable record", await send(todays(), { rawAttestation: "{not json" }), 400, "ATTESTATION_UNREADABLE");
    const { iat: _iat, exp: _exp, ...voucherClaims } = claims(todays().token);
    const forged = jwt.sign(voucherClaims, "not-the-server-secret");
    await refused("forged voucher", await send(todays(), { voucher: forged }), 400, "VOUCHER_INVALID");
    await refused("record for another voucher", await send(todays(), { attestation: { voucher_jti: claims(tomorrows().token).jti } }), 400, "VOUCHER_MISMATCH");
    await refused("tomorrow's voucher today", await send(tomorrows()), 400, "VOUCHER_WRONG_DAY");
    await pool.query(`UPDATE device_keys SET revoked_at = NOW() WHERE student_id = $1`, [sid]);
    await refused("retired key", await send(todays()), 400, "DEVICE_UNKNOWN");
    await pool.query(`UPDATE device_keys SET revoked_at = NULL WHERE student_id = $1`, [sid]);
    await refused("another phone's signature", await send(todays(), { signer: phoneKey() }), 400, "SIGNATURE_INVALID");
    const at = occurredAt();
    await refused("signed time is not the time sent", await send(todays(), { occurred_at: at, attestation: { local_time: new Date(Date.parse(at) - 60_000).toISOString() } }), 400, "ATTESTATION_MISMATCH");
    await refused("a clock gap that was not measured", await send(todays(), { attestation: { offset_at_issue_ms: claims(todays().token).offset_ms + 5_000 } }), 400, "ATTESTATION_MISMATCH");
    const tampered = Buffer.from(photo);
    tampered[tampered.length - 3] ^= 0xff;
    await refused("a tampered photo", await send(todays(), { photo: tampered }), 400, "PHOTO_ALTERED");
    await refused("the check not finished", await send(todays(), { completed: [] }), 400, "CHECK_INCOMPLETE");
    await refused("no clock at sending", await send(todays(), { fields: { client_sent_at: null } }), 400, "CLOCK_MISSING");
    assert.deepEqual(await logs(), [], "no refusal added a log");
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM offline_vouchers WHERE student_id = $1 AND used_at IS NOT NULL`, [sid])).rows[0].n, 0, "nor spent a voucher");

    // Accepted, even though the phone asked for vouchers again meanwhile (it
    // does so the moment the connection is back, as the time-in is sent):
    // the photo, the check, the record, the voucher spent and the counter kept.
    await vouchers();
    const accepted = await send(todays());
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.deepEqual([accepted.body.attested, accepted.body.clock_moved], [true, false]);
    const log = (await pool.query(`SELECT * FROM attendance WHERE student_id = $1`, [sid])).rows[0];
    assert.match(log.image_url, /^\/uploads\//);
    assert.equal(log.capture_method, "liveness");
    assert.equal(log.recorded_offline, true);
    assert.equal(log.liveness_checks.offline, true);
    assert.equal(log.offline_attestation.clock_moved, false);
    assert.equal(log.offline_attestation.counter, counter);
    const spent = (await pool.query(`SELECT used_at, attendance_id FROM offline_vouchers WHERE jti = $1`, [claims(todays().token).jti])).rows[0];
    assert.ok(spent.used_at);
    assert.equal(spent.attendance_id, log.id);
    assert.equal(Number((await pool.query(`SELECT counter FROM device_keys WHERE key_id = $1 AND student_id = $2`, [keyId, sid])).rows[0].counter), counter);

    // A replay: the same request again is the first answer; another request for the day is refused.
    const again = await send(todays(), { requestId: accepted.requestId, counter });
    assert.equal(again.status, 200);
    assert.equal(again.body.replayed, true);
    await refused("a second time-in for the day", await send(todays()), 409, "DAY_HAS_LOG");
    assert.equal((await logs()).length, 1);

    // The supervisor sees it attested, and it cannot be verified in a batch.
    const list = await jsonRequest(`/api/supervisor/attendance/${encodeURIComponent(supervisor.supervisor.supervisor_id)}`, { headers: authHeaders(supervisor.token) });
    const seen = list.body.attendance.find((entry) => entry.id === log.id);
    assert.equal(seen.offline_time_in, true);
    assert.equal(seen.offline_attestation.clock_moved, false);
    await pool.query(`UPDATE attendance SET time_out = time_in + INTERVAL '8 hours', hours = 8 WHERE id = $1`, [log.id]);
    const batch = await jsonRequest(`/api/attendance/${log.id}/status`, jsonBody(supervisor.token, "PATCH", { status: "Verified" }));
    assert.equal(batch.response.status, 409);
    assert.equal(batch.body.code, "CONFIRM_OFFLINE_TIME_IN");
    assert.match(batch.body.message, /its time comes from the phone/);

    // A spent voucher, once the day is free again: refused.
    await pool.query(`DELETE FROM attendance WHERE id = $1`, [log.id]);
    await refused("a spent voucher", await send(todays()), 409, "VOUCHER_USED");

    // A counter used before, on a fresh voucher: refused.
    issued = await vouchers();
    const lastAccepted = Number((await pool.query(`SELECT counter FROM device_keys WHERE key_id = $1 AND student_id = $2`, [keyId, sid])).rows[0].counter);
    await refused("a reused counter", await send(todays(), { counter: lastAccepted }), 409, "COUNTER_REPLAY");

    // A clock moved while offline: accepted, flagged, both gaps kept, the supervisor told.
    const moved = await send(todays(), { clockAheadMs: 10 * 60 * 1000 });
    assert.equal(moved.status, 201, JSON.stringify(moved.body));
    assert.equal(moved.body.clock_moved, true);
    const flagged = (await pool.query(`SELECT offline_attestation, clock_skew_seconds FROM attendance WHERE student_id = $1`, [sid])).rows[0];
    assert.equal(flagged.offline_attestation.clock_moved, true);
    assert.ok(flagged.offline_attestation.clock_gap_at_sync_seconds >= 590);
    assert.ok(Math.abs(flagged.offline_attestation.clock_gap_at_issue_seconds) <= 5);
    const told = await pool.query(`SELECT message FROM notifications WHERE supervisor_id = $1 AND message LIKE 'Attest Check%' ORDER BY id DESC LIMIT 1`, [supervisor.supervisor.supervisor_id]);
    assert.match(told.rows[0].message, /clock was changed while it was offline/);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE message LIKE 'Attest Check%'`);
    await pool.query(`DELETE FROM offline_vouchers WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
    await pool.end();
  }
});

/*
|--------------------------------------------------------------------------
| Iteration 5: rejection modes, the redo window, appeals
|--------------------------------------------------------------------------
*/


test("the window to retake a rejected photo: at Back from lunch, or 60 minutes once lunch is over", () => {
  require("tsx/cjs");
  const { redoWindow, REDO_MINUTES_AFTER_LUNCH } = require("../src/services/photoRedo.ts");
  assert.equal(REDO_MINUTES_AFTER_LUNCH, 60);
  assert.deepEqual(redoWindow({ break_time: null, break_end_time: null }), { closes: "back-from-lunch" }, "before lunch");
  assert.deepEqual(redoWindow({ break_time: "x", break_end_time: null }), { closes: "back-from-lunch" }, "during lunch");
  assert.deepEqual(redoWindow({ break_time: "x", break_end_time: "y" }), { closes: "minutes", minutes: 60 }, "after lunch");
});

test("rejecting a time-in photo: today's open log only, a reason, the log stays open, and the student retakes it with the strict check", async (t) => {
  // Without a token, and for the wrong role.
  assert.equal((await jsonRequest("/api/attendance/1/reject-time-in", { method: "POST" })).response.status, 401);
  assert.equal((await jsonRequest("/api/attendance/1/reject-time-in", jsonBody(studentToken, "POST", { reason: "x" }))).response.status, 403);
  assert.equal((await jsonRequest("/api/attendance/1/photo-redo", { method: "POST", headers: authHeaders(coordinatorToken) })).response.status, 403);
  if (needsWrites(t)) return;
  const f = await rejectionFixture("REDO");
  try {
    const today = await f.log();
    // A reason is required; only today's open log with a photo.
    assert.equal((await f.rejectPhoto(today, "bad")).response.status, 400);
    const yesterday = await f.log({ daysAgo: 1 });
    assert.equal((await f.rejectPhoto(yesterday)).body.code, "NOT_OPEN_TODAY");
    const otherStudent = await f.log({ daysAgo: 2, open: false });
    assert.equal((await f.rejectPhoto(otherStudent)).body.code, "NOT_OPEN_TODAY");
    await f.pool.query(`UPDATE attendance SET image_url = NULL WHERE id = $1`, [today]);
    assert.equal((await f.rejectPhoto(today)).body.code, "NO_PHOTO");
    await f.pool.query(`UPDATE attendance SET image_url = '/uploads/rejected-photo.jpg' WHERE id = $1`, [today]);

    // Before lunch: it closes at Back from lunch. The log stays open and Pending.
    const rejected = await f.rejectPhoto(today);
    assert.equal(rejected.response.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.closes, "back-from-lunch");
    let log = await f.row(today);
    assert.deepEqual([log.status, log.time_out, log.rejection_scope, log.photo_redo_status, log.photo_redo_due_at], ["Pending", null, "time_in", "required", null]);
    assert.equal((await f.rejectPhoto(today)).body.code, "REDO_ALREADY_REQUIRED");
    const told = await f.pool.query(`SELECT message FROM notifications WHERE student_id = $1 AND title = 'Time-in photo rejected'`, [f.sid]);
    assert.match(told.rows[0].message, /before you tap End break/);
    assert.match(told.rows[0].message, /your hours still count/);

    // The student's own list says so.
    const mine = (await jsonRequest(`/api/attendance/${f.sid}`, { headers: authHeaders(f.mine.token) })).body.attendance.find((entry) => entry.id === today);
    assert.deepEqual([mine.photo_redo_status, mine.photo_rejection_reason], ["required", "The face is out of the frame."]);

    // Retaking it: only on the log that needs it, and only with the strict check.
    const redo = (id, ticket, report) => {
      const form = new FormData();
      form.set("image", new Blob([sampleFiles.jpg], { type: "image/jpeg" }), "redo.jpg");
      form.set("liveness_ticket", ticket);
      form.set("liveness_report", JSON.stringify(report));
      return jsonRequest(`/api/attendance/${id}/photo-redo`, { method: "POST", headers: authHeaders(f.mine.token), body: form });
    };
    const challenge = async () => (await jsonRequest("/api/attendance/liveness-challenge", { method: "POST", headers: authHeaders(f.mine.token) })).body;
    assert.equal((await redo(yesterday, "x", {})).body.code, "REDO_NOT_REQUIRED");
    await f.pool.query(`UPDATE students SET liveness_strict = FALSE WHERE student_id = $1`, [f.sid]);
    const easy = await challenge();
    assert.equal((await redo(today, easy.ticket, { completed: easy.prompts, flash: "skipped" })).body.code, "STRICT_CHECK_REQUIRED");
    await f.pool.query(`UPDATE students SET liveness_strict = TRUE WHERE student_id = $1`, [f.sid]);
    const hard = await challenge();
    assert.equal(hard.level, "strict");
    assert.equal((await redo(today, hard.ticket, { completed: hard.prompts, flash: "inconclusive" })).response.status, 400, "the spare is due when the light test is unclear");
    const done = await redo(today, hard.ticket, { completed: hard.prompts, flash: "passed" });
    assert.equal(done.response.status, 200, JSON.stringify(done.body));
    log = await f.row(today);
    assert.equal(log.photo_redo_status, "submitted");
    assert.equal(log.rejected_photo_path, "/uploads/rejected-photo.jpg", "the rejected photo is kept for the record");
    assert.notEqual(log.image_url, "/uploads/rejected-photo.jpg");
    assert.equal(log.liveness_checks.level, "strict");
    assert.equal((await redo(today, hard.ticket, { completed: hard.prompts, flash: "passed" })).body.code, "REDO_NOT_REQUIRED");
    const supervisorTold = await f.pool.query(`SELECT 1 FROM notifications WHERE supervisor_id = $1 AND title = 'Time-in photo retaken' AND message LIKE $2`, [f.supervisor.supervisor.supervisor_id, `%Check REDO%`]);
    assert.equal(supervisorTold.rows.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("a photo not retaken in time closes the day as absent; the supervisor may still verify it, which is audited", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { closeMissedRedos, REDO_MISSED_REASON } = require("../src/services/photoRedo.ts");
  const told = [];
  const notify = async (notification) => told.push(notification);
  const f = await rejectionFixture("MISS");
  const g = await rejectionFixture("LATE");
  const h = await rejectionFixture("OUT");
  try {
    // 1. Back from lunch closes it.
    const lunch = await f.log({ lunch: "open" });
    assert.equal((await f.rejectPhoto(lunch)).body.closes, "back-from-lunch");
    const back = await jsonRequest(`/api/attendance/${lunch}/break-end`, jsonBody(f.mine.token, "PUT", {}));
    assert.equal(back.response.status, 200, JSON.stringify(back.body));
    assert.ok((await f.row(lunch)).photo_redo_due_at, "the window closed at Back from lunch");

    // 2. After lunch: 60 minutes from the rejection.
    const after = await g.log({ lunch: "ended" });
    const late = await g.rejectPhoto(after);
    assert.equal(late.body.closes, "minutes");
    const due = (await g.pool.query(`SELECT EXTRACT(EPOCH FROM photo_redo_due_at - NOW())::int AS seconds FROM attendance WHERE id = $1`, [after])).rows[0].seconds;
    assert.ok(due > 3500 && due <= 3600, `${due} seconds`);
    await g.pool.query(`UPDATE attendance SET photo_redo_due_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [after]);

    // 3. Never after time-out.
    const out = await h.log();
    await h.rejectPhoto(out);
    await h.pool.query(`UPDATE attendance SET time_out = NOW(), hours = 3 WHERE id = $1`, [out]);

    // The minute job closes all three, once.
    const pool = localTestPool();
    try {
      assert.ok((await closeMissedRedos(pool, notify)) >= 3);
      assert.equal((await closeMissedRedos(pool, notify)), 0, "nothing is closed twice");
    } finally {
      await pool.end();
    }
    for (const [fixture, id] of [[f, lunch], [g, after], [h, out]]) {
      const log = await fixture.row(id);
      assert.deepEqual([log.status, log.photo_redo_status, log.review_notes, log.verifier_role], ["Rejected", "missed", REDO_MISSED_REASON, "system"]);
      const absence = (await fixture.pool.query(`SELECT status FROM absences WHERE student_id = $1`, [fixture.sid])).rows;
      assert.deepEqual(absence.map((row) => row.status), ["Unexcused"]);
      assert.ok(told.some((n) => n.studentId === fixture.sid && n.title === "Day marked absent"));
      assert.ok(told.some((n) => n.supervisorId && n.message.includes(`Check ${fixture === f ? "MISS" : fixture === g ? "LATE" : "OUT"}`)));
    }

    // The supervisor verifies one after all: the absence goes, and the audit says it came after a missed redo.
    const verified = await jsonRequest(`/api/attendance/${out}/status`, jsonBody(h.supervisor.token, "PATCH", { status: "Verified" }));
    assert.equal(verified.response.status, 200, JSON.stringify(verified.body));
    assert.equal((await h.pool.query(`SELECT COUNT(*)::int AS n FROM absences WHERE student_id = $1`, [h.sid])).rows[0].n, 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const audit = await h.pool.query(`SELECT action, details FROM audit_log WHERE entity_type = 'attendance' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(out)]);
    assert.equal(audit.rows[0].action, "attendance.approve");
    assert.equal(audit.rows[0].details.after_missed_photo_redo, true);
  } finally {
    await f.cleanup();
    await g.cleanup();
    await h.cleanup();
  }
});

test("a time correction tells the student the times before and after, and keeps them for an appeal", async (t) => {
  if (needsWrites(t)) return;
  const f = await rejectionFixture("TIMES");
  try {
    const id = await f.log({ daysAgo: 1, open: false });
    await f.pool.query(`UPDATE attendance SET time_in = date + TIME '08:00', break_time = NULL, break_end_time = NULL, time_out = date + TIME '17:00', hours = 9 WHERE id = $1`, [id]);
    const corrected = await jsonRequest(`/api/attendance/${id}/times`, jsonBody(f.supervisor.token, "PATCH", { time_in: "08:30", break_time: "12:00", break_end_time: "13:00", time_out: "17:00", reason: "Arrived late and took lunch." }));
    assert.equal(corrected.response.status, 200, JSON.stringify(corrected.body));
    const note = (await f.pool.query(`SELECT message FROM notifications WHERE student_id = $1 AND title = 'Attendance times corrected'`, [f.sid])).rows[0].message;
    assert.match(note, /time in 8:00 AM → 8:30 AM/);
    assert.match(note, /lunch break none → 12:00 PM/);
    assert.doesNotMatch(note, /time out/, "an unchanged time is not listed");
    assert.match(note, /appeal to the OJT coordinator within 7 days/);
    assert.deepEqual((await f.row(id)).times_before_correction, { time_in: "08:00", break_time: null, break_end_time: null, time_out: "17:00", hours: 9 });
  } finally {
    await f.cleanup();
  }
});

test("appeals: within 7 days, one open per log, withdrawn by the student, upheld or overturned by the coordinator with a note, all audited", async (t) => {
  assert.equal((await jsonRequest("/api/appeals", jsonBody(coordinatorToken, "POST", {}))).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/appeals", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/appeals?status=nonsense", { headers: authHeaders(coordinatorToken) })).response.status, 400);
  // An appeal that does not exist is not found whatever the decision says, in
  // the words an appeal outside the coordinator's scope gets (idor.test.cjs).
  const missingAppeal = await jsonRequest("/api/coordinator/appeals/999999999", jsonBody(coordinatorToken, "PUT", { decision: "maybe", note: "Looks fine." }));
  assert.equal(missingAppeal.response.status, 404);
  assert.deepEqual(missingAppeal.body, { message: "Appeal not found." });
  assert.equal((await jsonRequest("/api/appeals/abc/withdraw", jsonBody(studentToken, "POST", {}))).response.status, 404);
  if (needsWrites(t)) return;
  const f = await rejectionFixture("APPEAL");
  const appeal = (id, kind, reason = "This was not what happened that day.") =>
    jsonRequest("/api/appeals", jsonBody(f.mine.token, "POST", { attendance_id: id, kind, reason }));
  const decide = (appealId, decision, note = "Checked with the company.") =>
    jsonRequest(`/api/coordinator/appeals/${appealId}`, jsonBody(coordinatorToken, "PUT", { decision, note }));
  try {
    // Validation.
    const plain = await f.log({ daysAgo: 1, open: false });
    assert.equal((await appeal(plain, "time_correction")).body.code, "NOTHING_TO_APPEAL");
    assert.equal((await appeal(plain, "attendance_rejection", "short")).response.status, 400);
    assert.equal((await appeal(plain, "something_else")).response.status, 400);

    // A rejected day: filed, refused twice, withdrawn, filed again, overturned: verified by the coordinator.
    await f.pool.query(`UPDATE attendance SET status = 'Rejected', rejection_scope = 'attendance', review_notes = 'Not at work.', verified_at = NOW() WHERE id = $1`, [plain]);
    const first = await appeal(plain, "attendance_rejection");
    assert.equal(first.response.status, 201, JSON.stringify(first.body));
    assert.equal((await appeal(plain, "attendance_rejection")).body.code, "APPEAL_OPEN");
    assert.equal((await jsonRequest(`/api/appeals/${first.body.appeal.id}/withdraw`, jsonBody(f.mine.token, "POST", {}))).response.status, 200);
    assert.equal((await jsonRequest(`/api/appeals/${first.body.appeal.id}/withdraw`, jsonBody(f.mine.token, "POST", {}))).response.status, 404);
    const second = await appeal(plain, "attendance_rejection");
    assert.equal(second.response.status, 201);
    const listed = await jsonRequest("/api/coordinator/appeals", { headers: authHeaders(coordinatorToken) });
    const seen = listed.body.appeals.find((entry) => entry.id === second.body.appeal.id);
    assert.deepEqual([seen.kind, seen.review_notes, seen.student_name], ["attendance_rejection", "Not at work.", "Check APPEAL"]);
    // A decision that is neither, on this real open appeal.
    assert.equal((await jsonRequest(`/api/coordinator/appeals/${second.body.appeal.id}`, jsonBody(coordinatorToken, "PUT", { decision: "maybe", note: "Looks fine." }))).response.status, 400);
    assert.equal((await decide(second.body.appeal.id, "overturned", "x")).response.status, 400, "a note is required");
    const overturned = await decide(second.body.appeal.id, "overturned");
    assert.equal(overturned.response.status, 200, JSON.stringify(overturned.body));
    let log = await f.row(plain);
    assert.deepEqual([log.status, log.verifier_role], ["Verified", "coordinator"]);
    assert.match(log.review_notes, /Rejection overturned by the OJT coordinator: Checked with the company\./);
    assert.equal((await decide(second.body.appeal.id, "upheld")).response.status, 404, "decided once");

    // Too late: a correction made eight days ago.
    const old = await f.log({ daysAgo: 8, open: false });
    await f.pool.query(`UPDATE attendance SET time_corrected_at = NOW() - INTERVAL '8 days', time_correction_reason = 'Old' WHERE id = $1`, [old]);
    assert.equal((await appeal(old, "time_correction")).body.code, "APPEAL_TOO_LATE");

    // A time correction overturned: the times before it come back, with the hours.
    const corrected = await f.log({ daysAgo: 2, open: false });
    await f.pool.query(
      `UPDATE attendance SET time_in = date + TIME '09:00', break_time = NULL, break_end_time = NULL, time_out = date + TIME '17:00', hours = 8,
              time_corrected_at = NOW(), time_correction_reason = 'Late',
              times_before_correction = '{"time_in":"08:00","break_time":null,"break_end_time":null,"time_out":"17:00"}'
       WHERE id = $1`,
      [corrected]
    );
    const correction = await appeal(corrected, "time_correction");
    assert.equal((await decide(correction.body.appeal.id, "overturned")).response.status, 200);
    log = (await f.pool.query(`SELECT TO_CHAR(time_in, 'HH24:MI') AS time_in, hours, times_before_correction, time_correction_reason FROM attendance WHERE id = $1`, [corrected])).rows[0];
    assert.deepEqual([log.time_in, Number(log.hours), log.times_before_correction], ["08:00", 9, null]);
    assert.match(log.time_correction_reason, /Original times restored by the OJT coordinator/);

    // A correction made before appeals kept no earlier times: it can only be upheld.
    const legacy = await f.log({ daysAgo: 3, open: false });
    await f.pool.query(`UPDATE attendance SET time_corrected_at = NOW(), time_correction_reason = 'Old style' WHERE id = $1`, [legacy]);
    const legacyAppeal = await appeal(legacy, "time_correction");
    assert.equal((await decide(legacyAppeal.body.appeal.id, "overturned")).body.code, "LOG_CHANGED");
    assert.equal((await decide(legacyAppeal.body.appeal.id, "upheld")).response.status, 200);

    // A missed photo redo overturned: the day is open for review again, the absence gone.
    const missed = await f.log({ daysAgo: 4, open: false });
    const missedDate = (await f.pool.query(`SELECT TO_CHAR(date, 'YYYY-MM-DD') AS d FROM attendance WHERE id = $1`, [missed])).rows[0].d;
    await f.pool.query(
      `UPDATE attendance SET status = 'Rejected', rejection_scope = 'time_in', photo_rejection_reason = 'Dark', photo_rejected_at = NOW(),
              photo_redo_status = 'missed', review_notes = 'Photo not retaken in time', verifier_role = 'system', verified_at = NOW()
       WHERE id = $1`,
      [missed]
    );
    require("tsx/cjs");
    const { REDO_MISSED_ABSENCE_REASON } = require("../src/services/photoRedo.ts");
    await f.pool.query(`INSERT INTO absences (student_id, date, reason, status) VALUES ($1, $2, $3, 'Unexcused')`, [f.sid, missedDate, REDO_MISSED_ABSENCE_REASON]);
    const redoAppeal = await appeal(missed, "time_in_rejection");
    assert.equal((await decide(redoAppeal.body.appeal.id, "overturned")).response.status, 200);
    log = await f.row(missed);
    assert.deepEqual([log.status, log.photo_redo_status, log.review_notes], ["Pending", null, null]);
    assert.equal((await f.pool.query(`SELECT COUNT(*)::int AS n FROM absences WHERE student_id = $1`, [f.sid])).rows[0].n, 0);

    // Both are told; every step is in the audit log.
    const studentTold = await f.pool.query(`SELECT title FROM notifications WHERE student_id = $1 AND title IN ('Appeal accepted', 'Appeal not accepted')`, [f.sid]);
    assert.ok(studentTold.rows.length >= 4);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const actions = (await f.pool.query(
      `SELECT action FROM audit_log WHERE (entity_type = 'appeal' AND entity_id = ANY($1::text[])) OR (entity_type = 'attendance' AND entity_id = $2 AND action LIKE 'appeal.%')`,
      [[first.body.appeal.id, second.body.appeal.id, legacyAppeal.body.appeal.id].map(String), String(plain)]
    )).rows.map((row) => row.action);
    for (const action of ["appeal.file", "appeal.withdraw", "appeal.overturn", "appeal.uphold"]) assert.ok(actions.includes(action), `${action} in ${actions}`);
  } finally {
    await f.pool.query(`DELETE FROM attendance_appeals WHERE student_id = $1`, [f.sid]);
    await f.cleanup();
  }
});

test("the coordinator's student record shows a rejected time-in photo in the log's reviewer note, unhighlighted", async (t) => {
  if (needsWrites(t)) return;
  const f = await rejectionFixture("RECORD");
  try {
    const today = await f.log();
    assert.equal((await f.rejectPhoto(today, "The photo shows the ceiling.")).response.status, 200);
    const overview = await jsonRequest(`/api/coordinator/students/${f.sid}/overview`, { headers: authHeaders(coordinatorToken) });
    assert.equal(overview.response.status, 200);
    const entry = overview.body.attendance.find((row) => row.id === today);
    assert.equal(entry.status, "Pending");
    assert.equal(entry.review_notes, "Time-in photo rejected: The photo shows the ceiling. A new photo is due.");
  } finally {
    await f.cleanup();
  }
});

test("a photo rejection can be taken back by its supervisor for 15 minutes, while no new photo was taken", async (t) => {
  assert.equal((await jsonRequest("/api/attendance/1/reject-time-in/undo", jsonBody(studentToken, "POST", {}))).response.status, 403);
  if (needsWrites(t)) return;
  const f = await rejectionFixture("UNDO");
  try {
    const undo = (id) => jsonRequest(`/api/attendance/${id}/reject-time-in/undo`, jsonBody(f.supervisor.token, "POST", {}));
    const today = await f.log();
    assert.equal((await undo(today)).response.status, 409, "nothing to take back yet");
    assert.equal((await f.rejectPhoto(today)).response.status, 200);
    assert.equal((await f.pool.query(`SELECT liveness_strict FROM students WHERE student_id = $1`, [f.sid])).rows[0].liveness_strict, true);

    const undone = await undo(today);
    assert.equal(undone.response.status, 200, JSON.stringify(undone.body));
    const log = await f.row(today);
    assert.deepEqual(
      [log.rejection_scope, log.photo_rejection_reason, log.photo_redo_status, log.photo_rejected_at, log.status],
      [null, null, null, null, "Pending"]
    );
    assert.equal((await f.pool.query(`SELECT liveness_strict FROM students WHERE student_id = $1`, [f.sid])).rows[0].liveness_strict, false);
    assert.equal((await f.pool.query(`SELECT 1 FROM notifications WHERE student_id = $1 AND title = 'Time-in photo accepted after all'`, [f.sid])).rows.length, 1);
    assert.equal((await undo(today)).response.status, 409, "once");

    // After 15 minutes, or once a new photo was taken: an appeal remains instead.
    assert.equal((await f.rejectPhoto(today)).response.status, 200);
    await f.pool.query(`UPDATE attendance SET photo_rejected_at = NOW() - INTERVAL '16 minutes' WHERE id = $1`, [today]);
    assert.equal((await undo(today)).response.status, 409);
    await f.pool.query(`UPDATE attendance SET photo_rejected_at = NOW(), photo_redo_status = 'submitted' WHERE id = $1`, [today]);
    assert.equal((await undo(today)).response.status, 409);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const audit = await f.pool.query(`SELECT 1 FROM audit_log WHERE action = 'attendance.reject_time_in_undo' AND entity_id = $1`, [String(today)]);
    assert.equal(audit.rows.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("the student is reminded once, 15 minutes before a set redo deadline", async (t) => {
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { remindRedoDeadlines } = require("../src/services/photoRedo.ts");
  const told = [];
  const f = await rejectionFixture("REMIND");
  const g = await rejectionFixture("LATER");
  const h = await rejectionFixture("LUNCH");
  try {
    const soon = await f.log({ lunch: "ended" });
    const later = await g.log({ lunch: "ended" });
    const atLunch = await h.log({ lunch: "open" });
    for (const [fixture, id] of [[f, soon], [g, later], [h, atLunch]]) assert.equal((await fixture.rejectPhoto(id)).response.status, 200);
    await f.pool.query(`UPDATE attendance SET photo_redo_due_at = NOW() + INTERVAL '10 minutes' WHERE id = $1`, [soon]);
    await g.pool.query(`UPDATE attendance SET photo_redo_due_at = NOW() + INTERVAL '30 minutes' WHERE id = $1`, [later]);
    const pool = localTestPool();
    try {
      await remindRedoDeadlines(pool, async (notification) => told.push(notification));
      await remindRedoDeadlines(pool, async (notification) => told.push(notification));
    } finally {
      await pool.end();
    }
    const mine = (sid) => told.filter((notification) => notification.studentId === sid);
    assert.equal(mine(f.sid).length, 1, "reminded once");
    assert.match(mine(f.sid)[0].message, /due by \d{1,2}:\d{2} (AM|PM)/);
    assert.equal(mine(g.sid).length, 0, "not yet");
    assert.equal(mine(h.sid).length, 0, "a window that closes at Back from lunch has no set end");
  } finally {
    await f.cleanup();
    await g.cleanup();
    await h.cleanup();
  }
});

test("messages: who may write to whom, the To line, a thread opened from its notification, replies and read marks", async (t) => {
  for (const [method, path] of [["POST", "/api/messages"], ["GET", "/api/messages/threads/1"], ["POST", "/api/messages/threads/1"], ["GET", "/api/messages/recipient/student/x"]]) {
    assert.equal((await jsonRequest(path, { method })).response.status, 401, `${method} ${path}`);
  }
  if (needsWrites(t)) return;
  const f = await rejectionFixture("MSG");
  const bcrypt = require("bcryptjs");
  const stranger = `MSG-STRANGER-${Date.now()}`;
  const strangerEmail = `${stranger.toLowerCase()}@rejection.test`;
  await f.pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, $2, $3, 'Stranger Intern', TRUE, (SELECT id FROM campuses WHERE code = 'LN'))`, [stranger, strangerEmail, await bcrypt.hash("Rejection123!", 4)]);
  const strangerLogin = await login("student", strangerEmail, "Rejection123!");
  const supervisorId = String(f.supervisor.supervisor.supervisor_id);
  const send = (token, payload) => jsonRequest("/api/messages", jsonBody(token, "POST", payload));
  const toSupervisor = { to_role: "supervisor", to_id: supervisorId, subject: "A question about my OJT", body: "Can I start at nine tomorrow?" };
  try {
    // The To line: their own supervisor and the coordinator, not another intern, not themselves.
    const line = await jsonRequest(`/api/messages/recipient/supervisor/${supervisorId}`, { headers: authHeaders(f.mine.token) });
    assert.equal(line.response.status, 200);
    assert.equal(line.body.recipient.name, f.supervisor.supervisor.name);
    assert.equal((await jsonRequest(`/api/messages/recipient/coordinator/${coordinator.coordinator_id}`, { headers: authHeaders(f.mine.token) })).response.status, 200);
    assert.equal((await jsonRequest(`/api/messages/recipient/student/${stranger}`, { headers: authHeaders(f.mine.token) })).response.status, 403);
    assert.equal((await jsonRequest(`/api/messages/recipient/student/${f.sid}`, { headers: authHeaders(f.mine.token) })).response.status, 403, "not to oneself");
    assert.equal((await jsonRequest(`/api/messages/recipient/admin/1`, { headers: authHeaders(f.mine.token) })).response.status, 404);

    // Refusals: another supervisor's intern, an empty or too long body, no subject, an unreadable context.
    assert.equal((await send(strangerLogin.token, toSupervisor)).response.status, 403, "a student writes only to their own supervisor");
    assert.equal((await send(f.supervisor.token, { ...toSupervisor, to_role: "student", to_id: stranger })).response.status, 403, "a supervisor writes only to their own interns");
    assert.equal((await send(f.mine.token, { ...toSupervisor, body: " " })).response.status, 400);
    assert.equal((await send(f.mine.token, { ...toSupervisor, body: "x".repeat(4001) })).response.status, 400);
    assert.equal((await send(f.mine.token, { ...toSupervisor, subject: "" })).response.status, 400);
    assert.equal((await send(f.mine.token, { ...toSupervisor, context_type: "payroll", context_id: "1" })).response.status, 400);

    // Sent: stored, and the supervisor is notified with a link that opens it to reply. Email is off here.
    const sent = await send(f.mine.token, { ...toSupervisor, body: "x".repeat(4000), context_type: "attendance", context_id: "12", context_label: "Attendance log, today" });
    assert.equal(sent.response.status, 201, JSON.stringify(sent.body));
    assert.equal(sent.body.email_status, "off");
    assert.equal(sent.body.message, "Delivered in INTERNet. Email is not switched on.");
    const threadId = sent.body.thread_id;
    const note = await f.pool.query(`SELECT title, message FROM notifications WHERE supervisor_id = $1 AND link = $2`, [supervisorId, `/supervisor/dashboard?thread=${threadId}`]);
    assert.equal(note.rows.length, 1);
    assert.equal(note.rows[0].title, "New message");
    assert.equal(note.rows[0].message.includes("x".repeat(200)), false, "the notification does not carry the whole message");

    // Only the two people in it can open it; opening it marks it read.
    assert.equal((await jsonRequest(`/api/messages/threads/${threadId}`, { headers: authHeaders(strangerLogin.token) })).response.status, 404);
    assert.equal((await jsonRequest(`/api/messages/threads/${threadId}`, jsonBody(strangerLogin.token, "POST", { body: "Me too." }))).response.status, 404);
    const opened = await jsonRequest(`/api/messages/threads/${threadId}`, { headers: authHeaders(f.supervisor.token) });
    assert.equal(opened.response.status, 200);
    assert.equal(opened.body.thread.context_label, "Attendance log, today");
    assert.equal(opened.body.with.id, f.sid);
    assert.equal(opened.body.messages.length, 1);
    assert.equal(opened.body.messages[0].mine, false);
    assert.equal(opened.body.messages[0].delivery, undefined, "how it was emailed is the sender's to see");
    const read = await f.pool.query(`SELECT read_at FROM messages WHERE thread_id = $1`, [threadId]);
    assert.notEqual(read.rows[0].read_at, null);

    // A reply goes back to the student, whose notification opens the same thread.
    const reply = await jsonRequest(`/api/messages/threads/${threadId}`, jsonBody(f.supervisor.token, "POST", { body: "Yes, nine is fine." }));
    assert.equal(reply.response.status, 201);
    assert.equal((await f.pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE student_id = $1 AND link = $2`, [f.sid, `/student/dashboard?thread=${threadId}`])).rows[0].n, 1);
    const mine = await jsonRequest(`/api/messages/threads/${threadId}`, { headers: authHeaders(f.mine.token) });
    assert.deepEqual(mine.body.messages.map((m) => m.mine), [true, false]);
    assert.equal(mine.body.messages[0].delivery, "Delivered in INTERNet. Email is not switched on.");

    // The coordinator may write to any student; replies follow a change of supervisor.
    const fromCoordinator = await send(coordinatorToken, { to_role: "student", to_id: stranger, subject: "About your OJT", body: "Please see me on Monday." });
    assert.equal(fromCoordinator.response.status, 201);
    assert.equal((await jsonRequest(`/api/messages/threads/${fromCoordinator.body.thread_id}`, jsonBody(strangerLogin.token, "POST", { body: "I will." }))).response.status, 201);
    await f.pool.query(`UPDATE students SET supervisor_id = NULL WHERE student_id = $1`, [f.sid]);
    assert.equal((await jsonRequest(`/api/messages/threads/${threadId}`, jsonBody(f.supervisor.token, "POST", { body: "One more thing." }))).response.status, 403);
  } finally {
    await f.pool.query(`DELETE FROM notifications WHERE link LIKE '%?thread=%' AND (supervisor_id = $1 OR student_id IN ($2, $3) OR coordinator_id = $4)`, [supervisorId, f.sid, stranger, coordinator.coordinator_id]);
    await f.pool.query(`DELETE FROM message_threads WHERE $1 IN (party_a_id, party_b_id) OR $2 IN (party_a_id, party_b_id)`, [f.sid, stranger]);
    await f.pool.query(`DELETE FROM students WHERE student_id = $1`, [stranger]);
    await f.cleanup();
  }
});

test("messages: ten a day for each sender, new messages and replies alike", async (t) => {
  if (needsWrites(t)) return;
  const f = await rejectionFixture("MSGLIMIT");
  const supervisorId = String(f.supervisor.supervisor.supervisor_id);
  try {
    const first = await jsonRequest("/api/messages", jsonBody(f.mine.token, "POST", { to_role: "supervisor", to_id: supervisorId, subject: "One", body: "The first of the day." }));
    assert.equal(first.response.status, 201);
    // Nine more already sent today.
    await f.pool.query(
      `INSERT INTO messages (thread_id, sender_role, sender_id, recipient_role, recipient_id, body)
       SELECT $1, 'student', $2, 'supervisor', $3, 'Earlier today' FROM generate_series(1, 9)`,
      [first.body.thread_id, f.sid, supervisorId]
    );
    const eleventh = await jsonRequest("/api/messages", jsonBody(f.mine.token, "POST", { to_role: "supervisor", to_id: supervisorId, subject: "Eleven", body: "One too many." }));
    assert.equal(eleventh.response.status, 429);
    assert.equal(eleventh.body.code, "MESSAGE_LIMIT");
    assert.equal((await jsonRequest(`/api/messages/threads/${first.body.thread_id}`, jsonBody(f.mine.token, "POST", { body: "And a reply." }))).response.status, 429);
    // Yesterday's do not count.
    await f.pool.query(`UPDATE messages SET created_at = created_at - INTERVAL '1 day' WHERE sender_id = $1`, [f.sid]);
    assert.equal((await jsonRequest(`/api/messages/threads/${first.body.thread_id}`, jsonBody(f.mine.token, "POST", { body: "A new day." }))).response.status, 201);
    // The supervisor's allowance is their own.
    assert.equal((await jsonRequest(`/api/messages/threads/${first.body.thread_id}`, jsonBody(f.supervisor.token, "POST", { body: "Noted." }))).response.status, 201);
  } finally {
    await f.pool.query(`DELETE FROM notifications WHERE link LIKE '%?thread=%' AND (supervisor_id = $1 OR student_id = $2)`, [supervisorId, f.sid]);
    await f.pool.query(`DELETE FROM message_threads WHERE $1 IN (party_a_id, party_b_id)`, [f.sid]);
    await f.cleanup();
  }
});

test("a message email comes from SMTP_FROM with Reply-To set to the sender, as routine mail below password resets", async () => {
  require("tsx/cjs");
  const { sendThroughApi } = require("../src/services/mailer.ts");
  const env = { EMAIL_PROVIDER: "resend", EMAIL_API_KEY: "re_key", SMTP_FROM: "INTERNet <no-reply@example.com>" };
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({}) };
  };
  await sendThroughApi({ to: "sup@example.com", subject: "[INTERNet] A question", text: "Hi", replyTo: "intern@example.com" }, { env, fetcher });
  await sendThroughApi({ to: "sup@example.com", subject: "Reset", text: "Hi" }, { env, fetcher });
  assert.equal(calls[0].from, env.SMTP_FROM);
  assert.equal(calls[0].reply_to, "intern@example.com");
  assert.equal("reply_to" in calls[1], false, "only when there is someone to reply to");
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/routes/messages.ts"), "utf8");
  assert.match(source, /kind: "routine"/);
});

test("every kind of record the server's notifications name opens a real page in every portal (contract)", () => {
  require("tsx/cjs");
  const fs = require("node:fs");
  const path = require("node:path");
  const { resolveNotificationTarget, portalOf, NOTIFICATIONS_PAGE } = require("../../my-pwa/src/lib/notificationTargets.ts");

  // What the server emits: every `entity: { type: "…" }` in its source.
  const emitted = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.ts$/.test(entry.name)) {
        for (const match of fs.readFileSync(full, "utf8").matchAll(/entity: \{ type: "([a-z_]+)"/g)) emitted.add(match[1]);
      }
    }
  };
  walk(path.join(__dirname, "../src"));
  for (const kind of ["attendance", "absence", "task", "document", "journal", "complaint", "student", "message"]) {
    assert.ok(emitted.has(kind), `the server still emits ${kind}`);
  }

  // The app's pages, from its routes ("/supervisor/interns/:studentId" matches any one segment there).
  const app = fs.readFileSync(path.join(__dirname, "../../my-pwa/src/App.tsx"), "utf8");
  const routes = [...app.matchAll(/path="(\/[^"]*)"/g)].map((match) =>
    new RegExp(`^${match[1].replace(/:[A-Za-z]+/g, "[^/]+")}$`)
  );
  const isPage = (link) => routes.some((route) => route.test(link.split("?")[0]));

  for (const role of ["student", "supervisor", "coordinator"]) {
    for (const kind of emitted) {
      const { path: opened, icon } = resolveNotificationTarget(role, { title: "Something happened", type: "general", link: null, entity_type: kind, entity_id: "42" });
      assert.ok(opened, `${role} has a page for ${kind}`);
      assert.equal(portalOf(opened), role, `${role}: ${kind} opens ${opened}, a page of this portal`);
      assert.ok(isPage(opened), `${role}: ${kind} opens ${opened}, which is a route of the app`);
      assert.notEqual(opened, NOTIFICATIONS_PAGE[role]);
      assert.equal(typeof icon, "string");
    }
  }

  // The stored link is used only when it is a page of this portal.
  const resolve = (role, item) => resolveNotificationTarget(role, { title: "x", type: "general", ...item }).path;
  assert.equal(resolve("supervisor", { link: "/supervisor/dashboard?focus=task-9", entity_type: "task", entity_id: "9" }), "/supervisor/dashboard?focus=task-9");
  assert.equal(resolve("supervisor", { link: "/daily-log", entity_type: "attendance", entity_id: "5" }), "/supervisor/attendance?focus=attendance-5", "a student page is not followed by a supervisor");
  assert.equal(resolve("student", { link: "/coordinator/students/1" }), null, "nor a coordinator page by a student");
  assert.equal(resolve("coordinator", { link: "//evil.example/x" }), null);
  assert.equal(resolve("student", { link: "/notifications" }), null, "the list itself is not a destination");
  // Records: the page shows the one meant.
  assert.equal(resolve("student", { entity_type: "attendance", entity_id: "7" }), "/daily-log?focus=attendance-7");
  assert.equal(resolve("supervisor", { entity_type: "student", entity_id: "2021-0001" }), "/supervisor/interns/2021-0001");
  assert.equal(resolve("coordinator", { entity_type: "message", entity_id: "3" }), "/coordinator/dashboard?thread=3");
  assert.equal(resolve("supervisor", { entity_type: "attendance", entity_id: "1; drop" }), null, "an id that is not an id is not used");
  // Older notifications, by their words; and nothing when the words name no page.
  assert.equal(resolve("supervisor", { title: "New document uploaded" }), "/supervisor/documents");
  assert.equal(resolve("student", { title: "Task revision requested" }), "/task");
  assert.equal(resolve("coordinator", { title: "New concern filed" }), "/coordinator/resolution");
  assert.equal(resolve("student", { title: "Hello" }), null);
  assert.equal(resolve("supervisor", { title: "Notice", type: "announcement" }), "/supervisor/announcements");
});

test("old notifications get a link only where their title names one page", async (t) => {
  require("tsx/cjs");
  const { backfillLink } = require("../src/services/notificationLinks.ts");
  assert.equal(backfillLink("supervisor", "info", "New document uploaded"), "/supervisor/documents");
  assert.equal(backfillLink("student", "attendance", "Attendance verified"), "/daily-log");
  assert.equal(backfillLink("coordinator", "info", "New concern filed"), "/coordinator/complaints");
  assert.equal(backfillLink("student", "info", "Hello there"), null, "the list is not a link worth storing");
  assert.equal(backfillLink("supervisor", "message", "New message"), null, "a message needs its thread");
  if (needsWrites(t)) return;

  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const supervisorId = String(supervisor.supervisor.supervisor_id);
  const rows = (await pool.query(
    `INSERT INTO notifications (supervisor_id, title, message, type, is_read)
     VALUES ($1, 'New document uploaded', 'Backfill check A', 'info', TRUE),
            ($1, 'Hello there', 'Backfill check B', 'info', TRUE)
     RETURNING id`,
    [supervisorId]
  )).rows.map((row) => row.id);
  const run = (...args) => runBackendScript("backfill-notification-links.ts", ...args);
  const links = async () => (await pool.query(`SELECT link FROM notifications WHERE id = ANY($1::int[]) ORDER BY id`, [rows])).rows.map((row) => row.link);
  try {
    const dry = run();
    assert.match(dry, /Dry run: nothing was changed/);
    assert.deepEqual(await links(), [null, null], "a dry run writes nothing");
    const written = run("--confirm");
    assert.match(written, /links written/);
    assert.deepEqual(await links(), ["/supervisor/documents", null]);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE id = ANY($1::int[])`, [rows]);
    await pool.end();
  }
});

test("account details: one's own through /api/me/profile, each role only its own fields, checked", async (t) => {
  for (const method of ["GET", "PUT"]) {
    assert.equal((await jsonRequest("/api/me/profile", { method })).response.status, 401);
  }
  // A student keeps only how they prefer to be reached.
  const mine = await jsonRequest("/api/me/profile", { headers: authHeaders(studentToken) });
  assert.equal(mine.response.status, 200);
  assert.deepEqual(Object.keys(mine.body.details).sort(), ["email", "id", "name", "preferred_contact"]);
  assert.equal((await jsonRequest("/api/me/profile", jsonBody(studentToken, "PUT", { position: "Boss" }))).response.status, 400);
  assert.equal((await jsonRequest("/api/me/profile", jsonBody(studentToken, "PUT", { preferred_contact: "pigeon" }))).response.status, 400);
  assert.equal((await jsonRequest("/api/me/profile", jsonBody(studentToken, "PUT", {}))).response.status, 400);
  if (needsWrites(t)) return;

  const supervisor = await supervisorSession();
  const before = (await jsonRequest("/api/me/profile", { headers: authHeaders(supervisor.token) })).body.details;
  try {
    assert.equal((await jsonRequest("/api/me/profile", jsonBody(supervisor.token, "PUT", { mobile_number: "call me" }))).response.status, 400);
    assert.equal((await jsonRequest("/api/me/profile", jsonBody(supervisor.token, "PUT", { show_mobile: "yes" }))).response.status, 400);
    assert.equal((await jsonRequest("/api/me/profile", jsonBody(supervisor.token, "PUT", { employee_number: "1" }))).response.status, 400, "a coordinator's field");
    const saved = await jsonRequest("/api/me/profile", jsonBody(supervisor.token, "PUT", {
      position: "  IT Manager ", office_hours: "Mon to Fri, 9 AM to 4 PM", mobile_number: "0917 123 4567", show_mobile: false, preferred_contact: "message",
    }));
    assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.details.position, "IT Manager");

    // The intern's Profile card: position and hours, and the mobile only once it is shown.
    const card = async () => (await jsonRequest(`/api/students/${encodeURIComponent(student.student_id)}/profile`, { headers: authHeaders(studentToken) })).body.supervisor;
    if (sameIdLoose((await card())?.supervisor_id, supervisor.supervisor.supervisor_id)) {
      assert.equal((await card()).position, "IT Manager");
      assert.equal((await card()).mobile, null, "not shown until they choose to");
      await jsonRequest("/api/me/profile", jsonBody(supervisor.token, "PUT", { show_mobile: true }));
      assert.equal((await card()).mobile, "0917 123 4567");
    }
  } finally {
    const restore = Object.fromEntries(["position", "office_hours", "mobile_number", "show_mobile", "preferred_contact"].map((key) => [key, before[key] ?? (key === "show_mobile" ? false : null)]));
    await jsonRequest("/api/me/profile", jsonBody(supervisor.token, "PUT", restore));
  }
});

function sameIdLoose(a, b) {
  return a !== undefined && a !== null && String(a) === String(b);
}

test("the coordinator edits someone else's details; the audit log names the fields, never what they say", async (t) => {
  const supervisor = await supervisorSession();
  const path = `/api/coordinator/people/supervisor/${encodeURIComponent(supervisor.supervisor.supervisor_id)}/details`;
  assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403);
  assert.equal((await jsonRequest(path, jsonBody(studentToken, "PUT", { position: "x" }))).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/people/admin/1/details", { headers: authHeaders(coordinatorToken) })).response.status, 404);
  assert.equal((await jsonRequest("/api/coordinator/people/supervisor/NOPE-0000/details", { headers: authHeaders(coordinatorToken) })).response.status, 404);
  const read = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
  assert.equal(read.response.status, 200);
  assert.ok("work_phone" in read.body.details);
  // A coordinator's own form offers the colleges.
  const coordinatorPath = `/api/coordinator/people/coordinator/${encodeURIComponent(coordinator.coordinator_id)}/details`;
  assert.ok(Array.isArray((await jsonRequest(coordinatorPath, { headers: authHeaders(coordinatorToken) })).body.colleges));
  assert.equal((await jsonRequest(coordinatorPath, jsonBody(coordinatorToken, "PUT", { college_id: 99999999 }))).response.status, 400);
  if (needsWrites(t)) return;

  const pool = localTestPool();
  const before = read.body.details.work_phone;
  try {
    const saved = await jsonRequest(path, jsonBody(coordinatorToken, "PUT", { work_phone: "(075) 522 0000", office_hours: read.body.details.office_hours ?? null }));
    assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.changed, before === "(075) 522 0000" ? [] : ["work_phone"], "only what changed");
    // The audit row is written just after the answer is sent: wait for it.
    let audit;
    for (let i = 0; i < 20 && !audit?.rows.length; i += 1) {
      if (i) await new Promise((resolve) => setTimeout(resolve, 100));
      audit = await pool.query(
        `SELECT action, entity_type, entity_id, details FROM audit_log
         WHERE action = 'account.details_edit' AND entity_id = $1 ORDER BY id DESC LIMIT 1`,
        [String(supervisor.supervisor.supervisor_id)]
      );
    }
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].entity_type, "supervisor");
    assert.equal(JSON.stringify(audit.rows[0].details).includes("522 0000"), false, "never the value");
  } finally {
    await jsonRequest(path, jsonBody(coordinatorToken, "PUT", { work_phone: before ?? null }));
    await pool.end();
  }
});

test("companies keep industry, website and HR contact; a company's page and a supervisor's page; the Resolution Center count", async (t) => {
  const count = await jsonRequest("/api/coordinator/resolution/count", { headers: authHeaders(coordinatorToken) });
  assert.equal(count.response.status, 200);
  assert.equal(count.body.count, count.body.concerns + count.body.appeals);
  assert.equal(count.body.older_than_days, 7);
  assert.equal((await jsonRequest("/api/coordinator/resolution/count", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/company-records/abc/page", { headers: authHeaders(coordinatorToken) })).response.status, 404);
  assert.equal((await jsonRequest("/api/coordinator/supervisors/NOPE-0000/page", { headers: authHeaders(coordinatorToken) })).response.status, 404);
  const supervisor = await supervisorSession();
  const page = await jsonRequest(`/api/coordinator/supervisors/${encodeURIComponent(supervisor.supervisor.supervisor_id)}/page`, { headers: authHeaders(coordinatorToken) });
  assert.equal(page.response.status, 200);
  assert.equal(page.body.supervisor.name, supervisor.supervisor.name);
  assert.ok(Array.isArray(page.body.interns));
  if (needsWrites(t)) return;

  const path = "/api/coordinator/company-records";
  const name = `Page Check ${Date.now()}`;
  assert.equal((await jsonRequest(path, jsonBody(coordinatorToken, "POST", { name, website: "not a site" }))).response.status, 400);
  const created = await jsonRequest(path, jsonBody(coordinatorToken, "POST", { name, industry: "Software", website: "https://example.com", hr_contact: "HR Desk" }));
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  const id = created.body.company.id;
  const pool = localTestPool();
  try {
    assert.equal(created.body.company.industry, "Software");
    // An edit that leaves them out keeps them (an older form does not wipe them).
    assert.equal((await jsonRequest(`${path}/${id}`, jsonBody(coordinatorToken, "PUT", { name, slots: 3 }))).response.status, 200);
    const companyPage = await jsonRequest(`${path}/${id}/page`, { headers: authHeaders(coordinatorToken) });
    assert.equal(companyPage.response.status, 200);
    assert.deepEqual(
      [companyPage.body.company.industry, companyPage.body.company.website, companyPage.body.company.hr_contact, companyPage.body.company.slots],
      ["Software", "https://example.com", "HR Desk", 3]
    );
    assert.deepEqual([companyPage.body.supervisors, companyPage.body.visits], [[], []]);
    // Cleared when sent empty.
    await jsonRequest(`${path}/${id}`, jsonBody(coordinatorToken, "PUT", { name, industry: "" }));
    assert.equal((await jsonRequest(`${path}/${id}/page`, { headers: authHeaders(coordinatorToken) })).body.company.industry, null);
  } finally {
    await pool.query(`DELETE FROM companies WHERE id = $1`, [id]);
    await pool.end();
  }
});

test("every page that moved into a hub keeps its address: it redirects to its tab with what it carried", () => {
  require("tsx/cjs");
  const fs = require("node:fs");
  const path = require("node:path");
  const { MOVED, HUBS, movedTo, tabOf } = require("../../my-pwa/src/pages/coordinator/hubs.ts");
  const app = fs.readFileSync(path.join(__dirname, "../../my-pwa/src/App.tsx"), "utf8");
  for (const move of MOVED) {
    // The old address is still a route, and it is the redirect.
    assert.match(app, new RegExp(`path="${move.from}"\\s+element=\\{<MovedPage />\\}`), `${move.from} redirects`);
    const to = movedTo(move.from, "?focus=complaint-4");
    const url = new URL(to, "http://x");
    assert.equal(url.pathname, HUBS[move.hub].path);
    assert.equal(tabOf(move.hub, url.searchParams), move.tab);
    assert.equal(url.searchParams.get("focus"), "complaint-4", "what the old address carried is kept");
  }
  // The examples in the roadmap.
  assert.equal(movedTo("/coordinator/supervisors", ""), "/coordinator/companies?tab=supervisors");
  assert.equal(movedTo("/coordinator/dashboard", ""), null);
  // Pages that left a hub are their own routes again (PSU redesign, menu review).
  assert.equal(movedTo("/coordinator/audit", "?kind=student"), null);
  // Every hub is a route.
  for (const hub of Object.values(HUBS)) assert.match(app, new RegExp(`path="${hub.path}"\\s+element=\\{<CoordinatorHub `), hub.path);
});

test("PSU redesign: the three portals share one shell, a side menu in the role's colour and a dock of four and More", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = path.join(__dirname, "../../my-pwa/src");
  const read = (file) => fs.readFileSync(path.join(src, file), "utf8");
  for (const layout of ["StudentLayout.tsx", "SupervisorLayout.tsx", "CoordinatorLayout.tsx"]) {
    assert.ok(read(`layouts/${layout}`).includes("<RoleShell"), `${layout} draws the shared shell`);
    assert.equal(read(`layouts/${layout}`).includes("surface-console"), false, "the light console sidebar is gone");
  }
  const shell = read("components/RoleShell.tsx");
  assert.ok(shell.includes("inb-scroll-pane"), "the side menu is the shared scroll pane");
  assert.ok(shell.includes("role-side") && shell.includes("<RoleDock"));
  const dock = read("components/RoleDock.tsx");
  assert.match(dock, /aria-label="Main"/);
  const css = read("brand/brand.css");
  // The dock and the side menu take the role's own colours.
  assert.match(css, /\.role-dock \{[^}]*background: var\(--role-dock\)/);
  assert.match(css, /\.role-side \{[^}]*background-color: var\(--role-side\)/);
});

test("a schedule pattern's week: the server, the app and the database agree, and old weekday maps read as one week", async (t) => {
  require("tsx/cjs");
  const server = require("../src/services/schedulePattern.ts");
  const app = require("../../my-pwa/src/lib/schedulePattern.ts");
  const anchor = "2026-10-05"; // a Monday
  const days = [];
  for (let offset = -40; offset <= 40; offset += 3) {
    const date = new Date(Date.UTC(2026, 9, 5 + offset)).toISOString().slice(0, 10);
    days.push(date);
    assert.equal(server.patternWeek(anchor, 2, date), app.patternWeek(anchor, 2, date), date);
  }
  assert.equal(server.patternWeek(anchor, 2, "2026-10-05"), 1);
  assert.equal(server.patternWeek(anchor, 2, "2026-10-11"), 1, "Sunday of week 1");
  assert.equal(server.patternWeek(anchor, 2, "2026-10-12"), 2);
  assert.equal(server.patternWeek(anchor, 2, "2026-09-28"), 2, "the week before the anchor is week 2");
  assert.equal(server.patternWeek(anchor, 1, "2026-10-12"), 1, "one week: always week 1");
  assert.equal(server.patternWeek(null, 2, "2026-10-12"), 1, "no anchor: one week");
  // The old shape still works, as a one-week pattern.
  assert.equal(server.onDate({ Monday: 8 }, "2026-10-12"), 8);
  assert.equal(server.weeklyHours({ weeks: 2, anchor, byWeek: { 1: { Monday: 8, Tuesday: 8 }, 2: { Monday: 8 } } }), 12);
  if (needsWrites(t)) return;
  const pool = localTestPool();
  try {
    const db = await pool.query(
      `SELECT d::text AS date, ojt_pattern_week($1::date, 2, d::date) AS week FROM UNNEST($2::date[]) AS d`,
      [anchor, days]
    );
    for (const row of db.rows) assert.equal(row.week, server.patternWeek(anchor, 2, row.date), `database, ${row.date}`);
    assert.equal((await pool.query(`SELECT ojt_pattern_week(NULL, 1, '2026-10-12') AS w`)).rows[0].w, 1);
  } finally {
    await pool.end();
  }
});

test("the expected end walks a two-week pattern from the next day, skipping holidays and approved absences", () => {
  require("tsx/cjs");
  const { projectFinish } = require("../src/services/insights.ts");
  // Week 1: Mon to Fri, 8 h. Week 2: Mon and Wed, 8 h. Today is the Sunday before a week 1.
  const schedule = {
    weeks: 2,
    anchor: "2026-10-05",
    byWeek: { 1: { Monday: 8, Tuesday: 8, Wednesday: 8, Thursday: 8, Friday: 8 }, 2: { Monday: 8, Wednesday: 8 } },
  };
  const plain = projectFinish({ today: "2026-10-18", requiredHours: 100, verifiedHours: 44, schedule, holidays: new Set() });
  // 56 h left = 7 days: Mon 19 (w1)... 19,20,21,22,23 (5 days, 40 h), then week 2: Mon 26, Wed 28.
  assert.equal(plain.remaining_hours, 56);
  assert.equal(plain.weekly_hours, 28, "(40 + 16) / 2");
  assert.equal(plain.projected_finish, "2026-10-28");
  assert.equal(plain.walk.start, "2026-10-19");
  assert.equal(plain.walk.working_days, 7);
  assert.equal(plain.walk.pattern_weeks, 2);
  const skipped = projectFinish({
    today: "2026-10-18",
    requiredHours: 100,
    verifiedHours: 44,
    schedule,
    holidays: new Set(["2026-10-21"]),
    absences: new Set(["2026-10-26"]),
  });
  // Two working days lost, so two more: week 1 again from Nov 2.
  assert.deepEqual(skipped.walk.holidays_skipped, ["2026-10-21"]);
  assert.deepEqual(skipped.walk.absences_skipped, ["2026-10-26"]);
  assert.equal(skipped.walk.working_days, 7);
  assert.equal(skipped.projected_finish, "2026-11-03");
  // The old weekday map still works the way it did.
  const old = projectFinish({ today: "2026-10-18", requiredHours: 16, verifiedHours: 0, schedule: { Monday: 8, Tuesday: 8 }, holidays: new Set() });
  assert.equal(old.projected_finish, "2026-10-20");
});

test("a schedule pattern from a request: one week as before, or two from a Monday", () => {
  require("tsx/cjs");
  const { readPattern, patternKey } = require("../src/services/schedules.ts");
  const day = (name) => ({ day: name, start_time: "08:00", end_time: "17:00" });
  const one = readPattern({ schedule: [day("Monday")] });
  assert.equal(one.weeks, 1);
  assert.equal(one.days[0].week, 1);
  assert.match(readPattern({ schedule: [day("Monday")], pattern: { weeks: 3 } }).problem, /every week or every two weeks/);
  assert.match(readPattern({ schedule: [day("Monday")], pattern: { weeks: 2 } }).problem, /Monday that week 1 starts on/);
  assert.match(readPattern({ schedule: [day("Monday")], pattern: { weeks: 2, anchor: "2026-10-06" } }).problem, /start on a Monday/);
  assert.match(readPattern({ schedule: [day("Monday")], pattern: { weeks: 2, anchor: "2026-10-05" }, schedule_week2: [{ day: "Funday" }] }).problem, /^Week 2:/);
  const two = readPattern({ schedule: [day("Monday")], pattern: { weeks: 2, anchor: "2026-10-05" }, schedule_week2: [day("Tuesday")] });
  assert.deepEqual(two.days.map((item) => [item.week, item.day]), [[1, "Monday"], [2, "Tuesday"]]);
  assert.match(patternKey(two), /Every two weeks from 2026-10-05. Week 1: Monday 08:00-17:00. Week 2: Tuesday 08:00-17:00/);
});

test("expected end: the pattern saved, the projection's route, and every recompute (schedule, absence, holiday, log, nightly)", async (t) => {
  assert.equal((await jsonRequest("/api/students/x/projection")).response.status, 401);
  if (needsWrites(t)) return;
  require("tsx/cjs");
  const { phToday } = require("../src/services/phTime.ts");
  const { mondayOf } = require("../src/services/schedulePattern.ts");
  const f = await rejectionFixture("PROJ");
  const pool = f.pool;
  const path = `/api/coordinator/students/${encodeURIComponent(f.sid)}/schedule`;
  const shift = (name) => ({ day: name, start_time: "08:00", end_time: "16:00" });
  const kept = async () => (await pool.query(`SELECT * FROM student_projections WHERE student_id = $1`, [f.sid])).rows[0];
  // Recomputes run after the answer; wait for the one a change causes (up
  // to 15 s: under a full run on a slow machine 5 s was sometimes short).
  const waitFor = async (check, label) => {
    for (let i = 0; i < 150; i += 1) {
      const row = await kept();
      if (row && check(row)) return row;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`no recompute: ${label}`);
  };
  let holidayId = null;
  try {
    await pool.query(`UPDATE students SET required_hours = 160 WHERE student_id = $1`, [f.sid]);
    // The old shape still saves a one-week schedule.
    assert.equal((await jsonRequest(path, jsonBody(coordinatorToken, "PUT", { schedule: [shift("Monday")] }))).response.status, 200);
    let read = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
    assert.deepEqual(read.body.pattern, { weeks: 1, anchor: null });

    // Two weeks from this week's Monday.
    const anchor = mondayOf(phToday());
    const saved = await jsonRequest(path, jsonBody(coordinatorToken, "PUT", {
      schedule: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"].map(shift),
      pattern: { weeks: 2, anchor },
      schedule_week2: [shift("Monday"), shift("Wednesday")],
    }));
    assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
    read = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
    assert.deepEqual(read.body.pattern, { weeks: 2, anchor });
    assert.equal(read.body.schedule.filter((row) => row.week === 2).length, 2);
    // The student sees the same, with the pattern.
    const mine = await jsonRequest(`/api/ojt-schedule/${encodeURIComponent(f.sid)}`, { headers: authHeaders(f.mine.token) });
    assert.deepEqual(mine.body.pattern, { weeks: 2, anchor });
    let row = await waitFor((found) => found.cause === "schedule" && found.pattern_weeks === 2, "schedule");
    assert.equal(Number(row.weekly_hours), 28);

    // The route: the student, their supervisor and the coordinator; nobody else.
    const projection = `/api/students/${encodeURIComponent(f.sid)}/projection`;
    for (const token of [f.mine.token, f.supervisor.token, coordinatorToken]) {
      const answer = await jsonRequest(projection, { headers: authHeaders(token) });
      assert.equal(answer.response.status, 200, JSON.stringify(answer.body));
      assert.equal(answer.body.projection.how.pattern_weeks, 2);
      assert.match(answer.body.projection.how.steps.join(" "), /repeats every two weeks/);
    }
    assert.equal((await jsonRequest(projection, { headers: authHeaders(studentToken) })).response.status, 403);
    const before = (await jsonRequest(projection, { headers: authHeaders(coordinatorToken) })).body.projection;
    assert.ok(before.projected_end_date, "a date");
    const snapshot = await pool.query(`SELECT * FROM student_projection_snapshots WHERE student_id = $1 AND snapshot_date = $2::date`, [f.sid, phToday()]);
    assert.equal(snapshot.rows.length, 1, "today's snapshot");

    // An approved absence on the first working day still to come is skipped.
    const firstDay = before.how.walk_start;
    let absenceDay = firstDay;
    for (let i = 0; i < 14; i += 1) {
      const probe = new Date(`${absenceDay}T00:00:00Z`).getUTCDay();
      if (probe >= 1 && probe <= 5 && (await pool.query(`SELECT ojt_pattern_week($1::date, 2, $2::date) = 1 AS ok`, [anchor, absenceDay])).rows[0].ok) break;
      absenceDay = new Date(Date.parse(`${absenceDay}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    }
    const filed = await jsonRequest("/api/absences", jsonBody(f.mine.token, "POST", { date: absenceDay, reason: "Family errand, planned." }));
    assert.equal(filed.response.status, 201, JSON.stringify(filed.body));
    const excused = await jsonRequest(`/api/absences/${filed.body.absence.id}/review`, jsonBody(f.supervisor.token, "PATCH", { status: "Excused", notes: "Fine." }));
    assert.equal(excused.response.status, 200, JSON.stringify(excused.body));
    row = await waitFor((found) => found.cause === "absence", "absence");
    assert.deepEqual(row.absences_skipped, [absenceDay]);

    // A holiday in the walk is skipped, for everyone.
    const holidayDay = before.how.walk_start === absenceDay
      ? new Date(Date.parse(`${absenceDay}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
      : before.how.walk_start;
    await pool.query(`DELETE FROM holidays WHERE holiday_date = $1::date`, [holidayDay]);
    const holiday = await jsonRequest("/api/coordinator/holidays", jsonBody(coordinatorToken, "POST", { date: holidayDay, name: "Projection check day" }));
    assert.equal(holiday.response.status, 201, JSON.stringify(holiday.body));
    holidayId = holiday.body.holiday.id;
    row = await waitFor((found) => found.cause === "holiday", "holiday");

    // A log verified lowers what is left.
    const log = await f.log({ daysAgo: 1, open: false });
    const verified = await jsonRequest(`/api/attendance/${log}/status`, jsonBody(f.supervisor.token, "PATCH", { status: "Verified", expected_status: "Pending" }));
    assert.equal(verified.response.status, 200, JSON.stringify(verified.body));
    row = await waitFor((found) => found.cause === "log", "log");
    assert.equal(Number(row.verified_hours), 2.5);
    assert.equal(Number(row.remaining_hours), 157.5);

    // Nightly: a value from an earlier day is worked out again.
    await pool.query(`UPDATE student_projections SET computed_at = NOW() - INTERVAL '2 days', cause = 'old' WHERE student_id = $1`, [f.sid]);
    const { recomputeStale } = require("../src/services/projection.ts");
    await recomputeStale(pool);
    assert.equal((await kept()).cause, "nightly");
  } finally {
    if (holidayId) await jsonRequest(`/api/coordinator/holidays/${holidayId}`, { method: "DELETE", headers: authHeaders(coordinatorToken) });
    await pool.query(`DELETE FROM ojt_schedule WHERE student_id = $1`, [f.sid]);
    await pool.query(`DELETE FROM student_projection_snapshots WHERE student_id = $1`, [f.sid]);
    await pool.query(`DELETE FROM student_projections WHERE student_id = $1`, [f.sid]);
    await f.cleanup();
  }
});
