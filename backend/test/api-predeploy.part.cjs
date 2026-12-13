/*
| API tests: the pre-deployment fixes, from the forgot-to-time-out reminder on.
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
const { dayRulesFixture, jsonBody, localTestPool, needsWrites, runBackendScript, shiftDay, supervisorSession, systemCoordinatorToken, signedIn } = require("./apiShared.cjs");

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
| The forgot-to-time-out reminder
*/



test("a clean day counts on its own two working days later; an unusual one waits for the supervisor", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  require("tsx/cjs");
  const { countCleanDays, cleanLogSql } = require("../src/services/autoCount.ts");
  const pool = localTestPool();
  // Days long past (2001-01-01 was a Monday), and a "now" just after them, so no other log is due.
  const monday = "2001-01-01";
  const tuesday = "2001-01-02";
  const id = student.student_id;
  const sent = [];
  const after = [];
  const hooks = {
    createNotification: async (notification) => void sent.push(notification),
    afterCounted: async (studentId) => void after.push(studentId),
  };
  const day = (date) => new Date(`${date}T09:00:00+08:00`);
  const strict = await pool.query(`SELECT liveness_strict FROM students WHERE student_id = $1`, [id]);
  try {
    // The working days: Monday counts after Wednesday; a Friday after the next Tuesday.
    const due = await pool.query(`SELECT TO_CHAR(auto_count_on($1), 'YYYY-MM-DD') AS mon, TO_CHAR(auto_count_on('2001-01-05'), 'YYYY-MM-DD') AS fri`, [monday]);
    assert.deepEqual(due.rows[0], { mon: "2001-01-03", fri: "2001-01-09" });

    await pool.query(`UPDATE students SET liveness_strict = FALSE WHERE student_id = $1`, [id]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1 AND date IN ($2, $3)`, [id, monday, tuesday]);
    // Monday: camera-checked and timed out, nothing unusual. Tuesday: its time was corrected.
    const clean = await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status, capture_method)
       VALUES ($1, $2, $2::date + TIME '08:00', $2::date + TIME '17:00', 8, 'Pending', 'liveness') RETURNING id`,
      [id, monday]
    );
    await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status, capture_method, time_correction_reason)
       VALUES ($1, $2, $2::date + TIME '08:00', $2::date + TIME '17:00', 8, 'Pending', 'liveness', 'Left at five')`,
      [id, tuesday]
    );
    const shown = await pool.query(
      `SELECT a.date::text AS date, ${cleanLogSql("a", "s.liveness_strict", 16)} AS clean
       FROM attendance a JOIN students s ON s.student_id = a.student_id
       WHERE a.student_id = $1 AND a.date IN ($2, $3) ORDER BY a.date`,
      [id, monday, tuesday]
    );
    assert.deepEqual(shown.rows.map((row) => row.clean), [true, false]);

    // On its second working day it still waits; the day after, it counts.
    assert.deepEqual(await countCleanDays(pool, hooks, 16, day("2001-01-03")), []);
    const counted = await countCleanDays(pool, hooks, 16, day("2001-01-04"));
    assert.deepEqual(counted.map((row) => row.id), [clean.rows[0].id]);
    const logs = await pool.query(
      `SELECT date::text AS date, status, auto_counted, verifier_role, verified_by FROM attendance WHERE student_id = $1 AND date IN ($2, $3) ORDER BY date`,
      [id, monday, tuesday]
    );
    assert.deepEqual(logs.rows[0], { date: monday, status: "Verified", auto_counted: true, verifier_role: "system", verified_by: null });
    // The corrected day still waits for the supervisor.
    assert.equal(logs.rows[1].status, "Pending");
    assert.equal(logs.rows[1].auto_counted, false);
    // The trainee is told once; completion is checked for them.
    assert.equal(sent.length, 1);
    assert.equal(sent[0].studentId, id);
    assert.equal(sent[0].title, "Your day counted");
    assert.match(sent[0].message, /Mon, Jan 1/);
    assert.deepEqual(after, [id]);
    // A second round counts nothing again.
    assert.deepEqual(await countCleanDays(pool, hooks, 16, day("2001-01-10")), []);
  } finally {
    await pool.query(`DELETE FROM attendance WHERE student_id = $1 AND date IN ($2, $3)`, [id, monday, tuesday]);
    await pool.query(`UPDATE students SET liveness_strict = $2 WHERE student_id = $1`, [id, Boolean(strict.rows[0]?.liveness_strict)]);
    await pool.end();
  }
});

test("the supervisor's evening summary of daily reports: once a day, after 18:00, only when someone wrote", async (t) => {
  require("tsx/cjs");
  const { sendSupervisorDigests, namesText, digestTime } = require("../src/services/supervisorDigest.ts");
  assert.equal(digestTime(), "18:00");
  assert.equal(namesText(["Ana"], 1), "Ana");
  assert.equal(namesText(["Ana", "Ben"], 2), "Ana and Ben");
  assert.equal(namesText(["Ana", "Ben", "Cora"], 3), "Ana, Ben and Cora");
  assert.equal(namesText(["Ana", "Ben", "Cora"], 5), "Ana, Ben, Cora and 2 others");

  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const pool = localTestPool();
  // A day long past (a Wednesday), so no real report or summary is touched.
  const day = "2001-01-03";
  const id = student.student_id;
  const sent = [];
  const writer = async (notification) => {
    sent.push(notification);
  };
  const at = (time) => new Date(`${day}T${time}+08:00`);
  try {
    const owner = await pool.query(`SELECT supervisor_id FROM students WHERE student_id = $1`, [id]);
    const supervisorId = owner.rows[0]?.supervisor_id;
    assert.ok(supervisorId, "the demo student has a supervisor");
    await pool.query(`DELETE FROM supervisor_report_digests WHERE digest_date = $1`, [day]);
    await pool.query(`DELETE FROM daily_reports WHERE report_date = $1`, [day]);

    // No one wrote: nothing, even in the evening.
    assert.deepEqual(await sendSupervisorDigests(pool, writer, at("19:00:00")), []);

    await pool.query(`INSERT INTO daily_reports (student_id, report_date, summary) VALUES ($1, $2, 'Filed the letters.')`, [id, day]);
    // Before 18:00: not yet.
    assert.deepEqual(await sendSupervisorDigests(pool, writer, at("17:30:00")), []);
    // After: the supervisor hears once, with the intern's name and the way to the reports.
    const told = await sendSupervisorDigests(pool, writer, at("18:10:00"));
    assert.deepEqual(told, [supervisorId]);
    const note = sent.find((item) => item.supervisorId === supervisorId);
    assert.equal(note.title, "Today's daily reports");
    assert.match(note.message, /wrote today's report/);
    assert.equal(note.link, "/supervisor/interns");
    // And only once that day.
    assert.deepEqual(await sendSupervisorDigests(pool, writer, at("21:00:00")), []);
    // A report with only blank words does not count.
    await pool.query(`DELETE FROM supervisor_report_digests WHERE digest_date = $1`, [day]);
    await pool.query(`UPDATE daily_reports SET summary = '   ' WHERE student_id = $1 AND report_date = $2`, [id, day]);
    assert.deepEqual(await sendSupervisorDigests(pool, writer, at("19:00:00")), []);
  } finally {
    await pool.query(`DELETE FROM supervisor_report_digests WHERE digest_date = $1`, [day]);
    await pool.query(`DELETE FROM daily_reports WHERE report_date = $1`, [day]);
    await pool.end();
  }
});

test("a forgotten time-out is reminded once, an hour after the shift ended", async (t) => {
  require("tsx/cjs");
  const { sendTimeOutReminders, clockText, TIME_OUT_REMINDER_DELAY_MINUTES } = require("../src/services/timeOutReminders.ts");
  assert.equal(TIME_OUT_REMINDER_DELAY_MINUTES, 60);
  assert.equal(clockText("17:00:00"), "5:00 PM");
  assert.equal(clockText("00:30:00"), "12:30 AM");
  assert.equal(clockText("12:05:00"), "12:05 PM");
  assert.equal(clockText("08:00"), "8:00 AM");

  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const pool = localTestPool();
  // Two days long past, a Monday and a Tuesday, so today's log is not touched.
  const monday = "2001-01-01";
  const tuesday = "2001-01-02";
  const id = student.student_id;
  const sent = [];
  const writer = async (notification) => {
    sent.push(notification);
  };
  const at = (date, time, plusMinutes) =>
    new Date(new Date(`${date}T${time}+08:00`).getTime() + plusMinutes * 60_000);
  try {
    const shift = await pool.query(
      `SELECT MAX(end_time)::text AS end_time FROM ojt_schedule
       WHERE student_id = $1 AND is_active = TRUE AND day = 'Monday'`,
      [id]
    );
    const end = shift.rows[0].end_time;
    assert.ok(end, "the demo student is scheduled on Mondays");
    await pool.query(`DELETE FROM time_out_reminders WHERE student_id = $1 AND reminder_date IN ($2, $3)`, [id, monday, tuesday]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1 AND date IN ($2, $3)`, [id, monday, tuesday]);
    await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, $2, $2::date + TIME '08:00', 'Pending')`,
      [id, monday]
    );
    // Tuesday's log was timed out, so it is never reminded.
    await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status)
       VALUES ($1, $2, $2::date + TIME '08:00', $2::date + TIME '17:00', 8, 'Pending')`,
      [id, tuesday]
    );

    // Still inside the hour: nothing.
    assert.deepEqual(await sendTimeOutReminders(pool, writer, at(monday, end, 59)), []);
    // An hour after the shift ended: one reminder, to that student.
    assert.deepEqual(await sendTimeOutReminders(pool, writer, at(monday, end, 60)), [id]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].studentId, id);
    assert.equal(sent[0].type, "attendance");
    assert.match(sent[0].message, new RegExp(clockText(end).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    // Later the same day: not again.
    assert.deepEqual(await sendTimeOutReminders(pool, writer, at(monday, end, 180)), []);
    // The next day, with the log closed: nothing.
    assert.deepEqual(await sendTimeOutReminders(pool, writer, at(tuesday, end, 120)), []);
    assert.equal(sent.length, 1);

    // A reminder that could not be delivered is tried again.
    await pool.query(`DELETE FROM time_out_reminders WHERE student_id = $1 AND reminder_date = $2`, [id, monday]);
    const failing = async () => {
      throw new Error("not delivered");
    };
    const quiet = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(await sendTimeOutReminders(pool, failing, at(monday, end, 90)), []);
    } finally {
      console.error = quiet;
    }
    assert.deepEqual(await sendTimeOutReminders(pool, writer, at(monday, end, 95)), [id]);
  } finally {
    await pool.query(`DELETE FROM time_out_reminders WHERE student_id = $1 AND reminder_date IN ($2, $3)`, [id, monday, tuesday]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1 AND date IN ($2, $3)`, [id, monday, tuesday]);
    await pool.end();
  }
});

test("the reminder notification opens the student's time log", () => {
  require("tsx/cjs");
  const { notificationLink } = require("../src/services/notificationLinks.ts");
  assert.equal(notificationLink("student", "attendance", "Did you forget to time out?"), "/daily-log");
});

/*
| Holidays
*/

test("everyone signed in can read the holidays; only the coordinator can change them", async () => {
  const supervisor = await supervisorSession();
  assert.equal((await jsonRequest("/api/holidays")).response.status, 401);
  for (const token of [studentToken, supervisor.token, coordinatorToken]) {
    const { response, body } = await jsonRequest("/api/holidays", { headers: authHeaders(token) });
    assert.equal(response.status, 200);
    assert.ok(Array.isArray(body.holidays));
    for (const item of body.holidays) {
      assert.deepEqual(Object.keys(item).sort(), ["date", "id", "name"]);
      assert.match(item.date, /^\d{4}-\d{2}-\d{2}$/);
    }
    const dates = body.holidays.map((item) => item.date);
    assert.deepEqual(dates, [...dates].sort(), "in date order");
  }

  const path = "/api/coordinator/holidays";
  const post = (body, token = coordinatorToken) => jsonRequest(path, jsonBody(token, "POST", body));
  for (const token of [studentToken, supervisor.token]) {
    assert.equal((await post({ date: "2031-01-01", name: "New Year's Day" }, token)).response.status, 403);
  }
  for (const bad of [{}, { date: "2031-01-01" }, { name: "No date" }, { date: "01/01/2031", name: "Wrong form" },
    { date: "2031-13-45", name: "No such day" }, { date: "2031-01-01", name: "X" }, { date: "2031-01-01", name: "x".repeat(101) },
    { date: 20310101, name: "Not text" }]) {
    assert.equal((await post(bad)).response.status, 400, JSON.stringify(bad).slice(0, 50));
  }
  for (const id of ["999999999", "abc"]) {
    assert.equal((await jsonRequest(`${path}/${id}`, jsonBody(coordinatorToken, "PUT", { date: "2031-01-01", name: "New Year's Day" }))).response.status, 404, id);
    assert.equal((await jsonRequest(`${path}/${id}`, jsonBody(coordinatorToken, "DELETE", {}))).response.status, 404, id);
  }
});

test("a holiday is added, edited and removed, one per date", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const path = "/api/coordinator/holidays";
  const send = (method, suffix, body) => jsonRequest(`${path}${suffix}`, jsonBody(coordinatorToken, method, body));
  const listed = async () => (await jsonRequest("/api/holidays", { headers: authHeaders(studentToken) })).body.holidays;
  // Two dates far ahead that nothing else uses; clear what an earlier failed run left.
  for (const left of (await listed()).filter((item) => ["2099-12-30", "2099-12-31"].includes(item.date))) {
    await send("DELETE", `/${left.id}`, {});
  }

  const added = await send("POST", "", { date: "2099-12-30", name: "  Rizal Day  " });
  assert.equal(added.response.status, 201, JSON.stringify(added.body));
  assert.deepEqual({ date: added.body.holiday.date, name: added.body.holiday.name }, { date: "2099-12-30", name: "Rizal Day" });
  const id = added.body.holiday.id;
  try {
    // One holiday per date.
    assert.equal((await send("POST", "", { date: "2099-12-30", name: "Another name" })).response.status, 409);
    assert.ok((await listed()).some((item) => item.id === id && item.name === "Rizal Day"));

    const other = await send("POST", "", { date: "2099-12-31", name: "Last day of the year" });
    assert.equal(other.response.status, 201);
    try {
      // Cannot be moved onto a date that has one.
      assert.equal((await send("PUT", `/${id}`, { date: "2099-12-31", name: "Rizal Day" })).response.status, 409);
    } finally {
      assert.equal((await send("DELETE", `/${other.body.holiday.id}`, {})).response.status, 200);
    }
    const edited = await send("PUT", `/${id}`, { date: "2099-12-31", name: "Rizal Day (moved)" });
    assert.equal(edited.response.status, 200);
    assert.deepEqual(edited.body.holiday, { id, date: "2099-12-31", name: "Rizal Day (moved)" });
  } finally {
    const removed = await send("DELETE", `/${id}`, {});
    assert.equal(removed.response.status, 200);
  }
  assert.ok(!(await listed()).some((item) => item.id === id));

  // Each change is in the audit log.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const audit = await auditOnceWritten("action=holiday&limit=20", authHeaders(coordinatorToken), (entries) =>
    ["holiday.create", "holiday.edit", "holiday.remove"].every((action) => entries.some((entry) => String(entry.entity_id) === String(id) && entry.action === action))
  );
  const actions = audit.body.entries.filter((entry) => String(entry.entity_id) === String(id)).map((entry) => entry.action);
  for (const action of ["holiday.create", "holiday.edit", "holiday.remove"]) assert.ok(actions.includes(action), action);
  const removal = audit.body.entries.find((entry) => String(entry.entity_id) === String(id) && entry.action === "holiday.remove");
  assert.deepEqual(removal.details, { date: "2099-12-31", name: "Rizal Day (moved)" });
});

/*
| Weekly journal
*/

const journalBody = {
  activities: "Encoded the week's delivery receipts and filed them by supplier.",
  learnings: "How the company numbers its receipts, and why the order matters.",
  challenges: "",
};
test("a journal is the student's own, one per week, and checked before it is saved", async () => {
  const supervisor = await supervisorSession();
  const id = encodeURIComponent(student.student_id);
  const mine = await jsonRequest(`/api/journals/student/${id}`, { headers: authHeaders(studentToken) });
  assert.equal(mine.response.status, 200);
  assert.ok(Array.isArray(mine.body.journals));
  assert.deepEqual(mine.body.limits, { min: 30, max: 3000 });
  const week = mine.body.current_week_start;
  assert.match(week, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Date(`${week}T00:00:00Z`).getUTCDay(), 1, "the week starts on a Monday");
  const weeks = mine.body.journals.map((item) => item.week_start);
  assert.equal(new Set(weeks).size, weeks.length, "one entry per week");

  const put = (target, body, token = studentToken, who = id) =>
    jsonRequest(`/api/journals/student/${who}/${target}`, jsonBody(token, "PUT", body));
  // Only the student, and only their own.
  assert.equal((await jsonRequest(`/api/journals/student/${id}/${week}`, { method: "PUT" })).response.status, 401);
  assert.equal((await put(week, journalBody, coordinatorToken)).response.status, 403);
  assert.equal((await put(week, journalBody, supervisor.token)).response.status, 403);
  assert.equal((await put(week, journalBody, studentToken, "SOMEONE-ELSE")).response.status, 403);
  assert.equal((await jsonRequest("/api/journals/student/SOMEONE-ELSE", { headers: authHeaders(studentToken) })).response.status, 403);

  // The week: a real Monday that has started.
  for (const bad of ["this-week", "2026-13-40", shiftDay(week, 1), shiftDay(week, -3), shiftDay(week, 7)]) {
    assert.equal((await put(bad, journalBody)).response.status, 400, bad);
  }
  // The text: both required parts, long enough, not too long, and text.
  for (const bad of [{}, { ...journalBody, activities: "Worked." }, { ...journalBody, learnings: "" },
    { ...journalBody, activities: "x".repeat(3001) }, { ...journalBody, challenges: "x".repeat(3001) },
    { ...journalBody, learnings: 12345 }, { ...journalBody, challenges: ["a list"] }]) {
    assert.equal((await put(week, bad)).response.status, 400, JSON.stringify(bad).slice(0, 60));
  }

  // The supervisor's list and decision.
  assert.equal((await jsonRequest("/api/journals/supervisor", { headers: authHeaders(studentToken) })).response.status, 403);
  const list = await jsonRequest("/api/journals/supervisor", { headers: authHeaders(supervisor.token) });
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body.journals));
  const review = (target, body, token = supervisor.token) =>
    jsonRequest(`/api/journals/${target}/review`, jsonBody(token, "PATCH", body));
  assert.equal((await review("1", { status: "Reviewed" }, studentToken)).response.status, 403);
  assert.equal((await review("1", { status: "Reviewed" }, coordinatorToken)).response.status, 403);
  assert.equal((await review("999999999", { status: "Approved" })).response.status, 400);
  assert.equal((await review("999999999", { status: "Returned" })).response.status, 400, "returning needs a note");
  assert.equal((await review("999999999", { status: "Reviewed", notes: "x".repeat(1001) })).response.status, 400);
  assert.equal((await review("999999999", { status: "Reviewed" })).response.status, 404);
  assert.equal((await review("abc", { status: "Reviewed" })).response.status, 404);
});

test("a journal goes from the student to the supervisor and back, and closes once reviewed", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const supervisor = await supervisorSession();
  const id = encodeURIComponent(student.student_id);
  const read = async () => (await jsonRequest(`/api/journals/student/${id}`, { headers: authHeaders(studentToken) })).body;
  const week = (await read()).current_week_start;
  const put = (body) => jsonRequest(`/api/journals/student/${id}/${week}`, jsonBody(studentToken, "PUT", body));
  const review = (journalId, body) => jsonRequest(`/api/journals/${journalId}/review`, jsonBody(supervisor.token, "PATCH", body));
  const pool = localTestPool();
  const clear = () => pool.query(`DELETE FROM journals WHERE student_id = $1 AND week_start = $2`, [student.student_id, week]);
  await clear();
  try {
    const first = await put({ ...journalBody, challenges: "  The scanner jammed twice.  " });
    assert.equal(first.response.status, 201, JSON.stringify(first.body));
    const journal = first.body.journal;
    assert.equal(journal.status, "Submitted");
    assert.equal(journal.week_start, week);
    assert.equal(journal.challenges, "The scanner jammed twice.");

    // Still open: an edit replaces it; there is still one entry for the week.
    const edited = await put({ ...journalBody, activities: `${journalBody.activities} Also answered the front desk phone.` });
    assert.equal(edited.response.status, 200);
    assert.equal(edited.body.journal.id, journal.id);
    assert.equal(edited.body.journal.challenges, null);
    assert.equal((await read()).journals.filter((item) => item.week_start === week).length, 1);

    // The supervisor sees it, with whose it is.
    const listed = (await jsonRequest("/api/journals/supervisor", { headers: authHeaders(supervisor.token) })).body.journals.find((item) => item.id === journal.id);
    assert.equal(listed.student_name, student.name);
    assert.equal(listed.status, "Submitted");

    // Returned with a note: the student sees it and can send it again.
    const returned = await review(journal.id, { status: "Returned", notes: "Say which tasks were yours." });
    assert.equal(returned.response.status, 200, JSON.stringify(returned.body));
    assert.equal(returned.body.journal.status, "Returned");
    assert.equal((await review(journal.id, { status: "Reviewed" })).response.status, 409, "already decided");
    const seen = (await read()).journals.find((item) => item.id === journal.id);
    assert.equal(seen.review_notes, "Say which tasks were yours.");
    const again = await put(journalBody);
    assert.equal(again.response.status, 200);
    assert.equal(again.body.journal.status, "Submitted");
    assert.equal(again.body.journal.reviewed_at, null);

    // Reviewed: closed to the student.
    const reviewed = await review(journal.id, { status: "Reviewed", notes: "Clear and complete." });
    assert.equal(reviewed.body.journal.status, "Reviewed");
    assert.ok(reviewed.body.journal.reviewed_at);
    const locked = await put(journalBody);
    assert.equal(locked.response.status, 409);
    assert.match(locked.body.message, /already reviewed/);

    // The decision can be withdrawn, once.
    const undone = await review(journal.id, { status: "Submitted" });
    assert.equal(undone.response.status, 200);
    assert.deepEqual([undone.body.journal.status, undone.body.journal.review_notes, undone.body.journal.reviewed_at], ["Submitted", null, null]);
    assert.equal((await review(journal.id, { status: "Submitted" })).response.status, 409);

    // The coordinator reads it on the student's record.
    const record = await jsonRequest(`/api/coordinator/students/${id}/overview`, { headers: authHeaders(coordinatorToken) });
    assert.equal(record.response.status, 200);
    assert.ok(record.body.journals.some((item) => item.id === journal.id));

    // Each side was told, and the student's notification opens the journal.
    const notes = await jsonRequest(`/api/notifications/student/${id}`, { headers: authHeaders(studentToken) });
    const told = notes.body.notifications.find((item) => item.title === "Weekly report reviewed");
    assert.equal(told?.link, "/journal");
    const supervisorNotes = await jsonRequest(`/api/notifications/supervisor/${encodeURIComponent(supervisor.supervisor.supervisor_id)}`, { headers: authHeaders(supervisor.token) });
    const asked = supervisorNotes.body.notifications.find((item) => item.title === "Weekly report submitted");
    assert.equal(asked?.link, `/supervisor/dashboard?focus=journal-${journal.id}`);

    // The decisions are in the audit log; the student's own writing is not.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const audit = await auditOnceWritten("action=journal&limit=20", authHeaders(coordinatorToken), (entries) => entries.filter((entry) => String(entry.entity_id) === String(journal.id)).length >= 3);
    const actions = audit.body.entries.filter((entry) => String(entry.entity_id) === String(journal.id)).map((entry) => entry.action);
    assert.deepEqual([...actions].sort(), ["journal.return", "journal.review", "journal.undo"]);
  } finally {
    await clear();
    await pool.query(`DELETE FROM notifications WHERE entity_type = 'journal' AND (title LIKE 'Weekly journal%' OR title LIKE 'Weekly report%')`);
    await pool.end();
  }
});

/*
| Completion checklist
*/

const CHECKLIST_KEYS = ["hours", "attendance", "documents", "tasks", "evaluation", "feedback"];

test("the completion checklist is the student's own and names the same six things", async () => {
  const supervisor = await supervisorSession();
  const id = encodeURIComponent(student.student_id);
  const path = `/api/students/${id}/completion`;
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(coordinatorToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403);
  assert.equal((await jsonRequest("/api/students/SOMEONE-ELSE/completion", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/students/SOMEONE-ELSE/completion/request", jsonBody(studentToken, "POST", {}))).response.status, 403);
  assert.equal((await jsonRequest(`${path}/request`, jsonBody(coordinatorToken, "POST", {}))).response.status, 403);

  const { response, body } = await jsonRequest(path, { headers: authHeaders(studentToken) });
  assert.equal(response.status, 200);
  assert.deepEqual(body.items.map((item) => item.key), CHECKLIST_KEYS);
  for (const item of body.items) {
    assert.equal(typeof item.done, "boolean", item.key);
    assert.ok(item.detail.length > 5, item.key);
  }
  assert.equal(body.ready, body.items.every((item) => item.done));
  assert.ok("requested_at" in body);

  // The hours line agrees with the student's own verified attendance.
  const own = await jsonRequest(`/api/attendance/${id}`, { headers: authHeaders(studentToken) });
  const verified = own.body.attendance.filter((log) => log.status === "Verified").reduce((sum, log) => sum + Number(log.hours || 0), 0);
  const hours = body.items.find((item) => item.key === "hours");
  assert.ok(hours.detail.startsWith(`${Math.round(verified * 100) / 100} of `), hours.detail);

  // Not everything done and not yet asked: asking is refused, and says how much is left.
  if (!body.ready && !body.requested_at) {
    const refused = await jsonRequest(`${path}/request`, jsonBody(studentToken, "POST", {}));
    assert.equal(refused.response.status, 400);
    assert.match(refused.body.message, /still left on your checklist/);
    const after = await jsonRequest(path, { headers: authHeaders(studentToken) });
    assert.equal(after.body.requested_at, null, "a refused request records nothing");
  }
});

test("a student whose checklist is complete asks for a review once, and the coordinator is told", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  // A student made for this test, with everything done, so the demo
  // student's record is left as it is.
  const pool = localTestPool();
  const sid = "TEST-COMPLETE-0001";
  const clear = async () => {
    for (const table of ["attendance", "documents", "tasks", "notifications"]) {
      await pool.query(`DELETE FROM ${table} WHERE student_id = $1`, [sid]);
    }
    await pool.query(`DELETE FROM evaluations WHERE student_id = $1 OR evaluator_id = $1`, [sid]);
    await pool.query(`DELETE FROM final_evaluations WHERE student_id = $1`, [sid]);
    await pool.query(`DELETE FROM notifications WHERE entity_type = 'student' AND entity_id = $1`, [sid]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [sid]);
  };
  await clear();
  try {
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, program, company, supervisor_id, is_active, required_hours, campus_id)
       SELECT $1, 'complete.test@internet.test', password, 'Complete Test', program, company, supervisor_id, TRUE, 8, campus_id
       FROM students WHERE student_id = $2`,
      [sid, student.student_id]
    );
    const session = await login("student", "complete.test@internet.test", studentPassword);
    const token = session.token;
    const path = `/api/students/${sid}/completion`;
    const read = async () => (await jsonRequest(path, { headers: authHeaders(token) })).body;
    const ask = () => jsonRequest(`${path}/request`, jsonBody(token, "POST", {}));
    const done = (body) => Object.fromEntries(body.items.map((item) => [item.key, item.done]));

    // Nothing rendered yet. With no open logs or tasks those two lines are already done.
    let state = await read();
    assert.deepEqual(done(state), { hours: false, attendance: true, documents: false, tasks: true, evaluation: false, feedback: false });
    assert.equal((await ask()).response.status, 400);

    // Hours, but one more log still waiting.
    await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status)
       VALUES ($1, '2001-02-05', '2001-02-05 08:00', '2001-02-05 17:00', 8, 'Verified'),
              ($1, '2001-02-06', '2001-02-06 08:00', NULL, NULL, 'Pending')`,
      [sid]
    );
    state = await read();
    assert.equal(done(state).hours, true);
    assert.equal(done(state).attendance, false);
    await pool.query(`UPDATE attendance SET time_out = '2001-02-06 17:00', hours = 8, status = 'Verified' WHERE student_id = $1 AND date = '2001-02-06'`, [sid]);

    // Every active requirement approved; a rejected file does not count.
    await pool.query(
      `INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes, status)
       SELECT $1, r.name, 'file.pdf', '/uploads/test-complete-' || r.id || '.pdf', 'application/pdf', 10, 'Rejected'
       FROM ojt_requirements r WHERE r.is_active = TRUE`,
      [sid]
    );
    const requirements = (await pool.query(`SELECT COUNT(*)::int AS n FROM ojt_requirements WHERE is_active = TRUE`)).rows[0].n;
    assert.equal(done(await read()).documents, requirements === 0);
    await pool.query(`UPDATE documents SET status = 'Approved' WHERE student_id = $1`, [sid]);
    assert.equal(done(await read()).documents, true);

    // An unfinished task holds it up; a reviewed one does not.
    await pool.query(`INSERT INTO tasks (student_id, title, status, due_date) VALUES ($1, 'Final report', 'Submitted', '2001-03-01')`, [sid]);
    assert.equal(done(await read()).tasks, false);
    await pool.query(`UPDATE tasks SET status = 'Reviewed' WHERE student_id = $1`, [sid]);

    // The two evaluations.
    await pool.query(
      `INSERT INTO evaluations (student_id, evaluator_type, evaluator_id, evaluator_name, category, rating, comments)
       VALUES ($1, 'supervisor', 'SUP', 'A Supervisor', 'Overall', 5, 'Good work.'),
              ($1, 'student', $1, 'Complete Test', 'Company', 4, 'Learned a lot.')`,
      [sid]
    );
    // An ordinary evaluation is not the final one.
    assert.equal(done(await read()).evaluation, false);
    await pool.query(
      `INSERT INTO final_evaluations (student_id, form_id, form_snapshot, supervisor_id, supervisor_name, ratings, average, remarks)
       VALUES ($1, 1, '{}'::jsonb, 'SUP', 'A Supervisor', '{}'::jsonb, 5, 'Good work throughout.')`,
      [sid]
    );
    state = await read();
    assert.ok(state.ready, JSON.stringify(done(state)));
    assert.equal(state.requested_at, null);

    // Asked once.
    const asked = await ask();
    assert.equal(asked.response.status, 201, JSON.stringify(asked.body));
    assert.ok(asked.body.requested_at);
    const again = await ask();
    assert.equal(again.response.status, 409);
    assert.ok((await read()).requested_at);

    // The coordinator is told, the notification opens the student's record, and the record shows it.
    const notes = await jsonRequest(`/api/notifications/coordinator/${encodeURIComponent(coordinator.coordinator_id)}`, { headers: authHeaders(coordinatorToken) });
    const told = notes.body.notifications.find((item) => item.title === "Completion review requested" && item.entity_id === sid);
    assert.equal(told?.link, `/coordinator/students/${sid}`);
    const record = await jsonRequest(`/api/coordinator/students/${sid}/overview`, { headers: authHeaders(coordinatorToken) });
    assert.ok(record.body.student.completion_requested_at);
  } finally {
    await clear();
    await pool.end();
  }
});

/*
| Privacy notice, consent and "Download my data"
*/

test("the privacy rules: the notice, what counts as agreement, and the two switches", () => {
  require("tsx/cjs");
  const { PRIVACY_NOTICE, hasCurrentConsent, consentRequired, photoRetentionDays } = require("../src/services/privacy.ts");

  assert.match(PRIVACY_NOTICE.version, /^[\w.-]{1,40}$/);
  assert.ok(PRIVACY_NOTICE.sections.length >= 4);
  for (const section of PRIVACY_NOTICE.sections) assert.ok(section.heading && section.body.length > 20);
  // Wording nobody has approved must say so, and approved wording must have no gaps left in it.
  const gaps = PRIVACY_NOTICE.sections.some((section) => /\[[A-Z][^\]]*\]/.test(section.body));
  assert.equal(PRIVACY_NOTICE.placeholder || !gaps, true, "a notice with bracketed gaps must be marked a placeholder");
  if (/^draft/i.test(PRIVACY_NOTICE.version)) assert.equal(PRIVACY_NOTICE.placeholder, true);

  // Agreement counts only for the notice as it stands now.
  assert.equal(hasCurrentConsent(PRIVACY_NOTICE.version), true);
  for (const other of [null, undefined, "", "an-older-version"]) assert.equal(hasCurrentConsent(other), false);

  // Both switches are off unless set, exactly.
  assert.equal(consentRequired({}), false);
  assert.equal(consentRequired({ PRIVACY_CONSENT_REQUIRED: "false" }), false);
  assert.equal(consentRequired({ PRIVACY_CONSENT_REQUIRED: "1" }), false);
  assert.equal(consentRequired({ PRIVACY_CONSENT_REQUIRED: "true" }), true);
  for (const off of [undefined, "", "0", "7", "29", "-90", "90 days", "ninety", "1e3", "36.5"]) {
    assert.equal(photoRetentionDays({ PHOTO_RETENTION_DAYS: off }), null, String(off));
  }
  assert.equal(photoRetentionDays({ PHOTO_RETENTION_DAYS: "30" }), 30);
  assert.equal(photoRetentionDays({ PHOTO_RETENTION_DAYS: " 365 " }), 365);
});

test("the privacy notice, consent and data download are the student's own", async () => {
  const supervisor = await supervisorSession();
  const id = encodeURIComponent(student.student_id);
  for (const [method, path] of [["GET", "privacy"], ["POST", "privacy/consent"], ["GET", "data-export"]]) {
    const send = (token, who = id) =>
      jsonRequest(`/api/students/${who}/${path}`, method === "GET" ? { headers: token ? authHeaders(token) : {} } : jsonBody(token, "POST", {}));
    assert.equal((await jsonRequest(`/api/students/${id}/${path}`, { method })).response.status, 401, path);
    assert.equal((await send(coordinatorToken)).response.status, 403, path);
    assert.equal((await send(supervisor.token)).response.status, 403, path);
    assert.equal((await send(studentToken, "SOMEONE-ELSE")).response.status, 403, path);
  }

  const { response, body } = await jsonRequest(`/api/students/${id}/privacy`, { headers: authHeaders(studentToken) });
  assert.equal(response.status, 200);
  assert.equal(typeof body.notice.version, "string");
  assert.equal(typeof body.notice.placeholder, "boolean");
  assert.ok(body.notice.sections.length >= 4);
  assert.equal(body.current, body.consent_version === body.notice.version);

  // Agreeing to a version that was not the one shown is refused, and records nothing.
  for (const bad of [{}, { version: "something-older" }, { version: 1 }]) {
    const refused = await jsonRequest(`/api/students/${id}/privacy/consent`, jsonBody(studentToken, "POST", bad));
    assert.equal(refused.response.status, 409, JSON.stringify(bad));
  }
  const after = await jsonRequest(`/api/students/${id}/privacy`, { headers: authHeaders(studentToken) });
  assert.deepEqual([after.body.consent_at, after.body.consent_version], [body.consent_at, body.consent_version]);
});

test("the data download holds the student's records and never a password", async () => {
  const id = encodeURIComponent(student.student_id);
  const response = await fetch(new URL(`/api/students/${id}/data-export`, apiBaseUrl), { headers: authHeaders(studentToken) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition"), /^attachment; filename="internet-my-data-\d{4}-\d{2}-\d{2}\.json"$/);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const raw = await response.text();
  const data = JSON.parse(raw);
  for (const key of ["account", "attendance", "absences", "tasks", "documents", "journals", "evaluations", "complaints", "complaint_messages", "schedule", "notifications"]) {
    assert.ok(key in data, key);
  }
  // The newer records: tasks worked on each day, weekly items, and the student's notification choices.
  for (const key of ["tasks_worked_on", "weekly_requirement_items", "notification_choices"]) {
    assert.ok(Array.isArray(data[key]), key);
  }
  const logIds = new Set(data.attendance.map((row) => row.id));
  for (const row of data.tasks_worked_on) assert.ok(logIds.has(row.attendance_id), "a task worked on belongs to one of the student's own logs");
  for (const row of data.weekly_requirement_items) assert.equal(row.student_id, student.student_id);
  // Notes written about the student by staff are not the student's to download.
  assert.equal("student_notes" in data, false);
  assert.equal(raw.includes('"reminded_at":'), false, "reminder bookkeeping is not part of the record");
  assert.equal(data.account.student_id, student.student_id);
  assert.equal(data.account.email, student.email);
  for (const secret of ["password", "auth_version", "must_change_password"]) {
    assert.equal(raw.includes(`"${secret}":`), false, `${secret} must not be in the download`);
  }
  // Only this student's rows.
  for (const key of ["attendance", "absences", "tasks", "documents", "journals", "complaints", "schedule", "notifications"]) {
    for (const row of data[key]) assert.equal(row.student_id, student.student_id, key);
  }
  // It agrees with what the app itself shows.
  const own = await jsonRequest(`/api/attendance/${id}`, { headers: authHeaders(studentToken) });
  assert.equal(data.attendance.length, own.body.attendance.length);
});

test("agreeing to the privacy notice is recorded once and kept", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const id = encodeURIComponent(student.student_id);
  const pool = localTestPool();
  const read = async () => (await jsonRequest(`/api/students/${id}/privacy`, { headers: authHeaders(studentToken) })).body;
  const before = await pool.query(`SELECT privacy_consent_at, privacy_consent_version FROM students WHERE student_id = $1`, [student.student_id]);
  try {
    await pool.query(`UPDATE students SET privacy_consent_at = NULL, privacy_consent_version = NULL WHERE student_id = $1`, [student.student_id]);
    const fresh = await read();
    assert.deepEqual([fresh.current, fresh.consent_at, fresh.consent_version], [false, null, null]);

    const agree = () => jsonRequest(`/api/students/${id}/privacy/consent`, jsonBody(studentToken, "POST", { version: fresh.notice.version }));
    const first = await agree();
    assert.equal(first.response.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.current, true);
    assert.equal(first.body.consent_version, fresh.notice.version);
    assert.ok(first.body.consent_at);
    // Agreeing again keeps the first time.
    const second = await agree();
    assert.equal(second.body.consent_at, first.body.consent_at);
    assert.equal((await read()).current, true);

    // An agreement to an older notice is no longer current, and agreeing again takes a new time.
    await pool.query(`UPDATE students SET privacy_consent_version = 'an-older-version', privacy_consent_at = '2001-01-01' WHERE student_id = $1`, [student.student_id]);
    assert.equal((await read()).current, false);
    const renewed = await agree();
    assert.equal(renewed.body.current, true);
    assert.notEqual(new Date(renewed.body.consent_at).getFullYear(), 2001);

    // It is in the data download.
    const download = await jsonRequest(`/api/students/${id}/data-export`, { headers: authHeaders(studentToken) });
    assert.equal(download.body.account.privacy_consent_version, fresh.notice.version);
  } finally {
    await pool.query(`UPDATE students SET privacy_consent_at = $2, privacy_consent_version = $3 WHERE student_id = $1`,
      [student.student_id, before.rows[0].privacy_consent_at, before.rows[0].privacy_consent_version]);
    await pool.end();
  }
});

/*
| Supervisor: correcting the times on a log
*/

test("only the intern's supervisor can correct a log's times, and the request is checked first", async () => {
  const supervisor = await supervisorSession();
  const good = { time_in: "08:00", break_time: "12:00", break_end_time: "13:00", time_out: "17:00", reason: "Phone clock was wrong." };
  const send = (target, body, token = supervisor.token) =>
    jsonRequest(`/api/attendance/${target}/times`, jsonBody(token, "PATCH", body));

  assert.equal((await jsonRequest("/api/attendance/1/times", { method: "PATCH" })).response.status, 401);
  assert.equal((await send("1", good, studentToken)).response.status, 403);
  assert.equal((await send("1", good, coordinatorToken)).response.status, 403);
  assert.equal((await send("abc", good)).response.status, 404);
  assert.equal((await send("999999999", good)).response.status, 404);

  // Refused before the log is even looked up.
  for (const bad of [
    { ...good, time_in: "8am" }, { ...good, time_out: "25:00" }, { ...good, time_in: "" }, { ...good, time_in: 800 },
    { ...good, break_end_time: null }, { ...good, break_time: null },
    { ...good, time_out: "07:00" }, { ...good, break_time: "13:00", break_end_time: "12:00" }, { ...good, break_end_time: "17:30" },
    { ...good, time_out: "08:00" },
    { ...good, reason: "" }, { ...good, reason: "no" }, { ...good, reason: "x".repeat(501) },
  ]) {
    assert.equal((await send("999999999", bad)).response.status, 400, JSON.stringify(bad).slice(0, 90));
  }
});

test("a correction recomputes the hours, tells the intern, and is closed once the coordinator acknowledges", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const supervisor = await supervisorSession();
  const pool = localTestPool();
  const day = "2001-03-05";
  const clear = async () => {
    await pool.query(`DELETE FROM attendance WHERE student_id = $1 AND date = $2`, [student.student_id, day]);
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 AND title = 'Attendance times corrected'`, [student.student_id]);
  };
  await clear();
  try {
    const made = await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status)
       VALUES ($1, $2, $2::date + TIME '08:00', $2::date + TIME '17:00', 9, 'Pending') RETURNING id`,
      [student.student_id, day]
    );
    const id = made.rows[0].id;
    const send = (body) => jsonRequest(`/api/attendance/${id}/times`, jsonBody(supervisor.token, "PATCH", body));
    const stored = async () => (await pool.query(
      `SELECT TO_CHAR(time_in, 'HH24:MI') AS time_in, TO_CHAR(break_time, 'HH24:MI') AS break_time,
              TO_CHAR(break_end_time, 'HH24:MI') AS break_end_time, TO_CHAR(time_out, 'HH24:MI') AS time_out,
              hours::float AS hours, status, time_correction_reason, time_corrected_by FROM attendance WHERE id = $1`, [id])).rows[0];

    // The same times again are not a correction.
    assert.equal((await send({ time_in: "08:00", time_out: "17:00", reason: "Nothing changed." })).response.status, 400);

    // A break added and a later start: 08:30 to 17:00 less one hour is 7.5.
    const fixed = await send({ time_in: "08:30", break_time: "12:00", break_end_time: "13:00", time_out: "17:00", reason: "Arrived at 8:30; lunch was not logged." });
    assert.equal(fixed.response.status, 200, JSON.stringify(fixed.body));
    assert.equal(Number(fixed.body.attendance.hours), 7.5);
    assert.deepEqual(fixed.body.before, { time_in: "08:00", break_time: null, break_end_time: null, time_out: "17:00", hours: 9 });
    assert.deepEqual(fixed.body.after, { time_in: "08:30", break_time: "12:00", break_end_time: "13:00", time_out: "17:00", hours: 7.5 });
    let row = await stored();
    assert.deepEqual([row.time_in, row.break_time, row.break_end_time, row.time_out, row.hours], ["08:30", "12:00", "13:00", "17:00", 7.5]);
    assert.equal(row.status, "Pending", "the status is left as it was");
    assert.equal(row.time_corrected_by, supervisor.supervisor.supervisor_id);

    // The time-out removed: the log is open again and has no hours.
    const reopened = await send({ time_in: "08:30", time_out: null, reason: "They had not left yet." });
    assert.equal(reopened.response.status, 200);
    row = await stored();
    assert.deepEqual([row.break_time, row.time_out, row.hours], [null, null, null]);
    await send({ time_in: "08:30", time_out: "16:30", reason: "Left at 4:30." });
    assert.equal((await stored()).hours, 8);

    // The intern is told, sees it on their log, and the notification opens their attendance.
    const own = await jsonRequest(`/api/attendance/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) });
    assert.equal(own.body.attendance.find((log) => log.id === id).time_correction_reason, "Left at 4:30.");
    const notes = await jsonRequest(`/api/notifications/student/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) });
    const told = notes.body.notifications.find((item) => item.title === "Attendance times corrected");
    assert.equal(told?.link, `/daily-log?focus=attendance-${id}`);
    assert.match(told.message, /Left at 4:30\./);

    // Before and after are in the audit log.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const audit = await auditOnceWritten("action=attendance.correct_times&limit=10", authHeaders(coordinatorToken), (entries) => entries.some((entry) => String(entry.entity_id) === String(id)));
    const first = audit.body.entries.filter((entry) => String(entry.entity_id) === String(id)).pop();
    assert.equal(first.details.before, "in 08:00, no break, out 17:00, 9 h");
    assert.equal(first.details.after, "in 08:30, break 12:00 to 13:00, out 17:00, 7.5 h");

    // Rejected and acknowledged by the coordinator: closed.
    await pool.query(`UPDATE attendance SET status = 'Rejected', flag_acknowledged_at = NOW() WHERE id = $1`, [id]);
    const closed = await send({ time_in: "09:00", time_out: "16:30", reason: "Trying again." });
    assert.equal(closed.response.status, 409);
    assert.equal((await stored()).time_in, "08:30");
  } finally {
    await clear();
    await pool.end();
  }
});

/*
| Time record certification
*/

test("a time record's certifications are read by the people on it, and certified only by the supervisor", async () => {
  const supervisor = await supervisorSession();
  const id = encodeURIComponent(student.student_id);
  const path = `/api/dtr-certifications/${id}`;
  assert.equal((await jsonRequest(path)).response.status, 401);
  for (const token of [studentToken, supervisor.token, coordinatorToken]) {
    const { response, body } = await jsonRequest(path, { headers: authHeaders(token) });
    assert.equal(response.status, 200);
    assert.ok(Array.isArray(body.certifications));
  }
  assert.equal((await jsonRequest("/api/dtr-certifications/SOMEONE-ELSE", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/dtr-certifications/SOMEONE-ELSE", { headers: authHeaders(supervisor.token) })).response.status, 403);

  const certify = (body, token = supervisor.token) => jsonRequest("/api/dtr-certifications", jsonBody(token, "POST", body));
  const good = { student_id: student.student_id, month: "2001-04" };
  assert.equal((await certify(good, studentToken)).response.status, 403);
  assert.equal((await certify(good, coordinatorToken)).response.status, 403);
  for (const bad of [{}, { month: "2001-04" }, { ...good, month: "April 2001" }, { ...good, month: "2001-13" }, { ...good, month: "2099-01" }]) {
    assert.equal((await certify(bad)).response.status, 400, JSON.stringify(bad));
  }
  assert.equal((await certify({ student_id: "SOMEONE-ELSE", month: "2001-04" })).response.status, 403);
  // A month with no logs has nothing to certify.
  assert.equal((await certify({ student_id: student.student_id, month: "1999-01" })).response.status, 409);
  for (const target of ["999999999", "abc"]) {
    assert.equal((await jsonRequest(`/api/dtr-certifications/${target}`, jsonBody(supervisor.token, "DELETE", {}))).response.status, 404, target);
  }
  assert.equal((await jsonRequest("/api/dtr-certifications/1", jsonBody(studentToken, "DELETE", {}))).response.status, 403);
});

test("a month is certified once, only when its logs are settled, and can be withdrawn", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const supervisor = await supervisorSession();
  const pool = localTestPool();
  const month = "2001-04";
  const clear = async () => {
    await pool.query(`DELETE FROM dtr_certifications WHERE student_id = $1 AND month = $2`, [student.student_id, month]);
    await pool.query(`DELETE FROM attendance WHERE student_id = $1 AND TO_CHAR(date, 'YYYY-MM') = $2`, [student.student_id, month]);
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 AND title = 'Time record certified'`, [student.student_id]);
  };
  await clear();
  try {
    await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, time_out, hours, status) VALUES
        ($1, '2001-04-02', '2001-04-02 08:00', '2001-04-02 17:00', 8, 'Verified'),
        ($1, '2001-04-03', '2001-04-03 08:00', '2001-04-03 16:30', 7.5, 'Verified'),
        ($1, '2001-04-04', '2001-04-04 08:00', '2001-04-04 17:00', 8, 'Rejected'),
        ($1, '2001-04-05', '2001-04-05 08:00', '2001-04-05 17:00', 8, 'Pending')`,
      [student.student_id]
    );
    const certify = () => jsonRequest("/api/dtr-certifications", jsonBody(supervisor.token, "POST", { student_id: student.student_id, month }));

    // One log still waiting: not yet.
    const early = await certify();
    assert.equal(early.response.status, 409);
    assert.match(early.body.message, /1 log in that month is still open or waiting/);
    await pool.query(`UPDATE attendance SET status = 'Verified' WHERE student_id = $1 AND date = '2001-04-05'`, [student.student_id]);

    const done = await certify();
    assert.equal(done.response.status, 201, JSON.stringify(done.body));
    const certification = done.body.certification;
    // Verified hours only; the rejected day is logged but not counted.
    assert.deepEqual(
      [certification.month, certification.verified_hours, certification.days_logged, certification.certified_by_name],
      [month, 23.5, 4, supervisor.supervisor.name]
    );
    assert.equal((await certify()).response.status, 409, "one certification per month");

    // The student sees it and is told.
    const seen = await jsonRequest(`/api/dtr-certifications/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) });
    assert.ok(seen.body.certifications.some((item) => item.id === certification.id));
    const notes = await jsonRequest(`/api/notifications/student/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) });
    assert.equal(notes.body.notifications.find((item) => item.title === "Time record certified")?.link, "/time-record");

    // Withdrawn, then certified again.
    const withdrawn = await jsonRequest(`/api/dtr-certifications/${certification.id}`, jsonBody(supervisor.token, "DELETE", {}));
    assert.equal(withdrawn.response.status, 200);
    assert.equal((await jsonRequest(`/api/dtr-certifications/${certification.id}`, jsonBody(supervisor.token, "DELETE", {}))).response.status, 404);
    assert.equal((await certify()).response.status, 201);

    await new Promise((resolve) => setTimeout(resolve, 400));
    const audit = await auditOnceWritten("action=dtr&limit=10", authHeaders(coordinatorToken), (entries) =>
      entries.filter((entry) => entry.entity_id === student.student_id).slice(0, 3).map((entry) => entry.action).join() === "dtr.certify,dtr.withdraw,dtr.certify"
    );
    const actions = audit.body.entries.filter((entry) => entry.entity_id === student.student_id).slice(0, 3).map((entry) => entry.action);
    assert.deepEqual(actions, ["dtr.certify", "dtr.withdraw", "dtr.certify"]);
  } finally {
    await clear();
    await pool.end();
  }
});

/*
| Final evaluation
*/

test("the evaluation form is read by everyone signed in and changed only by the coordinator, with checks", async () => {
  const supervisor = await supervisorSession();
  assert.equal((await jsonRequest("/api/evaluation-form")).response.status, 401);
  for (const token of [studentToken, supervisor.token, coordinatorToken]) {
    const { response, body } = await jsonRequest("/api/evaluation-form", { headers: authHeaders(token) });
    assert.equal(response.status, 200);
    assert.ok(body.form, "there is a form to fill in");
    assert.ok(body.form.criteria.length >= 2);
    assert.equal(typeof body.form.is_sample, "boolean");
    // Since November 2026 a criterion may also carry a weight and a sentence per rating (FM-AA-INT-13).
    for (const criterion of body.form.criteria) {
      for (const key of ["description", "key", "label"]) assert.ok(key in criterion, key);
      for (const key of Object.keys(criterion)) assert.ok(["description", "key", "label", "weight", "levels"].includes(key), key);
    }
  }
  const systemToken = await systemCoordinatorToken();
  const save = (body, token = systemToken) => jsonRequest("/api/coordinator/evaluation-form", jsonBody(token, "PUT", body));
  const good = { name: "Final evaluation", scale_max: 5, criteria: [{ label: "Quality of work", description: "" }, { label: "Conduct", description: "" }] };
  assert.equal((await save(good, studentToken)).response.status, 403);
  assert.equal((await save(good, supervisor.token)).response.status, 403);
  // A campus coordinator is refused before the body is read; the form is as it was.
  const formBefore = (await jsonRequest("/api/evaluation-form", { headers: authHeaders(coordinatorToken) })).body;
  assert.equal(formBefore.can_edit, false);
  for (const body of [good, {}]) {
    const refused = await save(body, coordinatorToken);
    assert.equal(refused.response.status, 403);
    assert.equal(refused.body.code, "FORM_IS_SHARED");
  }
  assert.equal((await jsonRequest("/api/evaluation-form", { headers: authHeaders(coordinatorToken) })).body.form.id, formBefore.form?.id);
  for (const bad of [{}, { ...good, name: "x" }, { ...good, scale_max: 2 }, { ...good, scale_max: 11 }, { ...good, scale_max: 4.5 },
    { ...good, criteria: [] }, { ...good, criteria: [{ label: "Only one" }] }, { ...good, criteria: "Quality" },
    { ...good, criteria: [{ label: "Ok one" }, { label: "x" }] }, { ...good, criteria: [{ label: "Same" }, { label: "same" }] },
    { ...good, criteria: [{ label: "Fine", description: "x".repeat(301) }, { label: "Other" }] },
    { ...good, criteria: Array.from({ length: 21 }, (_, index) => ({ label: `Criterion ${index}` })) }]) {
    assert.equal((await save(bad)).response.status, 400, JSON.stringify(bad).slice(0, 80));
  }

  // The final evaluation itself: who may read and write it.
  const id = encodeURIComponent(student.student_id);
  assert.equal((await jsonRequest(`/api/final-evaluations/${id}`)).response.status, 401);
  for (const token of [studentToken, supervisor.token, coordinatorToken]) {
    const read = await jsonRequest(`/api/final-evaluations/${id}`, { headers: authHeaders(token) });
    assert.equal(read.response.status, 200);
    assert.ok("evaluation" in read.body);
  }
  assert.equal((await jsonRequest("/api/final-evaluations/SOMEONE-ELSE", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/final-evaluations/SOMEONE-ELSE", { headers: authHeaders(supervisor.token) })).response.status, 403);
  const put = (token, who = id) => jsonRequest(`/api/final-evaluations/${who}`, jsonBody(token, "PUT", { ratings: {}, remarks: "Good work throughout." }));
  assert.equal((await put(studentToken)).response.status, 403);
  assert.equal((await put(coordinatorToken)).response.status, 403);
  assert.equal((await put(supervisor.token, "SOMEONE-ELSE")).response.status, 403);
});

test("a final evaluation rates every criterion once per student and keeps the form it was written on", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const supervisor = await supervisorSession();
  const pool = localTestPool();
  const id = encodeURIComponent(student.student_id);
  const formsBefore = (await pool.query(`SELECT id, is_active FROM evaluation_forms ORDER BY id`)).rows;
  const kept = (await pool.query(`SELECT * FROM final_evaluations WHERE student_id = $1`, [student.student_id])).rows[0];
  await pool.query(`DELETE FROM final_evaluations WHERE student_id = $1`, [student.student_id]);
  try {
    const form = (await jsonRequest("/api/evaluation-form", { headers: authHeaders(supervisor.token) })).body.form;
    const all = (value) => Object.fromEntries(form.criteria.map((criterion) => [criterion.key, value]));
    const put = (body) => jsonRequest(`/api/final-evaluations/${id}`, jsonBody(supervisor.token, "PUT", { form_id: form.id, ...body }));

    // Every criterion, in range, whole numbers; remarks required.
    const first = form.criteria[0].key;
    for (const bad of [{ ratings: {}, remarks: "Good work throughout." }, { ratings: { ...all(4), [first]: 0 }, remarks: "Good work throughout." },
      { ratings: { ...all(4), [first]: form.scale_max + 1 }, remarks: "Good work throughout." }, { ratings: { ...all(4), [first]: 3.5 }, remarks: "Good work throughout." },
      { ratings: { ...all(4), [first]: "4" }, remarks: "Good work throughout." }, { ratings: all(4), remarks: "Good." }, { ratings: all(4) }]) {
      assert.equal((await put(bad)).response.status, 400, JSON.stringify(bad).slice(0, 80));
    }
    // A form that is no longer the one in use.
    assert.equal((await jsonRequest(`/api/final-evaluations/${id}`, jsonBody(supervisor.token, "PUT", { form_id: form.id + 9999, ratings: all(4), remarks: "Good work throughout." }))).response.status, 409);

    const ratings = { ...all(4), [first]: 5 };
    const sent = await put({ ratings, remarks: "  Reliable and quick to learn.  " });
    assert.equal(sent.response.status, 201, JSON.stringify(sent.body));
    const expected = Math.round(((4 * (form.criteria.length - 1) + 5) / form.criteria.length) * 100) / 100;
    assert.equal(sent.body.evaluation.average, expected);
    assert.equal(sent.body.evaluation.remarks, "Reliable and quick to learn.");
    assert.deepEqual(sent.body.evaluation.form_snapshot.criteria, form.criteria);
    assert.equal(sent.body.evaluation.supervisor_name, supervisor.supervisor.name);

    // Sent again: the same one, changed. Still one per student.
    const changed = await put({ ratings: all(3), remarks: "Reliable and quick to learn." });
    assert.equal(changed.response.status, 200);
    assert.equal(changed.body.evaluation.id, sent.body.evaluation.id);
    assert.equal(changed.body.evaluation.average, 3);

    // The student and the coordinator read the same thing; it is on the checklist and in the download.
    for (const token of [studentToken, coordinatorToken]) {
      const read = await jsonRequest(`/api/final-evaluations/${id}`, { headers: authHeaders(token) });
      assert.equal(read.body.evaluation.average, 3);
    }
    const checklist = await jsonRequest(`/api/students/${id}/completion`, { headers: authHeaders(studentToken) });
    assert.equal(checklist.body.items.find((item) => item.key === "evaluation").done, true);
    const download = await jsonRequest(`/api/students/${id}/data-export`, { headers: authHeaders(studentToken) });
    assert.equal(download.body.final_evaluation.remarks, "Reliable and quick to learn.");
    const notes = await jsonRequest(`/api/notifications/student/${id}`, { headers: authHeaders(studentToken) });
    assert.equal(notes.body.notifications.find((item) => item.title === "Final evaluation submitted")?.link, "/student/resolution?tab=evaluation");

    // The coordinator changes the form: a new one is in use, no longer a sample; the evaluation keeps its own.
    const saved = await jsonRequest("/api/coordinator/evaluation-form", jsonBody(await systemCoordinatorToken(), "PUT", {
      name: "Test form", scale_max: 4, criteria: [{ label: "  Punctuality ", description: "On time." }, { label: "Output" }],
    }));
    assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.form.criteria, [{ key: "c1", label: "Punctuality", description: "On time." }, { key: "c2", label: "Output", description: "" }]);
    assert.equal(saved.body.form.is_sample, false);
    const now = (await jsonRequest("/api/evaluation-form", { headers: authHeaders(studentToken) })).body.form;
    assert.equal(now.id, saved.body.form.id);
    const still = await jsonRequest(`/api/final-evaluations/${id}`, { headers: authHeaders(studentToken) });
    assert.deepEqual(still.body.evaluation.form_snapshot.criteria, form.criteria);
    // The old form can no longer be submitted.
    assert.equal((await put({ ratings: all(4), remarks: "Reliable and quick to learn." })).response.status, 409);
  } finally {
    // Put the forms and the student's evaluation back as they were.
    await pool.query(`DELETE FROM evaluation_forms WHERE id <> ALL($1::int[])`, [formsBefore.map((row) => row.id)]);
    for (const row of formsBefore) await pool.query(`UPDATE evaluation_forms SET is_active = $2 WHERE id = $1`, [row.id, row.is_active]);
    await pool.query(`DELETE FROM final_evaluations WHERE student_id = $1`, [student.student_id]);
    if (kept) {
      await pool.query(
        `INSERT INTO final_evaluations (student_id, form_id, form_snapshot, supervisor_id, supervisor_name, ratings, average, remarks, submitted_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [kept.student_id, kept.form_id, kept.form_snapshot, kept.supervisor_id, kept.supervisor_name, kept.ratings, kept.average, kept.remarks, kept.submitted_at, kept.updated_at]
      );
    }
    await pool.query(`DELETE FROM notifications WHERE title LIKE 'Final evaluation %' AND (student_id = $1 OR entity_id = $1)`, [student.student_id]);
    await pool.end();
  }
});

/*
| Notification preferences
*/

test("the notification rules: which category a type falls in, and what each role is offered", () => {
  require("tsx/cjs");
  const { categoryOf, categoriesFor } = require("../src/services/notificationPreferences.ts");
  assert.equal(categoryOf("attendance"), "attendance");
  assert.equal(categoryOf("comment"), "task");
  assert.equal(categoryOf("TASK"), "task");
  for (const other of ["info", "warning", "complaint", "", undefined, null]) assert.equal(categoryOf(other), "other");
  // A student is not offered the summary email; staff are, and it has no push.
  assert.equal(categoriesFor("student").some((item) => item.key === "digest"), false);
  for (const role of ["supervisor", "coordinator"]) {
    const digest = categoriesFor(role).find((item) => item.key === "digest");
    assert.deepEqual([digest.has_push, digest.has_email], [false, true]);
  }
  for (const role of ["student", "supervisor", "coordinator"]) {
    assert.ok(categoriesFor(role).some((item) => item.key === "other"), "nothing is left without a category");
  }
});

test("each person keeps their own notification choices, and they default to on", async (t) => {
  const supervisor = await supervisorSession();
  const path = "/api/notification-preferences";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { method: "PUT" })).response.status, 401);
  const read = async (token) => (await jsonRequest(path, { headers: authHeaders(token) })).body.categories;
  const put = (body, token = studentToken) => jsonRequest(path, jsonBody(token, "PUT", body));

  for (const token of [studentToken, supervisor.token, coordinatorToken]) {
    for (const item of await read(token)) {
      assert.deepEqual(Object.keys(item).sort(), ["about", "email", "has_email", "has_push", "key", "label", "push"]);
      // A switch that does not exist is never reported as on.
      if (!item.has_push) assert.equal(item.push, false);
      if (!item.has_email) assert.equal(item.email, false);
    }
  }
  for (const bad of [{}, { category: "attendance" }, { category: "nonsense", push: false }, { category: "attendance", push: "no" },
    { category: "attendance", email: false }, { category: "digest", email: false }]) {
    assert.equal((await put(bad)).response.status, 400, JSON.stringify(bad));
  }
  assert.equal((await put({ category: "digest", push: false }, supervisor.token)).response.status, 400, "the summary email is not pushed");

  if (process.env.ALLOW_TEST_WRITES !== "true") return;
  const pool = localTestPool();
  const clear = () => pool.query(`DELETE FROM notification_preferences WHERE account_id IN ($1, $2)`, [student.student_id, supervisor.supervisor.supervisor_id]);
  await clear();
  try {
    const find = (list, key) => list.find((item) => item.key === key);
    assert.equal(find(await read(studentToken), "task").push, true, "on until turned off");
    const off = await put({ category: "task", push: false });
    assert.equal(off.response.status, 200, JSON.stringify(off.body));
    assert.deepEqual([off.body.category.push, off.body.category.email], [false, true], "the other switch is left alone");
    await put({ category: "task", email: false });
    const mine = find(await read(studentToken), "task");
    assert.deepEqual([mine.push, mine.email], [false, false]);
    // Someone else's choices are their own.
    assert.equal(find(await read(supervisor.token), "task").push, true);
    assert.equal((await put({ category: "digest", email: false }, supervisor.token)).body.category.email, false);

    require("tsx/cjs");
    const { allowsChannel } = require("../src/services/notificationPreferences.ts");
    assert.equal(await allowsChannel(pool, "student", student.student_id, "task", "push"), false);
    assert.equal(await allowsChannel(pool, "student", student.student_id, "attendance", "push"), true);
    assert.equal(await allowsChannel(pool, "supervisor", supervisor.supervisor.supervisor_id, "digest", "email"), false);

    // Turned off or not, the notification itself is still written.
    const before = (await jsonRequest(`/api/notifications/student/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) })).body.notifications.length;
    await pool.query(`INSERT INTO notifications (student_id, title, message, type, is_read) VALUES ($1, 'Preference check', 'Still here.', 'task', FALSE)`, [student.student_id]);
    const after = (await jsonRequest(`/api/notifications/student/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) })).body.notifications;
    assert.ok(after.length >= Math.min(before + 1, after.length) && after.some((item) => item.title === "Preference check"));
    await pool.query(`DELETE FROM notifications WHERE title = 'Preference check'`);
  } finally {
    await clear();
    await pool.end();
  }
});

/*
| Supervisor's daily summary email
*/

test("the summary email rules: the clock, the setting and the wording", () => {
  require("tsx/cjs");
  const { clockSetting, supervisorDigestLines } = require("../src/services/digests.ts");
  const { phClock } = require("../src/services/phTime.ts");
  assert.equal(clockSetting(undefined, "07:30"), "07:30");
  assert.equal(clockSetting(" 06:00 ", "07:30"), "06:00");
  for (const bad of ["7:30", "24:00", "07:60", "morning", ""]) assert.equal(clockSetting(bad, "07:30"), "07:30", bad);
  // 23:45 UTC on a Sunday is 07:45 on Monday in the Philippines.
  assert.deepEqual(phClock(new Date("2026-10-11T23:45:00Z")), { date: "2026-10-12", time: "07:45", weekday: 1 });
  assert.deepEqual(phClock(new Date("2026-10-11T16:00:00Z")), { date: "2026-10-12", time: "00:00", weekday: 1 });
  assert.deepEqual(supervisorDigestLines({ attendance: 0, tasks: 0, documents: 0, absences: 0, journals: 0 }), []);
  assert.deepEqual(
    supervisorDigestLines({ attendance: 1, tasks: 2, documents: 0, absences: 1, journals: 3 }),
    ["1 attendance log", "2 task submissions", "1 absence", "3 weekly reports"]
  );
});

test("a supervisor gets one summary a day, only when something waits and they want it", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  require("tsx/cjs");
  const { sendSupervisorDigests } = require("../src/services/digests.ts");
  const supervisor = await supervisorSession();
  const sid = supervisor.supervisor.supervisor_id;
  const pool = localTestPool();
  const day = "2001-06-04";
  const clear = async () => {
    await pool.query(`DELETE FROM digest_log WHERE period_key LIKE '2001-06-%'`);
    await pool.query(`DELETE FROM absences WHERE student_id = $1 AND date = $2`, [student.student_id, day]);
    await pool.query(`DELETE FROM notification_preferences WHERE account_id = $1 AND category = 'digest'`, [sid]);
  };
  await clear();
  const outbox = [];
  const send = async (email) => {
    outbox.push(email);
  };
  // Summaries for other supervisors in the database are not this test's business.
  const mine = () => outbox.filter((email) => email.to === supervisor.supervisor.email);
  const at = (time, date = day) => new Date(`${date}T${time}:00+08:00`);
  const run = (now, extra = {}) => sendSupervisorDigests(pool, { now, env: { FRONTEND_URL: "https://example.test/" }, smtpReady: true, send, ...extra });
  try {
    // Something is waiting for this supervisor.
    await pool.query(`INSERT INTO absences (student_id, date, reason, status) VALUES ($1, $2, 'Summary email test.', 'Pending')`, [student.student_id, day]);

    // No SMTP: nothing, and nothing is marked as sent.
    assert.deepEqual(await run(at("08:00"), { smtpReady: false }), []);
    // Before the time: nothing.
    await run(at("07:29"));
    assert.equal(mine().length, 0);
    // A later time can be set.
    await run(at("08:00"), { env: { SUPERVISOR_DIGEST_TIME: "09:00" } });
    assert.equal(mine().length, 0);

    // At the time: one email, saying what waits and where to go.
    const sent = await run(at("07:30"));
    assert.ok(sent.includes(sid));
    assert.equal(mine().length, 1);
    const email = mine()[0];
    assert.match(email.subject, /waiting for your decision/);
    assert.match(email.text, /absence/);
    assert.match(email.text, /https:\/\/example\.test\/supervisor\/dashboard/);
    assert.match(email.text, /Profile > Notifications/);
    assert.equal(/password/i.test(email.text), false);

    // Later the same day: not again. The next day: again.
    await run(at("15:00"));
    assert.equal(mine().length, 1);
    await run(at("07:45", "2001-06-05"));
    assert.equal(mine().length, 2);

    // An email that fails is tried again at the next check.
    await run(at("08:00", "2001-06-06"), { send: async () => { throw new Error("mail server down"); } });
    assert.equal(mine().length, 2);
    await run(at("08:05", "2001-06-06"));
    assert.equal(mine().length, 3);

    // Turned off by the supervisor: none.
    await jsonRequest("/api/notification-preferences", jsonBody(supervisor.token, "PUT", { category: "digest", email: false }));
    await run(at("08:00", "2001-06-07"));
    assert.equal(mine().length, 3);
    await jsonRequest("/api/notification-preferences", jsonBody(supervisor.token, "PUT", { category: "digest", email: true }));

    // Nothing waiting: none.
    await pool.query(`DELETE FROM absences WHERE student_id = $1 AND date = $2`, [student.student_id, day]);
    const queue = await jsonRequest("/api/supervisor/review-count", { headers: authHeaders(supervisor.token) });
    if (queue.body.waiting === 0) {
      await run(at("08:00", "2001-06-08"));
      assert.equal(mine().length, 3);
    }
  } finally {
    await clear();
    await pool.end();
  }
});

/*
| Imports: the supervisor import, and checking a file before importing it
*/

test("checking an import file creates nothing and says what would happen to each row", async () => {
  const supervisor = await supervisorSession();
  const stamp = Date.now();
  const check = (kind, rows, token = coordinatorToken) =>
    jsonRequest(`/api/coordinator/${kind}/import`, jsonBody(token, "POST", { [kind]: rows, dry_run: true }));

  for (const kind of ["students", "supervisors"]) {
    assert.equal((await jsonRequest(`/api/coordinator/${kind}/import`, { method: "POST" })).response.status, 401);
    assert.equal((await check(kind, [{}], studentToken)).response.status, 403);
    assert.equal((await check(kind, [{}], supervisor.token)).response.status, 403);
    assert.equal((await check(kind, [])).response.status, 400);
    assert.equal((await check(kind, Array.from({ length: 201 }, () => ({})))).response.status, 400);
  }

  const students = await check("students", [
    { student_id: `DRY-${stamp}`, name: "New Student", email: `dry.${stamp}@example.com` },
    { student_id: student.student_id, name: "Taken Id", email: `other.${stamp}@example.com` },
    { student_id: `DRY2-${stamp}`, name: "Taken Email", email: student.email.toUpperCase() },
    { student_id: `DRY-${stamp}`, name: "Twice In File", email: `twice.${stamp}@example.com` },
    { student_id: `DRY3-${stamp}`, name: "Bad Email", email: "nope" },
    { student_id: `DRY4-${stamp}`, name: "Weak Password", email: `weak.${stamp}@example.com`, password: "short" },
  ]);
  assert.equal(students.response.status, 200, JSON.stringify(students.body));
  assert.equal(students.body.dry_run, true);
  assert.deepEqual(students.body.results.map((row) => row.status), ["ok", "error", "error", "error", "error", "error"]);
  assert.deepEqual([students.body.ready, students.body.failed], [1, 5]);
  assert.match(students.body.results[1].message, /already exists/);
  assert.match(students.body.results[2].message, /already exists/);
  assert.match(students.body.results[3].message, /more than once/);
  assert.ok(students.body.results.every((row) => !("password" in row)), "a check hands out no passwords");

  const supervisors = await check("supervisors", [
    { supervisor_id: `DRYSUP-${stamp}`, name: "New Supervisor", email: `drysup.${stamp}@example.com`, company: "Acme" },
    { supervisor_id: supervisor.supervisor.supervisor_id, name: "Taken", email: `x.${stamp}@example.com` },
    { supervisor_id: "", name: "No Id", email: `y.${stamp}@example.com` },
  ]);
  assert.equal(supervisors.response.status, 200);
  assert.deepEqual(supervisors.body.results.map((row) => row.status), ["ok", "error", "error"]);

  // Nothing was created by any of it.
  const list = await jsonRequest(`/api/coordinator/students?q=${encodeURIComponent(`DRY-${stamp}`)}&limit=5`, { headers: authHeaders(coordinatorToken) });
  assert.equal(list.body.students.length, 0);
});

test("supervisors are imported from a file like students, each with a password to change", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const pool = localTestPool();
  const stamp = Date.now();
  const ids = [`IMP-A-${stamp}`, `IMP-B-${stamp}`];
  const count = async () => (await jsonRequest("/api/coordinator/audit?action=account.import&limit=1", { headers: authHeaders(coordinatorToken) })).body.total;
  try {
    const before = await count();
    const rows = [
      { supervisor_id: ids[0], name: "Imported One", email: `imp.a.${stamp}@example.com`, company: "Acme", department: "Accounts" },
      { supervisor_id: ids[1], name: "Imported Two", email: `imp.b.${stamp}@example.com`, password: "ChosenPassword123!" },
      { supervisor_id: ids[0], name: "Same Id Again", email: `imp.c.${stamp}@example.com` },
    ];
    await jsonRequest("/api/coordinator/supervisors/import", jsonBody(coordinatorToken, "POST", { supervisors: rows, dry_run: true }));
    const done = await jsonRequest("/api/coordinator/supervisors/import", jsonBody(coordinatorToken, "POST", { supervisors: rows }));
    assert.equal(done.response.status, 201, JSON.stringify(done.body));
    assert.deepEqual([done.body.created, done.body.failed], [2, 1]);
    assert.deepEqual(done.body.results.map((row) => row.status), ["created", "created", "error"]);
    assert.ok(done.body.results[0].password.length >= 12, "a generated password is handed back once");
    assert.equal(done.body.results[1].password, "ChosenPassword123!");

    // They can sign in, and must then set their own password.
    const session = await login("supervisor", `imp.a.${stamp}@example.com`, done.body.results[0].password);
    assert.ok(session.token);
    const stored = await pool.query(`SELECT must_change_password, company, supervisor_department_name(supervisors) AS department, password FROM supervisors WHERE supervisor_id = $1`, [ids[0]]);
    assert.equal(stored.rows[0].must_change_password, true);
    assert.deepEqual([stored.rows[0].company, stored.rows[0].department], ["Acme", "Accounts"]);
    assert.notEqual(stored.rows[0].password, done.body.results[0].password, "the password is stored hashed");

    // The import is in the audit log once; the check before it is not.
    await auditOnceWritten("action=account.import&limit=1", authHeaders(coordinatorToken), (_entries, body) => body.total >= before + 1);
    assert.equal(await count(), before + 1);
  } finally {
    await pool.query(`DELETE FROM supervisors WHERE supervisor_id = ANY($1::text[])`, [ids]);
    await pool.end();
  }
});

/*
| Coordinator accounts
*/

test("coordinator accounts are managed only by coordinators, with the same password rules", async () => {
  const supervisor = await supervisorSession();
  const path = "/api/coordinator/coordinators";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403);

  const list = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
  assert.equal(list.response.status, 200);
  assert.equal(list.body.coordinators.filter((row) => row.is_self).length, 1);
  for (const row of list.body.coordinators) {
    assert.deepEqual(Object.keys(row).sort(), ["coordinator_id", "created_at", "department", "email", "is_active", "is_self", "name"]);
  }

  // The system gives the ID from the campus (services/staffIds.ts); none is sent.
  const good = { campus: "LN", name: "Second Coordinator", email: "second@example.com", password: "StartingPass123!" };
  const post = (body, token = coordinatorToken) => jsonRequest(path, jsonBody(token, "POST", body));
  assert.equal((await post(good, supervisor.token)).response.status, 403);
  for (const bad of [{}, { ...good, coordinator_id: "26-LN-699" }, { ...good, campus: "XX" }, { ...good, campus: undefined }, { ...good, name: "" },
    { ...good, email: "nope" }, { ...good, password: "short" }, { ...good, password: undefined }, { ...good, department: "x".repeat(151) }]) {
    assert.equal((await post(bad)).response.status, 400, JSON.stringify(bad).slice(0, 70));
  }
  // An email already in use.
  assert.equal((await post({ ...good, email: coordinatorEmail.toUpperCase() })).response.status, 409);

  // Not yourself, by either route.
  const me = encodeURIComponent(coordinator.coordinator_id);
  const off = await jsonRequest(`${path}/${me}/status`, jsonBody(coordinatorToken, "PATCH", { is_active: false }));
  assert.equal(off.response.status, 409);
  assert.match(off.body.message, /your own account/);
  const reset = await jsonRequest(`/api/coordinator/coordinators/${me}/reset-password`, jsonBody(coordinatorToken, "POST", { password: "AnotherPass123!" }));
  assert.equal(reset.response.status, 409);
  assert.equal((await jsonRequest(`${path}/${me}/status`, jsonBody(coordinatorToken, "PATCH", {}))).response.status, 400);
  assert.equal((await jsonRequest(`${path}/NOBODY-HERE/status`, jsonBody(coordinatorToken, "PATCH", { is_active: true }))).response.status, 404);
  // Still signed in after all of that.
  assert.equal((await jsonRequest(path, { headers: authHeaders(coordinatorToken) })).response.status, 200);
});

test("a second coordinator is created, must change their password, and can be deactivated by another but not by themselves", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const pool = localTestPool();
  const stamp = Date.now();
  let id = "";
  const email = `coord.${stamp}@example.com`;
  const path = "/api/coordinator/coordinators";
  try {
    const made = await jsonRequest(path, jsonBody(coordinatorToken, "POST", { campus: "LN", name: "Second Coordinator", email, department: "CCS", password: "StartingPass123!" }));
    assert.equal(made.response.status, 201, JSON.stringify(made.body));
    id = made.body.coordinator.coordinator_id;
    assert.match(id, /^\d{2}-LN-6\d\d$/, "the system gives a Lingayen coordinator ID");
    assert.equal(made.body.coordinator.is_active, true);
    assert.equal("password" in made.body.coordinator, false);
    assert.equal((await pool.query(`SELECT must_change_password FROM coordinators WHERE coordinator_id = $1`, [id])).rows[0].must_change_password, true);

    // They can sign in and use the coordinator's routes.
    const second = await login("coordinator", email, "StartingPass123!");
    assert.equal((await jsonRequest(path, { headers: authHeaders(second.token) })).response.status, 200);

    // A temporary password from another coordinator ends their sessions (system-issued OTP, Plan D Task 5).
    const reset = await jsonRequest(`${path}/${id}/reset-password`, jsonBody(coordinatorToken, "POST", { delivery: "print" }));
    assert.equal(reset.response.status, 200, JSON.stringify(reset.body));
    const issuedOtp = reset.body.password;
    assert.equal(typeof issuedOtp, "string");
    assert.equal((await jsonRequest(path, { headers: authHeaders(second.token) })).response.status, 401);
    const again = await login("coordinator", email, issuedOtp);
    // System-issued OTP forces a password change even outside production; change it now so subsequent checks work.
    assert.equal(again.must_change_password, true);
    const changed = await jsonRequest(
      `/api/coordinators/${encodeURIComponent(id)}/password`,
      jsonBody(again.token, "PUT", { current_password: issuedOtp, new_password: "TemporaryPass456!" })
    );
    assert.equal(changed.response.status, 200, JSON.stringify(changed.body));
    const afterChange = await login("coordinator", email, "TemporaryPass456!");

    // Deactivated: signed out at once, and cannot sign in.
    const off = await jsonRequest(`${path}/${id}/status`, jsonBody(coordinatorToken, "PATCH", { is_active: false }));
    assert.equal(off.response.status, 200);
    assert.equal(off.body.coordinator.is_active, false);
    assert.equal((await jsonRequest(path, { headers: authHeaders(afterChange.token) })).response.status, 401);
    const refused = await jsonRequest("/api/login/coordinator", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "TemporaryPass456!" }) });
    assert.notEqual(refused.response.status, 200);

    // Reactivated: they can sign in again, and they too cannot deactivate
    // themselves. (Since nobody can deactivate their own account and only
    // an active coordinator can deactivate another, one always remains.)
    assert.equal((await jsonRequest(`${path}/${id}/status`, jsonBody(coordinatorToken, "PATCH", { is_active: true }))).response.status, 200);
    const back = await login("coordinator", email, "TemporaryPass456!");
    const self = await jsonRequest(`${path}/${id}/status`, jsonBody(back.token, "PATCH", { is_active: false }));
    assert.equal(self.response.status, 409);
    assert.equal((await pool.query(`SELECT is_active FROM coordinators WHERE coordinator_id = $1`, [id])).rows[0].is_active, true);

    await new Promise((resolve) => setTimeout(resolve, 400));
    const audit = await auditOnceWritten("action=account&limit=30", authHeaders(coordinatorToken), (entries) =>
      ["account.create", "account.password_reset", "account.deactivate", "account.activate"].every((action) => entries.some((entry) => entry.entity_id === id && entry.action === action))
    );
    const actions = audit.body.entries.filter((entry) => entry.entity_id === id).map((entry) => entry.action);
    for (const action of ["account.create", "account.password_reset", "account.deactivate", "account.activate"]) assert.ok(actions.includes(action), action);
    assert.ok(audit.body.entries.filter((entry) => entry.entity_id === id).every((entry) => entry.entity_type === "coordinator"));
  } finally {
    await pool.query(`DELETE FROM coordinators WHERE coordinator_id = $1`, [id]);
    await pool.end();
  }
});

/*
| Staff account IDs (27 November 2026): YY-CODE-NNN, given by the system
*/

test("a coordinator's ID is the year, the campus and its next number in the campus's block, in order", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const year = new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", year: "2-digit" }).format(new Date());
  const path = "/api/coordinator/coordinators";
  const add = (campus, n) =>
    jsonRequest(path, jsonBody(coordinatorToken, "POST", { campus, name: `Numbered ${n}`, email: `numbered.${n}.${stamp}@demo.invalid`, password: "StartingPass123!" }));
  const made = [];
  try {
    // Bayambang: three letters, and its block starts at 300. Lower case is taken.
    const first = await add("bgu", 1);
    assert.equal(first.response.status, 201, JSON.stringify(first.body));
    made.push(first.body.coordinator.coordinator_id);
    assert.match(made[0], new RegExp(`^${year}-BGU-3\\d\\d$`));
    const second = await add("BGU", 2);
    assert.equal(second.response.status, 201, JSON.stringify(second.body));
    made.push(second.body.coordinator.coordinator_id);
    assert.equal(Number(made[1].slice(-3)), Number(made[0].slice(-3)) + 1, "the next one is one more");

    // In order across years: a number used in an earlier year is not given again.
    await pool.query(`INSERT INTO coordinators (coordinator_id, email, password, name) VALUES ($1, $2, 'x', 'Earlier Year')`, ["20-SM-850", `earlier.${stamp}@demo.invalid`]);
    made.push("20-SM-850");
    const after = await add("SM", 3);
    assert.equal(after.response.status, 201, JSON.stringify(after.body));
    made.push(after.body.coordinator.coordinator_id);
    assert.equal(after.body.coordinator.coordinator_id, `${year}-SM-851`);

    // A campus whose block is used up says so, and nothing is made.
    await pool.query(`INSERT INTO coordinators (coordinator_id, email, password, name) VALUES ($1, $2, 'x', 'Last Number')`, [`${year}-UR-999`, `last.${stamp}@demo.invalid`]);
    made.push(`${year}-UR-999`);
    const full = await add("UR", 4);
    assert.equal(full.response.status, 409);
    assert.match(full.body.message, /Every coordinator number for Urdaneta City \(900 to 999\) is used/);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM coordinators WHERE email = $1`, [`numbered.4.${stamp}@demo.invalid`])).rows[0].n, 0);

    // Two at the same moment get two numbers, never the same one.
    const both = await Promise.all([add("AC", 5), add("AC", 6)]);
    for (const one of both) {
      assert.equal(one.response.status, 201, JSON.stringify(one.body));
      made.push(one.body.coordinator.coordinator_id);
    }
    assert.notEqual(both[0].body.coordinator.coordinator_id, both[1].body.coordinator.coordinator_id);

    // The audit log names the ID the system gave.
    const audit = await auditOnceWritten("action=account.create&limit=20", authHeaders(coordinatorToken), (entries) => entries.some((entry) => entry.entity_id === made[0]));
    assert.ok(audit.body.entries.some((entry) => entry.entity_id === made[0] && entry.entity_type === "coordinator"));
  } finally {
    await pool.query(`DELETE FROM coordinators WHERE coordinator_id = ANY($1) OR email LIKE $2`, [made, `%.${stamp}@demo.invalid`]);
    await pool.end();
  }
});

test("admin:create takes the campus, and gives administrators 001 to 099 there", async (t) => {
  if (needsWrites(t)) return;
  const pool = localTestPool();
  const stamp = Date.now().toString(36);
  const emails = [`campus.a.${stamp}@demo.invalid`, `campus.b.${stamp}@demo.invalid`];
  try {
    runBackendScript("create-admin.ts", "--email", emails[0], "--name", "Bayambang Admin", "--campus", "BGU");
    runBackendScript("create-admin.ts", "--email", emails[1], "--name", "Bayambang Admin Two", "--campus", "bgu");
    const ids = (await pool.query(`SELECT admin_id FROM system_admins WHERE email = ANY($1) ORDER BY id`, [emails])).rows.map((row) => row.admin_id);
    assert.match(ids[0], /^\d{2}-BGU-0\d\d$/);
    assert.equal(Number(ids[1].slice(-3)), Number(ids[0].slice(-3)) + 1);
    assert.throws(() => runBackendScript("create-admin.ts", "--email", `campus.c.${stamp}@demo.invalid`, "--name", "Nowhere", "--campus", "XX"), "an unknown campus is refused");
  } finally {
    await pool.query(`DELETE FROM system_admins WHERE email LIKE $1`, [`campus.%.${stamp}@demo.invalid`]);
    await pool.end();
  }
});

/*
| Site visits
*/

test("site visits are the coordinator's, and each needs a real company, a past date and findings", async () => {
  const supervisor = await supervisorSession();
  const path = "/api/coordinator/site-visits";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403);
  const list = await jsonRequest(path, { headers: authHeaders(coordinatorToken) });
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body.visits));
  assert.equal((await jsonRequest(`${path}?company_id=abc`, { headers: authHeaders(coordinatorToken) })).response.status, 400);
  assert.equal((await jsonRequest(`${path}?company_id=999999999`, { headers: authHeaders(coordinatorToken) })).body.visits.length, 0);

  const good = { company_id: 999999999, visit_date: "2026-01-15", findings: "Met the supervisor; interns are well placed." };
  const post = (body, token = coordinatorToken) => jsonRequest(path, jsonBody(token, "POST", body));
  assert.equal((await post(good, supervisor.token)).response.status, 403);
  for (const bad of [{}, { ...good, company_id: "Acme" }, { ...good, company_id: 0 }, { ...good, visit_date: "15/01/2026" },
    { ...good, visit_date: "2099-01-01" }, { ...good, findings: "Fine." }, { ...good, findings: "x".repeat(3001) },
    { ...good, follow_up: "x".repeat(1001) }, good]) {
    assert.equal((await post(bad)).response.status, 400, JSON.stringify(bad).slice(0, 70));
  }
  for (const id of ["999999999", "abc"]) {
    assert.equal((await jsonRequest(`${path}/${id}`, jsonBody(coordinatorToken, "DELETE", {}))).response.status, 404, id);
  }
  assert.equal((await jsonRequest(`${path}/abc`, jsonBody(coordinatorToken, "PUT", good))).response.status, 404);
});

test("a visit is logged against a company, shows on the company, and can be corrected or removed", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const pool = localTestPool();
  const path = "/api/coordinator/site-visits";
  const name = `Visit Test Company ${Date.now()}`;
  let companyId;
  try {
    companyId = (await pool.query(`INSERT INTO companies (name) VALUES ($1) RETURNING id`, [name])).rows[0].id;
    const record = async () => (await jsonRequest("/api/coordinator/company-records", { headers: authHeaders(coordinatorToken) })).body.companies.find((item) => item.id === companyId);
    assert.deepEqual([(await record()).visits, (await record()).last_visit], [0, null]);

    const first = await jsonRequest(path, jsonBody(coordinatorToken, "POST", { company_id: companyId, visit_date: "2026-01-15", findings: "  Met the supervisor; interns are well placed.  ", follow_up: "" }));
    assert.equal(first.response.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.visit.company, name);
    assert.equal(first.body.visit.findings, "Met the supervisor; interns are well placed.");
    assert.equal(first.body.visit.follow_up, null);
    assert.equal(first.body.visit.visited_by_name, coordinator.name);
    await jsonRequest(path, jsonBody(coordinatorToken, "POST", { company_id: companyId, visit_date: "2026-03-02", findings: "Second visit: one intern was moved to another desk.", follow_up: "Ask for the new seating plan." }));

    // Newest first, for that company only; the company shows the count and the latest date.
    const mine = await jsonRequest(`${path}?company_id=${companyId}`, { headers: authHeaders(coordinatorToken) });
    assert.deepEqual(mine.body.visits.map((visit) => visit.visit_date), ["2026-03-02", "2026-01-15"]);
    assert.deepEqual([(await record()).visits, (await record()).last_visit], [2, "2026-03-02"]);

    const edited = await jsonRequest(`${path}/${first.body.visit.id}`, jsonBody(coordinatorToken, "PUT", { company_id: companyId, visit_date: "2026-01-16", findings: "Met the supervisor on the 16th, not the 15th." }));
    assert.equal(edited.response.status, 200);
    assert.equal(edited.body.visit.visit_date, "2026-01-16");
    assert.equal((await jsonRequest(`${path}/${first.body.visit.id}`, jsonBody(coordinatorToken, "DELETE", {}))).response.status, 200);
    assert.equal((await record()).visits, 1);

    await new Promise((resolve) => setTimeout(resolve, 400));
    const audit = await auditOnceWritten("action=site_visit&limit=10", authHeaders(coordinatorToken), (entries) => entries.filter((entry) => String(entry.entity_id) === String(companyId)).length >= 4);
    const actions = audit.body.entries.filter((entry) => String(entry.entity_id) === String(companyId)).map((entry) => entry.action);
    assert.deepEqual(actions, ["site_visit.remove", "site_visit.edit", "site_visit.log", "site_visit.log"]);
  } finally {
    if (companyId) {
      await pool.query(`DELETE FROM site_visits WHERE company_id = $1`, [companyId]);
      await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
    }
    await pool.end();
  }
});

/*
| Projections and alerts
*/

test("the projection counts remaining hours off against the schedule, skipping holidays", () => {
  require("tsx/cjs");
  const { projectFinish, missedScheduledDays } = require("../src/services/insights.ts");
  const week = { Monday: 8, Tuesday: 8, Wednesday: 8, Thursday: 8, Friday: 8 };
  const base = { today: "2026-10-09", requiredHours: 100, verifiedHours: 60, schedule: week, holidays: new Set() };

  // Friday 9 October, 40 hours left at 8 a day: Monday to Friday of the next week.
  const plain = projectFinish(base);
  assert.deepEqual([plain.remaining_hours, plain.weekly_hours, plain.projected_finish, plain.at_risk], [40, 40, "2026-10-16", false]);
  // A holiday in that week pushes it to the following Monday.
  assert.equal(projectFinish({ ...base, holidays: new Set(["2026-10-14"]) }).projected_finish, "2026-10-19");
  // Part of a day is still that day.
  assert.equal(projectFinish({ ...base, verifiedHours: 97 }).projected_finish, "2026-10-12");
  // Done: nothing to project, and never at risk.
  const done = projectFinish({ ...base, verifiedHours: 120 });
  assert.deepEqual([done.remaining_hours, done.projected_finish, done.at_risk], [0, null, false]);

  // At risk: after the term ends, or nothing scheduled, or absurdly far off.
  const late = projectFinish({ ...base, termEnd: "2026-10-15" });
  assert.equal(late.at_risk, true);
  assert.match(late.risk_reason, /after the term ends on 2026-10-15/);
  assert.equal(projectFinish({ ...base, termEnd: "2026-10-16" }).at_risk, false, "finishing on the last day is in time");
  const idle = projectFinish({ ...base, schedule: {} });
  assert.deepEqual([idle.projected_finish, idle.at_risk], [null, true]);
  assert.match(idle.risk_reason, /No working days/);
  assert.equal(projectFinish({ ...base, requiredHours: 100000, schedule: { Monday: 1 } }).at_risk, true);

  // Missed days: scheduled days back from yesterday with nothing on them.
  const missed = (accounted, extra = {}) =>
    missedScheduledDays({ today: "2026-10-16", since: "2026-09-01", schedule: week, holidays: new Set(), accounted: new Set(accounted), ...extra });
  assert.equal(missed(["2026-10-15"]), 0);
  // Friday 16th: Thu, Wed, Tue, Mon missed, then Friday the 9th was attended. The weekend does not count.
  assert.equal(missed(["2026-10-09"]), 4);
  assert.equal(missed(["2026-10-08"]), 5);
  assert.equal(missed(["2026-10-08"], { holidays: new Set(["2026-10-13"]) }), 4, "a holiday is not a missed day");
  assert.equal(missed([], { since: "2026-10-14" }), 2, "nothing is expected before the first day");
  assert.equal(missed([], { schedule: {} }), 0);
});

test("projections are scoped to who asks, and alerts are the coordinator's", async () => {
  const supervisor = await supervisorSession();
  assert.equal((await jsonRequest("/api/projections")).response.status, 401);
  const mine = await jsonRequest("/api/projections", { headers: authHeaders(studentToken) });
  assert.equal(mine.response.status, 200);
  assert.deepEqual(mine.body.projections.map((row) => row.student_id), [student.student_id], "a student sees only their own");
  const row = mine.body.projections[0];
  for (const key of ["remaining_hours", "weekly_hours", "projected_finish", "at_risk", "risk_reason", "required_hours", "verified_hours"]) assert.ok(key in row, key);
  assert.equal(row.remaining_hours, Math.max(0, Math.round((row.required_hours - row.verified_hours) * 100) / 100));
  if (row.projected_finish) assert.match(row.projected_finish, /^\d{4}-\d{2}-\d{2}$/);
  // A student cannot widen it.
  const widened = await jsonRequest("/api/projections?term=none", { headers: authHeaders(studentToken) });
  assert.deepEqual(widened.body.projections.map((item) => item.student_id), [student.student_id]);

  const interns = await jsonRequest(`/api/supervisor/${encodeURIComponent(supervisor.supervisor.supervisor_id)}/interns`, { headers: authHeaders(supervisor.token) });
  const theirs = await jsonRequest("/api/projections", { headers: authHeaders(supervisor.token) });
  assert.deepEqual(theirs.body.projections.map((item) => item.student_id).sort(), interns.body.interns.map((item) => item.student_id).sort());

  const all = await jsonRequest("/api/projections", { headers: authHeaders(coordinatorToken) });
  assert.ok(all.body.projections.length >= theirs.body.projections.length);
  assert.equal((await jsonRequest("/api/projections?term=abc", { headers: authHeaders(coordinatorToken) })).response.status, 400);
  assert.equal((await jsonRequest("/api/projections?term=999999999", { headers: authHeaders(coordinatorToken) })).body.projections.length, 0);

  assert.equal((await jsonRequest("/api/coordinator/alerts")).response.status, 401);
  assert.equal((await jsonRequest("/api/coordinator/alerts", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/alerts", { headers: authHeaders(supervisor.token) })).response.status, 403);
  const alerts = await jsonRequest("/api/coordinator/alerts", { headers: authHeaders(coordinatorToken) });
  assert.equal(alerts.response.status, 200);
  for (const alert of alerts.body.alerts) {
    assert.ok(["slow_supervisors", "moa_expiring", "missed_days", "at_risk"].includes(alert.key));
    assert.ok(alert.items.length > 0, "a kind with nothing in it is left out");
    assert.match(alert.link, /^\/coordinator\//);
  }
  // The at-risk alert and the projections agree.
  const risky = all.body.projections.filter((item) => item.at_risk).length;
  assert.equal(alerts.body.alerts.find((alert) => alert.key === "at_risk")?.items.length ?? 0, risky);
});

test("alerts pick up a slow supervisor and an agreement about to end, and the weekly email reports them once", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  require("tsx/cjs");
  const { coordinatorAlerts, sendCoordinatorDigests } = require("../src/services/insights.ts");
  const supervisor = await supervisorSession();
  const pool = localTestPool();
  const name = `Alert Test Company ${Date.now()}`;
  const clear = async () => {
    await pool.query(`DELETE FROM absences WHERE student_id = $1 AND reason = 'Alert test.'`, [student.student_id]);
    await pool.query(`DELETE FROM companies WHERE name LIKE 'Alert Test Company %'`);
    await pool.query(`DELETE FROM digest_log WHERE kind = 'coordinator_weekly' AND period_key LIKE '2031-%'`);
  };
  await clear();
  try {
    // Monday 6 January 2031, 08:00 in the Philippines.
    const monday = new Date("2031-01-06T08:00:00+08:00");
    await pool.query(`INSERT INTO companies (name, moa_expiry, is_active) VALUES ($1, '2031-01-20', TRUE)`, [name]);
    await pool.query(`INSERT INTO absences (student_id, date, reason, status, created_at) VALUES ($1, '2030-12-20', 'Alert test.', 'Pending', '2031-01-01 09:00')`, [student.student_id]);

    const alerts = await coordinatorAlerts(pool, monday);
    const moa = alerts.find((alert) => alert.key === "moa_expiring");
    assert.ok(moa.items.some((item) => item.label === name && /in 14 days/.test(item.detail)), JSON.stringify(moa));
    const slow = alerts.find((alert) => alert.key === "slow_supervisors");
    assert.ok(slow.items.some((item) => item.label === supervisor.supervisor.name), "five days waiting is more than three");

    const outbox = [];
    const run = (now, env = {}) => sendCoordinatorDigests(pool, { now, env: { FRONTEND_URL: "https://example.test", ...env }, smtpReady: true, send: async (email) => { outbox.push(email); } });
    const mine = () => outbox.filter((email) => email.to === coordinatorEmail);
    // Not on a Sunday, not before the time, not without SMTP.
    await run(new Date("2031-01-05T08:00:00+08:00"));
    await run(new Date("2031-01-06T07:00:00+08:00"));
    assert.deepEqual(await sendCoordinatorDigests(pool, { now: monday, smtpReady: false }), []);
    assert.equal(mine().length, 0);
    // Monday morning: one email, naming what was found.
    await run(monday);
    assert.equal(mine().length, 1);
    assert.match(mine()[0].text, new RegExp(name));
    assert.match(mine()[0].text, /https:\/\/example\.test\/coordinator\/dashboard/);
    await run(new Date("2031-01-06T15:00:00+08:00"));
    assert.equal(mine().length, 1, "once a week");
    // Another day can be chosen.
    await run(new Date("2031-01-08T08:00:00+08:00"), { COORDINATOR_DIGEST_DAY: "wed" });
    assert.equal(mine().length, 2);
  } finally {
    await clear();
    await pool.end();
  }
});

/*
| The programme report, and its agreement with the screens
*/

test("the report's figures match Monitoring, its company rows match its student rows, and the term filter narrows both", async () => {
  const supervisor = await supervisorSession();
  const path = "/api/coordinator/report";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403);
  assert.equal((await jsonRequest(`${path}?term=abc`, { headers: authHeaders(coordinatorToken) })).response.status, 400);

  const get = async (query = "") => (await jsonRequest(`${path}${query}`, { headers: authHeaders(coordinatorToken) })).body;
  const report = await get();
  const monitoring = (await jsonRequest("/api/coordinator/monitoring", { headers: authHeaders(coordinatorToken) })).body.students;

  // The same students, with the same verified hours, as Monitoring shows.
  assert.deepEqual(report.students.map((row) => row.student_id).sort(), monitoring.map((row) => row.student_id).sort());
  for (const row of report.students) {
    const shown = monitoring.find((item) => item.student_id === row.student_id);
    assert.ok(Math.abs(row.verified_hours - Number(shown.hours_rendered)) < 0.01, `${row.student_id}: ${row.verified_hours} vs ${shown.hours_rendered}`);
    assert.equal(row.completion, Math.min(100, Math.round((row.verified_hours / row.required_hours) * 100)));
    assert.equal(row.remaining_hours, Math.max(0, Math.round((row.required_hours - row.verified_hours) * 100) / 100));
  }
  // And the same projection the projections route gives.
  const projections = (await jsonRequest("/api/projections", { headers: authHeaders(coordinatorToken) })).body.projections;
  for (const row of report.students) {
    const projected = projections.find((item) => item.student_id === row.student_id);
    assert.deepEqual([row.projected_finish, row.at_risk], [projected.projected_finish, projected.at_risk], row.student_id);
  }

  // Every company row is the sum of its students' rows; nobody is counted twice or left out.
  const check = (data) => {
    assert.equal(data.companies.reduce((sum, row) => sum + row.students, 0), data.students.length);
    for (const company of data.companies) {
      const rows = data.students.filter((row) => ((row.company || "").trim() || "No company") === company.company);
      assert.equal(company.students, rows.length, company.company);
      assert.ok(Math.abs(company.verified_hours - rows.reduce((sum, row) => sum + row.verified_hours, 0)) < 0.01, company.company);
      assert.ok(Math.abs(company.required_hours - rows.reduce((sum, row) => sum + row.required_hours, 0)) < 0.01, company.company);
      assert.equal(company.at_risk, rows.filter((row) => row.at_risk).length, company.company);
      assert.equal(company.completed, rows.filter((row) => row.remaining_hours === 0 && row.required_hours > 0).length, company.company);
    }
  };
  check(report);

  // Each term's report is exactly the students Monitoring lists for that term, and the terms add up to the whole.
  const terms = (await jsonRequest("/api/coordinator/terms", { headers: authHeaders(coordinatorToken) })).body.terms;
  let counted = 0;
  for (const term of ["none", ...terms.map((item) => String(item.id))]) {
    const part = await get(`?term=${term}`);
    check(part);
    const listed = (await jsonRequest(`/api/coordinator/monitoring?term=${term}`, { headers: authHeaders(coordinatorToken) })).body.students;
    assert.deepEqual(part.students.map((row) => row.student_id).sort(), listed.map((row) => row.student_id).sort(), `term ${term}`);
    for (const row of part.students) assert.ok(report.students.some((whole) => whole.student_id === row.student_id && whole.verified_hours === row.verified_hours));
    counted += part.students.length;
  }
  assert.equal(counted, report.students.length, "every active student is in exactly one term's report, or in the one for no term");
  assert.equal((await get("?term=999999999")).students.length, 0);
});

/*
| The term filter on the dashboard and Analytics
*/

test("the dashboard and Analytics narrow to one term, and the terms add up to the whole", async () => {
  const headers = authHeaders(coordinatorToken);
  const get = async (path) => {
    const result = await jsonRequest(path, { headers });
    assert.equal(result.response.status, 200, `${path}: ${JSON.stringify(result.body).slice(0, 120)}`);
    return result.body;
  };
  for (const path of ["/api/coordinator/dashboard", "/api/coordinator/analytics"]) {
    assert.equal((await jsonRequest(`${path}?term=abc`, { headers })).response.status, 400, path);
    assert.equal((await jsonRequest(`${path}?term=1;DROP`, { headers })).response.status, 400, path);
    assert.equal((await jsonRequest(`${path}?term=none`, { headers: authHeaders(studentToken) })).response.status, 403, path);
    // Without a term: exactly as before.
    assert.deepEqual(await get(`${path}?term=`), await get(path));
  }

  const terms = ["none", ...(await get("/api/coordinator/terms")).terms.map((item) => String(item.id))];
  const whole = { dashboard: await get("/api/coordinator/dashboard"), analytics: await get("/api/coordinator/analytics?days=30") };
  const sum = { students: 0, hours: 0, analyticsStudents: 0, analyticsHours: 0, tasks: 0 };
  for (const term of terms) {
    const dashboard = await get(`/api/coordinator/dashboard?term=${term}`);
    const analytics = await get(`/api/coordinator/analytics?days=30&term=${term}`);
    const listed = (await get(`/api/coordinator/monitoring?term=${term}`)).students;
    // The dashboard's active students are the ones Monitoring lists for the term.
    assert.equal(Number(dashboard.students.active), listed.length, `term ${term}`);
    assert.equal(Number(analytics.progress.students), listed.length, `term ${term}`);
    const hours = listed.reduce((total, row) => total + Number(row.hours_rendered), 0);
    assert.ok(Math.abs(Number(dashboard.totalHoursLogged) - hours) < 0.01, `term ${term}: ${dashboard.totalHoursLogged} vs ${hours}`);
    assert.ok(Math.abs(Number(analytics.progress.hours) - hours) < 0.01, `term ${term}`);
    // Companies in the term's analytics hold exactly the term's students.
    assert.equal(analytics.companies.reduce((total, row) => total + row.students, 0), listed.length, `term ${term}`);
    sum.students += Number(dashboard.students.active);
    sum.hours += Number(dashboard.totalHoursLogged);
    sum.analyticsStudents += Number(analytics.progress.students);
    sum.analyticsHours += Number(analytics.progress.hours);
    sum.tasks += analytics.taskFunnel.reduce((total, row) => total + row.count, 0);
  }
  assert.equal(sum.students, Number(whole.dashboard.students.active), "every active student is in one term or none");
  assert.ok(Math.abs(sum.hours - Number(whole.dashboard.totalHoursLogged)) < 0.01);
  assert.equal(sum.analyticsStudents, Number(whole.analytics.progress.students));
  assert.ok(Math.abs(sum.analyticsHours - Number(whole.analytics.progress.hours)) < 0.01);
  assert.equal(sum.tasks, whole.analytics.taskFunnel.reduce((total, row) => total + row.count, 0));

  // A term nobody is in: zeros, not an error.
  const empty = await get("/api/coordinator/dashboard?term=999999999");
  assert.equal(Number(empty.students.active), 0);
  assert.equal(Number(empty.totalHoursLogged), 0);
  assert.equal(Number((await get("/api/coordinator/analytics?term=999999999")).progress.students), 0);
});

/*
| The Students page's list, searched, filtered, ordered and paged on the server
*/

test("the student list can be ordered and narrowed to unsupervised students, a page at a time", async () => {
  const headers = authHeaders(coordinatorToken);
  const list = async (query) => {
    const result = await jsonRequest(`/api/coordinator/students${query}`, { headers });
    assert.equal(result.response.status, 200, `${query}: ${JSON.stringify(result.body).slice(0, 120)}`);
    return result.body;
  };
  const everyone = await list("");
  assert.ok(!("total" in everyone), "without paging the answer is as it always was");
  for (const row of everyone.students) assert.ok("progress" in row);

  // Each order really is that order, across pages, with nobody lost or repeated.
  const walk = async (sort) => {
    const rows = [];
    for (let offset = 0; ; offset += 2) {
      const page = await list(`?limit=2&offset=${offset}&sort=${sort}`);
      assert.equal(page.total, everyone.students.length, sort);
      rows.push(...page.students);
      if (page.students.length < 2) break;
    }
    assert.deepEqual(rows.map((row) => row.student_id).sort(), everyone.students.map((row) => row.student_id).sort(), sort);
    return rows;
  };
  const byName = await walk("name");
  assert.deepEqual(byName.map((row) => row.name), [...byName.map((row) => row.name)].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" })));
  const byProgress = await walk("progress");
  const share = byProgress.map((row) => Number(row.progress));
  assert.deepEqual(share, [...share].sort((a, b) => a - b), "least progress first");
  for (const row of byProgress) {
    const expected = Number(row.required_hours) > 0 ? Number(row.hours_rendered) / Number(row.required_hours) : 0;
    assert.ok(Math.abs(Number(row.progress) - expected) < 0.0001, row.student_id);
  }
  await walk("supervisor");
  // An order that is not one of the three is by name.
  assert.deepEqual((await walk("password")).map((row) => row.student_id), byName.map((row) => row.student_id));

  // "No supervisor": active students with nobody supervising them, and only those.
  const unassigned = await list("?status=unassigned&limit=200");
  const expected = everyone.students.filter((row) => row.is_active && !row.supervisor_name).map((row) => row.student_id).sort();
  assert.deepEqual(unassigned.students.map((row) => row.student_id).sort(), expected);
  assert.equal(unassigned.total, expected.length);
  // It combines with search and with a term.
  const none = await list("?status=unassigned&q=zzzz-no-such-student&limit=20");
  assert.deepEqual([none.students.length, none.total], [0, 0]);
  const inTerm = await list("?status=active&term=none&limit=200&sort=progress");
  assert.ok(inTerm.students.every((row) => row.is_active && row.term_id === null));
});

/*
| Notifications that open one particular record
*/

test("a notification's link names the record when its page can show that record", () => {
  require("tsx/cjs");
  const { notificationLink, withRecord } = require("../src/services/notificationLinks.ts");
  const link = (role, type, title, entity) => notificationLink(role, type, title, entity);

  // A student's log and task; a supervisor's queue item of any kind; a coordinator's complaint.
  assert.equal(link("student", "attendance", "Attendance verified", { type: "attendance", id: 41 }), "/daily-log?focus=attendance-41");
  assert.equal(link("student", "info", "New task assigned", { type: "task", id: 7 }), "/task?focus=task-7");
  assert.equal(link("supervisor", "task", "Task submitted for review", { type: "task", id: 7 }), "/supervisor/dashboard?focus=task-7");
  assert.equal(link("supervisor", "document", "Document submitted for review", { type: "document", id: 3 }), "/supervisor/dashboard?focus=document-3");
  assert.equal(link("supervisor", "info", "Weekly journal submitted", { type: "journal", id: 9 }), "/supervisor/dashboard?focus=journal-9");
  // The same notifications under the name used since Round 2: "weekly report".
  assert.equal(link("supervisor", "info", "Weekly report submitted", { type: "journal", id: 9 }), "/supervisor/dashboard?focus=journal-9");
  assert.equal(link("supervisor", "info", "Weekly report submitted again"), "/supervisor/dashboard");
  assert.equal(link("student", "info", "Weekly report returned"), "/journal");
  assert.equal(link("student", "info", "Weekly journal returned"), "/journal");
  assert.equal(link("coordinator", "warning", "New complaint filed", { type: "complaint", id: 12 }), "/coordinator/complaints?focus=complaint-12");
  assert.equal(link("coordinator", "warning", "New concern filed", { type: "complaint", id: 12 }), "/coordinator/complaints?focus=complaint-12");

  // No record named: the page alone, as before.
  assert.equal(link("student", "attendance", "Attendance verified"), "/daily-log");
  // A record whose page is a different one from where the notification leads: the page alone.
  assert.equal(link("supervisor", "task", "Task past its deadline", { type: "task", id: 7 }), "/supervisor/tasks");
  assert.equal(link("student", "document", "Document approved", { type: "document", id: 3 }), "/documents");
  // A coordinator's notification about a student still opens that student's record.
  assert.equal(link("coordinator", "info", "Completion review requested", { type: "student", id: "2021-0001" }), "/coordinator/students/2021-0001");
  // An id that is not a plain one is never put in a link.
  for (const bad of ["12&x=1", "a b", "../etc", ""]) {
    assert.equal(withRecord("student", "/task", { type: "task", id: bad }), "/task", JSON.stringify(bad));
  }
  assert.equal(withRecord("student", "/task", { type: "TASK", id: 5 }), "/task?focus=task-5");
});

/*
| Read receipts on announcements
*/

test("an announcement counts each reader once, from the first time it is on their list", async (t) => {
  // The coordinator's list always carries the count.
  const list = async () => (await jsonRequest("/api/coordinator/announcements", { headers: authHeaders(coordinatorToken) })).body.announcements;
  for (const item of await list()) {
    assert.equal(typeof item.read_count, "number");
    assert.ok(item.read_count >= 0);
  }
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const supervisor = await supervisorSession();
  const title = `Read receipt check ${Date.now()}`;
  const sent = await jsonRequest("/api/coordinator/announcements", jsonBody(coordinatorToken, "POST", { title, message: "For everyone.", audience: "everyone" }));
  assert.ok(sent.response.ok, JSON.stringify(sent.body));
  const id = sent.body.announcement.id;
  const count = async () => (await list()).find((item) => item.id === id)?.read_count;
  const open = (token) => jsonRequest("/api/announcements", { headers: authHeaders(token) });
  try {
    assert.equal(await count(), 0, "sending it is not reading it");
    // The reader's own list is unchanged: no receipt details in it.
    const mine = await open(studentToken);
    assert.deepEqual(Object.keys(mine.body.announcements.find((item) => item.id === id)).sort(), ["created_at", "id", "message", "title"]);
    assert.equal(await count(), 1);
    await open(studentToken);
    await open(studentToken);
    assert.equal(await count(), 1, "the same reader is counted once");
    await open(supervisor.token);
    assert.equal(await count(), 2, "a second reader is a second receipt");
  } finally {
    const gone = await jsonRequest(`/api/coordinator/announcements/${id}`, jsonBody(coordinatorToken, "DELETE", {}));
    assert.ok(gone.response.ok);
  }
  // Withdrawn: its receipts go with it.
  const pool = localTestPool();
  try {
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM announcement_reads WHERE announcement_id = $1`, [id])).rows[0].n, 0);
  } finally {
    await pool.end();
  }
});

/*
| Round 2, Phase 0: email through an HTTPS API, and single-use camera-check tickets
*/

test("email goes by the provider's API when it is set, by SMTP otherwise, and is off with neither", () => {
  require("tsx/cjs");
  const { emailRoute, isEmailConfigured, isSmtpConfigured } = require("../src/services/mailer.ts");
  const smtp = { SMTP_HOST: "smtp.example.com", SMTP_PORT: "587", SMTP_USER: "u", SMTP_PASSWORD: "p", SMTP_FROM: "INTERNet <no-reply@example.com>" };
  const api = { EMAIL_PROVIDER: "resend", EMAIL_API_KEY: "re_test_key", SMTP_FROM: "INTERNet <no-reply@example.com>" };

  assert.equal(emailRoute({}), null);
  assert.equal(isEmailConfigured({}), false);
  assert.equal(emailRoute(smtp), "smtp");
  assert.equal(emailRoute(api), "api");
  // Both set: the API, which is the one that works on the host.
  assert.equal(emailRoute({ ...smtp, ...api }), "api");
  assert.equal(emailRoute({ ...api, EMAIL_PROVIDER: " Resend " }), "api", "the provider's name is not case-sensitive");

  // Half-set is not set.
  assert.equal(emailRoute({ EMAIL_PROVIDER: "resend" }), null);
  assert.equal(emailRoute({ EMAIL_PROVIDER: "resend", EMAIL_API_KEY: "k" }), null, "there must be a sender address");
  assert.equal(emailRoute({ ...api, EMAIL_PROVIDER: "carrier-pigeon" }), null, "a provider this server does not know");
  assert.equal(emailRoute({ ...smtp, EMAIL_PROVIDER: "carrier-pigeon", EMAIL_API_KEY: "k" }), "smtp", "an unknown provider falls back to SMTP");
  for (const missing of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM"]) {
    assert.equal(emailRoute({ ...smtp, [missing]: "" }), null, missing);
  }
  // The old name still answers, for the code that has not moved to the new one.
  assert.equal(typeof isSmtpConfigured(), "boolean");
});

test("the provider adapter sends one request, and says plainly why when it fails", async () => {
  require("tsx/cjs");
  const { sendThroughApi } = require("../src/services/mailer.ts");
  const env = { EMAIL_PROVIDER: "resend", EMAIL_API_KEY: "re_secret_key_123", SMTP_FROM: "INTERNet <no-reply@example.com>" };
  const email = { to: "student@example.com", subject: "Reset your password", text: "Use this link." };
  const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

  // Success: one POST to the provider, the key in the header only.
  const calls = [];
  await sendThroughApi(email, { env, fetcher: async (url, init) => { calls.push({ url, init }); return answer(200, { id: "abc" }); } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer re_secret_key_123");
  assert.deepEqual(JSON.parse(calls[0].init.body), { from: env.SMTP_FROM, to: ["student@example.com"], subject: email.subject, text: email.text });
  assert.equal(calls[0].init.body.includes("re_secret_key_123"), false);
  // An HTML part is sent only when there is one.
  await sendThroughApi({ ...email, html: "<p>Use this link.</p>" }, { env, fetcher: async (url, init) => { calls.push({ url, init }); return answer(200, {}); } });
  assert.equal(JSON.parse(calls[1].init.body).html, "<p>Use this link.</p>");

  // A refusal: the status and the provider's reason, never the key or the recipient.
  for (const [status, body, expected] of [
    [422, { statusCode: 422, name: "validation_error", message: "The from address is not verified." }, /status 422: The from address is not verified\./],
    [401, { message: "API key is invalid" }, /status 401: API key is invalid/],
    [403, { error: { message: "Domain not verified" } }, /status 403: Domain not verified/],
    [500, null, /status 500\.$/],
  ]) {
    await assert.rejects(
      sendThroughApi(email, { env, fetcher: async () => ({ ...answer(status, body), json: async () => { if (body === null) throw new Error("not JSON"); return body; } }) }),
      (error) => {
        assert.match(error.message, expected);
        assert.equal(error.message.includes("re_secret_key_123"), false);
        assert.equal(error.message.includes("student@example.com"), false);
        return true;
      }
    );
  }

  // No answer in time: the request is abandoned and said to have timed out.
  const started = Date.now();
  await assert.rejects(
    sendThroughApi(email, {
      env,
      timeoutMs: 40,
      fetcher: (url, init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error(`aborted ${url} with ${init.headers.Authorization}`)))),
    }),
    (error) => {
      assert.match(error.message, /did not answer in time/);
      assert.equal(error.message.includes("re_secret_key_123"), false, "the underlying error is not passed on");
      return true;
    }
  );
  assert.ok(Date.now() - started < 2000);
  // The network failing is told apart from a timeout, still without detail.
  await assert.rejects(sendThroughApi(email, { env, fetcher: async () => { throw new TypeError("fetch failed re_secret_key_123"); } }), /could not be reached: TypeError\.$/);

  // Not configured: refused before any request.
  let asked = 0;
  await assert.rejects(sendThroughApi(email, { env: { EMAIL_PROVIDER: "resend" }, fetcher: async () => { asked += 1; return answer(200, {}); } }), /must be configured/);
  assert.equal(asked, 0);
});

test("with no email settings, password recovery still says it is unavailable", async () => {
  // The server under test has neither kind of email settings, as production has today.
  const reset = await jsonRequest("/api/auth/password-reset/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "student", email: studentEmail }),
  });
  assert.equal(reset.response.status, 503);
  assert.match(reset.body.message, /temporarily unavailable/);
});

test("a camera-check ticket is spent by its first time-in and refused the second time", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  require("tsx/cjs");
  const { forgetSpentTickets } = require("../src/services/timeOutReminders.ts");
  // Iteration 18: a trainee with no schedule, so the day's window never refuses the first use
  // (a refused-as-too-early time-in keeps its ticket), whatever hour the test runs.
  const f = await dayRulesFixture("TICKET");
  const student = { student_id: f.sid };
  const studentToken = f.mine.token;
  const pool = localTestPool();
  const challenge = await jsonRequest("/api/attendance/liveness-challenge", { method: "POST", headers: authHeaders(studentToken) });
  assert.equal(challenge.response.status, 200);
  // The ticket now carries an id of its own.
  const claims = JSON.parse(Buffer.from(challenge.body.ticket.split(".")[1], "base64url").toString());
  assert.match(claims.jti, /^[0-9a-f-]{36}$/);
  const again = await jsonRequest("/api/attendance/liveness-challenge", { method: "POST", headers: authHeaders(studentToken) });
  assert.notEqual(JSON.parse(Buffer.from(again.body.ticket.split(".")[1], "base64url").toString()).jti, claims.jti);

  const timeIn = (ticket, report) => {
    const form = new FormData();
    form.set("student_id", student.student_id);
    form.set("image", new Blob([sampleFiles.jpg], { type: "image/jpeg" }), "attendance.jpg");
    form.set("liveness_ticket", ticket);
    form.set("liveness_report", JSON.stringify(report));
    return jsonRequest("/api/attendance", { method: "POST", headers: authHeaders(studentToken), body: form });
  };
  const passed = { completed: challenge.body.prompts, flash: "passed" };
  const spentRow = async () => (await pool.query(`SELECT 1 FROM liveness_ticket_uses WHERE jti = $1`, [claims.jti])).rows.length;
  try {
    // A report that fails the check does not spend the ticket.
    assert.equal((await timeIn(challenge.body.ticket, { completed: [], flash: "passed" })).response.status, 400);
    assert.equal(await spentRow(), 0);

    // First use: recorded, or refused only because today already has a log. Either way the ticket is spent.
    const first = await timeIn(challenge.body.ticket, passed);
    assert.ok([201, 409].includes(first.response.status), `${first.response.status} ${JSON.stringify(first.body)}`);
    assert.notEqual(first.body.code, "LIVENESS_TICKET_USED");
    assert.equal(await spentRow(), 1);

    // Second use of the same ticket: refused as a spent ticket, before anything else is looked at.
    const second = await timeIn(challenge.body.ticket, passed);
    assert.equal(second.response.status, 409);
    assert.equal(second.body.code, "LIVENESS_TICKET_USED");
    assert.match(second.body.message, /already used/);

    // A fresh ticket is its own: it gets past the spent-ticket check.
    const other = await timeIn(again.body.ticket, { completed: again.body.prompts, flash: "passed" });
    assert.notEqual(other.body.code, "LIVENESS_TICKET_USED");

    // The record of a spent ticket is kept for a day, then removed.
    await pool.query(`INSERT INTO liveness_ticket_uses (jti, used_at) VALUES ('test-old-ticket', NOW() - INTERVAL '25 hours'), ('test-recent-ticket', NOW() - INTERVAL '23 hours') ON CONFLICT DO NOTHING`);
    assert.ok((await forgetSpentTickets(pool)) >= 1);
    const left = (await pool.query(`SELECT jti FROM liveness_ticket_uses WHERE jti LIKE 'test-%'`)).rows.map((row) => row.jti);
    assert.deepEqual(left, ["test-recent-ticket"]);
    assert.equal(await spentRow(), 1, "today's spent ticket is kept");
  } finally {
    await pool.query(`DELETE FROM liveness_ticket_uses WHERE jti LIKE 'test-%'`);
    await pool.end();
    await f.cleanup();
  }
});

/*
| Round 2, Phase 1A: the notification list a page at a time
*/

test("notifications come a page at a time when asked, with the totals, and whole when not", async () => {
  const supervisor = await supervisorSession();
  const lists = [
    [`/api/notifications/student/${encodeURIComponent(student.student_id)}`, studentToken, false],
    [`/api/notifications/supervisor/${encodeURIComponent(supervisor.supervisor.supervisor_id)}`, supervisor.token, true],
    [`/api/notifications/coordinator/${encodeURIComponent(coordinator.coordinator_id)}`, coordinatorToken, true],
  ];
  for (const [path, token, capped] of lists) {
    const get = (query = "") => jsonRequest(`${path}${query}`, { headers: authHeaders(token) });

    // Asked for plainly: the answer it has always given, and nothing more.
    const whole = await get();
    assert.equal(whole.response.status, 200, path);
    assert.deepEqual(Object.keys(whole.body), ["notifications"], path);
    const all = whole.body.notifications;

    // The first page: the newest ones, in the same order, with the counts.
    const first = await get("?limit=2");
    assert.equal(first.response.status, 200, path);
    assert.deepEqual(first.body.notifications.map((item) => item.id), all.slice(0, 2).map((item) => item.id), path);
    assert.equal(first.body.limit, 2);
    assert.equal(first.body.offset, 0);
    // The plain list of a supervisor or coordinator stops at 100; a paged one counts them all.
    if (capped) assert.ok(first.body.total >= all.length, path);
    else assert.equal(first.body.total, all.length, path);
    if (!capped || all.length < 100) {
      assert.equal(first.body.unread, all.filter((item) => !item.is_read).length, path);
    }

    // The second page follows on from the first.
    const second = await get("?limit=2&offset=2");
    assert.deepEqual(second.body.notifications.map((item) => item.id), all.slice(2, 4).map((item) => item.id), path);

    // Past the end: no rows, the same total.
    const past = await get(`?limit=20&offset=${first.body.total + 5}`);
    assert.equal(past.response.status, 200, path);
    assert.deepEqual(past.body.notifications, []);
    assert.equal(past.body.total, first.body.total);

    // Unread only: none of them read, and the total is the unread count.
    const unread = await get("?limit=50&status=unread");
    assert.equal(unread.response.status, 200, path);
    assert.ok(unread.body.notifications.every((item) => item.is_read === false), path);
    assert.equal(unread.body.total, first.body.unread, path);
    assert.equal(unread.body.unread, first.body.unread, path);
    assert.equal(unread.body.notifications.length, Math.min(50, first.body.unread), path);

    // A limit that is not a number is refused, not guessed at.
    assert.equal((await get("?limit=many")).response.status, 400, path);
    assert.equal((await get("?limit=0")).response.status, 400, path);
  }

  // Someone else's list is refused whatever the paging says.
  const others = await jsonRequest(
    `/api/notifications/student/${encodeURIComponent(`${student.student_id}-not-owned`)}?limit=20&status=unread`,
    { headers: authHeaders(studentToken) }
  );
  assert.equal(others.response.status, 403);
  const acrossRoles = await jsonRequest(
    `/api/notifications/supervisor/${encodeURIComponent(supervisor.supervisor.supervisor_id)}?limit=20`,
    { headers: authHeaders(studentToken) }
  );
  assert.equal(acrossRoles.response.status, 403);
  const signedOut = await jsonRequest(`/api/notifications/student/${encodeURIComponent(student.student_id)}?limit=20`);
  assert.equal(signedOut.response.status, 401);
});

/*
| Round 2, Phase 1B: the supervisor portal
*/

test("a supervisor is told in one answer which of their interns have a final evaluation", async () => {
  const supervisor = await supervisorSession();
  const path = "/api/supervisor/final-evaluations";
  assert.equal((await jsonRequest(path)).response.status, 401);
  assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest(path, { headers: authHeaders(coordinatorToken) })).response.status, 403);

  const list = await jsonRequest(path, { headers: authHeaders(supervisor.token) });
  assert.equal(list.response.status, 200);
  assert.ok(Array.isArray(list.body.student_ids));
  assert.equal(new Set(list.body.student_ids).size, list.body.student_ids.length, "each intern once");

  // It agrees with asking about each intern, and names nobody else's.
  const interns = await jsonRequest(
    `/api/supervisor/${encodeURIComponent(supervisor.supervisor.supervisor_id)}/interns`,
    { headers: authHeaders(supervisor.token) }
  );
  const mine = interns.body.interns.map((intern) => String(intern.student_id).trim());
  for (const id of list.body.student_ids) assert.ok(mine.includes(id), `${id} is one of their interns`);
  for (const id of mine) {
    const one = await jsonRequest(`/api/final-evaluations/${encodeURIComponent(id)}`, { headers: authHeaders(supervisor.token) });
    assert.equal(one.response.status, 200);
    assert.equal(list.body.student_ids.includes(id), one.body.evaluation !== null, id);
  }
});

test("a supervisor's profile names the coordinator to write to, and nothing else about them", async () => {
  const supervisor = await supervisorSession();
  const id = encodeURIComponent(supervisor.supervisor.supervisor_id);
  const mine = await jsonRequest(`/api/supervisors/${id}/profile`, { headers: authHeaders(supervisor.token) });
  assert.equal(mine.response.status, 200);
  // What it always answered is still there.
  assert.equal(mine.body.supervisor.supervisor_id, supervisor.supervisor.supervisor_id);
  assert.ok(mine.body.supervisor.email);
  // The coordinator: a name, an email, a department. No id, no password, no sign-in details.
  assert.ok(mine.body.coordinator, "there is an active coordinator in the test data");
  assert.deepEqual(Object.keys(mine.body.coordinator).sort(), ["coordinator_id", "department", "email", "mobile", "name", "office_hours", "position"], "the id is what a message is addressed to; the mobile only when they show it");
  assert.match(mine.body.coordinator.email, /@/);
  // The same person a student with no coordinator of their own is shown.
  const students = await jsonRequest(`/api/students/${encodeURIComponent(student.student_id)}/profile`, { headers: authHeaders(studentToken) });
  assert.ok(students.body.coordinator);

  assert.equal((await jsonRequest(`/api/supervisors/${id}/profile`)).response.status, 401);
  assert.equal((await jsonRequest(`/api/supervisors/${id}-other/profile`, { headers: authHeaders(supervisor.token) })).response.status, 403);
  assert.equal((await jsonRequest(`/api/supervisors/${id}/profile`, { headers: authHeaders(studentToken) })).response.status, 403);
});

/*
| Round 2, Phase 1C: the coordinator's console
*/

test("each key figure is worked out from dated rows, as a plain value with its definition", () => {
  require("tsx/cjs");
  const kpis = require("../src/services/kpis.ts");
  const { KPI_DEFINITIONS } = require("../src/services/kpiDefinitions.ts");
  const week = { Monday: 8, Tuesday: 8, Wednesday: 8, Thursday: 8, Friday: 8 };
  const none = new Set();
  // Friday 9 October 2026.
  const today = "2026-10-09";
  const student = (over = {}) => ({
    required_hours: 100, schedule: week, term_end: "2026-12-18", since: "2026-09-01",
    verified: [], logged: new Set(), approved: new Map(), ...over,
  });

  // On track: one finishes in time, one cannot before the term ends, one has nothing scheduled.
  const fits = student({ verified: [{ date: "2026-10-01", hours: 60 }] });
  const late = student({ term_end: "2026-10-12" });
  const idle = student({ schedule: {} });
  assert.deepEqual(kpis.onTrackAt(today, [fits, late, idle], none), { value: 33.3, basis: "1 of 3 students" });
  // Hours verified after the day asked about do not count for that day.
  const finishedLater = student({ term_end: "2026-10-12", verified: [{ date: "2026-10-08", hours: 100 }] });
  assert.equal(kpis.onTrackAt(today, [finishedLater], none).value, 100);
  assert.equal(kpis.onTrackAt("2026-10-07", [finishedLater], none).value, 0);
  assert.equal(kpis.onTrackAt(today, [], none).value, null);

  // Attendance: the 28 days before today hold 20 weekdays (11 Sep to 8 Oct); 19 were attended.
  const days = [];
  for (let back = 1; back <= 28; back += 1) days.push(kpis.addDays(today, -back));
  const weekdays = days.filter((day) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()));
  assert.equal(weekdays.length, 20);
  const present = student({ logged: new Set(weekdays.slice(1)) });
  assert.deepEqual(kpis.attendanceRateAt(today, [present], none), { value: 95, basis: "19 of 20 scheduled days" });
  // A holiday is not a scheduled day; a weekend log adds nothing; today is not counted.
  assert.equal(kpis.attendanceRateAt(today, [present], new Set([weekdays[0]])).value, 100);
  assert.equal(kpis.attendanceRateAt(today, [student({ logged: new Set([today, "2026-10-04"]) })], none).value, 0);
  // Nothing is expected before a student's first day.
  const newcomer = student({ since: "2026-10-07", logged: new Set(["2026-10-07", "2026-10-08"]) });
  assert.deepEqual(kpis.attendanceRateAt(today, [newcomer], none), { value: 100, basis: "2 of 2 scheduled days" });
  assert.equal(kpis.attendanceRateAt(today, [student({ since: null })], none).value, null);

  // Review time: the middle value, of decisions made inside the window only.
  const decisions = [
    { decided_on: "2026-10-08", days: 0.5 },
    { decided_on: "2026-10-01", days: 4 },
    { decided_on: "2026-09-20", days: 1.5 },
    { decided_on: "2026-08-01", days: 30 },
  ];
  assert.deepEqual(kpis.reviewTimeAt(today, decisions), { value: 1.5, basis: "3 logs decided" });
  assert.equal(kpis.reviewTimeAt(today, decisions.slice(0, 2)).value, 2.3);
  assert.equal(kpis.reviewTimeAt("2026-07-01", decisions).value, null);

  // Requirements: only students past half their hours are asked for them.
  const names = ["Endorsement letter", "Medical certificate"];
  const half = [{ date: "2026-09-15", hours: 50 }];
  const complete = student({ verified: half, approved: new Map([["Endorsement letter", "2026-09-01"], ["Medical certificate", "2026-10-02"]]) });
  const missingOne = student({ verified: half, approved: new Map([["Endorsement letter", "2026-09-01"]]) });
  const early = student({ verified: [{ date: "2026-09-15", hours: 49 }] });
  assert.deepEqual(kpis.requirementsCompleteAt(today, [complete, missingOne, early], names), { value: 50, basis: "1 of 2 students past 50%" });
  // A week earlier the second document had not been approved yet.
  assert.equal(kpis.requirementsCompleteAt("2026-10-01", [complete], names).value, 0);
  assert.equal(kpis.requirementsCompleteAt(today, [early], names).value, null);
  assert.equal(kpis.requirementsCompleteAt(today, [missingOne], []).value, 100);

  // Concerns: open, and reported more than 7 days ago.
  const concerns = [
    { created_on: "2026-09-20", closed_on: null },
    { created_on: "2026-09-20", closed_on: "2026-10-05" },
    { created_on: "2026-10-05", closed_on: null },
    { created_on: "2026-10-02", closed_on: null },
  ];
  assert.deepEqual(kpis.oldConcernsAt(today, concerns), { value: 1, basis: "3 open in all" });
  // On 4 October the second one was still open, and old.
  assert.equal(kpis.oldConcernsAt("2026-10-04", concerns).value, 2);
  // Exactly 7 days old is not yet "older than 7 days".
  assert.equal(kpis.oldConcernsAt(today, [{ created_on: "2026-10-02", closed_on: null }]).value, 0);
  assert.equal(kpis.oldConcernsAt(today, [{ created_on: "2026-10-01", closed_on: null }]).value, 1);

  // Agreements: ended, or ending within 30 days.
  assert.equal(kpis.agreementsEndingAt(today, ["2026-01-01", "2026-11-08", "2026-11-09", "2027-06-30"]).value, 2);

  // The whole set: six figures in the stated order, each today's value with one line of context.
  const all = kpis.computeKpis(today, { students: [fits, late, idle], holidays: none, decisions, requirements: names, concerns, expiries: ["2026-11-01"] });
  assert.deepEqual(all.map((kpi) => kpi.key), ["on_track", "attendance_rate", "review_time", "requirements_complete", "old_concerns", "agreements_ending"]);
  for (const kpi of all) {
    assert.ok(kpi.label && kpi.definition && kpi.link.startsWith("/coordinator/"), kpi.key);
    assert.equal(typeof kpi.basis, "string", kpi.key);
    // PSU redesign: plain figures, with no target, comparison or weekly points.
    for (const gone of ["target", "direction", "met", "previous", "series", "default_target"]) assert.ok(!(gone in kpi), `${kpi.key} has no ${gone}`);
  }
  const of = (key) => all.find((kpi) => kpi.key === key);
  assert.deepEqual([of("on_track").value, of("review_time").value, of("old_concerns").value, of("agreements_ending").value], [33.3, 1.5, 1, 1]);
  assert.equal(KPI_DEFINITIONS.length, 6);
});

test("the key figures and the action list are the coordinator's, take a term, and agree with the pages behind them", async () => {
  const headers = authHeaders(coordinatorToken);
  const get = async (path) => {
    const result = await jsonRequest(path, { headers });
    assert.equal(result.response.status, 200, `${path}: ${JSON.stringify(result.body).slice(0, 160)}`);
    return result.body;
  };
  const supervisor = await supervisorSession();
  for (const path of ["/api/coordinator/kpis", "/api/coordinator/actions"]) {
    assert.equal((await jsonRequest(path)).response.status, 401, path);
    assert.equal((await jsonRequest(path, { headers: authHeaders(studentToken) })).response.status, 403, path);
    assert.equal((await jsonRequest(path, { headers: authHeaders(supervisor.token) })).response.status, 403, path);
    assert.equal((await jsonRequest(`${path}?term=abc`, { headers })).response.status, 400, path);
    assert.equal((await jsonRequest(`${path}?term=1;DROP`, { headers })).response.status, 400, path);
  }

  // The six figures, from the real records.
  const kpis = await get("/api/coordinator/kpis");
  assert.match(kpis.as_of, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(kpis.kpis.length, 6);
  for (const kpi of kpis.kpis) {
    assert.ok(kpi.value === null || typeof kpi.value === "number", kpi.key);
    assert.ok(!("target" in kpi) && !("series" in kpi), `${kpi.key}: a plain figure`);
    if (kpi.unit === "percent" && kpi.value !== null) assert.ok(kpi.value >= 0 && kpi.value <= 100, kpi.key);
    assert.equal(typeof kpi.basis, "string");
  }
  const kpi = (key, list = kpis.kpis) => list.find((item) => item.key === key);

  // The action list, against the pages its rows open.
  const actions = await get("/api/coordinator/actions");
  assert.deepEqual(actions.groups.map((group) => group.who), ["you", "supervisors", "students"]);
  const rows = Object.fromEntries(actions.groups.flatMap((group) => group.rows).map((row) => [row.key, row]));
  for (const row of Object.values(rows)) {
    assert.ok(row.count > 0, `${row.key}: only rows with something to do are listed`);
    assert.ok(row.label && row.reason && row.link.startsWith("/coordinator/"), row.key);
  }
  const count = (key) => rows[key]?.count ?? 0;
  const dashboard = await get("/api/coordinator/dashboard");
  const monitoring = (await get("/api/coordinator/monitoring")).students;
  const alerts = (await get("/api/coordinator/alerts")).alerts;
  const alertCount = (key) => alerts.find((item) => item.key === key)?.items.length ?? 0;
  assert.equal(count("concerns"), dashboard.pendingComplaints);
  assert.equal(count("flagged_logs"), dashboard.flaggedAttendance);
  assert.equal(count("pending_logs"), dashboard.pendingAttendance);
  assert.equal(count("pending_tasks"), dashboard.tasks.awaitingReview);
  assert.equal(count("unassigned"), monitoring.filter((row) => !row.supervisor_name).length);
  assert.equal(count("overdue_tasks"), monitoring.filter((row) => row.overdue_tasks > 0).length);
  assert.equal(count("slow_reviews"), alertCount("slow_supervisors"));
  assert.equal(count("agreements"), alertCount("moa_expiring"));
  assert.equal(count("missed_days"), alertCount("missed_days"));
  assert.equal(count("at_risk"), alertCount("at_risk"));
  // Two of the figures count the same things as two of the rows.
  assert.equal(kpi("agreements_ending").value, alertCount("moa_expiring"));
  const atRisk = (await get("/api/coordinator/report")).students.filter((row) => row.at_risk).length;
  if (monitoring.length > 0) {
    assert.equal(kpi("on_track").value, Math.round(((monitoring.length - atRisk) / monitoring.length) * 1000) / 10);
  }

  // Progress and the supervisors' queues: what the dashboard used to add up from every row.
  assert.equal(actions.progress.students, monitoring.length);
  assert.equal(actions.progress.not_started, monitoring.filter((row) => row.completion <= 0).length);
  assert.equal(actions.progress.under_half, monitoring.filter((row) => row.completion > 0 && row.completion < 50).length);
  assert.equal(actions.progress.past_half, monitoring.filter((row) => row.completion >= 50 && row.completion < 100).length);
  assert.equal(actions.progress.completed, monitoring.filter((row) => row.completion >= 100).length);
  const queues = new Map();
  for (const row of monitoring) {
    if (!row.supervisor_name) continue;
    const queue = queues.get(row.supervisor_name) ?? { interns: 0, logs: 0, tasks: 0 };
    queues.set(row.supervisor_name, { interns: queue.interns + 1, logs: queue.logs + row.pending_logs, tasks: queue.tasks + row.tasks_awaiting_review });
  }
  assert.equal(actions.supervisor_queues.length, queues.size);
  for (const queue of actions.supervisor_queues) {
    assert.deepEqual({ interns: queue.interns, logs: queue.logs, tasks: queue.tasks }, queues.get(queue.name), queue.name);
    assert.equal(queue.waiting, queue.logs + queue.tasks);
  }
  assert.ok(actions.scheduled_not_in >= 0 && actions.scheduled_not_in <= monitoring.length);

  // One term at a time: the terms add up to the whole, and links carry the term.
  const terms = ["none", ...(await get("/api/coordinator/terms")).terms.map((item) => String(item.id))];
  let students = 0;
  let pendingLogs = 0;
  for (const term of terms) {
    const scoped = await get(`/api/coordinator/actions?term=${term}`);
    const listed = (await get(`/api/coordinator/monitoring?term=${term}`)).students;
    assert.equal(scoped.progress.students, listed.length, `term ${term}`);
    students += scoped.progress.students;
    const scopedRows = scoped.groups.flatMap((group) => group.rows);
    pendingLogs += scopedRows.find((row) => row.key === "pending_logs")?.count ?? 0;
    for (const row of scopedRows.filter((item) => /monitoring|students/.test(item.link))) {
      assert.match(row.link, new RegExp(`[?&]term=${term}$`), row.key);
    }
    const scopedKpis = (await get(`/api/coordinator/kpis?term=${term}`)).kpis;
    assert.equal(scopedKpis.length, 6);
    // Agreements belong to companies: the same whichever term is chosen.
    assert.equal(kpi("agreements_ending", scopedKpis).value, kpi("agreements_ending").value);
  }
  assert.equal(students, actions.progress.students);
  assert.equal(pendingLogs, count("pending_logs"));
});

test("the audit rules cover consent, a data export, and what a coordinator opens", () => {
  require("tsx/cjs");
  const { auditEntryFor } = require("../src/services/audit.ts");
  const entry = (method, path, source = {}) =>
    auditEntryFor(method, path, { params: {}, body: {}, result: {}, ...source });

  assert.deepEqual(
    entry("POST", "/api/students/:studentId/privacy/consent", { params: { studentId: "S1" }, body: { version: "2026-10" }, result: { consent_version: "2026-10", consent_at: "x" }, actorRole: "student" }),
    { action: "privacy.consent", entityType: "student", entityId: "S1", details: { version: "2026-10" } }
  );
  // Reads carry how long a repeat stays one entry.
  assert.deepEqual(
    entry("GET", "/api/students/:studentId/data-export", { params: { studentId: "S1" }, actorRole: "student" }),
    { action: "privacy.export", entityType: "student", entityId: "S1", details: {}, quietMinutes: 10 }
  );
  assert.deepEqual(
    entry("GET", "/api/coordinator/students/:studentId/overview", { params: { studentId: "S1" }, actorRole: "coordinator" }),
    { action: "student.view", entityType: "student", entityId: "S1", details: {}, quietMinutes: 10 }
  );
  // A document: logged for a coordinator, with whose it is; not for its owner or their supervisor.
  const file = { params: { documentId: "7" }, noted: { student_id: "S1", doc_type: "Medical certificate", file_path: "/uploads/secret.pdf" } };
  assert.deepEqual(entry("GET", "/api/documents/:documentId/file", { ...file, actorRole: "coordinator" }), {
    action: "document.view", entityType: "document", entityId: "7",
    details: { student_id: "S1", name: "Medical certificate" }, quietMinutes: 10,
  });
  assert.equal(entry("GET", "/api/documents/:documentId/file", { ...file, actorRole: "student" }), null);
  assert.equal(entry("GET", "/api/documents/:documentId/file", { ...file, actorRole: "supervisor" }), null);
  assert.equal(entry("GET", "/api/documents/:documentId/file", file), null);
  // An uploaded photo or attachment, the same action.
  assert.deepEqual(entry("GET", "/api/uploads/:filename", { params: { filename: "1700000000000-abcdef012345.jpg" }, actorRole: "coordinator" }), {
    action: "document.view", entityType: "upload", entityId: "1700000000000-abcdef012345.jpg", details: {}, quietMinutes: 10,
  });
  assert.equal(entry("GET", "/api/uploads/:filename", { params: { filename: "x.jpg" }, actorRole: "supervisor" }), null);
  // Taking the log out: every time, with the filters used.
  assert.deepEqual(entry("GET", "/api/coordinator/audit/export", { actorRole: "coordinator", noted: { rows: 12, filters: ["action=attendance", "from=2026-10-01"] } }), {
    action: "audit.export", entityType: "audit_log", entityId: null,
    details: { rows: 12, filters: ["action=attendance", "from=2026-10-01"] },
  });
  // Other reads are not logged at all.
  assert.equal(entry("GET", "/api/coordinator/students", { actorRole: "coordinator" }), null);
  assert.equal(entry("GET", "/api/coordinator/audit", { actorRole: "coordinator" }), null);
});

test("a coordinator's reads are written once per ten minutes, and a student's export is written", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const pool = localTestPool();
  const sid = student.student_id;
  const stamp = `${Date.now().toString(36)}_${process.pid}`;
  const sidA = `AUD-A-${stamp}`.toUpperCase();
  const sidB = `AUD-B-${stamp}`.toUpperCase();
  const rowsFor = async (action, actorId, entityId, sinceId = 0) =>
    (await pool.query(
      `SELECT COUNT(*)::int AS n FROM audit_log WHERE id > $4 AND action = $1 AND actor_id = $2 AND entity_id = $3 AND created_at > NOW() - INTERVAL '10 minutes'`,
      [action, actorId, entityId, sinceId]
    )).rows[0].n;
  // The row is written after the answer is sent, so it is looked for a moment later.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
  try {
    const campus = (await pool.query(`SELECT campus_id FROM students WHERE student_id = $1`, [sid])).rows[0].campus_id;
    const bcrypt = require("bcryptjs");
    const tempPass = "AuditRead123!";
    const hash = await bcrypt.hash(tempPass, 4);
    const emailA = `${sidA.toLowerCase()}@audit.test`;
    await pool.query(
      `INSERT INTO students (student_id, email, password, name, campus_id, must_change_password) VALUES
         ($1, $2, $6, 'Audit Read One', $5, FALSE),
         ($3, $4, $6, 'Audit Read Two', $5, FALSE)`,
      [sidA, emailA, sidB, `${sidB.toLowerCase()}@audit.test`, campus, hash]
    );
    const overviewA = `/api/coordinator/students/${encodeURIComponent(sidA)}/overview`;
    assert.equal((await jsonRequest(overviewA, { headers: authHeaders(coordinatorToken) })).response.status, 200);
    await settle();
    assert.equal(await rowsFor("student.view", coordinator.coordinator_id, sidA), 1, "opening a record is logged");
    assert.equal((await jsonRequest(overviewA, { headers: authHeaders(coordinatorToken) })).response.status, 200);
    assert.equal((await jsonRequest(overviewA, { headers: authHeaders(coordinatorToken) })).response.status, 200);
    await settle();
    assert.equal(await rowsFor("student.view", coordinator.coordinator_id, sidA), 1, "opening it again straight away is the same entry");
    // An earlier look, more than ten minutes ago, does not hide a new one (append-only: pre-insert an 11-minute-old row on sidB).
    await pool.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details, created_at)
       VALUES ('coordinator', $1, 'student.view', 'student', $2, '{}'::jsonb, NOW() - INTERVAL '11 minutes')`,
      [coordinator.coordinator_id, sidB]
    );
    const overviewB = `/api/coordinator/students/${encodeURIComponent(sidB)}/overview`;
    assert.equal((await jsonRequest(overviewB, { headers: authHeaders(coordinatorToken) })).response.status, 200);
    await settle();
    assert.equal(await rowsFor("student.view", coordinator.coordinator_id, sidB), 1);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'student.view' AND entity_id = $1`, [sidB])).rows[0].n, 2);
    // A record that is not there is not logged as opened.
    await jsonRequest(`/api/coordinator/students/NO-SUCH-STUDENT/overview`, { headers: authHeaders(coordinatorToken) });

    // The student's own copy of their data (on sidA so quietMinutes is never tripped by an earlier test).
    const tokenA = (await login("student", emailA, tempPass)).token;
    const exported = await jsonRequest(`/api/students/${encodeURIComponent(sidA)}/data-export`, { headers: authHeaders(tokenA) });
    assert.equal(exported.response.status, 200);
    await settle();
    assert.equal(await rowsFor("privacy.export", sidA, sidA), 1);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'student.view' AND entity_id = 'NO-SUCH-STUDENT'`)).rows[0].n, 0);
  } finally {
    await pool.query(`DELETE FROM students WHERE student_id = ANY($1)`, [[sidA, sidB]]);
    await pool.end();
  }
});

test("audit filters: a day is the day in the Philippines, a person is found by name, and the export is itself logged", async (t) => {
  const headers = authHeaders(coordinatorToken);
  const list = (query) => jsonRequest(`/api/coordinator/audit?${query}`, { headers });
  // Refused before anything is read.
  for (const query of ["entity_type=Not%20A%20Kind", "from=2026-13-40", "actor_role=visitor", "from=2026-03-11&to=2026-03-10"]) {
    assert.equal((await list(query)).response.status, 400, query);
    assert.equal((await jsonRequest(`/api/coordinator/audit/export?${query}`, { headers })).response.status, 400, query);
  }
  assert.equal((await jsonRequest("/api/coordinator/audit/export")).response.status, 401);
  assert.equal((await jsonRequest("/api/coordinator/audit/export", { headers: authHeaders(studentToken) })).response.status, 403);
  // With no filters it answers as it always has.
  const plain = await list("limit=5");
  assert.equal(plain.response.status, 200);
  assert.deepEqual(Object.keys(plain.body).sort(), ["entries", "limit", "offset", "total"]);

  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const pool = localTestPool();
  const letters = `${Date.now()}${process.pid}`.replace(/\d/g, (d) => "abcdefghij"[Number(d)]);
  const kind = `manila_test_${letters}`;
  try {
    // Half an hour either side of midnight in Manila. In UTC both fall on 10 March.
    await pool.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details, created_at) VALUES
         ('student', $1, $2 || '.late', $2, 'before-midnight', '{"reason":"=SUM(A1)"}', '2026-03-10 23:30:00+08'),
         ('student', $1, $2 || '.early', $2, 'after-midnight', '{}', '2026-03-11 00:30:00+08')`,
      [student.student_id, kind]
    );
    const ids = async (query) => {
      const result = await list(`entity_type=${kind}&${query}`);
      assert.equal(result.response.status, 200, query);
      assert.equal(result.body.total, result.body.entries.length, query);
      return result.body.entries.map((entry) => entry.entity_id).sort();
    };
    assert.deepEqual(await ids("from=2026-03-10&to=2026-03-10"), ["before-midnight"], "23:30 belongs to that day");
    assert.deepEqual(await ids("from=2026-03-11&to=2026-03-11"), ["after-midnight"], "00:30 belongs to the next");
    assert.deepEqual(await ids("to=2026-03-10"), ["before-midnight"]);
    assert.deepEqual(await ids("from=2026-03-11"), ["after-midnight"]);
    assert.deepEqual(await ids("from=2026-03-09&to=2026-03-09"), []);
    // The record, the kind of action, and the person by name or by id.
    assert.deepEqual(await ids("entity_id=after-midnight"), ["after-midnight"]);
    assert.deepEqual(await ids(`action=${kind}`), ["after-midnight", "before-midnight"]);
    assert.deepEqual(await ids(`action=${kind}.late`), ["before-midnight"]);
    const namePart = student.name.split(" ")[0].toLowerCase();
    assert.deepEqual(await ids(`person=${encodeURIComponent(namePart)}`), ["after-midnight", "before-midnight"], "found by part of the name");
    assert.deepEqual(await ids(`person=${encodeURIComponent(student.student_id)}`), ["after-midnight", "before-midnight"]);
    assert.deepEqual(await ids("person=nobody-of-this-name"), []);
    // "person" looks at who did it, not at the record's id.
    assert.deepEqual(await ids("person=before-midnight"), []);
    assert.deepEqual(await ids("actor_role=student"), ["after-midnight", "before-midnight"]);
    assert.deepEqual(await ids("actor_role=supervisor"), []);

    // The export: the same rows as a file, in Philippine time.
    const beforeExport = Number((await pool.query(`SELECT COALESCE(MAX(id), 0) AS id FROM audit_log`)).rows[0].id);
    const response = await fetch(new URL(`/api/coordinator/audit/export?entity_type=${kind}&from=2026-03-10&to=2026-03-10`, apiBaseUrl), { headers });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/csv/);
    assert.match(response.headers.get("content-disposition"), /attachment; filename="internet-audit-log-\d{4}-\d{2}-\d{2}\.csv"/);
    const csv = await response.text();
    const lines = csv.replace(/^﻿/, "").trim().split("\r\n");
    assert.equal(lines.length, 2, "a heading and the one entry");
    assert.match(lines[0], /^When \(Philippine time\),Account kind,Account ID,Name,Action,Record kind,Record ID,Details$/);
    assert.ok(lines[1].startsWith(`2026-03-10 23:30:00,student,${student.student_id},`), lines[1]);
    assert.ok(lines[1].includes(`${kind}.late,${kind},before-midnight,`), lines[1]);
    assert.ok(!csv.includes("after-midnight"));
    // Taking it out is in the log, with the filters used and the number of rows.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const logged = await pool.query(`SELECT actor_id, details FROM audit_log WHERE id > $1 AND action = 'audit.export' ORDER BY id DESC LIMIT 1`, [beforeExport]);
    assert.equal(logged.rows.length, 1);
    assert.equal(logged.rows[0].actor_id, coordinator.coordinator_id);
    assert.equal(logged.rows[0].details.rows, 1);
    assert.deepEqual(logged.rows[0].details.filters.sort(), [`entity_type=${kind}`, "from=2026-03-10", "to=2026-03-10"]);
    // Reading the list is not an export, and is not logged.
    await list("limit=5");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE id > $1 AND action = 'audit.export' AND actor_id = $2`, [beforeExport, coordinator.coordinator_id])).rows[0].n, 1);
  } finally {
    await pool.end();
  }
});

/*
| Round 2, Phase 2: colleges, programs, majors, blocks, and the shared filters
*/

test("a student's place is worked out the same from pickers and from a file's columns", () => {
  require("tsx/cjs");
  const { resolvePlacement } = require("../src/services/academics.ts");
  const catalogue = {
    colleges: [
      { id: 1, name: "College of Computing Sciences", short_name: "CCS", is_active: true },
      { id: 2, name: "College of Teacher Education", short_name: "CTE", is_active: true },
    ],
    programs: [
      { id: 10, college_id: 1, name: "BS Information Technology", short_code: "BSIT", ojt_applies: true, is_active: true },
      { id: 11, college_id: 1, name: "BS Mathematics", short_code: "BSMath", ojt_applies: true, is_active: true },
      { id: 12, college_id: 2, name: "Bachelor of Secondary Education", short_code: "BSEd", ojt_applies: true, is_active: true },
    ],
    majors: [
      { id: 20, program_id: 11, name: "Statistics", is_active: true },
      { id: 21, program_id: 11, name: "Pure Mathematics", is_active: true },
    ],
    blocks: [
      { id: 30, program_id: 10, major_id: null, year_level: 4, section: "A", term_id: 1, is_active: true, name: "BSIT 4A", term_name: "Old", term_closed: true },
      { id: 31, program_id: 10, major_id: null, year_level: 4, section: "A", term_id: 2, is_active: true, name: "BSIT 4A", term_name: "Now", term_closed: false },
      { id: 32, program_id: 11, major_id: 20, year_level: 4, section: "A", term_id: 2, is_active: true, name: "BSMath 4A", term_name: "Now", term_closed: false },
      { id: 33, program_id: 10, major_id: null, year_level: 4, section: "B", term_id: 2, is_active: false, name: "BSIT 4B", term_name: "Now", term_closed: false },
    ],
  };
  const place = (input) => resolvePlacement(catalogue, input);

  // From a file: a program by short code or name, whatever the capitals; a block by its name.
  assert.deepEqual(place({ program: "bsit" }), { program_id: 10, major_id: null, block_id: null, program_text: "BS Information Technology" });
  assert.deepEqual(place({ program: " BS information technology " }).program_id, 10);
  // The same block name in a closed and an open term means the open one.
  assert.deepEqual(place({ college: "ccs", program: "BSIT", block: "bsit4a" }), { program_id: 10, major_id: null, block_id: 31, program_text: "BS Information Technology" });
  // A block of one major brings the major with it.
  assert.deepEqual(place({ program: "BSMath", block: "BSMath 4A" }), { program_id: 11, major_id: 20, block_id: 32, program_text: "BS Mathematics" });
  assert.deepEqual(place({ program: "BSMath", major: "statistics" }).major_id, 20);

  // What does not fit is refused, in words a person can act on.
  assert.match(place({ college: "CTE", program: "BSIT" }).problem, /is not a program of the College of Teacher Education/);
  assert.match(place({ college: "College of Magic", program: "BSIT" }).problem, /no college named "College of Magic"/);
  assert.match(place({ program: "BSIT", major: "Statistics" }).problem, /has no major named "Statistics"/);
  assert.match(place({ program: "BSIT", block: "BSIT 9Z" }).problem, /no active block named "BSIT 9Z"/);
  assert.match(place({ program: "BSIT", block: "BSIT 4B" }).problem, /no active block/, "an inactive block is not offered");
  assert.match(place({ program: "BSMath", major: "Pure Mathematics", block: "BSMath 4A" }).problem, /another major/);
  assert.match(place({ program: "BS Info Tech", block: "BSIT 4A" }).problem, /is not a program's name or short code/);
  assert.match(place({ major: "Statistics" }).problem, /needs a program/);

  // Free text alone is kept as typed, as it always was, and says so.
  assert.deepEqual(place({ program: "BS Info Tech" }), {
    program_id: null, major_id: null, block_id: null, program_text: "BS Info Tech",
    note: '"BS Info Tech" is not one of the listed programs; it is kept as text.',
  });
  assert.deepEqual(place({}), { program_id: null, major_id: null, block_id: null, program_text: null });

  // From the pickers: ids, checked against each other.
  assert.deepEqual(place({ program_id: 11, major_id: 21, block_id: null }), { program_id: 11, major_id: 21, block_id: null, program_text: "BS Mathematics" });
  assert.deepEqual(place({ program_id: "10", block_id: "31", program: "anything typed" }).program_text, "BS Information Technology");
  assert.match(place({ program_id: 10, major_id: 20 }).problem, /Statistics is not a major of BS Information Technology/);
  assert.match(place({ program_id: 10, block_id: 32 }).problem, /BSMath 4A is not a block of BS Information Technology/);
  assert.match(place({ program_id: 999 }).problem, /does not exist/);
  assert.match(place({ program_id: "x" }).problem, /not a program/);
  // Cleared pickers with text that is a program's code: linked all the same.
  assert.deepEqual(place({ program_id: null, major_id: null, block_id: null, program: "BSED" }).program_id, 12);
});

test("filter values are bound as parameters, and no filter means no change to the query", () => {
  require("tsx/cjs");
  const scope = require("../src/services/studentScope.ts");
  assert.deepEqual(scope.readStudentFilters({}), { filters: {} });
  assert.deepEqual(scope.readStudentFilters({ term: "none", college: "2", program: "7", block: "none", company: "4", supervisor: "SUP-1" }), {
    filters: { term: "none", college: 2, program: 7, block: "none", company: 4, supervisor: "SUP-1" },
  });
  for (const [name, bad] of [["term", "x"], ["college", "1;DROP"], ["program", "-1"], ["block", "A"], ["company", "1.5"]]) {
    assert.ok(scope.readStudentFilters({ [name]: bad }).problem, `${name}=${bad} is refused`);
  }
  // Nothing chosen: nothing added, nothing bound.
  assert.equal(scope.filterConditions({}), "");
  assert.equal(scope.filterOfStudent({}, "d.student_id"), "");
  assert.deepEqual(scope.bindFilters("SELECT 1 WHERE x = $1", ["a"], {}), { text: "SELECT 1 WHERE x = $1", values: ["a"] });
  // A hostile supervisor id never reaches the SQL text.
  const filters = { program: 7, supervisor: "x' OR '1'='1" };
  const sql = `SELECT * FROM students s WHERE s.name ILIKE $1${scope.filterConditions(filters)} AND 1 = 1${scope.filterOfStudent(filters, "a.student_id")}`;
  const bound = scope.bindFilters(sql, ["%a%"], filters);
  assert.ok(!bound.text.includes("OR '1'"));
  assert.ok(!/:f_/.test(bound.text), "every marker became a parameter");
  // Each value is bound once, after the query's own parameter, however often it is used.
  assert.deepEqual(bound.values, ["%a%", 7, "x' OR '1'='1"]);
  assert.equal(bound.text.split("$2::int").length - 1, 2);
  assert.equal(bound.text.split("$3::text").length - 1, 2);
  assert.throws(() => scope.filterOfStudent(filters, "a.student_id; DROP TABLE x"));
  assert.equal(scope.filtersAsQuery({ term: "3", program: 7, block: "none" }), "term=3&program=7&block=none");
});

test("the seeded colleges and programs are listed, for a coordinator only", async () => {
  const supervisor = await supervisorSession();
  assert.equal((await jsonRequest("/api/coordinator/academics")).response.status, 401);
  assert.equal((await jsonRequest("/api/coordinator/academics", { headers: authHeaders(studentToken) })).response.status, 403);
  assert.equal((await jsonRequest("/api/coordinator/academics", { headers: authHeaders(supervisor.token) })).response.status, 403);
  const { response, body } = await jsonRequest("/api/coordinator/academics", { headers: authHeaders(coordinatorToken) });
  assert.equal(response.status, 200);
  // The catalogue is university-wide; this test looks at Lingayen's own rows.
  const lingayen = (await jsonRequest("/api/coordinator/campuses", { headers: authHeaders(coordinatorToken) })).body.campuses.find((item) => item.code === "LN").id;
  body.colleges = body.colleges.filter((item) => item.campus_id === lingayen);
  body.programs = body.programs.filter((item) => item.campus_id === lingayen);
  const colleges = body.colleges.map((item) => item.name);
  for (const name of [
    "College of Arts, Sciences, and Letters", "College of Business and Public Administration", "College of Computing Sciences",
    "College of Hospitality and Tourism Management", "College of Teacher Education", "College of Industrial Technology",
  ]) assert.ok(colleges.includes(name), name);
  const code = (short) => body.programs.find((item) => item.short_code === short);
  for (const short of ["ABEL", "ABEcon", "BSBio", "BSND", "BSSW", "BPA", "BSBA", "BSCS", "BSIT", "BSMath", "BSHM", "BSEd", "BTLEd", "BTVTEd", "BIT"]) {
    assert.ok(code(short), short);
    assert.equal(code(short).ojt_applies, true, short);
  }
  assert.equal(body.colleges.find((item) => item.id === code("BSIT").college_id).name, "College of Computing Sciences");
  const majorsOf = (short) => body.majors.filter((item) => item.program_id === code(short).id).map((item) => item.name).sort();
  assert.deepEqual(majorsOf("BSBA"), ["Financial Management", "Operations Management"]);
  assert.deepEqual(majorsOf("BSMath"), ["CIT", "Pure Mathematics", "Statistics"]);
  assert.equal(majorsOf("BIT").length, 9);
  assert.equal(typeof body.active_students_without_block, "number");
});

test("every coordinator list refuses a filter that is not an id, and an id of nothing matches no student", async () => {
  const headers = authHeaders(coordinatorToken);
  const routes = [
    "/api/coordinator/students", "/api/coordinator/monitoring", "/api/coordinator/dashboard", "/api/coordinator/actions",
    "/api/coordinator/kpis", "/api/coordinator/analytics", "/api/coordinator/documents", "/api/coordinator/evaluations",
    "/api/coordinator/report", "/api/projections", "/api/coordinator/audit",
  ];
  for (const path of routes) {
    for (const bad of ["college=abc", "program=1;DROP", "block=A", "company=-3", "term=x"]) {
      assert.equal((await jsonRequest(`${path}?${bad}`, { headers })).response.status, 400, `${path}?${bad}`);
    }
    for (const nothing of ["college=999999999", "program=999999999", "block=999999999", "company=999999999", "supervisor=NO-SUCH-SUPERVISOR", "program=999999999&block=none&supervisor=none"]) {
      const result = await jsonRequest(`${path}?${nothing}`, { headers });
      assert.equal(result.response.status, 200, `${path}?${nothing}: ${JSON.stringify(result.body).slice(0, 120)}`);
    }
  }
  const none = (path) => jsonRequest(`${path}?program=999999999`, { headers }).then((result) => result.body);
  assert.deepEqual((await none("/api/coordinator/students")).students, []);
  assert.deepEqual((await none("/api/coordinator/monitoring")).students, []);
  assert.equal((await none("/api/coordinator/dashboard")).students.active, 0);
  assert.equal((await none("/api/coordinator/actions")).progress.students, 0);
  assert.equal((await none("/api/coordinator/kpis")).kpis[0].value, null);
  assert.equal((await none("/api/coordinator/analytics")).progress.students, 0);
  assert.deepEqual((await none("/api/coordinator/documents")).students, []);
  assert.deepEqual((await none("/api/coordinator/documents")).documents, []);
  assert.deepEqual((await none("/api/coordinator/evaluations")).evaluations, []);
  const report = await none("/api/coordinator/report");
  assert.deepEqual([report.students, report.companies, report.programs, report.blocks], [[], [], [], []]);
  assert.deepEqual((await none("/api/projections")).projections, []);
  assert.equal((await none("/api/coordinator/audit")).total, 0);
  // A student's own projection is theirs whatever is put in the address.
  const mine = await jsonRequest("/api/projections?program=999999999", { headers: authHeaders(studentToken) });
  assert.equal(mine.body.projections.length, 1);
});

test("programs and blocks are made and changed, students are placed in them, and every list filters by them", async (t) => {
  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const headers = authHeaders(coordinatorToken);
  const stamp = String(Date.now()).slice(-7);
  const send = (method, path, payload) => jsonRequest(path, jsonBody(coordinatorToken, method, payload));
  const get = async (path) => {
    const result = await jsonRequest(path, { headers });
    assert.equal(result.response.status, 200, `${path}: ${JSON.stringify(result.body).slice(0, 160)}`);
    return result.body;
  };
  const pool = localTestPool();
  const sid = (n) => `P2-${stamp}-${n}`;
  const made = { college: null, other: null, program: null, sister: null, major: null, block: null, term: null };
  try {
    /* ---- the structure ---- */
    const college = await send("POST", "/api/coordinator/colleges", { name: `Test College ${stamp}`, short_name: `TC${stamp}` });
    assert.equal(college.response.status, 201, JSON.stringify(college.body));
    made.college = college.body.college.id;
    assert.equal((await send("POST", "/api/coordinator/colleges", { name: `  test college ${stamp} ` })).response.status, 409, "one college per name, whatever the capitals");
    assert.equal((await send("POST", "/api/coordinator/colleges", { name: "x" })).response.status, 400);
    const other = await send("POST", "/api/coordinator/colleges", { name: `Other College ${stamp}` });
    made.other = other.body.college.id;

    const program = await send("POST", "/api/coordinator/programs", { college_id: made.college, name: `BS Testing ${stamp}`, short_code: `BST${stamp}` });
    assert.equal(program.response.status, 201, JSON.stringify(program.body));
    made.program = program.body.program.id;
    assert.equal(program.body.program.ojt_applies, true);
    assert.equal((await send("POST", "/api/coordinator/programs", { college_id: made.college, name: `Another ${stamp}`, short_code: `bst${stamp}` })).response.status, 409, "a short code is one of a kind");
    assert.equal((await send("POST", "/api/coordinator/programs", { college_id: made.college, name: `BS Testing ${stamp}`, short_code: `ZZ${stamp}` })).response.status, 409);
    assert.equal((await send("POST", "/api/coordinator/programs", { name: `No College ${stamp}`, short_code: `NC${stamp}` })).response.status, 400);
    assert.equal((await send("POST", "/api/coordinator/programs", { college_id: made.college, name: `Spaced ${stamp}`, short_code: "B S" })).response.status, 400);
    const sister = await send("POST", "/api/coordinator/programs", { college_id: made.other, name: `BS Sister ${stamp}`, short_code: `BSS${stamp}` });
    made.sister = sister.body.program.id;
    // The switch, and a rename; what is not sent is kept.
    const switched = await send("PUT", `/api/coordinator/programs/${made.program}`, { ojt_applies: false });
    assert.deepEqual([switched.body.program.ojt_applies, switched.body.program.name], [false, `BS Testing ${stamp}`]);
    await send("PUT", `/api/coordinator/programs/${made.program}`, { ojt_applies: true });
    assert.equal((await send("PUT", "/api/coordinator/programs/999999999", { name: "Nobody" })).response.status, 404);

    const major = await send("POST", "/api/coordinator/majors", { program_id: made.program, name: "Quality" });
    assert.equal(major.response.status, 201);
    made.major = major.body.major.id;
    assert.equal((await send("POST", "/api/coordinator/majors", { program_id: made.program, name: " quality " })).response.status, 409);
    const sisterMajor = (await send("POST", "/api/coordinator/majors", { program_id: made.sister, name: "Elsewhere" })).body.major.id;

    const term = await send("POST", "/api/coordinator/terms", { name: `Block Term ${stamp}`, start_date: "2031-01-06", end_date: "2031-05-30" });
    assert.equal(term.response.status, 201, JSON.stringify(term.body));
    made.term = term.body.term?.id ?? (await pool.query(`SELECT id FROM terms WHERE name = $1`, [`Block Term ${stamp}`])).rows[0].id;

    const block = await send("POST", "/api/coordinator/blocks", { program_id: made.program, year_level: 4, section: "a", term_id: made.term });
    assert.equal(block.response.status, 201, JSON.stringify(block.body));
    made.block = block.body.block.id;
    assert.equal(block.body.block.name, `BST${stamp} 4A`, "the short code, the year and the section");
    assert.equal((await send("POST", "/api/coordinator/blocks", { program_id: made.program, year_level: 4, section: "A", term_id: made.term })).response.status, 409, "the same block twice");
    assert.equal((await send("POST", "/api/coordinator/blocks", { program_id: made.program, year_level: 9, section: "A" })).response.status, 400);
    assert.equal((await send("POST", "/api/coordinator/blocks", { program_id: made.program, year_level: 4, section: "B", major_id: sisterMajor })).response.status, 400, "a major of another program");
    const blockB = (await send("POST", "/api/coordinator/blocks", { program_id: made.program, year_level: 4, section: "B", term_id: made.term, major_id: made.major })).body.block;
    const edited = await send("PUT", `/api/coordinator/blocks/${blockB.id}`, { section: "C" });
    assert.deepEqual([edited.body.block.name, edited.body.block.major_id, edited.body.block.term_id], [`BST${stamp} 4C`, made.major, made.term], "what an edit leaves out is kept");

    /* ---- students: the import, then the form ---- */
    const rows = [
      { student_id: sid(1), name: "Block One", email: `p2-${stamp}-1@filter.test`, college: `TC${stamp}`, program: `bst${stamp}`, block: `bst${stamp} 4a` },
      { student_id: sid(2), name: "Block Two", email: `p2-${stamp}-2@filter.test`, program: `BS Testing ${stamp}`, major: "quality", block: `BST${stamp} 4C` },
      { student_id: sid(3), name: "No Block", email: `p2-${stamp}-3@filter.test`, program: `BST${stamp}` },
      { student_id: sid(4), name: "Wrong College", email: `p2-${stamp}-4@filter.test`, college: `Other College ${stamp}`, program: `BST${stamp}` },
      { student_id: sid(5), name: "Wrong Major", email: `p2-${stamp}-5@filter.test`, program: `BST${stamp}`, major: "Elsewhere" },
      { student_id: sid(6), name: "No Such Block", email: `p2-${stamp}-6@filter.test`, program: `BST${stamp}`, block: `BST${stamp} 1Z` },
      { student_id: sid(7), name: "Free Text", email: `p2-${stamp}-7@filter.test`, program: "BS Something Unlisted" },
      { student_id: sid(8), name: "Text With Block", email: `p2-${stamp}-8@filter.test`, program: "BS Something Unlisted", block: `BST${stamp} 4A` },
    ];
    const dry = await send("POST", "/api/coordinator/students/import", { students: rows, dry_run: true });
    assert.equal(dry.response.status, 200, JSON.stringify(dry.body).slice(0, 200));
    const said = (list, n) => list.find((item) => item.student_id === sid(n));
    assert.deepEqual(dry.body.results.map((item) => item.status), ["ok", "ok", "ok", "error", "error", "error", "ok", "error"]);
    assert.match(said(dry.body.results, 4).message, /is not a program of the Other College/);
    assert.match(said(dry.body.results, 5).message, /has no major named "Elsewhere"/);
    assert.match(said(dry.body.results, 6).message, /no active block named/);
    assert.match(said(dry.body.results, 7).message, /Ready to import\. "BS Something Unlisted" is not one of the listed programs; it is kept as text\./);
    assert.match(said(dry.body.results, 8).message, /not a program's name or short code/);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM students WHERE student_id LIKE $1`, [`P2-${stamp}-%`])).rows[0].n, 0, "a dry run creates nothing");

    const imported = await send("POST", "/api/coordinator/students/import", { students: rows });
    assert.equal(imported.body.created, 4);
    const placed = async (n) => (await pool.query(`SELECT program, program_id, major_id, block_id FROM students WHERE student_id = $1`, [sid(n)])).rows[0];
    assert.deepEqual(await placed(1), { program: `BS Testing ${stamp}`, program_id: made.program, major_id: null, block_id: made.block });
    assert.deepEqual(await placed(2), { program: `BS Testing ${stamp}`, program_id: made.program, major_id: made.major, block_id: blockB.id });
    assert.deepEqual(await placed(3), { program: `BS Testing ${stamp}`, program_id: made.program, major_id: null, block_id: null });
    assert.deepEqual(await placed(7), { program: "BS Something Unlisted", program_id: null, major_id: null, block_id: null });

    // The form: ids from the pickers.
    const password = "FilterTest123!x";
    const form = await send("POST", "/api/coordinator/students", { student_id: sid(9), email: `p2-${stamp}-9@filter.test`, password, name: "Sister Nine", program_id: made.sister, major_id: sisterMajor });
    assert.equal(form.response.status, 201, JSON.stringify(form.body));
    assert.deepEqual(await placed(9), { program: `BS Sister ${stamp}`, program_id: made.sister, major_id: sisterMajor, block_id: null });
    assert.equal((await send("POST", "/api/coordinator/students", { student_id: sid(10), email: `p2-${stamp}-10@filter.test`, password, name: "Bad", program_id: made.program, major_id: sisterMajor })).response.status, 400);
    // An older form: text only. It links itself when the text is a program's code.
    const older = await send("POST", "/api/coordinator/students", { student_id: sid(11), email: `p2-${stamp}-11@filter.test`, password, name: "Older Form", program: `bst${stamp}` });
    assert.equal(older.response.status, 201);
    assert.equal((await placed(11)).program_id, made.program);
    // An edit that sends no ids leaves the place alone; one that sends them moves the student.
    assert.equal((await send("PUT", `/api/coordinator/students/${sid(2)}`, { name: "Block Two Renamed" })).response.status, 200);
    assert.deepEqual(await placed(2), { program: `BS Testing ${stamp}`, program_id: made.program, major_id: made.major, block_id: blockB.id });
    assert.equal((await send("PUT", `/api/coordinator/students/${sid(2)}`, { program_id: made.program, major_id: made.major, block_id: made.block })).response.status, 200);
    assert.equal((await placed(2)).block_id, made.block);
    assert.equal((await send("PUT", `/api/coordinator/students/${sid(2)}`, { program_id: made.program, major_id: null, block_id: blockB.id })).response.status, 200, "a block of a major brings the major");
    assert.deepEqual([(await placed(2)).major_id, (await placed(2)).block_id], [made.major, blockB.id]);
    assert.equal((await send("PUT", `/api/coordinator/students/${sid(2)}`, { program_id: made.sister, major_id: null, block_id: made.block })).response.status, 400, "a block of another program");

    // Students with no block, and adding them to one.
    const inBlock = await get(`/api/coordinator/blocks/${made.block}/students`);
    assert.deepEqual(inBlock.students.map((item) => item.student_id), [sid(1)]);
    const candidates = inBlock.candidates.map((item) => item.student_id);
    assert.ok(candidates.includes(sid(3)) && candidates.includes(sid(11)) && candidates.includes(sid(7)), "of this program, or of none yet");
    assert.ok(!candidates.includes(sid(9)), "not a student of another program");
    const added = await send("POST", `/api/coordinator/blocks/${made.block}/students`, { student_ids: [sid(3), sid(7), sid(9), "NOBODY"] });
    assert.deepEqual([added.body.count, added.body.skipped], [2, 2]);
    assert.deepEqual(await placed(3), { program: `BS Testing ${stamp}`, program_id: made.program, major_id: null, block_id: made.block });
    // Linked to the program now; the text they were given stays as typed.
    assert.deepEqual(await placed(7), { program: "BS Something Unlisted", program_id: made.program, major_id: null, block_id: made.block });
    assert.equal((await placed(9)).program_id, made.sister, "left where they were");
    // Saving that student again, with the same text, does not undo the link.
    assert.equal((await send("PUT", `/api/coordinator/students/${sid(7)}`, { name: "Free Text Renamed", program: "BS Something Unlisted" })).response.status, 200);
    assert.equal((await placed(7)).program_id, made.program);

    /* ---- every list, by each filter ---- */
    // Where they are now: 1, 3, 7 in block A; 2 in block C (a major's); 11 in the program with no block; 9 in the sister program.
    const ours = (list) => list.filter((value) => String(value).startsWith(`P2-${stamp}-`)).sort();
    // A new student is put in the term today falls in, when there is one (migration 021).
    const theirTerm = (await pool.query(`SELECT term_id FROM students WHERE student_id = $1`, [sid(1)])).rows[0].term_id ?? "none";
    const want = {
      [`program=${made.program}`]: [sid(1), sid(11), sid(2), sid(3), sid(7)].sort(),
      [`college=${made.college}`]: [sid(1), sid(11), sid(2), sid(3), sid(7)].sort(),
      [`college=${made.other}`]: [sid(9)],
      [`block=${made.block}`]: [sid(1), sid(3), sid(7)],
      [`program=${made.program}&block=none`]: [sid(11)],
      [`college=${made.college}&program=${made.program}&block=${blockB.id}`]: [sid(2)],
      [`program=${made.sister}&block=${made.block}`]: [],
      [`program=${made.program}&supervisor=none`]: [sid(1), sid(11), sid(2), sid(3), sid(7)].sort(),
      [`program=${made.program}&supervisor=NOBODY`]: [],
      [`program=${made.program}&term=${theirTerm}`]: [sid(1), sid(11), sid(2), sid(3), sid(7)].sort(),
      [`program=${made.program}&term=${made.term}`]: [],
      [`program=${made.program}&company=999999999`]: [],
    };
    for (const [query, ids] of Object.entries(want)) {
      const students = await get(`/api/coordinator/students?${query}`);
      assert.deepEqual(ours(students.students.map((row) => row.student_id)), ids, `students?${query}`);
      assert.deepEqual(ours((await get(`/api/coordinator/monitoring?${query}`)).students.map((row) => row.student_id)), ids, `monitoring?${query}`);
      assert.deepEqual(ours((await get(`/api/coordinator/report?${query}`)).students.map((row) => row.student_id)), ids, `report?${query}`);
      assert.deepEqual(ours((await get(`/api/projections?${query}`)).projections.map((row) => row.student_id)), ids, `projections?${query}`);
      assert.deepEqual(ours((await get(`/api/coordinator/documents?${query}`)).students.map((row) => row.student_id)), ids, `documents?${query}`);
      assert.equal((await get(`/api/coordinator/dashboard?${query}`)).students.active, ids.length, `dashboard?${query}`);
      assert.equal((await get(`/api/coordinator/actions?${query}`)).progress.students, ids.length, `actions?${query}`);
      assert.equal((await get(`/api/coordinator/analytics?${query}`)).progress.students, ids.length, `analytics?${query}`);
      const onTrack = (await get(`/api/coordinator/kpis?${query}`)).kpis[0];
      assert.equal(onTrack.basis, ids.length === 0 ? "No active students" : `0 of ${ids.length} ${ids.length === 1 ? "student" : "students"}`, `kpis?${query}`);
    }
    // The list says where each student is.
    const listed = (await get(`/api/coordinator/students?block=${blockB.id}`)).students[0];
    assert.deepEqual([listed.program_code, listed.major_name, listed.block_name, listed.college_id], [`BST${stamp}`, "Quality", `BST${stamp} 4C`, made.college]);
    // With paging the filters still apply, and the total is of the filtered list.
    const paged = await get(`/api/coordinator/students?program=${made.program}&limit=2`);
    assert.deepEqual([paged.students.length, paged.total], [2, 5]);
    // The action list's links carry the filters to the page they open.
    const rowsOf = (await get(`/api/coordinator/actions?program=${made.program}`)).groups.flatMap((group) => group.rows);
    const unassigned = rowsOf.find((row) => row.key === "unassigned");
    assert.equal(unassigned.count, 5);
    assert.equal(unassigned.link, `/coordinator/students?filter=unassigned&program=${made.program}`);

    // The report: the same students summed by program and by block.
    const report = await get(`/api/coordinator/report?college=${made.college}`);
    assert.deepEqual(report.programs.map((row) => [row.name, row.students]), [[`BS Testing ${stamp}`, 5]]);
    assert.deepEqual(report.blocks.map((row) => [row.name, row.students]), [[`BST${stamp} 4A`, 3], [`BST${stamp} 4C`, 1], ["No block", 1]]);
    const two = report.students.find((row) => row.student_id === sid(2));
    assert.deepEqual([two.college, two.program_code, two.major, two.block], [`Test College ${stamp}`, `BST${stamp}`, "Quality", `BST${stamp} 4C`]);
    assert.equal(report.programs.reduce((sum, row) => sum + row.students, 0), report.students.length);
    assert.equal(report.blocks.reduce((sum, row) => sum + row.students, 0), report.students.length);
    // Unfiltered, the two tables still add up to every student.
    const whole = await get("/api/coordinator/report");
    assert.equal(whole.programs.reduce((sum, row) => sum + row.students, 0), whole.students.length);
    assert.equal(whole.blocks.reduce((sum, row) => sum + row.students, 0), whole.students.length);

    // The audit log, by the student an entry is about.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const about = await get(`/api/coordinator/audit?block=${made.block}&limit=200`);
    assert.ok(about.total > 0);
    for (const entry of about.entries) {
      const subject = entry.entity_type === "student" ? entry.entity_id : entry.details.student_id;
      assert.ok([sid(1), sid(3), sid(7)].includes(subject), `${entry.action} about ${subject}`);
    }
    assert.ok(about.entries.some((entry) => entry.action === "account.edit" && entry.entity_id === sid(7)));
    // And the changes to the structure are in it.
    const logged = async (action, id) =>
      (await pool.query(`SELECT details FROM audit_log WHERE action = $1 AND entity_id = $2 ORDER BY id DESC LIMIT 1`, [action, String(id)])).rows[0]?.details;
    assert.deepEqual(await logged("college.create", made.college), { name: `Test College ${stamp}`, short_name: `TC${stamp}` });
    assert.equal((await logged("program.create", made.program)).short_code, `BST${stamp}`);
    assert.deepEqual(await logged("program.edit", made.program), { ojt_applies: true });
    assert.equal((await logged("major.create", made.major)).name, "Quality");
    assert.equal((await logged("block.create", made.block)).block, `BST${stamp} 4A`);
    assert.deepEqual(await logged("block.edit", blockB.id), { section: "C", block: `BST${stamp} 4C` });
    assert.deepEqual(await logged("block.add_students", made.block), { students: 2, left_out: 2 });

    /* ---- a term's blocks close and reopen with it ---- */
    const quiet = await send("PUT", `/api/coordinator/blocks/${blockB.id}`, { is_active: false });
    assert.equal(quiet.body.block.is_active, false);
    const closed = await send("POST", `/api/coordinator/terms/${made.term}/close`, {});
    assert.equal(closed.response.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.blocks_deactivated, 1, "only the block that was still active");
    const active = async () => (await pool.query(`SELECT id, is_active FROM blocks WHERE id = ANY($1::int[]) ORDER BY id`, [[made.block, blockB.id]])).rows.map((row) => row.is_active);
    assert.deepEqual(await active(), [false, false]);
    assert.equal((await send("POST", `/api/coordinator/blocks/${made.block}/students`, { student_ids: [sid(11)] })).response.status, 409, "an inactive block takes no students");
    assert.equal((await send("POST", "/api/coordinator/blocks", { program_id: made.program, year_level: 3, section: "A", term_id: made.term })).response.status, 400, "a closed term takes no new block");
    const reopened = await send("POST", `/api/coordinator/terms/${made.term}/reopen`, {});
    assert.equal(reopened.body.blocks_reactivated, 1);
    assert.deepEqual(await active(), [true, false], "the one switched off by hand stays off");
    // Students keep their block through it all.
    assert.equal((await placed(1)).block_id, made.block);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE student_id LIKE $1`, [`P2-${stamp}-%`]);
    await pool.query(`DELETE FROM students WHERE student_id LIKE $1`, [`P2-${stamp}-%`]);
    const programs = [made.program, made.sister].filter(Boolean);
    await pool.query(`DELETE FROM blocks WHERE program_id = ANY($1::int[])`, [programs]);
    await pool.query(`DELETE FROM majors WHERE program_id = ANY($1::int[])`, [programs]);
    await pool.query(`DELETE FROM programs WHERE id = ANY($1::int[])`, [programs]);
    await pool.query(`DELETE FROM colleges WHERE id = ANY($1::int[])`, [[made.college, made.other].filter(Boolean)]);
    if (made.term) await pool.query(`DELETE FROM terms WHERE id = $1`, [made.term]);
    await pool.end();
  }
});

/*
| Round 2, Phase 3: the weekly report, tasks worked on, and the time record's columns
*/

test("a weekly report may say what was tried about its problems, and a form that does not know the field leaves it alone", async (t) => {
  const id = encodeURIComponent(student.student_id);
  // Checked before anything is saved, like the other parts.
  const monday = (await jsonRequest(`/api/journals/student/${id}`, { headers: authHeaders(studentToken) })).body.current_week_start;
  const put = (body) => jsonRequest(`/api/journals/student/${id}/${monday}`, jsonBody(studentToken, "PUT", body));
  const base = {
    activities: "Sorted the incoming receipts and entered them in the ledger.",
    learnings: "How the ledger is balanced at the end of each day.",
  };
  assert.equal((await put({ ...base, solutions: "x".repeat(3001) })).response.status, 400);
  assert.equal((await put({ ...base, solutions: ["a list"] })).response.status, 400);
  assert.equal((await put({ ...base, solutions: 12 })).response.status, 400);

  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const stored = async () => (await pool.query(`SELECT challenges, solutions, status FROM journals WHERE student_id = $1 AND week_start = $2`, [student.student_id, monday])).rows[0];
  try {
    await pool.query(`DELETE FROM journals WHERE student_id = $1 AND week_start = $2`, [student.student_id, monday]);
    // Optional: a report without it is a whole report.
    const first = await put({ ...base, challenges: "The scanner jammed twice." });
    assert.equal(first.response.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.journal.solutions, null);
    assert.equal(first.body.message, "Weekly report submitted.");
    // Given: trimmed and kept.
    const second = await put({ ...base, challenges: "The scanner jammed twice.", solutions: "  Cleared the feeder and scanned in smaller batches.  " });
    assert.equal(second.response.status, 200);
    assert.equal(second.body.journal.solutions, "Cleared the feeder and scanned in smaller batches.");
    // An older form sends the three parts it knows: the fourth is not wiped.
    const older = await put({ ...base, challenges: "The scanner jammed three times." });
    assert.equal(older.response.status, 200);
    assert.deepEqual(await stored(), { challenges: "The scanner jammed three times.", solutions: "Cleared the feeder and scanned in smaller batches.", status: "Submitted" });
    // Sent empty on purpose: cleared.
    assert.equal((await put({ ...base, solutions: "" })).body.journal.solutions, null);
    await put({ ...base, solutions: "Asked the clerk to show me the feeder." });

    // The supervisor and the coordinator read the same four parts.
    const listed = (await jsonRequest("/api/journals/supervisor", { headers: authHeaders(supervisor.token) })).body.journals.find((item) => item.week_start === monday && item.student_id === student.student_id);
    assert.equal(listed.solutions, "Asked the clerk to show me the feeder.");
    const record = await jsonRequest(`/api/coordinator/students/${id}/overview`, { headers: authHeaders(coordinatorToken) });
    assert.equal(record.body.journals.find((item) => item.week_start === monday).solutions, "Asked the clerk to show me the feeder.");
    // The review flow is as it was.
    const reviewed = await jsonRequest(`/api/journals/${listed.id}/review`, jsonBody(supervisor.token, "PATCH", { status: "Reviewed" }));
    assert.equal(reviewed.response.status, 200);
    assert.equal(reviewed.body.journal.solutions, "Asked the clerk to show me the feeder.");
    assert.equal((await put({ ...base, solutions: "Too late." })).response.status, 409);
  } finally {
    await pool.query(`DELETE FROM notifications WHERE entity_type = 'journal' AND (title LIKE 'Weekly journal%' OR title LIKE 'Weekly report%')`);
    await pool.query(`DELETE FROM journals WHERE student_id = $1 AND week_start = $2`, [student.student_id, monday]);
    await pool.end();
  }
});

test("tasks worked on are chosen at time-out, must be the student's own, and are read back with the log", async (t) => {
  // A log id that does not exist: these requests can change nothing.
  const nowhere = (body) => jsonRequest("/api/attendance/999999999/time-out", jsonBody(studentToken, "PUT", body));
  const note = "Filed and labelled the week's delivery receipts.";
  for (const bad of ["12", { id: 1 }, ["x"], [0], [-4], [1.5], Array.from({ length: 21 }, (_, index) => index + 1)]) {
    const refused = await nowhere({ accomplishments: note, task_ids: bad });
    assert.equal(refused.response.status, 400, JSON.stringify(bad).slice(0, 40));
  }
  // None chosen, or the field not sent: as before.
  assert.equal((await nowhere({ accomplishments: note, task_ids: [] })).response.status, 404);
  assert.equal((await nowhere({ accomplishments: note })).response.status, 404);
  // Every log the student reads says which tasks, even if none.
  const own = await jsonRequest(`/api/attendance/${encodeURIComponent(student.student_id)}`, { headers: authHeaders(studentToken) });
  for (const log of own.body.attendance) assert.ok(Array.isArray(log.tasks), "each log carries its tasks");

  if (process.env.ALLOW_TEST_WRITES !== "true") {
    t.skip("set ALLOW_TEST_WRITES=true to run against a throwaway database");
    return;
  }
  const pool = localTestPool();
  const supervisor = await supervisorSession();
  const sid = student.student_id;
  // A day long ago, so it cannot collide with a real log; timed in an hour ago, so it can still be timed out.
  const DAY = "2001-02-03";
  const made = { logs: [], tasks: [], other: "TASKLINK-OTHER" };
  const openLog = async () => {
    await pool.query(`DELETE FROM attendance WHERE student_id = $1 AND date = $2`, [sid, DAY]);
    const id = (await pool.query(`INSERT INTO attendance (student_id, date, time_in, status) VALUES ($1, $2, NOW() - INTERVAL '1 hour', 'Pending') RETURNING id`, [sid, DAY])).rows[0].id;
    made.logs.push(id);
    return id;
  };
  const timeOut = (logId, body) => jsonRequest(`/api/attendance/${logId}/time-out`, jsonBody(studentToken, "PUT", body));
  try {
    const task = async (owner, title) => {
      const id = (await pool.query(`INSERT INTO tasks (student_id, title, status, due_date) VALUES ($1, $2, 'In Progress', CURRENT_DATE + 7) RETURNING id`, [owner, title])).rows[0].id;
      made.tasks.push(id);
      return id;
    };
    await pool.query(`INSERT INTO students (student_id, email, password, name, is_active, campus_id) VALUES ($1, 'tasklink@other.test', 'x', 'Someone Else', FALSE, (SELECT id FROM campuses WHERE code = 'LN')) ON CONFLICT DO NOTHING`, [made.other]);
    const ledger = await task(sid, "Balance the petty cash ledger");
    const filing = await task(sid, "File the delivery receipts");
    const theirs = await task(made.other, "Somebody else's task");

    // Someone else's task in the list: refused whole, and the log stays open.
    let logId = await openLog();
    const stolen = await timeOut(logId, { accomplishments: note, task_ids: [ledger, theirs] });
    assert.equal(stolen.response.status, 400);
    assert.match(stolen.body.message, /assigned to you/);
    assert.equal((await pool.query(`SELECT time_out FROM attendance WHERE id = $1`, [logId])).rows[0].time_out, null);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM attendance_tasks WHERE attendance_id = $1`, [logId])).rows[0].n, 0);

    // Two of their own, one named twice: the time-out is recorded and both are linked once.
    const done = await timeOut(logId, { accomplishments: note, task_ids: [filing, ledger, filing] });
    assert.equal(done.response.status, 200, JSON.stringify(done.body));
    assert.deepEqual(done.body.attendance.tasks, [{ id: ledger, title: "Balance the petty cash ledger" }, { id: filing, title: "File the delivery receipts" }]);
    assert.equal(done.body.attendance.accomplishments, note);
    // The student, the supervisor and the coordinator read the same links.
    const mine = (await jsonRequest(`/api/attendance/${encodeURIComponent(sid)}`, { headers: authHeaders(studentToken) })).body.attendance.find((log) => log.id === logId);
    assert.deepEqual(mine.tasks.map((item) => item.title), ["Balance the petty cash ledger", "File the delivery receipts"]);
    const seen = (await jsonRequest(`/api/supervisor/attendance/${encodeURIComponent(supervisor.supervisor.supervisor_id)}`, { headers: authHeaders(supervisor.token) })).body.attendance.find((log) => log.id === logId);
    assert.deepEqual(seen.tasks.map((item) => item.id), [ledger, filing]);
    const record = (await jsonRequest(`/api/coordinator/students/${encodeURIComponent(sid)}/overview`, { headers: authHeaders(coordinatorToken) })).body.attendance.find((log) => log.id === logId);
    assert.deepEqual(record.tasks.map((item) => item.id), [ledger, filing]);

    // A time-out recorded offline carries its tasks, and a repeat of it answers the same.
    logId = await openLog();
    // The moment of the time-in, worked out by the database: the column holds Philippine wall time with no
    // zone, which this process would otherwise read in its own zone (UTC on the CI runner, eight hours out).
    const timeIn = Number((await pool.query(`SELECT EXTRACT(EPOCH FROM time_in AT TIME ZONE 'Asia/Manila') * 1000 AS at FROM attendance WHERE id = $1`, [logId])).rows[0].at);
    const offline = {
      accomplishments: note,
      task_ids: [ledger],
      occurred_at: new Date(Math.floor(timeIn / 1000) * 1000 + 30 * 60 * 1000).toISOString(),
      client_request_id: require("node:crypto").randomUUID(),
    };
    const queued = await timeOut(logId, offline);
    assert.equal(queued.response.status, 200, JSON.stringify(queued.body));
    assert.equal(queued.body.attendance.recorded_offline, true);
    assert.deepEqual(queued.body.attendance.tasks, [{ id: ledger, title: "Balance the petty cash ledger" }]);
    const repeat = await timeOut(logId, offline);
    assert.equal(repeat.response.status, 200);
    assert.equal(repeat.body.replayed, true);
    assert.deepEqual(repeat.body.attendance.tasks, [{ id: ledger, title: "Balance the petty cash ledger" }], "the ledger kept the tasks with the answer");
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM attendance_tasks WHERE attendance_id = $1`, [logId])).rows[0].n, 1);

    // A link goes when its task does, and when its log does.
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [ledger]);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM attendance_tasks WHERE task_id = $1`, [ledger])).rows[0].n, 0);
  } finally {
    await pool.query(`DELETE FROM offline_action_ledger WHERE attendance_id = ANY($1::int[])`, [made.logs]);
    await pool.query(`DELETE FROM attendance WHERE id = ANY($1::int[])`, [made.logs]);
    await pool.query(`DELETE FROM attendance_tasks WHERE attendance_id = ANY($1::int[])`, [made.logs]);
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::int[])`, [made.tasks]);
    await pool.query(`DELETE FROM notifications WHERE student_id = $1 OR message LIKE '%2001-02-03%'`, [made.other]);
    await pool.query(`DELETE FROM students WHERE student_id = $1`, [made.other]);
    await pool.end();
  }
});

test("a day's times go in the time record's AM and PM columns, and none is made up", () => {
  require("tsx/cjs");
  // The function the printed sheet uses. It lives with the pages and imports
  // nothing, so it can be checked here without a browser.
  const { timeColumns, STEP_LABELS } = require("../../my-pwa/src/lib/timeColumns.ts");
  // Times as the server sends them, read on a Philippine clock.
  const at = (clock, day = "2026-10-12") => `${day}T${clock}:00+08:00`;
  const columns = (times) => {
    const result = timeColumns({ time_in: null, break_time: null, break_end_time: null, time_out: null, ...times }, "Asia/Manila");
    const hhmm = (value) => (value ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(value)) : null);
    return [hhmm(result.amIn), hhmm(result.amOut), hhmm(result.pmIn), hhmm(result.pmOut), result.noBreak];
  };

  // Lunch taken: the four times as recorded.
  assert.deepEqual(columns({ time_in: at("08:00"), break_time: at("12:00"), break_end_time: at("13:00"), time_out: at("17:00") }), ["08:00", "12:00", "13:00", "17:00", false]);
  // A break taken at 10:00 in the morning is printed at 10:00, not moved to noon.
  assert.deepEqual(columns({ time_in: at("08:00"), break_time: at("10:00"), break_end_time: at("10:15"), time_out: at("17:00") }), ["08:00", "10:00", "10:15", "17:00", false]);
  // Out for lunch and not back yet, and timed out without coming back: only what happened.
  assert.deepEqual(columns({ time_in: at("08:00"), break_time: at("12:05") }), ["08:00", "12:05", null, null, false]);
  assert.deepEqual(columns({ time_in: at("08:00"), break_time: at("12:05"), break_end_time: at("12:50") }), ["08:00", "12:05", "12:50", null, false]);

  // No lunch, morning into afternoon: the two middle cells are one, "No break".
  assert.deepEqual(columns({ time_in: at("08:00"), time_out: at("17:00") }), ["08:00", null, null, "17:00", true]);
  assert.deepEqual(columns({ time_in: at("11:59"), time_out: at("13:00") }), ["11:59", null, null, "13:00", true]);

  // One session only. Over by 12:59 PM: the AM columns.
  assert.deepEqual(columns({ time_in: at("08:00"), time_out: at("12:00") }), ["08:00", "12:00", null, null, false]);
  assert.deepEqual(columns({ time_in: at("08:00"), time_out: at("12:59") }), ["08:00", "12:59", null, null, false]);
  // Starting at 12:00 noon or later: the PM columns.
  assert.deepEqual(columns({ time_in: at("12:00"), time_out: at("17:00") }), [null, null, "12:00", "17:00", false]);
  assert.deepEqual(columns({ time_in: at("13:30"), time_out: at("17:30") }), [null, null, "13:30", "17:30", false]);
  // A short session wholly after noon is an afternoon's work, though it ends before 12:59.
  assert.deepEqual(columns({ time_in: at("12:10"), time_out: at("12:50") }), [null, null, "12:10", "12:50", false]);
  // One minute past: it ran into the afternoon.
  assert.deepEqual(columns({ time_in: at("08:00"), time_out: at("13:00") }), ["08:00", null, null, "13:00", true]);

  // Still open: the time in where it belongs, nothing else, and no "No break" yet.
  assert.deepEqual(columns({ time_in: at("08:00") }), ["08:00", null, null, null, false]);
  assert.deepEqual(columns({ time_in: at("14:00") }), [null, null, "14:00", null, false]);
  // No log, or a time that cannot be read: empty.
  assert.deepEqual(columns({}), [null, null, null, null, false]);
  assert.deepEqual(columns({ time_in: "not a time" }), [null, null, null, null, false]);
  // Closed after midnight: not a morning's work.
  assert.deepEqual(columns({ time_in: at("08:00"), time_out: at("00:30", "2026-10-13") }), ["08:00", null, null, "00:30", true]);
  assert.deepEqual(columns({ time_in: at("18:00"), time_out: at("01:00", "2026-10-13") }), [null, null, "18:00", "01:00", false]);

  // A time is never invented: every time printed is one of the four recorded.
  const recorded = { time_in: at("08:07"), break_time: null, break_end_time: null, time_out: at("16:52") };
  const printed = timeColumns(recorded, "Asia/Manila");
  for (const value of [printed.amIn, printed.amOut, printed.pmIn, printed.pmOut]) {
    assert.ok(value === null || Object.values(recorded).includes(value));
  }
  // The same moment read on another clock goes where that clock puts it.
  assert.equal(timeColumns({ ...recorded, time_in: "2026-10-12T05:00:00Z", time_out: "2026-10-12T09:00:00Z" }, "Asia/Manila").pmIn, "2026-10-12T05:00:00Z");
  assert.equal(timeColumns({ ...recorded, time_in: "2026-10-12T05:00:00Z", time_out: "2026-10-12T09:00:00Z" }, "UTC").amIn, "2026-10-12T05:00:00Z");

  assert.deepEqual(STEP_LABELS, { time_in: "Time in", break_time: "Lunch break", break_end_time: "End break", time_out: "Time out" });
});

test("the student's calendar and progress are worked out from the saved lists", () => {
  require("tsx/cjs");
  const calendar = require("../../my-pwa/src/lib/studentCalendar.ts");
  const at = (day, clock) => `${day}T${clock}:00+08:00`;
  const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
  const shifts = weekdays.map((day) => ({ day, start_time: "08:00:00", end_time: "17:00:00", hours: 8, focus: null }));
  const log = (date, timeIn, hours, status = "Verified", extra = {}) => ({
    date, time_in: at(date, timeIn), break_time: null, break_end_time: null, time_out: hours === null ? null : at(date, "17:00"), hours, status, ...extra,
  });

  // October 2026 starts on a Thursday: the grid runs Monday 28 September to Sunday 1 November.
  const weeks = calendar.monthWeeks("2026-10");
  assert.equal(weeks.length, 5);
  assert.deepEqual([weeks[0][0], weeks[0][3], weeks[4][6]], ["2026-09-28", "2026-10-01", "2026-11-01"]);
  for (const week of weeks) assert.equal(week.length, 7);
  assert.equal(calendar.monthWeeks("2027-02").length, 4, "a February that starts on a Monday fits four weeks exactly");
  assert.equal(calendar.monthWeeks("2026-08").length, 6);
  assert.deepEqual([calendar.addMonths("2026-12", 1), calendar.addMonths("2026-01", -1)], ["2027-01", "2025-12"]);
  assert.equal(calendar.mondayOf("2026-10-11"), "2026-10-05", "a Sunday belongs to the week before");

  // Week numbers count from the week of the first log, or of the term's start when there is none.
  assert.equal(calendar.countedFrom([log("2026-10-07", "08:00", 8), log("2026-09-30", "08:00", 8)], "2026-09-01"), "2026-09-30");
  assert.equal(calendar.countedFrom([], "2026-09-01"), "2026-09-01");
  assert.equal(calendar.countedFrom([], null), null);
  assert.equal(calendar.weekNumber("2026-09-30", "2026-09-30"), 1);
  assert.equal(calendar.weekNumber("2026-09-28", "2026-09-30"), 1, "the Monday of that same week");
  assert.equal(calendar.weekNumber("2026-11-04", "2026-09-30"), 6);
  assert.equal(calendar.weekNumber("2026-09-27", "2026-09-30"), null, "before the OJT");
  assert.equal(calendar.weekNumber("2026-10-01", null), null);

  // One day's facts.
  const sources = {
    shifts,
    holidays: [{ date: "2026-10-08", name: "Founding Day" }],
    logs: [
      log("2026-10-05", "08:00", 8),
      log("2026-10-06", "08:20", 7.5, "Pending"),
      log("2026-10-07", "07:50", 8, "Verified", { accomplishments: "Filed the receipts.", tasks: [{ id: 3, title: "Ledger" }] }),
      log("2026-10-12", "08:05", null, "Pending"),
    ],
    absences: [{ date: "2026-10-09", status: "Excused", reason: "Clinic visit" }, { date: "2026-10-05", status: "Pending" }],
    tasks: [{ id: 3, title: "Ledger", status: "In Progress", due_date: "2026-10-09" }, { id: 4, title: "No date", status: "Pending", due_date: null }],
  };
  const day = calendar.calendarIndex(sources);
  assert.equal(day("2026-10-05").shift.start_time, "08:00:00");
  assert.equal(day("2026-10-05").absence, null, "a day that was worked is not an absence, whatever was filed");
  assert.equal(day("2026-10-10").shift, null, "Saturday is a day off");
  assert.equal(day("2026-10-08").holiday, "Founding Day");
  assert.deepEqual([day("2026-10-09").absence.status, day("2026-10-09").due.map((task) => task.id)], ["Excused", [3]]);
  assert.deepEqual(day("2026-10-07").log.tasks, [{ id: 3, title: "Ledger" }]);
  // What a square says about hours.
  assert.deepEqual(calendar.hoursMark(day("2026-10-05").log), { text: "8 h", verified: true });
  assert.deepEqual(calendar.hoursMark(day("2026-10-06").log), { text: "7.5 h", verified: false });
  assert.deepEqual(calendar.hoursMark(day("2026-10-12").log), { text: "open", verified: false });
  assert.equal(calendar.hoursMark(null), null);

  // Hours by week: a holiday takes its day off what was scheduled; only verified hours count.
  const byWeek = calendar.weeklyHours("2026-10-12", "2026-10-05", sources, 3);
  assert.deepEqual(byWeek, [
    { week_start: "2026-09-28", scheduled: 0, verified: 0 },
    { week_start: "2026-10-05", scheduled: 32, verified: 16 },
    { week_start: "2026-10-12", scheduled: 40, verified: 0 },
  ]);
  assert.equal(calendar.weeklyHours("2026-10-12", null, sources).length, 8);

  // Attendance on scheduled days, up to yesterday: Mon, Tue, Wed attended; Thu a holiday; Fri missed.
  assert.deepEqual(calendar.attendanceOnScheduledDays("2026-10-12", "2026-10-05", sources), { scheduled: 4, attended: 3 });
  // Today is not counted until it is over.
  assert.deepEqual(calendar.attendanceOnScheduledDays("2026-10-13", "2026-10-05", sources), { scheduled: 5, attended: 4 });
  assert.deepEqual(calendar.attendanceOnScheduledDays("2026-10-12", null, sources), { scheduled: 0, attended: 0 });

  // Time-in against the shift's start: on time, 20 late, 10 early, 5 late. Late is more than 15 minutes.
  assert.equal(calendar.LATE_AFTER_MINUTES, 15);
  assert.deepEqual(calendar.punctuality(sources, "Asia/Manila"), { days: 4, average: 4, late: 1 });
  // Exactly 15 minutes after is not late; 16 is. A day with no shift is left out.
  const edge = { shifts, logs: [log("2026-10-05", "08:15", 8), log("2026-10-06", "08:16", 8), log("2026-10-10", "11:00", 4)] };
  assert.deepEqual(calendar.punctuality(edge, "Asia/Manila"), { days: 2, average: 16, late: 1 });
  assert.deepEqual(calendar.punctuality({ shifts, logs: [] }, "Asia/Manila"), { days: 0, average: 0, late: 0 });
});

test("a student's profile says which term they are in", async () => {
  const mine = await jsonRequest(`/api/students/${encodeURIComponent(student.student_id)}/profile`, { headers: authHeaders(studentToken) });
  assert.equal(mine.response.status, 200);
  // What it always answered is still there.
  assert.ok(mine.body.student && "coordinator" in mine.body);
  assert.ok("term" in mine.body);
  if (mine.body.term !== null) {
    assert.deepEqual(Object.keys(mine.body.term).sort(), ["end_date", "name", "start_date"]);
    assert.match(mine.body.term.start_date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(mine.body.term.start_date <= mine.body.term.end_date);
  }
});
